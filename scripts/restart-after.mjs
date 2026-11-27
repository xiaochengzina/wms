/**
 * 恢复数据库之后把服务重新拉起来。
 *
 * 由服务自己在退出前分离启动（`src/server/services/restore.ts`）。为什么要等：
 * 旧进程还在退出过程中时端口仍被占用，这时直接启动新进程会撞 EADDRINUSE，
 * 结果是**恢复完服务起不来**，而用户以为已经好了。
 *
 * 用法：node scripts/restart-after.mjs <旧进程PID>
 *
 * 托盘只负责显示状态、不会自动拉起外部退出的进程，所以这一段是恢复流程的必要环节。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { ROOT, readPort } from './lib/paths.mjs';

const oldPid = Number(process.argv[2] || 0);

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function portFree(port) {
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

// 端口/PID 的规则统一在 lib/paths.mjs：这里必须取继承来的 process.env.PORT，
// 否则自检里一次崩溃自愈会去拉起**正式端口**的服务（那个进程占着正式库、还和实例抢端口）。
const port = readPort();
const deadline = Date.now() + 60_000;

while (Date.now() < deadline) {
  const t0 = Date.now();
  if (alive(oldPid)) {
    // 旧进程还在：等它退出（优雅关闭最多 8 秒，这里给足余量）
  } else if (!(await portFree(port))) {
    // 端口还没释放：连接还挂着，起了也是 EADDRINUSE
  } else {
    break;
  }
  await new Promise((r) => setTimeout(r, 500));
}

const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'launch-hidden.mjs')], {
  cwd: ROOT,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
child.unref();
