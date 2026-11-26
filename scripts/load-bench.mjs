/**
 * 规模压测：模拟 10,000 台机器 + 频繁出入库下的关键接口耗时。
 *
 * 用法：先起一个指向压测库的服务，再跑本脚本。
 *   WMS_DB_FILE=… PORT=8085 HTTPS=0 npm start &   # 或者任意端口
 *   node scripts/load-bench.mjs [baseUrl]
 */
// 端口跟着服务走：原来写死 8085，改了 PORT 的人压测时打到的是另一个（或不存在的）实例
const port = process.env.PORT ?? 80;
const BASE = process.argv[2] ?? `http://127.0.0.1:${port}`;

let cookie = '';
async function raw(path, method = 'GET', body) {
  const t0 = performance.now();
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) cookie = kv;
  }
  const text = await res.text();
  const ms = performance.now() - t0;
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, ms, data, bytes: text.length };
}

async function bench(name, path, runs = 5, method = 'GET', body) {
  const times = [];
  let last = null;
  for (let i = 0; i < runs; i++) {
    last = await raw(path, method, body);
    times.push(last.ms);
  }
  times.sort((a, b) => a - b);
  const med = times[Math.floor(times.length / 2)];
  const max = times[times.length - 1];
  const extra =
    last?.data?.total !== undefined ? `共 ${last.data.total} 条` : last?.data?.items?.length !== undefined ? `${last.data.items.length} 条` : `${(last.bytes / 1024).toFixed(0)}KB`;
  const flag = med > 1000 ? '⚠️' : med > 300 ? '  ' : '✓ ';
  console.log(`${flag} ${name.padEnd(34)} 中位 ${med.toFixed(0).padStart(6)}ms   最大 ${max.toFixed(0).padStart(6)}ms   ${extra}`);
  return { name, med, max };
}

console.log(`\n规模压测 ${BASE}\n（10,000 台机器 / 21,000 张单据 / 30,000 条流水 / 40,000 条审计）\n`);

const login = await raw('/api/auth/login', 'POST', { username: 'admin', password: '123456' });
if (login.status !== 200) {
  console.error('登录失败', login.data);
  process.exit(1);
}

console.log('— 高频读（大屏 30 秒轮询 / 列表翻页）—');
await bench('大屏 /stock/screen', '/api/stock/screen', 6);
await bench('机型统计 /stock/model-stats', '/api/stock/model-stats', 5);
await bench('机型统计（按内存+硬盘细分）', '/api/stock/model-stats?byRam=1&byDisk=1', 5);
await bench('库位查询 第1页', '/api/stock/serials?pageSize=50', 5);
await bench('库位查询 第100页', '/api/stock/serials?page=100&pageSize=50', 3);
await bench('库位查询 按CPU过滤', '/api/stock/serials?cpu=i7&pageSize=50', 3);
await bench('库位查询 按备注搜索', '/api/stock/serials?q=自提&pageSize=50', 3);
await bench('待还清单 /loans', '/api/loans', 5);

console.log('\n— 历史记录（合并两张表 + 内存排序）—');
await bench('历史 第1页（20条/页）', '/api/history?pageSize=20', 5);
await bench('历史 第50页', '/api/history?page=50&pageSize=20', 3);
await bench('历史 第200页（深分页）', '/api/history?page=200&pageSize=20', 3);
await bench('历史 排除已作废 第1页', '/api/history?status=VALID&pageSize=20', 3);
await bench('历史 关键字搜索', '/api/history?q=LT0001&pageSize=20', 3);

console.log('\n— 对账 / 导出 —');
await bench('对账 /stock/verify', '/api/stock/verify', 3);
await bench('导出 历史 Excel', '/api/history/export.xlsx', 2);
await bench('导出 机型统计 Excel', '/api/stock/model-stats/export.xlsx', 3);

console.log('\n— 写入（一次完整入库 / 出库确认）—');
const wh = (await raw('/api/warehouses')).data;
const whId = Array.isArray(wh) ? wh[0].id : wh.id;
const locs = (await raw(`/api/warehouses/${whId}/locations`)).data;
const locId = (Array.isArray(locs) ? locs : locs.items)[0].id;

const snBase = 'BENCH' + Date.now().toString(36).toUpperCase();
{
  const times = [];
  for (let i = 0; i < 5; i++) {
    const r = await raw('/api/inbound/quick', 'POST', {
      raw: '',
      model: '压测机型 X1',
      cpu: 'i7-9999',
      gpu: '',
      ram: '16G',
      disk: '512G',
      costYuan: 1000,
      sn: `${snBase}${i}`,
      handler: 'bench',
      warehouseId: whId,
      locationId: locId,
    });
    times.push(r.ms);
    if (r.status !== 200) console.log('  入库失败：', JSON.stringify(r.data).slice(0, 120));
  }
  times.sort((a, b) => a - b);
  console.log(`✓ 入库 quick（建单+确认+流水）           中位 ${times[2].toFixed(0)}ms   最大 ${times[4].toFixed(0)}ms`);
}

// 出库：创建 + 确认
const t0 = performance.now();
const ser = (await raw(`/api/stock/serials?sn=${snBase}0`)).data;
const ob = await raw('/api/outbound', 'POST', {
  type: 'SALE',
  warehouseId: whId,
  lines: [{ productId: ser.items[0].productId, qty: 1, unitPriceCents: 100000, snList: [`${snBase}0`] }],
});
const obc = await raw(`/api/outbound/${ob.data.id}/confirm`, 'POST');
console.log(`✓ 出库 创建+确认                        总耗时 ${(performance.now() - t0).toFixed(0)}ms   状态 ${obc.status}`);

console.log('\n— 并发（模拟 4 人同时操作）—');
const conc = await Promise.all(
  Array.from({ length: 4 }, () => raw('/api/stock/screen')),
);
console.log(`  4 并发大屏刷新：${conc.map((c) => c.ms.toFixed(0) + 'ms').join(' / ')}`);

const concWrite = await Promise.all(
  Array.from({ length: 4 }, (_, i) =>
    raw('/api/inbound/quick', 'POST', {
      raw: '',
      model: '压测机型 X1',
      cpu: 'i7-9999',
      ram: '16G',
      disk: '512G',
      costYuan: 1000,
      sn: `BENCHC${Date.now().toString(36)}${i}`,
      handler: 'bench',
      warehouseId: whId,
      locationId: locId,
    }),
  ),
);
console.log(`  4 并发入库：${concWrite.map((c) => `${c.status} ${c.ms.toFixed(0)}ms`).join(' / ')}`);

console.log('\n判定线：中位 >300ms 需要关注，>1000ms 必须优化。\n');
