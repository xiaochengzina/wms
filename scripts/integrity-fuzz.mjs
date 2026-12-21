/**
 * 完整性模糊测试 —— 随机操作序列 + 账目不变量断言。
 *
 * 这是"正式系统"和"写着玩"的核心区别：不是测"正常路径能用"，
 * 而是随机乱序地入库/出库/撤销/归还/移动，然后证明**账目在任何操作顺序下都自洽**。
 *
 * 断言的不变量：
 *   A. 对账通过：流水重算 == 余额表（verifyBalances）
 *   B. 状态与单号一致：在库 ⇒ 无出库单号；已售/借出/维修 ⇒ 出库单号指向已确认单
 *   C. 作废单净效应为零：每张 CANCELLED 单的流水求和 == 0
 *   D. 余额不为负
 *   E. SN 全局唯一（DB 约束 + 复查）
 *   F. 并发双击确认：同一单并发确认两次，恰好一次成功、一次被拒
 *   G. 账实相符：余额表 == 在库序列号计数（按商品×仓库）
 *   H. 配置不裂号：并发粘贴同一配置，只产生一个型号
 *
 * 全程用独立临时库和独立端口，不碰正式数据。
 *
 * 运行：node scripts/integrity-fuzz.mjs [操作次数，默认 300] [随机种子]
 */
import { PrismaClient } from '@prisma/client';
import { startTempInstance } from './lib/instance.mjs';

const N_OPS = Number(process.argv[2]) || 300;
const SEED = Number(process.argv[3]) || Math.floor(Math.random() * 1e9);

// 可复现随机数（mulberry32）
let seed = SEED >>> 0;
function rnd() {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;
/**
 * 出库类型与"哪几种必须挂客户"从服务端的 `/api/history/dict` 现取。
 *
 * 原来这里是 `const PARTNER_TYPES = ['SALE','LOAN','REPAIR']`，注释写着"与 routes/outbound.ts
 * 的硬编码清单一致"——那就是第四份手抄的清单。规则现在只住在 `src/shared/constants.ts` 的
 * `requiresPartner` 上，服务端校验、界面必填标记、这里造数，都读它。
 */
let PARTNER_TYPES = [];
let TARGET_WH_TYPES = [];
let OUTBOUND_POOL;

/**
 * 临时环境：独立临时库 + 空闲端口 + 基础 seed（**不灌演示数据**）。
 *
 * 这里故意用 demo:false：模糊测试要的是自己造出来的、可复现的随机业务，
 * 混进一批固定演示单据会让"覆盖：出库 N 次"这类计数失真。
 * launcher 原本是照这段写的，现在反过来由这段调用它 —— 一份实现，别留第二份。
 */
const inst = await startTempInstance({ name: 'fuzz', demo: false });
const BASE = inst.base;
console.log(`\n完整性模糊测试：${N_OPS} 次随机操作，种子 ${SEED}，端口 ${inst.port}`);

let cookie = '';
async function api(p, method = 'GET', body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) cookie = kv;
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

const failures = [];
function assert(name, cond, detail = '') {
  if (!cond) failures.push(`${name}${detail ? `：${detail}` : ''}`);
}

let serverExited = false;
inst.server.on('exit', () => (serverExited = true));

const cleanup = inst.stop;

try {
  const login = await api('/api/auth/login', 'POST', { username: 'admin', password: '123456' });
  if (login.status !== 200) throw new Error('登录失败');

  const wh = (await api('/api/warehouses')).data;
  const whId = Array.isArray(wh) ? wh[0].id : wh.id;
  const locs = (await api(`/api/warehouses/${whId}/locations`)).data;
  const locations = Array.isArray(locs) ? locs : locs.items;

  // **格子要自己建。** 2026-12-21 起 `seed` 不再预置库位（正式安装一个都不建，只有 `--demo` 才建 12 个），
  // 而这一支用的正是 `demo: false` —— 于是 `pick(locations)` 返回 undefined，
  // 报出来是一句看不出根因的 `Cannot read properties of undefined (reading 'id')`。
  // 依赖"系统帮我建好的格子"本来就是这脚本的隐藏前提，现在它自己造，前提变了也不会静默失效。
  if (!Array.isArray(locations)) throw new Error(`/warehouses/:id/locations 返回的不是数组：${JSON.stringify(locs).slice(0, 80)}`);
  if (locations.length === 0) {
    for (const code of ['F-A1', 'F-A2', 'F-A3', 'F-B1', 'F-B2', 'F-B3']) {
      const mk = await api(`/api/warehouses/${whId}/locations`, 'POST', { code, name: `模糊测试 ${code}` });
      if (mk.status !== 200) throw new Error(`建库位 ${code} 失败：${JSON.stringify(mk.data).slice(0, 90)}`);
      locations.push(mk.data);
    }
    console.log(`  自建 6 个库位（seed 不再预置，见上面那段注释）`);
  }

  // 出库/借出/送修从 v0.1.2 起服务端强制挂客户。这里以前既没建客户也没传 partnerId，
  // 于是出库分支 100% 被拒（统计里那个"出库 0"就是这么来的），归还分支也就永远走不到 ——
  // 自检悄悄停止测试了半个系统，而"八条不变量全过"看起来依然是一片绿。
  const cust = await api('/api/partners', 'POST', { type: 'CUSTOMER', name: '模糊测试客户' });
  if (cust.status !== 200) throw new Error(`建客户失败：${JSON.stringify(cust.data)}`);
  const partnerId = cust.data.id;

  // 取字典拿到真实的类型清单与规则。取不到就必须停：模糊测试一旦退化成"只跑 SALE"，
  // 统计行照样好看，而调拨两腿那条最容易出错的路径又悄悄没人测了（这一轮真的发生过）。
  const dict = await api('/api/history/dict');
  const outTypes = dict.data?.outboundTypes ?? [];
  assert('字典返回了出库类型', outTypes.length > 0, JSON.stringify(dict.data?.outboundTypes ?? null));
  PARTNER_TYPES = outTypes.filter((t) => t.requiresPartner).map((t) => t.value);
  TARGET_WH_TYPES = outTypes.filter((t) => t.requiresTargetWarehouse).map((t) => t.value);
  OUTBOUND_POOL = outTypes.map((t) => t.value);
  assert('字典标出了"必须挂客户"的出库类型', PARTNER_TYPES.length > 0, 'requiresPartner 全为 false？');
  assert('字典标出了"必须选目标仓库"的出库类型', TARGET_WH_TYPES.length > 0, 'requiresTargetWarehouse 全为 false？');
  console.log(`  出库类型 ${OUTBOUND_POOL.length} 种（必须挂客户：${PARTNER_TYPES.join('/')}；必须选目标仓：${TARGET_WH_TYPES.join('/')}）`);

  // 第二个仓库：调拨（TRANSFER）必须有目标仓库才能走通两腿流水，
  // 只有一个仓库时这条路径在模糊测试里永远覆盖不到。
  const wh2res = await api('/api/warehouses', 'POST', { code: 'FZWH2', name: '模糊测试二号仓' });
  if (wh2res.status !== 200) throw new Error(`建第二仓库失败：${JSON.stringify(wh2res.data)}`);
  const wh2 = wh2res.data.id;
  const loc2 = await api(`/api/warehouses/${wh2}/locations`, 'POST', { code: 'B-01', name: 'B区 1号架' });
  if (loc2.status !== 200) throw new Error(`建二号仓库位失败：${JSON.stringify(loc2.data)}`);

  // 状态跟踪（服务端为准，本地只是加速选择）
  const allSns = [];
  const orders = []; // {id, kind:'in'|'out', status}

  let nIn = 0;
  let nOut = 0;
  let nCancel = 0;
  let nReturn = 0;
  let nMove = 0;
  let nTransfer = 0;
  let nScrap = 0;
  let nOther = 0;
  let rejected = 0;

  for (let i = 0; i < N_OPS; i++) {
    if (serverExited) throw new Error(`第 ${i} 步时服务进程退出了（严重：不应崩溃）`);
    const roll = rnd();

    if (roll < 0.35 || allSns.length < 10) {
      // 入库
      const sn = `FZ${String(i).padStart(6, '0')}`;
      const models = ['机型A', '机型B', '机型C'];
      const r = await api('/api/inbound/quick', 'POST', {
        raw: '',
        model: pick(models),
        cpu: chance(0.5) ? 'i5-1234U' : 'R7-5800U',
        gpu: chance(0.5) ? '' : 'MX550',
        ram: pick(['8G', '16G']),
        disk: pick(['256G', '512G', '512G+1T']),
        costYuan: 1000 + Math.floor(rnd() * 9000),
        sn,
        handler: 'fuzz',
        warehouseId: whId,
        locationId: pick(locations).id,
      });
      if (r.status === 200) {
        allSns.push(sn);
        orders.push({ id: r.data?.orderId ?? null, kind: 'in', status: 'CONFIRMED' });
        nIn++;
      } else rejected++;
    } else if (roll < 0.6) {
      // 出库（草稿 + 确认）
      const inStock = await api('/api/stock/serials?status=IN_STOCK&pageSize=20');
      const items = inStock.data?.items ?? [];
      if (!items.length) continue;
      const s = pick(items);
      // 类型清单来自字典，六种出库原因全覆盖：以前只随机 SALE/LOAN/REPAIR，
      // 而调拨是"一张单写两腿流水"、最容易把时间口径写错的一条，一次都没被随机跑过。
      const type = pick(OUTBOUND_POOL);
      const srcWh = s.warehouse?.id ?? whId;
      const body = {
        type,
        warehouseId: srcWh,
        // requiresPartner 为真的类型服务端强制挂客户，其余不传（顺带也测到"不传能不能过"）
        ...(PARTNER_TYPES.includes(type) ? { partnerId } : {}),
        ...(TARGET_WH_TYPES.includes(type) ? { targetWarehouseId: srcWh === whId ? wh2 : whId } : {}),
        lines: [{ productId: s.productId, qty: 1, unitPriceCents: 0, snList: [s.sn] }],
      };
      const c = await api('/api/outbound', 'POST', body);
      if (c.status !== 200) {
        rejected++;
        continue;
      }
      const f = await api(`/api/outbound/${c.data.id}/confirm`, 'POST');
      if (f.status === 200) {
        orders.push({ id: c.data.id, kind: 'out', status: 'CONFIRMED' });
        nOut++;
        if (type === 'TRANSFER') {
          nTransfer++;
          // 调回来的那一腿也走一遍：既覆盖"两腿同 occurredAt"，
          // 又不至于让机器散落在二号仓，把后面 move-location 用例全变成"跨仓被拒"
          const back = await api('/api/outbound', 'POST', {
            type: 'TRANSFER',
            warehouseId: srcWh === whId ? wh2 : whId,
            targetWarehouseId: srcWh,
            lines: [{ productId: s.productId, qty: 1, unitPriceCents: 0, snList: [s.sn] }],
          });
          if (back.status === 200) {
            const bf = await api(`/api/outbound/${back.data.id}/confirm`, 'POST');
            if (bf.status === 200) {
              orders.push({ id: back.data.id, kind: 'out', status: 'CONFIRMED' });
              nOut++;
            } else rejected++;
          } else rejected++;
        } else if (type === 'SCRAP') nScrap++;
        else if (type === 'OTHER') nOther++;
      } else rejected++;
    } else if (roll < 0.72) {
      // 撤销一张已确认单（服务端可能因后续业务拒绝 —— 属正常）
      const live = orders.filter((o) => o.status === 'CONFIRMED' && o.id);
      if (!live.length) continue;
      const o = pick(live);
      const r = await api(`/api/${o.kind === 'in' ? 'inbound' : 'outbound'}/${o.id}/cancel`, 'POST');
      if (r.status === 200) {
        o.status = 'CANCELLED';
        nCancel++;
      } else if (r.status === 409) rejected++;
    } else if (roll < 0.85) {
      // 借出归还 / 维修返库（产出的入库单也登记进 orders，后面可以被随机撤销 —— 归还单撤销是新能力）
      const loans = await api('/api/loans');
      const items = loans.data?.items ?? [];
      if (!items.length) continue;
      const l = pick(items);
      const r = await api(`/api/loans/${l.id}/return`, 'POST', { locationId: pick(locations).id });
      if (r.status === 200) {
        nReturn++;
        if (r.data?.orderId) orders.push({ id: r.data.orderId, kind: 'in', status: 'CONFIRMED' });
      } else rejected++;
    } else {
      // 移动库位
      const inStock = await api('/api/stock/serials?status=IN_STOCK&pageSize=20');
      const items = inStock.data?.items ?? [];
      if (!items.length) continue;
      const r = await api('/api/stock/move-location', 'POST', {
        serialIds: [pick(items).id],
        locationId: pick(locations).id,
      });
      if (r.status === 200) nMove++;
      else rejected++;
    }
  }

  // ---------------------------------------------------------------- H. 并发粘贴同一配置：型号不能裂成两个
  {
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_, k) =>
        api('/api/inbound/quick', 'POST', {
          raw: '',
          model: '并发机型X',
          cpu: 'i9-9999',
          gpu: '',
          ram: '32G',
          disk: '2T',
          costYuan: 9999,
          sn: `FZB${String(k).padStart(4, '0')}`,
          handler: 'fuzz',
          warehouseId: whId,
          locationId: pick(locations).id,
        }),
      ),
    );
    const okBurst = burst.filter((r) => r.status === 200);
    // SQLite 单写者模型下允许个别请求因锁超时失败（原子事务，失败不留垃圾），
    // 但 6 个并发只许出现极少量失败，且失败的错误信息不能是"裂号"相关
    assert('H1 并发入库至少 5 个成功', okBurst.length >= 5, `成功 ${okBurst.length}/6，例 ${JSON.stringify(burst.find((b) => b.status !== 200)?.data?.message ?? '')}`);
    for (const r of okBurst) orders.push({ id: r.data?.orderId ?? null, kind: 'in', status: 'CONFIRMED' });
    const productsForBurst = await api('/api/products?q=' + encodeURIComponent('并发机型X'));
    assert('H2 同一配置只有一个型号', productsForBurst.data?.total === 1, `实际 ${productsForBurst.data?.total} 条`);
  }

  // ---------------------------------------------------------------- F. 并发双击确认
  {
    const inStock = await api('/api/stock/serials?status=IN_STOCK&pageSize=5');
    const s = inStock.data?.items?.[0];
    if (s) {
      const c = await api('/api/outbound', 'POST', {
        type: 'SALE',
        warehouseId: whId,
        partnerId,
        lines: [{ productId: s.productId, qty: 1, unitPriceCents: 0, snList: [s.sn] }],
      });
      if (c.status !== 200) {
        // 建单失败绝不能静默跳过：那等于 F 这条不变量今天没测，而报告仍然是一片绿
        assert('F 前置：并发测试用的出库单必须建得起来', false, JSON.stringify(c.data));
      }
      if (c.status === 200) {
        const results = await Promise.all([
          api(`/api/outbound/${c.data.id}/confirm`, 'POST'),
          api(`/api/outbound/${c.data.id}/confirm`, 'POST'),
          api(`/api/outbound/${c.data.id}/confirm`, 'POST'),
        ]);
        const okCount = results.filter((r) => r.status === 200).length;
        assert('F 并发确认：恰好一次成功', okCount === 1, `成功 ${okCount} 次`);
      }
    }
  }

  // ---------------------------------------------------------------- 补齐覆盖
  // 覆盖面必须靠构造保证，不能靠随机运气：同一份代码换个种子，"撤销"能只发生 7 次，
  // 于是 npm run check 随机红 —— 而随机红的自检教会的只有一件事："再跑一遍就绿了"，
  // 那比没有自检更糟。随机阶段负责找顺序 bug，这一段负责保证每条路径确实被跑过。
  const MIN = { cancel: 10, transfer: 3, scrap: 1, other: 1, ret: 3, out: 20 };

  const coverInbound = async (tag) => {
    const sn = `FZC${tag}${String(coverSeq++).padStart(4, '0')}`;
    const r = await api('/api/inbound/quick', 'POST', {
      raw: '',
      model: '机型A',
      cpu: 'i7-1365U',
      gpu: '',
      ram: '16',
      disk: '512',
      costYuan: 1000,
      sn,
      handler: 'fuzz-cover',
      warehouseId: whId,
      locationId: pick(locations).id,
    });
    if (r.status !== 200) return null;
    nIn++;
    const rec = { id: r.data?.orderId ?? null, kind: 'in', status: 'CONFIRMED' };
    orders.push(rec);
    return { sn, rec };
  };

  const coverOutbound = async (type, sn) => {
    const items = (await api('/api/stock/serials?status=IN_STOCK&pageSize=50')).data?.items ?? [];
    const s = sn ? items.find((x) => x.sn === sn) ?? pick(items) : pick(items);
    if (!s) return null;
    const body = {
      type,
      warehouseId: s.warehouse?.id ?? whId,
      ...(PARTNER_TYPES.includes(type) ? { partnerId } : {}),
      ...(TARGET_WH_TYPES.includes(type) ? { targetWarehouseId: (s.warehouse?.id ?? whId) === whId ? wh2 : whId } : {}),
      lines: [{ productId: s.productId, qty: 1, unitPriceCents: 0, snList: [s.sn] }],
    };
    const c = await api('/api/outbound', 'POST', body);
    if (c.status !== 200) return null;
    const f = await api(`/api/outbound/${c.data.id}/confirm`, 'POST');
    if (f.status !== 200) return null;
    nOut++;
    const rec = { id: c.data.id, kind: 'out', status: 'CONFIRMED' };
    orders.push(rec);
    return { sn: s.sn, rec };
  };

  let coverSeq = 0;
  let guard = 0;
  while ((nCancel < MIN.cancel || nTransfer < MIN.transfer || nScrap < MIN.scrap || nOther < MIN.other || nReturn < MIN.ret || nOut < MIN.out) && guard++ < 120) {
    if (nOut < MIN.out) await coverOutbound('SALE');
    if (nTransfer < MIN.transfer) {
      const t = await coverOutbound('TRANSFER');
      if (t) nTransfer++;
    }
    if (nScrap < MIN.scrap) {
      const s = await coverOutbound('SCRAP');
      if (s) nScrap++;
    }
    if (nOther < MIN.other) {
      const o = await coverOutbound('OTHER');
      if (o) nOther++;
    }
    if (nReturn < MIN.ret) {
      // 借出 → 归还：归还单本身也要能被撤销，所以它登记进 orders 交给下面的撤销分支
      const l = await coverOutbound('LOAN');
      if (l) {
        const loans = (await api('/api/loans?pageSize=50')).data?.items ?? [];
        const loan = loans.find((x) => x.sn === l.sn);
        if (loan) {
          const bk = await api(`/api/loans/${loan.id}/return`, 'POST', { warehouseId: whId, locationId: pick(locations).id, remark: '覆盖补齐' });
          if (bk.status === 200) {
            nReturn++;
            if (bk.data?.orderId) orders.push({ id: bk.data.orderId, kind: 'in', status: 'CONFIRMED' });
          }
        }
      }
    }
    if (nCancel < MIN.cancel) {
      // 先补一台新机器再撤销，保证一定有一张"干净可撤"的单（已确认但后续没被动过）
      const fresh = await coverInbound('K');
      if (fresh?.rec?.id) {
        const r = await api(`/api/inbound/${fresh.rec.id}/cancel`, 'POST');
        if (r.status === 200) {
          fresh.rec.status = 'CANCELLED';
          nCancel++;
        }
      }
    }
  }

  // ---------------------------------------------------------------- A–E. 直接查库断言
  const prisma = new PrismaClient({ datasources: { db: { url: inst.dbUrl } } });

  const verify = await api('/api/stock/verify');
  assert('A 对账通过', verify.data?.ok === true, JSON.stringify(verify.data?.issues ?? []).slice(0, 200));

  const serials = await prisma.serialItem.findMany({
    select: { sn: true, status: true, outboundOrderNo: true, inboundOrderNo: true },
  });
  const outOrders = await prisma.outboundOrder.findMany({ select: { orderNo: true, status: true } });
  const outStatus = new Map(outOrders.map((o) => [o.orderNo, o.status]));

  const badIn = serials.filter((s) => s.status === 'IN_STOCK' && s.outboundOrderNo);
  assert('B1 在库机器不应挂出库单号', badIn.length === 0, `${badIn.length} 台，例 ${badIn[0]?.sn}`);

  const badOut = serials.filter(
    (s) => ['SOLD', 'LOANED', 'REPAIR'].includes(s.status) && (!s.outboundOrderNo || outStatus.get(s.outboundOrderNo) !== 'CONFIRMED'),
  );
  assert('B2 在外机器应挂有效出库单', badOut.length === 0, `${badOut.length} 台，例 ${badOut[0]?.sn}`);

  const cancelled = await prisma.$queryRawUnsafe(
    `SELECT bizNo, SUM(qty) AS net FROM StockLedger
     WHERE bizNo IN (SELECT orderNo FROM InboundOrder WHERE status='CANCELLED'
                    UNION SELECT orderNo FROM OutboundOrder WHERE status='CANCELLED')
     GROUP BY bizNo HAVING net != 0`,
  );
  assert('C 作废单净效应为零', cancelled.length === 0, JSON.stringify(cancelled).slice(0, 200));

  const neg = await prisma.stockBalance.findMany({ where: { qty: { lt: 0 } }, take: 3 });
  assert('D 余额不为负', neg.length === 0, JSON.stringify(neg).slice(0, 200));

  const dup = await prisma.$queryRawUnsafe(
    `SELECT sn, COUNT(*) AS c FROM SerialItem GROUP BY sn HAVING c > 1 LIMIT 3`,
  );
  assert('E SN 无重复', dup.length === 0, JSON.stringify(dup).slice(0, 200));

  // G. 账实相符（独立重算，不走 /verify 接口 —— 接口自己坏了也要能发现）
  const serialByProduct = await prisma.$queryRawUnsafe(
    `SELECT productId, warehouseId, COUNT(*) AS cnt FROM SerialItem
      WHERE status = 'IN_STOCK' AND warehouseId IS NOT NULL
      GROUP BY productId, warehouseId`,
  );
  const balByProduct = await prisma.stockBalance.findMany({ where: { qty: { not: 0 } } });
  const gSerial = new Map(serialByProduct.map((r) => [`${r.productId}::${r.warehouseId}`, Number(r.cnt)]));
  const gBal = new Map(balByProduct.map((r) => [`${r.productId}::${r.warehouseId}`, r.qty]));
  const gIssues = [];
  for (const [key, cnt] of gSerial) if ((gBal.get(key) ?? 0) !== cnt) gIssues.push(`${key}: bal=${gBal.get(key) ?? 0} serial=${cnt}`);
  for (const [key, qty] of gBal) if (!gSerial.has(key) && qty !== 0) gIssues.push(`${key}: bal=${qty} serial=0`);
  assert('G 余额 == 在库序列号数', gIssues.length === 0, gIssues.slice(0, 3).join(' | '));

  // 作废档案（VOIDED）必须彻底离开库存口径
  const badVoid = await prisma.serialItem.count({
    where: { status: 'VOIDED', OR: [{ warehouseId: { not: null } }, { outboundOrderNo: { not: null } }] },
  });
  assert('B3 作废档案不带仓库/出库单号', badVoid === 0, `${badVoid} 台`);

  await prisma.$disconnect();

  console.log(
    `  操作统计：入库 ${nIn} / 出库 ${nOut}（其中调拨 ${nTransfer}、报废 ${nScrap}、其它 ${nOther}）/ 撤销 ${nCancel} / 归还返库 ${nReturn} / 移库 ${nMove} / 被拒 ${rejected}`,
  );

  // 覆盖面断言：每条路径必须真的被跑到，否则"八条不变量全过"是没有意义的。
  // 以前出库分支因为没传 partnerId 被服务端 100% 拒掉，统计行明明白白写着"出库 0"，
  // 却没有任何一条断言会发现这件事 —— 报告照样绿。数字要打印，更要被检查。
  // 门槛只有 MIN 一处（补齐循环和这里的断言必须用同一个数，否则"改一个忘另一个"
  // 会变成"循环补到 10、断言要求 20"这种永远红的写法）。
  assert(`覆盖：出库确认至少发生 ${MIN.out} 次`, nOut >= MIN.out, `实际 ${nOut} 次（出库路径没被跑到，B/C/F 等于没测）`);
  assert(`覆盖：归还/返库至少发生 ${MIN.ret} 次`, nReturn >= MIN.ret, `实际 ${nReturn} 次（收回类入库没被跑到）`);
  assert(`覆盖：撤销至少发生 ${MIN.cancel} 次`, nCancel >= MIN.cancel, `实际 ${nCancel} 次`);
  // 调拨是唯一"一单写两腿"的路径，也是最容易把 occurredAt 写岔的路径 —— 必须真的跑到
  assert(`覆盖：调拨至少发生 ${MIN.transfer} 次（两腿流水与同时间口径）`, nTransfer >= MIN.transfer, `实际 ${nTransfer} 次`);
  assert(`覆盖：报废至少发生 ${MIN.scrap} 次`, nScrap >= MIN.scrap, `实际 ${nScrap} 次`);
  assert(`覆盖：其它出库至少发生 ${MIN.other} 次`, nOther >= MIN.other, `实际 ${nOther} 次`);
} catch (err) {
  failures.push(`执行异常：${err?.message ?? err}`);
} finally {
  await cleanup();
}

console.log('');
if (failures.length) {
  console.log(`✗ 不变量被破坏 ${failures.length} 项：`);
  for (const f of failures) console.log('  - ' + f);
  console.log(`\n（种子 ${SEED} 可复现：node scripts/integrity-fuzz.mjs ${N_OPS} ${SEED}）`);
  process.exit(1);
} else {
  console.log(`✓ 全部不变量成立（A 对账 / B 状态一致 / C 作废归零 / D 余额非负 / E SN 唯一 / F 并发双击 / G 账实相符 / H 配置不裂号）`);
  process.exit(0);
}
