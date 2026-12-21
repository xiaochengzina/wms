import { AppError } from '../lib/http.ts';
import { scheduleRelaunch } from './relaunch.ts';

/**
 * 写事务的排队处。
 *
 * 为什么需要：SQLite 只有一个写者。以前每个多语句写事务各自从连接池取一条连接，
 * 然后在数据库的写锁上等 —— 等的时候那条连接一直被占着。实测在 2 核 2G 的机器上，
 * 4 个人同时点「确认入库」就能把中位耗时顶到 5.2 秒、45% 请求报 500（P1008），
 * 而那时 load average 只有 0.2：**全在排队，没在算**。
 * 光把连接池放大到 20 也不对 —— 那只是把"5 秒快速失败"换成"排队 185~265 秒的缓慢失败"。
 *
 * 现在写事务在碰数据库之前先在这里排队：等待发生在 JS 里，不占连接、不占写锁，
 * 读始终能立刻拿到连接。
 *
 * 两条不显然但必须有的防线：
 *
 * 1. **队列不认上下文，只认顺序。** 曾用 `AsyncLocalStorage` 做"嵌套放行"，实测它会顺着
 *    HTTP keep-alive 套接字漏到后续请求上，让下一个写请求以为自己已在队列里、绕过排队直接抢锁
 *    （长连接客户端一压就出现整整齐齐 5.03 秒的事务，而每次新建连接的 curl 只要 181ms）。
 *    嵌套改为约定：内层一律把 `tx` 当参数传下去（`confirmInboundOrder(id, ctx, tx)`、
 *    `nextProductSku(executor)`），不开第二个事务。
 *
 * 2. **每一项都有硬看门狗。** 实测遇到过一次：某个事务在引擎里再也没返回（客户端、服务端、
 *    SQLite 都没报错，就是没有下文），而 FIFO 队列被它一个钉死 —— 之后所有写请求、
 *    甚至不入队的 `session.create` 都挂住，整个系统只剩读还能动。
 *    一个"没人报错的永久卡死"比十个 500 危险得多，所以这里对每项单独计时：
 *    超过 `WRITE_TX_HARD_LIMIT_MS` 就让这一项带着明确错误退出，队列继续走。
 *    注意这只放弃"等它"，数据库那边那个事务仍可能活着 —— 它是止损，不是根治。
 *
 * 根因已经在 2 核机上用 strace 钉死（不是猜测）：卡住时主线程在 epoll_wait，
 * Prisma 查询引擎的 8 个工作线程**全部停在 futex_wait 且超时参数是 NULL**，
 * 12 秒里没有任何一次 read/write/fsync —— 不是磁盘慢、不是 CPU 忙，是**引擎内部那把锁
 * 永远等不到信号**。同时日志里能看到 P1008（socket 超时）确实报了，但报完之后
 * 那把内部锁仍然被 parked 的线程持有，所以后面的写一个个撞上去，全挂。
 *
 * 结论：Prisma 的 SQLite 引擎**不能同时接两个写**。所以这里的规矩不是"优化"，是回避：
 * 同一时刻只让一个写进引擎，等待留在 JS 层 —— JS 层的等待是可以计时、可以放弃的，
 * 引擎层的那把 futex 不行。这也是为什么登录、审计这类单条写也要排队。
 */
let tail: Promise<unknown> = Promise.resolve();

/** 排队上界：超过它就明确拒绝，而不是让人对着转圈无限等 */
export const WRITE_QUEUE_MAX_WAIT_MS = Number(process.env.WRITE_QUEUE_MAX_WAIT_MS ?? 30_000);
/** 单个写事务的硬看门狗 */
export const WRITE_TX_HARD_LIMIT_MS = Number(process.env.WRITE_TX_HARD_LIMIT_MS ?? 35_000);

/**
 * 单条写语句也要排队 —— 不只是多语句事务。
 *
 * 理由是用一轮压测换来的：只把事务排进队列、让 `session.create`（登录）和审计写入照旧直接落库，
 * 结果卡死的那个事务永远不入队，看门狗一次也数不到它，
 * "写路径废了"的判断永远触发不了 —— 实测现象是登录 20 秒不返回、维护任务一条也没删掉、
 * 而 `NRestarts=0`，服务就那样挂着当僵尸（只有读还能动）。
 * SQLite 本来就只有一个写者，排队不会少做任何事，只会让等待变得可见、可计时、可放弃。
 */
export const queuedWrite = withWriteQueue;

/**
 * 当前排在队列里（含正在执行）的写任务。只为健康探针服务：
 * "读得动、写得卡"这种状态从外面看是 HTTP 200，只有队列深度与最老等待时间能把它说破。
 * 用 Set 而不是计数器：要知道的是**最老那个等了多久**，计数器给不出这个数。
 */
const queued = new Set<number>();

export function writeQueueStats(): { pending: number; oldestWaitMs: number } {
  if (queued.size === 0) return { pending: 0, oldestWaitMs: 0 };
  let oldest = Infinity;
  for (const t of queued) if (t < oldest) oldest = t;
  return { pending: queued.size, oldestWaitMs: Date.now() - oldest };
}

export function withWriteQueue<T>(fn: () => Promise<T>): Promise<T> {
  const queuedAt = Date.now();
  queued.add(queuedAt);
  const run = () => {
    const waited = Date.now() - queuedAt;
    if (waited > WRITE_QUEUE_MAX_WAIT_MS) {
      throw new AppError(
        `同时操作的人太多，排队超过 ${(WRITE_QUEUE_MAX_WAIT_MS / 1000).toFixed(0)} 秒，请稍后重试`,
        503,
        'BUSY',
      );
    }
    return withWatchdog(fn);
  };
  const next = tail.then(run, run);
  // 队列不能被一次失败带崩：上一个挂了，下一个照常开始
  tail = next.then(
    () => queued.delete(queuedAt),
    () => queued.delete(queuedAt),
  );
  return next;
}

/**
 * 单个写事务的硬看门狗。
 * 故意比 `TX_OPTIONS.timeout`（30 秒）晚一点：慢事务先由 Prisma 自己回滚，
 * 走到这里的是"连回滚都没发生"的真卡死。
 *
 * 措辞上没有说"数据未提交" —— 放弃等待不等于回滚，那一笔可能稍后才落下去。
 * 所以提示让人先确认状态再重试，这比给一个好看的假保证有用。
 *
 * 连续 `WRITE_QUEUE_SUICIDE_AFTER` 次看门狗开火 = 写路径已经废了：
 * 那个卡死的事务还在引擎里占着写锁，队列放行也只能让后面的接着撞上去，
 * 实测症状是"读全部正常、任何写（连登录）都再也不返回"，而且不会自己好。
 * 与其让机器挂着当僵尸，不如退出重启（Linux 交给 systemd 的 `Restart=always`，
 * Windows 由 `scheduleRelaunch` 拉起）——
 * 一次可预期的重启，比无限期的"打开页面能看、点什么都转圈"好得多。
 * 只放弃等待、不主动回滚，是因为回滚本身也要那把锁，等不到。
 */
let consecutiveTimeouts = 0;
export const WRITE_QUEUE_SUICIDE_AFTER = Number(process.env.WRITE_QUEUE_SUICIDE_AFTER ?? 2);

function withWatchdog<T>(fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  // 只要有一笔正常走完，计数就归零 —— 偶发慢一下不该走到重启那一步
  const done = Promise.resolve()
    .then(fn)
    .then((v) => {
      consecutiveTimeouts = 0;
      return v;
    });
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      consecutiveTimeouts++;
      console.warn(
        `[writeQueue] 一个写事务超过 ${WRITE_TX_HARD_LIMIT_MS / 1000} 秒没有返回（连续第 ${consecutiveTimeouts} 次），` +
          `放弃等待并放行队列（这一笔的结果要去页面上确认）`,
      );
      if (consecutiveTimeouts >= WRITE_QUEUE_SUICIDE_AFTER) {
        console.error(
          `[writeQueue] 写路径连续 ${consecutiveTimeouts} 次卡死，退出重启 —— ` +
            `继续挂着只会让所有写请求（包括登录）无限转圈`,
        );
        // 不走 shutdown()：它要做 WAL 检查点，而那把锁正是被卡住的东西。
        // 但**必须先把拉起器真的安排上、再退出**：Windows（主要部署形态）上没人会替我们把进程
        // 带回来；而 `spawn` 是异步的 —— 紧跟着 `process.exit` 会让子进程根本没被创建，
        // 日志写着"已安排拉起"、端口却再没人监听。等 'spawn' 事件再退。见 services/relaunch.ts。
        const bye = () => process.exit(1);
        scheduleRelaunch(`写路径连续 ${consecutiveTimeouts} 次卡死`).then(bye, bye);
      }
      reject(new AppError('这一笔操作超时，结果未知 —— 请先刷新确认状态，再决定是否重试', 503, 'BUSY'));
    }, WRITE_TX_HARD_LIMIT_MS);
    timer.unref?.();
  });
  return Promise.race([done, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
