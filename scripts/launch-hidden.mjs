/**
 * 后台（隐藏窗口）启动服务。
 *
 * 由「启动服务(隐藏窗口).vbs」用 wscript 以隐藏方式调起，也可以直接：
 *   node scripts/launch-hidden.mjs
 *
 * 做三件事：
 *   1. 已经在跑就不重复启动（看 data/server.pid）
 *   2. 把服务作为**分离进程**拉起，窗口隐藏，输出重定向到 logs/server.log
 *   3. 记下 PID，方便停止逻辑精确关闭
 *
 * 启动失败（比如端口被占用）会弹一个系统消息框 —— 因为这时候没有控制台可看。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, readPort, pidFile, logFile } from './lib/paths.mjs';
import { webFreshness, describeFreshness } from '../src/server/lib/web-fresh.ts';

const LOG_FILE = logFile();
const LOG_DIR = path.dirname(LOG_FILE);
const PID_FILE = pidFile();

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 端口上应答的确实是本系统吗？
 *
 * **PID 活着不等于服务在跑**（2026-12-21 实际撞上）：正式实例早就退了，
 * Windows 把那个号发给了别的进程（这次是 msedge），于是只问 `isAlive` 的这里
 * 判定"已经在运行"、拒绝启动，还弹一个"要停止请用托盘"的框 ——
 * 而端口上根本没人听，症状是"服务起不来，但系统说它已经在跑"。
 * 所以判据是两件事：**那个号还在，并且那个端口确实在应答本系统的 /api/health**。
 */
async function servingHere(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json().catch(() => null);
    return !!j && typeof j.version === 'string';
  } catch {
    return false;
  }
}

/** 没控制台时用系统消息框提示（PowerShell 弹窗，不需要控制台） */
function alertBox(text, warn = true) {
  if (process.platform !== 'win32') {
    console.error(text);
    return;
  }
  const title = '笔记本仓库管理系统';
  const payload = Buffer.from(text, 'utf16le').toString('base64');
  const ps =
    'Add-Type -AssemblyName PresentationFramework;' +
    `$t=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${payload}'));` +
    `[System.Windows.MessageBox]::Show($t,'${title}','OK','${warn ? 'Warning' : 'Information'}')|Out-Null`;
  try {
    spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } catch {
    console.error(text);
  }
}

// ---------------------------------------------------------------- 已经在跑？
if (fs.existsSync(PID_FILE)) {
  const running = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  const port = readPort();
  if (running && isAlive(running) && (await servingHere(port))) {
    console.log(`服务已经在运行（PID ${running}），不必重复启动。`);
    alertBox(`服务已经在运行了。\n\n地址：http://localhost${port === 80 ? '' : `:${port}`}\n\n要停止请用托盘右键「停止服务」，或运行 node scripts/stop-server.mjs。`, false);
    process.exit(0);
  }
  if (running && isAlive(running)) {
    // 号还在但应答的不是本系统 —— 那个 PID 已经被别的进程用掉了，别拦着启动
    console.log(`  PID ${running} 那个进程还在，但端口 ${port} 上没有本系统在应答：`
      + '那个号已被别的进程用掉，按"未运行"处理（旧的 PID 文件会被替换）');
  }
  fs.rmSync(PID_FILE, { force: true });
}

// ---------------------------------------------------------------- 构建时效
/**
 * 要发出去的网页必须是当前代码构建的：源码比 `dist/web` 新就**先重建再启动**，
 * 重建失败就不启动（弹一个框说明），而不是默默把旧界面服务出去。
 *
 * 2026-11-30 的实际事故：一次界面变异测试还原了源码、没有重新构建，
 * 于是"源码是干净的、服务着的是带变异的旧构建"持续了约 8 分钟 —— 接口全绿、`git status` 干净、
 * 自检也全过，没有任何地方会说这件事。这条把那句话变成会响的断言。
 * 发布包里没有 `web/` 源码，判据自己会返回"无从比较"，不会在客户机器上尝试构建。
 */
{
  const why = describeFreshness(webFreshness(ROOT));
  if (why) {
    console.log(`  ${why}`);
    console.log('  正在重新构建 dist/web …');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (r.status !== 0) {
      alertBox(`前端重新构建失败，服务没有启动。

${why}

请手动执行：npm run build`);
      process.exit(1);
    }
    console.log('  构建完成。');
  }
}

// ---------------------------------------------------------------- 准备日志
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });

/**
 * 启动时轮转日志。
 *
 * 为什么只在启动时做：日志文件是被**服务子进程**持有并追加的（stdio 重定向到这个 fd），
 * 运行中改名/删除在 Windows 上会失败，即便成功也会出现"旧句柄继续往已被改名的文件里写、
 * 新文件一直空着"这种更难查的状态。真要在线轮转，得让服务端自己接管写入并用 reopen 信号，
 * 那是另一件事。
 *
 * 启动时轮转已经把增长封顶了：本系统每次升级/重启都会过一次这里，
 * 而"几个月不重启的局域网小服务"不是它的实际用法。维护任务里那句体积提醒保留，
 * 用来覆盖"确实长期不重启"那种情况。
 */
const LOG_MAX_BYTES = 32 * 1024 * 1024;
const LOG_KEEP = 3;
try {
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
    const stampName = LOG_FILE.replace(/\.log$/, `-${new Date().toISOString().slice(0, 10)}.log`);
    fs.renameSync(LOG_FILE, fs.existsSync(stampName) ? `${stampName}.${Date.now()}` : stampName);
    console.log(`  日志已轮转（超过 32MB）→ ${path.basename(stampName)}`);
  }
  // 归档太多也会把盘吃掉：只留最近 LOG_KEEP 份
  const archives = fs
    .readdirSync(LOG_DIR)
    .filter((f) => /^server-.*\.log/.test(f))
    .sort();
  for (const f of archives.slice(0, Math.max(0, archives.length - LOG_KEEP))) {
    fs.rmSync(path.join(LOG_DIR, f), { force: true });
  }
} catch (err) {
  // 轮转失败绝不能阻止启动——宁可日志变大，也不能让服务起不来
  console.warn('  日志轮转未完成：', err?.message ?? err);
}

const logFd = fs.openSync(LOG_FILE, 'a');
fs.writeSync(logFd, `\n===== ${new Date().toLocaleString('zh-CN')} 启动 =====\n`);

// ---------------------------------------------------------------- 拉起服务
// 走 boot.mjs：它会先检查 Node 版本，版本不够时给一句人话而不是崩在加载器里
const entry = path.join(ROOT, 'src', 'server', 'boot.mjs');

if (!fs.existsSync(entry)) {
  alertBox(`启动失败：缺少文件。\n\n${entry}`);
  process.exit(1);
}

// 两个关于"不弹窗口"的关键点：
//   1. 直接 `node <文件>.ts` —— Node 22.18+ 自带类型剥离，不再需要 tsx。
//      （以前走 tsx 的命令行入口会再 fork 一个 node 子进程，那个孙子进程会弹控制台，
//        所以当年特意用 `--import tsx`；现在这层顾虑连同 tsx 一起没了。）
//   2. 必须 detached: true，否则本进程一退出子进程就跟着没了；
//      detached 会让 Windows 给子进程建一个控制台，所以同时必须带 windowsHide: true
//      （对应 CREATE_NO_WINDOW），这样控制台被创建但不显示。
const child = spawn(process.execPath, [entry], {
  cwd: ROOT,
  windowsHide: true,
  detached: true,
  stdio: ['ignore', logFd, logFd],
});

// （原来这里还有个 `let exited` 只写不读：脚本在 unref 之后就退出了，拿不到这个信号）
child.on('exit', (code) => {

  if (code !== 0) {
    // 启动过程中就挂了，把日志尾巴弹出来
    let tail = '';
    try {
      const content = fs.readFileSync(LOG_FILE, 'utf8');
      tail = content.split('\n').slice(-12).join('\n');
    } catch {}
    alertBox(`服务启动失败（退出码 ${code}）。\n\n日志：${LOG_FILE}\n\n${tail}`);
  }
});

child.unref();
fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');

const port = readPort();
console.log(`已在后台启动，PID ${child.pid}`);
console.log(`  地址  http://localhost${port === 80 ? '' : `:${port}`}`);
console.log(`  日志  ${LOG_FILE}`);
console.log('  停止  托盘右键「停止服务」或 node scripts/stop-server.mjs');
