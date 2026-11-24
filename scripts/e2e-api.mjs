/**
 * 接口级业务回归测试。
 * 覆盖：登录、建商品、采购入库、序列号防重复、销售出库、非法出库拦截、
 *      出库撤销、入库撤销、以及每一步之后的库存对账。
 *
 * 运行：node scripts/e2e-api.mjs
 */
const BASE = process.env.WMS_URL ?? 'http://127.0.0.1:8080/api';
const SN1 = `E2E${Date.now().toString(36).toUpperCase()}A`;
const SN2 = `E2E${Date.now().toString(36).toUpperCase()}B`;

let cookie = '';
let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(`${name} ${extra}`);
    console.log(`  ✗ ${name} ${extra}`);
  }
}

async function call(path, method = 'GET', body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  for (const c of setCookies) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) cookie = kv;
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

const expectFail = (r, keyword) =>
  r.status >= 400 && (!keyword || String(r.data?.message ?? '').includes(keyword));

async function main() {
  console.log(`\n接口回归测试 → ${BASE}\n`);

  // ---------------------------------------------------------------- 登录
  let r = await call('/auth/login', 'POST', { username: 'admin', password: '123456' });
  check('管理员登录', r.status === 200 && r.data?.user?.role === 'ADMIN');
  check('登录后下发会话 Cookie', cookie.startsWith('wms_sid='));
  check('错误密码被拒绝', expectFail(await call('/auth/login', 'POST', { username: 'admin', password: 'wrong' }), '用户名或密码错误'));

  // ---------------------------------------------------------------- 基础资料
  const wh = await call('/warehouses');
  const warehouseId = wh.data?.[0]?.id;
  check('默认仓库存在', !!warehouseId, String(wh.status));

  const locs = await call(`/warehouses/${warehouseId}/locations`);
  const locationId = locs.data?.[0]?.id;
  check('库位存在', !!locationId, String(locs.status));

  const product = await call('/products', 'POST', {
    name: 'E2E 自动化测试机',
    brand: 'TEST',
    costCents: 100000,
    priceCents: 150000,
    minStock: 1,
  });
  check('创建商品并自动生成编码', product.status === 200 && /^LN\d+$/.test(product.data?.sku ?? ''), product.data?.message);
  const productId = product.data.id;

  // ---------------------------------------------------------------- 采购入库
  const inbound = await call('/inbound', 'POST', {
    type: 'PURCHASE',
    warehouseId,
    lines: [
      { productId, qty: 2, unitCostCents: 100000, snList: [SN1, SN2] },
    ],
  });
  check('创建入库草稿', inbound.status === 200 && inbound.data?.status === 'DRAFT', inbound.data?.message);
  const inboundId = inbound.data.id;

  // 草稿不应产生库存
  let summary = await call(`/stock/summary?q=E2E`);
  const qtyOf = (s) => {
    const row = (s.data?.items ?? []).find((x) => x.product?.id === productId);
    return row?.qty ?? 0;
  };
  check('草稿状态不影响库存', qtyOf(summary) === 0);

  const confirmIn = await call(`/inbound/${inboundId}/confirm`, 'POST');
  check('确认入库单', confirmIn.status === 200 && confirmIn.data?.status === 'CONFIRMED', confirmIn.data?.message);

  summary = await call(`/stock/summary?q=E2E`);
  check('入库后库存 +2', qtyOf(summary) === 2, `实际 ${qtyOf(summary)}`);

  const serials = await call(`/stock/serials?q=${SN1}`);
  check('序列号已建档且在库', serials.data?.items?.[0]?.status === 'IN_STOCK');

  let verify = await call('/stock/verify');
  check('入库后对账一致', verify.data?.ok === true, JSON.stringify(verify.data?.issues));

  // ---------------------------------------------------------------- 防重复入库
  const dupIn = await call('/inbound', 'POST', {
    type: 'PURCHASE',
    warehouseId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const dupConfirm = await call(`/inbound/${dupIn.data.id}/confirm`, 'POST');
  check('重复序列号采购入库被拒绝', expectFail(dupConfirm, '已存在'), JSON.stringify(dupConfirm.data));
  await call(`/inbound/${dupIn.data.id}/cancel`, 'POST');

  // ---------------------------------------------------------------- 销售出库
  const outbound = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  check('创建出库草稿', outbound.status === 200, outbound.data?.message);
  const outboundId = outbound.data.id;

  const confirmOut = await call(`/outbound/${outboundId}/confirm`, 'POST');
  check('确认销售出库', confirmOut.status === 200 && confirmOut.data?.status === 'CONFIRMED', confirmOut.data?.message);

  const sold = await call(`/stock/serials?q=${SN1}`);
  check('出库后序列号变为已售', sold.data?.items?.[0]?.status === 'SOLD');

  summary = await call(`/stock/summary?q=E2E`);
  check('出库后库存 -1', qtyOf(summary) === 1, `实际 ${qtyOf(summary)}`);

  // 同一台机器再次出库应被拦截
  const again = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  check('已售机器不能再次出库', expectFail(again, '不在库'), JSON.stringify(again.data));

  // 不存在的序列号
  const ghost = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: ['NOT-EXIST-SN'] }],
  });
  check('不存在的序列号被拒绝', expectFail(ghost, '不存在'), JSON.stringify(ghost.data));

  // 数量与序列号不一致
  const mismatch = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    lines: [{ productId, qty: 5, unitPriceCents: 150000, snList: [SN2] }],
  });
  check('数量与序列号个数不一致被拒绝', expectFail(mismatch, '不一致'), JSON.stringify(mismatch.data));

  // ---------------------------------------------------------------- 撤销出库
  const cancelOut = await call(`/outbound/${outboundId}/cancel`, 'POST');
  check('撤销已确认的出库单', cancelOut.status === 200 && cancelOut.data?.status === 'CANCELLED', cancelOut.data?.message);

  const back = await call(`/stock/serials?q=${SN1}`);
  check('撤销后序列号恢复在库', back.data?.items?.[0]?.status === 'IN_STOCK');

  summary = await call(`/stock/summary?q=E2E`);
  check('撤销后库存回到 2', qtyOf(summary) === 2, `实际 ${qtyOf(summary)}`);

  // ---------------------------------------------------------------- 撤销入库
  const cancelIn = await call(`/inbound/${inboundId}/cancel`, 'POST');
  check('撤销已确认的采购入库', cancelIn.status === 200 && cancelIn.data?.status === 'CANCELLED', cancelIn.data?.message);

  summary = await call(`/stock/summary?q=E2E`);
  check('撤销入库后库存归零', qtyOf(summary) === 0, `实际 ${qtyOf(summary)}`);

  const gone = await call(`/stock/serials?q=${SN1}`);
  check('撤销入库后序列号档案被移除', gone.data?.total === 0);

  verify = await call('/stock/verify');
  check('全部撤销后对账仍然一致', verify.data?.ok === true, JSON.stringify(verify.data?.issues));

  // ---------------------------------------------------------------- 粘贴整行入库（自动建型号）
  const quickSn = `QK${Date.now().toString(36).toUpperCase()}`;
  const quickModel = `粘贴测试机 ${quickSn.slice(-4)}`;
  const rawRow = `2026-11-20\t${quickModel}\ti5-1234U\t\t16+512\t6888\t${quickSn}\t张三\t\t\t\t来自Excel`;

  const q = await call('/inbound/quick', 'POST', { raw: rawRow, warehouseId, locationId });
  check('整行粘贴入库成功', q.status === 200 && q.data?.sn === quickSn, JSON.stringify(q.data?.message));
  check('自动新建了型号', q.data?.createdProduct === true);
  check('空显卡识别为核显', q.data?.product?.gpu === '核显');
  check('内存/固态拆分正确', q.data?.product?.ram === '16G' && q.data?.product?.disk === '512G');
  check('入库后落到指定库位', q.data?.location?.id === locationId);
  const quickProductId = q.data?.product?.id;

  const quickSerial = await call(`/stock/serials?q=${quickSn}`);
  const qs = quickSerial.data?.items?.[0];
  check('序列号已建档且在库', qs?.status === 'IN_STOCK');
  check('序列号记录的业务日期', qs?.inboundAt?.slice(0, 10) === '2026-11-20', qs?.inboundAt);

  const quickAgain = await call('/inbound/quick', 'POST', { raw: rawRow, warehouseId, locationId });
  check('同一序列号不能重复粘贴入库', expectFail(quickAgain, '已经在系统里'), JSON.stringify(quickAgain.data));

  // 清理这张测试单
  const quickList = await call(`/inbound?q=${q.data?.orderNo}`);
  const quickOrder = quickList.data?.items?.find((o) => o.orderNo === q.data?.orderNo);
  if (quickOrder) await call(`/inbound/${quickOrder.id}/cancel`, 'POST');

  verify = await call('/stock/verify');
  check('粘贴入库撤销后对账一致', verify.data?.ok === true, JSON.stringify(verify.data?.issues));

  // ---------------------------------------------------------------- 库位移动与历史记录
  const inStock = await call('/stock/serials?status=IN_STOCK&pageSize=1');
  const s1 = inStock.data?.items?.[0];
  check('存在在库机器', !!s1, String(inStock.status));

  if (s1) {
    const locs2 = await call(`/warehouses/${warehouseId}/locations`);
    const target = (locs2.data ?? []).find((l) => l.id !== s1.locationId);
    const mv = await call('/stock/move-location', 'POST', { serialIds: [s1.id], locationId: target.id });
    check('库位移动成功', mv.status === 200 && mv.data?.moved === 1, JSON.stringify(mv.data));

    const moved = await call(`/stock/serials?q=${s1.sn}`);
    check('移动后库位已更新', moved.data?.items?.[0]?.locationId === target.id);

    const back = await call('/stock/move-location', 'POST', { serialIds: [s1.id], locationId: s1.locationId });
    check('可以移回原库位', back.status === 200);

    const bad = await call('/stock/move-location', 'POST', { serialIds: [s1.id], locationId: 'not-exist' });
    check('移动作废库位被拒绝', expectFail(bad, '库位不存在'), JSON.stringify(bad.data));
  }

  // 库位增删
  const tmpCode = `T${Date.now().toString(36).slice(-5).toUpperCase()}`;
  const madeLoc = await call(`/warehouses/${warehouseId}/locations`, 'POST', { code: tmpCode, name: '临时测试库位' });
  check('新建库位', madeLoc.status === 200 && madeLoc.data?.code === tmpCode, JSON.stringify(madeLoc.data));

  const dupLoc = await call(`/warehouses/${warehouseId}/locations`, 'POST', { code: tmpCode, name: '重复编码' });
  check('库位编码不能重复', expectFail(dupLoc, '已存在'), JSON.stringify(dupLoc.data));

  const delEmpty = await call(`/warehouses/${warehouseId}/locations/${madeLoc.data.id}`, 'DELETE');
  check('删除空库位', delEmpty.status === 200, JSON.stringify(delEmpty.data));

  const locList = await call(`/warehouses/${warehouseId}/locations`);
  check('删除后列表里不再有它', !(locList.data ?? []).some((l) => l.id === madeLoc.data.id));

  if (s1?.locationId) {
    const delBusy = await call(`/warehouses/${warehouseId}/locations/${s1.locationId}`, 'DELETE');
    check('有机器的库位不能删除', expectFail(delBusy, '台机器'), JSON.stringify(delBusy.data));
  }

  // 库位查询：按序列号 / 型号 / 配置筛选
  const bySn = await call(`/stock/serials?sn=${encodeURIComponent(s1?.sn ?? '')}`);
  check('按序列号查库位', bySn.data?.items?.[0]?.sn === s1?.sn, JSON.stringify(bySn.data?.total));

  const byModel = await call('/stock/serials?status=IN_STOCK&model=ThinkPad');
  check(
    '按型号筛选',
    byModel.data?.total > 0 && (byModel.data.items ?? []).every((x) => (x.product?.name ?? '').includes('ThinkPad')),
    String(byModel.data?.total),
  );

  const byCpu = await call('/stock/serials?status=IN_STOCK&cpu=i7');
  check(
    '按 CPU 筛选',
    byCpu.data?.total > 0 && (byCpu.data.items ?? []).every((x) => (x.product?.cpu ?? '').includes('i7')),
    String(byCpu.data?.total),
  );

  const byGpu = await call('/stock/serials?status=IN_STOCK&gpu=RTX');
  check(
    '按显卡筛选',
    byGpu.data?.total > 0 && (byGpu.data.items ?? []).every((x) => (x.product?.gpu ?? '').includes('RTX')),
    String(byGpu.data?.total),
  );

  const byMem = await call('/stock/serials?status=IN_STOCK&ram=32&disk=1T');
  check(
    '按内存+固态组合筛选',
    byMem.data?.total > 0 &&
      (byMem.data.items ?? []).every((x) => (x.product?.ram ?? '').includes('32') && (x.product?.disk ?? '').includes('1T')),
    String(byMem.data?.total),
  );

  const onlyInStock = await call('/stock/serials?status=IN_STOCK&pageSize=200');
  check('默认只看在库', (onlyInStock.data?.items ?? []).every((x) => x.status === 'IN_STOCK'));

  const hist = await call('/history?pageSize=5');
  check('历史记录可查询', hist.status === 200 && hist.data?.total > 0, String(hist.status));
  check('历史记录含方向字段', ['IN', 'OUT'].includes(hist.data?.items?.[0]?.direction), JSON.stringify(hist.data?.items?.[0]?.direction));

  const histIn = await call('/history?direction=IN&pageSize=5');
  check('历史记录可按方向筛选', (histIn.data?.items ?? []).every((o) => o.direction === 'IN'));

  const moves = await call('/history/moves?pageSize=5');
  check('库位移动有记录', moves.status === 200 && moves.data?.total >= 2, String(moves.data?.total));

  // ---------------------------------------------------------------- 权限
  const noAuth = await fetch(`${BASE}/products`);
  check('未登录访问被拒绝', noAuth.status === 401);

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  if (fail > 0) {
    console.log('失败明细：');
    for (const f of failures) console.log('  - ' + f);
    process.exitCode = 1;
  }

  // 清理测试商品
  return [productId, quickProductId].filter(Boolean);
}

const productIds = await main().catch((err) => {
  console.error('测试异常：', err);
  process.exitCode = 1;
  return [];
});

if (productIds.length > 0) {
  const { PrismaClient } = await import('@prisma/client');
  process.env.DATABASE_URL = `file:${process.cwd().replace(/\\/g, '/')}/data/wms.db`;
  const prisma = new PrismaClient();
  try {
    for (const id of productIds) {
      await prisma.stockLedger.deleteMany({ where: { productId: id } });
      await prisma.stockBalance.deleteMany({ where: { productId: id } });
      await prisma.inboundLine.deleteMany({ where: { productId: id } });
      await prisma.outboundLine.deleteMany({ where: { productId: id } });
      await prisma.serialItem.deleteMany({ where: { productId: id } });
      await prisma.product.delete({ where: { id } }).catch(() => undefined);
    }
    console.log('\n测试数据已清理。');
  } catch (e) {
    console.log('清理测试数据失败：', e.message);
  } finally {
    await prisma.$disconnect();
  }
}
