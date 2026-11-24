import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG === '1' ? ['query', 'warn', 'error'] : ['warn', 'error'],
});

let initialized = false;

/**
 * 数据库级调优（每次启动执行一次）：
 * - WAL   : 允许"读不阻塞写"，多人同时查库存时不卡
 * - busy_timeout : 写锁冲突时最多等 5 秒再报错，避免局域网并发时偶发 SQLITE_BUSY
 * - foreign_keys : SQLite 默认关闭外键，必须显式打开，否则级联删除失效
 */
export async function initDatabase(): Promise<void> {
  if (initialized) return;
  // PRAGMA 语句会返回结果行，必须用 $queryRawUnsafe；用 $executeRawUnsafe 会报
  // "Execute returned results, which is not allowed in SQLite"
  await prisma.$queryRawUnsafe('PRAGMA journal_mode=WAL;');
  await prisma.$queryRawUnsafe('PRAGMA busy_timeout=5000;');
  await prisma.$queryRawUnsafe('PRAGMA foreign_keys=ON;');
  await prisma.$queryRawUnsafe('PRAGMA synchronous=NORMAL;');
  initialized = true;
}
