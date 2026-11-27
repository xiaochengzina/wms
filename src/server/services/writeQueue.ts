import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError } from '../lib/http.js';

/**
 * 写事务的排队处。
 *
 * 为什么需要：SQLite 只有一个写者。以前每个多语句写事务各自从连接池取一条连接，
 * 然后在数据库的写锁上等 —— 等的时候那条连接一直被占着。实测在 2 核 2G 的机器上，
 * 4 个人同时点「确认入库」就能把池子占满，连"每个请求都要查一次会话"的读也一起排队，
 * 中位耗时从 53ms 涨到 5.2 秒、45% 请求以 P1008（socket 超时）收场，而那时 CPU 是空的。
 *
 * 现在写事务在碰数据库之前先在这里排好：等待发生在 JS 里，不占连接、不占写锁，
 * 所以并发 20 个写请求只是依次执行，读始终能立刻拿到连接。
 *
 * AsyncLocalStorage 是用来认"已经在队列里再叫队列"的：写事务里再开一个写事务是合法的
 * （确认单据时顺手补一条流水之类）。纯 FIFO 遇到这种嵌套会自己等自己 —— 外层等内层跑完，
 * 而内层永远排在外层后面，表现是请求卡到超时，比慢更难查。
 *
 * 队列不会"一个卡住全卡住"：每个事务自己带 30 秒上界（`TX_OPTIONS`），排不进去也在
 * `WRITE_QUEUE_MAX_WAIT_MS` 处明确拒绝，所以队头不会无限占着位置。
 */
const insideQueue = new AsyncLocalStorage<boolean>();

/** 队列尾巴。只用来串顺序，不保存业务结果 */
let tail: Promise<unknown> = Promise.resolve();

/**
 * 排队上界。超过它就明确拒绝，而不是让人对着转圈的界面等：
 * 30 秒还排不进去，说明这台机器真的忙不过来，"稍后再试"比"无限等"诚实。
 */
export const WRITE_QUEUE_MAX_WAIT_MS = Number(process.env.WRITE_QUEUE_MAX_WAIT_MS ?? 30_000);

export function withWriteQueue<T>(fn: () => Promise<T>): Promise<T> {
  // 已经在队列里：直接跑，别再排一次队（见文件头那段）
  if (insideQueue.getStore()) return fn();

  const queuedAt = Date.now();
  const run = () => {
    if (Date.now() - queuedAt > WRITE_QUEUE_MAX_WAIT_MS) {
      throw new AppError(
        `同时操作的人太多，排队超过 ${(WRITE_QUEUE_MAX_WAIT_MS / 1000).toFixed(0)} 秒，请稍后重试`,
        503,
        'BUSY',
      );
    }
    return insideQueue.run(true, fn);
  };

  const next = tail.then(run, run);
  // 队列本身不能被一次失败带崩：上一个挂了，下一个照常开始
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
