/**
 * 压测 / 演示数据生成：模拟 10,000 台机器、频繁出入库的真实规模。
 *
 * **核心口径：每台机器先有一段真实的事件时间线，所有表都从这条时间线派生。**
 * 上一版不是这样：机器状态、出库单、流水是三趟各写各的，于是造出来的库自己就不自洽 ——
 *   · `outboundOrderNo` 按序号现编（`CKL009001`…），而真单只有 9000 张 → 约 999 台指向不存在的单
 *     （`/api/stock/verify` 长期报 `OUTBOUND_MISSING_ORDER`，就是当年记在 AGENTS §六 的 B2）；
 *   · 借出/归还成对流水挂的是 `CKLX7332` / `RKLX7332` 这种**根本不存在的单号**，而撤销守卫问
 *     "这台机器在本单之后还续接过有效单据吗"时按单号去查状态，查不到就当成有效业务
 *     → 拿这份库演示"撤销退货入库单"会撞到一条假 409（2026-11-29 真撞上过）；
 *   · 归还轮的 `t1 = t0 + (1+rnd(30)) 天`，而 t0 可以是昨天 → **30,000 条流水里 571 条落在未来**
 *     （最晚 2026-12-28），同一道守卫于是又被假时间戳触发一次；
 *   · 出库单挂的机器是随机挑的，于是"已确认的出库单"里有一堆机器至今还在库；
 *   · 单据的 `bookedAt` 从来没写过（21,002 张全 NULL）→「出入库记录」的记账时间列是空的。
 *
 * 这五件事合起来的后果：**拿这份库做的任何测试，红字都分不清是产品坏还是数据坏**。
 * 所以这一版把顺序倒过来：先有事件 → 再落成单据 → 再写流水 → 机器状态 = 最后一个事件的结果。
 * 生成完会跑产品自己的对账（`services/stock/verify.ts`）+ 一组结构断言，不通过就非零退出；
 * 断言本体在 `scripts/lib/loadtest-verify.mjs`，`npm run test:demo-data` 跑的是同一份。
 *
 * 用法（一般不直接跑它，走 `node scripts/make-demo-data.mjs`，那条命令把建表、灌基础资料、
 * 目标库、端口都管好；这里只写主角数据）：
 *   WMS_DB_FILE=D:/WMS/.artifacts/loadtest.db node scripts/make-loadtest.mjs
 *   WMS_LT_MACHINES=500 node scripts/make-loadtest.mjs   # 小尺度，门禁用的就是这个口径
 *   WMS_LT_SEED=1234 …                                    # 同一颗种子造出同一份库（默认固定）
 *
 * 规模比例刻意跟着台数缩（只缩机器不缩单据，"每库位多少台""待还清单多少条"这类界面观就失真）：
 *   型号 = 台数/50、库位 = 台数/167、审计 = 4×台数，
 *   状态 = 在库 80 / 已售 10 / 借出 5 / 维修 4 / 报废 1，另外划出 0.5% 做"采购被撤销的 VOIDED 档案"、
 *   0.6% 做"确认后作废"的出库单、各留一张 DRAFT 草稿、200 台做库位移动记录、3 张盘点单。
 */
import path from 'node:path';
import { specKeyOf } from '../src/server/lib/sku.ts';
import { OUTBOUND_TYPES, RETURN_INBOUND_STATUS } from '../src/shared/constants.ts';
import { INBOUND_BIZ_TYPE, OUTBOUND_BIZ_TYPE } from '../src/shared/ledger-biz.ts';
import { bookingTimeOf } from '../src/server/services/stock/shared.ts';
import { bulkMinFor, checkDemoData, writeBalances } from './lib/loadtest-verify.mjs';

const dbFile = process.env.WMS_DB_FILE;
if (!dbFile) {
  console.error('需要 WMS_DB_FILE 指向测试库');
  process.exit(1);
}
// 走产品自己的 env/db：`DATABASE_URL` 是由 `WMS_DB_FILE` 推出来的（src/server/env.ts:45）。
// 自己 new 一个客户端也能跑，但那样"脚本算的口径"和"对账算的口径"就是两份实现 ——
// 而这一版要买的恰恰是"两边同一把尺"。
process.env.WMS_DB_FILE = path.resolve(dbFile);
const { prisma } = await import('../src/server/db.ts');
const { verifyBalances } = await import('../src/server/services/stock/verify.ts');

const SCALE = Math.max(50, Number(process.env.WMS_LT_MACHINES ?? 10000));
const N_PRODUCTS = Math.max(5, Math.round(SCALE / 50));
const N_LOCS = Math.max(6, Math.round(SCALE / 167));
const N_AUDITS = SCALE * 4;
/** 一切时间的上限，留一小时余量：跑到下一秒就"未来"了 */
const NOW = new Date(Date.now() - 3600_000);
const DAY = 86400000;

// 可复现：同一颗种子造出同一份库。别人说"演示库第 37 台机器不对"时我要能原样再造一份。
let seed = Number(process.env.WMS_LT_SEED ?? 20261129) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rnd = (n) => Math.floor(rand() * n);
const pick = (items, weights) => {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r < 0) return items[i];
  }
  return items[items.length - 1];
};
const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

const N_VOIDED = Math.round(SCALE * 0.005);
const N_CANCELLED_OUT = Math.round(SCALE * 0.006);
const N_LOANED = Math.round(SCALE * 0.05);
const N_REPAIR = Math.round(SCALE * 0.04);
const N_SOLD = Math.round(SCALE * 0.1);
const N_SCRAP = Math.round(SCALE * 0.01);
const N_IN_STOCK = SCALE - N_LOANED - N_REPAIR - N_SOLD - N_SCRAP - N_VOIDED;
console.log(`规模：机器 ${SCALE.toLocaleString()} 台（在库 ${N_IN_STOCK.toLocaleString()} / 已售 ${N_SOLD} / 借出 ${N_LOANED} / 维修 ${N_REPAIR} / 报废 ${N_SCRAP} / 作废档案 ${N_VOIDED}）`);

console.log('0/7 清理旧数据…');
await prisma.stockBalance.deleteMany({});
await prisma.stockLedger.deleteMany({});
await prisma.auditLog.deleteMany({});
await prisma.locationMove.deleteMany({});
await prisma.stocktakeItem.deleteMany({});
await prisma.stocktake.deleteMany({});
await prisma.inboundSerial.deleteMany({});
await prisma.inboundLine.deleteMany({});
await prisma.inboundOrder.deleteMany({});
await prisma.outboundSerial.deleteMany({});
await prisma.outboundLine.deleteMany({});
await prisma.outboundOrder.deleteMany({});
await prisma.serialItem.deleteMany({});
await prisma.product.deleteMany({ where: { sku: { startsWith: 'LT' } } });

const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const snPool = new Set();
function makeSn(i) {
  let s = '';
  for (let k = 0; k < 10; k++) s += CH[rnd(CH.length)];
  if (snPool.has(s)) s = s.slice(0, 8) + String(i % 100).padStart(2, '0');
  snPool.add(s);
  return s;
}

console.log('1/7 基础资料…');
/**
 * 两个仓库。**只有一个仓库的演示库点不出调拨** —— 界面上那条「一出一进两条流水、时间相同」
 * 和「撤销调拨」都只能靠接口回归覆盖，2026-11-29 他要求把第二个仓造出来，让这条路能在界面上走。
 * 分仓的机器有两个来源：一部分直接采购进分仓（分仓直采），一部分靠调拨过去（下面第 5 步）。
 */
const whMain = await prisma.warehouse.upsert({ where: { code: 'WH001' }, create: { code: 'WH001', name: '总仓' }, update: {} });
const whBranch = await prisma.warehouse.upsert({
  where: { code: 'WH002' },
  create: { code: 'WH002', name: '分仓（华东）', address: '演示数据，可自行改', manager: '仓管2' },
  update: {},
});
const warehouses = [whMain, whBranch];
/** 每个仓自己的库位（分仓少一些，编码前缀也不同，界面上才好认） */
async function ensureLocations(warehouseId, count, prefix, rows) {
  const have = await prisma.location.count({ where: { warehouseId } });
  if (have < count) {
    await prisma.location.createMany({
      data: Array.from({ length: count - have }, (_, i) => ({
        warehouseId,
        code: `${prefix}-${String(Math.floor(i / 10) + 1).padStart(2, '0')}-${String((i % 10) + 1).padStart(2, '0')}`,
        name: `${prefix} ${Math.floor(i / 10) + 1}排${(i % 10) + 1}列`,
      })),
    });
  }
  rows.push(...(await prisma.location.findMany({ where: { warehouseId } })));
}
const N_LOCS_BRANCH = Math.max(4, Math.round(N_LOCS / 5));
const locsByWh = new Map();
for (const [i, w] of warehouses.entries()) {
  const list = [];
  await ensureLocations(w.id, i === 0 ? N_LOCS : N_LOCS_BRANCH, i === 0 ? 'L' : 'F', list);
  locsByWh.set(w.id, list);
}
const wh = whMain; // 下面大量"默认仓"的写法沿用它
const locations = locsByWh.get(whMain.id);
const users = await prisma.user.findMany();
const admin = users.find((u) => u.username === 'admin') ?? users[0];
if (!admin) {
  console.error('演示库要先有基础资料：先跑 prisma/seed.ts（make-demo-data.mjs 会替你做这一步）');
  process.exit(1);
}
const others = users.filter((u) => u.id !== admin.id);
/** 操作人轮换，界面「谁干的」才不像一个人干的 */
const who = () => (others.length && rand() < 0.7 ? others[rnd(others.length)] : admin);

// SALE / LOAN / REPAIR 服务端强制挂客户，演示库必须有，否则待还清单全是空「借给」、出库写入路径也跑不通
const custNames = ['锐创', '云图', '恒达', '华信', '中科', '天成', '蓝海', '汇通', '远东', '金石',
  '宏图', '联达', '开创', '思远', '国风', '鑫源', '泰达', '银河', '普天', '中长'];
for (const [i, nm] of custNames.entries()) {
  // 按 code upsert：Partner.name 没有唯一约束，只有 code 有
  await prisma.partner.upsert({
    where: { code: `LTC${String(i + 1).padStart(3, '0')}` },
    create: { name: `LT客户${nm}`, code: `LTC${String(i + 1).padStart(3, '0')}`, type: 'CUSTOMER', contact: `联系人${i + 1}`, phone: `1380000${String(1000 + i)}` },
    update: {},
  });
}
const customers = await prisma.partner.findMany({ where: { name: { startsWith: 'LT客户' } } });

console.log(`2/7 ${N_PRODUCTS} 个型号…`);
const brands = ['联想', '惠普', '戴尔', '华硕', '宏碁', '小米', '华为'];
const cpus = ['i5-1340P', 'i7-1365U', 'I7-14650', 'R7-7840H', 'U7-255', 'M3', 'R9-7940'];
const gpus = ['', 'RTX 4050', '4060', '5060', '集显'];
const mems = ['16+512', '32+1T', '16+256', '32+512+1T', '8+256'];
const products = [];
for (let i = 0; i < N_PRODUCTS; i++) {
  const brand = brands[i % brands.length];
  const model = `${brand} 型号${i + 1}`;
  const cpu = cpus[i % cpus.length];
  const gpu = gpus[i % gpus.length];
  const ram = mems[i % mems.length].split('+')[0] + 'G';
  const disk = mems[i % mems.length].split('+').slice(1).map((x) => (/^\d+$/.test(x) ? `${x}G` : x)).join('+');
  products.push(
    await prisma.product.upsert({
      where: { sku: `LT${String(i + 1).padStart(4, '0')}` },
      create: {
        sku: `LT${String(i + 1).padStart(4, '0')}`, name: model, brand, cpu, gpu, ram, disk,
        costCents: 100000 + rnd(1500000),
        // specKey 是 NOT NULL（底线 5 落到数据库约束上），必须用同一份 specKeyOf 算、
        // 且五个输入取的就是这一行的真值：自己拼一个"看起来像"的键等于绕开这条约束要防的事
        specKey: specKeyOf({ model, cpu, gpu, ram, disk }),
      },
      update: {},
    }),
  );
}

/** 状态 → 能把机器收回来的入库类型（从 RETURN_INBOUND_STATUS 反推，不在这里重抄一份映射） */
const backTypeOf = (status) => Object.entries(RETURN_INBOUND_STATUS).find(([type, arr]) => type !== 'OTHER' && arr.includes(status))?.[0] ?? null;
/** 状态 → 是哪个出库类型造成的（OUTBOUND_TYPES 的 serialStatus 就是这份真相） */
const outTypeOfStatus = (status) => Object.entries(OUTBOUND_TYPES).find(([, m]) => m.serialStatus === status)?.[0] ?? null;
const RETURNABLE = ['SALE', 'LOAN', 'REPAIR'].filter((t) => backTypeOf(OUTBOUND_TYPES[t].serialStatus));

/**
 * 一段历史：采购进来 → 若干轮"出去再回来" → 按终态收尾。
 *
 * 时间是**从今天往回推**的（最后一个事件落在今天之前几天，然后一步步往回减间隔）。
 * 上一版是向前累加再 clamp 到"今天"，于是尾部几个事件全挤在同一天：
 * 同一台机器的出库腿和归还腿日期相同 → 按时间排"最后一条流水"就不确定，
 * 造出来的库里就会出现"机器在库、最后一条流水却是出库"（自检抓到过 6 台）。
 * 往回推天然满足：严格递增、互不同日、永不落在未来，也不需要压缩间隔。
 *
 * `anchor` 是给"同一批到货"用的：整条历史平移，让采购日正好落在批次那天，
 * 装不下时按比例压缩间隔（仍然严格递增、不越过今天）。
 */
function timelineFor(endState, anchor = null, maxRounds = 3) {
  const evs = [{ dir: 'IN', type: 'PURCHASE' }];
  const rounds = endState === 'IN_STOCK' ? pick([0, 1, 2, 3], [45, 30, 18, 7]) : pick([0, 1, 2], [60, 30, 10]);
  for (let i = 0; i < Math.min(rounds, maxRounds); i++) {
    const ot = pick(RETURNABLE, [6, 2, 1]);
    evs.push({ dir: 'OUT', type: ot });
    evs.push({ dir: 'IN', type: backTypeOf(OUTBOUND_TYPES[ot].serialStatus) });
  }
  if (endState !== 'IN_STOCK' && endState !== 'VOIDED') {
    const ot = outTypeOfStatus(endState);
    if (!ot) throw new Error(`状态 ${endState} 没有对应的出库类型，时间线造不出来`);
    evs.push({ dir: 'OUT', type: ot });
  }
  if (endState === 'VOIDED') evs.length = 1; // 只有那张后来被撤销的采购单

  let cursor = NOW.getTime() - (1 + rnd(25)) * DAY;
  const dated = [];
  for (let i = evs.length - 1; i >= 0; i--) {
    dated[i] = { ...evs[i], bizDate: new Date(cursor) };
    cursor -= (2 + rnd(120)) * DAY;
  }
  if (anchor) {
    const base = dated[0].bizDate.getTime();
    const span = dated[dated.length - 1].bizDate.getTime() - base;
    const room = Math.max(DAY, NOW.getTime() - anchor.getTime());
    const k = span > room ? room / span : 1;
    for (const e of dated) e.bizDate = new Date(anchor.getTime() + (e.bizDate.getTime() - base) * k);
  }
  return dated;
}

console.log(`3/7 机器 ${SCALE.toLocaleString()} 台 + 事件时间线…`);
const states = [
  ...Array(N_IN_STOCK).fill('IN_STOCK'),
  ...Array(N_SOLD).fill('SOLD'),
  ...Array(N_LOANED).fill('LOANED'),
  ...Array(N_REPAIR).fill('REPAIR'),
  ...Array(N_SCRAP).fill('SCRAP'),
  ...Array(N_VOIDED).fill('VOIDED'),
];
/**
 * 三批"整批到货" + 分仓一批：约 18% 的机器属于某一天到的一批（同一张采购单、同一个库位）。
 * 为什么要专门造这个大单形状：没有它，这份库里最大的单据只有几台，
 * "撤销一张几百台的单""一次入库一千台"这类要压的路径在演示库上根本点不到
 * （他实测报的第一条就是 7999 台的盘点差异出库）。批次日取得早，历史才装得下。
 */
const BATCHES = [
  { whId: whMain.id, day: new Date(NOW.getTime() - 430 * DAY) },
  { whId: whMain.id, day: new Date(NOW.getTime() - 320 * DAY) },
  { whId: whMain.id, day: new Date(NOW.getTime() - 250 * DAY) },
  // 分仓也要有自己的到货，否则那个仓在界面上只是空壳
  { whId: whBranch.id, day: new Date(NOW.getTime() - 180 * DAY) },
].map((b, i) => {
  // 一批到货落**同一个库位**：每台机器各挑一格的话，"一天一批"就散成每格几台，
  // 大单形状根本聚不出来（这个错自检抓过一次：`大批量单据 0 条`）
  const pool = locsByWh.get(b.whId);
  return { ...b, locId: pool[(i * 3) % pool.length].id };
});
/** 多大算"大批量"：跟着台数缩，否则小尺度门禁（400 台）永远造不出大单 */
const BULK_MIN = bulkMinFor(SCALE);
/**
 * 每批固定台数，并且**按下标分配**而不是随机掷骰子。
 * 随机分配的坑是：每批摊到的台数会在阈值上下抖，于是这条门禁变成"换个种子就偶发红"——
 * 而偶发红的门禁最后一定被人忽略（`test:roam` 固定种子买的就是这件事）。
 */
const PER_BATCH = Math.max(BULK_MIN, Math.round(SCALE * 0.06));
/** 调拨去分仓的机器数（总仓 → 分仓；撤销调拨那条两腿路径由此才有现成数据可点） */
const N_TRANSFER = Math.max(6, Math.round(SCALE * 0.02));
/** 用得上几个批次（小尺度时可能只装得下一个），每台批次机器恰好 PER_BATCH 台 */
const USED_BATCHES = Math.max(1, Math.min(BATCHES.length, Math.floor(N_IN_STOCK / PER_BATCH)));
const machines = states.map((endState, i) => {
  const batchIdx = i < USED_BATCHES * PER_BATCH ? Math.floor(i / PER_BATCH) : -1;
  const b = batchIdx < 0 ? null : BATCHES[batchIdx];
  // 不属于批次的机器：两成直接采购进分仓（分仓直采），其余在总仓
  const homeWh = b ? b.whId : rand() < 0.2 ? whBranch.id : whMain.id;
  return {
    id: `lt_s_${i}`,
    sn: makeSn(i),
    productId: products[rnd(products.length)].id,
    costCents: 100000 + rnd(1500000),
    endState,
    // 批次机器最多一轮往返：锚定日之后还要装得下整条历史
    events: timelineFor(endState, b?.day ?? null, b ? 1 : 3),
    // 一批到货落同一个库位（且必须是**那个仓**的库位）：分机位落的话大单形状就散了
    batchLoc: b?.locId ?? null,
    homeWh,
    status: 'IN_STOCK',
    warehouseId: homeWh,
    locationId: null,
    inboundOrderNo: null,
    inboundAt: null,
    outboundOrderNo: null,
    outboundAt: null,
  };
});
// 调拨只给"终态在库、且还在总仓"的机器，并且永远是最后一个事件
let transferPlanned = 0;
for (const m of machines) {
  if (transferPlanned >= N_TRANSFER || m.endState !== 'IN_STOCK' || m.homeWh !== whMain.id) continue;
  const last = m.events[m.events.length - 1];
  const at = new Date(Math.min(NOW.getTime(), last.bizDate.getTime() + (2 + rnd(60)) * DAY));
  if (at.getTime() <= last.bizDate.getTime()) continue; // 贴到今天的机器腾不出调拨那一格，跳过
  m.events.push({ dir: 'OUT', type: 'TRANSFER', bizDate: at, toWhId: whBranch.id });
  transferPlanned++;
}
if (transferPlanned) console.log(`  ${transferPlanned} 台走"调拨出库"去分仓（一出一进两条腿、同一时间）`);

/**
 * 按时间线顺序把每台机器"走一遍"：入库决定它在哪个仓的哪一格、出库记下它当时从哪一格走。
 * 这一步之后每个事件都带着 `whId` / `locationId`（= 流水那一腿的仓库与库位），
 * 而机器的终态、四个单号/时间字段也全部落定 —— 后面只是把它们写成行。
 *
 * 调拨是这里唯一的例外：**机器没有离开库存**，只换仓库，所以
 * 状态仍是「在库」、不挂出库单号（哨兵 B1 查的就是这个）、库位清空（要落架得再去库位页移位），
 * 而流水是一出一进两条腿、记同一个业务时间 —— 这两条都是真系统的口径，见 `services/stock/outbound.ts`。
 */
for (const m of machines) {
  m.events.forEach((e, idx) => {
    const next = m.events[idx + 1];
    // 这张单最晚可以"什么时候才被录进系统"：不得晚于这台机器的下一笔业务（留一小时错开）。
    // 没有这个上限时，"补录三个月前的出库单"会把物理入账时间推到今天，
    // 于是它排在同一台机器后来那笔归还**之后** —— 按 createdAt 判断"最后一条流水"就自相矛盾
    // （自检抓到过 5 台）。真系统里这也是真约束：补录一张已经过期业务的出库单，
    // 账不能盖过后来那次归还。
    e.capAt = next ? new Date(Math.min(NOW.getTime(), next.bizDate.getTime() - 3600_000)) : NOW;
    e.whId = m.warehouseId;
    if (e.dir === 'IN') {
      // 入库决定它落在哪一格；出库即清位（真系统如此，撤销时才把那一格还回去）
      const pool = locsByWh.get(m.warehouseId) ?? locations;
      m.locationId = idx === 0 && m.batchLoc ? m.batchLoc : pool[rnd(pool.length)].id;
      e.locationId = m.locationId;
      e.outLegLocationId = null;
      m.status = 'IN_STOCK';
      m.outboundOrderNo = null;
      m.outboundAt = null;
      m.inboundAt = e.bizDate;
    } else {
      e.outLegLocationId = m.locationId; // 撤销出库靠这条腿把机器还回原格
      e.locationId = null;
      m.locationId = null;
      if (e.type === 'TRANSFER') {
        m.warehouseId = e.toWhId; // e.whId 是调出仓、e.toWhId 是调入仓，两条腿各记一边
        m.status = 'IN_STOCK';
      } else {
        m.status = OUTBOUND_TYPES[e.type]?.serialStatus ?? 'SOLD';
        m.outboundAt = e.bizDate;
      }
    }
  });
  if (m.endState === 'VOIDED') {
    // 采购被撤销：档案留着（SN 继续占用保证唯一），仓库/库位清空
    m.status = 'VOIDED';
    m.warehouseId = null;
    m.locationId = null;
  } else if (m.status !== 'IN_STOCK') {
    m.warehouseId = null;
    m.locationId = null;
  }
}

/**
 * 事件 → 单据：同方向 + 同类型 + 同业务日期 + 同仓库（入库还要同库位，因为一张入库单只有一个落位；
 * 调拨还要同"调入仓"）。先归堆，再切成 1~6 台一张单 ——
 * "一张单多台机器"这种真实形状上一版根本没有。
 */
console.log('4/7 事件落成单据…');
const buckets = new Map();
for (const m of machines) {
  for (const e of m.events) {
    const day = e.bizDate.toISOString().slice(0, 10);
    const key = e.dir === 'IN'
      ? `IN|${e.type}|${day}|${e.whId}|${e.locationId ?? ''}|${m.endState === 'VOIDED' ? 'V' : ''}`
      : `OUT|${e.type}|${day}|${e.whId}|${e.toWhId ?? ''}`;
    const arr = buckets.get(key) ?? [];
    arr.push({ m, e });
    buckets.set(key, arr);
  }
}
const orders = [];
for (const [key, legs] of [...buckets.entries()].sort()) {
  // 日期取 legs[0].e.bizDate（分组键里那个是 ISO 文本，会丢本地时区）
  const [dir, type, , whId, last, voided] = key.split('|');
  const targetWarehouseId = dir === 'OUT' && type === 'TRANSFER' ? last || null : null;
  const locId = dir === 'IN' ? last : '';
  const bizDate = legs[0].e.bizDate;
  let i = 0;
  while (i < legs.length) {
    // 一整批到货（同一天的同一批）就是一张几百台的大单；平时是 1~8 台的小单
    const size = legs.length >= BULK_MIN ? legs.length : pick([1, 2, 3, 5, 8], [55, 20, 12, 9, 4]);
    const chunk = legs.slice(i, i + size);
    i += size;
    // 大部分单当天确认；约 5% 是"补录三个月前的业务"—— 那正是"我刚点的那笔去哪了"
    // 和"为什么流水和大屏对不上"两类问题的现场（confirmedAt 是今天、bookedAt 是三个月前）
    const backfill = rand() < 0.05;
    const cap = Math.min(...chunk.map(({ e }) => e.capAt?.getTime() ?? NOW.getTime()));
    const want = backfill ? bizDate.getTime() + (20 + rnd(70)) * DAY : bizDate.getTime() + rnd(6) * 3600_000;
    const confirmedAt = new Date(Math.max(bizDate.getTime(), Math.min(cap, want)));
    const bookedAt = bookingTimeOf(bizDate, confirmedAt);
    const o = {
      dir,
      type,
      orderNo: `${dir === 'IN' ? 'RK' : 'CK'}L${voided ? 'V' : ''}${ymd(bizDate)}-${String(orders.length + 1).padStart(5, '0')}`,
      bizDate,
      confirmedAt,
      bookedAt,
      cancelled: !!voided,
      warehouseId: whId,
      targetWarehouseId,
      locationId: dir === 'IN' ? locId || null : null,
      partnerId: dir === 'OUT' && OUTBOUND_TYPES[type]?.requiresPartner ? customers[rnd(customers.length)].id : type === 'RETURN' ? customers[rnd(customers.length)].id : null,
      dueDate: type === 'LOAN' ? new Date(bookedAt.getTime() + (5 + rnd(40)) * DAY) : null,
      operator: who(),
      handler: dir === 'IN' ? `仓管${1 + rnd(4)}` : null,
      remark: rand() < 0.3 ? ['自提', '95新', '压条划痕', '全套配件', '客户指定库位'][rnd(5)] : null,
      legs: chunk,
    };
    orders.push(o);
    for (const { e } of chunk) e.order = o;
  }
}
/**
 * 机器身上的单号在**这里**回填（而不是在分组的时候顺手改）：按每台自己的时间线顺序走一遍，
 * 最后一个有效事件说了算。分组顺序是按日期堆出来的，跟单台机器的时间线无关，
 * 在分组里赋值就会出现"机器已出库、身上挂的却是更早那张归还单"。
 */
for (const m of machines) {
  m.inboundOrderNo = null;
  m.inboundAt = null;
  m.outboundOrderNo = null;
  m.outboundAt = null;
  for (const e of m.events) {
    const o = e.order;
    if (!o) continue;
    if (e.dir === 'IN') {
      // 连"后来被撤销的那张采购单"也要留着单号：VOIDED 档案靠它把追溯链接上（真系统就是这么留的）
      m.inboundOrderNo = o.orderNo;
      m.inboundAt = o.bookedAt;
      // 回来了就不该还挂着上一次出库的单号（哨兵 B1 正是查这个）
      m.outboundOrderNo = null;
      m.outboundAt = null;
    } else if (!o.cancelled && e.type !== 'TRANSFER') {
      // 作废的出库单不该还挂在机器身上（哨兵 B2 要求挂的是**已确认**的单）；
      // 调拨也不挂 —— 机器仍是「在库」，挂一个出库单号直接违反不变量 B1（见 services/stock/outbound.ts）
      m.outboundOrderNo = o.orderNo;
      m.outboundAt = o.bookedAt;
    }
  }
}

console.log('5/7 落库：单据 + 明细 + SN + 流水…');
const inOrderRows = [];
const inLineRows = [];
const inSerialRows = [];
const outOrderRows = [];
const outLineRows = [];
const outSerialRows = [];
const ledgerRows = [];
let ln = 0;
let lgi = 0;

/** 一张单 → 单据行 + 按商品合并的明细行 + 每台一条流水（调拨再补转入腿，作废再补反向腿） */
function emitOrder(o, extra = {}) {
  const id = `${o.dir === 'IN' ? 'lt_i_' : 'lt_o_'}${o.orderNo}`;
  const amount = o.legs.reduce((n, { m }) => n + m.costCents, 0);
  const cancelledAt = o.cancelled ? new Date(Math.min(NOW.getTime(), o.confirmedAt.getTime() + DAY)) : null;
  const base = {
    id,
    orderNo: o.orderNo,
    type: o.type,
    status: o.cancelled ? 'CANCELLED' : 'CONFIRMED',
    warehouseId: o.warehouseId ?? wh.id,
    bizDate: o.bizDate,
    confirmedAt: o.confirmedAt,
    bookedAt: o.bookedAt,
    cancelledAt,
    operatorId: o.operator.id,
    remark: o.remark,
    totalQty: o.legs.length,
    totalAmountCents: amount,
    createdAt: o.confirmedAt,
    ...extra,
  };
  const byProd = new Map();
  for (const { m } of o.legs) {
    const arr = byProd.get(m.productId) ?? [];
    arr.push(m);
    byProd.set(m.productId, arr);
  }
  for (const [productId, list] of byProd) {
    ln++;
    const lineId = `${o.dir === 'IN' ? 'lt_il_' : 'lt_ol_'}${ln}`;
    (o.dir === 'IN' ? inLineRows : outLineRows).push({
      id: lineId,
      orderId: id,
      productId,
      qty: list.length,
      ...(o.dir === 'IN' ? { unitCostCents: list[0].costCents } : { unitPriceCents: list[0].costCents }),
    });
    for (const m of list) {
      const leg = o.legs.find((x) => x.m === m);
      (o.dir === 'IN' ? inSerialRows : outSerialRows).push({ id: `${lineId}_${m.id}`, lineId, sn: m.sn, heldSn: null });
      ledgerRows.push({
        id: `lt_lg_${lgi++}`,
        productId: m.productId,
        warehouseId: leg?.e.whId ?? o.warehouseId ?? wh.id,
        // 入库腿记这张单的库位，出库腿记它**当时所在**那一格（真系统就是这么写的，
        // 撤销出库靠这条腿把机器还回原格）
        locationId: o.dir === 'IN' ? o.locationId : leg?.e.outLegLocationId ?? null,
        qty: o.dir === 'IN' ? 1 : -1,
        direction: o.dir,
        bizType: (o.dir === 'IN' ? INBOUND_BIZ_TYPE : OUTBOUND_BIZ_TYPE)[o.type],
        bizNo: o.orderNo,
        serialId: m.id,
        operatorId: o.operator.id,
        remark: null,
        occurredAt: o.bookedAt,
        createdAt: o.confirmedAt,
      });
      if (o.type === 'TRANSFER') {
        // 调拨的转入腿：机器没有离开库存，只是换了仓库，所以两条腿必须**记同一个业务时间**
        // （补录历史调拨时少了这条，一出一进跨两天，流水重放就串了 —— 见 docs/架构.md 的"两套时间"）
        ledgerRows.push({
          id: `lt_lg_${lgi++}`,
          productId: m.productId,
          warehouseId: o.targetWarehouseId ?? wh.id,
          locationId: null, // 调入新仓后是"未归位"，要落架得再去库位页移位
          qty: 1,
          direction: 'IN',
          bizType: 'TRANSFER_IN',
          bizNo: o.orderNo,
          serialId: m.id,
          operatorId: o.operator.id,
          remark: '调拨（转入）',
          occurredAt: o.bookedAt,
          createdAt: o.confirmedAt,
        });
      }
      if (o.cancelled) {
        // 撤销 = 反向冲销，且记在**被冲那一笔的时间**上（不变量 C：作废单在任何时间口径里净额都为零）
        ledgerRows.push({
          id: `lt_lg_${lgi++}`,
          productId: m.productId,
          warehouseId: leg?.e.whId ?? o.warehouseId ?? wh.id,
          locationId: null,
          qty: o.dir === 'IN' ? -1 : 1,
          direction: o.dir === 'IN' ? 'OUT' : 'IN',
          bizType: o.dir === 'IN' ? 'REVERSE_IN' : 'REVERSE_OUT',
          bizNo: o.orderNo,
          serialId: m.id,
          operatorId: o.operator.id,
          remark: '撤销',
          occurredAt: o.bookedAt,
          createdAt: cancelledAt,
        });
      }
    }
  }
  if (o.dir === 'IN') {
    inOrderRows.push({ ...base, locationId: o.locationId, partnerId: o.partnerId, refNo: null, handler: o.handler });
  } else {
    outOrderRows.push({ ...base, partnerId: o.partnerId, dueDate: o.dueDate, targetWarehouseId: o.targetWarehouseId ?? null });
  }
}
for (const o of orders) emitOrder(o);

// "确认后作废"的出库单：机器其实没走，账上留一对净额为零的腿 + 一张 CANCELLED 单。
// 界面「已作废」那个红色标签和撤销后的对账演示靠它，上一版一张都没有。
let cancelledOut = 0;
for (const m of machines) {
  if (cancelledOut >= N_CANCELLED_OUT || m.status !== 'IN_STOCK') continue;
  const last = m.events[m.events.length - 1];
  cancelledOut++;
  emitOrder({
    dir: 'OUT',
    type: 'SALE',
    orderNo: `CKX${String(cancelledOut).padStart(5, '0')}`,
    bizDate: last.bizDate,
    confirmedAt: new Date(NOW.getTime() - rnd(30) * DAY),
    bookedAt: last.order?.bookedAt ?? last.bizDate,
    cancelled: true,
    warehouseId: m.warehouseId ?? wh.id,
    targetWarehouseId: null,
    locationId: null,
    partnerId: customers[rnd(customers.length)].id,
    dueDate: null,
    operator: who(),
    handler: null,
    remark: '开错单，已作废',
    legs: [{ m, e: { outLegLocationId: last.order?.locationId ?? null } }],
  });
}
if (cancelledOut) console.log(`  ${cancelledOut} 张"确认后作废"的出库单（净额必须为零）`);

// DRAFT 草稿：`heldSn` 占位只在草稿期间生效（真系统确认/作废后置 null）。
// **只造一单一单两张**：界面上没有任何入口会产生草稿（出库页与两个入库入口都是建单+确认同一事务，
// 就是为了让界面上留不下孤儿草稿），所以真实库里草稿只可能是导入/对接留下的尾巴。
// 上一版造了 52 张，结果他第一次看历史就以为系统坏了 —— 演示数据不该制造这种误读。
// 留两张是为了让收货入库页那张「待确认入库单」卡不空、占位这件事有数据可演示。
const draftPool = machines.filter((m) => m.status === 'IN_STOCK');
let draftN = 0;
for (let i = 0; i + 3 < Math.min(4, draftPool.length); i += 4) {
  const chunk = draftPool.slice(i, i + 3);
  if (!chunk.length) break;
  const day = new Date();
  draftN++;
  const id = `lt_draft_o_${draftN}`;
  const type = pick(['SALE', 'LOAN'], [3, 1]);
  outOrderRows.push({
    id,
    orderNo: `CKD${String(draftN).padStart(5, '0')}${ymd(day)}`,
    type,
    status: 'DRAFT',
    warehouseId: wh.id,
    partnerId: customers[rnd(customers.length)].id,
    bizDate: day,
    confirmedAt: null,
    bookedAt: null,
    cancelledAt: null,
    operatorId: admin.id,
    remark: '还没确认的草稿',
    dueDate: type === 'LOAN' ? new Date(day.getTime() + 7 * DAY) : null,
    targetWarehouseId: null,
    totalQty: chunk.length,
    totalAmountCents: chunk.reduce((n, m) => n + m.costCents, 0),
    createdAt: day,
  });
  for (const m of chunk) {
    ln++;
    const lineId = `lt_ol_draft_${ln}`;
    outLineRows.push({ id: lineId, orderId: id, productId: m.productId, qty: 1, unitPriceCents: m.costCents });
    outSerialRows.push({ id: `${lineId}_${m.id}`, lineId, sn: m.sn, heldSn: m.sn });
  }
}
// 草稿入库单：SN 还没建档，只有占位行（真系统的"粘贴入库/新建草稿"就是这个形状）
for (let i = 1; i <= 1; i++) {
  const day = new Date();
  const id = `lt_draft_i_${i}`;
  const prod = products[rnd(products.length)];
  inOrderRows.push({
    id,
    orderNo: `RKD${String(i).padStart(5, '0')}${ymd(day)}`,
    type: 'PURCHASE',
    status: 'DRAFT',
    warehouseId: wh.id,
    locationId: locations[i % locations.length].id,
    partnerId: null,
    bizDate: day,
    confirmedAt: null,
    bookedAt: null,
    cancelledAt: null,
    operatorId: admin.id,
    remark: null,
    handler: `仓管${1 + rnd(4)}`,
    refNo: `PO-${1000 + i}`,
    totalQty: 2,
    totalAmountCents: (prod.costCents ?? 0) * 2,
    createdAt: day,
  });
  ln++;
  const lineId = `lt_il_draft_${ln}`;
  inLineRows.push({ id: lineId, orderId: id, productId: prod.id, qty: 2, unitCostCents: prod.costCents ?? 0 });
  for (let j = 0; j < 2; j++) {
    let s = `NEW${String(i).padStart(3, '0')}${j}`;
    while (s.length < 10) s += CH[rnd(CH.length)];
    inSerialRows.push({ id: `${lineId}_${j}`, lineId, sn: s, heldSn: s });
  }
}

const serialRows = machines.map((m) => ({
  id: m.id,
  sn: m.sn,
  productId: m.productId,
  status: m.status,
  warehouseId: m.warehouseId,
  locationId: m.locationId,
  costCents: m.costCents,
  inboundOrderNo: m.inboundOrderNo,
  inboundAt: m.inboundAt,
  outboundOrderNo: m.outboundOrderNo,
  outboundAt: m.outboundAt,
  remark: rand() < 0.4 ? ['客户指定机位', '屏幕有细微划痕', '带原装包', '电池循环 12 次', ''][rnd(5)] : null,
  createdAt: m.events[0].bizDate,
}));

const chunkWrite = async (model, rows, size) => {
  for (let i = 0; i < rows.length; i += size) await model.createMany({ data: rows.slice(i, i + size) });
};
await chunkWrite(prisma.serialItem, serialRows, 2000);
await chunkWrite(prisma.inboundOrder, inOrderRows, 2000);
await chunkWrite(prisma.inboundLine, inLineRows, 2000);
await chunkWrite(prisma.inboundSerial, inSerialRows, 2000);
await chunkWrite(prisma.outboundOrder, outOrderRows, 2000);
await chunkWrite(prisma.outboundLine, outLineRows, 2000);
await chunkWrite(prisma.outboundSerial, outSerialRows, 2000);
await chunkWrite(prisma.stockLedger, ledgerRows, 5000);

console.log('6/7 库位移动记录 + 盘点单 + 审计日志…');
const moves = [];
const movePool = machines.filter((m) => m.status === 'IN_STOCK' && m.locationId).slice(0, 220);
for (let i = 0; i < movePool.length; i += 3) {
  const batch = `lt_mv_${i}`;
  const first = movePool[i];
  const floor = Math.max(0, (first.inboundAt?.getTime() ?? NOW.getTime()) - DAY);
  const at = new Date(Math.min(NOW.getTime(), floor + rnd(Math.max(1, NOW.getTime() - floor))));
  const u = who();
  for (const m of movePool.slice(i, i + 3)) {
    // **同仓库内**才能移库（跨仓要走「调拨出库」，routes/stock/movement.ts 就是这么拒的），
    // 所以候选库位只能取这台机器所在仓的那一批
    const pool = locsByWh.get(m.warehouseId) ?? locations;
    const from = pool.find((l) => l.id === m.locationId);
    const to = pool[rnd(pool.length)];
    if (!from || to.id === from.id) continue;
    moves.push({
      id: `${batch}_${m.id}`, batch, at, sn: m.sn, productId: m.productId, warehouseId: m.warehouseId,
      fromLocationId: from.id, fromCode: from.code, toLocationId: to.id, toCode: to.code,
      operatorId: u.id, operatorName: u.displayName ?? u.username,
    });
    // 移动记录必须和机器现在的库位一致，否则"库位移动记录"那一页说的是假话
    m.locationId = to.id;
  }
}
await chunkWrite(prisma.locationMove, moves, 2000);
// 只改被搬走的那 ~200 台。以前这里对**全部在库机器**跑一遍 update（一万台就是八千次往返），
// 白做的事和它花的时间一样多：写进去的就是它们本来的库位。
const movedSns = new Map(moves.map((mv) => [mv.sn, mv.toLocationId]));
for (const [sn, toLocationId] of movedSns) {
  await prisma.serialItem.update({ where: { sn }, data: { locationId: toLocationId } });
}

// 盘点单：两个仓都要有（分仓也要能演示盘点），一张进行中 + 两张已完成（留一些未盘到，盘亏出库才有东西可点）
const stLocs = [locsByWh.get(whMain.id)[0], locsByWh.get(whBranch.id)[0], locsByWh.get(whMain.id)[1]];
const stocktakes = [];
const stItems = [];
for (let s = 0; s < stLocs.length; s++) {
  const loc = stLocs[s];
  const here = machines.filter((m) => m.status === 'IN_STOCK' && m.locationId === loc.id).slice(0, 60);
  const done = s > 0;
  const at = new Date(NOW.getTime() - (done ? 20 + rnd(40) : 0) * DAY);
  const id = `lt_st_${s}`;
  let scanned = 0;
  here.forEach((m, i) => {
    const hit = done && i % 7 !== 0;
    if (hit) scanned++;
    stItems.push({
      id: `${id}_${i}`, stocktakeId: id, sn: m.sn, productId: m.productId,
      productName: products.find((p) => p.id === m.productId)?.name ?? '',
      expected: true, scannedAt: hit ? new Date(Math.min(NOW.getTime(), at.getTime() + i * 1000)) : null,
    });
  });
  stocktakes.push({
    id, code: `PDL${String(s + 1).padStart(4, '0')}${ymd(at)}`, warehouseId: loc.warehouseId, locationId: loc.id,
    status: done ? 'DONE' : 'DRAFT', expectedCount: here.length, scannedCount: scanned,
    createdById: admin.id, remark: done ? '例行抽盘' : '进行中（演示用，别提交）', createdAt: at,
    finishedAt: done ? new Date(Math.min(NOW.getTime(), at.getTime() + DAY)) : null,
  });
}
await chunkWrite(prisma.stocktake, stocktakes, 100);
await chunkWrite(prisma.stocktakeItem, stItems, 2000);

/**
 * 库位容量上限：给几个货架设上限，其中**每个仓各留一个正好放满**的 ——
 * 他 2026-11-29 报的第 4 件事就是"满位要拦下来让人指定别的格子"，
 * 库里没有现成的满位，那个 400 就只能靠手工堆数据才点得出来。
 *
 * 刻意保证 `capacity >= 现有台数`：`docs/接口清单.md` 里写明"限容 0 台却有 3 台"是要避免的怪状态，
 * 而容量只在"进入那一刻"拦、不清退存量（改上限是收紧规则，不是让人搬家）。
 * 所以这里必须放在库位移动之后算 —— 搬完才是最终占用。
 */
const occupancy = new Map();
for (const m of machines) {
  if (m.status === 'IN_STOCK' && m.locationId) occupancy.set(m.locationId, (occupancy.get(m.locationId) ?? 0) + 1);
}
const capped = [];
for (const [whId, list] of locsByWh) {
  const withStock = list.filter((l) => (occupancy.get(l.id) ?? 0) >= 5).sort((a, b) => (occupancy.get(b.id) ?? 0) - (occupancy.get(a.id) ?? 0));
  for (const [i, l] of withStock.slice(0, whId === whMain.id ? 5 : 2).entries()) {
    const n = occupancy.get(l.id);
    // 第一个正好放满（演示"必须指定库位"），其余留点余量（界面上"剩余 N 台"才有得看）
    capped.push({ id: l.id, capacity: i === 0 ? n : n + 1 + rnd(4) });
  }
}
for (const c of capped) await prisma.location.update({ where: { id: c.id }, data: { capacity: c.capacity } });
const fullLocs = capped.filter((c) => c.capacity === occupancy.get(c.id)).length;
console.log(`  ${capped.length} 个货架设了容量上限，其中 ${fullLocs} 个正好放满（用来演示"满位拦下"）`);

const audits = [];
for (let i = 0; i < N_AUDITS; i++) {
  const date = new Date(NOW.getTime() - rnd(500) * DAY);
  const order = orders[rnd(orders.length)];
  audits.push({
    id: `lt_au_${i}`,
    userId: admin.id,
    username: admin.username,
    action: order.dir === 'IN' ? 'INBOUND_CONFIRM' : 'OUTBOUND_CONFIRM',
    targetType: 'Order',
    targetId: order.orderNo,
    ip: '192.168.1.50',
    at: date,
    detail: JSON.stringify({ qty: order.legs.length }),
  });
}
await chunkWrite(prisma.auditLog, audits, 10000);

// ---------- 档案变更（"这台机器入库时录错了"）----------
/**
 * 演示库必须留几条**真做过**的档案变更，理由不是"让履历好看"：
 * `/stock/serial/:sn` 的 `edits`、界面那条「修改档案」、以及"看得见改之前的值"这件事，
 * 没有数据时在所有自检里都只是**无证据跳过**（`test:dto` 的口径），不表现为失败。
 * 所以这一族按"演示形状"登记进非空断言，和第二个仓、满位货架同一类。
 *
 * 走的是**真服务** `editSerial`：两腿流水与余额的口径归服务层，在生成器里另拼一份就是第四处真相
 * （而这一族最容易拼错的恰好就是"不在库不许补腿"那条分岔）。
 *
 * 一处与"同一颗种子造出同一份库"的偏离要说清：变更的时间用的是真实写入时刻（服务层定的），
 * 所以这几行的 `at` 每次跑都不一样；机器、单据、流水那些仍然完全由种子决定。
 */
{
  const { editSerial } = await import('../src/server/services/stock/respec.ts');
  const ctx = { userId: admin.id, username: admin.username };
  const used = new Set();
  const take = async (productId, status = 'IN_STOCK') => {
    const rows = await prisma.serialItem.findMany({ where: { productId, status }, orderBy: { sn: 'asc' }, take: 5 });
    return rows.find((r) => !used.has(r.sn)) ?? null;
  };
  let nRespec = 0;
  let nAttr = 0;
  let nAway = 0;
  // **先按"手上真有在库机器"筛一遍再挑**，不写死下标：小尺度门禁只有 400 台 / 200 个型号
  // （平均每个型号 2 台，其中还有一部分已经出库），按 `[0,3] [1,4]` 这种固定配对挑会得到
  // "四笔里只有两笔真落下去"的结果 —— 那既不稳定，也让非空断言的下限变成碰运气。
  const donors = [];
  for (const p of products) {
    const row = await take(p.id);
    if (row) donors.push({ p, row });
    if (donors.length >= 8) break;
  }
  if (donors.length < 4) {
    console.error(`演示库只有 ${donors.length} 个型号有可换绑的在库机器，档案变更这一族造不出来`);
    process.exit(1);
  }
  // ① 换绑到**已有**的型号：目标档案必须是本来就有的，否则演示库会长出 0 台却没人能解释的型号
  for (let i = 0; i < 4; i++) {
    const { p: src, row } = donors[i];
    const dst = products.find((x) => x.id !== src.id && (x.ram !== src.ram || x.disk !== src.disk));
    if (!dst) continue;
    used.add(row.sn);
    await editSerial(row.sn, {
      name: dst.name, cpu: dst.cpu, gpu: dst.gpu, ram: dst.ram, disk: dst.disk,
      reason: `演示数据：这台实物是 ${dst.ram}/${dst.disk}，入库时录成了 ${src.ram}/${src.disk}`,
    }, ctx);
    nRespec += 1;
  }
  // ② 只改本机成本与备注：不动型号，所以**不该**有流水腿（结构断言就是钉这一条的）
  for (const { p: src, row } of donors.slice(4, 7)) {
    used.add(row.sn);
    await editSerial(row.sn, {
      costCents: Math.max(0, row.costCents - 20000),
      remark: '演示数据：按发票更正了入库成本',
      reason: `演示数据：入库成本录高了 200 元（型号 ${src.name}）`,
    }, ctx);
    nAttr += 1;
  }
  // ③ 不在库的机器也改一次：界面上那条"当时是已售出，不计在库台数，所以没有配库存流水"要靠它才看得见
  {
    const sold = await prisma.serialItem.findFirst({ where: { status: 'SOLD' }, orderBy: { sn: 'asc' } });
    const dst = products.find((x) => x.id !== sold?.productId);
    if (sold && dst) {
      await editSerial(sold.sn, {
        name: dst.name, cpu: dst.cpu, gpu: dst.gpu, ram: dst.ram, disk: dst.disk,
        reason: '演示数据：已售出的机器也要能纠正档案（不补流水腿）',
      }, ctx);
      nAway += 1;
    }
  }
  console.log(`  档案变更 ${nRespec + nAttr + nAway} 笔：换绑 ${nRespec}（各带一对流水腿）、只改属性 ${nAttr}（不该有腿）、不在库 ${nAway}（不该有腿）`);
}

console.log('7/7 余额重算 + 自检…');
await writeBalances(prisma, wh.id);
const verify = await verifyBalances();
const report = await checkDemoData(prisma, verify, { bulkMin: BULK_MIN });
for (const line of report.lines) console.log(`  ${line}`);
if (!report.ok) {
  console.error('\n✗ 生成的库自己就不自洽 —— 这份库不能拿去压测，更不能当演示数据发出去。');
  await prisma.$disconnect();
  process.exit(1);
}

const counts = await Promise.all([
  prisma.serialItem.count(),
  prisma.inboundOrder.count(),
  prisma.outboundOrder.count(),
  prisma.stockLedger.count(),
  prisma.auditLog.count(),
  prisma.locationMove.count(),
]);
console.log(`\n完成：机器 ${counts[0].toLocaleString()} / 入库单 ${counts[1].toLocaleString()} / 出库单 ${counts[2].toLocaleString()} / 流水 ${counts[3].toLocaleString()} / 审计 ${counts[4].toLocaleString()} / 库位移动 ${counts[5]}`);
console.log('  ✓ 对账 + 结构断言全过（断言本体见 scripts/lib/loadtest-verify.mjs）');
await prisma.$disconnect();
