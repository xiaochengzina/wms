/**
 * 崩溃自愈自检：写路径卡死导致进程退出之后，服务必须**自己回来**。
 *
 * 为什么单独一条：`writeQueue` 的"连续卡死就 exit(1)"这一步，注释写着"由 systemd/托盘重新拉起"，
 * 但 Windows（本系统的主要部署形态）上没有人会替它拉 —— 托盘只更新图标状态。
 * 于是那次"自愈"实际把"一个卡死的写"升级成了"整套系统永久停服"，而且**所有现有自检都测不到**：
 * 它们都是"服务活着的时候接口对不对"，没有一条问"服务死了还会活过来吗"。
 * 这条就是补那个盲区。它是**会失败**的断言：把 `scheduleRelaunch` 调用删掉，本条立刻红。
 *
 * 触发方式：把看门狗上界压到 1 毫秒、自杀阈值设成 1 次，然后打一个写请求（登录就是写）。
 * 这样第一笔写必然超过上界 → 触发自杀，不需要人工制造真正的引擎死锁。
 *
 * 用法：node scripts/crash-restart-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startTempInstance } from './lib/instance.mjs';

let fails = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const healthy = async (base) => {
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
};

// 上界压到 **0**：`setTimeout(fn, 0)` 在下一个宏任务就开火，而任何真写至少要走一轮 IO，
// 所以第一笔写必然被判超时。别用 1 毫秒 —— 实测登录在 1 毫秒内跑完了，
// 于是"进程从未死过"，而"服务还活着"那条断言会当成自愈成功（假绿）。
// **只能加在服务进程上** —— 建库和 seed 用的是同一份 env，
// 而 `prisma/seed.ts` 真的经过 writeTx（它 import 了 queuedWrite），设在总 env 上会得到
// "自检还没开始，灌数据就把自己灌死了"这种完全看不懂的失败。
const inst = await startTempInstance({
  name: 'crash',
  demo: true,
  allowRelaunch: true,
  serverEnv: { WRITE_TX_HARD_LIMIT_MS: '0', WRITE_QUEUE_SUICIDE_AFTER: '1' },
});
let relaunchedPid = null;

try {
  ok(await healthy(inst.base), `临时实例正常起来了（端口 ${inst.port}）`);

  // 反复打写请求直到进程真的死掉。一笔就中是运气：上界 0 毫秒时，
  // 如果 IO 恰好在定时器之前返回，那一笔就正常完成了（实测登录确实会这样溜过去）。
  // 这里要问的是"卡死会不会导致自杀"，所以要把它逼到死，而不是赌一次。
  let down = false;
  let attempts = 0;
  const seen = [];
  while (attempts < 25 && !down) {
    attempts++;
    const r = await fetch(`${inst.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: '123456' }),
    })
      .then((x) => x.status)
      .catch(() => '连接被断开');
    seen.push(r);
    await sleep(200);
    down = !(await healthy(inst.base));
  }
  ok(down, `打 ${attempts} 笔写之后进程确实退出了（端口不再响应）；返回依次是 ${seen.slice(-4).join(', ')}`);

  // 拉起器要等旧进程结束 + 端口释放，再走一遍后台启动（boot.mjs → 监听），给到 60 秒
  let backUp = false;
  for (let i = 0; i < 120 && !backUp; i++) {
    backUp = await healthy(inst.base);
    if (!backUp) await sleep(500);
  }
  // 没死过就谈不上"活回来"：必须把它算失败，否则"进程一直好好的"会被读成自愈成功
  if (!down) ok(false, '没能触发自杀，自愈与否无从判定（见上一条）');
  else ok(backUp, '崩溃后 60 秒内服务自己回来了（这才叫自愈，不是"退出交给别人拉起"）');

  // 回收被拉起来的那个进程：它不在 inst.server 里，得按 PID 文件收，
  // 否则会留一个占着临时库的孤儿进程，后续结构变更全撞 database is locked
  const pidFile = path.join(path.dirname(inst.dbFile), 'server.pid');
  if (fs.existsSync(pidFile)) {
    relaunchedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    ok(relaunchedPid > 0, `自愈走的是后台启动那条路，留下了 PID 文件（${relaunchedPid}）`);
    // 临时实例的 PID 必须落在临时目录里：写死 <项目>/data 的话，
    // 自愈会把**正式实例**的 PID 文件顶掉，之后 npm run stop 就砍不到真正在跑的进程
    ok(
      path.dirname(pidFile) === inst.tmpDir,
      `PID 文件跟着库走（在 ${path.relative(process.cwd(), path.dirname(pidFile)) || '.'} 下），没有覆盖正式那份`,
    );
  } else {
    ok(false, `没找到自愈进程的 PID 文件（${pidFile}），无法确认它跑在临时目录`);
  }
} finally {
  if (relaunchedPid) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(relaunchedPid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        process.kill(relaunchedPid, 'SIGTERM');
      }
      await sleep(600);
    } catch {
      /* 已经退了 */
    }
  }
  await inst.stop();
}

console.log(fails ? `\n✗ 崩溃自愈自检：${fails} 项不通过` : '\n✓ 崩溃自愈自检通过（写路径自杀后服务会自己回来）');
process.exit(fails ? 1 : 0);
