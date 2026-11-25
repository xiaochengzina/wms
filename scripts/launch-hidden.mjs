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
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const PID_FILE = path.join(ROOT, 'data', 'server.pid');

function readPort() {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (m) return Number(m[1]);
  }
  return Number(process.env.PORT ?? 80);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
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
  if (running && isAlive(running)) {
    const port = readPort();
    console.log(`服务已经在运行（PID ${running}），不必重复启动。`);
    alertBox(`服务已经在运行了。\n\n地址：http://localhost${port === 80 ? '' : `:${port}`}\n\n要停止请用托盘右键「停止服务」，或运行 node scripts/stop-server.mjs。`, false);
    process.exit(0);
  }
  fs.rmSync(PID_FILE, { force: true });
}

// ---------------------------------------------------------------- 准备日志
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });

const logFd = fs.openSync(LOG_FILE, 'a');
fs.writeSync(logFd, `\n===== ${new Date().toLocaleString('zh-CN')} 启动 =====\n`);

// ---------------------------------------------------------------- 拉起服务
const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const entry = path.join(ROOT, 'src', 'server', 'index.ts');

if (!fs.existsSync(tsxCli) || !fs.existsSync(entry)) {
  alertBox(`启动失败：缺少文件。\n\n${!fs.existsSync(tsxCli) ? tsxCli : entry}`);
  process.exit(1);
}

// 两个关于"不弹窗口"的关键点：
//   1. 用 node --import tsx 直接跑，**不要**走 tsx 的命令行入口 ——
//      tsx CLI 会再 fork 一个 node 子进程来跑 TS，而 tsx 自己 spawn 时没带 windowsHide，
//      那个孙子进程会弹出控制台窗口。之前用户看到的 node.exe 窗口就是它。
//   2. 必须 detached: true，否则本进程一退出子进程就跟着没了；
//      detached 会让 Windows 给子进程建一个控制台，所以同时必须带 windowsHide: true
//      （对应 CREATE_NO_WINDOW），这样控制台被创建但不显示。
const child = spawn(process.execPath, ['--import', 'tsx', entry], {
  cwd: ROOT,
  windowsHide: true,
  detached: true,
  stdio: ['ignore', logFd, logFd],
});

let exited = false;
child.on('exit', (code) => {
  exited = true;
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
