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
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './lib/paths.mjs';
import { waitForDown } from './lib/wait-down.mjs';

const oldPid = Number(process.argv[2] || 0);

// 端口/PID 的规则统一在 lib/paths.mjs：这里必须取继承来的 process.env.PORT，
// 否则自检里一次崩溃自愈会去拉起**正式端口**的服务（那个进程占着正式库、还和实例抢端口）。
await waitForDown(oldPid);

const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'launch-hidden.mjs')], {
  cwd: ROOT,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
child.unref();
