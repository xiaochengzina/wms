import { AppError } from '../lib/http.js';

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
 *    注意这只放弃"等它"，数据库那边那个事务仍可能活着 —— 它是止损，不是根治；
 *    根治要靠事务本身短、锁本身少。
 */
let tail: Promise<unknown> = Promise.resolve();

/** 排队上界：超过它就明确拒绝，而不是让人对着转圈无限等 */
export const WRITE_QUEUE_MAX_WAIT_MS = Number(process.env.WRITE_QUEUE_MAX_WAIT_MS ?? 30_000);
/** 单个写事务的硬看门狗 */
export const WRITE_TX_HARD_LIMIT_MS = Number(process.env.WRITE_TX_HARD_LIMIT_MS ?? 35_000);

export function withWriteQueue<T>(fn: () => Promise<T>): Promise<T> {
  const queuedAt = Date.now();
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
    () => undefined,
    () => undefined,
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
 */
function withWatchdog<T>(fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const done = Promise.resolve().then(fn);
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      console.warn(`[writeQueue] 一个写事务超过 ${WRITE_TX_HARD_LIMIT_MS / 1000} 秒没有返回，放弃等待并放行队列（这一笔的结果要去页面上确认）`);
      reject(new AppError('这一笔操作超时，结果未知 —— 请先刷新确认状态，再决定是否重试', 503, 'BUSY'));
    }, WRITE_TX_HARD_LIMIT_MS);
    timer.unref?.();
  });
  return Promise.race([done, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
