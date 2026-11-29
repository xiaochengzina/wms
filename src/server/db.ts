import { PrismaClient, Prisma } from '@prisma/client';
import { withWriteQueue } from './services/writeQueue.ts';

export const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG === '1' ? ['query', 'warn', 'error'] : ['warn', 'error'],
});

/**
 * 多语句写事务的唯一入口：先过写队列，再开数据库事务。
 *
 * 直接 `prisma.$transaction(...)` 也能跑，但那意味着"等写锁"发生在一条被占住的连接上 ——
 * 并发一高，池子被互相等待的事务占满，连读都要排队（实测 2 核机 4 个并发入库就成片超时）。
 * 队列把等待挪到 JS 里，连接只在真正干活时被占用。新增写事务请走这里，理由见
 * [./services/writeQueue.ts](./services/writeQueue.ts) 文件头。
 */
/**
 * 数据层执行句柄：**外层事务里的 tx，或全局 prisma**。
 *
 * 以前这些位置一律写 `any`（15 处），后果不是"少个提示"这么简单：
 * `tx.procuct.update` 这种拼错在 any 下编译通过、运行时才炸，
 * 而它炸的位置是"确认出库"这种已经改了库存一半的调用栈中间。
 * `Prisma.TransactionClient` 是 prisma 与事务客户端的公共子集，两种传法都合法，
 * 所以调用方也不再需要 `tx as any`。
 */
export type Tx = Prisma.TransactionClient;

export function writeTx<T>(
  cb: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> {
  return withWriteQueue(() => prisma.$transaction(cb, options));
}

let initialized = false;

/**
 * 数据库级调优（每次启动执行一次）。
 *
 * - WAL          : 允许"读不阻塞写"，多人同时查库存时不卡。这是**写进库文件头**的持久设置，
 *                  一次设定后所有连接都是 WAL，不需要每条连接重设。
 * - busy_timeout : 写锁冲突时最多等 5 秒再报错，避免局域网并发时偶发 SQLITE_BUSY。
 * - foreign_keys : SQLite 默认关闭外键，必须显式打开，否则级联删除失效。
 *
 * 后两条 Prisma 的 SQLite 连接器本来就会在**每条连接建立时**默认设成
 * `foreign_keys=1 / busy_timeout=5000`（实测并发 8 条连接全部为 1），这里显式写出来是为了
 * 让意图留在代码里，而不是依赖某个版本的默认值。
 *
 * 原来还有一行 `PRAGMA synchronous=NORMAL`，已去掉：PRAGMA 是连接级的，它只在初始化那条
 * 连接上生效，其余连接仍是 FULL —— 等于一个"看起来全局生效其实只影响一条连接"的开关。
 * 想全局设 synchronous 得走连接串，但实测 Prisma 的 SQLite URL 不认 `synchronous` 参数
 * （`?synchronous=1` 之后读回来仍是 2）。本系统写入量是"一个仓库每天几十笔"，
 * FULL 的额外 fsync 完全无感，而 FULL 才是"优雅关闭 + WAL 检查点"这套断电叙事该有的持久度。
 */
export async function initDatabase(): Promise<void> {
  if (initialized) return;
  // PRAGMA 语句会返回结果行，必须用 $queryRawUnsafe；用 $executeRawUnsafe 会报
  // "Execute returned results, which is not allowed in SQLite"
  await prisma.$queryRawUnsafe('PRAGMA journal_mode=WAL;');
  await prisma.$queryRawUnsafe('PRAGMA busy_timeout=5000;');
  await prisma.$queryRawUnsafe('PRAGMA foreign_keys=ON;');
  initialized = true;
}
