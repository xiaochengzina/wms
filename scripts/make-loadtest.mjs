/**
 * 压测数据生成：模拟 10,000 台机器、频繁出入库的真实规模。
 *
 * 规模设定（按用户描述的场景）：
 *   - 200 个型号
 *   - 10,000 台机器（在库 ~8,000，其余借出/维修/已售/报废）
 *   - 出入库频繁：入库单 12,000 张 + 出库单 9,000 张（含归还再入）
 *   - 库存流水 ~30,000 条，审计日志 ~40,000 条
 *
 * 用法（两步，缺一不可）：
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db npm run prisma -- db push
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db node --import tsx prisma/seed.ts   # 基础资料（账号）
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db node scripts/make-loadtest.mjs
 *   WMS_DB_FILE=… PORT=8085 HTTPS=0 npm start &   # 或者任意端口
 *   node scripts/load-bench.mjs http://127.0.0.1:8085
 *
 * 注意路径要**绝对**：脚本直接把 WMS_DB_FILE 拼成 `file:` URL，相对路径会打不开库。
 */
import fs from 'node:fs';
import { PrismaClient } from '@prisma/client';

const dbFile = process.env.WMS_DB_FILE;
if (!dbFile) {
  console.error('需要 WMS_DB_FILE 指向测试库');
  process.exit(1);
}

const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbFile.replace(/\\/g, '/')}` } } });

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
const locCount = 60; // 10000 台按每库位 ~150 台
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
  console.error('压测库要先有基础资料：WMS_DB_FILE=… node --import tsx prisma/seed.ts');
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

console.log('2/6 200 个型号…');
const brands = ['联想', '惠普', '戴尔', '华硕', '宏碁', '小米', '华为'];
const cpus = ['i5-1340P', 'i7-1365U', 'I7-14650', 'R7-7840H', 'U7-255', 'M3', 'R9-7940'];
const gpus = ['', 'RTX 4050', '4060', '5060', '集显'];
const mems = ['16+512', '32+1T', '16+256', '32+512+1T', '8+256'];
const products = [];
for (let i = 0; i < 200; i++) {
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
    },
    update: {},
  });
  products.push(p);
}

console.log('3/6 机器 10,000 台…');
// 状态分布：在库 8000 / 借出 500 / 维修 400 / 已售 1000 / 报废 100
const statuses = [
  ...Array(8000).fill('IN_STOCK'),
  ...Array(500).fill('LOANED'),
  ...Array(400).fill('REPAIR'),
  ...Array(1000).fill('SOLD'),
  ...Array(100).fill('SCRAP'),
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
    outboundOrderNo: st === 'SOLD' || st === 'LOANED' || st === 'REPAIR' ? `CKL${String(i).padStart(6, '0')}` : null,
    outboundAt: st === 'SOLD' || st === 'LOANED' || st === 'REPAIR' ? new Date(Date.now() - rnd(120) * 86400000) : null,
    remark: Math.random() < 0.5 ? `入库人：仓管${1 + rnd(4)}；${['自提', '95新', '压条划', '全套'][rnd(4)]}` : null,
  });
}
for (let i = 0; i < serials.length; i += 2000) {
  await prisma.serialItem.createMany({ data: serials.slice(i, i + 2000) });
}

console.log('4/6 单据：入库 12,000 + 出库 9,000…');
// 入库单：每台机器一张 + 2,000 张"归还再入库"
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
// 额外的归还入库单 2,000 张（多轮出入）
for (let i = 0; i < 2000; i++) {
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

// 出库单 9,000 张
const outOrders = [];
const outLines = [];
const outSerials = [];
for (let i = 0; i < 9000; i++) {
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

console.log('5/6 流水 ~30,000 条…');
const ledgers = [];
let li = 0;
for (const s of serials) {
  ledgers.push({
    id: `lt_lg_${li++}`,
    productId: s.productId,
    warehouseId: wh.id,
    locationId: s.locationId,
    qty: 1,
    direction: 'IN',
    bizType: 'PURCHASE',
    bizNo: s.inboundOrderNo,
    serialId: s.id,
    operatorId: admin.id,
    occurredAt: s.inboundAt,
    createdAt: s.inboundAt,
  });
}
for (let i = 0; i < 20000; i++) {
  const s = serials[rnd(serials.length)];
  const out = i % 2 === 0;
  const date = new Date(Date.now() - rnd(365) * 86400000);
  ledgers.push({
    id: `lt_lg_${li++}`,
    productId: s.productId,
    warehouseId: wh.id,
    locationId: s.locationId,
    qty: out ? -1 : 1,
    direction: out ? 'OUT' : 'IN',
    bizType: out ? 'SALE' : 'LOAN_BACK',
    bizNo: out ? `CKLX${i}` : `RKLX${i}`,
    operatorId: admin.id,
    occurredAt: date,
    createdAt: date,
  });
}
for (let i = 0; i < ledgers.length; i += 5000) {
  await prisma.stockLedger.createMany({ data: ledgers.slice(i, i + 5000) });
}

console.log('6/6 审计日志 40,000 条…');
const audits = [];
for (let i = 0; i < 40000; i++) {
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

const counts = await Promise.all([
  prisma.serialItem.count(),
  prisma.inboundOrder.count(),
  prisma.outboundOrder.count(),
  prisma.stockLedger.count(),
  prisma.auditLog.count(),
]);
console.log(`\n完成：机器 ${counts[0]} / 入库单 ${counts[1]} / 出库单 ${counts[2]} / 流水 ${counts[3]} / 审计 ${counts[4]}`);
await prisma.$disconnect();
