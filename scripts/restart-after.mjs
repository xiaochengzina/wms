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
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function readPort() {
  try {
    const envFile = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = envFile.match(/^\s*PORT\s*=\s*(\d+)/m);
    if (m) return Number(m[1]);
  } catch {
    /* 没有 .env 就用默认端口 */
  }
  return Number(process.env.PORT ?? 80);
}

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
