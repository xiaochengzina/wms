/**
 * 压测数据生成：模拟 10,000 台机器、频繁出入库的真实规模。
 *
 * 规模设定（按用户描述的场景）：
 *   - 型号数 = 机器数 / 50（一万台 → 200 个；WMS_LT_MACHINES=1000 → 20 个）
 *   - 10,000 台机器（在库 ~8,000，其余借出/维修/已售/报废）
 *   - 出入库频繁：入库单 12,000 张 + 出库单 9,000 张（含归还再入）
 *   - 库存流水 ~30,000 条，审计日志 ~40,000 条
 *
 * 用法（两步，缺一不可）：
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db npm run prisma -- db push
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db node prisma/seed.ts                 # 基础资料（账号）
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db node scripts/make-loadtest.mjs
 *   WMS_DB_FILE=… PORT=8085 HTTPS=0 npm start &   # 或者任意端口
 *   node scripts/load-bench.mjs http://127.0.0.1:8085
 *
 * 注意路径要**绝对**：脚本直接把 WMS_DB_FILE 拼成 `file:` URL，相对路径会打不开库。
 */
import fs from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { specKeyOf } from '../src/server/lib/sku.ts';

const dbFile = process.env.WMS_DB_FILE;
if (!dbFile) {
  console.error('需要 WMS_DB_FILE 指向测试库');
  process.exit(1);
}

const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbFile.replace(/\\/g, '/')}` } } });

/**
 * 规模。默认一万台（压测口径）。
 * 想造一份"看着像真仓库"的数据，不用改代码里那六个散落的数字：
 *   WMS_LT_MACHINES=1000 node scripts/make-loadtest.mjs
 * 型号数、库位数、单据数、流水数、审计数都按同一个 SCALE 缩，比例跟一万台时保持一致 ——
 * 否则只缩机器不缩单据，"每库位多少台""待还清单有多少条"这些界面观就失真了。
 */
const SCALE = Math.max(50, Number(process.env.WMS_LT_MACHINES ?? 10000));
const N_PRODUCTS = Math.max(5, Math.round(SCALE / 50));
const N_LOCS = Math.max(6, Math.round(SCALE / 167));
const N_RET_ORDERS = Math.round(SCALE * 0.2);
const N_OUT_ORDERS = Math.round(SCALE * 0.9);
const N_LEDGER = SCALE * 3;
const N_AUDITS = SCALE * 4;
// 状态分布：在库 80% / 借出 5% / 维修 4% / 已售 10% / 报废 1%
const N_LOANED = Math.round(SCALE * 0.05);
const N_REPAIR = Math.round(SCALE * 0.04);
const N_SOLD = Math.round(SCALE * 0.1);
const N_SCRAP = Math.round(SCALE * 0.01);
const N_IN_STOCK = SCALE - N_LOANED - N_REPAIR - N_SOLD - N_SCRAP;
console.log(`规模：机器 ${SCALE.toLocaleString()} 台（在库 ${N_IN_STOCK.toLocaleString()} / 借出 ${N_LOANED} / 维修 ${N_REPAIR} / 已售 ${N_SOLD} / 报废 ${N_SCRAP}）`);

// 幂等：重跑前清掉上一次的压测数据
console.log('0/6 清理旧压测数据…');
await prisma.stockBalance.deleteMany({});
await prisma.stockLedger.deleteMany({});
await prisma.auditLog.deleteMany({});
await prisma.inboundLine.deleteMany({});
await prisma.inboundOrder.deleteMany({});
await prisma.outboundLine.deleteMany({});
await prisma.outboundOrder.deleteMany({});
await prisma.serialItem.deleteMany({});
await prisma.product.deleteMany({ where: { sku: { startsWith: 'LT' } } });

const rnd = (n) => Math.floor(Math.random() * n);
const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const snPool = new Set();
function sn(i) {
  let s = '';
  for (let k = 0; k < 10; k++) s += CH[rnd(CH.length)];
  if (snPool.has(s)) s = s.slice(0, 8) + String(i).slice(-2);
  snPool.add(s);
  return s;
}

console.log('1/6 基础资料…');
const wh = await prisma.warehouse.upsert({
  where: { code: 'WH001' },
  create: { code: 'WH001', name: '总仓' },
  update: {},
});
const locCount = N_LOCS; // 每库位 ~150 台
const existingLocs = await prisma.location.count({ where: { warehouseId: wh.id } });
if (existingLocs < locCount) {
  await prisma.location.createMany({
    data: Array.from({ length: locCount - existingLocs }, (_, i) => ({
      warehouseId: wh.id,
      code: `L-${String(Math.floor(i / 10) + 1).padStart(2, '0')}-${String((i % 10) + 1).padStart(2, '0')}`,
      name: `${Math.floor(i / 10) + 1}排${(i % 10) + 1}列`,
    })),
  });
}
const locations = await prisma.location.findMany({ where: { warehouseId: wh.id } });

const users = await prisma.user.findMany();
const admin = users.find((u) => u.username === 'admin') ?? users[0];
if (!admin) {
  console.error('压测库要先有基础资料：WMS_DB_FILE=… node prisma/seed.ts');
  process.exit(1);
}

// 客户档案：SALE / LOAN / REPAIR 从 v0.1.2 起服务端强制挂客户，压测库必须有 ——
// 否则待还清单在万级数据下全是空「借给」，而 load-bench 的出库写入路径根本跑不起来。
console.log('1.5/6 客户档案 20 家…');
const custNames = ['锐创', '云图', '恒达', '华信', '中科', '天成', '蓝海', '汇通', '远东', '金石',
  '宏图', '联达', '开创', '思远', '国风', '鑫源', '泰达', '银河', '普天', '中长'];
for (const [i, nm] of custNames.entries()) {
  // 按 code upsert：Partner.name 没有唯一约束，只有 code 有
  await prisma.partner.upsert({
    where: { code: `LTC${String(i + 1).padStart(3, '0')}` },
    create: { name: `LT客户${nm}`, code: `LTC${String(i + 1).padStart(3, '0')}`, type: 'CUSTOMER' },
    update: {},
  });
}
const customers = await prisma.partner.findMany({ where: { name: { startsWith: 'LT客户' } } });

console.log(`2/6 ${N_PRODUCTS} 个型号…`);
const brands = ['联想', '惠普', '戴尔', '华硕', '宏碁', '小米', '华为'];
const cpus = ['i5-1340P', 'i7-1365U', 'I7-14650', 'R7-7840H', 'U7-255', 'M3', 'R9-7940'];
const gpus = ['', 'RTX 4050', '4060', '5060', '集显'];
const mems = ['16+512', '32+1T', '16+256', '32+512+1T', '8+256'];
const products = [];
for (let i = 0; i < N_PRODUCTS; i++) {
  const p = await prisma.product.upsert({
    where: { sku: `LT${String(i + 1).padStart(4, '0')}` },
    create: {
      sku: `LT${String(i + 1).padStart(4, '0')}`,
      name: `${brands[i % brands.length]} 型号${i + 1}`,
      brand: brands[i % brands.length],
      cpu: cpus[i % cpus.length],
      gpu: gpus[i % gpus.length],
      ram: mems[i % mems.length].split('+')[0] + 'G',
      disk: mems[i % mems.length].split('+').slice(1).map((x) => (/^\d+$/.test(x) ? `${x}G` : x)).join('+'),
      costCents: 100000 + rnd(1500000),
      // specKey 现在是 NOT NULL（底线 5 落到数据库约束上）。
      // 必须用同一份 specKeyOf 算、且 model 取的就是 name 那一行的值：
      // 自己拼一个"看起来像"的键，等于绕开了这条约束要防的那件事。
      specKey: specKeyOf({
        model: `${brands[i % brands.length]} 型号${i + 1}`,
        cpu: cpus[i % cpus.length],
        gpu: gpus[i % gpus.length],
        ram: mems[i % mems.length].split('+')[0] + 'G',
        disk: mems[i % mems.length].split('+').slice(1).map((x) => (/^\d+$/.test(x) ? `${x}G` : x)).join('+'),
      }),
    },
    update: {},
  });
  products.push(p);
}

console.log(`3/6 机器 ${SCALE.toLocaleString()} 台…`);
// 状态分布见上面 SCALE 那段（在库 80% / 借出 5% / 维修 4% / 已售 10% / 报废 1%）
const statuses = [
  ...Array(N_IN_STOCK).fill('IN_STOCK'),
  ...Array(N_LOANED).fill('LOANED'),
  ...Array(N_REPAIR).fill('REPAIR'),
  ...Array(N_SOLD).fill('SOLD'),
  ...Array(N_SCRAP).fill('SCRAP'),
];
const serials = [];
for (let i = 0; i < statuses.length; i++) {
  const st = statuses[i];
  serials.push({
    id: `lt_s_${i}`,
    sn: sn(i),
    productId: products[rnd(products.length)].id,
    status: st,
    warehouseId: wh.id,
    locationId: st === 'IN_STOCK' ? locations[rnd(locations.length)].id : null,
    costCents: 100000 + rnd(1500000),
    inboundOrderNo: `RKL${String(Math.floor(i / 1) + 1).padStart(6, '0')}`,
    inboundAt: new Date(Date.now() - rnd(400) * 86400000),
    // 已知且**决定不修**（AGENTS.md 第六节）：这里给每台已售/借出/送修的机器挂一个按序号造的
    // 单号，而真实出库单只有 9000 张，于是约 999 台的 `outboundOrderNo` 指向不存在的单，
    // `/api/stock/verify` 会长期报 `OUTBOUND_MISSING_ORDER`。演示/压测库里这是可接受的失真
    // （他 2026-11-28 的原话：毕竟是测试数据）。**别顺手"修好"**：要修得把出库单的生成
    // 与序列号状态改成同一趟事务，而收益只是让一份假数据的对账好看。
    // 需要当真的一天：这份库被拿去演示对账结果、或被恢复进正式环境。
    outboundOrderNo: st === 'SOLD' || st === 'LOANED' || st === 'REPAIR' ? `CKL${String(i).padStart(6, '0')}` : null,
    outboundAt: st === 'SOLD' || st === 'LOANED' || st === 'REPAIR' ? new Date(Date.now() - rnd(120) * 86400000) : null,
    remark: Math.random() < 0.5 ? `入库人：仓管${1 + rnd(4)}；${['自提', '95新', '压条划', '全套'][rnd(4)]}` : null,
  });
}
for (let i = 0; i < serials.length; i += 2000) {
  await prisma.serialItem.createMany({ data: serials.slice(i, i + 2000) });
}

console.log(`4/6 单据：入库 ${(SCALE + N_RET_ORDERS).toLocaleString()} + 出库 ${N_OUT_ORDERS.toLocaleString()}…`);
// 入库单：每台机器一张 + N_RET_ORDERS 张"归还再入库"
const inOrders = [];
const inLines = [];
const inSerials = [];
for (let i = 0; i < serials.length; i++) {
  const s = serials[i];
  const no = `RKL${String(i + 1).padStart(6, '0')}`;
  const date = new Date(s.inboundAt);
  inOrders.push({
    id: `lt_i_${i}`,
    orderNo: no,
    type: 'PURCHASE',
    status: 'CONFIRMED',
    warehouseId: wh.id,
    locationId: s.locationId,
    bizDate: date,
    confirmedAt: date,
    totalQty: 1,
    totalAmountCents: s.costCents,
    operatorId: admin.id,
    remark: s.remark,
    createdAt: date,
  });
  inLines.push({ id: `lt_il_${i}`, orderId: `lt_i_${i}`, productId: s.productId, qty: 1, unitCostCents: s.costCents });
  inSerials.push({ id: `lt_is_${i}`, lineId: `lt_il_${i}`, sn: s.sn, heldSn: null });
}
// 额外的归还入库单（多轮出入）
for (let i = 0; i < N_RET_ORDERS; i++) {
  const s = serials[rnd(serials.length)];
  const no = `RKB${String(i + 1).padStart(6, '0')}`;
  const date = new Date(Date.now() - rnd(90) * 86400000);
  inOrders.push({
    id: `lt_ib_${i}`,
    orderNo: no,
    type: i % 2 ? 'LOAN_BACK' : 'REPAIR_BACK',
    status: 'CONFIRMED',
    warehouseId: wh.id,
    locationId: s.locationId,
    bizDate: date,
    confirmedAt: date,
    totalQty: 1,
    totalAmountCents: s.costCents,
    operatorId: admin.id,
    createdAt: date,
  });
  inLines.push({ id: `lt_ilb_${i}`, orderId: `lt_ib_${i}`, productId: s.productId, qty: 1, unitCostCents: s.costCents });
  inSerials.push({ id: `lt_isb_${i}`, lineId: `lt_ilb_${i}`, sn: s.sn, heldSn: null });
}
for (let i = 0; i < inOrders.length; i += 2000) {
  await prisma.inboundOrder.createMany({ data: inOrders.slice(i, i + 2000) });
  await prisma.inboundLine.createMany({ data: inLines.slice(i, i + 2000) });
  await prisma.inboundSerial.createMany({ data: inSerials.slice(i, i + 2000) });
}

// 出库单 N_OUT_ORDERS 张
const outOrders = [];
const outLines = [];
const outSerials = [];
for (let i = 0; i < N_OUT_ORDERS; i++) {
  const s = serials[rnd(serials.length)];
  const no = `CKL${String(i + 1).padStart(6, '0')}`;
  const date = new Date(Date.now() - rnd(120) * 86400000);
  const type = ['SALE', 'SALE', 'SALE', 'LOAN', 'REPAIR'][rnd(5)];
  outOrders.push({
    id: `lt_o_${i}`,
    orderNo: no,
    type,
    status: 'CONFIRMED',
    warehouseId: wh.id,
    // SALE/LOAN/REPAIR 必须挂客户（服务端规则），压测数据也要守这条，否则待还清单和
    // 出库写入路径在万级数据下压根测不到
    partnerId: customers[i % customers.length].id,
    bizDate: date,
    confirmedAt: date,
    totalQty: 1,
    totalAmountCents: s.costCents,
    operatorId: admin.id,
    dueDate: type === 'LOAN' ? new Date(date.getTime() + 7 * 86400000) : null,
    createdAt: date,
  });
  outLines.push({ id: `lt_ol_${i}`, orderId: `lt_o_${i}`, productId: s.productId, qty: 1, unitPriceCents: s.costCents });
  outSerials.push({ id: `lt_os_${i}`, lineId: `lt_ol_${i}`, sn: s.sn, heldSn: null });
}
for (let i = 0; i < outOrders.length; i += 2000) {
  await prisma.outboundOrder.createMany({ data: outOrders.slice(i, i + 2000) });
  await prisma.outboundLine.createMany({ data: outLines.slice(i, i + 2000) });
  await prisma.outboundSerial.createMany({ data: outSerials.slice(i, i + 2000) });
}

console.log(`5/6 流水 ~${N_LEDGER.toLocaleString()} 条…`);
const ledgers = [];
let li = 0;
const pushLedger = (s, extra) =>
  ledgers.push({ id: `lt_lg_${li++}`, productId: s.productId, warehouseId: wh.id, operatorId: admin.id, ...extra });

// 每台机器一条入库流水，挂着它自己的序列号
for (const s of serials) {
  pushLedger(s, {
    qty: 1,
    direction: 'IN',
    bizType: 'PURCHASE_IN',
    bizNo: s.inboundOrderNo,
    serialId: s.id,
    locationId: s.locationId,
    occurredAt: s.inboundAt,
    createdAt: s.inboundAt,
  });
}

// 不在库的机器补上对应的出库流水 —— 状态、流水、余额必须说同一件事
const OUT_OF = { LOANED: 'LOAN_OUT', SOLD: 'SALE_OUT', REPAIR: 'REPAIR_OUT', SCRAP: 'SCRAP_OUT' };
for (const [i, s] of serials.entries()) {
  const bizType = OUT_OF[s.status];
  if (!bizType) continue;
  // 报废是盘亏落地的，生成器没为它编出库单号 —— 流水的 bizNo 不能空，用 BBR 前缀补一个
  pushLedger(s, {
    qty: -1,
    direction: 'OUT',
    bizType,
    bizNo: s.outboundOrderNo ?? `BBR${i}`,
    serialId: s.id,
    locationId: null,
    occurredAt: s.outboundAt ?? s.inboundAt,
    createdAt: s.outboundAt ?? s.inboundAt,
  });
}

// 借出 → 归还的成对流水（净零，两条都挂同一个 SN）：把总量抬到 ~30,000 条，
// 同时让"按 SN 追溯""撤销/归还"这些路径有真实的多次往返数据。
// 这里以前撒的是 20,000 条**不挂序列号**的随机流水：余额按流水重算能自洽，
// 但跟在库 SN 数对不上，200 个型号里 197 个报 SERIAL_MISMATCH ——
// 于是拿这份库去验正确性，看到的永远是生成器自己的噪音（实测踩过，见 CHANGELOG v0.1.3）。
const inStock = serials.filter((s) => s.status === 'IN_STOCK');
const pairs = Math.max(0, Math.floor((N_LEDGER - ledgers.length) / 2));
for (let i = 0; i < pairs; i++) {
  const s = inStock[rnd(inStock.length)];
  const t0 = new Date(Date.now() - rnd(220) * 86400000);
  const t1 = new Date(t0.getTime() + (1 + rnd(30)) * 86400000);
  pushLedger(s, { qty: -1, direction: 'OUT', bizType: 'LOAN_OUT', bizNo: `CKLX${i}`, serialId: s.id, locationId: null, occurredAt: t0, createdAt: t0 });
  pushLedger(s, { qty: 1, direction: 'IN', bizType: 'RETURN_IN_LOAN', bizNo: `RKLX${i}`, serialId: s.id, locationId: s.locationId, occurredAt: t1, createdAt: t1 });
}
for (let i = 0; i < ledgers.length; i += 5000) {
  await prisma.stockLedger.createMany({ data: ledgers.slice(i, i + 5000) });
}

console.log(`6/6 审计日志 ${N_AUDITS.toLocaleString()} 条…`);
const audits = [];
for (let i = 0; i < N_AUDITS; i++) {
  const date = new Date(Date.now() - rnd(400) * 86400000);
  audits.push({
    id: `lt_au_${i}`,
    userId: admin.id,
    username: admin.username,
    action: i % 3 === 0 ? 'OUTBOUND_CONFIRM' : 'INBOUND_CONFIRM',
    targetType: 'Order',
    targetId: `NO-${i}`,
    ip: '192.168.1.50',
    at: date,
    detail: JSON.stringify({ qty: 1 }),
  });
}
for (let i = 0; i < audits.length; i += 10000) {
  await prisma.auditLog.createMany({ data: audits.slice(i, i + 10000) });
}

// 余额表：按流水重建一遍口径，让它"对得上"
const agg = await prisma.$queryRawUnsafe(
  'SELECT productId, warehouseId, SUM(qty) as total FROM StockLedger GROUP BY productId, warehouseId',
);
const balData = agg
  .filter((a) => a.total !== 0)
  .map((a, i) => ({ id: `lt_bal_${i}`, productId: a.productId, warehouseId: a.warehouseId ?? wh.id, qty: Number(a.total) }));
await prisma.stockBalance.deleteMany({});
for (let i = 0; i < balData.length; i += 2000) {
  await prisma.stockBalance.createMany({ data: balData.slice(i, i + 2000) });
}

// 自检：这份库必须先满足产品自己的对账口径（A 账内自洽、G 账实相符）。
// 不自检的话，压测里"对账不平"到底是产品写坏了还是生成器造坏了，永远分不清。
const gCheck = await prisma.$queryRawUnsafe(
  `SELECT b.productId, b.qty AS balanceQty, COALESCE(c.cnt, 0) AS serialQty
     FROM StockBalance b
     LEFT JOIN (SELECT productId, warehouseId, COUNT(*) AS cnt FROM SerialItem
                 WHERE status = 'IN_STOCK' AND warehouseId IS NOT NULL
                GROUP BY productId, warehouseId) c
       ON c.productId = b.productId AND c.warehouseId = b.warehouseId
    WHERE COALESCE(c.cnt, 0) != b.qty`,
);
const gOrphan = await prisma.$queryRawUnsafe(
  `SELECT s.productId, s.warehouseId, COUNT(*) AS cnt FROM SerialItem s
     WHERE s.status = 'IN_STOCK' AND s.warehouseId IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM StockBalance b WHERE b.productId = s.productId AND b.warehouseId = s.warehouseId)
    GROUP BY s.productId, s.warehouseId`,
);
if (gCheck.length || gOrphan.length) {
  console.error(`✗ 生成的库不满足对账口径：余额≠在库数 ${gCheck.length} 项、有 SN 无余额 ${gOrphan.length} 项`);
  console.error(`  例：${JSON.stringify(gCheck[0] ?? gOrphan[0])}`);
  console.error('  这是生成器的问题（流水必须挂到具体 SN），先修它，别拿这份库去压测。');
  process.exit(1);
}

const counts = await Promise.all([
  prisma.serialItem.count(),
  prisma.inboundOrder.count(),
  prisma.outboundOrder.count(),
  prisma.stockLedger.count(),
  prisma.auditLog.count(),
]);
console.log(`\n完成：机器 ${counts[0]} / 入库单 ${counts[1]} / 出库单 ${counts[2]} / 流水 ${counts[3]} / 审计 ${counts[4]}`);
console.log('  ✓ 自检通过：余额 == 在库序列号数（对账口径 A/G 都成立）');
await prisma.$disconnect();
