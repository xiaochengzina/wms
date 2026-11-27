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

// **上界用 1 毫秒，不能用 0**：0 会让服务启动时那条"数据库可写"探针（`selfCheck()` 里
// 的 upsert + delete，现在也走队列）当场超时，`selfCheck` 抛错 → 进程在**还没 listen 之前**
// 就退出了，本脚本会报"临时实例起不来"而不是"测不到自愈"。这个坑是我把探针排进队列之后
// 自己踩出来的（以前探针裸写库，0 毫秒也无所谓）。
//
// 1 毫秒下启动能活，但一笔轻写（登录）有时也在 1 毫秒内跑完 → 触发自杀要靠**重写入**：
// 每次建一张几十台的入库单并确认，那个事务必定超过 1 毫秒。
// 自杀阈值这里必须是 **1**：实测设成 2 时根本凑不出"连续两次超时"——
// 轻写（登录）会成功并把计数清零，跑 30 轮全是 `503, 200, 503, 200` 的交替，
// 进程一直不死（`503` 说明看门狗确实每次都开火了）。
// 本条要验的是"自杀之后会不会自己活回来"，不是"连续几次才肯自杀"——
// 后者的语义由 `writeQueue` 自己的阈值常量保证，不在这儿重复测。
const inst = await startTempInstance({
  name: 'crash',
  demo: true,
  allowRelaunch: true,
  serverEnv: { WRITE_TX_HARD_LIMIT_MS: '1', WRITE_QUEUE_SUICIDE_AFTER: '1' },
});
let relaunchedPid = null;

try {
  ok(await healthy(inst.base), `临时实例正常起来了（端口 ${inst.port}）`);

  // 逼出自杀要靠"真的开写事务的那类请求"。两个坑都踩过：
  //   · 校验阶段就被拒的请求（400）**根本不开写事务** → 一笔都不会超时，
  //     第一版就是这样：登录没拿到 cookie，后面全是 400，进程永远不死。
  //   · 只打轻写（登录）会在 1 毫秒内偶尔跑完 → 死得慢，所以要给它更多轮次。
  // 于是每一轮都做两件事：登录（本身就是写：session.create），
  // 拿到 cookie 与仓库/库位之后再补一单 30 台的入库（最重的写事务）。
  let cookie = '';
  let whId = '';
  let locId = '';
  let down = false;
  let attempts = 0;
  const seen = [];
  while (attempts < 30 && !down) {
    attempts++;
    const lr = await fetch(`${inst.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: '123456' }),
    }).catch(() => null);
    seen.push(`login:${lr?.status ?? 'x'}`);
    if (lr?.status === 200) {
      cookie = (lr.headers.getSetCookie() ?? []).map((c) => c.split(';')[0]).join('; ');
      if (!whId) {
        try {
          const whs = await (await fetch(`${inst.base}/api/warehouses`, { headers: { Cookie: cookie } })).json();
          whId = whs?.[0]?.id ?? '';
          const locs = await (await fetch(`${inst.base}/api/warehouses/${whId}/locations`, { headers: { Cookie: cookie } })).json();
          locId = (locs?.items ?? locs)?.[0]?.id ?? '';
        } catch {
          /* 下一轮再试 */
        }
      }
      if (whId && locId) {
        const rows = Array.from(
          { length: 30 },
          (_, k) => `2026-11-28\t自愈自检机型X\ti7-1365U\t\t16+512\t5000\tZZ${Date.now()}${k}\t\t\t\t`,
        ).join('\n');
        const r = await fetch(`${inst.base}/api/inbound/quick`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ raw: rows, warehouseId: whId, locationId: locId }),
        }).catch(() => null);
        seen.push(`quick:${r?.status ?? 'x'}`);
      }
    }
    await sleep(120);
    down = !(await healthy(inst.base));
  }
  // 必须是"死在一笔写请求上"，而不是进程闲着自己退了（那样这条自检什么都没证明）。
  // 阈值 1 之下第一笔写（登录要建 session）就会触发自杀，所以连接会直接断或被回 503。
  ok(
    seen.some((s) => s.includes('503') || s.includes('x')),
    `进程是死在写请求上的（最近请求：${seen.join(', ')}）`,
  );
  ok(down, `打 ${attempts} 轮写入之后进程确实退出了（端口不再响应）；最近 ${seen.slice(-5).join(', ')}`);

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
