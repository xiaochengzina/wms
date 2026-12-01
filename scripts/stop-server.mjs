/**
 * 停止后台服务（给托盘、`npm run stop`、以及发布包里的「更新数据库结构」/「重置数据」用）。
 *
 * 三条路按"够得着谁"排序：
 *   0. **按端口优雅停服**：探 `/api/health`，应答就打 `/api/system/shutdown`，再等端口静默。
 *      这条路不需要 PID 文件，也是 **systemd 部署唯一走得通的**（见下面那条注释）。
 *   1. 按 `data/server.pid` 精确结束；
 *   2. Windows 上再按端口 `netstat` 找 PID 兜底。
 *
 * 退出码是这条脚本的**产品行为**，不是日志：`更新数据库结构.sh` 靠它决定要不要动结构。
 * 所以最后分成两种"没停成"：端口上**没人** → 0（本来就没跑，不算失败）；
 * 端口上**有人但停不掉** → 非 0，让调用方停手 —— 对着活动连接改库（或 `mv` 掉正在写的库文件）
 * 比"停不下来"严重得多。
 *
 * 原来只有第 1、2 条，而第 2 条写的是 `process.platform === 'win32'`：
 * **PID 文件只有 `launch-hidden.mjs` 会写**（Windows 托盘那条路），服务端自己从不写 ——
 * 于是 systemd（`ExecStart=node src/server/boot.mjs`）下第 1 条没有文件可读、第 2 条又不认 Linux，
 * 它打印一句"没有发现正在运行的服务"就**返回 0**。2026-12-01 在 Linux 上实测到这条：
 * 服务在 8095 上应答得好好的，壳却以为停好了，然后照旧改结构。
 */
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { readPort, pidFile } from './lib/paths.mjs';

const PID_FILE = pidFile();
const PORT = readPort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 端口上是不是本系统的服务在应答（连不上、超时、非 2xx 都算"没有"） */
async function healthy() {
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 0. 按端口优雅停服
const wasOnPort = await healthy();
if (wasOnPort) {
  try {
    await fetch(`${BASE}/api/system/shutdown`, { method: 'POST', signal: AbortSignal.timeout(4000) });
  } catch {
    // 端点打不通也别就此放弃：后面还有 PID 那条路
  }
  let wentQuietAt = -1;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (!(await healthy())) {
      wentQuietAt = i;
      break;
    }
  }
  if (wentQuietAt >= 0) {
    /**
     * **静默不等于停住了。** 有守护进程时它会自己活回来：systemd 的 `Restart=always`
     * （`RestartSec=3`）、以及本系统自己的崩溃自愈都会这么做。
     * 2026-12-01 在 systemd 下实测到这一格：优雅停服后端口 0.25 秒内就静默，脚本判成功退 0，
     * 3 秒后服务回来了，而「更新数据库结构.sh」正对着它改表。
     * 所以静默之后再守 10 秒（比默认 `RestartSec` 宽）：谁要是把它拉回来，这里就如实失败，
     * 让调用方去 `systemctl stop` —— 而不是假装世界安静。
     * 代价是一次成功的停服从"立刻返回"变成"约 10 秒返回"，这个脚本每次装机/升级只跑一遍，值。
     */
    const quietUntil = Date.now() + 10_000;
    let revived = false;
    while (Date.now() < quietUntil) {
      await sleep(1000);
      if (await healthy()) {
        revived = true;
        break;
      }
    }
    if (!revived) {
      fs.rmSync(PID_FILE, { force: true });
      console.log(`已优雅停止服务（端口 ${PORT}），数据已落盘，静默 10 秒没有复活。`);
      process.exit(0);
    }
    console.log(`⚠ 服务停下后又被拉回来了（端口 ${PORT} 重新应答）—— 它头上有守护进程：`);
    console.log(`  systemd 的 Restart=always，或本系统自己的崩溃自愈。这种情况下本脚本没法真的停住它。`);
    if (fs.existsSync(PID_FILE)) {
      // 有 PID 文件时继续往下走，走强杀那条路（自愈的父进程会一起收掉）
    } else {
      console.log('  请改用：sudo systemctl stop wms  （清掉自愈循环可再跑 sudo systemctl reset-failed wms）');
      console.log('  「更新数据库结构」/「重置数据」会因此拒绝继续 —— 对着活动连接改库才是会丢数据的那种。');
      process.exit(1);
    }
  }
  console.log(`⚠ 端口 ${PORT} 上的服务收到 shutdown 之后仍在应答（等了 15 秒）。`);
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

// ---------------------------------------------------------------- 2. 按端口兜底（只有 Windows 有 netstat 那条路）
if (!pid && process.platform === 'win32') {
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
    const line = out
      .split(/\r?\n/)
      .find((l) => l.includes('LISTENING') && new RegExp(`[:.]${PORT}\\s`).test(l));
    if (line) {
      const candidate = Number(line.trim().split(/\s+/).pop());
      if (candidate && candidate !== process.pid) pid = candidate;
    }
  } catch {
    // netstat 不可用就算了
  }
}

if (!pid) {
  if (wasOnPort) {
    // 这一支**不能返回 0**：调用方（发布包里那两个壳）靠退出码决定要不要动数据库结构。
    console.log('✗ 停不掉：端口上有服务在应答，但既没有可用的 PID 文件，优雅关闭也没让它退场。');
    console.log(`  systemd 部署请用 \`sudo systemctl stop wms\`；`);
    console.log(`  或者确认 ${PORT} 端口上跑的是不是别的东西（那种情况下更不该动它的库）。`);
    process.exit(1);
  }
  console.log('没有发现正在运行的服务。');
  process.exit(0);
}

// ---------------------------------------------------------------- 3. 兜底：强制结束
// 走到这里说明端口那边没应答（服务卡住、或它是旧版本没有 shutdown 端点），但进程确实在。
try {
  killTree(pid);
  fs.rmSync(PID_FILE, { force: true });
  console.log(`已停止服务（PID ${pid}）。`);
} catch (err) {
  console.log(`停止失败：${err?.message ?? err}`);
  console.log('可以在任务管理器里找 node.exe 手动结束。');
  process.exit(1);
}
