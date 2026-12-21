/**
 * 等旧服务真正退干净：进程没了 + 端口空了。
 *
 * 为什么单独一个文件：恢复流程（`restart-after.mjs`）原来还和升级流程（`upgrade-apply.mjs`，已于 2026-12-01 移除）
 * 都必须等这两件事，而"为什么要等"是同一条：旧进程还在退出过程中时端口仍被占用，
 * 这时直接起新进程会撞 `EADDRINUSE`，表现是"操作做完服务起不来了"，
 * 而界面上那个按钮已经显示成功。两份等待逻辑各写一遍，迟早有一份改了另一份忘改。
 *
 * 等待上限 60 秒：优雅关闭自己带 8 秒看门狗，60 秒是给"机器正忙 + 杀软在扫新建的 db 文件"
 * 留的余量，不是指望它真能等 60 秒。超时不报错，交给调用方决定（升级那侧会照样往下走，
 * 因为换文件与是否已有新进程无关，而新进程起不来的话 verifying 阶段会如实报出来）。
 */
import net from 'node:net';
import { readPort } from './paths.mjs';

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function portFree(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (free) => {
      s.destroy();
      resolve(free);
    };
    s.on('connect', () => done(false));
    s.on('error', () => done(true));
    setTimeout(() => done(true), 1000);
  });
}

/**
 * @param {number} oldPid 要等它消失的进程（0 = 只看端口）
 * @param {{ timeoutMs?: number, port?: number }} [opts]
 * @returns {Promise<{ ok: boolean, waitedMs: number, reason: string }>}
 */
export async function waitForDown(oldPid, opts = {}) {
  const port = opts.port ?? readPort(); // 端口/PID 的规则统一在 paths.mjs：自检的临时实例用的是运行时现挑的空闲端口
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const t0 = Date.now();
  // 端口连续空了多久了（0 = 还没空）。要的是"空得稳"，不是"某一瞬间没连上"
  let freeSince = 0;
  for (;;) {
    const free = await portFree(port);
    if (!free) freeSince = 0;
    else if (!freeSince) freeSince = Date.now();
    // **端口空了就算下干净了，哪怕那个 PID 还"活着"**：PID 号会被系统发给别的进程
    //（2026-12-21 实测：`isAlive` 对一个 msedge 返回 true），只等 PID 会白等满 60 秒
    // 并报出一句误导人的"PID 19628 还在"。真正会挡住新进程的是端口，不是号。
    if (freeSince && Date.now() - freeSince >= 1500) {
      const reused = oldPid && isAlive(oldPid);
      return {
        ok: true,
        waitedMs: Date.now() - t0,
        reason: reused ? `端口已空（PID ${oldPid} 那个号已被别的进程用掉，不再等它消失）` : '',
      };
    }
    if (!isAlive(oldPid) && free) return { ok: true, waitedMs: Date.now() - t0, reason: '' };
    if (Date.now() - t0 > timeoutMs) {
      const alive = isAlive(oldPid);
      return { ok: false, waitedMs: Date.now() - t0, reason: alive ? `PID ${oldPid} 还在` : `端口 ${port} 还被占着` };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
