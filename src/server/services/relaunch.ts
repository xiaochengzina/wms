/**
 * 进程崩了 / 自己选择退出之后，把服务再拉起来一次。
 *
 * 为什么需要这个文件：`writeQueue` 的自愈逻辑是"写路径连续卡死就 `process.exit(1)`"，
 * 那句注释写着"由 systemd/托盘重新拉起"——但**托盘不会拉起**（见 `restore.ts` 里同一段论证），
 * 全仓库也只有恢复流程认 `INVOCATION_ID`。也就是说在 Windows（本系统的主要部署形态）上，
 * 自愈机制自己制造了永久停服：进程没了，托盘图标还显示"运行中"，只剩读能动的假象都看不到。
 * 同样地，Node ≥15 把未处理的 Promise 拒绝**直接终止进程**（实测 v24），而服务端一个兜底都没装。
 *
 * 三条规矩：
 *   1. 有 systemd 看着就别自己 spawn —— 两个进程抢同一个端口，表现恰好是"崩完起不来了"。
 *   2. 自检的临时实例绝不自动拉起（`WMS_NO_RELAUNCH=1`）。否则一次自检崩溃就会去拉一个
 *      正式端口的孤儿进程，占着库文件让后续结构变更撞 `database is locked`。
 *   3. **连续崩到一定次数就放弃自愈**并说清"请人工启动"。不做这个刹车的话，
 *      一个必现的崩溃会变成无限重启循环，把日志刷满、把端口反复占放，比停在崩溃现场更难查。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../env.ts';

/** 放弃自愈的判据：这个时间窗内已经自愈过这么多次 */
const CRASH_WINDOW_MS = 5 * 60_000;
const CRASH_BUDGET = 3;

/**
 * 崩溃记录写在**数据库旁边**而不是固定的 `data/`：
 * 临时实例用 `WMS_DB_FILE` 把库指到 `.artifacts/` 下，跟着库走才不会被上一轮的临时实例污染，
 * 也才不可能让自检的崩溃读到正式部署的历史计数。
 */
function historyFile(): string {
  return path.join(path.dirname(config.dbFile), 'relaunch-history');
}

/** 被 systemd 托管：主进程一退出它就立刻拉回来 */
export function isSystemdSupervised(): boolean {
  return process.platform !== 'win32' && Boolean(process.env.INVOCATION_ID || process.env.SYSTEMD_EXEC_PID);
}

function recentCrashes(): number[] {
  try {
    const cutoff = Date.now() - CRASH_WINDOW_MS;
    return fs
      .readFileSync(historyFile(), 'utf8')
      .split('\n')
      .map((s) => Number(s))
      .filter((t) => Number.isFinite(t) && t > cutoff);
  } catch {
    return [];
  }
}

/**
 * 退出前调用：安排一个独立进程等本进程结束、端口释放后再拉一次。
 *
 * **返回 Promise，调用方必须等它落定再 `process.exit`。** 这不是讲究，是实测出来的：
 * 原来 `spawn(...)` 之后紧跟着就 exit(1)（同一个 tick），Windows 上那个 detached 子进程
 * 根本没被创建起来 —— 日志里"已安排自动拉起"照打，端口却再也没有人监听。
 * `spawn` 是异步的，`child.on('spawn')` 才是"真的拉起来了"的信号。
 *
 * 返回值：true = 子进程已创建；false = 没安排（交给 systemd / 自检关掉 / 已放弃自愈）。
 */
export function scheduleRelaunch(reason: string): Promise<boolean> {
  if (isSystemdSupervised()) return Promise.resolve(false);
  if (process.env.WMS_NO_RELAUNCH === '1') return Promise.resolve(false);

  const times = recentCrashes();
  const kept = [...times, Date.now()].slice(-CRASH_BUDGET);
  try {
    fs.writeFileSync(historyFile(), kept.join('\n'));
  } catch {
    /* 记不上也要继续，别因为刹车本身把退出流程卡住 */
  }
  if (times.length + 1 > CRASH_BUDGET) {
    console.error(
      `[relaunch] ${Math.round(CRASH_WINDOW_MS / 60_000)} 分钟内已经异常退出 ${times.length + 1} 次（最近一次：${reason}），` +
        `**不再自动拉起**。反复重启只会把日志刷满、把现场冲掉；请先看日志找出崩溃原因再手工启动。`,
    );
    return Promise.resolve(false);
  }

  // 本文件在 src/server/services 下，项目根要往上**三级**
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  return new Promise<boolean>((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'restart-after.mjs'), String(process.pid)], {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch (err) {
      console.error('[relaunch] 拉起器启动失败，需要人工启动服务：', err instanceof Error ? err.message : err);
      resolve(false);
      return;
    }
    // 等 'spawn' 事件，而不是"调用没抛异常"就算成功：
    // 调用方紧接着要 process.exit，早退一步子进程就没了（实测就是这样静默丢掉自愈的）
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    child.on('spawn', () => {
      console.log('[relaunch] 已安排在新进程退出后自动拉起服务（反复失败会自动放弃）');
      done(true);
    });
    child.on('error', (err) => {
      console.error('[relaunch] 拉起器启动失败，需要人工启动服务：', err.message);
      done(false);
    });
    // 兜底：拿不到事件（比如 stdio 被隔离的环境）也别把退出流程吊死
    setTimeout(() => done(false), 2000).unref?.();
  });
}

/** 清掉崩溃计数：正常对外服务之后就调它，让"自愈预算"只统计真正的连续崩溃 */
export function clearCrashHistory(): void {
  try {
    if (fs.existsSync(historyFile())) fs.rmSync(historyFile());
  } catch {
    /* 清不掉不影响运行 */
  }
}

let crashReported = false;

/**
 * 崩溃退出：先记日志，再安排拉起，最后走优雅关闭（把 WAL 落盘）。
 *
 * 为什么要走 `shutdown()` 而不是直接 `process.exit(1)`：`shutdown()` 会做
 * `wal_checkpoint(TRUNCATE)`，并且自带 8 秒看门狗——数据落盘和"进程一定退出"两件事都要，
 * 顺序是先落盘、落不进去就放弃落盘退出。
 */
async function crashExit(reason: string, err?: unknown): Promise<void> {
  if (crashReported) return;
  crashReported = true;
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err ?? '');
  console.error(`\n[fatal] ${reason}\n${detail}\n`);
  await scheduleRelaunch(reason);
  // 动态 import：index.ts 会加载路由，静态 import 会形成循环依赖
  const { shutdown } = await import('../index.ts');
  await shutdown(`崩溃自愈：${reason}`, 1);
  process.exit(1); // 走到这里说明 shutdown 被某种方式截住了，兜住它
}

/**
 * 进程级兜底。**必须在加载业务代码之前装上**（`boot.mjs` 调它），
 * 否则 `import` 阶段抛出的错误就没人接——而那种失败恰恰最需要一个明确的说法。
 */
export function installCrashHandlers(): void {
  process.on('unhandledRejection', (reason) => {
    void crashExit('未处理的 Promise 拒绝（Node ≥15 会因此终止进程）', reason);
  });
  process.on('uncaughtException', (err) => {
    void crashExit('未捕获的异常', err);
  });
}
