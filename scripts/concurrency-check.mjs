/**
 * 并发自检：几个人同时做入库，服务必须既不错、也不把账写歪。
 *
 * 为什么要单独一条：接口回归 332 项全是串行打的。串行下永远测不到
 * "几个人同时点确认"这种只在并发里出现的问题 —— 实测在 2 核 2G 的机器上，
 * 4 个并发入库能把中位耗时顶到 5.2 秒、45% 请求报 500（P1008 socket 超时），
 * 而那时 288 项依然全绿。这条就是补那个盲区。
 *
 * 用法：node scripts/concurrency-check.mjs [会话数] [每会话轮数]
 *   默认 6 × 4；想复现更狠的现场可以 `node scripts/concurrency-check.mjs 16 5`
 */
import { checkTarget } from './lib/instance.mjs';

const SESSIONS = Number(process.argv[2] ?? 6);
const ROUNDS = Number(process.argv[3] ?? 4);
// 并发请求的等待上界：修复后实测 p95 在几十毫秒级，这里给到 2.5 秒是"塌回去一定抓得到、
// 机器忙又不至于假红"之间的距离
const P95_LIMIT_MS = 2500;

let fails = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails++;
};

const inst = await checkTarget({ name: 'concurrency', demo: true });
const BASE = inst.base;

async function call(ctx, path, method = 'GET', body) {
  const h = { Cookie: ctx.cookie };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const t0 = performance.now();
  const res = await fetch(BASE + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: h });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) ctx.cookie = kv;
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { ms: performance.now() - t0, status: res.status, json, text };
}

async function login() {
  const ctx = { cookie: '' };
  const r = await call(ctx, '/api/auth/login', 'POST', { username: 'admin', password: '123456' });
  if (r.status !== 200) throw new Error(`登录失败 ${r.status}：${r.text.slice(0, 120)}`);
  return ctx;
}

const seed = await login();
const warehouse = (await call(seed, '/api/warehouses')).json[0];
const locations = (await call(seed, `/api/warehouses/${warehouse.id}/locations`)).json;
const locArr = locations.items ?? locations;
ok(locArr.length > 0, `演示数据里有仓库与 ${locArr.length} 个库位（否则并发打不到真实路径）`);

const before = await call(seed, '/api/stock/verify');
ok(before.json?.ok === true, `并发之前对账是平的（重算 ${before.json?.checked ?? '?'} 项）`);
const inStockBefore = (await call(seed, '/api/stock/serials?status=IN_STOCK&pageSize=1')).json?.total ?? 0;

// 每轮：一台机器粘贴入库（同一型号 → 抢同一个余额行，这才是真实柜台的形状），
// 中间夹一次大屏刷新与一次列表查询 —— 读写混在一起才看得出谁在等谁
async function worker(id) {
  const ctx = await login();
  const res = [];
  for (let i = 0; i < ROUNDS; i++) {
    const sn = `CC${Date.now().toString(36).toUpperCase()}${id}${i}`;
    const raw = [
      '2026-11-27',
      '并发自检型号',
      'i7-1365U',
      '',
      '16+512',
      '6999',
      sn,
      '并发自检',
      '',
      '',
      '',
      '并发自检客户',
    ].join('\t');
    res.push(await call(ctx, '/api/inbound/quick', 'POST', { raw, warehouseId: warehouse.id, locationId: locArr[i % locArr.length].id }));
    res.push(await call(ctx, '/api/stock/screen'));
    res.push(await call(ctx, '/api/stock/serials?status=IN_STOCK&pageSize=20&page=1'));
  }
  return res;
}

const t0 = Date.now();
const all = (await Promise.all(Array.from({ length: SESSIONS }, (_, i) => worker(i)))).flat();
const wall = (Date.now() - t0) / 1000;

const fives = all.filter((r) => r.status >= 500);
const fours = all.filter((r) => r.status >= 400 && r.status < 500);
const times = all.filter((r) => r.status < 400).map((r) => r.ms).sort((a, b) => a - b);
const p95 = times[Math.floor(times.length * 0.95)] ?? 0;
const pMax = times[times.length - 1] ?? 0;

ok(fives.length === 0, `${SESSIONS} 个并发会话 × ${ROUNDS} 轮共 ${all.length} 次请求，5xx = ${fives.length} 次（业务拒绝 ${fours.length} 次）`);
for (const r of fives.slice(0, 3)) console.log(`      ↳ HTTP ${r.status} ${r.text.slice(0, 130)}`);
ok(p95 < P95_LIMIT_MS, `p95 = ${p95.toFixed(0)}ms（上界 ${P95_LIMIT_MS}ms），最大 ${pMax.toFixed(0)}ms，墙钟 ${wall.toFixed(1)}s`);

// 断言"确实并发写进去了"：请求全绿但一条都没落库，就等于在测空气
const after = await call(seed, '/api/stock/verify');
const inStockAfter = (await call(seed, '/api/stock/serials?status=IN_STOCK&pageSize=1')).json?.total ?? 0;
ok(
  inStockAfter - inStockBefore === SESSIONS * ROUNDS,
  `在库数从 ${inStockBefore} 增加到 ${inStockAfter}，正好 +${SESSIONS * ROUNDS} 台（证明并发写真的落库了）`,
);
ok(after.json?.ok === true, `并发之后对账仍然是平的（重算 ${after.json?.checked ?? '?'} 项，差异 ${(after.json?.issues ?? []).length} 条）`);
for (const iss of (after.json?.issues ?? []).slice(0, 3)) console.log('      ↳ ' + JSON.stringify(iss).slice(0, 160));

if (process.env.WMS_URL) {
  console.log('  （外部实例，不关闭）');
} else {
  await inst.stop();
}
console.log(fails ? `\n✗ 并发自检：${fails} 项不通过` : '\n✓ 并发自检通过');
process.exit(fails ? 1 : 0);
