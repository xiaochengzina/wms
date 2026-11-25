/**
 * 停止后台服务（配合「启动服务(隐藏窗口).vbs」用）。
 *
 * 优先按 data/server.pid 精确结束；PID 文件丢了就按端口找。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function killTree(pid) {
  if (process.platform === 'win32') {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      process.kill(pid, 'SIGTERM');
    }
  }
}

// ---------------------------------------------------------------- 1. 按 PID
let pid = null;
if (fs.existsSync(PID_FILE)) {
  const recorded = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  if (recorded && isAlive(recorded)) {
    pid = recorded;
  } else {
    console.log('PID 文件已过期（服务可能已经手动关掉了），清理掉。');
    fs.rmSync(PID_FILE, { force: true });
  }
}

// ---------------------------------------------------------------- 2. 按端口兜底
if (!pid && process.platform === 'win32') {
  const port = readPort();
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
    const line = out
      .split(/\r?\n/)
      .find((l) => l.includes('LISTENING') && new RegExp(`[:.]${port}\\s`).test(l));
    if (line) {
      const candidate = Number(line.trim().split(/\s+/).pop());
      if (candidate && candidate !== process.pid) pid = candidate;
    }
  } catch {
    // netstat 不可用就算了
  }
}

if (!pid) {
  console.log('没有发现正在运行的服务。');
  process.exit(0);
}

// ---------------------------------------------------------------- 1. 先尝试优雅关闭（本机端点，数据落盘）
try {
  const res = await fetch(`http://127.0.0.1:${readPort()}/api/system/shutdown`, { method: 'POST' });
  if (res.ok) {
    // 等它自己退出（最多 10 秒）
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (!isAlive(pid)) {
        fs.rmSync(PID_FILE, { force: true });
        console.log(`已优雅停止服务（PID ${pid}），数据已落盘。`);
        process.exit(0);
      }
    }
  }
} catch {
  // 端点不可用（旧版本服务），走强杀
}

// ---------------------------------------------------------------- 2. 兜底：强制结束
try {
  killTree(pid);
  fs.rmSync(PID_FILE, { force: true });
  console.log(`已停止服务（PID ${pid}）。`);
} catch (err) {
  console.log(`停止失败：${err?.message ?? err}`);
  console.log('可以在任务管理器里找 node.exe 手动结束。');
  process.exit(1);
}
