import fs from 'node:fs';
import path from 'node:path';

/**
 * 同一份库只允许一个进程写（审查 P2-21）。
 *
 * 服务只靠 `listen()` 抢端口来防双开：把 `PORT` 改一下就能开第二个进程连同一份 `.db`。
 * 那时两件事同时失效 —— 写队列（它只在**本进程内**串行）与"单写者"假设，
 * 表现是余额与流水偶发对不上，而且没有任何日志会说"有第二个进程"。
 *
 * 为什么用**心跳锁**而不是 PID 锁：进程被 SIGKILL / 断电时来不及删锁，
 * 而崩溃自愈紧接着就要拉起新进程 —— 按 PID 判活会把这次拉起挡在门外；
 * 更糟的是 Windows 会把那个 PID 发给别的进程（本机今天真的发生过：
 * `data/server.pid` 里的号被 msedge 用掉了，启动脚本因此认为"服务还在跑"）。
 * 心跳锁不依赖 PID 身份：持有者每 10 秒盖一次时间戳，超过 30 秒没盖就是**上次那个进程已经没了**。
 */
const HEARTBEAT_MS = 10_000;
const STALE_MS = 30_000;

export interface DbLock {
  path: string;
  timer: NodeJS.Timeout | null;
}

/** 那个 PID 还活着吗（`kill(pid, 0)` 只做存在性检查，不发信号） */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lockPathFor(dbFile: string): string {
  return `${path.resolve(dbFile)}.lock`;
}

/**
 * 取锁。返回 null 表示**已经有别的进程在写这份库**，调用方应当拒绝启动并把话说清。
 *
 * `WMS_FORCE_START=1` 可以跳过（现场真的需要并行开两份时用它，
 * 但它跳过的是一道具有真实保护作用的闸，日志里会留一条警告）。
 */
export function acquireDbLock(dbFile: string): DbLock | null {
  const file = lockPathFor(dbFile);
  if (process.env.WMS_FORCE_START === '1') {
    console.warn('[lock] ⚠️ WMS_FORCE_START=1：跳过单实例检查。'
      + '若确实有第二个进程连着同一份库，写队列与单写者假设都不成立，余额可能偶发对不上。');
  }
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      const seen = JSON.parse(raw) as { at?: number; pid?: number; port?: number };
      const age = Date.now() - Number(seen.at ?? 0);
      // 两个条件同时成立才算"别人还在写"：心跳没过期，**而且那个进程确实还在**。
      // 只看心跳会有一个致命副作用：崩溃自愈是在进程被 SIGKILL 之后立刻拉起新进程的，
      // 那时锁上的时间戳还很新 —— 只看时间就会把自愈挡在门外（服务再也起不来）。
      // 加上 PID 判活之后：被杀掉的进程当场让位；PID 被系统复用给别的进程时，
      // 还有"心跳 30 秒"这条时间窗兜着（复用得正好落在 30 秒内的概率极低，
      // 而且真发生时表现是"拒绝启动 + 一句写明持有者 PID 的提示"，不是静默写坏数据）。
      const holderAlive = Number.isFinite(age) && age < STALE_MS && pidAlive(Number(seen.pid ?? -1));
      if (holderAlive && process.env.WMS_FORCE_START !== '1') {
        return null; // 调用方负责打印"谁在持有"并退出
      }
      console.warn(`[lock] 发现 ${Math.round(age / 1000)} 秒未更新的旧锁文件（PID ${seen.pid ?? '?'}），`
        + '判定为上次进程异常退出留下的，接管它');
    }
  } catch (err) {
    // 读不动锁文件时**不拦启动**：宁可少一道防线，也不要让机器在现场起不来
    console.warn('[lock] 读锁文件失败，跳过单实例检查：', (err as Error)?.message ?? err);
    return { path: file, timer: null };
  }

  const write = () => {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), port: Number(process.env.PORT ?? 0) }));
    } catch {
      /* 写不进去（只读盘、权限）就不检查，同上不拦启动的理由 */
    }
  };
  write();
  const timer = setInterval(write, HEARTBEAT_MS);
  timer.unref?.();
  return { path: file, timer };
}

/** 谁在持有这份库（给拒绝启动时那句提示用） */
export function dbLockHolder(dbFile: string): { pid?: number; port?: number; ageSec?: number } {
  try {
    const seen = JSON.parse(fs.readFileSync(lockPathFor(dbFile), 'utf8')) as { pid?: number; at?: number; port?: number };
    return { pid: seen.pid, port: seen.port, ageSec: Math.round((Date.now() - Number(seen.at ?? 0)) / 1000) };
  } catch {
    return {};
  }
}

export function releaseDbLock(lock: DbLock | null): void {
  if (!lock) return;
  if (lock.timer) clearInterval(lock.timer);
  try {
    const raw = fs.readFileSync(lock.path, 'utf8');
    // 只删自己那份：接管过旧锁之后，别的进程可能已经持有同名文件
    if (JSON.parse(raw)?.pid === process.pid) fs.rmSync(lock.path, { force: true });
  } catch {
    /* 删不掉就让它过期，心跳已经停了 */
  }
}
