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

async function bench(name, path, runs = 5, method = 'GET', body, opts = {}) {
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
  // 命中数断言：一条什么都搜不到的查询照样能"中位 130ms ✓"，于是压测其实在给空气计时。
  // （原来这里搜 q=LT0001，而历史搜索不含 SKU 字段，永远 0 条 —— 这条用例一直是空的。）
  if (opts.minTotal !== undefined) {
    const total = last?.data?.total ?? 0;
    if (total < opts.minTotal) {
      console.error(`✗ ${name} 只命中 ${total} 条（期望 ≥${opts.minTotal}）—— 这条计时没有意义`);
      process.exitCode = 1;
    }
  }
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
// 先拿一个真实存在的 SN：搜索用例必须有命中，否则计的是"扫完全表没找到"的时间
const snProbe = ((await raw('/api/stock/serials?status=IN_STOCK&pageSize=1')).data?.items ?? [])[0]?.sn ?? '';
if (!snProbe) {
  console.error('✗ 压测库里没有在库机器，搜索用例无法建立');
  process.exit(1);
}
// q=RKL0000 命中的是 RKL000001~RKL000099（单号 6 位序号），99 条就是这个模式的真值，
// 断言下限是为了"搜不到东西也算通过"那种空计时不溜过去
await bench('历史 关键字搜索（单号片段）', '/api/history?q=RKL0000&pageSize=20', 3, 'GET', undefined, { minTotal: 50 });
await bench('历史 按 SN 搜索', `/api/history?q=${snProbe}&pageSize=20`, 3, 'GET', undefined, { minTotal: 1 });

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
//
// 这一段原来压的是假东西：查询用了不存在的 `?sn=` 参数（这个接口只认 `?q=`），于是拿到的是
// 未过滤的第一台机器，而 SALE 从 v0.1.2 起必须挂客户 —— 建单必然失败，再拿 undefined 的 id
// 去 confirm 得 404，脚本却照样打 ✓。和"模糊测试统计写着出库 0 却全绿"是同一类失效：
// **压测必须断言自己真的压到了**。
const t0 = performance.now();
const ser = (await raw(`/api/stock/serials?q=${snBase}0`)).data;
const target = (ser?.items ?? []).find((x) => x.sn === `${snBase}0`);
if (!target) {
  console.error(`✗ 压测机 ${snBase}0 没查到，出库写入路径没被压到`);
  process.exitCode = 1;
}
const partnerId = ((await raw('/api/partners?type=CUSTOMER&pageSize=1')).data?.items ?? [])[0]?.id;
if (!partnerId) {
  console.error('✗ 库里没有客户档案，SALE 出库建不出来（压测库要先跑 prisma/seed.ts）');
  process.exitCode = 1;
}
const ob = await raw('/api/outbound', 'POST', {
  type: 'SALE',
  warehouseId: whId,
  partnerId,
  lines: [{ productId: target.productId, qty: 1, unitPriceCents: 100000, snList: [`${snBase}0`] }],
});
if (ob.status !== 200 || !ob.data?.id) {
  console.error(`✗ 出库建单失败 ${ob.status}：${JSON.stringify(ob.data).slice(0, 120)}`);
  process.exitCode = 1;
}
const t1 = performance.now();
const obc = await raw(`/api/outbound/${ob.data?.id}/confirm`, 'POST');
if (obc.status !== 200) {
  console.error(`✗ 出库确认失败 ${obc.status}：${JSON.stringify(obc.data).slice(0, 120)}`);
  process.exitCode = 1;
} else {
  console.log(
    `✓ 出库 创建+确认                        总耗时 ${(performance.now() - t0).toFixed(0)}ms（其中确认 ${(performance.now() - t1).toFixed(0)}ms）`,
  );
}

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
