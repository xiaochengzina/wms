/**
 * 接口级业务回归测试。
 * 覆盖：登录、建商品、采购入库、序列号防重复、销售出库、非法出库拦截、
 *      出库撤销、入库撤销、以及每一步之后的库存对账。
 *
 * 运行：node scripts/e2e-api.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupDbUrl } from './lib/db-url.mjs';
import { encryptLabelPayload, labelPayloadText } from '../src/shared/label-payload.ts';
import { LABEL_SIZE_DEFAULT } from '../src/shared/label-size.ts';

/**
 * 今天（**本地**日历天）的 YYYY-MM-DD。
 *
 * 别用 `new Date().toISOString().slice(0,10)`：那是 UTC 日，UTC+8 下
 * 每天 00:00–08:00 跑自检会得到「昨天」，于是所有「今天进了一台、今日桶应 +1」
 * 的断言在午夜后集体假红（2026-12-22 00:2x 就是这么红的）。
 * 业务日期本来就是本地日历天概念，这里必须同源。
 */
function localToday(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
import { checkTarget, startTempInstance } from './lib/instance.mjs';
import { newUploadTarget, sweepUploads, writeUploadMeta } from '../src/server/services/restore.ts';

/**
 * 默认**自带环境**：起一个独立临时库 + 独立端口的实例，seed 演示数据，跑完自己收掉。
 *
 * 以前这里写死 `WMS_URL ?? 'http://127.0.0.1/api'`，于是"接口回归 181 项全绿"
 * 并不蕴含"当前这份代码是对的"：服务没起会 ECONNREFUSED；服务起着但跑的是改动前的代码
 * 会全绿但测的不是这次改动；库里没演示数据会 14 项假失败。这一轮四种都踩过。
 * 想对着现成实例跑（比如调试部署问题）仍然可以显式给 WMS_URL（只写站点地址，不含 /api）。
 */
// 上传/换库的 staging 目录写死在 ROOT/data（不跟 WMS_DB_FILE 走），所以这里要按同一个口径找文件
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 上传上限压到 4MB：否则"超限被拒"这条用例得真往磁盘写 200MB。
// 必须在起实例之前设 —— lib/instance.mjs 把 process.env 透传给子进程。
process.env.WMS_MAX_UPLOAD_BYTES = String(4 * 1024 * 1024);

const inst = await checkTarget({ name: 'e2e' });
const BASE = `${inst.base}/api`;
const SN1 = `E2E${Date.now().toString(36).toUpperCase()}A`;
const SN2 = `E2E${Date.now().toString(36).toUpperCase()}B`;
/** 专给「退货入库」回归用的机器：入库 → 销售出库 → 退货入库，全程独立不干扰别的用例 */
const SN_RETURN = `E2ERT${Date.now().toString(36).toUpperCase()}`;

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
  let data;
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
  const r = await call('/auth/login', 'POST', { username: 'admin', password: '123456' });
  check('管理员登录', r.status === 200 && r.data?.user?.role === 'ADMIN');
  check('登录后下发会话 Cookie', cookie.startsWith('wms_sid='));
  check('错误密码被拒绝', expectFail(await call('/auth/login', 'POST', { username: 'admin', password: 'wrong' }), '用户名或密码错误'));

  // P2-14：库里只存会话令牌的 SHA-256，不存本体。
  // 备份文件、.db 拷贝、任何能读表的注入，都不该等于拿到一批可用会话。
  {
    const raw = /wms_sid=([0-9a-f]+)/.exec(cookie)?.[1] ?? '';
    if (!raw) throw new Error('没从 Cookie 里取出会话令牌，这条断言等于没跑');
    const { PrismaClient: PCSess } = await import('@prisma/client');
    const ps = new PCSess();
    try {
      const rows = await ps.session.findMany({ select: { tokenHash: true } });
      const mine = rows.find((r) => r.tokenHash.length === 64);
      check('会话在库里存的是 64 位十六进制哈希', rows.length > 0 && rows.every((r) => /^[0-9a-f]{64}$/.test(r.tokenHash)),
        `共 ${rows.length} 条，样本 ${String(mine?.tokenHash).slice(0, 12)}…`);
      check('库里不存在等于原始令牌的行（备份泄露 ≠ 拿到可用会话）',
        !rows.some((r) => r.tokenHash === raw), raw.slice(0, 8));
      // 带着同一个 Cookie 再打一次受保护接口：必须仍然认得出（哈希查得到）
      const again = await call('/auth/me');
      check('按哈希查会话后登录态照常', again.status === 200 && again.data?.user?.role === 'ADMIN', String(again.status));
      // 滑动过期：把这条会话的到期时间改到"剩余不足一半"，下一次请求应当自动续回来
      const days = Number(process.env.SESSION_DAYS ?? 7);
      const tokenHash = (await import('node:crypto')).createHash('sha256').update(raw).digest('hex');
      const soon = new Date(Date.now() + Math.floor((days * 24 * 3600_000) / 4));
      const updated = await ps.session.updateMany({ where: { tokenHash }, data: { expiresAt: soon } });
      if (updated.count !== 1) throw new Error(`没能定位到当前会话（改了 ${updated.count} 条）`);
      await call('/auth/me');
      const after = await ps.session.findFirst({ where: { tokenHash }, select: { expiresAt: true } });
      const extended = !!after && after.expiresAt.getTime() > soon.getTime() + 3600_000;
      check('剩余不足一半时会自动续期（活跃用户不会在操作中途被踢）', extended,
        `改到 ${soon.toISOString()} 之后读到 ${after ? new Date(after.expiresAt).toISOString() : '无'}（窗口 ${days} 天）`);
    } finally {
      await ps.$disconnect();
    }
  }

  // ---------------------------------------------------------------- 基础资料
  const wh = await call('/warehouses');
  const warehouseId = wh.data?.[0]?.id;

  // 出库 / 借出 / 送修都必须挂客户，先建一个回归用客户
  const cust = await call('/partners', 'POST', {
    type: 'CUSTOMER',
    name: '回归测试客户',
    contact: '测试联系人',
    phone: '13900000000',
  });
  const customerId = cust.data?.id;
  check('编码留空也能建客户', cust.status === 200 && !!customerId, JSON.stringify(cust.data));
  check('新建客户自动发编码 KHxxxx', /^KH\d{4}$/.test(cust.data?.code ?? ''), JSON.stringify(cust.data?.code));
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
    locationId,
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

  // ---------------------------------------------------------------- 草稿占位（InboundSerial.heldSn 唯一索引）
  // 这是 snList 从 JSON 字符串列搬进子表后要买到的东西：同一台机器不能同时被两张草稿占着，
  // 而且占位什么时候放开必须精确 —— 释放少了机器永远进不了新草稿，释放多了等于没防。
  const SN_HOLD = `E2EHD${Date.now().toString(36).toUpperCase()}`;
  const holdA = await call('/inbound', 'POST', {
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 1000, snList: [SN_HOLD] }],
  });
  check('建占位草稿 A', holdA.status === 200 && holdA.data?.id, JSON.stringify(holdA.data?.message ?? holdA.status));
  const holdB = await call('/inbound', 'POST', {
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 1000, snList: [SN_HOLD] }],
  });
  check('同一序列号不能被两张入库草稿同时占用', expectFail(holdB, '已被入库单'), JSON.stringify(holdB.data?.message ?? holdB.status));
  check(
    '占位冲突要点名是哪张单（否则仓管得自己翻草稿列表）',
    String(holdB.data?.message ?? '').includes(holdA.data?.orderNo ?? '###不存在###'),
    JSON.stringify(holdB.data?.message),
  );
  // 改草稿时不能把自己当成"别人占位"
  const holdAself = await call(`/inbound/${holdA.data?.id}`, 'PUT', {
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 1000, snList: [SN_HOLD] }],
  });
  check('草稿改自己明细不被占位拦住', holdAself.status === 200, JSON.stringify(holdAself.data?.message ?? holdAself.status));
  await call(`/inbound/${holdA.data?.id}/cancel`, 'POST');
  const holdC = await call('/inbound', 'POST', {
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 1000, snList: [SN_HOLD] }],
  });
  check('撤销草稿后占位被释放（同一个号可以重新建单）', holdC.status === 200, JSON.stringify(holdC.data?.message ?? holdC.status));
  await call(`/inbound/${holdC.data?.id}/cancel`, 'POST');

  const holdDetail = await call(`/inbound/${inboundId}`);
  check(
    '明细响应仍返回 lines[].sns 数组（存储换成子表但形状不变）',
    Array.isArray(holdDetail.data?.lines?.[0]?.sns) && holdDetail.data.lines[0].sns.includes(SN1),
    JSON.stringify(holdDetail.data?.lines?.[0]?.sns),
  );
  check('明细不再带 snList 字段', holdDetail.data?.lines?.[0]?.snList === undefined, String(holdDetail.data?.lines?.[0]?.snList));

  const confirmIn = await call(`/inbound/${inboundId}/confirm`, 'POST');
  check('确认入库单', confirmIn.status === 200 && confirmIn.data?.status === 'CONFIRMED', confirmIn.data?.message);

  summary = await call(`/stock/summary?q=E2E`);
  check('入库后库存 +2', qtyOf(summary) === 2, `实际 ${qtyOf(summary)}`);

  const serials = await call(`/stock/serials?q=${SN1}`);
  check('序列号已建档且在库', serials.data?.items?.[0]?.status === 'IN_STOCK');

  let verify = await call('/stock/verify');
  check('入库后对账一致', verify.data?.ok === true, JSON.stringify(verify.data?.issues));

  // 体检报告里那五条业务哨兵必须**真的跑起来了**。只看 ok 是不够的：
  // 第一版把列名写错（`balanceQty`，实际叫 `qty`）时 SQL 每次都抛异常，
  // 而 ok 依然是 true —— 一个跑不起来却报全绿的哨兵比没有哨兵更危险。
  const sentinels = verify.data?.sentinels ?? [];
  check(
    '六条业务哨兵都返回了可判定的结果（没有一条是"跑挂了"）',
    sentinels.length === 6 && sentinels.every((s) => Number(s.found) >= 0),
    JSON.stringify(sentinels),
  );
  check(
    '体检声明的不变量条数 ≥ 8（A 流水重算 + G 账实相符 + 六条业务哨兵）',
    Number(verify.data?.invariants ?? 0) >= 8,
    `invariants=${verify.data?.invariants}`,
  );
  // 底线 5 现在落到数据库约束上：specKey 必须 NOT NULL。
  // 可空 + @unique 在 SQLite 里等于没约束（唯一索引不管 NULL，findUnique 也匹配不到 NULL 行），
  // 于是老库/恢复早期备份之后同一配置会继续裂成两个 SKU，而 A/G 两条对账都查不出来。
  // 注意：本文件的 `prisma` 变量是**收尾清理段**才建的局部 client，main() 里没有，
  // 所以这里自己开一个即用即关的（早先直接写 prisma 得到的是 ReferenceError: 未定义）
  const { PrismaClient: PC } = await import('@prisma/client');
  const pxSchema = new PC();
  try {
    const specCol = await pxSchema.$queryRawUnsafe(`PRAGMA table_info("Product")`);
    const specKeyCol = specCol.find((c) => c.name === 'specKey');
    // notnull 是 BigInt，直接和 1 比会恒 false —— 必须先 Number()
    check(
      'Product.specKey 是 NOT NULL（底线 5 由数据库兜，不只是约定）',
      Number(specKeyCol?.notnull) === 1,
      `notnull=${specKeyCol?.notnull}`,
    );
  } finally {
    await pxSchema.$disconnect();
  }

  // ---------------------------------------------------------------- 防重复入库
  const dupIn = await call('/inbound', 'POST', {
    type: 'PURCHASE',
    warehouseId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const dupConfirm = await call(`/inbound/${dupIn.data.id}/confirm`, 'POST');
  check('重复序列号采购入库被拒绝', expectFail(dupConfirm, '已存在'), JSON.stringify(dupConfirm.data));
  await call(`/inbound/${dupIn.data.id}/cancel`, 'POST');

  // 服务端防线：出库必须挂客户，且不能挂已停用的客户
  const noPartner = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  check('出库不挂客户被拒绝', expectFail(noPartner, '必须选择客户'), JSON.stringify(noPartner.data));

  // ------------------------------------------------ 出库直接写客户名（0.2.1 顺手建档案）
  {
    const pnSn = `E2EPN${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const pnName = `回归新建客户${Date.now().toString(36).toUpperCase().slice(-5)}`;
    // 用**独立型号**建这两台：复用共享的 productId 会把后面几条"库存计数"的绝对值顶高，
    // 症状是"出库后库存 -1 实际 3"—— 红的是别人的断言，查起来要绕一大圈
    const pnModel = `E2E 建档测试机${Date.now().toString(36).toUpperCase().slice(-5)}`;
    const mk = (sn) => call('/inbound/quick', 'POST', {
      model: pnModel, cpu: 'I9-14900', gpu: 'RTX4080', ram: '32G', disk: '1T',
      costYuan: 9000, sn, warehouseId, allowNoLocation: true,
    });
    const first = await mk(pnSn);
    const pnProduct = first.data?.product?.id;
    if (!pnProduct) check('批量建档的前提交代：独立型号的机器建出来了', false, JSON.stringify(first.data?.message ?? first.status));
    const before = (await call(`/partners?q=${encodeURIComponent(pnName)}`)).data?.total ?? 0;
    const outByName = await call('/outbound', 'POST', {
      type: 'SALE',
      warehouseId,
      partnerName: pnName,
      lines: [{ productId: pnProduct, qty: 1, unitPriceCents: 150000, snList: [pnSn] }],
    });
    check('只给 partnerName 也能出库（不再要求先去客户管理建一遍）',
      outByName.status === 200 && !!outByName.data?.id, JSON.stringify(outByName.data?.message ?? outByName.status));
    const after = await call(`/partners?q=${encodeURIComponent(pnName)}`);
    check('客户档案被自动建出来', before === 0 && (after.data?.total ?? 0) === 1,
      JSON.stringify({ before, after: after.data?.total }));
    const linked = (await call(`/outbound/${outByName.data?.id}`)).data;
    check('单据挂的就是那个新建客户', linked?.partner?.name === pnName, JSON.stringify(linked?.partner?.name));

    // 同名再来一单：必须复用同一个档案，不能一年建出五个「张三」
    const pnSn2 = `${pnSn}B`;
    await mk(pnSn2);
    const out2 = await call('/outbound', 'POST', {
      type: 'SALE', warehouseId, partnerName: pnName,
      lines: [{ productId: pnProduct, qty: 1, unitPriceCents: 150000, snList: [pnSn2] }],
    });
    const stillOne = (await call(`/partners?q=${encodeURIComponent(pnName)}`)).data?.total ?? 0;
    check('第二次同名出库复用档案（不重复建客户）',
      out2.status === 200 && stillOne === 1, JSON.stringify({ status: out2.status, total: stillOne }));
    check('两次挂的是同一个客户 id',
      (await call(`/outbound/${out2.data?.id}`)).data?.partnerId === linked?.partnerId,
      JSON.stringify({ a: linked?.partnerId }));
  }

  const offCust = await call('/partners', 'POST', { type: 'CUSTOMER', name: '回归测试客户（停用）' });
  await call(`/partners/${offCust.data.id}`, 'PUT', { active: false });
  const stoppedPartner = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: offCust.data.id,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  check('已停用客户不能挂出库单', expectFail(stoppedPartner, '已停用'), JSON.stringify(stoppedPartner.data));

  // ---------------------------------------------------------------- 销售出库
  const outbound = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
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
    partnerId: customerId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  check('已售机器不能再次出库', expectFail(again, '不在库'), JSON.stringify(again.data));

  // 不存在的序列号
  const ghost = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: ['NOT-EXIST-SN'] }],
  });
  check('不存在的序列号被拒绝', expectFail(ghost, '不存在'), JSON.stringify(ghost.data));

  // 数量与序列号不一致
  const mismatch = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId, qty: 5, unitPriceCents: 150000, snList: [SN2] }],
  });
  check('数量与序列号个数不一致被拒绝', expectFail(mismatch, '不一致'), JSON.stringify(mismatch.data));

  // ---------------------------------------------------------------- 撤销出库
  const cancelOut = await call(`/outbound/${outboundId}/cancel`, 'POST');
  check('撤销已确认的出库单', cancelOut.status === 200 && cancelOut.data?.status === 'CANCELLED', cancelOut.data?.message);

  const back = await call(`/stock/serials?q=${SN1}`);
  check('撤销后序列号恢复在库', back.data?.items?.[0]?.status === 'IN_STOCK');
  check(
    '撤销后库位自动恢复（不会变成未归位）',
    back.data?.items?.[0]?.locationId === locationId,
    `实际 locationId=${back.data?.items?.[0]?.locationId ?? 'null'}`,
  );

  // 边界：机器出库期间原库位被删掉了，撤销时不能报错，也不能留下悬空引用
  const tmpLocCode = `X${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const tmpLoc = await call(`/warehouses/${warehouseId}/locations`, 'POST', { code: tmpLocCode, name: '临时库位(撤销测试)' });
  const sn3 = `E2E${Date.now().toString(36).toUpperCase()}C`;
  const in3 = await call('/inbound', 'POST', {
    type: 'PURCHASE',
    warehouseId,
    locationId: tmpLoc.data.id,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [sn3] }],
  });
  await call(`/inbound/${in3.data.id}/confirm`, 'POST');
  const out3 = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [sn3] }],
  });
  await call(`/outbound/${out3.data.id}/confirm`, 'POST');

  const delLoc = await call(`/warehouses/${warehouseId}/locations/${tmpLoc.data.id}`, 'DELETE');
  check('机器出库后库位可以删除', delLoc.status === 200, JSON.stringify(delLoc.data));

  const cancel3 = await call(`/outbound/${out3.data.id}/cancel`, 'POST');
  check('原库位已被删除时，撤销出库不报错', cancel3.status === 200, JSON.stringify(cancel3.data));
  const s3 = await call(`/stock/serials?q=${sn3}`);
  check('此时机器是未归位（库位确实没了）', s3.data?.items?.[0]?.locationId === null, String(s3.data?.items?.[0]?.locationId));
  await call(`/inbound/${in3.data.id}/cancel`, 'POST');

  summary = await call(`/stock/summary?q=E2E`);
  check('撤销后库存回到 2', qtyOf(summary) === 2, `实际 ${qtyOf(summary)}`);

  // ---------------------------------------------------------------- 归还时沿用原入库人
  // 机器出去一趟再回来，以前"谁收的"这一列就空了 —— 归还动线根本不写 handler。
  // 现在建归还单时沿用这台机器当初的入库人，并且要能扛住多轮进出。
  const HSN = `E2EOR${Date.now().toString(36).toUpperCase().slice(-6)}`;
  /** 先按 SN 查机器档案：型号 / 仓库都以库里记的为准，不能假设是本次新建的那个 productId
   *  （/inbound/quick 会按粘贴内容自己找或建型号，和 productId 变量不是同一台） */
  const probeSerial = async () => {
    const s = (await call(`/stock/serials?q=${HSN}&status=ALL`)).data?.items?.find((x) => x.sn === HSN);
    return s ? { id: s.id, productId: s.productId, warehouseId: s.warehouse?.id ?? warehouseId } : null;
  };
  const mkLoanBack = async (type, label) => {
    const s = await probeSerial();
    if (!s) return { fail: '机器档案查不到' };
    const out = await call('/outbound', 'POST', {
      type,
      warehouseId: s.warehouseId,
      partnerId: customerId,
      lines: [{ productId: s.productId, qty: 1, unitPriceCents: 0, snList: [HSN] }],
    });
    if (out.status !== 200) return { fail: `建${label}单失败：${JSON.stringify(out.data?.message ?? out.status)}` };
    const conf = await call(`/outbound/${out.data.id}/confirm`, 'POST');
    if (conf.status !== 200) return { fail: `确认${label}单失败：${JSON.stringify(conf.data?.message ?? conf.status)}` };
    const now = await probeSerial();
    const ret = await call(`/loans/${now.id}/return`, 'POST', { locationId });
    return { ret };
  };

  const quickH = await call('/inbound/quick', 'POST', {
    raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${HSN}\t张三\t\t\t\t`,
    warehouseId,
    locationId,
  });
  check('建带入库人的采购单', quickH.status === 200, JSON.stringify(quickH.data?.message ?? quickH.status));

  const loanBack = await mkLoanBack('LOAN', '借出');
  check('借出并归还走通', !loanBack.fail && loanBack.ret?.status === 200, JSON.stringify(loanBack.fail ?? loanBack.ret?.data?.message ?? loanBack.ret?.status));
  const backOrder = (await call(`/inbound?q=&status=CONFIRMED&pageSize=50`)).data?.items?.find((o) => o.type === 'LOAN_BACK');
  const backDetail = backOrder ? (await call(`/inbound/${backOrder.id}`)).data : null;
  check(
    '借出归还单沿用原入库人',
    backDetail?.handler === '张三',
    JSON.stringify({ handler: backDetail?.handler, type: backDetail?.type }),
  );
  const afterLoan = await call(`/stock/serials?q=${HSN}`);
  check('归还后机器档案仍显示原入库人', afterLoan.data?.items?.[0]?.handler === '张三', JSON.stringify(afterLoan.data?.items?.[0]?.handler));

  // 第二轮：送修返库。此时"当初那张单"已经是上一轮的归还单，入库人必须照样传下来
  const repairBack = await mkLoanBack('REPAIR', '送修');
  check('送修并返库走通', !repairBack.fail && repairBack.ret?.status === 200, JSON.stringify(repairBack.fail ?? repairBack.ret?.data?.message ?? repairBack.ret?.status));
  const orders2 = (await call(`/inbound?status=CONFIRMED&pageSize=50`)).data?.items ?? [];
  const repairOrder = orders2.find((o) => o.type === 'REPAIR_BACK');
  const repairDetail = repairOrder ? (await call(`/inbound/${repairOrder.id}`)).data : null;
  check(
    '多轮进出后入库人仍传得下来（第 2 级按流水回溯）',
    repairDetail?.handler === '张三',
    JSON.stringify({ handler: repairDetail?.handler, type: repairDetail?.type }),
  );

  // 显式填了就以填的为准（"这次是别人代收的"）
  const sForSale = await probeSerial();
  const saleOut = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId: sForSale?.warehouseId ?? warehouseId,
    partnerId: customerId,
    lines: [{ productId: sForSale?.productId ?? productId, qty: 1, unitPriceCents: 0, snList: [HSN] }],
  });
  await call(`/outbound/${saleOut.data.id}/confirm`, 'POST');
  const rtOverride = await call('/inbound/return', 'POST', {
    sn: HSN,
    warehouseId: sForSale?.warehouseId ?? warehouseId,
    locationId,
    handler: '李四',
  });
  const rtOrder = rtOverride.data?.orderId
    ? (await call(`/inbound/${rtOverride.data.orderId}`)).data
    : (await call(`/inbound?q=${rtOverride.data?.orderNo}`)).data?.items?.[0];
  check('退货入库显式填入库人时以填写为准', rtOrder?.handler === '李四', JSON.stringify(rtOrder?.handler ?? rtOverride.data));

  // ---------------------------------------------------------------- 撤销入库
  const cancelIn = await call(`/inbound/${inboundId}/cancel`, 'POST');
  check('撤销已确认的采购入库', cancelIn.status === 200 && cancelIn.data?.status === 'CANCELLED', cancelIn.data?.message);

  summary = await call(`/stock/summary?q=E2E`);
  check('撤销入库后库存归零', qtyOf(summary) === 0, `实际 ${qtyOf(summary)}`);

  const gone = await call(`/stock/serials?q=${SN1}`);
  check('撤销入库后序列号档案被移除', gone.data?.total === 0);

  verify = await call('/stock/verify');
  check('全部撤销后对账仍然一致', verify.data?.ok === true, JSON.stringify(verify.data?.issues));

  // ---------------------------------------------------------------- 作废档案复活 + 归还/撤销链路（v0.1.1 加固项）
  const reviveIn = await call('/inbound', 'POST', {
    type: 'PURCHASE',
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const reviveOk = await call(`/inbound/${reviveIn.data?.id}/confirm`, 'POST');
  check('撤销入库留下的作废档案可重新采购入库', reviveOk.status === 200, JSON.stringify(reviveOk.data?.message ?? reviveOk.status));

  const revived = await call(`/stock/serials?q=${SN1}`);
  check('复活后在库且状态正常', revived.data?.items?.[0]?.status === 'IN_STOCK', String(revived.data?.items?.[0]?.status));

  // 借出 SN1，作为归还链路的"原出库单"
  const loanDoc = await call('/outbound', 'POST', {
    type: 'LOAN',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId, qty: 1, unitPriceCents: 0, snList: [SN1] }],
  });
  await call(`/outbound/${loanDoc.data?.id}/confirm`, 'POST');
  const loanNo = loanDoc.data?.orderNo;

  // 1) 类型细分：借出中的机器不能走「退货入库」（那是给已售机器用的）
  const wrongType = await call('/inbound', 'POST', {
    type: 'RETURN',
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 0, snList: [SN1] }],
  });
  const wt = await call(`/inbound/${wrongType.data?.id}/confirm`, 'POST');
  check('归还类型与机器状态必须匹配（借出机不能走退货入库）', expectFail(wt, '只接收'), JSON.stringify(wt.data?.message ?? wt.status));
  await call(`/inbound/${wrongType.data?.id}/cancel`, 'POST');

  // 2) SN 归属校验：不能把 A 机型的机器挂到 B 机型名下归还
  const p2 = await call('/products', 'POST', { name: 'E2E 归还错位机', brand: 'TEST', costCents: 1 });
  const wrongProd = await call('/inbound', 'POST', {
    type: 'LOAN_BACK',
    warehouseId,
    locationId,
    lines: [{ productId: p2.data?.id, qty: 1, unitCostCents: 0, snList: [SN1] }],
  });
  const wp = await call(`/inbound/${wrongProd.data?.id}/confirm`, 'POST');
  check('归还入库校验 SN 的商品归属', expectFail(wp, '不能挂到'), JSON.stringify(wp.data?.message ?? wp.status));
  await call(`/inbound/${wrongProd.data?.id}/cancel`, 'POST');

  // 3) 正确归还 → 撤销归还 → 机器回到借出、挂回原借出单
  const goodBack = await call('/inbound', 'POST', {
    type: 'LOAN_BACK',
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const gb = await call(`/inbound/${goodBack.data?.id}/confirm`, 'POST');
  check('借出归还入库成功', gb.status === 200, JSON.stringify(gb.data?.message ?? gb.status));

  const cancelBack = await call(`/inbound/${goodBack.data?.id}/cancel`, 'POST');
  check('归还单支持直接撤销（不再只能开反向出库）', cancelBack.status === 200, JSON.stringify(cancelBack.data?.message ?? cancelBack.status));

  const backToLoan = await call(`/stock/serials?q=${SN1}`);
  const b2l = backToLoan.data?.items?.[0];
  check(
    '撤销归还后机器回到借出并挂回原借出单',
    b2l?.status === 'LOANED' && b2l?.outboundOrderNo === loanNo,
    `${b2l?.status}/${b2l?.outboundOrderNo}`,
  );
  check('撤销归还后对账一致', (await call('/stock/verify')).data?.ok === true);

  // 3b) 再正确归还一次，把机器拿回库里，继续销售/退货链路
  const backAgain = await call('/inbound', 'POST', {
    type: 'LOAN_BACK',
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const ba = await call(`/inbound/${backAgain.data?.id}/confirm`, 'POST');
  check('再次归还成功', ba.status === 200, JSON.stringify(ba.data?.message ?? ba.status));

  // 4) 单据依赖链：已售 → 退货入库 → 此时不许撤销原销售单（后续有有效归还单）
  const saleDoc = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId, qty: 1, unitPriceCents: 150000, snList: [SN1] }],
  });
  await call(`/outbound/${saleDoc.data?.id}/confirm`, 'POST');
  const retIn = await call('/inbound', 'POST', {
    type: 'RETURN',
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [SN1] }],
  });
  const ri = await call(`/inbound/${retIn.data?.id}/confirm`, 'POST');
  check('已售机器退货入库成功', ri.status === 200, JSON.stringify(ri.data?.message ?? ri.status));

  const earlySaleCancel = await call(`/outbound/${saleDoc.data?.id}/cancel`, 'POST');
  check('销售单之后有有效退货单时，撤销被拒绝', expectFail(earlySaleCancel, '后续'), JSON.stringify(earlySaleCancel.data?.message ?? earlySaleCancel.status));

  const cancelRet = await call(`/inbound/${retIn.data?.id}/cancel`, 'POST');
  check('退货入库单可撤销', cancelRet.status === 200, JSON.stringify(cancelRet.data?.message ?? cancelRet.status));

  const afterRetCancel = await call(`/stock/serials?q=${SN1}`);
  check(
    '撤销退货后机器回到已售、挂回原销售单',
    afterRetCancel.data?.items?.[0]?.status === 'SOLD' && afterRetCancel.data?.items?.[0]?.outboundOrderNo === saleDoc.data?.orderNo,
    String(afterRetCancel.data?.items?.[0]?.status),
  );

  const saleCancelNow = await call(`/outbound/${saleDoc.data?.id}/cancel`, 'POST');
  check('作废退货单后，销售单可以撤销了', saleCancelNow.status === 200, JSON.stringify(saleCancelNow.data?.message ?? saleCancelNow.status));

  check('归还/撤销全链路走完，对账仍一致', (await call('/stock/verify')).data?.ok === true);

  // 收尾：按依赖链从后往前作废（归还单 → 借出单 → 复活采购单），机器回到作废档案
  await call(`/inbound/${backAgain.data?.id}/cancel`, 'POST');
  const loanCancelNow = await call(`/outbound/${loanDoc.data?.id}/cancel`, 'POST');
  check('归还作废后借出单也能撤销', loanCancelNow.status === 200, JSON.stringify(loanCancelNow.data?.message ?? loanCancelNow.status));
  await call(`/inbound/${reviveIn.data?.id}/cancel`, 'POST');
  const afterAll = await call(`/stock/serials?status=IN_STOCK&q=${SN1}`);
  check('全链路结束后机器不再在库', (afterAll.data?.total ?? 0) === 0, String(afterAll.data?.total));
  check('全链路收尾后对账一致', (await call('/stock/verify')).data?.ok === true, JSON.stringify((await call('/stock/verify')).data?.issues));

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
  // 按**本地日历天**比，不看 ISO 串的前 10 个字符：bizDate 存的是本地零点，
  // 在 UTC+8 下 `toISOString().slice(0,10)` 会显示成前一天。
  // 旧断言写的正是那个切片 —— 它把"按 UTC 零点存"这个 bug 的形状当成了事实（P0-4 修完就红在这里）
  {
    const inboundDay = new Date(qs?.inboundAt ?? 0);
    check('序列号记录的业务日期（本地日历天 2026-11-20）',
      inboundDay.getFullYear() === 2026 && inboundDay.getMonth() === 10 && inboundDay.getDate() === 20,
      qs?.inboundAt);
  }
  // 备注必须落在机器本身上（原来只写到单据，库位查询里看不到）
  check(
    '备注写到序列号记录上',
    typeof qs?.remark === 'string' && qs.remark.includes('来自Excel'),
    JSON.stringify(qs?.remark),
  );
  // 入库人是独立字段（单据 extra.handler），不再拼进备注：界面要分两列显示
  check('入库人单独返回', qs?.handler === '张三', JSON.stringify(qs?.handler));
  check(
    '备注不再拼入库人前缀',
    typeof qs?.remark === 'string' && !qs.remark.includes('入库人'),
    JSON.stringify(qs?.remark),
  );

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

  // ---------------------------------------------------------------- 库位容量上限
  // 机器一律先在「无限制」的库位里造出来，再用移库去撞上限 ——
  // 被拦的入库根本不会创建序列号，拿它的 SN 去移库只会测到个 null。
  {
    const CAP = `CP${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const mkLoc = async (suffix, capacity) => {
      const r = await call(`/warehouses/${warehouseId}/locations`, 'POST', {
        code: `${CAP}${suffix}`,
        name: `容量测试${suffix}`,
        capacity,
      });
      check(`建库位 ${CAP}${suffix}（容量 ${capacity ?? '无限制'}）`, r.status === 200 && !!r.data?.id, JSON.stringify(r.data?.message ?? r.status));
      return r.data;
    };
    const park = await mkLoc('P', null);
    const twoCap = await mkLoc('A', 2);
    const oneCap = await mkLoc('B', 1);

    let seq = 0;
    const makeIn = async (n, where) => {
      const sns = Array.from({ length: n }, () => `E2ECAP${Date.now().toString(36).toUpperCase().slice(-6)}${(seq += 1)}`);
      const c = await call('/inbound', 'POST', {
        type: 'PURCHASE',
        warehouseId,
        locationId: where.id,
        lines: [{ productId, qty: n, unitCostCents: 1, snList: sns }],
      });
      const f = await call(`/inbound/${c.data?.id}/confirm`, 'POST');
      return { sns, confirm: f, orderId: c.data?.id };
    };
    const serialOf = async (sn) => (await call(`/stock/serials?q=${sn}&status=ALL`)).data?.items?.[0];

    const batch = await makeIn(4, park);
    check('先在无限制库位造 4 台', batch.confirm.status === 200, JSON.stringify(batch.confirm.data?.message ?? batch.confirm.status));
    const s1 = await serialOf(batch.sns[0]);
    const s2 = await serialOf(batch.sns[1]);
    const s3 = await serialOf(batch.sns[2]);
    const s4 = await serialOf(batch.sns[3]);

    const move = async (ids, loc) => call('/stock/move-location', 'POST', { serialIds: ids, locationId: loc.id });

    const m1 = await move([s1?.id, s2?.id], twoCap);
    check('移 2 台进限容 2 的库位成功', m1.status === 200, JSON.stringify(m1.data?.message ?? m1.status));

    const m2 = await move([s3?.id], twoCap);
    check(
      '第 3 台被拦（提示里带上限、已放、要进几台）',
      m2.status === 409 && /限容 2 台/.test(String(m2.data?.message ?? '')) && /已放 2 台/.test(String(m2.data?.message ?? '')),
      JSON.stringify(m2.data?.message ?? m2.status),
    );
    const s3after = await serialOf(batch.sns[2]);
    check('被拦的移库没有改动机器库位', s3after?.locationId === park.id, JSON.stringify(s3after?.locationId));

    const inFull = await makeIn(1, twoCap);
    check('入库直接撞满库位同样被拦（拦在记账之前）', inFull.confirm.status === 409, JSON.stringify(inFull.confirm.data?.message ?? inFull.confirm.status));
    const ghost = await call(`/stock/serials?q=${inFull.sns[0]}&status=ALL`);
    check('被拦的入库没有留下半入库的机器', (ghost.data?.items ?? []).length === 0, JSON.stringify(ghost.data?.total));
    await call(`/inbound/${inFull.orderId}/cancel`, 'POST');

    const freeOne = await move([s1?.id], park);
    check('腾出一台', freeOne.status === 200, JSON.stringify(freeOne.data?.message ?? freeOne.status));
    const m3 = await move([s3?.id], twoCap);
    check('腾出位置后第 3 台可以移入', m3.status === 200, JSON.stringify(m3.data?.message ?? m3.status));

    const toUnlimited = await call(`/warehouses/${warehouseId}/locations/${twoCap.id}`, 'PUT', { capacity: null });
    check(
      '容量能改回无限制（PUT 必须显式发 null，partial 校验否则当作没改）',
      toUnlimited.status === 200 && toUnlimited.data?.capacity === null,
      JSON.stringify(toUnlimited.data?.capacity ?? toUnlimited.status),
    );
    const m4 = await move([s4?.id], twoCap);
    check('改成无限制后不再拦', m4.status === 200, JSON.stringify(m4.data?.message ?? m4.status));

    // 上限调低到低于现有：允许（架子自然疏散），但不许赶走已在架的
    const lower = await call(`/warehouses/${warehouseId}/locations/${twoCap.id}`, 'PUT', { capacity: 2 });
    check('上限可以调低到低于现有台数', lower.status === 200 && lower.data?.capacity === 2, JSON.stringify(lower.data?.capacity ?? lower.status));
    const onTwo = (await call('/stock/serials?pageSize=500')).data?.items?.filter((x) => x.locationId === twoCap.id).length ?? 0;
    check('调低上限没有把已在架的机器赶走', onTwo === 3, `实际还有 ${onTwo} 台`);
    const back = await makeIn(1, park);
    check('再造一台备用', back.confirm.status === 200, JSON.stringify(back.confirm.data?.message ?? back.confirm.status));
    const sB = await serialOf(back.sns[0]);
    const m5 = await move([sB?.id], twoCap);
    check('超员库位拒绝新机器进入', m5.status === 409, JSON.stringify(m5.data?.message ?? m5.status));

    // 撤销出库归位也受限（按决定：拦住并提示先腾位），腾开后才允许
    const o1 = await move([s1?.id], oneCap);
    check('移 1 台进限容 1 的库位', o1.status === 200, JSON.stringify(o1.data?.message ?? o1.status));
    const sellOut = await call('/outbound', 'POST', {
      type: 'SALE',
      warehouseId,
      partnerId: customerId,
      lines: [{ productId: s1?.productId ?? productId, qty: 1, unitPriceCents: 1, snList: [s1?.sn] }],
    });
    const sellOk = await call(`/outbound/${sellOut.data?.id}/confirm`, 'POST');
    check('把它出库（空出那一格）', sellOk.status === 200, JSON.stringify(sellOk.data?.message ?? sellOk.status));
    const o2 = await move([sB?.id], oneCap);
    check('空位被别人补上', o2.status === 200, JSON.stringify(o2.data?.message ?? o2.status));
    const cancelBack = await call(`/outbound/${sellOut.data?.id}/cancel`, 'POST');
    check(
      '原库位已满时撤销被拦并提示先腾位',
      cancelBack.status === 409 && /限容/.test(String(cancelBack.data?.message ?? '')),
      JSON.stringify(cancelBack.data?.message ?? cancelBack.status),
    );
    const halfState = await serialOf(s1?.sn);
    check('被拦的撤销整体回滚（仍是已售，没有半撤销）', halfState?.status === 'SOLD', JSON.stringify(halfState?.status));
    const undo = await move([sB?.id], park);
    check('把补进来的移走', undo.status === 200, JSON.stringify(undo.data?.message ?? undo.status));
    const cancelOk = await call(`/outbound/${sellOut.data?.id}/cancel`, 'POST');
    check('腾开位置后撤销成功', cancelOk.status === 200, JSON.stringify(cancelOk.data?.message ?? cancelOk.status));
    const homeAgain = await serialOf(s1?.sn);
    check('撤销成功后机器回到原库位', homeAgain?.locationId === oneCap.id, JSON.stringify(homeAgain?.locationId));
  }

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
    // 接口查询本身不区分大小写（SQLite LIKE），断言也要一致，否则真实数据里的 I7-14650 会被误判
    byCpu.data?.total > 0 && (byCpu.data.items ?? []).every((x) => (x.product?.cpu ?? '').toLowerCase().includes('i7')),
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
  // 演示数据必须带着入库人：否则"入库人"这一列在界面和 docs/images 截图里永远是空的，
  // 而这正是标签、出入库记录、导出的第 8 列 —— 没有数据，功能等于没被演示过。
  // （不能只看 /history 第一页：那时列表里全是本脚本自己刚建的测试单。）
  const demoIn = await call('/inbound?pageSize=50');
  const demoHandlers = (demoIn.data?.items ?? []).filter((o) => o.type === 'PURCHASE' && o.handler).map((o) => o.handler);
  check('演示数据里入库人不是空的', demoHandlers.length > 0, JSON.stringify((demoIn.data?.items ?? []).slice(0, 6).map((o) => [o.orderNo, o.handler])));
  const demoHist = await call('/history?q=RK-DEMO-0001');
  check(
    '历史记录读得出演示单的入库人（读链路通到列）',
    (demoHist.data?.items ?? []).some((x) => x.orderNo === 'RK-DEMO-0001' && !!x.handler),
    JSON.stringify((demoHist.data?.items ?? []).map((x) => [x.orderNo, x.handler])),
  );
  check('历史记录含方向字段', ['IN', 'OUT'].includes(hist.data?.items?.[0]?.direction), JSON.stringify(hist.data?.items?.[0]?.direction));

  const histIn = await call('/history?direction=IN&pageSize=5');
  check('历史记录可按方向筛选', (histIn.data?.items ?? []).every((o) => o.direction === 'IN'));

  // 业务规则的唯一出处是 src/shared/constants.ts，字典把它回传出来 —— 界面必填标记和脚本造数都靠这个，
  // 回传缺了字段不会有人报错，只会退化成"前端让人提交、后端拒绝"。
  const dict = await call('/history/dict');
  const outTypes = dict.data?.outboundTypes ?? [];
  const byVal = Object.fromEntries(outTypes.map((t) => [t.value, t]));
  check(
    '字典回传全部 6 种出库类型',
    outTypes.length === 6 && ['SALE', 'LOAN', 'REPAIR', 'SCRAP', 'TRANSFER', 'OTHER'].every((v) => byVal[v]),
    outTypes.map((t) => t.value).join('/'),
  );
  check(
    '字典标出必须挂客户的三种出库',
    ['SALE', 'LOAN', 'REPAIR'].every((v) => byVal[v]?.requiresPartner === true) &&
      ['SCRAP', 'TRANSFER', 'OTHER'].every((v) => byVal[v]?.requiresPartner === false),
    JSON.stringify(outTypes.map((t) => [t.value, t.requiresPartner])),
  );
  check('只有调拨要求目标仓库', Object.entries(byVal).every(([v, t]) => t.requiresTargetWarehouse === (v === 'TRANSFER')));
  check('借出与送修标记为需归还', byVal.LOAN?.requiresReturn === true && byVal.REPAIR?.requiresReturn === true && byVal.SALE?.requiresReturn === false);
  // 送修不挂客户必须被拒 —— 这条断言和上面字典那条是配对的：
  // 规则位标了、校验却没跟上（或反过来），这里就会红。
  const probe = (onlyInStock.data?.items ?? []).find((x) => x.status === 'IN_STOCK');
  const repairNoPartner = await call('/outbound', 'POST', {
    type: 'REPAIR',
    warehouseId: probe?.warehouse?.id ?? warehouseId,
    lines: [{ productId: probe?.productId ?? productId, qty: 1, unitPriceCents: 0, snList: [probe?.sn ?? SN1] }],
  });
  check('送修不挂客户会被拒（与字典标的一致）', expectFail(repairNoPartner, '必须选择客户'), JSON.stringify(repairNoPartner.data?.message ?? repairNoPartner.status));
  // 万一规则位和校验不一致导致真建出了草稿，立刻作废，别污染后面的条数断言
  if (repairNoPartner.status === 200 && repairNoPartner.data?.orderId) {
    await call(`/outbound/${repairNoPartner.data.orderId}/cancel`, 'POST');
  }
  const badType = await call('/outbound', 'POST', {
    type: 'GIFT',
    warehouseId,
    lines: [{ productId, qty: 1, unitPriceCents: 0, snList: [probe?.sn ?? SN1] }],
  });
  check('未登记的出库类型进不了枚举', badType.status === 400, String(badType.status));
  if (badType.status === 200 && badType.data?.orderId) await call(`/outbound/${badType.data.orderId}/cancel`, 'POST');

  const moves = await call('/history/moves?pageSize=5');
  check('库位移动有记录', moves.status === 200 && moves.data?.total >= 2, String(moves.data?.total));

  // LocationMove 是"一台一行 + batch 折叠"，这两半都得验：
  // 只查"有没有记录"发现不了"批量移动被拆成 N 行显示"或"折叠丢了台数"。
  const three = await call(`/stock/serials?status=IN_STOCK&warehouseId=${warehouseId}&pageSize=3`);
  const threeIds = (three.data?.items ?? []).map((x) => x.id);
  const locs3 = await call(`/warehouses/${warehouseId}/locations`);
  // 目标库位必须避开这三台当前所在的库位，否则会被"已经在目标库位里了"正当拒绝
  const occupied = new Set((three.data?.items ?? []).map((x) => x.location?.id));
  const target3 = (locs3.data ?? []).find((l) => l.active && !occupied.has(l.id));

  if (threeIds.length >= 3 && target3) {
    const batchMove = await call('/stock/move-location', 'POST', { serialIds: threeIds.slice(0, 3), locationId: target3.id });
    check('一次移动 3 台成功', batchMove.status === 200 && batchMove.data?.moved === 3, JSON.stringify(batchMove.data));

    const afterBatch = await call('/history/moves?pageSize=1');
    const top = afterBatch.data?.items?.[0];
    check(
      '一次操作在历史里折叠成一行、台数与 SN 都对',
      !!top && top.count === 3 && top.sns?.length === 3,
      JSON.stringify({ count: top?.count, sns: top?.sns?.length }),
    );
    check(
      '折叠行的库位与操作人是快照值',
      !!top && top.to === target3.code && !!top.operator && !!top.warehouse,
      JSON.stringify({ to: top?.to, operator: top?.operator, warehouse: top?.warehouse }),
    );
  } else {
    check('批量折叠用例的前置条件（在库≥3 且有备用库位）', false, `在库 ${threeIds.length} 台，备用库位 ${target3 ? '有' : '无'}`);
  }

  // ---------------------------------------------------------------- 待还清单
  const loans = await call('/loans');
  check('待还清单可查询', loans.status === 200 && Array.isArray(loans.data?.items), String(loans.status));
  check('待还统计存在', typeof loans.data?.summary?.total === 'number', JSON.stringify(loans.data?.summary));

  const loan = loans.data?.items?.[0];
  if (loan) {
    const origDue = loan.dueDate;
    const newDue = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const ext = await call(`/loans/${loan.id}/extend`, 'POST', { dueDate: newDue });
    check('续借成功', ext.status === 200, JSON.stringify(ext.data));

    const afterExt = await call('/loans');
    const extRow = afterExt.data.items.find((x) => x.id === loan.id);
    check('续借后应还日期已更新', (extRow?.dueDate ?? '').slice(0, 10) === newDue, String(extRow?.dueDate));

    const ret = await call(`/loans/${loan.id}/return`, 'POST', { locationId });
    check('归还有效', ret.status === 200, JSON.stringify(ret.data));

    const afterRet = await call('/loans');
    check('归还后不再出现在待还清单', !afterRet.data.items.some((x) => x.id === loan.id));

    const backSerial = await call(`/stock/serials?q=${loan.sn}`);
    const bs = backSerial.data?.items?.[0];
    check('归还后机器在库且回到指定库位', bs?.status === 'IN_STOCK' && bs?.locationId === locationId, `${bs?.status}/${bs?.locationId}`);

    // 还原成借出状态，保持演示数据不变
    const reloan = await call('/outbound', 'POST', {
      type: 'LOAN',
      warehouseId,
      partnerId: customerId,
      dueDate: origDue ? origDue.slice(0, 10) : null,
      lines: [{ productId: bs.productId, qty: 1, unitPriceCents: 0, snList: [loan.sn] }],
    });
    await call(`/outbound/${reloan.data.id}/confirm`, 'POST');
    // 原来这里是 `check('演示借出数据已还原', true)` —— 一条**恒真断言**：
    // 上面 reloan / confirm 的返回一个都没判，所以这一步无论发生什么它都打 ✓。
    // 现在验真实状态：机器必须回到「借出」并挂着一张出库单，否则后面的用例
    // 是在一份被改坏的演示数据上跑的，而报告依然全绿。
    const restored = await call(`/stock/serial/${encodeURIComponent(loan.sn)}`);
    const rs = restored.data?.serial ?? restored.data;
    check(
      '演示借出数据已还原（重新借出后状态=LOANED 且挂着出库单号）',
      rs?.status === 'LOANED' && !!rs?.outboundOrderNo,
      `status=${rs?.status} outboundOrderNo=${rs?.outboundOrderNo} reloan=${reloan.status} confirm 未判`,
    );
  }

  // ---------------------------------------------------------------- 送修也属于外借未还
  const inStockList = await call('/stock/serials?status=IN_STOCK&pageSize=10');
  const repairTarget = (inStockList.data?.items ?? []).find((s) => s.sn !== s1?.sn);

  if (repairTarget) {
    const repairOut = await call('/outbound', 'POST', {
      type: 'REPAIR',
      warehouseId,
      partnerId: customerId,
      lines: [{ productId: repairTarget.productId, qty: 1, unitPriceCents: 0, snList: [repairTarget.sn] }],
    });
    check('送修出库可创建', repairOut.status === 200, JSON.stringify(repairOut.data));
    await call(`/outbound/${repairOut.data.id}/confirm`, 'POST');

    const afterRepair = await call(`/stock/serials?q=${repairTarget.sn}`);
    check('送修后状态为维修中', afterRepair.data?.items?.[0]?.status === 'REPAIR');

    const screenRepair = await call('/stock/screen');
    check(
      '大屏「外借未还」把送修也算进去',
      screenRepair.data?.totals?.loaned >= 2,
      `实际 ${screenRepair.data?.totals?.loaned}（应为借出+送修）`,
    );

    const loansWithRepair = await call('/loans');
    const repairRow = (loansWithRepair.data?.items ?? []).find((i) => i.sn === repairTarget.sn);
    check('送修的机器出现在待还清单', !!repairRow, String(loansWithRepair.data?.total));
    check('待还清单区分借出与送修', repairRow?.kind === 'REPAIR' && repairRow?.kindLabel === '送修', String(repairRow?.kind));
    check(
      '汇总里分别统计借出与送修',
      (loansWithRepair.data?.summary?.loaned ?? 0) >= 1 && (loansWithRepair.data?.summary?.repair ?? 0) >= 1,
      JSON.stringify(loansWithRepair.data?.summary),
    );

    const repairBack = await call(`/loans/${repairRow.id}/return`, 'POST', { locationId: repairTarget.locationId });
    check('送修返库成功', repairBack.status === 200, JSON.stringify(repairBack.data));
    check('返库走的是「维修返库」入库单', repairBack.data?.inboundType === 'REPAIR_BACK', String(repairBack.data?.inboundType));

    const afterBack = await call(`/stock/serials?q=${repairTarget.sn}`);
    check(
      '返库后机器在库且回到原库位',
      afterBack.data?.items?.[0]?.status === 'IN_STOCK' && afterBack.data?.items?.[0]?.locationId === repairTarget.locationId,
      `${afterBack.data?.items?.[0]?.status}/${afterBack.data?.items?.[0]?.locationId}`,
    );

    const extendRepair = await call(`/loans/${repairTarget.id}/extend`, 'POST', { dueDate: '2026-12-31' });
    check('送修的机器不能续借', expectFail(extendRepair, '借出'), JSON.stringify(extendRepair.data));
  }

  // ---------------------------------------------------------------- 盘点
  const createdStocktakes = [];
  // 下面要"扫掉除最后一台以外的全部"，所以必须挑一个在库 ≥2 台的库位。
  // 原来直接用 locs[0]：本段之前的出入库与移位会让第一个库位只剩 1 台，
  // slice(0, 0) 就成了空列表，接口按规则报 400「没有识别到序列号」，
  // 而 JSON.stringify(undefined) 让断言的附加信息退化成空串 —— 一个看不懂的假失败。
  const screenForSt = await call('/stock/screen');
  const stLoc = (screenForSt.data?.locations ?? [])
    .filter((l) => l.warehouseId === warehouseId && l.qty >= 2)
    .sort((a, b) => b.qty - a.qty)[0];
  const stCreate = await call('/stocktakes', 'POST', stLoc
    ? { warehouseId, locationId: stLoc.id, remark: '接口回归测试' }
    : { warehouseId, remark: '接口回归测试' });
  check('新建盘点单', stCreate.status === 200 && !!stCreate.data?.id, JSON.stringify(stCreate.data));
  const stId = stCreate.data.id;
  createdStocktakes.push(stId);

  const stDetail = await call(`/stocktakes/${stId}`);
  const stStat = stDetail.data?.stat;
  check('盘点单按库位快照了应盘数', stStat?.expected > 0, String(stStat?.expected));
  check('新建时未盘到 = 应盘', stStat?.missing === stStat?.expected, JSON.stringify(stStat));

  // 详情响应的形状（审查 P2-20）：整仓 6000 台时逐行挂商品配置会把响应顶到 1.9MB，
  // 手机上点开抽屉就是"转好几秒"。配置改成去重的一份 `products`，行内只留 productId。
  // 这条断言钉的是"别再退回逐行挂"——它不会报错，只会让响应悄悄变大。
  {
    const its = stDetail.data?.items ?? [];
    const withProduct = its.filter((i) => 'product' in i).length;
    const withStocktakeId = its.filter((i) => 'stocktakeId' in i).length;
    check('明细行不再逐行重复商品对象', withProduct === 0 && withStocktakeId === 0,
      `product ${withProduct} 行 / stocktakeId ${withStocktakeId} 行`);
    const pidSet = new Set(its.map((i) => i.productId).filter(Boolean));
    const prodIds = new Set((stDetail.data?.products ?? []).map((p) => p.id));
    check('去重的配置表覆盖所有明细行的商品', [...pidSet].every((id) => prodIds.has(id)),
      `${pidSet.size} 个商品 / 表里 ${prodIds.size} 个`);
    check('配置表带得出「配置」列要拼的四项',
      (stDetail.data?.products ?? []).every((p) => 'cpu' in p && 'gpu' in p && 'ram' in p && 'disk' in p));
  }

  const snapSns = (stDetail.data?.items ?? []).filter((i) => i.expected).map((i) => i.sn);
  const scanSome = await call(`/stocktakes/${stId}/scan`, 'POST', { sns: snapSns.slice(0, snapSns.length - 1) });
  check(
    '扫码后已盘到数量正确',
    scanSome.data?.stat?.scannedExpected === snapSns.length - 1,
    JSON.stringify(scanSome.data?.stat),
  );

  const scanGhost = await call(`/stocktakes/${stId}/scan`, 'POST', { sns: ['GHOST-TEST-SN'] });
  check('扫到系统里没有的机器，记为多出来', scanGhost.data?.stat?.extra === 1, JSON.stringify(scanGhost.data?.stat));

  // 列表页上那五个数字是**另一份实现**（一次 groupBy 聚合，不是把明细全捞进来数），
  // 而上面这几条断言全部打在详情接口那一份上 —— 也就是说列表的聚合改坏了，一条都不会红。
  // 2026-11-29 把"已扫到多少条"从第二条查询（`scannedAt: { not: null }`）换成
  // `_count: { scannedAt: true }`（SQL 的 COUNT(列) 天然忽略 NULL），靠的就是这条兜住。
  const stList = await call('/stocktakes?pageSize=100');
  const stRow = (stList.data?.items ?? []).find((x) => x.id === stId);
  const statKeys = ['expected', 'scanned', 'scannedExpected', 'missing', 'extra'];
  const sameStat = !!stRow && statKeys.every((k) => stRow.stat?.[k] === scanGhost.data?.stat?.[k]);
  check(
    '列表页的盘点统计与详情一致（两份实现不许各说各话）',
    sameStat,
    `列表 ${JSON.stringify(stRow?.stat ?? null)} vs 详情 ${JSON.stringify(scanGhost.data?.stat ?? null)}`,
  );

  const finishSt = await call(`/stocktakes/${stId}/finish`, 'POST');
  check('结束盘点', finishSt.status === 200 && finishSt.data?.status === 'DONE', JSON.stringify(finishSt.data?.status));

  // P2-29：结束之后，缓存列必须等于**重算出来的**那一份。
  // 以前台数是在事务外算好再写进去的，中间扫进来的码会进明细却不进缓存 ——
  // 详情（每次重算）与列表（读缓存列）就此分叉，而且不报错。
  {
    const doneRow = finishSt.data ?? {};
    const detailAfter = await call(`/stocktakes/${stId}`);
    const listRow = ((await call('/stocktakes?pageSize=50')).data?.items ?? []).find((x) => x.id === stId);
    check('结束后缓存列等于重算结果（expectedCount / scannedCount）',
      doneRow.expectedCount === detailAfter.data?.stat?.expected && doneRow.scannedCount === detailAfter.data?.stat?.scanned,
      JSON.stringify({ 缓存: [doneRow.expectedCount, doneRow.scannedCount], 重算: detailAfter.data?.stat }));
    check('结束后列表与详情仍然同口径',
      listRow?.stat?.expected === detailAfter.data?.stat?.expected
      && listRow?.stat?.scannedExpected === detailAfter.data?.stat?.scannedExpected,
      JSON.stringify({ 列表: listRow?.stat, 详情: detailAfter.data?.stat }));
  }

  const scanAfterDone = await call(`/stocktakes/${stId}/scan`, 'POST', { sns: ['ANY-SN'] });
  check('结束后不能再扫码', expectFail(scanAfterDone, '已经结束'), JSON.stringify(scanAfterDone.data));

  // 第二张（用来作废）也必须建在**确定有机器**的范围内。
  // 原来这里还用 locs[0]：那个库位常被本段之前的出入库/移位掏空，
  // 于是建单返回 400、st2.data.id 是 undefined、cancel 打到 /stocktakes/undefined 变 404，
  // 最后报一条不带任何信息的"作废盘点单 ✗" —— 又是环境依赖造成的假失败。
  const st2 = await call('/stocktakes', 'POST', stLoc
    ? { warehouseId, locationId: stLoc.id, remark: '待作废' }
    : { warehouseId, remark: '待作废' });
  check('建第二张盘点单（用来作废）', st2.status === 200 && !!st2.data?.id, JSON.stringify(st2.data));
  if (st2.data?.id) createdStocktakes.push(st2.data.id);
  const st2Cancel = await call(`/stocktakes/${st2.data?.id}/cancel`, 'POST');
  check('作废盘点单', st2Cancel.data?.status === 'CANCELLED', JSON.stringify(st2Cancel.data));

  const verifyAfterSt = await call('/stock/verify');
  check('盘点不改库存（对账仍一致）', verifyAfterSt.data?.ok === true);

  // ---------------------------------------------------------------- 本轮修复的回归
  // 这些断言守的是"修过就不能再退回去"的行为，不是新功能演示。
  const badFrom = await call('/history?from=abc');
  check('坏日期参数报 400 而不是 500', badFrom.status === 400 && String(badFrom.data?.message ?? '').includes('不是合法日期'), JSON.stringify(badFrom.data));

  const badTo = await call('/stock/ledger?to=zzz');
  check('流水接口的坏截止日期同样 400', badTo.status === 400 && String(badTo.data?.message ?? '').includes('不是合法日期'), JSON.stringify(badTo.data));

  const deepPage = await call('/history?page=999999&pageSize=500');
  check('翻页深度有上界（不再整表载入）', deepPage.status === 400 && String(deepPage.data?.message ?? '').includes('翻页'), JSON.stringify(deepPage.data));

  const transferIn = await call('/inbound', 'POST', {
    type: 'TRANSFER', warehouseId, lines: [{ productId: 'x', qty: 1, snList: ['ZZ-NOPE'] }],
  });
  check('「调拨入库」不再接受建单（它没有确认路径）', expectFail(transferIn, 'type'), JSON.stringify(transferIn.data));

  // 本机端点：浏览器跨站必须挡住，本机进程（无这些头）必须放行
  const evilLocal = await fetch(`${BASE}/system/backups/run-local`, {
    method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: '{}',
  });
  check('本机端点挡住浏览器跨站请求（Origin 非同源）', evilLocal.status === 403, String(evilLocal.status));
  const laxLocal = await fetch(`${BASE}/system/backups/run-local`, {
    method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' }, body: '{}',
  });
  check('本机端点挡住 Sec-Fetch-Site: cross-site', laxLocal.status === 403, String(laxLocal.status));

  // DNS 重绑定：攻击者域名 TTL=0 解析到 127.0.0.1 之后，浏览器发出的
  // Origin 与 Host **相同**（都是那个外站域名）、Sec-Fetch-Site 也是 same-origin、
  // socket 确实是回环 —— 只比 `Origin.host === Host` 的旧判据三道全过（审查 P2-16）。
  // 现在要求 Host 必须是回环或这台机器自己的网卡地址。
  {
    const http = await import('node:http');
    const port = Number(new URL(BASE).port || 80);
    const rebind = await new Promise((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/system/backups/run-local', method: 'POST',
          headers: { Host: 'evil-rebind.example', Origin: 'http://evil-rebind.example', 'Content-Type': 'application/json' } },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); },
      );
      req.on('error', () => resolve(0));
      req.write('{}');
      req.end();
    });
    check('DNS 重绑定（Origin 与 Host 同为外站域名）被 Host 白名单挡下', rebind === 403, String(rebind));
    const alive = await call('/health');
    check('被拒之后服务照常（没有真的执行本机备份）', alive.status === 200, String(alive.status));
  }

  // 出库 confirm=true：一次调用即建单并落库存
  const rtIn = await call('/inbound/quick', 'POST', {
    raw: '', model: '回归退货机型', cpu: 'i9-13900H', gpu: '', ram: '32G', disk: '1T',
    costYuan: 12345, sn: SN_RETURN, handler: '回归', warehouseId, locationId,
  });
  check('回归用机器已入库', rtIn.status === 200, JSON.stringify(rtIn.data));
  const rtProductId = rtIn.data?.product?.id ?? null;

  const rtOut = await call('/outbound', 'POST', {
    type: 'SALE', warehouseId, partnerId: customerId, confirm: true,
    lines: [{ productId: rtIn.data?.product?.id, qty: 1, unitPriceCents: 1, snList: [SN_RETURN] }],
  });
  check('出库 confirm=true 一次调用即已确认', rtOut.status === 200 && rtOut.data?.status === 'CONFIRMED', JSON.stringify(rtOut.data?.status));
  const rtAfterOut = await call(`/stock/serials?sn=${SN_RETURN}`);
  check('confirm=true 之后库存流水已落（机器变已售）', rtAfterOut.data?.items?.[0]?.status === 'SOLD', String(rtAfterOut.data?.items?.[0]?.status));

  // 退货入库：已售出的机器要能收回库（以前界面上根本没有这条路）
  const rtBack = await call('/inbound/return', 'POST', { sn: SN_RETURN, warehouseId, locationId, handler: '回归' });
  check('已售机器可通过「退货入库」收回库', rtBack.status === 200, JSON.stringify(rtBack.data));
  // /return 以前只回 orderNo，没有 id：前端想接着确认/撤销就得先按单号查一次。
  // 三个建单入口的返回形状本来就不同，这里先把"能不能接着操作"这点钉住。
  check('退货入库返回体带 id（不必再按单号反查才能接着操作）', !!rtBack.data?.id, JSON.stringify(Object.keys(rtBack.data ?? {})));
  const rtInStock = await call(`/stock/serials?sn=${SN_RETURN}`);
  check('退货入库后状态回到在库并占上库位', rtInStock.data?.items?.[0]?.status === 'IN_STOCK' && !!rtInStock.data?.items?.[0]?.location, JSON.stringify(rtInStock.data?.items?.[0]?.status));

  const rtWrong = await call('/inbound/return', 'POST', { sn: SN_RETURN, warehouseId, locationId });
  // 在库机器再办退货，先撞上"已在库，不需要再次入库"这道更早的守卫（不是状态机细分那条），
  // 两条都是正确的拒绝，这里按实际文案断言
  check('在库机器不能再办退货入库', expectFail(rtWrong, '已在库'), JSON.stringify(rtWrong.data));

  const rtDupSn = await call('/inbound/return', 'POST', { sn: `${SN_RETURN} ${SN_RETURN}X`, warehouseId, locationId });
  check('退货入库一次只接受一个序列号', expectFail(rtDupSn, '只处理一台'), JSON.stringify(rtDupSn.data));

  // 留空沿用：经手人和备注不填，应该带出这台机器当初的值（而不是在单据上留空白）
  const CF_SN = `E2ECF${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const cfIn = await call('/inbound/quick', 'POST', {
    raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${CF_SN}\t张三\t\t\t\t客户预留`,
    warehouseId,
    locationId,
  });
  check('建"有入库人和备注"的原始入库单', cfIn.status === 200, JSON.stringify(cfIn.data?.message ?? cfIn.status));
  const cfOut = await call('/outbound', 'POST', {
    type: 'SALE',
    warehouseId,
    partnerId: customerId,
    lines: [{ productId: cfIn.data?.product?.id, qty: 1, unitPriceCents: 1, snList: [CF_SN] }],
  });
  await call(`/outbound/${cfOut.data?.id}/confirm`, 'POST');
  const cfBack = await call('/inbound/return', 'POST', { sn: CF_SN, warehouseId, locationId });
  check('退货入库只填 SN 也能成功', cfBack.status === 200, JSON.stringify(cfBack.data?.message ?? cfBack.status));
  const cfOrder = cfBack.data?.orderNo ? (await call(`/inbound?q=${cfBack.data.orderNo}`)).data?.items?.[0] : null;
  const cfDetail = cfOrder ? (await call(`/inbound/${cfOrder.id}`)).data : null;
  check('经手人留空 → 沿用当初的入库人', cfDetail?.handler === '张三', JSON.stringify(cfDetail?.handler));
  check('备注留空 → 沿用当初的备注（单据上也带出来，不再只留在机器档案）', cfDetail?.remark === '客户预留', JSON.stringify(cfDetail?.remark));
  check('价格留空 → 沿用当初的入库成本', cfDetail?.lines?.[0]?.unitCostCents === 399900, JSON.stringify(cfDetail?.lines?.[0]?.unitCostCents));

  // ---------------------------------------------------------------- 退货入库不给库位：沿用原库位
  // 以前留空就是"未归位"：机器实际还在原来那一格，账上却查不到，
  // 热力图少一台、库位查询里它排到最后，第二天还得人再去移一次。
  {
    const RL_SN = `E2ERTL${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const rlIn = await call('/inbound/quick', 'POST', {
      raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${RL_SN}\t退货库位用例\t\t\t\t`,
      warehouseId,
      locationId,
    });
    check('建"退回来要沿用库位"的机器', rlIn.status === 200, JSON.stringify(rlIn.data?.message ?? rlIn.status));
    await call('/outbound', 'POST', {
      type: 'SALE',
      warehouseId,
      partnerId: customerId,
      confirm: true,
      lines: [{ productId: rlIn.data?.product?.id, qty: 1, unitPriceCents: 1, snList: [RL_SN] }],
    });
    const rlBack = await call('/inbound/return', 'POST', { sn: RL_SN, warehouseId });
    check('退货入库不填库位也能成', rlBack.status === 200, JSON.stringify(rlBack.data?.message ?? rlBack.status));
    const rlRow = (await call(`/stock/serials?sn=${RL_SN}`)).data?.items?.[0];
    // /stock/serials 的 location 只回 code/name（id 在深层 select 里没有），所以按编码比
    const locWanted = ((await call(`/warehouses/${warehouseId}/locations`)).data ?? []).find((l) => l.id === locationId);
    check(
      '没选库位 → 放回它出库时那一格（不再变成"未归位"）',
      !!locWanted && rlRow?.location?.code === locWanted.code,
      JSON.stringify({ got: rlRow?.location?.code ?? null, want: locWanted?.code, status: rlRow?.status }),
    );
    check('退货接口把落定的库位回带给界面', rlBack.data?.location?.code && rlBack.data.location.code === rlRow?.location?.code, JSON.stringify(rlBack.data?.location));

    // 原来那一格满了 → 必须明确要人指定，不能悄悄塞进别的格子
    const fullCode = `Z${Date.now().toString(36).slice(-4).toUpperCase()}`;
    const fullLoc = await call(`/warehouses/${warehouseId}/locations`, 'POST', { code: fullCode, name: '退货满位用例', capacity: 1 });
    const fullLocId = fullLoc.data?.id ?? fullLoc.data?.location?.id;
    if (!fullLocId) {
      check('原库位满了要人指定（不静默换格）', false, `满位库位没建出来：${JSON.stringify(fullLoc.data?.message ?? fullLoc.status)}`);
    } else {
      const A_SN = `E2EFLA${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const B_SN = `E2EFLB${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const aIn = await call('/inbound/quick', 'POST', {
        raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${A_SN}\t满位A\t\t\t\t`,
        warehouseId,
        locationId: fullLocId,
      });
      await call('/outbound', 'POST', {
        type: 'SALE',
        warehouseId,
        partnerId: customerId,
        confirm: true,
        lines: [{ productId: aIn.data?.product?.id, qty: 1, unitPriceCents: 1, snList: [A_SN] }],
      });
      // 把那一格占满（限容 1 台）
      await call('/inbound/quick', 'POST', {
        raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${B_SN}\t满位B\t\t\t\t`,
        warehouseId,
        locationId: fullLocId,
      });
      const crowded = await call('/inbound/return', 'POST', { sn: A_SN, warehouseId });
      check(
        '原库位满了 → 明确要人指定库位（不静默换格、不放行成未归位）',
        crowded.status === 400 &&
          String(crowded.data?.message ?? '').includes('已经放满') &&
          String(crowded.data?.message ?? '').includes('指定一个库位'),
        JSON.stringify({ status: crowded.status, message: crowded.data?.message }),
      );
      const stillOut = (await call(`/stock/serials?sn=${A_SN}`)).data?.items?.[0];
      check('被拦下来的那次退货没有改动机器状态', stillOut?.status === 'SOLD', String(stillOut?.status));
      // 指定一个空位就能正常退回来
      const okBack = await call('/inbound/return', 'POST', { sn: A_SN, warehouseId, locationId });
      check('满了之后指定另一个库位就能退回来', okBack.status === 200, JSON.stringify(okBack.data?.message ?? okBack.status));
      // 收掉这张限容 1 的库位（B 机器还占着它，先把它挪走再删）
      await call('/stock/move-location', 'POST', { serialIds: [(await call(`/stock/serials?sn=${B_SN}`)).data?.items?.[0]?.id], locationId });
      await call(`/warehouses/${warehouseId}/locations/${fullLocId}`, 'DELETE');
    }
  }

  // ---------------------------------------------------------------- 单据中心：一台机器的完整履历
  // 这个接口原来没有任何页面在用，所以也从来没有回归 —— 现在「单据中心」靠它，
  // 三块内容（流水、库位移动、当前在谁手上）少一块这一页就是残的。
  {
    const MSN = `E2EMS${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const mIn = await call('/inbound/quick', 'POST', {
      raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${MSN}\t李仓管\t\t\t\t追溯测试机`,
      warehouseId,
      locationId,
    });
    check('建追溯用机器', mIn.status === 200, JSON.stringify(mIn.data?.message ?? mIn.status));
    const mRow = (await call(`/stock/serials?q=${MSN}&status=ALL`)).data?.items?.[0];

    const first = await call(`/stock/serial/${MSN}`);
    check('履历接口返回 200 且带齐三块数据', first.status === 200 && Array.isArray(first.data?.timeline) && Array.isArray(first.data?.moves) && 'holder' in (first.data ?? {}), JSON.stringify(Object.keys(first.data ?? {})));
    check('入库人从档案层就能读出', first.data?.handler === '李仓管', JSON.stringify(first.data?.handler));
    const inEvent = (first.data?.timeline ?? []).find((t) => t.bizType === 'PURCHASE_IN');
    check('流水里有采购入库那条并带上单号', !!inEvent && !!inEvent.bizNo, JSON.stringify(inEvent));

    // 搬一次库位：库位移动不是库存变动，只存在于 LocationMove 表，必须单独并进来
    const otherLoc = (await call(`/warehouses/${warehouseId}/locations`)).data?.find?.((l) => l.id !== locationId)
      ?? (await call(`/warehouses/${warehouseId}/locations`)).data?.items?.find?.((l) => l.id !== locationId);
    if (otherLoc) {
      const mv = await call('/stock/move-location', 'POST', { serialIds: [mRow.id], locationId: otherLoc.id });
      check('追溯机搬一次库位', mv.status === 200, JSON.stringify(mv.data?.message ?? mv.status));
      const afterMove = await call(`/stock/serial/${MSN}`);
      const moves = afterMove.data?.moves ?? [];
      check('履历里出现库位移动（含从/到/操作人）', moves.length >= 1 && !!moves[0].fromCode && !!moves[0].toCode && !!moves[0].operatorName, JSON.stringify(moves[0] ?? null));
    } else {
      check('履历里出现库位移动（含从/到/操作人）', false, '第二个库位没找到，移库路径没跑起来');
    }

    // 借出去：holder 要说清"现在在谁手上"
    const due = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const mLoan = await call('/outbound', 'POST', {
      type: 'LOAN',
      warehouseId,
      partnerId: customerId,
      dueDate: due,
      lines: [{ productId: mRow.productId, qty: 1, unitPriceCents: 0, snList: [MSN] }],
    });
    await call(`/outbound/${mLoan.data?.id}/confirm`, 'POST');
    const outNow = await call(`/stock/serial/${MSN}`);
    const holder = outNow.data?.holder;
    check('机器在外面时给出 holder', !!holder, JSON.stringify(holder));
    check('holder 说清类型、客户与经手单', holder?.typeLabel === '借出' && !!holder?.partner && !!holder?.orderNo, JSON.stringify(holder));
    check('机器在外面时状态是 LOANED', outNow.data?.status === 'LOANED', String(outNow.data?.status));

    // ---- 明细补全：这次报的是"入库那一条看不到当初的库位"
    const inRow = (outNow.data?.timeline ?? []).find((t) => t.bizType === 'PURCHASE_IN');
    check('入库那条流水带得出当时的库位', !!inRow?.location, JSON.stringify(inRow && { loc: inRow.location, name: inRow.locationName, gone: inRow.locationGone }));
    check('入库那条带得出当时的型号', !!inRow?.product, JSON.stringify(inRow?.product));
    const loanRow = (outNow.data?.timeline ?? []).find((t) => t.bizType === 'LOAN_OUT');
    check('借出那条带得出经手客户（往来单位在单据上，不在流水里）', !!loanRow?.partner, JSON.stringify(loanRow && { partner: loanRow.partner, bizNo: loanRow.bizNo }));
    check('借出那条带得出应还日期', !!loanRow?.dueDate, JSON.stringify({ got: loanRow?.dueDate, bizNo: loanRow?.bizNo }));

    // 库位被删过之后，历史必须还能说清"当时是在一格，只是格子没了"，
    // 而不是显示成"未归位" —— 那会把历史读成机器乱放
    {
      const tmpCode = `Z${Date.now().toString(36).slice(-4).toUpperCase()}`;
      const tmpLoc = await call(`/warehouses/${warehouseId}/locations`, 'POST', { code: tmpCode, name: '履历删除测试库位' });
      const goneSn = `E2EGONE${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const goneIn = await call('/inbound/quick', 'POST', {
        raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${goneSn}\t王仓管\t\t\t\t`,
        warehouseId,
        locationId: tmpLoc.data?.id,
      });
      check('入库到临时库位（供删除库位用）', goneIn.status === 200, JSON.stringify(goneIn.data?.message ?? goneIn.status));
      // 挪走之后临时库位空了才能删（机器 id 从档案查，别依赖入库接口回包的形状）
      const goneRow = (await call(`/stock/serials?q=${goneSn}&status=ALL`)).data?.items?.[0];
      await call('/stock/move-location', 'POST', { serialIds: [goneRow?.id], locationId });
      const del = await call(`/warehouses/${warehouseId}/locations/${tmpLoc.data?.id}`, 'DELETE');
      check('删掉那个库位', del.status === 200, JSON.stringify(del.data?.message ?? del.status));
      const goneHist = await call(`/stock/serial/${goneSn}`);
      const first = (goneHist.data?.timeline ?? []).find((t) => t.bizType === 'PURCHASE_IN');
      check(
        '库位已删除时明确标注（不是谎报"未归位"）',
        !!first?.locationId && !first?.location && first?.locationGone === true,
        JSON.stringify(first && { id: !!first.locationId, loc: first.location, gone: first.locationGone }),
      );
    }

    const miss = await call('/stock/serial/NOT-A-REAL-SN-999');
    check('查不存在的号返回 404 而不是 500', miss.status === 404, JSON.stringify(miss.data?.message ?? miss.status));
  }

  // 历史类型带方向前缀：只查一张表
  const outOther = await call('/history?type=OUT:OTHER');
  check('type=OUT:OTHER 不会把入库的「其它」一起带出来', outOther.status === 200 && (outOther.data?.items ?? []).every((x) => x.direction === 'OUT'), JSON.stringify((outOther.data?.items ?? []).map((x) => x.direction)));

  // 按 SN 搜历史：以前是对 JSON 字符串做 contains，现在走子表关系查询 —— 行为必须一致
  const bySnHist = await call(`/history?q=${SN_HOLD}`);
  check(
    '按序列号仍能搜到历史记录（子表关系查询替代了 JSON contains）',
    (bySnHist.data?.items ?? []).some((x) => x.sn === SN_HOLD),
    JSON.stringify({ total: bySnHist.data?.total, sns: (bySnHist.data?.items ?? []).map((x) => x.sn) }),
  );

  // ------------------------------------------------ 批量序列号查找（0.2.1 新增）
  {
    const pool = (await call('/stock/serials?pageSize=3')).data?.items ?? [];
    const two = pool.map((x) => x.sn).filter(Boolean).slice(0, 2);
    if (two.length < 2) {
      check('批量查找的前提交代：至少有两台机器可用', false, `只有 ${two.length} 台`);
    } else {
      // 大小写混排 + 换行 + 重复：解析必须归一（库里存的是大写）
      const messy = `${two[0]}\n, ${two[1].toLowerCase()} ,${two[0]}`;
      const multi = await call(`/history?sns=${encodeURIComponent(messy)}&pageSize=50`);
      const got = (multi.data?.items ?? []).map((x) => x.sn);
      check('批量序列号：粘一列（换行/逗号/大小写混排/重复）能查到，且只回命中的那几台',
        multi.status === 200 && two.every((sn) => got.includes(sn)) && got.length === multi.data?.total,
        JSON.stringify({ status: multi.status, total: multi.data?.total, got: got.slice(0, 4) }));
      // 关键区别于关键字：一张几百台的单**不该整单展开**，只列命中的号
      const oneSn = two[0];
      const single = await call(`/history?sns=${encodeURIComponent(oneSn)}`);
      check('批量查找不会把整单摊出来（命中 1 个号就只有 1 行）',
        (single.data?.items ?? []).every((x) => x.sn === oneSn) && (single.data?.items ?? []).length === 1,
        JSON.stringify((single.data?.items ?? []).map((x) => x.sn)));
      const none = await call('/history?sns=ZZZ%20NOT%20A%20REAL%20SN');
      check('查不到的号返回空而不是报错', none.status === 200 && none.data?.total === 0, `${none.status} ${none.data?.total}`);
      const tooMany = await call(`/history?sns=${Array.from({ length: 501 }, (_, i) => `OVER${i}`).join(',')}`);
      check('超过 500 个被拒并说清上限（不静默截断）',
        tooMany.status === 400 && String(tooMany.data?.message ?? '').includes('500'),
        JSON.stringify(tooMany.data?.message ?? tooMany.status));
    }
  }

  // ------------------------------------------------ 出入库记录里的「库内操作 - 修改档案」
  {
    const tag = Date.now().toString(36).toUpperCase().slice(-5);
    const model = `E2E 改档案测试机${tag}`;
    const snE = `E2EED${tag}`;
    const mkE = () => call('/inbound/quick', 'POST', {
      model, cpu: 'I7-1360P', gpu: '核显', ram: '16G', disk: '512G',
      costYuan: 5200, sn: snE, warehouseId, allowNoLocation: true,
    });
    const born = await mkE();
    if (born.status !== 200) {
      check('库内操作的前提交代：测试机器建出来了', false, JSON.stringify(born.data?.message ?? born.status));
    }
    /** 这一台专用的型号 id（每次换绑都变，所以每次都重新读） */
    const nowProduct = async () => {
      const list = (await call('/stock/serials?status=IN_STOCK&pageSize=200')).data?.items ?? [];
      return list.find((x) => x.sn === snE)?.productId;
    };
    const editRows = async () => {
      const d = (await call(`/history?sns=${snE}&pageSize=200`)).data?.items ?? [];
      return new Map(d.filter((x) => x.direction === 'EDIT').map((x) => [x.orderNo, x]));
    };

    const e1 = await call(`/stock/serial/${snE}/edit`, 'POST', { ram: '32G', reason: '回归：加装内存' });
    check('改档案返回批次号（那一行的"单号"就是它）', e1.status === 200 && !!e1.data?.batch,
      JSON.stringify(e1.data?.batch ?? e1.data ?? e1.status));
    const b1 = (await editRows()).get(e1.data?.batch);
    check('出入库记录里出现「库内操作」那一行（以前只能在单据中心看到）',
      !!b1 && b1.type === 'SERIAL_EDIT' && b1.status === 'INTERNAL' && b1.typeLabel === '修改档案',
      JSON.stringify(b1 && { type: b1.type, status: b1.status }));
    check('那一行显示的是**改完之后**的配置（内存 32G）', b1?.product?.ram === '32G',
      JSON.stringify(b1?.product));
    check('那一行不涉及金额（null，不是 0）', b1 && b1.amountCents === null, JSON.stringify(b1?.amountCents));
    check('那一行是一台：同单 1/1、批次号当单号',
      b1?.snIndex === 1 && b1?.snCount === 1 && b1?.orderNo === e1.data?.batch,
      JSON.stringify(b1 && { i: b1.snIndex, n: b1.snCount, no: b1.orderNo }));

    // 第二次修改：第一条那一行必须还停在"第一次改完"的样子 —— 读最新值会把历史行全刷成同一个配置
    const e2 = await call(`/stock/serial/${snE}/edit`, 'POST', { disk: '1T', reason: '回归：换硬盘' });
    const two = await editRows();
    const r1 = two.get(e1.data?.batch);
    const r2 = two.get(e2.data?.batch);
    check('两次修改 → 第一条那一行仍是第一次改完的配置（硬盘没跟着变）',
      r1?.product?.ram === '32G' && r1?.product?.disk === '512G',
      JSON.stringify(r1?.product));
    check('第二条那一行是第二次改完的配置', r2?.product?.disk === '1T' && r2?.product?.ram === '32G',
      JSON.stringify(r2?.product));

    const onlyEdit = await call('/history?direction=EDIT&pageSize=200');
    const oe = onlyEdit.data?.items ?? [];
    check('方向选「只看库内操作」只回库内操作（且确实有）',
      onlyEdit.status === 200 && oe.length > 0 && oe.every((x) => x.direction === 'EDIT'),
      JSON.stringify({ n: oe.length, kinds: [...new Set(oe.map((x) => x.direction))] }));
    check('「只看库内操作」的条数与界面行数同口径', oe.length === onlyEdit.data?.total || oe.length === 200,
      JSON.stringify({ n: oe.length, total: onlyEdit.data?.total }));
    const onlyIn = await call(`/history?direction=IN&sns=${snE}&pageSize=200`);
    check('方向选「只看入库」时不混入库内操作',
      (onlyIn.data?.items ?? []).every((x) => x.direction !== 'EDIT'),
      JSON.stringify((onlyIn.data?.items ?? []).map((x) => x.direction)));
    const onlyCancelled = await call(`/history?status=CANCELLED&sns=${snE}&pageSize=200`);
    check('「只看已作废」里不会冒出库内操作（它不是单据，作废不掉）',
      (onlyCancelled.data?.items ?? []).every((x) => x.direction !== 'EDIT'),
      JSON.stringify((onlyCancelled.data?.items ?? []).map((x) => x.direction)));

    // 他点名的第②条：**不在库**的机器改档案也要记录（数据源是 SerialEdit，不是那对只在库才写的流水腿）
    const pid = await nowProduct();
    const sold = await call('/outbound', 'POST', {
      confirm: true, type: 'SALE', warehouseId, partnerId: customerId,
      lines: [{ productId: pid, qty: 1, unitPriceCents: 610000, snList: [snE] }],
    });
    const soldNow = (await call(`/stock/serial/${snE}`)).data?.status;
    check('库内操作第②条的前提交代：这台真的已经售出（不在库）',
      sold.status === 200 && soldNow === 'SOLD',
      JSON.stringify({ status: sold.status, soldNow }));
    const e3 = await call(`/stock/serial/${snE}/edit`, 'POST', { remark: '回归：已售出后再改一次', reason: '已售出仍要留痕' });
    const r3 = (await editRows()).get(e3.data?.batch);
    check('不在库（已售出）的机器改档案，出入库记录里同样有一行',
      e3.status === 200 && !!r3 && r3.type === 'SERIAL_EDIT',
      JSON.stringify({ status: e3.status, seen: !!r3 }));
    check('那一次没动配置，配置列仍是当时的配置（32G / 1T）而不是空',
      r3?.product?.ram === '32G' && r3?.product?.disk === '1T', JSON.stringify(r3?.product));

    // 收尾：撤销那张出库单，机器回到在库（这一台是独立型号，不影响别的计数）
    if (sold.data?.id) await call(`/outbound/${sold.data.id}/cancel`, 'POST');
  }

  // ------------------------------------------------ 连扫收回（批量退货入库）
  {
    const t4 = Date.now().toString(36).toUpperCase().slice(-5);
    const model = `E2E 连扫收回机${t4}`;
    const snA = `E2ERBA${t4}`;
    const snB = `E2ERBB${t4}`;
    // 两台**不同成本**：验"留空逐台沿用各自当初入库成本"，而不是取第一台的值填整批
    const mk = (sn, cost) => call('/inbound/quick', 'POST', {
      model, cpu: 'R7-7735HS', gpu: '核显', ram: '16G', disk: '512G',
      costYuan: cost, sn, warehouseId, allowNoLocation: true,
    });
    const mkA = await mk(snA, 4100);
    await mk(snB, 5900);
    // 先确认前提：两台的成本真的不同（`/inbound/quick` 可能按型号档案的成本盖掉这一格）
    console.log('  · 前提诊断 两台入库后成本 =',
      JSON.stringify(await Promise.all([snA, snB].map(async (sn) => (await call(`/stock/serial/${sn}`)).data?.costCents))));
    // 型号 id 取建机返回里的那个：`/stock/serials?sns=` **不是过滤参数**（它会原样返回前 N 台），
    // 拿它找这台机器会拿到 undefined，于是"先卖掉"这步静默失败，后面整段断言都在错的前提上跑
    const pid = mkA.data?.product?.id;
    if (!pid) check('连扫收回的前提交代：建机返回里有型号 id', false, JSON.stringify(mkA.data?.message ?? mkA.status));
    const soldOut = await call('/outbound', 'POST', {
      // `confirm: true` 才真的出库 —— 少了它只是建了一张草稿，机器仍在库，
      // 后面整段"收回已售机器"就在错的前提上跑（本轮实测就是这么红的）
      confirm: true,
      type: 'SALE', warehouseId, partnerId: customerId,
      lines: [
        { productId: pid, qty: 1, unitPriceCents: 400000, snList: [snA] },
        { productId: pid, qty: 1, unitPriceCents: 580000, snList: [snB] },
      ],
    });
    /**
     * 同一张单里同型号、两行不同成本 —— 这是那条缺陷**原本的入口**（Excel 批量入库每行一个价）。
     * 引擎确认入库时按"数据完全相同"分组合并 `updateMany`，键里曾只带"成本有没有"，
     * 于是第二台会被写成第一台的成本。只在新加的连扫收回上钉一颗钉子不够，这里也钉。
     */
    const m2 = `E2E 同型异价机${t4}`;
    const snC = `E2ERTC${t4}`;
    const snD = `E2ERTD${t4}`;
    // 先建一台拿型号 id（这台**不进**下面那张单，否则"SN 已在系统里"会让确认失败、
    // 于是断言打在草稿上 —— 上一版就是这么假红的）
    const c1 = await call('/inbound/quick', 'POST', {
      model: m2, cpu: 'Ultra7-155H', gpu: 'Arc A370', ram: '32G', disk: '1T',
      costYuan: 7300, sn: `E2ERTZ${t4}`, warehouseId, allowNoLocation: true,
    });
    const pid2 = c1.data?.product?.id;
    const twoLineDraft = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId,
      lines: [
        { productId: pid2, qty: 1, unitCostCents: 730000, snList: [snD] },
        { productId: pid2, qty: 1, unitCostCents: 810000, snList: [snC] },
      ],
    });
    // `POST /inbound` 只建草稿（`confirm` 是出库那条的参数，入库这边没有），要再确认一次
    const twoLine = await call(`/inbound/${twoLineDraft.data?.id}/confirm`, 'POST');
    const costC = (await call(`/stock/serial/${snD}`)).data?.costCents;
    const costD = (await call(`/stock/serial/${snC}`)).data?.costCents;
    check('一张单里同型号两行不同成本，各自落各自的（不共用第一行的值）',
      twoLine.status === 200 && twoLine.data?.status !== 'DRAFT'
      && costC === 730000 && costD === 810000,
      JSON.stringify({ status: twoLine.status, st: twoLine.data?.status, costC, costD, msg: twoLine.data?.message }));
    if (twoLine.data?.id) await call(`/inbound/${twoLine.data.id}/cancel`, 'POST');

    const soldStatus = {
      [snA]: (await call(`/stock/serial/${snA}`)).data?.status,
      [snB]: (await call(`/stock/serial/${snB}`)).data?.status,
    };
    check('连扫收回的前提交代：两台真的变成已售（不是只建了草稿）',
      soldOut.status === 200 && soldStatus[snA] === 'SOLD' && soldStatus[snB] === 'SOLD',
      JSON.stringify({ status: soldOut.status, soldStatus }));

    const rb = await call('/inbound/return-batch', 'POST', {
      sns: `${snA}\n${snB}`, warehouseId, remark: '回归：连扫收回一批',
    });
    check('一次收回两台（生成一张退货入库单）',
      rb.status === 200 && rb.data?.qty === 2 && /^RK/.test(rb.data?.orderNo ?? ''),
      JSON.stringify({ status: rb.status, qty: rb.data?.qty, orderNo: rb.data?.orderNo, msg: rb.data?.message }));
    check('没选库位时如实报"未归位 2 台"（不假装已经上架）', rb.data?.unplaced === 2, JSON.stringify(rb.data?.unplaced));
    const st = {
      [snA]: (await call(`/stock/serial/${snA}`)).data?.status ?? (await call(`/stock/serial/${snA}`)).data?.serial?.status,
      [snB]: (await call(`/stock/serial/${snB}`)).data?.status ?? (await call(`/stock/serial/${snB}`)).data?.serial?.status,
    };
    check('两台都回到在库', st[snA] === 'IN_STOCK' && st[snB] === 'IN_STOCK', JSON.stringify(st));
    // 成本读机器本体（`/stock/serial/:sn`）：明细行的形状在几个端点里不一样，
    // 而"收回之后这台机器身上带的成本"才是这一条要验的事实
    const costOf = async (sn) => (await call(`/stock/serial/${sn}`)).data?.costCents;
    const costs = { [snA]: await costOf(snA), [snB]: await costOf(snB) };
    check('成本逐台沿用各自当初的入库成本（不是取第一台填整批）',
      costs[snA] === 410000 && costs[snB] === 590000, JSON.stringify(costs));

    // 一行错整批不入：混进一个不存在的号
    const again = await call('/outbound', 'POST', {
      confirm: true, type: 'SALE', warehouseId, partnerId: customerId,
      lines: [{ productId: pid, qty: 1, unitPriceCents: 400000, snList: [snA] }],
    });
    const mixed = await call('/inbound/return-batch', 'POST', {
      sns: `${snA}\nNOTEXIST99`, warehouseId,
    });
    check('混进一个查不到的号 → 整批被拒并点名',
      mixed.status === 400 && String(mixed.data?.message ?? '').includes('NOTEXIST99'),
      JSON.stringify(mixed.data?.message ?? mixed.status));
    const stillSold = (await call(`/stock/serial/${snA}`)).data?.status;
    check('被拒的那批一台都没入（另一台仍是已售）',
      again.status === 200 && stillSold === 'SOLD', JSON.stringify({ again: again.status, stillSold }));

    // 状态不对也要点名（这台现在是在库）
    const wrongState = await call('/inbound/return-batch', 'POST', { sns: snB, warehouseId });
    check('在库的机器不能退货收回，报错说出当前状态',
      wrongState.status === 400 && String(wrongState.data?.message ?? '').includes('在库'),
      JSON.stringify(wrongState.data?.message ?? wrongState.status));

    // 扫的是标签码（密文）也要能收回：与「批量序列号」共用同一份换号口径
    const cipher = encryptLabelPayload(labelPayloadText(snA, '4100'));
    const byCipher = await call('/inbound/return-batch', 'POST', { sns: cipher, warehouseId });
    check('直接贴标签码也能收回（只取号、价格不外流）',
      byCipher.status === 200 && byCipher.data?.qty === 1,
      JSON.stringify({ status: byCipher.status, msg: byCipher.data?.message }));

    // 超上限
    const many = Array.from({ length: 501 }, (_, i) => `OVER${i}${t4}`).join('\n');
    const tooMany = await call('/inbound/return-batch', 'POST', { sns: many, warehouseId });
    check('超过一次 500 台被拒并说清上限',
      tooMany.status === 400 && String(tooMany.data?.message ?? '').includes('500'),
      JSON.stringify(tooMany.data?.message ?? tooMany.status));

    const pick = async (sn) => (await call(`/stock/serial/${sn}`)).data?.status;
    // 只含一台、且那台之后没动过 → 可以撤销，机器回到已售（底线 3/4：可撤销、不删档案）
    const cancelOne = await call(`/inbound/${byCipher.data?.id}/cancel`, 'POST');
    check('收回的单可以整张撤销，机器回到已售（档案不删）',
      cancelOne.status === 200 && (await pick(snA)) === 'SOLD',
      JSON.stringify({ status: cancelOne.status, snA: await pick(snA) }));
    // 那张两台的收回单里，另一台之后又被卖掉过一次 → 撤销必须被**拒绝**而不是静默改账
    const cancelTwo = await call(`/inbound/${rb.data?.id}/cancel`, 'POST');
    check('这批里有一台之后又出去过 → 撤销被拒绝并说明原因（不静默把账改乱）',
      cancelTwo.status >= 400 && /之后|又|已/.test(String(cancelTwo.data?.message ?? '')),
      JSON.stringify({ status: cancelTwo.status, msg: String(cancelTwo.data?.message ?? '').slice(0, 90) }));
    check('被拒之后那台仍在库（撤销没半途改账）', (await pick(snB)) === 'IN_STOCK', await pick(snB));
    await call(`/outbound/${again.data?.id}/cancel`, 'POST');
    await call(`/outbound/${soldOut.data?.id}/cancel`, 'POST');
  }

  // ------------------------------------------------ 出库行显示"原机器数据"（价格与备注）
  {
    const t6 = Date.now().toString(36).toUpperCase().slice(-5);
    const model = `E2E 出库带价机${t6}`;
    const snP = `E2EDGP${t6}`;
    const snQ = `E2EDGQ${t6}`;
    // 同一型号、两台**不同进价**，且备注各写一句
    const mkP = await call('/inbound/quick', 'POST', {
      model, cpu: 'R5-5600H', gpu: '核显', ram: '8G', disk: '256G',
      costYuan: 3600, sn: snP, warehouseId, allowNoLocation: true, remark: '客户预留（甲）',
    });
    await call('/inbound/quick', 'POST', {
      model, cpu: 'R5-5600H', gpu: '核显', ram: '8G', disk: '256G',
      costYuan: 5200, sn: snQ, warehouseId, allowNoLocation: true, remark: '屏幕有划痕（乙）',
    });
    const pidP = mkP.data?.product?.id;
    // 出库单上故意填一个和进价完全不同的"售价"与备注：记录上**不该**显示这两个
    const soldP = await call('/outbound', 'POST', {
      confirm: true, type: 'SALE', warehouseId, partnerId: customerId, remark: '出库单上写的备注不该出现在记录里',
      lines: [
        { productId: pidP, qty: 1, unitPriceCents: 999900, snList: [snP] },
        { productId: pidP, qty: 1, unitPriceCents: 999900, snList: [snQ] },
      ],
    });
    if (soldP.status !== 200) {
      check('出库显示原机器数据的前提交代：两台能一起卖掉', false, JSON.stringify(soldP.data?.message ?? soldP.status));
    }
    const rows = (await call(`/history?sns=${snP},${snQ}&direction=OUT&pageSize=20`)).data?.items ?? [];
    const bySn = Object.fromEntries(rows.map((r) => [r.sn, r]));
    check('出库行的金额是**这台机器当初的入库成本**，不是出库单上的售价',
      bySn[snP]?.amountCents === 360000 && bySn[snQ]?.amountCents === 520000,
      JSON.stringify(Object.fromEntries(rows.map((r) => [r.sn, r.amountCents]))));
    check('同型号两台不同进价 → 两行各自显示自己的成本（不共用第一台）',
      bySn[snP]?.amountCents !== bySn[snQ]?.amountCents, JSON.stringify(rows.map((r) => r.amountCents)));
    check('出库行的备注是**机器档案上原有那句**，不是出库单备注',
      bySn[snP]?.remark === '客户预留（甲）' && bySn[snQ]?.remark === '屏幕有划痕（乙）',
      JSON.stringify(rows.map((r) => r.remark)));
    const orderBack = (await call(`/outbound/${soldP.data?.id}`)).data;
    check('出库单本体的售价与备注仍照原样存着（对接方传了不会丢）',
      orderBack?.remark === '出库单上写的备注不该出现在记录里'
      && (orderBack?.lines ?? []).every((l) => l.unitPriceCents === 999900),
      JSON.stringify({ remark: orderBack?.remark, prices: (orderBack?.lines ?? []).map((l) => l.unitPriceCents) }));

    // 入库行不受影响：仍是当初那条明细的成本与备注
    const inRows = (await call(`/history?sns=${snP}&direction=IN`)).data?.items ?? [];
    check('入库行的口径没被改动（金额=入库成本、备注=入库时那句）',
      inRows[0]?.amountCents === 360000 && inRows[0]?.remark === '客户预留（甲）',
      JSON.stringify(inRows.map((r) => [r.amountCents, r.remark])));

    if (soldP.data?.id) await call(`/outbound/${soldP.data.id}/cancel`, 'POST');
  }

  // ------------------------------------------------ 每日入库表 / 每日出货表
  {
    const t5 = Date.now().toString(36).toUpperCase().slice(-5);
    const model = `E2E 日报表机${t5}`;
    const snI = `E2EDAI${t5}`;
    const snO = `E2EDAO${t5}`;
    const mkR = (sn) => call('/inbound/quick', 'POST', {
      model, cpu: 'I5-12500H', gpu: '核显', ram: '16G', disk: '512G',
      costYuan: 4300, sn, warehouseId, allowNoLocation: true,
    });
    await mkR(snI);
    // snO 只建这一次：它的 orderId 留给下面"作废后不该出现在日报"那条用。
    // （上一版在这里建一次、下面又建一次，第二次被"SN 已存在"拒掉，
    // 于是撤的是 undefined 的单号 → 404，红得完全不像自己的问题）
    const mkO = await mkR(snO);
    const pidR = mkO.data?.product?.id;

    // 把 snI 卖掉再退回来：于是"今天"这台机器有两条入库记录（采购 + 退货）
    const sellI = await call('/outbound', 'POST', {
      confirm: true, type: 'SALE', warehouseId, partnerId: customerId,
      lines: [{ productId: pidR, qty: 1, unitPriceCents: 430000, snList: [snI] }],
    });
    const retI = await call('/inbound/return', 'POST', { sn: snI, warehouseId });
    if (sellI.status !== 200 || retI.status !== 200) {
      check('日报表的前提交代：能卖掉也能退回', false,
        JSON.stringify({ sell: sellI.status, ret: retI.status, m: retI.data?.message }));
    }

    const csv = async (qs) => {
      const r = await fetch(`${BASE}/history/daily?${qs}`, { headers: { Cookie: cookie } });
      return { s: r.status, t: await r.text() };
    };
    const countOf = (text, sn) => text.split('\n').filter((l) => l.includes(sn)).length;

    const din = await csv('kind=IN');
    const headerIn = (din.t.split('\n')[0] ?? '').replace(/^\uFEFF/, '');
    check('每日入库表：200 且表头是那几列（有序号、没有仓库/状态/往来单位）',
      din.s === 200 && headerIn.startsWith('序号,') && headerIn.includes('入库人')
      && !headerIn.includes('仓库') && !headerIn.includes('状态') && !headerIn.includes('往来单位'),
      JSON.stringify(headerIn.slice(0, 90)));
    const histIn = await call(`/history?sns=${snI}&direction=IN&pageSize=50`);
    check('每日入库表**不含退货入库**：同一台在 /history 里两条、在日报里只剩采购那一条',
      (histIn.data?.items ?? []).length === 2 && countOf(din.t, snI) === 1,
      JSON.stringify({ history: (histIn.data?.items ?? []).length, daily: countOf(din.t, snI) }));

    const dout = await csv('kind=OUT');
    const headerOut = (dout.t.split('\n')[0] ?? '').replace(/^\uFEFF/, '');
    check('每日出货表：200、带往来单位、不带入库人',
      dout.s === 200 && headerOut.includes('往来单位') && !headerOut.includes('入库人'),
      JSON.stringify(headerOut.slice(0, 90)));
    check('每日出货表里有今天卖掉的那台', countOf(dout.t, snI) === 1, String(countOf(dout.t, snI)));

    // 合计行
    const lastLine = (din.t.trim().split('\n').at(-1) ?? '').replace(/\s+/g, '');
    check('日报末尾有一行合计（共 N 台 + 金额总数）',
      /^共\d+台,\d*(\.\d+)?$/.test(lastLine) || lastLine.includes('共') && /共\d+台/.test(lastLine),
      JSON.stringify(lastLine.slice(0, 40)));

    // 作废的单不该出现在日报上
    // `/inbound/quick` 回的是 `{ orderId, orderNo, product, ... }`（不是嵌套的 order 对象）
    const cancelIn = await call(`/inbound/${mkO.data?.orderId}/cancel`, 'POST');
    const din2 = await csv('kind=IN');
    check('作废掉的入库不出现在每日入库表（今天没发生这笔）',
      cancelIn.status === 200 && countOf(din2.t, snO) === 0,
      JSON.stringify({ cancel: cancelIn.status, rows: countOf(din2.t, snO) }));

    // 指定某一天 + 非法日期
    // 用本地日历日，不用 `toISOString()`：UTC 日期在本地 00:00–08:00 之间还是昨天，
    // 于是这条断言会去查一个根本没有单据的日子（2026-12-23 早上就是这么红的，
    // 与 P0-4 那条 `toDate('YYYY-MM-DD')` 当 UTC 用是同一个病根）
    const oneDay = await csv(`kind=IN&date=${localToday()}`);
    check('可以指定日期（导的是那一天）', oneDay.s === 200 && oneDay.t.includes(snI), String(oneDay.s));
    const badDate = await csv('kind=IN&date=abc');
    check('非法日期被拒并说清是哪一格', badDate.s === 400, JSON.stringify(badDate.t.slice(0, 60)));
    const badKind = await csv('kind=WHATEVER&date=2026-01-01');
    check('未知 kind 退回默认（入库表）而不是报错', badKind.s === 200, String(badKind.s));

    const x = await fetch(`${BASE}/history/daily.xlsx?kind=IN`, { headers: { Cookie: cookie } });
    const buf = Buffer.from(await x.arrayBuffer());
    check('每日入库表 xlsx 是真 Excel（200 / PK 头 / 非空）',
      x.status === 200 && buf.subarray(0, 2).toString('latin1') === 'PK' && buf.length > 1000,
      JSON.stringify({ s: x.status, bytes: buf.length }));

    // 隐藏列同样作用于两张日报表（他补的这条要求）
    const hid = await csv('kind=IN&hidden=model,remark');
    const hidHead = (hid.t.split('\n')[0] ?? '').replace(/^\uFEFF/, '');
    check('界面上勾掉的列，日报表里也不出现',
      hid.s === 200 && !hidHead.includes('型号') && !hidHead.includes('备注')
      && hidHead.includes('序列号') && hidHead.includes('金额(元)'),
      JSON.stringify(hidHead.slice(0, 90)));
    const hidOther = await csv('kind=IN&hidden=partner');
    check('藏掉一列"本来就不在日报里"的列不会出错（同一份校验、不额外报错）',
      hidOther.s === 200 && hidOther.t.includes('序列号'), String(hidOther.s));
    const hidLocked = await csv('kind=IN&hidden=time');
    check('日报也拒绝藏掉锁定列（与整表导出同一条规则，不另开一套）',
      hidLocked.s === 400, JSON.stringify({ s: hidLocked.s, t: hidLocked.t.slice(0, 60) }));

    // 收尾：把今天造的收回单与出库单撤掉，别把演示库的账留在错误状态
    if (retI.data?.id) await call(`/inbound/${retI.data.id}/cancel`, 'POST');
    if (sellI.data?.id) await call(`/outbound/${sellI.data.id}/cancel`, 'POST');
  }

  // 出库侧的占位：同一台机器不能同时出现在两张出库草稿里
  const freeStock = await call('/stock/serials?status=IN_STOCK&pageSize=50');
  const holdOutSn = (freeStock.data?.items ?? []).map((x) => x.sn).find((sn) => sn && !sn.startsWith('E2EBK'));
  if (holdOutSn) {
    const holder = (freeStock.data?.items ?? []).find((x) => x.sn === holdOutSn);
    const mk = () => call('/outbound', 'POST', {
      type: 'OTHER',
      warehouseId: holder?.warehouse?.id ?? warehouseId,
      lines: [{ productId: holder?.productId ?? productId, qty: 1, unitPriceCents: 0, snList: [holdOutSn] }],
    });
    const oA = await mk();
    const oB = await mk();
    check('同一台机器不能进两张出库草稿', oA.status === 200 && expectFail(oB, '已在出库单'), JSON.stringify({ a: oA.status, b: oB.data?.message ?? oB.status }));
    await call(`/outbound/${oA.data?.id}/cancel`, 'POST');
    const oC = await mk();
    check('撤销出库草稿后该机器可重新入选', oC.status === 200, JSON.stringify(oC.data?.message ?? oC.status));
    await call(`/outbound/${oC.data?.id}/cancel`, 'POST');
  } else {
    check('同一台机器不能进两张出库草稿', false, '在库机器不够，占位用例没跑起来');
  }

  // 盘点扫码上限
  const manySns = await call(`/stocktakes/${stId}/scan`, 'POST', { sns: Array.from({ length: 2001 }, (_, i) => `OVER${i}`) });
  check('盘点扫码有单次上限（不再逐条循环写库）', expectFail(manySns, '2000'), JSON.stringify(manySns.data));

  // ---------------------------------------------------------------- 系统设置（备份 / 开机自启）
  const sysBackups = await call('/system/backups');
  check('备份设置可读取', sysBackups.status === 200 && typeof sysBackups.data?.settings?.enabled === 'boolean', String(sysBackups.status));

  const runBackup = await call('/system/backups/run', 'POST', {});
  check('手动备份成功', runBackup.status === 200 && !!runBackup.data?.name, JSON.stringify(runBackup.data));

  const afterRun = await call('/system/backups');
  check('备份文件已出现在列表里', (afterRun.data?.files ?? []).some((f) => f.name === runBackup.data?.name));

  // P1-27：备份是唯一的兜底，而"最新那份其实打不开"这件事以前**只有到出事那天才会知道**。
  // 名字、大小、mtime 三项正常不代表内容可用（写一半断电、磁盘满、被外部挪动都会留下这种文件）。
  {
    const dir = sysBackups.data?.dir;
    if (!dir) throw new Error('/system/backups 没返回 dir，损坏标记这条没法验');
    const fake = 'wms-20260101-000000.db';
    fs.writeFileSync(path.join(dir, fake), '这不是数据库文件');
    const flagged = (await call('/system/backups')).data?.files ?? [];
    const hit = flagged.find((f) => f.name === fake);
    check('打不开的备份在列表里被标成疑似损坏', hit?.corrupt === true, JSON.stringify(hit ?? null));
    const good = flagged.find((f) => f.name === runBackup.data?.name);
    check('真备份不会被误标损坏', good?.corrupt === false, JSON.stringify(good ?? null));
    // 清理段会跟着临时目录一起消失，这里显式删掉是为了"下一句断言不受这份垃圾影响"
    fs.rmSync(path.join(dir, fake), { force: true });
  }

  // ---------------------------------------------------------------- 恢复的四道闸
  // 只测"闸会不会拦"，不测成功路径：成功恢复会重启临时实例，留下占着临时库的孤儿进程。
  // 成功路径单独在受控临时实例里手工验（见 CHANGELOG 该条）。
  const restoreBody = (extra) => ({ password: '123456', phrase: '恢复数据', backupName: runBackup.data?.name, ...extra });

  const rPhrase = await call('/system/backups/restore', 'POST', restoreBody({ phrase: '我确认' }));
  check('口令不对被拒且不执行', rPhrase.status === 400 && /恢复数据/.test(String(rPhrase.data?.message ?? '')), JSON.stringify(rPhrase.data));

  const rPass = await call('/system/backups/restore', 'POST', restoreBody({ password: 'wrong-password' }));
  check('密码不对被拒（401）', rPass.status === 401, JSON.stringify(rPass.data?.message ?? rPass.status));
  const denied = await call('/audit?action=BACKUP_RESTORE_DENIED&pageSize=5');
  check('密码错误会记审计（这是暴力尝试的唯一线索）', (denied.data?.items ?? []).length >= 1, String(denied.data?.total));

  // 上传改成裸字节流式（不再走 JSON + base64），所以这里也得能发原始 body
  async function uploadRaw(bytes, name, ck = cookie) {
    const res = await fetch(BASE + '/system/backups/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(name === undefined ? {} : { 'X-File-Name': encodeURIComponent(name) }),
        ...(ck ? { Cookie: ck } : {}),
      },
      body: bytes,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  const rBoth = await call('/system/backups/restore', 'POST', { password: '123456', phrase: '恢复数据' });
  check('没给来源被拒', rBoth.status === 400 && /只选一种/.test(String(rBoth.data?.message ?? '')), JSON.stringify(rBoth.data));
  const rTwo = await call('/system/backups/restore', 'POST', restoreBody({ uploadId: 'restore-upload-1-0123456789abcdef.db' }));
  check('同时给两种来源被拒', rTwo.status === 400 && /只选一种/.test(String(rTwo.data?.message ?? '')), JSON.stringify(rTwo.data));

  // ---------------------------------------------------------------- 上传端点本身
  const rBadExt = await uploadRaw(Buffer.from('随便什么内容'), '假装是备份.txt');
  check('上传非 .db 文件名被拒（扩展名这道闸在上传这一步就拦，不落盘）', rBadExt.status === 400, JSON.stringify(rBadExt.data ?? rBadExt.status));

  const rNoName = await uploadRaw(Buffer.from('随便什么内容'));
  check('没带 X-File-Name 也算非法文件名被拒', rNoName.status === 400, JSON.stringify(rNoName.data ?? rNoName.status));

  const rFakeId = await call('/system/backups/restore', 'POST', {
    password: '123456',
    phrase: '恢复数据',
    uploadId: '../../data/wms.db',
  });
  check('形状不对的 uploadId 被拒（不接受调用方拼出来的路径）', rFakeId.status === 400 && /uploadId/.test(String(rFakeId.data?.message ?? '')), JSON.stringify(rFakeId.data));

  const rGoneId = await call('/system/backups/restore', 'POST', {
    password: '123456',
    phrase: '恢复数据',
    uploadId: 'restore-upload-1700000000000-0123456789abcdef.db',
  });
  check('形状对但文件不在 → 404 并说清要重传', rGoneId.status === 404 && /重新上传/.test(String(rGoneId.data?.message ?? '')), JSON.stringify(rGoneId.data));

  const rJunkUpload = await uploadRaw(Buffer.from('这不是数据库文件，但改了扩展名'), '假装是备份.db');
  check('改了扩展名的假 .db 能上传到临时区（这一步只认扩展名）', rJunkUpload.status === 200 && !!rJunkUpload.data?.uploadId, JSON.stringify(rJunkUpload.data));
  const rJunk2 = await call('/system/backups/restore', 'POST', {
    password: '123456',
    phrase: '恢复数据',
    uploadId: rJunkUpload.data?.uploadId,
  });
  check('非 SQLite 内容在恢复时被文件头把关拦下', rJunk2.status === 400 && /SQLite/.test(String(rJunk2.data?.message ?? '')), JSON.stringify(rJunk2.data?.message ?? rJunk2.status));

  const rAfterJunk = await call('/system/backups/restore', 'POST', {
    password: '123456',
    phrase: '恢复数据',
    uploadId: rJunkUpload.data?.uploadId,
  });
  check('拦下之后临时文件已被清掉（同一个 uploadId 再用是 404，不留垃圾）', rAfterJunk.status === 404, JSON.stringify(rAfterJunk.data?.message ?? rAfterJunk.status));

  const rBigUpload = await uploadRaw(Buffer.alloc(21 * 1024 * 1024, 7), 'big.db');
  check(
    '超限的上传按 Content-Length 提前拒（413，不是边收边掐线导致的 Failed to fetch）',
    rBigUpload.status === 413 && /上限/.test(String(rBigUpload.data?.message ?? '')),
    JSON.stringify(rBigUpload.data ?? rBigUpload.status),
  );

  // ---------------------------------------------------------------- 上传临时文件会不会堆积
  // 「传了又不要」是这条路的正常结局（关页面、改主意），所以必须有人清。
  // 以前只有下一次上传才顺手清；现在维护任务（启动 + 每 24 小时）也清一次。
  {
    const fresh = newUploadTarget('restore');
    const stale = newUploadTarget('restore');
    // 升级功能已经移除，但它留下的上传临时文件可能还躺在装着的机器上（每个约 7MB）。
    // 手工按老形状造一个：清扫必须还认这个前缀，否则"删掉一个功能之后现场留垃圾"
    // 会由下一次磁盘告警翻出来，而那时没人记得它从哪来。
    const staleUp = { file: path.join(path.dirname(fresh.file), `upgrade-upload-${Date.now() - 9e8}-0123456789abcdef.tar`) };
    const candidate = path.join(path.dirname(fresh.file), `restore-candidate-${Date.now() - 9e8}.db`);
    const old = new Date(Date.now() - 60 * 60 * 1000); // 一小时前，早于 30 分钟 TTL

    fs.writeFileSync(fresh.file, 'x');
    writeUploadMeta(fresh.file, { name: 'fresh.db', size: 1 });
    fs.writeFileSync(stale.file, 'x');
    writeUploadMeta(stale.file, { name: 'stale.db', size: 1 });
    fs.writeFileSync(staleUp.file, 'x');
    writeUploadMeta(staleUp.file, { name: 'stale.tar', size: 1 });
    fs.writeFileSync(candidate, 'x'); // 换库中途的副本，绝不该被这个清理碰到
    fs.utimesSync(stale.file, old, old);
    fs.utimesSync(`${stale.file}.meta.json`, old, old);
    fs.utimesSync(staleUp.file, old, old);
    fs.utimesSync(`${staleUp.file}.meta.json`, old, old);

    const removed = sweepUploads();
    check('清扫删掉过期的备份上传与历史遗留的升级包上传（2 个），没碰新的', removed === 2 && fs.existsSync(fresh.file), `removed=${removed}`);
    check('过期文件连边上的 .meta.json 一起删（不留半截）',
      !fs.existsSync(stale.file) && !fs.existsSync(`${stale.file}.meta.json`) && !fs.existsSync(staleUp.file) && !fs.existsSync(`${staleUp.file}.meta.json`),
      '残留了');
    check('restore-candidate-*（正在换库的副本）不被误删', fs.existsSync(candidate), '被删了！');
    check('被移除的升级功能留下的 upgrade-upload-*.tar 仍在清扫范围内（现场不会长垃圾）',
      /upgrade-upload-\d{13,}-[0-9a-f]{16}\.tar$/.test(path.basename(staleUp.file)) && !fs.existsSync(staleUp.file),
      path.basename(staleUp.file));

    fs.rmSync(fresh.file, { force: true });
    fs.rmSync(`${fresh.file}.meta.json`, { force: true });
    fs.rmSync(candidate, { force: true });

    // 维护任务必须真的调用它 —— 否则"传了又不要"的文件要等到下一次上传才清，
    // 而没人保证还会有下一次
    const maint = fs.readFileSync('src/server/services/maintenance.ts', 'utf8');
    check('定时维护里挂了上传清扫（不然重启也不会清）', /sweepUploads\(\)/.test(maint), 'maintenance.ts 没调用 sweepUploads');

    // 清理必须只有一个出口：以前每条失败路径各写一次 dropStaged，
    // 改流式之后就漏了一条（安全备份非同一秒失败），每撞一次永久留一个孤儿文件。
    // 只数 prepareRestore 内部 —— applyRestoreAndRestart 那处是成功后换完库删 staging，本来就该有。
    const rest = fs.readFileSync('src/server/services/restore.ts', 'utf8');
    const start = rest.indexOf('export async function prepareRestore');
    let depth = 0;
    let end = -1;
    for (let i = rest.indexOf('{', start); i < rest.length; i++) {
      if (rest[i] === '{') depth++;
      else if (rest[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const body = end > start ? rest.slice(start, end + 1) : '';
    const exits = (body.match(/dropStaged\(/g) || []).length;
    check('prepareRestore 找得到（解析没跑偏）', body.length > 200, `body ${body.length} 字符`);
    check('prepareRestore 的清理只有一个出口（写在统一 catch 里）', exits === 1, `函数体内 ${exits} 处调用点，多一处就多一条会漏的路径`);
    // 唯一出口必须在函数末尾的统一 catch 里：它得排在最后一处 createBackup 之后，
    // 否则就是"某条分支里各清一次"的老形状（那种写法漏一条分支就永久留孤儿文件）
    check('那处出口在函数末尾的统一 catch 里', body.lastIndexOf('dropStaged(') > body.lastIndexOf('createBackup('), '位置不对，像是写在某条分支里');
  }

  // ---------------------------------------------------------------- 系统升级：这一族已整体移除
  // 2026-12-01 去掉小包升级（上传薄包 → 预检 → 换文件 → 跑迁移 → 回退）。
  // 这里原来有 40 来条断言，覆盖的是"三道闸 + 清单与内容一致 + 平台/版本/指纹拒绝分支"，
  // 它们随功能一起删；功能还在的时候它们是有效的（上线时做过两轮变异）。
  // 移除的理由与替代路径写在 AGENTS.md 第五节与 docs/运维手册.md：
  // 覆盖安装不动 data/、备份恢复兜住现场、更新不常做，
  // 而结构怎么跟上代码改由 scripts/sync-schema.mjs 负责（那条有 21 项独立自检）。

  // ---------------------------------------------------------------- 安全备份失败（非「同一秒」）
  // 这条路径以前只能靠结构保证：要触发它得让备份目录不可写，而 BACKUP_DIR 写死在仓库
  // backups/，自检里不敢动。现在 WMS_BACKUP_DIR 能覆盖，就真造得出来了 ——
  // 指到一个普通文件底下，mkdirSync 必然失败，而且失败原因不是「同一秒」。
  {
    const poison = path.join(inst.tmpDir, 'not-a-dir');
    fs.writeFileSync(poison, 'x');
    const bad = await startTempInstance({
      name: 'e2e-badbackup',
      backupDir: path.join(poison, 'backups', 'deeper'),
      // 这个副实例只是临时借来制造"备份目录不可写"，收尾的清理必须还落在主实例的库上；
      // adoptEnv 默认 true 会把父进程的 WMS_DB_FILE/DATABASE_URL 改成它的库，
      // 而它一 stop 那个文件就没了 —— 结尾的清理会砍在空气上（实测 error 14）
      adoptEnv: false,
    });
    try {
      const lr = await fetch(`${bad.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: '123456' }),
      });
      const ck = (lr.headers.getSetCookie() ?? []).map((c) => c.split(';')[0]).join('; ');
      check('备份目录不可写的实例照样能起来（调度器自己 catch，不该拖垮启动）', lr.status === 200, String(lr.status));

      // 用一份真 SQLite 上传，好让校验先放过、把失败逼到"生成安全备份"那一步
      const realDb = fs.readFileSync(inst.dbFile);
      const up = await fetch(`${bad.base}/api/system/backups/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('真库.db'), Cookie: ck },
        body: realDb,
      });
      const upJson = await up.json().catch(() => null);
      check('真 SQLite 能上传成功（失败要留给安全备份那一步）', up.status === 200 && !!upJson?.uploadId, JSON.stringify(upJson));

      // 上传的落地目录**跟着库走**（`restore.ts` 的 `dataDir()`）。
      // 以前它写死 `<项目>/data/`，于是任何把 `WMS_DB_FILE` 指到别处的部署，
      // 恢复流程的临时文件都会落在默认目录里 —— 自检跑一次就在仓库 `data/` 留一个孤儿库，
      // 看着像"用户自己上传过备份"，删都不敢删。这条断言就是拦住它退回写死。
      const staged = path.join(path.dirname(bad.dbFile), upJson.uploadId);
      check('上传临时文件确实落盘了（后面的"没留下孤儿"才有意义）', fs.existsSync(staged), staged);

      const rs = await fetch(`${bad.base}/api/system/backups/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ck },
        body: JSON.stringify({ uploadId: upJson.uploadId, password: '123456', phrase: '恢复数据' }),
      });
      const rsText = await rs.text();
      check(
        '安全备份失败（非同一秒）给的是可读的 400，不是兜底 500',
        rs.status === 400 && /安全备份/.test(rsText) && /恢复未执行/.test(rsText),
        `${rs.status} ${rsText.slice(0, 160)}`,
      );
      check('这条路径也不留孤儿上传文件', !fs.existsSync(staged) && !fs.existsSync(`${staged}.meta.json`), `${upJson.uploadId} 还在`);
    } finally {
      await bad.stop();
      fs.rmSync(poison, { force: true });
    }
  }

  // 角色闸：主管有 setting:write，但不许恢复
  const mgr = await call('/users', 'POST', { username: 'e2emgr', password: 'Mgr#12345', displayName: 'E2E 主管', role: 'MANAGER' });
  if (mgr.status === 200 && mgr.data?.id) {
    const loginMgr = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'e2emgr', password: 'Mgr#12345' }),
    });
    const mgrCookie = (loginMgr.headers.getSetCookie() ?? []).map((c) => c.split(';')[0]).join('; ');
    const rRole = await fetch(`${BASE}/system/backups/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mgrCookie },
      body: JSON.stringify(restoreBody()),
    });
    check('主管（有 setting:write）也不能恢复', rRole.status === 403, JSON.stringify((await rRole.json().catch(() => null))?.message ?? rRole.status));
    // P1-29：备份文件就是整库（含 User.passwordHash）。以前下载/删除只判 setting:write，
    // 而**同一个文件里的恢复端点早就明确不给主管**（还写了注释）—— 两处口径不一致。
    const rDl = await fetch(`${BASE}/system/backups/${encodeURIComponent(runBackup.data?.name ?? '')}/download`, {
      headers: { Cookie: mgrCookie },
    });
    check('主管也不能下载备份文件（备份 = 整库，含口令哈希）', rDl.status === 403,
      String(rDl.status));
    const rDel = await fetch(`${BASE}/system/backups/${encodeURIComponent(runBackup.data?.name ?? '')}`, {
      method: 'DELETE', headers: { Cookie: mgrCookie },
    });
    check('主管也不能删除备份（删掉就等于打掉唯一兜底）', rDel.status === 403, String(rDel.status));
    const rList = await fetch(`${BASE}/system/backups`, { headers: { Cookie: mgrCookie } });
    check('主管仍然能看备份列表与设置（看得见"有没有备"，只是拿不走、删不掉）', rList.status === 200,
      String(rList.status));
    const rRoleUp = await uploadRaw(Buffer.from('主管也不该能往临时区写文件'), 'mgr.db', mgrCookie);
    check('主管也不能上传备份到临时区（闸在落盘之前，不留文件）', rRoleUp.status === 403, JSON.stringify(rRoleUp.data ?? rRoleUp.status));
  } else {
    check('主管（有 setting:write）也不能恢复', false, `建主管账号失败：${JSON.stringify(mgr.data?.message ?? mgr.status)}`);
    check('主管也不能上传备份到临时区（闸在落盘之前，不留文件）', false, '没建成主管账号，无法验证');
  }

  // 权限粒度：销售能开卖出单，但**报废 / 调拨 / 撤销已确认单**必须另外授权。
  // 以前这三件事都挂在 outbound:write 上，而 SALES 角色天然有它 ——
  // 等于"开单的人"和"改账的人"是同一个权限，报废还不可逆。
  const sal = await call('/users', 'POST', { username: 'e2esales', password: 'Sal#12345', displayName: 'E2E 销售', role: 'SALES' });
  if (sal.status === 200 && sal.data?.id) {
    const loginSal = await fetch(`${BASE}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'e2esales', password: 'Sal#12345' }),
    });
    const salCookie = (loginSal.headers.getSetCookie() ?? []).map((c) => c.split(';')[0]).join('; ');
    const asSal = async (path, method = 'GET', body) => {
      const r = await fetch(BASE + path, {
        method, headers: { 'Content-Type': 'application/json', Cookie: salCookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: await r.json().catch(() => null) };
    };
    const me = await asSal('/auth/me');
    const myPerms = (me.data?.permissions ?? []).join(',');
    check('销售确实拿到 outbound:write（否则下面几条是在测一个没权限的假身份）', myPerms.includes('outbound:write'), myPerms);
    check('销售没有 stock:adjust', !myPerms.includes('stock:adjust'), myPerms);
    check('销售没有 order:cancel', !myPerms.includes('order:cancel'), myPerms);

        const scrap = await asSal('/outbound', 'POST', {
      type: 'SCRAP', warehouseId, partnerId: null,
      lines: [{ productId, qty: 1, unitPriceCents: 0, snList: [SN1] }],
    });
    check('销售开报废单被拒（403，且说得出要什么权限）', scrap.status === 403 && String(scrap.data?.message ?? '').includes('stock:adjust'), JSON.stringify(scrap.data?.message ?? scrap.status));

    const transfer = await asSal('/outbound', 'POST', {
      type: 'TRANSFER', warehouseId, targetWarehouseId: warehouseId,
      lines: [{ productId, qty: 1, unitPriceCents: 0, snList: [SN1] }],
    });
    // P2-28：撤销已确认入库单的权限判定现在**只在事务里做一次**（路由层那次预检已删）。
    // 这条既是行为断言，也是那道判定的可达性证明：HTTP 上看到的 403 就是权威那次给的。
    const inDraft = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId, partnerId: null,
      lines: [{ productId, qty: 1, unitCostCents: 100, snList: [`P28IN${Date.now().toString(36).toUpperCase()}`] }],
    });
    if (inDraft.status === 200 && inDraft.data?.id) {
      await call(`/inbound/${inDraft.data.id}/confirm`, 'POST');
      const salesCancelIn = await asSal(`/inbound/${inDraft.data.id}/cancel`, 'POST');
      // 销售连 `inbound:write` 都没有，会在 preHandler 就被挡；这里要证的是
      // **"删掉路由层那次预检之后，撤销已确认单依然被拒，且单据没被动过"** ——
      // 判据现在只在事务里做一次（P2-28）
      const stillConfirmed = await call(`/inbound/${inDraft.data.id}`);
      check('销售撤销已确认的入库单被拒，且单据仍是已确认（判据只在事务里做一次）',
        salesCancelIn.status === 403 && stillConfirmed.data?.status === 'CONFIRMED',
        `${salesCancelIn.status} / ${stillConfirmed.data?.status}`);
      await call(`/inbound/${inDraft.data.id}/cancel`, 'POST');
    } else {
      check('销售撤销已确认的入库单被拒（403，判据在事务内）', false, `建入库草稿失败 ${inDraft.status}`);
    }

    check('销售开调拨单同样被拒', transfer.status === 403, JSON.stringify(transfer.data?.message ?? transfer.status));

    // 权限闸门只管"该不该让他做"，不该被库存状态干扰判据 ——
    // 所以这里**新建一台专属机器**走完整链路，而不是复用前面用例已经动过状态的 SN1。
    // （第一版复用 SN1：它到这一步已被作废成 VOIDED，建单因库存状态被拒，
    //  于是"销售能否撤销"那两条断言一次都没执行，测试却仍然是绿的。）
    const snForSale = `E2ESAL${Date.now().toString(36).toUpperCase()}`;
    const mk = await call('/inbound/quick', 'POST', {
      raw: ['2026-11-28', 'E2E 权限专用机型', 'i7-1365U', '', '16+512', '5000', snForSale, '', '', '', ''].join('\t'),
      warehouseId,
      locationId,
    });
    const saleDraft = await asSal('/outbound', 'POST', {
      type: 'SALE', warehouseId, partnerId: customerId,
      lines: [{ productId: mk.data?.product?.id ?? productId, qty: 1, unitPriceCents: 100, snList: [snForSale] }],
    });
    check('销售建普通卖出草稿不会被新权限闸门拦下', saleDraft.status === 200, JSON.stringify(saleDraft.data?.message ?? saleDraft.status));
    if (saleDraft.status === 200) {
      const confirmed = await asSal(`/outbound/${saleDraft.data.id}/confirm`, 'POST');
      check('销售能确认自己开的卖出单（确认仍属 outbound:write）', confirmed.status === 200, JSON.stringify(confirmed.data?.message ?? confirmed.status));
      const cancelAsSal = await asSal(`/outbound/${saleDraft.data.id}/cancel`, 'POST');
      check('销售撤销**已确认**的出库单被拒（撤销与开单不再是同一个权限）', cancelAsSal.status === 403, JSON.stringify(cancelAsSal.data?.message ?? cancelAsSal.status));
      const cancelAsAdmin = await call(`/outbound/${saleDraft.data.id}/cancel`, 'POST');
      check('管理员撤销同一张单成功', cancelAsAdmin.status === 200, JSON.stringify(cancelAsAdmin.data?.message ?? cancelAsAdmin.status));
    }
  } else {
    check('销售确实拿到 outbound:write（否则下面几条是在测一个没权限的假身份）', false, `建销售账号失败：${JSON.stringify(sal.data?.message ?? sal.status)}`);
  }

  // 字典必须把这条规则回传出来：界面藏按钮、模糊测试换身份下单，
  // 都要从同一处读，不能再各抄一份类型清单
  const dictForPerm = await call('/history/dict');
  const scrapMeta = (dictForPerm.data?.outboundTypes ?? []).find((t) => t.value === 'SCRAP');
  check('字典回传 minPermission（界面据此藏按钮，不再各抄一份）', scrapMeta?.minPermission === 'stock:adjust', JSON.stringify(scrapMeta));

  // 闸都拦住了，数据库必须还是原样（恢复失败绝不能已经把库换掉）
  // 若干次失败的恢复尝试之后，服务与数据都还在
  const stillAlive = await call('/system/backups');
  check('若干次失败的恢复尝试之后，服务与数据都还在', stillAlive.status === 200 && (stillAlive.data?.files ?? []).length > 0, String(stillAlive.status));

  // ---------------------------------------------------------------- /health 的两个地址
  // 这里出过一个会直接坑到用户的错：界面标签写着「局域网 HTTPS 地址」，
  // 值却拿的 lanUrl（http），照着抄去手机扫码就扫不了（非安全上下文不给摄像头）。
  const health = await call('/health');
  // P1-34：探针必须说实话。以前 `ok` 是写死的 true，库挂了也回 200
  check('health 的 ok 来自数据库应答而不是写死', health.data?.db?.ok === true && health.data?.ok === true,
    JSON.stringify(health.data?.db ?? null));
  check('health 报出写队列积压（pending / oldestWaitMs 两个字段都在）',
    Number.isInteger(health.data?.queue?.pending) && Number.isInteger(health.data?.queue?.oldestWaitMs),
    JSON.stringify(health.data?.queue ?? null));
  // P2-32：审计写不进去时必须有个会响的地方。这里断言探针确实把这个数带出来了。
  check('health 报出审计写入失败累计次数', Number.isInteger(health.data?.audit?.failures),
    JSON.stringify(health.data?.audit ?? null));

  // P2-23：磁盘余量必须进例行维护（以前只在启动那一刻看一眼）。
  // 维护是启动 60 秒后才跑，所以这里允许"还没跑过"，但跑过就必须带 diskFreeGb。
  {
    const rep = await call('/system/health-report');
    const h = rep.data?.health;
    if (!h) {
      console.log('  · 体检报告还没生成（维护在启动 60 秒后跑），diskFreeGb 这条本轮跳过');
    } else {
      check('系统体检带磁盘余量（备份与库同盘，写满等于同时失去备份）',
        typeof h.diskFreeGb === 'number' && h.diskFreeGb >= 0, JSON.stringify({ diskFreeGb: h.diskFreeGb }));
    }
  }

  // P2-13：安全响应头。值本身不重要，重要的是**每个响应都带上**（静态资源也一样）
  const headRes = await fetch(`${BASE}/`, { redirect: 'manual' });
  const hdr = (k) => String(headRes.headers.get(k) ?? '');
  check('响应带 nosniff', hdr('x-content-type-options') === 'nosniff', hdr('x-content-type-options'));
  check('响应带 X-Frame-Options=SAMEORIGIN', hdr('x-frame-options') === 'SAMEORIGIN', hdr('x-frame-options'));
  check('响应带 Referrer-Policy=same-origin（内网地址不随外链外泄）',
    hdr('referrer-policy') === 'same-origin', hdr('referrer-policy'));
  check('CSP 允许内联样式但脚本只允许同源（index.html 有一段内联 style）',
    hdr('content-security-policy').includes("script-src 'self'")
    && hdr('content-security-policy').includes("style-src 'self' 'unsafe-inline'"),
    hdr('content-security-policy').slice(0, 90));
  const lanUrl = String(health.data?.lanUrl ?? '');
  const lanHttps = health.data?.lanHttpsUrl;
  check('health 返回 lanUrl 且确实是 http', lanUrl.startsWith('http://') && !lanUrl.startsWith('https://'), lanUrl);
  check('health 带 lanHttpsUrl 字段（界面标签要有对应的事实）', 'lanHttpsUrl' in (health.data ?? {}), JSON.stringify(Object.keys(health.data ?? {})));
  // 自检起的临时实例是 HTTPS=0，所以这里必须是 null —— 界面据此显示"未启用"，
  // 而不是摆一个看着能用其实打不开的链接
  check('HTTPS 未启用时 lanHttpsUrl 为 null（不返回 http 冒充 https）', lanHttps === null, JSON.stringify(lanHttps));

  const savedSettings = await call('/system/backup-settings', 'PUT', { enabled: true, intervalHours: 24, keep: 10 });
  check(
    '备份设置可保存',
    savedSettings.data?.enabled === true && savedSettings.data?.intervalHours === 24,
    JSON.stringify(savedSettings.data),
  );

  const delBackup = await call(`/system/backups/${runBackup.data.name}`, 'DELETE');
  check('备份文件可删除', delBackup.status === 200, JSON.stringify(delBackup.data));

  const autoStatus = await call('/system/autostart');
  check('开机自启状态可读', autoStatus.status === 200 && typeof autoStatus.data?.supported === 'boolean', String(autoStatus.status));
  check(
    '自启状态说得出落点与失效',
    ['runkey', 'startup-bat', null].includes(autoStatus.data?.mechanism) && typeof autoStatus.data?.stale === 'boolean',
    JSON.stringify(autoStatus.data),
  );

  if (autoStatus.data?.supported && !inst.external) {
    // 临时实例的自启落点由 WMS_AUTOSTART_FAKE 指进临时目录（见 scripts/lib/instance.mjs），
    // 所以这里能真复核"落盘没有"，而不是只信接口自己的回话。
    const keyFile = path.join(inst.autostartFake, 'runkey.txt');
    const on = await call('/system/autostart', 'POST', { enable: true });
    check('可开启开机自启（落点是注册表 Run 项）', on.data?.enabled === true && on.data?.mechanism === 'runkey', JSON.stringify(on.data));
    const written = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '';
    check(
      '开启后启动项真的写了盘，且值带引号（安装目录含空格时不带引号会被当成"程序 + 参数"）',
      written === `"${on.data?.target}"` && (on.data?.target ?? '').length > 0,
      written || '（临时目录里没有 runkey.txt）',
    );
    check('启动项定位串是可复制的注册表路径', /^HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run\\WMS-Tray$/.test(on.data?.path ?? ''), on.data?.path);
    const off = await call('/system/autostart', 'POST', { enable: false });
    check('可关闭开机自启', off.data?.enabled === false && off.data?.mechanism === null, JSON.stringify(off.data));
    check('关闭后启动项真的没了', !fs.existsSync(keyFile), 'runkey.txt 还在');
  } else if (autoStatus.data?.supported) {
    console.log('  （外部实例：跳过写启动项那几条 —— 真实 HKLM 要管理员授权，不该由自检弹窗口给人点）');
  } else {
    /**
     * 平台不支持时**不许整族跳过**。2026-12-01 第一次在 Debian 13 上跑，这一族直接没了 5 条，
     * 于是 `test:docs` 那条「文档里抄写的接口回归条数必须等于跑出来的条数」当场红
     * （Linux 466 vs 文档 471）—— 报的其实是我漏测了 Linux 的行为。
     * 更根本的是：**"这台机器上这个开关不适用"也是产品行为**，
     * 它得说得出为什么不适用、出路在哪（systemd / 包里的 wms.service），
     * 而且开关必须被拒而不是假装能开。跳过就等于这些都没人管。
     * 条数与 Windows 那一族对齐（5 条），是有意的：让"跑出来的条数"不再跟着平台变。
     */
    const d = autoStatus.data ?? {};
    check('非 Windows 上自启状态仍然可读，并明确说 supported=false', autoStatus.status === 200 && d.supported === false, JSON.stringify(d).slice(0, 120));
    check('不支持时 mechanism 必须是 null（界面据此把开关那一格收掉，而不是显示一个点了没反应的开关）', d.mechanism === null, String(d.mechanism));
    check(
      '「不适用」要说得出出路，不能只说不支持',
      /systemd|wms\.service/i.test(String(d.detail ?? '')),
      String(d.detail ?? '').slice(0, 100),
    );
    const tryOn = await call('/system/autostart', 'POST', { enable: true });
    check(
      '在不支持的平台上点开关必须被拒，且拒的是"平台"而不是权限',
      tryOn.status === 400 && /Windows/i.test(String(tryOn.data?.message ?? '')),
      JSON.stringify(tryOn.data ?? tryOn.status),
    );
    const afterTry = await call('/system/autostart');
    check(
      '被拒之后状态一致：没有半开（enabled 仍是 false、启动项也没有被写出来）',
      afterTry.status === 200 && afterTry.data?.supported === false && afterTry.data?.enabled === false,
      JSON.stringify(afterTry.data ?? afterTry.status).slice(0, 120),
    );
  }

  // 恢复成默认的保留份数，别把演示环境改乱
  await call('/system/backup-settings', 'PUT', { enabled: true, intervalHours: 24, keep: 30 });

  // ---------------------------------------------------------------- 在库机型统计
  const stats = (await call('/stock/model-stats')).data;
  check('机型统计可读', Array.isArray(stats?.items), String(stats?.items?.length));
  const screenNow = (await call('/stock/screen')).data;
  check('统计台数与大屏在库数一致', stats?.totalQty === screenNow?.totals?.qty, `${stats?.totalQty} / ${screenNow?.totals?.qty}`);

  // 大屏折线图数据源：近 7 个自然日出入库趋势
  const trend = screenNow?.trend;
  check('趋势返回 7 天', Array.isArray(trend) && trend.length === 7, `实际 ${trend?.length}`);
  check(
    '趋势日期逐日连续、最后一天是今天',
    (trend ?? []).every((t, i, arr) => (i === 0 || new Date(t.day) - new Date(arr[i - 1].day) === 86_400_000)) &&
      trend?.[6]?.day === new Date().toLocaleDateString('sv-SE'),
    (trend ?? []).map((t) => t.day).join(','),
  );
  check(
    '趋势各项均为非负净额与单据数',
    (trend ?? []).every((t) => [t.inQty, t.outQty, t.inOrders, t.outOrders].every((v) => Number.isInteger(v) && v >= 0)),
    JSON.stringify(trend?.[6] ?? null),
  );
  check(
    '近 7 日入库净额含本次测试入库',
    (trend ?? []).reduce((s, t) => s + t.inQty, 0) >= 1,
    `7 日累计入库 ${(trend ?? []).reduce((s, t) => s + t.inQty, 0)} 台`,
  );
  check('统计里每个分组都有数量', (stats?.items ?? []).every((i) => i.qty > 0), '');
  check(
    '默认按数量从多到少',
    (stats?.items ?? []).every((it, idx, arr) => (idx === 0 ? true : arr[idx - 1].qty >= it.qty)),
    (stats?.items ?? []).map((i) => i.qty).join(','),
  );

  const statsAsc = (await call('/stock/model-stats?sort=asc')).data;
  check(
    '可切换成从少到多',
    (statsAsc?.items ?? []).every((it, idx, arr) => (idx === 0 ? true : arr[idx - 1].qty <= it.qty)),
    (statsAsc?.items ?? []).map((i) => i.qty).join(','),
  );

  const statsDetail = (await call('/stock/model-stats?byRam=1&byDisk=1')).data;
  check(
    '按内存/硬盘细分后分组数不会变少',
    (statsDetail?.groups ?? 0) >= (stats?.groups ?? 0),
    `${statsDetail?.groups} / ${stats?.groups}`,
  );
  check('细分后台数合计不变', statsDetail?.totalQty === stats?.totalQty, `${statsDetail?.totalQty} / ${stats?.totalQty}`);
  check(
    '细分后每组都带内存和硬盘字段',
    (statsDetail?.items ?? []).every((i) => typeof i.ram === 'string' && typeof i.disk === 'string'),
    '',
  );

  // ---------------------------------------------------------------- 机型统计的初步筛选（型号 / CPU / 显卡）
  // 这组断言守的是"合计跟着筛选走"：界面那三张 KPI 卡与导出的合计行都取 totalQty，
  // 如果筛选只过滤明细而不过滤合计，用户看到的就是"筛完只剩 3 台、合计仍写 8000 台"。
  const pickCpu = (stats?.items ?? []).find((i) => i.cpu)?.cpu ?? '';
  const pickModel = (stats?.items ?? [])[0]?.name ?? '';
  const pickGpu = (stats?.items ?? []).find((i) => i.gpu)?.gpu ?? '';
  const cpuShort = pickCpu.slice(0, Math.max(2, Math.min(4, pickCpu.length)));
  const statsCpu = (await call(`/stock/model-stats?cpu=${encodeURIComponent(cpuShort)}`)).data;
  check('CPU 初步筛选能取到结果', Array.isArray(statsCpu?.items), String(statsCpu?.items?.length));
  check(
    `CPU 筛选后每一项都含「${cpuShort}」`,
    (statsCpu?.items ?? []).every((i) => i.cpu.toLowerCase().includes(cpuShort.toLowerCase())),
    (statsCpu?.items ?? []).map((i) => i.cpu).slice(0, 4).join(','),
  );
  check(
    'CPU 筛选后合计 = 明细之和（合计跟着筛选走，不是全量）',
    (statsCpu?.items ?? []).reduce((s, i) => s + i.qty, 0) === statsCpu?.totalQty,
    `${(statsCpu?.items ?? []).reduce((s, i) => s + i.qty, 0)} / ${statsCpu?.totalQty}`,
  );
  check('CPU 筛选后台数 ≤ 全量', (statsCpu?.totalQty ?? 0) <= (stats?.totalQty ?? 0), `${statsCpu?.totalQty} / ${stats?.totalQty}`);
  check(
    'CPU 筛选大小写不敏感（与 /stock/serials 的 contains 同一口径）',
    JSON.stringify((await call(`/stock/model-stats?cpu=${encodeURIComponent(cpuShort.toUpperCase())}`)).data?.items) ===
      JSON.stringify(statsCpu?.items),
    `${cpuShort} vs ${cpuShort.toUpperCase()}`,
  );
  const statsModel = (await call(`/stock/model-stats?model=${encodeURIComponent(pickModel.slice(0, 4))}`)).data;
  check(
    `型号筛选后每一项都含「${pickModel.slice(0, 4)}」`,
    (statsModel?.items ?? []).every((i) => i.name.includes(pickModel.slice(0, 4))),
    (statsModel?.items ?? []).map((i) => i.name).slice(0, 3).join(','),
  );
  const statsGpu = (await call(`/stock/model-stats?gpu=${encodeURIComponent(pickGpu)}`)).data;
  check(
    '显卡筛选只返回匹配该显卡的配置',
    (statsGpu?.items ?? []).every((i) => i.gpu.toLowerCase().includes(pickGpu.toLowerCase())),
    String(statsGpu?.groups),
  );
  const statsBoth = (await call(`/stock/model-stats?model=${encodeURIComponent(pickModel.slice(0, 4))}&cpu=${encodeURIComponent(cpuShort)}`)).data;
  check(
    '两个条件同时给时取交集（不多于任一单条件）',
    (statsBoth?.totalQty ?? 0) <= Math.min(statsModel?.totalQty ?? 0, statsCpu?.totalQty ?? 0),
    `${statsBoth?.totalQty} / ${statsModel?.totalQty} / ${statsCpu?.totalQty}`,
  );
  const statsNone = await call('/stock/model-stats?model=%24%24%E4%B8%8D%E5%AD%98%E5%9C%A8');
  check(
    '筛选无结果是 200 + 空数组，不是报错',
    statsNone.status === 200 && (statsNone.data?.items ?? []).length === 0 && statsNone.data?.totalQty === 0,
    `${statsNone.status} / ${JSON.stringify(statsNone.data)?.slice(0, 60)}`,
  );

  // /options 的候选值：界面那三个下拉框的数据源。缺了或掺空串，表现就是"下拉是空的"
  const optsSpecs = (await call('/options')).data?.specs;
  check(
    '/options 带 specs 三组候选',
    Array.isArray(optsSpecs?.models) && Array.isArray(optsSpecs?.cpus) && Array.isArray(optsSpecs?.gpus),
    JSON.stringify(Object.keys(optsSpecs ?? {})),
  );
  check(
    '候选值非空、已去重',
    (optsSpecs?.models ?? []).length > 0 && (optsSpecs?.cpus ?? []).length > 0 && new Set(optsSpecs.models).size === optsSpecs.models.length,
    `${optsSpecs?.models?.length} 个型号`,
  );
  check(
    '候选值里没有空串与首尾空白',
    (optsSpecs?.models ?? []).concat(optsSpecs?.cpus ?? [], optsSpecs?.gpus ?? []).every((v) => v && v === v.trim()),
    JSON.stringify((optsSpecs?.models ?? []).slice(0, 2)),
  );
  check('候选值确实来自型号档案（拿统计里第一个型号回查）', (optsSpecs?.models ?? []).includes(pickModel), pickModel);

  check('大屏也按配置细分返回 models', Array.isArray(screenNow?.models) && screenNow.models.length > 0, '');
  check('大屏 models 条数不超过 8', (screenNow?.models ?? []).length <= 8, String(screenNow?.models?.length));
  check(
    '大屏机型种类 = 统计分组数',
    screenNow?.totals?.productKinds === stats?.groups,
    `${screenNow?.totals?.productKinds} / ${stats?.groups}`,
  );

  // ---------------------------------------------------------------- 历史记录筛选与导出
  const countAll = (await call('/history?pageSize=1')).data?.total ?? 0;
  const countValid = (await call('/history?status=VALID&pageSize=1')).data?.total ?? 0;
  const countCancelled = (await call('/history?status=CANCELLED&pageSize=1')).data?.total ?? 0;

  check('排除已作废的条数 ≤ 全部', countValid <= countAll, `${countValid} / ${countAll}`);
  check(
    '有效 + 已作废 = 全部',
    countValid + countCancelled === countAll,
    `${countValid} + ${countCancelled} = ${countValid + countCancelled}，全部 ${countAll}`,
  );

  const countIn = await call('/history?direction=IN&status=VALID&pageSize=1');
  check('只看入库 + 排除作废 能过滤', (countIn.data?.total ?? 0) <= countValid, `${countIn.data?.total} / ${countValid}`);

  // 压测暴露的正确性 bug：日期筛选必须按业务日期，不能按录入时间。
  // 上面粘贴入库的 q 单：业务日期 2026-11-20，录入时间是"今天"。
  // 按业务日期区间应能查到它；按"今天"反而查不到 —— 证明用的是 bizDate。
  const novOrder = await call('/history?from=2026-11-20&to=2026-11-20&q=' + quickSn);
  check(
    '日期筛选按业务日期（补录/粘贴单能按单据日期查到）',
    (novOrder.data?.items ?? []).some((i) => i.sn === quickSn),
    JSON.stringify(novOrder.data?.total),
  );
  const today = localToday();
  // 上面那条只证了「按单据日期查得到」；注释还说了「按今天反而查不到」，那一半以前没跑过。
  // 少了它，`bizDate` 写成 `createdAt` 照样全绿 —— 而那正是压测暴露过的那个 bug。
  if (today === '2026-11-20') {
    console.log('  · 今天正好等于那笔粘贴单的单据日期，"按今天查不到"这条跳过（否则自相矛盾）');
  } else {
    const todayOnly = await call(`/history?from=${today}&to=${today}&q=${quickSn}`);
    const hitToday = (todayOnly.data?.items ?? []).some((i) => i.sn === quickSn);
    check(
      '日期筛选不按录入时间（按今天查不到那笔补录单）',
      !hitToday,
      `今天 ${today} 那一格竟然命中了 —— 说明筛选走的是 createdAt`,
    );
  }
  // P0-4：日期区间的**下界**必须和上界同一时区口径。
  // 旧写法 `new Date('2026-12-21')` 得到 UTC 零点 = UTC+8 的本地 08:00，
  // 于是每天 00:00–08:00 之间确认的单在"今天"这一格里**静默消失**，
  // 而界面照样显示"共 N 条"、没有任何报错。这条把那个窗口钉住。
  {
    const { PrismaClient: PCd } = await import('@prisma/client');
    const pdb = new PCd();
    try {
      const target = await pdb.inboundOrder.findFirst({ where: { status: 'CONFIRMED' }, select: { id: true, orderNo: true, bizDate: true } });
      if (!target) throw new Error('临时库里没有已确认的入库单，这条日期断言构造不出来');
      const now = new Date();
      const early = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 20, 0, 0);
      await pdb.inboundOrder.update({ where: { id: target.id }, data: { bizDate: early } });
      const t0 = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const hit = await call(`/history?from=${t0}&to=${t0}&q=${encodeURIComponent(target.orderNo)}`);
      const found = (hit.data?.items ?? []).some((i) => i.orderNo === target.orderNo);
      check(`凌晨 00:20 的单必须出现在「今天」(${t0}) 的筛选里`, found,
        `total=${hit.data?.total}（下界若按 UTC 零点，UTC+8 下这一格会漏掉 00:00–08:00）`);

      const y = new Date(early.getTime() - 86400_000);
      await pdb.inboundOrder.update({ where: { id: target.id }, data: { bizDate: y } });
      const yd = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
      const inToday = await call(`/history?from=${t0}&to=${t0}&q=${encodeURIComponent(target.orderNo)}`);
      const inYesterday = await call(`/history?from=${yd}&to=${yd}&q=${encodeURIComponent(target.orderNo)}`);
      check('改到昨天 23:30 之后，今天查不到、昨天查得到（两端都按本地日历天）',
        !(inToday.data?.items ?? []).some((i) => i.orderNo === target.orderNo)
        && (inYesterday.data?.items ?? []).some((i) => i.orderNo === target.orderNo),
        `今天 ${inToday.data?.total} 条 / 昨天 ${inYesterday.data?.total} 条`);
      await pdb.inboundOrder.update({ where: { id: target.id }, data: { bizDate: target.bizDate } });
    } finally {
      await pdb.$disconnect();
    }
  }

  const wrongRange = await call('/history?from=2027-01-01&to=2027-01-02');
  check('未来日期区间应为空（证明不是全放行）', wrongRange.data?.total === 0, String(wrongRange.data?.total));

  // 导出（二进制，不能走 call）
  async function fetchFile(path) {
    const res = await fetch(BASE + path, { headers: cookie ? { Cookie: cookie } : {} });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      type: res.headers.get('content-type') ?? '',
      rows: res.headers.get('x-total-rows'),
      truncated: res.headers.get('x-truncated'),
      buf,
    };
  }

  const xlsx = await fetchFile('/history/export.xlsx?status=VALID');
  check('导出 Excel 返回 200', xlsx.status === 200, String(xlsx.status));
  check('Excel 的 MIME 正确', xlsx.type.includes('spreadsheetml.sheet'), xlsx.type);
  check('Excel 文件是 zip（PK 头）', xlsx.buf[0] === 0x50 && xlsx.buf[1] === 0x4b, `${xlsx.buf[0]},${xlsx.buf[1]}`);
  check('导出条数与筛选一致', Number(xlsx.rows) === countValid, `导出 ${xlsx.rows}，列表 ${countValid}`);
  check('Excel 文件非空', xlsx.buf.length > 2000, `${xlsx.buf.length} 字节`);
  check('未超上限时不标记截断', xlsx.truncated === '0', String(xlsx.truncated));

  const csv = await fetchFile('/history/export?status=CANCELLED');
  const csvText = csv.buf.toString('utf8');
  check('导出 CSV 返回 200', csv.status === 200, String(csv.status));
  check('CSV 带 UTF-8 BOM', csvText.charCodeAt(0) === 0xfeff, String(csvText.charCodeAt(0)));
  check('CSV 表头完整（业务日期+操作时间两列）', csvText.includes('业务日期,操作时间,方向,单号,类型,状态'), csvText.slice(1, 40));
  check('CSV 条数与筛选一致', Number(csv.rows) === countCancelled, `导出 ${csv.rows}，列表 ${countCancelled}`);

  // ------------------------------------------------ 隐藏列：界面藏掉的，导出里也不许出现
  // 2026-12-21 他加的功能。"有哪些列、叫什么、界面对应导出哪几列"只住在
  // `src/shared/history-columns.ts`；这里打的是真接口，证明"参数 → 表头 → 数据"三段没错位。
  const csvHead = (text) => text.replace(/^\uFEFF/, '').split('\r\n')[0].split(',');
  const ALL_HEAD = '业务日期,操作时间,方向,单号,类型,状态,型号,配置,序列号,同单序次,该单台数,金额(元),仓库,操作人,往来单位,入库人,备注';
  const h1 = await fetchFile('/history/export?status=VALID&hidden=status,orderNo');
  const head1 = csvHead(h1.buf.toString('utf8'));
  check('hidden=status,orderNo 之后这两列从表头消失',
    h1.status === 200 && !head1.includes('状态') && !head1.includes('单号'), head1.join('|').slice(0, 120));
  check('隐藏两列后表头正好少两个（17 → 15）', head1.length === 15, `${head1.length} 列`);
  const h2 = await fetchFile('/history/export?status=VALID&hidden=sameOrder');
  const head2 = csvHead(h2.buf.toString('utf8'));
  check('界面那一列「同单」对应导出的两列，藏掉就两列一起走',
    !head2.includes('同单序次') && !head2.includes('该单台数') && head2.length === 15, head2.join('|').slice(0, 120));
  const h3 = await fetchFile('/history/export?status=VALID&hidden=nosuch');
  check('未知的列名报 400 并指着名字说清（不静默忽略）',
    h3.status === 400 && h3.buf.toString('utf8').includes('未知的列'), `${h3.status} ${h3.buf.toString('utf8').slice(0, 70)}`);
  const h4 = await fetchFile('/history/export?status=VALID&hidden=time');
  check('锁定列不许藏：报 400 并说明原因',
    h4.status === 400 && h4.buf.toString('utf8').includes('不能隐藏'), `${h4.status} ${h4.buf.toString('utf8').slice(0, 70)}`);
  const h5 = await fetchFile('/history/export?status=VALID');
  check('不带 hidden 时导出与从前逐字一致（17 列表头、顺序未动）', csvHead(h5.buf.toString('utf8')).join(',') === ALL_HEAD,
    csvHead(h5.buf.toString('utf8')).join('|').slice(0, 120));
  const h6 = await fetchFile('/history/export.xlsx?status=VALID&hidden=remark,handler');
  check('Excel 同样接受 hidden（两个导出共用 buildHistorySheet）',
    h6.status === 200 && h6.buf.length > 1500 && h6.buf.length < xlsx.buf.length,
    `${h6.status} ${h6.buf.length} 字节 vs 全列 ${xlsx.buf.length}`);
  // 「业务日期」「往来单位」以前**没有隐藏的入口**（它们只存在于导出，勾选面板派生自界面列），
  // 于是"藏掉的列导出里也不许出现"这句话在这两列上是漏的 —— 2026-12-22 他实测提的。
  const h7 = await fetchFile('/history/export?status=VALID&hidden=bizDate,partner');
  const head7 = csvHead(h7.buf.toString('utf8'));
  check('只在导出里有的两列也能藏：业务日期、往来单位从表头消失',
    h7.status === 200 && !head7.includes('业务日期') && !head7.includes('往来单位'),
    `${h7.status} ${head7.join('|').slice(0, 120)}`);
  check('藏掉这两列后表头正好少两个（17 → 15）', head7.length === 15, `${head7.length} 列`);
  check('藏掉导出专属列不许牵连界面列（操作时间/序列号仍在）',
    head7.includes('操作时间') && head7.includes('序列号'), head7.join('|').slice(0, 120));
  const h8 = await fetchFile('/history/export.xlsx?status=VALID&hidden=bizDate,partner');
  check('Excel 同样藏得掉这两列（共用同一份列清单）',
    h8.status === 200 && h8.buf.length < (await fetchFile('/history/export.xlsx?status=VALID')).buf.length,
    `${h8.status} ${h8.buf.length} 字节`);

  // ------------------------------------------------ 隐藏列：界面藏掉的，导出里也不许出现
  // 2026-12-21 他加的功能。键名与列的对应只住在 `src/shared/history-columns.ts`，
  // 这里打的是真接口，证明"参数 → 表头 → 数据"三段没有错位。
  // 导出的时间列必须**精确到秒**：一台一行之后，同一张单拆出来的几行靠的就是"同一秒"表明它们
  // 是同一次操作。只到分的话这一列和上一批单子分不清，拆行也就白拆了。
  check(
    'CSV 的 操作时间 带秒',
    /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(csvText.split('\r\n')[1] ?? ''),
    (csvText.split('\r\n')[1] ?? '').slice(0, 40),
  );

  // ---------------------------------------------------------------- 出入库记录 = 一台机器一行
  {
    const sns3 = ['E2EX1', 'E2EX2', 'E2EX3'];
    const made = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId,
      lines: [{ productId, qty: 3, unitCostCents: 123400, snList: sns3 }],
    });
    const confirmed = await call(`/inbound/${made.data?.id}/confirm`, 'POST');
    check('拆行验证用的三台入库单已确认', confirmed.data?.status === 'CONFIRMED', JSON.stringify(confirmed.data?.status));

    const one = await call(`/history?q=${encodeURIComponent(made.data?.orderNo ?? '')}&pageSize=50`);
    const items = one.data?.items ?? [];
    check('一张三台的单在出入库记录里是三行（不再是一行三台）', items.length === 3, `得到 ${items.length} 行`);
    check(
      '每行只有一台机器：要么带 sn 且 qty=1，要么是"没落号"的桩单行',
      items.every((r) => (r.sn ? r.qty === 1 : r.sn === null)),
      JSON.stringify(items.map((r) => [r.sn, r.qty])),
    );
    check(
      '同单各行的 snIndex 是 1..n 且 snCount 一致',
      items.map((r) => r.snIndex).join(',') === '1,2,3' && items.every((r) => r.snCount === 3),
      JSON.stringify(items.map((r) => [r.snIndex, r.snCount])),
    );
    const times = [...new Set(items.map((r) => String(r.confirmedAt ?? r.createdAt)))];
    check('同单三行的操作时刻是同一个（拆行到同一秒）', times.length === 1, JSON.stringify(times));
    check(
      '每行带的是这一台的金额，不是整单合计',
      items.every((r) => r.amountCents === 123400),
      JSON.stringify(items.map((r) => r.amountCents)),
    );
    check(
      '行键 id 不等于单据 id（详情/作废要走 orderId）',
      items.every((r) => r.id !== r.orderId && r.id.startsWith(`${r.orderId}#`)),
      JSON.stringify(items[0] && [items[0].id, items[0].orderId]),
    );
    const byOrder = await call(`/inbound/${items[0]?.orderId}`);
    check('orderId 取得出原单据（界面"详情"就是走它）', byOrder.status === 200 && byOrder.data?.orderNo === made.data?.orderNo, String(byOrder.status));
    check('total 是行数口径（≥ 本页机器数，且不等于单据数）', one.data.total === 3, String(one.data.total));

    // 无号单据（对接方绕过接口直写、老库）必须仍然占一行，且 total 不因为它撒谎
    const { PrismaClient: PCStub } = await import('@prisma/client');
    const raw = new PCStub();
    const stubNo = 'E2ESTUB0001';
    await raw.inboundOrder.create({
      data: { orderNo: stubNo, type: 'OTHER', status: 'CONFIRMED', warehouseId, bizDate: new Date(), confirmedAt: new Date(), totalQty: 5, totalAmountCents: 9900 },
    });
    const stub = await call(`/history?q=${stubNo}`);
    check('无序列号的单据仍占一行（不能从记录里消失）', (stub.data?.items ?? []).length === 1, JSON.stringify(stub.data?.total));
    check(
      '无号行的 sn 为空、数量取单据声明的台数',
      stub.data?.items?.[0]?.sn === null && stub.data?.items?.[0]?.qty === 5,
      JSON.stringify(stub.data?.items?.[0] && [stub.data.items[0].sn, stub.data.items[0].qty]),
    );
    check('无号单也算进 total（计数缓存被行数据纠正）', stub.data?.total >= 1, String(stub.data?.total));
    await raw.inboundOrder.deleteMany({ where: { orderNo: stubNo } });
    await raw.$disconnect();

    await call(`/inbound/${made.data?.id}/cancel`, 'POST');
    const afterCancel = await call(`/history?q=${encodeURIComponent(made.data?.orderNo)}&pageSize=50`);
    check(
      '作废后仍是三行、状态一起变已作废（整单作废，不是逐台）',
      (afterCancel.data?.items ?? []).length === 3 && afterCancel.data.items.every((r) => r.status === 'CANCELLED'),
      JSON.stringify((afterCancel.data?.items ?? []).map((r) => r.status)),
    );
  }

  const movesXlsx = await fetchFile('/history/moves/export.xlsx');
  check('库位移动也能导出 Excel', movesXlsx.status === 200 && movesXlsx.buf[0] === 0x50, String(movesXlsx.status));

  // ---------------------------------------------------------------- 待还清单导出（新加的服务端端点）
  {
    const loansList = await call('/loans?pageSize=500');
    const loanTotal = loansList.data?.total ?? 0;
    const lx = await fetchFile('/loans/export.xlsx');
    check('待还清单可导出 Excel', lx.status === 200 && lx.buf[0] === 0x50 && lx.buf[1] === 0x4b, String(lx.status));
    check('Excel 导出条数与列表一致', Number(lx.rows) === loanTotal, `导出 ${lx.rows}，列表 ${loanTotal}`);

    const lc = await fetchFile('/loans/export');
    const text = lc.buf.toString('utf8');
    check('待还清单可导出 CSV', lc.status === 200 && text.charCodeAt(0) === 0xfeff, String(lc.status));
    check(
      'CSV 表头是 15 列（配置列走 specLine，和界面一致）',
      text.split('\r\n')[0].replace('﻿', '') ===
        '序列号,类型,库存状态,型号,配置,到期情况,逾期天数,借出日期,应还日期,借给,联系电话,原出库单号,借出仓库,成本(元),备注',
      text.split('\r\n')[0],
    );
    check('CSV 条数与列表一致', Number(lc.rows) === loanTotal, `导出 ${lc.rows}，列表 ${loanTotal}`);

    // 筛选必须一起带过去：导出走的是同一份 buildLoanRows，漏传就是"界面筛了、导出全量"
    if (loanTotal > 0) {
      const one = loansList.data.items[0];
      const fq = await call(`/loans?q=${encodeURIComponent(one.sn)}&pageSize=500`);
      const fe = await fetchFile(`/loans/export?q=${encodeURIComponent(one.sn)}`);
      check('按关键词筛选后导出条数同步收窄', Number(fe.rows) === (fq.data?.total ?? -1), `导出 ${fe.rows}，列表 ${fq.data?.total}`);
      check('筛选导出的内容确实是那台机器', fe.buf.toString('utf8').includes(one.sn), one.sn);
    }
  }

  // ---- 记账时间 bookedAt（取代原来"间隔超 36 小时算补录"的猜测）
  // 上面那张粘贴入库单业务日期是 2026-11-20、今天是 11-27，所以账必须记在业务日期那天
  const pastOrder = (novOrder.data?.items ?? []).find((i) => i.sn === quickSn);
  check('历史记录带出 bookedAt', !!pastOrder?.bookedAt, JSON.stringify(pastOrder?.bookedAt));
  const pastBooked = pastOrder?.bookedAt ? new Date(pastOrder.bookedAt) : null;
  check(
    '补录单的记账时间落在业务日期那天，不是今天',
    !!pastBooked &&
      // 同上：业务日期是本地日历天概念，用 getUTC* 会在 UTC+8 下少一天
      pastBooked.getFullYear() === 2026 &&
      pastBooked.getMonth() === 10 &&
      pastBooked.getDate() === 20,
    JSON.stringify({ bookedAt: pastOrder?.bookedAt, bizDate: pastOrder?.bizDate }),
  );
  // 单据的 bookedAt 必须就是该单流水的 occurredAt，否则"撤销时复用 bookedAt"这个前提是假的
  const pastLedger = await call(`/stock/ledger?bizNo=${encodeURIComponent(pastOrder?.orderNo ?? '')}&pageSize=50`);
  const ledgerTimes = [...new Set((pastLedger.data?.items ?? []).map((l) => new Date(l.occurredAt).getTime()))];
  check(
    '该单全部流水与 bookedAt 同一时刻',
    ledgerTimes.length === 1 && ledgerTimes[0] === new Date(pastOrder.bookedAt).getTime(),
    JSON.stringify({ ledgerTimes, bookedAt: pastOrder?.bookedAt, rows: pastLedger.data?.total }),
  );

  // ---- 出入库记录的默认顺序 = 这笔业务什么时候做的（刚做的在最上面）
  // 以前按单据上的业务日期排：今天补录一张三个月前的单，它会掉到几百页之后，
  // 而这一页恰恰是"我刚才那笔做了没有"的核对入口。业务日期仍然是第一列，只是不再当排序键。
  {
    // 一台一行之后"前 30 行"不再等于"前 30 张单"（30 行可能只覆盖十几张单），
    // 所以判据按**它前面有几张单**算：这条断言防的是"按业务日期排序"，
    // 那样这张三个月前的单会掉到几百张单之后，而不是掉到第 31 行。
    const wide = (await call('/history?page=1&pageSize=200')).data?.items ?? [];
    const firstPage = wide.slice(0, 30);
    const at = wide.findIndex((x) => x.orderNo === pastOrder?.orderNo);
    const ordersBefore = new Set(wide.slice(0, Math.max(at, 0)).map((x) => x.orderNo)).size;
    check(
      '刚补录确认的那张单在最前面几十张单之内（排序键不是单据上的业务日期）',
      // 阈值从 30 放宽到 60：这条要区分的是"按操作时间排"与"按业务日期排"，
      // 后者会让这张三个月前的单掉到 200 行之外（这里一次取 200 行）。
      // 卡在 30 上时，任何一条用例多建一张单都会让它假红 —— 2026-12-22 就红过一次
      !!pastOrder?.orderNo && at >= 0 && ordersBefore < 60,
      JSON.stringify({ want: pastOrder?.orderNo, bizDate: pastOrder?.bizDate, 行位置: at, 排在它之前的单数: ordersBefore, 取到的行数: wide.length }),
    );
    const opTimes = firstPage.map((x) => new Date(x.confirmedAt ?? x.createdAt).getTime());
    check(
      '第一页确实按操作时间从最近到最远',
      opTimes.length > 5 && opTimes.every((t, i) => i === 0 || opTimes[i - 1] >= t),
      JSON.stringify(opTimes.slice(0, 5)),
    );

    // 同一秒批量导入的那一整块，仍然要按业务日期排（README 里"业务日期才是你要看的时间"
    // 这句话就是为这种数据写的，改排序键不能把它弄丢）
    const { PrismaClient: PCtb } = await import('@prisma/client');
    const pxb2 = new PCtb();
    const sameSecond = new Date('2026-11-20T03:04:05.000Z');
    const tbOrderNos = ['2026-01-01', '2026-09-09', '2026-05-05'].map((d, i) => `E2ETB${i}${d.replace(/-/g, '')}`);
    for (const [i, biz] of ['2026-01-01', '2026-09-09', '2026-05-05'].entries()) {
      await pxb2.inboundOrder.create({
        data: {
          orderNo: tbOrderNos[i],
          type: 'OTHER',
          status: 'CONFIRMED',
          warehouseId,
          bizDate: new Date(biz),
          confirmedAt: sameSecond,
          createdAt: sameSecond,
          totalQty: 0,
          totalAmountCents: 0,
        },
      });
    }
    const tbRows = (await call(`/history?q=E2ETB&pageSize=10`)).data?.items ?? [];
    check(
      '同一秒导入的那一块按业务日期倒序',
      tbRows.map((r) => r.orderNo).join(',') === ['E2ETB120260909', 'E2ETB220260505', 'E2ETB020260101'].join(','),
      JSON.stringify(tbRows.map((r) => `${r.orderNo}/${String(r.bizDate).slice(0, 10)}`)),
    );
    await pxb2.inboundOrder.deleteMany({ where: { orderNo: { in: tbOrderNos } } });
  }

  // 当天作业：记账时间应≈确认那一刻，不能被抹成 00:00（否则看不到"刚才几点动的"）
  const bkSn = `E2EBK${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const bkOrder = await call('/inbound', 'POST', {
    warehouseId,
    locationId,
    lines: [{ productId, qty: 1, unitCostCents: 1, snList: [bkSn] }],
  });
  await call(`/inbound/${bkOrder.data?.id}/confirm`, 'POST');
  // 详情接口是订单对象平铺返回（见 routes/inbound.ts 的 ...order），bookedAt 直接在顶层
  const bk = (await call(`/inbound/${bkOrder.data?.id}`)).data;
  check(
    '当天作业的 bookedAt ≈ confirmedAt（不是 00:00）',
    !!bk?.bookedAt && !!bk?.confirmedAt && Math.abs(new Date(bk.bookedAt) - new Date(bk.confirmedAt)) < 60_000,
    JSON.stringify({ bookedAt: bk?.bookedAt, confirmedAt: bk?.confirmedAt }),
  );
  // 撤销后：冲销腿复用同一个 bookedAt，作废单在那一天的净额仍然是零
  await call(`/inbound/${bkOrder.data?.id}/cancel`, 'POST');
  const bkLedger = await call(`/stock/ledger?bizNo=${encodeURIComponent(bk?.orderNo ?? '')}&pageSize=50`);
  const bkTimes = [...new Set((bkLedger.data?.items ?? []).map((l) => new Date(l.occurredAt).getTime()))];
  check(
    '撤销的冲销腿记在被冲那一笔的时间上（撤销不产生"今天"的流水）',
    bkTimes.length === 1 && bkTimes[0] === new Date(bk?.bookedAt ?? 0).getTime(),
    JSON.stringify(bkTimes),
  );

  // ---- 单据中心的时间线：撤销那条得排得对，而且要看得懂为什么这么排
  // 冲销腿的 occurredAt 故意等于被冲那一笔（作废单在任何时间口径净额才都为零），
  // 于是界面拿到的是两条**同一刻**的记录：谁在上完全取决于数据库碰巧怎么返回。
  // 修法是带上每笔真正写入的那一刻（recordedAt）：排序有确定的次键，界面上也能显示"实际操作"。
  {
    const bkTl = (await call(`/stock/serial/${bkSn}`)).data?.timeline ?? [];
    const fwd = bkTl.find((t) => t.bizType === 'PURCHASE_IN');
    const rev = bkTl.find((t) => t.bizType === 'REVERSE_IN');
    check('履历每条都带得出真实写入时刻 recordedAt', bkTl.length >= 2 && bkTl.every((t) => !!t.recordedAt), JSON.stringify(Object.keys(bkTl[0] ?? {})));
    check('撤销确实和被冲那一笔记在同一个记账时刻', !!fwd && !!rev && fwd.at === rev.at, JSON.stringify({ fwd: fwd?.at, rev: rev?.at }));
    const ordered = [...bkTl].sort(
      (a, b) =>
        new Date(b.at).getTime() - new Date(a.at).getTime() ||
        new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime(),
    );
    check(
      '同一记账时刻下，撤销那条按真实时刻排在被冲那一笔之前',
      !!fwd && !!rev && ordered.findIndex((x) => x.bizType === 'REVERSE_IN') < ordered.findIndex((x) => x.bizType === 'PURCHASE_IN'),
      JSON.stringify(ordered.map((x) => x.bizType)),
    );
  }


  // ---------------------------------------------------------------- 脏 extra 不能让读接口 500
  // OutboundOrder.extra 是字符串列，历史/脚本写坏过的行是真实存在的。
  // 以前 GET /outbound/:id 直接 JSON.parse 它 —— 一条脏数据就让这张单"点开就报错"。
  {
    const { PrismaClient } = await import('@prisma/client');
    const px = new PrismaClient();
    // 调拨需要两个仓库，压测/演示库里只有一个，现场建一个（结尾会删）
    const wh2 = await call('/warehouses', 'POST', { code: 'E2EBK2', name: 'E2E 调拨目标仓' });
    const whs = (await call('/warehouses')).data ?? [];
    const free = (await call('/stock/serials?status=IN_STOCK&pageSize=20')).data?.items ?? [];
    const pickSerial = free[0];
    const srcWh = pickSerial?.warehouse?.id ?? whs[0]?.id;
    const dstWh2 = whs.find((w) => w.id !== srcWh)?.id ?? wh2.data?.id;
    const tr = await call('/outbound', 'POST', {
      type: 'TRANSFER',
      warehouseId: srcWh,
      targetWarehouseId: dstWh2,
      lines: [{ productId: pickSerial?.productId ?? productId, qty: 1, unitPriceCents: 0, snList: [pickSerial?.sn ?? SN2] }],
    });
    if (tr.status === 200 && tr.data?.id) {
      await px.outboundOrder.update({ where: { id: tr.data.id }, data: { extra: '{坏掉的 JSON' } });
      const read = await call(`/outbound/${tr.data.id}`);
      check('extra 是坏 JSON 时读接口仍返回 200（不再 500）', read.status === 200, JSON.stringify(read.data?.message ?? read.status));
      check(
        '坏 extra 不能盖掉列里的目标仓（列才是权威）',
        read.data?.targetWarehouseId === dstWh2,
        JSON.stringify({ got: read.data?.targetWarehouseId, want: dstWh2 }),
      );
      // targetWarehouseId 已经有自己的列，extra 坏掉就不再能影响确认 ——
      // 这正是"业务事实不寄存在弱结构字段里"要买到的东西（改之前：坏 extra 让确认必失败）
      const cf = await call(`/outbound/${tr.data.id}/confirm`, 'POST');
      check(
        'extra 坏掉时确认仍然成功（目标仓读的是列，不是 JSON）',
        cf.status === 200,
        JSON.stringify({ status: cf.status, message: cf.data?.message }),
      );
      const cfDetail = (await call(`/outbound/${tr.data.id}`)).data;
      check('确认后详情仍报得出目标仓', !!cfDetail?.targetWarehouseId, JSON.stringify(cfDetail?.targetWarehouseId));
      await call(`/outbound/${tr.data.id}/cancel`, 'POST');
    } else {
      check('extra 是坏 JSON 时读接口仍返回 200（不再 500）', false, `调拨草稿没建起来：${JSON.stringify(tr.data?.message ?? tr.status)}`);
    }
    await px.$disconnect();
  }

  // ---------------------------------------------------------------- 业务事实必须落在自己的列上
  // targetWarehouseId 和 handler 以前塞在 extra 的 JSON 里，和 schema 顶部那条
  // "业务事实不寄存在弱结构字段里"自相矛盾。这一组断言盯的就是"别又塞回去"。
  {
    const { PrismaClient } = await import('@prisma/client');
    const px2 = new PrismaClient();
    const whs2 = (await call('/warehouses')).data ?? [];
    const free2 = (await call('/stock/serials?status=IN_STOCK&pageSize=5')).data?.items ?? [];
    const m = free2[0];
    const srcWh = m?.warehouse?.id ?? whs2[0]?.id;
    const dstWh = whs2.find((w) => w.id !== srcWh)?.id;
    const tr2 = await call('/outbound', 'POST', {
      type: 'TRANSFER',
      warehouseId: srcWh,
      targetWarehouseId: dstWh,
      lines: [{ productId: m?.productId ?? productId, qty: 1, unitPriceCents: 0, snList: [m?.sn ?? SN2] }],
    });
    const tr2detail = (await call(`/outbound/${tr2.data?.id}`)).data;
    check('调拨单详情返回目标仓', tr2detail?.targetWarehouseId === dstWh, JSON.stringify(tr2detail?.targetWarehouseId));
    const tr2row = await px2.outboundOrder.findUnique({ where: { id: tr2.data?.id }, select: { targetWarehouseId: true, extra: true } });
    check('目标仓存在自己的列里', tr2row?.targetWarehouseId === dstWh, JSON.stringify(tr2row));
    check(
      '目标仓不再塞进 extra',
      !tr2row?.extra || !readExtraish(tr2row.extra).targetWarehouseId,
      String(tr2row?.extra),
    );
    await call(`/outbound/${tr2.data?.id}/cancel`, 'POST');

    // /inbound/quick 的响应本来就不回显 handler（界面用的是表单里自己填的值），
    // 所以这里验的是**读取链路**：/stock/serials 带出来的 handler 必须来自那一列
    const hSn = `E2EHN${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const qh = await call('/inbound/quick', 'POST', {
      raw: `2026-11-25\tThinkPad X1 Carbon Gen 12\ti7-1365U\t核显\t16+512\t3999\t${hSn}\t测试入库人\t\t\t\t`,
      warehouseId,
      locationId,
    });
    check('粘贴入库建单成功', qh.status === 200, JSON.stringify(qh.data?.message ?? qh.status));
    const hSerial = (await call(`/stock/serials?q=${hSn}`)).data?.items?.[0];
    check('机器档案读得出的入库人来自新列', hSerial?.handler === '测试入库人', JSON.stringify(hSerial?.handler));
    const hRow = await px2.inboundOrder.findFirst({
      where: { lines: { some: { serials: { some: { sn: hSn } } } } },
      select: { handler: true, extra: true, orderNo: true },
    });
    check('入库人存在自己的列里', hRow?.handler === '测试入库人', JSON.stringify(hRow));
    check('入库人不再塞进 extra', !hRow?.extra || !readExtraish(hRow.extra).handler, String(hRow?.extra));
    await px2.$disconnect();
  }

  /** 只用于断言"没再塞回 JSON"：坏 JSON 当空对象 */
  function readExtraish(json) {
    try {
      return json ? JSON.parse(json) : {};
    } catch {
      return {};
    }
  }

  // ---------------------------------------------------------------- 在库机型统计导出
  const statsGroups = (await call('/stock/model-stats')).data?.groups ?? 0;

  const modelsXlsx = await fetchFile('/stock/model-stats/export.xlsx');
  check('机型统计可导出 Excel', modelsXlsx.status === 200, String(modelsXlsx.status));
  check('机型统计 Excel 是 zip', modelsXlsx.buf[0] === 0x50 && modelsXlsx.buf[1] === 0x4b, `${modelsXlsx.buf[0]},${modelsXlsx.buf[1]}`);
  check(
    '导出行数 = 配置数 + 合计行',
    Number(modelsXlsx.rows) === statsGroups + 1,
    `导出 ${modelsXlsx.rows}，配置 ${statsGroups}`,
  );

  const modelsCsv = (await fetchFile('/stock/model-stats/export?sort=asc')).buf.toString('utf8');
  check('机型统计可导出 CSV', modelsCsv.charCodeAt(0) === 0xfeff, String(modelsCsv.charCodeAt(0)));
  check('CSV 表头正确（不含品牌）', modelsCsv.includes('型号,CPU,显卡,在库数量'), modelsCsv.slice(1, 30));
  check('CSV 带合计行', modelsCsv.includes('合计'), '');

  // 导出必须跟着初步筛选走：否则"屏幕上筛完 3 行、导出来 200 行"，
  // 而用户拿导出当台账，差异不会报错，只会安静地错下去。
  // 统计与导出**连着取**：中间那些用例会改库存，隔了 200 个用例再比，
  // 差的就不是筛选逻辑而是两次取数之间的真实变动（第一版就是这样误红过 1 台）。
  const statsCpuNow = (await call(`/stock/model-stats?cpu=${encodeURIComponent(cpuShort)}`)).data;
  const filteredCsv = (await fetchFile(`/stock/model-stats/export?cpu=${encodeURIComponent(cpuShort)}`)).buf.toString('utf8');
  const filteredLines = filteredCsv.trim().split('\n').length;
  check(
    '导出跟随初步筛选（行数 = 筛选后配置数 + 表头 + 合计行）',
    filteredLines === (statsCpuNow?.items ?? []).length + 2,
    `导出 ${filteredLines} 行，筛选后 ${statsCpuNow?.items?.length} 组`,
  );
  const filteredTotalLine = filteredCsv.split('\n').find((l) => l.replace(/^\uFEFF/, '').startsWith('合计'));
  check(
    '筛选后的导出合计行等于筛选后的台数',
    (() => {
      if (!filteredTotalLine) return false;
      const cells = filteredTotalLine.split(',');
      // 合计行里「在库数量」是倒数第三格（后面是占比与成本），别按固定列号取
      return Number(cells[cells.length - 3]) === statsCpuNow?.totalQty;
    })(),
    `应为 ${statsCpuNow?.totalQty} 台，导出这一行：${JSON.stringify(filteredTotalLine)}`,
  );

  const modelsDetail = (await fetchFile('/stock/model-stats/export.xlsx?byRam=1&byDisk=1')).buf;
  check('细分后导出文件更大（多了内存/硬盘列）', modelsDetail.length > modelsXlsx.buf.length, `${modelsDetail.length} / ${modelsXlsx.buf.length}`);

  // ---------------------------------------------------------------- 权限与安全
  const noAuth = await fetch(`${BASE}/products`);
  check('未登录访问被拒绝', noAuth.status === 401);

  // X-Forwarded-For 伪造不生效：服务前面没有反向代理，req.ip 必须来自真实连接
  // （trustProxy 一旦打开，远程就能冒充 127.0.0.1 骗过"仅本机"守卫）
  await fetch(BASE + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
    body: JSON.stringify({ username: 'admin', password: 'wrong-on-purpose' }),
  });
  const aud = await call('/audit?action=LOGIN_FAILED&pageSize=1');
  const lastIp = String(aud.data?.items?.[0]?.ip ?? '');
  check(
    'X-Forwarded-For 不影响审计里的来源 IP',
    lastIp !== '203.0.113.9' && lastIp.includes('127'),
    lastIp,
  );

  // 声明了 JSON 却解析不了：必须直接 400，而不是吞成空对象报"请选择仓库"
  const badJson = await fetch(BASE + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{name: 这不是合法JSON',
  });
  const badJsonBody = await badJson.json().catch(() => null);
  check(
    '非法 JSON 请求体直接报 400',
    badJson.status === 400 && String(badJsonBody?.message ?? '').includes('不是合法 JSON'),
    JSON.stringify(badJsonBody),
  );

  // 查询串里同一个键出现两次：Fastify 默认解析会给出**数组**，
  // 而 12 个列表端点以前一律 `req.query as Record<string, string>` 裸用 —— 实测直接 500，
  // 用户看到的还是那句谁也看不懂的"服务器内部错误"。现在必须变成说得出原因的 400。
  for (const [label, p] of [
    ['库存列表', '/stock/serials?q=a&q=b'],
    ['往来单位', '/partners?q=x&q=y'],
    ['商品', '/products?q=a&q=b'],
    ['单据', '/inbound?refNo=1&refNo=2'],
    ['流水', '/stock/ledger?q=a&q=b'],
  ]) {
    const r = await call(p, 'GET');
    check(
      `${label}：重复的查询参数报 400 并点名是哪个键（以前是 500）`,
      r.status === 400 && String(r.data?.message ?? '').includes('重复'),
      `${r.status} ${JSON.stringify(r.data?.message ?? '')}`,
    );
  }
  // 反过来也要成立：正常单次查询不能被误伤
  const single = await call('/stock/serials?q=C02&pageSize=5', 'GET');
  check('单次查询参数照常工作（新校验没有误伤）', single.status === 200, `${single.status} ${JSON.stringify(single.data?.message ?? '')}`);

  // ---------------------------------------------------------------- 本轮契约修复的回锁
  {
    const snA = `E2EC${Date.now().toString(36).toUpperCase()}`;
    const draft = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId,
      lines: [{ productId, qty: 1, unitCostCents: 100000, snList: [snA] }],
    });
    check(
      '建单响应的明细带 sns（以前只有 GET /:id 有，界面建完单看不到号、要再查一次）',
      Array.isArray(draft.data?.lines?.[0]?.sns) && draft.data.lines[0].sns.includes(snA),
      JSON.stringify(draft.data?.lines?.[0]?.sns ?? null),
    );
    if (draft.data?.id) await call(`/inbound/${draft.data.id}/cancel`, 'POST');

    // 造一台真在库的机器（走 /quick：建单 + 确认同一个事务）
    const raw = ['2026-11-28', 'E2E 契约机型', 'i7-1365U', '', '16+512', '6000', snA, '', '', '', ''].join('\t');
    const quick = await call('/inbound/quick', 'POST', { raw, warehouseId, locationId });
    check('/quick 粘贴入库成功（后面两条断言依赖这台机器）', quick.status === 200, JSON.stringify(quick.data?.message ?? quick.status));

    // 借出/退货的返回形状在上面的退货用例里已经钉住，这里只留"详情载荷"这一条
    const one = await call(`/stock/serial/${snA}`);
    const p = one.data?.product ?? one.data?.serial?.product;
    check(
      '单台详情的 product 与列表同字段集，不再整表外泄（specKey / active / remark 不该出现）',
      !!p && p.specKey === undefined && p.active === undefined && p.remark === undefined,
      JSON.stringify(Object.keys(p ?? {})),
    );

    const dupIds = await call('/stock/move-location', 'POST', { serialIds: [s1.id, s1.id], locationId });
    check(
      '重复传同一个机器 id 不再被误报成「部分机器不存在」（真实原因是去重后本来就只有一台）',
      !String(dupIds.data?.message ?? '').includes('部分机器不存在'),
      JSON.stringify(dupIds.data?.message ?? dupIds.status),
    );
  }

  // ---------------------------------------------------------------- 盘点：结束之后再扫必须被拒
  {
    const st = await call('/stocktakes', 'POST', { warehouseId, locationId, code: null });
    const stId = st.data?.id;
    if (stId) {
      await call(`/stocktakes/${stId}/scan`, 'POST', { sns: [s1?.sn ?? SN1] });
      await call(`/stocktakes/${stId}/finish`, 'POST');
      const after = await call(`/stocktakes/${stId}/scan`, 'POST', { sns: [s1?.sn ?? SN1] });
      check('已结束的盘点单不能再扫码（状态判据已移进事务）', after.status >= 400 && String(after.data?.message ?? '').includes('结束'), JSON.stringify(after.data?.message ?? after.status));
      await call(`/stocktakes/${stId}/cancel`, 'POST');
    } else {
      check('已结束的盘点单不能再扫码（状态判据已移进事务）', false, `建盘点单失败：${JSON.stringify(st.data?.message ?? st.status)}`);
    }
  }

  // ---------------------------------------------------------------- 批量入库（一次粘贴 → 一张单 N 台）
  {
    const bStamp = Date.now().toString(36).toUpperCase();
    const rowOf = (sn, model, price) =>
      ['2026-11-22', model, 'i7-1365U', '', '16+512', price, sn, '张三', '', '', '', '批量用例'].join('\t');
    const b1 = `E2EB${bStamp}1`;
    const b2 = `E2EB${bStamp}2`;
    const b3 = `E2EB${bStamp}3`;
    const bModelA = `E2E 批量甲 ${bStamp}`;
    const bModelB = `E2E 批量乙 ${bStamp}`;

    const batch = await call('/inbound/batch', 'POST', {
      raw: [rowOf(b1, bModelA, 3000), rowOf(b2, bModelA, 3200), rowOf(b3, bModelB, 500)].join('\n'),
      warehouseId,
      locationId,
      bizDate: '2026-11-22',
      handler: '张三',
    });
    check('批量入库：三行 → 一张单 3 台', batch.status === 200 && batch.data?.qty === 3, JSON.stringify(batch.data ?? batch.status));
    check(
      '批量入库：同型号但单价不同拆成不同明细（每台成本跟着机器走，不许挤成一行取同一个价）',
      batch.data?.lineCount === 3,
      String(batch.data?.lineCount),
    );
    check('批量入库：逐台回吐给界面打标签用', (batch.data?.serials ?? []).length === 3, String((batch.data?.serials ?? []).length));
    const bSerial = await call(`/stock/serials?sn=${b2}`);
    check('批量入库：机器真的落库了', bSerial.data?.items?.length === 1, JSON.stringify(bSerial.data?.total ?? bSerial.status));
    check(
      '批量入库：那台机器用的是它自己那一行的成本',
      bSerial.data?.items?.[0]?.costCents === 320000,
      String(bSerial.data?.items?.[0]?.costCents),
    );
    check('批量入库：入库人落在单据上（整批一个）', bSerial.data?.items?.[0]?.inboundOrderNo === batch.data?.orderNo, '');
    const bVerify = await call('/stock/verify');
    check('批量入库之后对账仍然干净', bVerify.data?.ok === true, JSON.stringify(bVerify.data?.issues ?? []).slice(0, 160));

    // 批内重复：同一台机器不能进同一张单两次
    const dupInBatch = await call('/inbound/batch', 'POST', {
      raw: [rowOf(`E2EB${bStamp}X`, bModelB, 1), rowOf(`E2EB${bStamp}X`, bModelB, 1)].join('\n'),
      warehouseId,
      locationId,
    });
    check(
      '批内序列号重复被拦，且报出行号',
      dupInBatch.status >= 400 && (dupInBatch.data?.data?.rows ?? []).some((r) => r.line === 2 && r.reason.includes('重复')),
      JSON.stringify(dupInBatch.data ?? dupInBatch.status).slice(0, 160),
    );

    // 与库里已有的机器重复：整批不入库
    const dupDb = await call('/inbound/batch', 'POST', {
      raw: [rowOf(`E2EB${bStamp}Y`, bModelB, 1), rowOf(b1, bModelB, 1)].join('\n'),
      warehouseId,
      locationId,
    });
    check(
      '与已入库的 SN 重复被拦，按行号点名第 2 行',
      dupDb.status >= 400 && (dupDb.data?.data?.rows ?? []).some((r) => r.line === 2 && r.sn === b1),
      JSON.stringify(dupDb.data ?? dupDb.status).slice(0, 200),
    );
    check(
      '一行错 = 整批不落库（第 1 行那台也不许进系统）',
      (await call(`/stock/serials?sn=E2EB${bStamp}Y`)).data?.total === 0,
      '第 1 行被写进去了',
    );

    // 缺列的行（只有两列）
    const shortRow = await call('/inbound/batch', 'POST', {
      raw: [`2026-11-22\t${bModelB}`, rowOf(`E2EB${bStamp}Z`, bModelB, 1)].join('\n'),
      warehouseId,
      locationId,
    });
    check(
      '列数不够的行被拦下并说明原因',
      shortRow.status >= 400 && (shortRow.data?.data?.rows ?? []).some((r) => r.line === 1),
      JSON.stringify(shortRow.data ?? shortRow.status).slice(0, 160),
    );

    // 超过一次上限
    const manyRows = Array.from({ length: 501 }, (_, i) => rowOf(`E2EM${bStamp}${i}`, bModelB, 1)).join('\n');
    const tooMany = await call('/inbound/batch', 'POST', { raw: manyRows, warehouseId, locationId });
    check(
      '一次超过 500 台被拒并说清上限',
      tooMany.status >= 400 && String(tooMany.data?.message ?? '').includes('500'),
      JSON.stringify(tooMany.data ?? tooMany.status).slice(0, 120),
    );
    check('超限那一批一台都没入（按前缀查不到任何一台）', (await call(`/stock/serials?q=E2EM${bStamp}`)).data?.total === 0, '');

    // 撤销这张批量单：三台都转 VOIDED 档案、在库口径里消失
    const bOrder = await call(`/inbound?q=${encodeURIComponent(batch.data?.orderNo ?? '')}`);
    const bOrderId = bOrder.data?.items?.[0]?.id;
    const bBefore = (await call(`/stock/serials?q=E2EB${bStamp}`)).data?.total ?? -1;
    const bCancel = await call(`/inbound/${bOrderId}/cancel`, 'POST');
    check('批量单可以整单撤销', bCancel.status === 200, String(bCancel.status));
    const bAfter = (await call(`/stock/serials?q=E2EB${bStamp}`)).data?.total ?? -1;
    check('撤销之后这三台都不在库里了', bBefore - bAfter === 3, `${bBefore} → ${bAfter}`);
    // `/stock/serials` 不传 status 时**排除 VOIDED**（接口清单第 152 行），所以要显式点名
    const bVoid = await call(`/stock/serials?sn=${b3}&status=VOIDED`);
    check('撤销不删档案：那台机器转成 VOIDED 而不是消失', bVoid.data?.items?.[0]?.status === 'VOIDED', String(bVoid.data?.items?.[0]?.status));

    // 底线 4 的另一半：**留着档案就是为了能重新入库**。后端一直允许（`existing.status !== 'VOIDED'`
    // 才报重复），但 2026-12-22 他实测"作废之后入不进来" —— 拦人的是入库页那句
    // `disabled={!!dupHit?.found}`。这条断言当时不存在，所以界面拦死也没有任何判据红过。
    const reIn = await call('/inbound/quick', 'POST', {
      sn: b3, model: bModelB, cpu: 'i7-13650', gpu: '4060', ram: '16G', disk: '512G',
      costYuan: 5200, warehouseId, locationId,
    });
    check('作废过的机器可以重新采购入库（VOIDED 复活）', reIn.status === 200, JSON.stringify(reIn.data ?? reIn.status).slice(0, 160));
    const reState = await call(`/stock/serials?sn=${b3}`);
    check(
      '复活之后回到在库、库位也落上了',
      reState.data?.items?.[0]?.status === 'IN_STOCK' && reState.data?.items?.[0]?.location?.id === locationId,
      JSON.stringify({ st: reState.data?.items?.[0]?.status, loc: reState.data?.items?.[0]?.location?.code }),
    );
    const reVerify = await call('/stock/verify');
    check('复活这一台之后对账仍然干净', reVerify.data?.ok === true, JSON.stringify(reVerify.data?.issues ?? []).slice(0, 160));
    // 清场：撤掉这张新单，档案回到 VOIDED（前面的断言已经验过 VOIDED 的存在性）
    if (reIn.data?.orderId) await call(`/inbound/${reIn.data.orderId}/cancel`, 'POST');
  }

  // ---------------------------------------------------------------- 大屏的出入库台数不能把作废单算进去
  // 2026-12-21 他实机报的：折线图上的入库数/出库数不是实际值，作废数据被算了进去。
  // 机制：撤销写的是**同 bizNo 的反向腿**（direction OUT、qty -1），而趋势 SQL 里
  // 出库 = SUM(-qty)，于是那条冲销腿被算成"+1 台出库"；一张作废单还会同时进入
  // inOrders 与 outOrders。净额没受影响（所以余额与对账一直是对的），坏的是"台数"。
  {
    const gScreen = async () => {
      const d = (await call('/stock/screen')).data;
      const t = (d?.trend ?? []).at(-1) ?? {};
      return { inQty: t.inQty ?? -1, outQty: t.outQty ?? -1, inOrders: t.inOrders ?? -1, outOrders: t.outOrders ?? -1 };
    };
    const gStats = async () => {
      const arr = (await call('/stock/stats?days=7')).data ?? [];
      const today = arr.at(-1) ?? {};
      return { in: today.in ?? -1, out: today.out ?? -1 };
    };
    const s0 = await gScreen();
    const t0 = await gStats();
    const snC = `E2ECXL${Date.now().toString(36).toUpperCase()}`;
    const mk = await call('/inbound/quick', 'POST', {
      raw: [localToday(), 'E2E 作废计数检查', 'i5', '', '8+256', '1000', snC, '张三', '', '', '', '作废计数'].join('\t'),
      warehouseId,
      locationId,
    });
    const s1 = await gScreen();
    const t1 = await gStats();
    check('入库一台后，大屏趋势与统计同步 +1', s1.inQty === s0.inQty + 1 && t1.in === t0.in + 1,
      `趋势 ${s0.inQty}→${s1.inQty} / 统计 ${t0.in}→${t1.in}`);
    const cx = await call(`/inbound/${mk.data?.orderId}/cancel`, 'POST');
    const s2 = await gScreen();
    const t2 = await gStats();
    check('作废之后大屏趋势回到原值（入库数不虚增）', cx.status === 200 && s2.inQty === s0.inQty,
      `${s0.inQty} → ${s1.inQty} → ${s2.inQty}`);
    check('作废的那台**不算出库**（反向冲销腿不得计入出库台数）', s2.outQty === s0.outQty,
      `${s0.outQty} → ${s2.outQty}`);
    check('作废单不计入入库单数也不计入出库单数', s2.inOrders === s0.inOrders && s2.outOrders === s0.outOrders,
      `in ${s0.inOrders}→${s2.inOrders} / out ${s0.outOrders}→${s2.outOrders}`);
    check('作废之后统计接口也回到原值', t2.in === t0.in && t2.out === t0.out,
      `统计 ${t0.in}/${t0.out} → ${t1.in}/${t1.out} → ${t2.in}/${t2.out}`);
    check('大屏趋势与统计两个接口口径一致（同一天的入库台数相等）', s2.inQty === t2.in,
      `趋势 ${s2.inQty} vs 统计 ${t2.in}`);

    // 同一件事在**「最近出入库」那张列表**上的形状（2026-12-21 他报的第二条同类问题）：
    // 撤回一张入库单，列表里就多出一条「出库」，因为撤销写的反向腿带着 direction=OUT。
    // 修法是 `?business=1`：① 排掉撤销腿与换绑那对账目腿，② 排掉作废单的原始腿。
    const cxNo = mk.data?.orderNo ?? '';
    const lgAll = await call(`/stock/ledger?bizNo=${encodeURIComponent(cxNo)}&pageSize=50`);
    const lgBiz = await call(`/stock/ledger?bizNo=${encodeURIComponent(cxNo)}&pageSize=50&business=1`);
    const legsOf = (d) => (d?.items ?? []).map((r) => `${r.bizType}:${r.direction}`);
    check('流水页仍看得见撤销的反向腿（作废是冲销不是删行，底线 3）',
      legsOf(lgAll.data).some((x) => x.startsWith('REVERSE_')), legsOf(lgAll).join(' / ') || '一条都没有');
    check('business=1 把这张作废单的腿整条摘掉（反向腿与原始腿都不留）',
      lgBiz.status === 200 && (lgBiz.data?.items ?? []).length === 0,
      `还剩 ${JSON.stringify(legsOf(lgBiz.data))}`);
    const lgTop = await call('/stock/ledger?pageSize=200&business=1');
    const leaked = (lgTop.data?.items ?? []).filter((r) => ['REVERSE_IN', 'REVERSE_OUT', 'RESPEC_IN', 'RESPEC_OUT'].includes(r.bizType));
    check('business=1 的返回里没有任何冲销/换绑腿', leaked.length === 0,
      leaked.map((r) => `${r.bizType}:${r.direction}`).slice(0, 4).join(' / ') || '干净');
    check('business=1 不影响分页字段（total 仍是这条查询条件下的流水条数）',
      Number.isInteger(lgTop.data?.total) && lgTop.data.total >= 0, `total=${lgTop.data?.total}`);
  }

  // ---------------------------------------------------------------- 未归位入库：默认必须选库位
  {
    const nStamp = Date.now().toString(36).toUpperCase().slice(-5);
    const nRow = (sn) => [localToday(), 'E2E 未归位检查', 'i5', '', '8+256', '1000', sn, '张三', '', '', '', '未归位'].join('\t');
    const unassigned0 = (await call('/stock/screen')).data?.totals?.unassigned ?? 0;

    const noLoc = await call('/inbound/quick', 'POST', { raw: nRow(`NOL${nStamp}A`), warehouseId });
    check('不选库位也不声明 → 拒绝，并说清怎么放开', expectFail(noLoc, '请选择库位'), JSON.stringify(noLoc.data ?? noLoc.status).slice(0, 120));

    const declared = await call('/inbound/quick', 'POST', { raw: nRow(`NOL${nStamp}B`), warehouseId, allowNoLocation: true });
    check('声明 allowNoLocation 才允许未归位入库', declared.status === 200 && declared.data?.location === null,
      JSON.stringify(declared.data?.location ?? declared.data ?? declared.status).slice(0, 120));
    const nSerial = (await call(`/stock/serials?sn=NOL${nStamp}B`)).data?.items?.[0];
    check('未归位的机器确实没有库位、但状态是在库', nSerial && !nSerial.location, JSON.stringify(nSerial?.location ?? null));
    const unassigned1 = (await call('/stock/screen')).data?.totals?.unassigned ?? 0;
    check('大屏「未归位」计数跟着 +1', unassigned1 === unassigned0 + 1, `${unassigned0} → ${unassigned1}`);

    const batchNoLoc = await call('/inbound/batch', 'POST', {
      raw: [nRow(`NOL${nStamp}C`), nRow(`NOL${nStamp}D`)].join('\n'),
      warehouseId,
    });
    check('批量同样：不声明就拒绝', expectFail(batchNoLoc, '请选择库位'), JSON.stringify(batchNoLoc.data ?? batchNoLoc.status).slice(0, 120));
    const batchOk = await call('/inbound/batch', 'POST', {
      raw: [nRow(`NOL${nStamp}C`), nRow(`NOL${nStamp}D`)].join('\n'),
      warehouseId,
      allowNoLocation: true,
    });
    check('批量声明后可以整批未归位', batchOk.status === 200 && batchOk.data?.qty === 2,
      JSON.stringify(batchOk.data ?? batchOk.status).slice(0, 160));
    const vN = await call('/stock/verify');
    check('未归位入库之后对账仍然干净', vN.data?.ok === true, JSON.stringify(vN.data?.issues ?? []).slice(0, 160));

    // 收尾：把这几台撤掉，别留未归位机器影响后面的台数断言
    for (const orderNo of [declared.data?.orderNo, batchOk.data?.orderNo].filter(Boolean)) {
      const o = (await call(`/inbound?q=${encodeURIComponent(orderNo)}`)).data?.items?.[0];
      if (o) await call(`/inbound/${o.id}/cancel`, 'POST');
    }
  }

  // ---------------------------------------------------------------- 大批量入库确认（P1-24 的判据缺口）
  // 入库确认以前是"每台 findUnique + 每台 update/create + 每台 bumpBalance"，
  // 而 8000 台那条用例的注释自述"盯的是出库那一侧"—— 入库这半边**一条断言都没有**。
  // 这条同时盯两件事：往返是否真的批量化（用时），以及批量化之后账还对不对。
  {
    const N = 2000;
    const { PrismaClient: PCIn } = await import('@prisma/client');
    const pin = new PCIn();
    let prodId = null;
    let locId = null;
    let orderId = null;
    try {
      const whIn = ((await call('/warehouses')).data ?? [])[0];
      const skuIn = `E2EBIN${Date.now().toString(36).toUpperCase()}`;
      const prodIn = await pin.product.create({ data: { name: 'E2E 批量入库台', sku: skuIn, specKey: `BIN-${Date.now()}` } });
      prodId = prodIn.id;
      const locIn = await pin.location.create({ data: { code: `BI${skuIn.slice(-6)}`, name: '批量入库用例专用', warehouseId: whIn.id } });
      locId = locIn.id;
      const orderIn = await pin.inboundOrder.create({
        data: { orderNo: `BINK-${skuIn}`, type: 'PURCHASE', status: 'DRAFT', warehouseId: whIn.id, locationId: locIn.id, totalQty: N },
      });
      orderId = orderIn.id;
      const lineIn = await pin.inboundLine.create({ data: { orderId: orderIn.id, productId: prodIn.id, qty: N, unitCostCents: 1234 } });
      await pin.inboundSerial.createMany({
        data: Array.from({ length: N }, (_, i) => {
          const sn = `${skuIn}-${String(i).padStart(5, '0')}`;
          return { lineId: lineIn.id, sn, heldSn: sn };
        }),
      });

      const t0 = Date.now();
      const okConf = await call(`/inbound/${orderIn.id}/confirm`, 'POST');
      const ms = Date.now() - t0;
      check(`${N} 台一次确认入库成功`, okConf.status === 200, `${okConf.status} ${JSON.stringify(okConf.data?.message ?? '')}`);
      // 阈值怎么定的：旧写法实测逐件 8000 台 = 13.3 秒 → 2000 台约 3.3 秒；
      // 整批写之后应当在几百毫秒。取 3000ms：退回逐件写法一定会超，机器负载波动又不至于假红。
      check(`${N} 台确认入库已改成整批写（用时 < 3000ms）`, ms < 3000, `实际 ${ms}ms`);

      const balIn = await pin.stockBalance.findFirst({ where: { productId: prodIn.id, warehouseId: whIn.id } });
      check('批量入库后余额等于台数（聚合 bumpBalance 没漏加）', (balIn?.qty ?? -1) === N, `${balIn?.qty} vs ${N}`);
      const ledIn = await pin.stockLedger.count({ where: { bizNo: orderIn.orderNo } });
      check('每台一条流水，不多不少', ledIn === N, `${ledIn} 条`);
      const serIn = await pin.serialItem.count({ where: { productId: prodIn.id } });
      check('每台都建了档案', serIn === N, `${serIn} 台`);
      const withRemark = await pin.serialItem.count({ where: { productId: prodIn.id, costCents: 1234 } });
      check('每台带上明细成本', withRemark === N, `${withRemark} 台`);
      const v = await call('/stock/verify');
      check('批量入库之后对账仍然干净', v.data?.ok === true, JSON.stringify(v.data?.issues ?? []).slice(0, 160));

      // 整单撤销：既清场，也证明批量确认是可逆的（档案转 VOIDED，不删行）
      const cxIn = await call(`/inbound/${orderIn.id}/cancel`, 'POST');
      const voided = await pin.serialItem.count({ where: { productId: prodIn.id, status: 'VOIDED' } });
      check('整单撤销后每台转成作废档案而不是删掉', cxIn.status === 200 && voided === N, `${cxIn.status} / VOIDED ${voided}`);
    } finally {
      if (orderId) await pin.inboundOrder.delete({ where: { id: orderId } }).catch(() => undefined);
      if (locId) await pin.location.delete({ where: { id: locId } }).catch(() => undefined);
      if (prodId) {
        await pin.serialItem.deleteMany({ where: { productId: prodId } });
        await pin.stockLedger.deleteMany({ where: { productId: prodId } });
        await pin.stockBalance.deleteMany({ where: { productId: prodId } });
        await pin.product.delete({ where: { id: prodId } }).catch(() => undefined);
      }
      await pin.$disconnect();
    }
  }

  // LIMITS.orderSerials 护栏：API 建草稿以前对台数**完全没上限**（P1-24 的另一半）
  {
    const over = Array.from({ length: 10_001 }, (_, i) => `OVER${String(i).padStart(6, '0')}`);
    const whAny = ((await call('/warehouses')).data ?? [])[0];
    // 必须用**真实存在**的商品：`validateRefs` 跑在 `normalizeLines` 之前，
    // 拿假商品 id 会被"无效商品"先拒掉，那条断言就测不到护栏本身
    const realProd = (await call('/stock/serials?pageSize=1')).data?.items?.[0]?.productId;
    if (!realProd) throw new Error('拿不到真实商品 id，护栏用例没法测');
    const big = await call('/inbound', 'POST', {
      type: 'PURCHASE',
      warehouseId: whAny.id,
      lines: [{ productId: realProd, qty: over.length, unitCostCents: 1, snList: over }],
    });
    check('一张单据超过 1 万个序列号被 400 拒收并说清上限',
      big.status === 400 && String(big.data?.message ?? '').includes('10000'),
      `${big.status} ${JSON.stringify(big.data?.message ?? '').slice(0, 90)}`);
  }

  // ---------------------------------------------------------------- 专项盘点（按配置筛一批出来盘）
  {
    const sp = (await call('/stock/serials?pageSize=50')).data?.items ?? [];
    const inScope = sp.find((x) => x.product?.name && x.location);
    const outScope = sp.find((x) => x.product?.name && inScope && x.product.name !== inScope.product.name);
    if (!inScope || !outScope) {
      check('演示库里有两种以上机型可用于专项盘点', false, `实际 ${sp.length} 行`);
    } else {
      const modelName = inScope.product.name;
      const pv = await call(`/stocktakes/match-preview?warehouseId=${inScope.warehouseId ?? warehouseId}&model=${encodeURIComponent(modelName)}`);
      check('专项预览返回命中台数与库位分布', pv.status === 200 && pv.data?.qty > 0 && Array.isArray(pv.data?.locations),
        JSON.stringify(pv.data ?? pv.status).slice(0, 160));
      const locSum = (pv.data?.locations ?? []).reduce((a, l) => a + l.qty, 0) + (pv.data?.unassigned ?? 0);
      check('预览的库位台数加起来等于命中总数（否则分布表在骗人）', locSum === pv.data?.qty, `${locSum} vs ${pv.data?.qty}`);

      const stc = await call('/stocktakes', 'POST', {
        warehouseId: inScope.warehouseId ?? warehouseId,
        filter: { model: modelName },
      });
      check('按机型建专项盘点单', stc.status === 200 && stc.data?.filter?.model === modelName,
        JSON.stringify(stc.data?.filter ?? stc.data ?? stc.status).slice(0, 140));
      const spId = stc.data?.id;
      check('应盘台数与预览一致', stc.data?.expectedCount === pv.data?.qty, `${stc.data?.expectedCount} vs ${pv.data?.qty}`);
      const allExpected = (await call(`/stocktakes/${spId}`)).data?.items ?? [];
      check('应盘清单里每台都符合专项条件', allExpected.every((i) => i.productName === modelName),
        allExpected.filter((i) => i.productName !== modelName).map((i) => i.productName).slice(0, 3).join('/'));

      const scan = await call(`/stocktakes/${spId}/scan`, 'POST', { sns: [inScope.sn, outScope.sn] });
      check('符合专项的那台登记上了', scan.status === 200 && scan.data?.updated === 1, JSON.stringify(scan.data ?? scan.status).slice(0, 140));
      check('不符合的那台被拦下、不计入盘盈', (scan.data?.rejected ?? []).length === 1 && scan.data?.added === 0,
        JSON.stringify({ r: scan.data?.rejected, a: scan.data?.added }).slice(0, 180));
      check('拦下时说得出这台的实际配置', String(scan.data?.rejected?.[0]?.label ?? '').includes(outScope.product.name),
        String(scan.data?.rejected?.[0]?.label ?? ''));

      const det = await call(`/stocktakes/${spId}`);
      const hints = det.data?.locationHints;
      check('详情回吐专项条件', det.data?.filter?.model === modelName, JSON.stringify(det.data?.filter));
      check('盘点中的库位导航给出每格剩几台',
        !!hints && hints.locations.every((l) => typeof l.qty === 'number' && typeof l.scanned === 'number'),
        JSON.stringify(hints?.locations ?? []).slice(0, 160));
      const hintTotal = (hints?.locations ?? []).reduce((a, l) => a + l.qty, 0) + (hints?.unassigned ?? 0) + (hints?.unknown ?? 0);
      check('库位导航的台数加起来等于应盘数（漏一格就会少算）', hintTotal === det.data?.stat?.expected,
        `${hintTotal} vs ${det.data?.stat?.expected}`);
      const scannedLoc = (hints?.locations ?? []).find((l) => l.scanned > 0);
      check('已扫的那台让它所在库位的已盘数 +1', !!scannedLoc && scannedLoc.scanned === 1,
        JSON.stringify(scannedLoc ?? hints?.locations ?? []).slice(0, 120));

      await call(`/stocktakes/${spId}/cancel`, 'POST');
    }
  }

  // 配置组合查重：同「型号+CPU+显卡+内存+硬盘」不允许再建一个型号（库存会混，不能保存）
  const dupCfg = await call('/products', 'POST', { name: 'E2E 自动化测试机', brand: 'TEST2', costCents: 1 });
  check('相同配置组合不能重复建档', expectFail(dupCfg, '相同配置'), JSON.stringify(dupCfg.data?.message ?? dupCfg.status));

  // ---------------------------------------------------------------- 大批量一次出库：不能"人多就炸"
  // 2026-11-29 实测：盘点差异 8000 台点「按盘亏开其它出库」报"服务器内部错误"，
  // 135 台却能成 —— 数量决定炸不炸，是最难发现的那类问题。真因有两条叠在一起：
  //   1. POST /outbound 的建单+确认事务没传超时，Prisma 默认 5 秒，实测 5.09 秒整报 P2028；
  //   2. 确认里"每台一次查询 + 每台一次 UPDATE"，8000 台就是 16000 次往返。
  // 这条用例盯的是这两点别退回去：台数取 8000 是算过的 —— 旧写法在 5 秒线上，
  // 取 3000 台旧代码也能过（约 1.9 秒），那这条断言就是假的。
  {
    const BULK_N = 8000;
    const { PrismaClient: PCBulk } = await import('@prisma/client');
    const pxb = new PCBulk();
    const whBulk = ((await call('/warehouses')).data ?? [])[0];
    const skuBulk = `E2EBULK${Date.now().toString(36).toUpperCase()}`;
    const admin = await pxb.user.findFirst({ select: { id: true } });
    const prodBulk = await pxb.product.create({ data: { name: 'E2E 批量台', sku: skuBulk, specKey: `BULK-${Date.now()}` } });
    // 一个不限容的专用库位：撤销要把机器放回原库位，容量必须挡不住这条用例本身
    const locBulk = await pxb.location.create({ data: { code: `BULK${skuBulk.slice(-5)}`, name: '批量用例专用', warehouseId: whBulk.id, capacity: null } });
    const now = new Date();
    const bulkSns = Array.from({ length: BULK_N }, (_, i) => `${skuBulk}-${String(i).padStart(5, '0')}`);
    // 直接铺一份"和采购入库确认之后完全同形"的初始状态（机器 + 入库单 + 入库流水 + 余额）。
    // 为什么不走接口：8000 台逐台 /quick 要 8000 次请求，而这条用例要盯的是**出库**那一侧的
    // 往返次数与超时；初始状态只要自洽（对账 A/G 过得去），结论一样成立。
    await pxb.serialItem.createMany({
      data: bulkSns.map((sn) => ({
        sn,
        productId: prodBulk.id,
        warehouseId: whBulk.id,
        locationId: locBulk.id,
        status: 'IN_STOCK',
        inboundOrderNo: `BULKIN-${skuBulk}`,
        inboundAt: now,
      })),
    });
    const orderBulk = await pxb.inboundOrder.create({
      data: {
        orderNo: `BULKIN-${skuBulk}`,
        type: 'PURCHASE',
        status: 'CONFIRMED',
        warehouseId: whBulk.id,
        locationId: locBulk.id,
        bizDate: now,
        confirmedAt: now,
        bookedAt: now,
        operatorId: admin?.id,
        totalQty: BULK_N,
        totalAmountCents: 0,
        lines: { create: [{ productId: prodBulk.id, qty: BULK_N, unitCostCents: 0 }] },
      },
    });
    const lineBulk = await pxb.inboundLine.findFirstOrThrow({ where: { orderId: orderBulk.id } });
    await pxb.inboundSerial.createMany({ data: bulkSns.map((sn) => ({ lineId: lineBulk.id, sn, heldSn: null })) });
    const idsBySn = new Map((await pxb.serialItem.findMany({ where: { productId: prodBulk.id }, select: { id: true, sn: true } })).map((s) => [s.sn, s.id]));
    await pxb.stockLedger.createMany({
      data: bulkSns.map((sn) => ({
        productId: prodBulk.id,
        warehouseId: whBulk.id,
        locationId: locBulk.id,
        qty: 1,
        direction: 'IN',
        bizType: 'PURCHASE_IN',
        bizNo: orderBulk.orderNo,
        serialId: idsBySn.get(sn),
        operatorId: admin?.id,
        remark: '采购入库',
        occurredAt: now,
      })),
    });
    await pxb.stockBalance.create({ data: { productId: prodBulk.id, warehouseId: whBulk.id, qty: BULK_N } });

    const t0 = Date.now();
    const bulkOut = await call('/outbound', 'POST', {
      type: 'OTHER',
      warehouseId: whBulk.id,
      lines: [{ productId: prodBulk.id, qty: BULK_N, unitPriceCents: 0, snList: bulkSns }],
      confirm: true,
    });
    const bulkMs = Date.now() - t0;
    check(
      `一次出库 ${BULK_N} 台能成功（不再报"服务器内部错误"）`,
      bulkOut.status === 200 && !!bulkOut.data?.id,
      `${bulkMs}ms → ${JSON.stringify(bulkOut.data?.message ?? bulkOut.status)}`,
    );
    check('大批量确认不再走满 5 秒默认超时', bulkMs < 20_000, `用时 ${bulkMs}ms`);

    const bulkId = bulkOut.data?.id;
    const bulkLedger = await call(`/stock/ledger?bizNo=${encodeURIComponent(bulkOut.data?.orderNo ?? '')}&pageSize=1`);
    check('每台都写了一条流水（不是只记了个总数）', bulkLedger.data?.total === BULK_N, `实际 ${bulkLedger.data?.total}`);
    const bulkSold = await pxb.serialItem.count({ where: { productId: prodBulk.id, status: 'SOLD' } });
    const bulkLeft = await pxb.serialItem.count({ where: { productId: prodBulk.id, status: 'IN_STOCK' } });
    check('机器状态全部改成已售，一台不漏', bulkSold === BULK_N && bulkLeft === 0, `SOLD=${bulkSold} 剩余在库=${bulkLeft}`);
    check(
      '出库后机器不再挂着库位（出库即清位）',
      (await pxb.serialItem.count({ where: { productId: prodBulk.id, locationId: { not: null } } })) === 0,
    );
    const bulkBalance = async () =>
      (await pxb.stockBalance.findFirst({ where: { productId: prodBulk.id, warehouseId: whBulk.id } }))?.qty ?? -1;
    check('大批量出库后余额归零', (await bulkBalance()) === 0, `实际 ${await bulkBalance()}`);

    // 大批量撤销：这是"开错了要能退回去"的另一半。逐件 findFirst + 逐件容量核算
    // 在 8000 台上要跑掉 8 秒多（写队列是单写者，这 8 秒里所有人都在排队），
    // 所以这里既断言"能撤销"，也断言"机器真的回到了原来那一格"。
    const t1 = Date.now();
    const bulkCancel = await call(`/outbound/${bulkId}/cancel`, 'POST');
    check(
      `一次撤销 ${BULK_N} 台能成功`,
      bulkCancel.status === 200,
      `${Date.now() - t1}ms → ${JSON.stringify(bulkCancel.data?.message ?? bulkCancel.status)}`,
    );
    const backHome = await pxb.serialItem.count({ where: { productId: prodBulk.id, status: 'IN_STOCK', locationId: locBulk.id } });
    check('撤销后每台都回到了原来那一格', backHome === BULK_N, `实际 ${backHome}`);
    check('撤销后余额回到原值', (await bulkBalance()) === BULK_N, `实际 ${await bulkBalance()}`);
    const bulkVerify = await call(`/stock/verify?productId=${prodBulk.id}`);
    const bulkIssues = (bulkVerify.data?.issues ?? []).filter((i) => i.sku === skuBulk);
    check('大批量出库再撤销之后对账干净', bulkIssues.length === 0, JSON.stringify(bulkIssues.slice(0, 2)));

    // 收掉自己造的数据：后面还有断言，不能把 8000 台留在库里
    await pxb.stockLedger.deleteMany({ where: { productId: prodBulk.id } });
    await pxb.serialItem.deleteMany({ where: { productId: prodBulk.id } });
    await pxb.outboundSerial.deleteMany({ where: { line: { orderId: bulkId } } });
    await pxb.outboundLine.deleteMany({ where: { orderId: bulkId } });
    await pxb.outboundOrder.deleteMany({ where: { id: bulkId } });
    await pxb.inboundSerial.deleteMany({ where: { line: { orderId: orderBulk.id } } });
    await pxb.inboundLine.deleteMany({ where: { orderId: orderBulk.id } });
    await pxb.inboundOrder.deleteMany({ where: { id: orderBulk.id } });
    await pxb.stockBalance.deleteMany({ where: { productId: prodBulk.id } });
    await pxb.location.deleteMany({ where: { id: locBulk.id } });
    await pxb.product.deleteMany({ where: { id: prodBulk.id } });
    await pxb.$disconnect();
  }

  // ---------------------------------------------------------------- 大批量"归还类撤销"：1000 台是硬线
  // 2026-11-29 实测：撤销 2000 台的退货入库单**直接 500**（P2029），20 台却能成。
  // 真因不在台数，而在 `serialId: { in: [...] }` 和 `bizNo: { not: ... }` 写在同一条查询里 ——
  // Prisma 遇到否定过滤就不肯把这条查询自动拆成多条（实测 999 台过、1000 台崩；
  // 把 not 去掉后同一个 IN 到 8000 都照过）。所以这条线只能靠断言钉住，靠"看起来没问题"看不见。
  //
  // 同时钉住另外两件事：机器要回到**自己**原来那一格（撤销归位现在是"按目标库位分组批量 UPDATE"，
  // 选错桶就会整批串位），以及作废之后流水净额仍归零（不变量 C）。
  {
    const RET_N = 1500; // 必须 > 999：低于这条线旧写法根本不会失败，断言就是假的
    const { PrismaClient: PCRet } = await import('@prisma/client');
    const pxr = new PCRet();
    const whR = ((await call('/warehouses')).data ?? [])[0];
    const skuRet = `E2ERT${Date.now().toString(36).toUpperCase()}`;
    const who = await pxr.user.findFirst({ select: { id: true } });
    const prodRet = await pxr.product.create({ data: { name: 'E2E 归还批量', sku: skuRet, specKey: `R-${Date.now()}` } });
    // 两个库位，各放一部分：撤销后必须按每台自己的原库位回去
    const locX = await pxr.location.create({ data: { code: `RX${skuRet.slice(-5)}`, name: '归还批量 X', warehouseId: whR.id, capacity: null } });
    const locY = await pxr.location.create({ data: { code: `RY${skuRet.slice(-5)}`, name: '归还批量 Y', warehouseId: whR.id, capacity: null } });
    const sns = Array.from({ length: RET_N }, (_, i) => `${skuRet}-${String(i).padStart(5, '0')}`);
    const locOf = new Map(sns.map((sn, i) => [sn, i < 700 ? locX.id : locY.id]));
    const inNo = `E2ERTIN-${skuRet}`;
    const born = new Date(Date.now() - 3600_000);
    await pxr.serialItem.createMany({
      data: sns.map((sn) => ({ sn, productId: prodRet.id, warehouseId: whR.id, locationId: locOf.get(sn), status: 'IN_STOCK', inboundOrderNo: inNo, inboundAt: born })),
    });
    const po = await pxr.inboundOrder.create({
      data: { orderNo: inNo, type: 'PURCHASE', status: 'CONFIRMED', warehouseId: whR.id, locationId: locX.id, bizDate: born, confirmedAt: born, bookedAt: born, operatorId: who?.id, totalQty: RET_N, totalAmountCents: 0, lines: { create: [{ productId: prodRet.id, qty: RET_N, unitCostCents: 0 }] } },
    });
    const poLine = await pxr.inboundLine.findFirstOrThrow({ where: { orderId: po.id } });
    await pxr.inboundSerial.createMany({ data: sns.map((sn) => ({ lineId: poLine.id, sn, heldSn: null })) });
    const idOf = new Map((await pxr.serialItem.findMany({ where: { productId: prodRet.id }, select: { id: true, sn: true } })).map((s) => [s.sn, s.id]));
    await pxr.stockLedger.createMany({
      data: sns.map((sn) => ({ productId: prodRet.id, warehouseId: whR.id, locationId: locOf.get(sn), qty: 1, direction: 'IN', bizType: 'PURCHASE_IN', bizNo: inNo, serialId: idOf.get(sn), operatorId: who?.id, remark: '采购入库', occurredAt: born, createdAt: born })),
    });
    await pxr.stockBalance.create({ data: { productId: prodRet.id, warehouseId: whR.id, qty: RET_N } });

    // 出库 1500 台 → 退货入库 1500 台（全部进 X）→ 撤销这张退货单
    const outRet = await call('/outbound', 'POST', { type: 'OTHER', warehouseId: whR.id, lines: [{ productId: prodRet.id, qty: RET_N, unitPriceCents: 0, snList: sns }], confirm: true });
    check(`批量用例：先出库 ${RET_N} 台`, outRet.status === 200 && !!outRet.data?.id, JSON.stringify(outRet.data?.message ?? outRet.status));
    const backOrd = await call('/inbound', 'POST', { type: 'RETURN', warehouseId: whR.id, locationId: locX.id, lines: [{ productId: prodRet.id, qty: RET_N, unitCostCents: 0, snList: sns }] });
    const backConfirmed = await call(`/inbound/${backOrd.data?.id}/confirm`, 'POST');
    check('退货入库确认成功（1500 台一次进 X 格）', backConfirmed.status === 200, JSON.stringify(backConfirmed.data?.message ?? backConfirmed.status));

    const tRetCancel = Date.now();
    const backCancel = await call(`/inbound/${backOrd.data?.id}/cancel`, 'POST');
    check(
      `一次撤销 ${RET_N} 台的退货入库单不再报 500（P2029 参数超限）`,
      backCancel.status === 200,
      `${Date.now() - tRetCancel}ms → ${JSON.stringify(backCancel.data?.message ?? backCancel.status)}`,
    );
    const soldAgain = await pxr.serialItem.count({ where: { productId: prodRet.id, status: 'SOLD', outboundOrderNo: outRet.data?.orderNo } });
    check('撤销退货之后每台重新挂回原出库单', soldAgain === RET_N, `实际 ${soldAgain}`);
    const homeX = await pxr.serialItem.count({ where: { productId: prodRet.id, locationId: locX.id } });
    const homeY = await pxr.serialItem.count({ where: { productId: prodRet.id, locationId: locY.id } });
    check(
      '撤销退货后每台回到**自己**原来那一格（不是整批塞进退货单那一格）',
      homeX === 700 && homeY === RET_N - 700,
      `X=${homeX}（应 700） Y=${homeY}（应 ${RET_N - 700}）`,
    );

    // 再撤销那笔出库：反向腿按每台自己的出库库位归位，同样是分组批量 UPDATE
    const tOutCancel = Date.now();
    const outCancel = await call(`/outbound/${outRet.data?.id}/cancel`, 'POST');
    check(
      `接着撤销 ${RET_N} 台的出库单能成`,
      outCancel.status === 200,
      `${Date.now() - tOutCancel}ms → ${JSON.stringify(outCancel.data?.message ?? outCancel.status)}`,
    );
    const backX = await pxr.serialItem.count({ where: { productId: prodRet.id, status: 'IN_STOCK', locationId: locX.id } });
    const backY = await pxr.serialItem.count({ where: { productId: prodRet.id, status: 'IN_STOCK', locationId: locY.id } });
    check('撤销出库后仍按各自原库位归位', backX === 700 && backY === RET_N - 700, `X=${backX} Y=${backY}`);
    const balRet = (await pxr.stockBalance.findFirst({ where: { productId: prodRet.id, warehouseId: whR.id } }))?.qty ?? -1;
    check('两笔撤销之后余额回到原值', balRet === RET_N, `实际 ${balRet}`);
    const retVerify = await call(`/stock/verify?productId=${prodRet.id}`);
    const retIssues = (retVerify.data?.issues ?? []).filter((i) => i.sku === skuRet);
    check('大批量"出库→退货→撤销退货→撤销出库"之后对账干净', retIssues.length === 0, JSON.stringify(retIssues.slice(0, 2)));

    await pxr.stockLedger.deleteMany({ where: { productId: prodRet.id } });
    await pxr.serialItem.deleteMany({ where: { productId: prodRet.id } });
    await pxr.inboundSerial.deleteMany({ where: { line: { orderId: backOrd.data?.id } } });
    await pxr.inboundLine.deleteMany({ where: { orderId: backOrd.data?.id } });
    await pxr.inboundOrder.deleteMany({ where: { id: backOrd.data?.id } });
    await pxr.outboundSerial.deleteMany({ where: { line: { orderId: outRet.data?.id } } });
    await pxr.outboundLine.deleteMany({ where: { orderId: outRet.data?.id } });
    await pxr.outboundOrder.deleteMany({ where: { id: outRet.data?.id } });
    await pxr.inboundSerial.deleteMany({ where: { line: { orderId: po.id } } });
    await pxr.inboundLine.deleteMany({ where: { orderId: po.id } });
    await pxr.inboundOrder.deleteMany({ where: { id: po.id } });
    await pxr.stockBalance.deleteMany({ where: { productId: prodRet.id } });
    await pxr.location.deleteMany({ where: { id: { in: [locX.id, locY.id] } } });
    await pxr.product.deleteMany({ where: { id: prodRet.id } });
    await pxr.$disconnect();
  }

  // ---------------------------------------------------------------- 修改单台机器的档案（换绑 / 变更表 / 退回）
  /**
   * 这一节的判据是第①笔的真机教训直接决定的。换绑的正确性由三处**一起**成立：
   * SN 的归属、配对的两腿流水、两侧余额。少任何一处界面都不报错，
   * 只会让对账在几周后冒出一条 `SERIAL_MISMATCH`。
   *
   * 而第一版把 specKey 的第一槽当成了 `Product.model` 那一列（两条历史路径喂给它的其实
   * 都是**型号名**），于是"换绑"永远命中不到已有档案、一路新建空型号名的重复档案 ——
   * 沙箱那批断言当时全绿，因为"值变了 + 账平了"在错误的实现下也成立。
   * 所以这里的靶子必须是**目标那一行的身份**：`target.sku` 是不是那个已有型号、
   * `created` 是不是假、同配置在库里是不是只有一条档案。
   */
  {
    const { PrismaClient: PCEdit } = await import('@prisma/client');
    const pxe = new PCEdit();
    const whE = ((await call('/warehouses')).data ?? [])[0];
    const locE = ((await call(`/warehouses/${whE?.id}/locations`)).data ?? [])[0];
    const custE = ((await call('/partners')).data?.items ?? []).find((p) => p.type === 'CUSTOMER');
    const tag = `E${Date.now().toString(36).toUpperCase()}`;
    const mkProd = (which, ram, disk) => call('/products', 'POST', {
      name: `E2E 改档案${which} ${tag}`, brand: 'E2E', cpu: 'i7-1365U', gpu: '核显',
      ram, disk, costCents: 500000, priceCents: 600000, minStock: 0,
    });
    const pA = await mkProd('甲', '32G', '1T SSD');
    const pB = await mkProd('乙', '16G', '512G SSD');
    const idA = pA.data?.id;
    const idB = pB.data?.id;
    check(
      '改档案回归：建出两个配置不同的型号',
      pA.status === 200 && pB.status === 200 && !!idA && !!idB,
      JSON.stringify([pA.status, pB.status]),
    );

    const sn1 = `ED1${tag}`;
    const sn2 = `ED2${tag}`;
    const sn3 = `ED3${tag}`;
    const ordE = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId: whE?.id, locationId: locE?.id,
      lines: [{ productId: idA, qty: 3, unitCostCents: 500000, snList: [sn1, sn2, sn3] }],
    });
    await call(`/inbound/${ordE.data?.id}/confirm`, 'POST');
    check('改档案回归：三台已入库挂在甲型号下', (await pxe.serialItem.count({ where: { productId: idA, status: 'IN_STOCK' } })) === 3, String(ordE.data?.message ?? ordE.status));
    // 第三台卖掉：它要用来验"不在库的机器改配置**不补流水腿**"这条分岔
    const outE = await call('/outbound', 'POST', {
      type: 'SALE', warehouseId: whE?.id, partnerId: custE?.id,
      confirm: true,
      lines: [{ productId: idA, qty: 1, unitPriceCents: 600000, snList: [sn3] }],
    });
    check('改档案回归：其中一台已销售出库（不在库，用来验"不补腿"那条分岔）', outE.status === 200 && outE.data?.status === 'CONFIRMED', JSON.stringify(outE.data?.message ?? outE.status));

    const bal = async (productId) => (await pxe.stockBalance.findFirst({ where: { productId, warehouseId: whE?.id } }))?.qty ?? 0;
    const legsOf = async (batch) => pxe.stockLedger.findMany({ where: { bizNo: batch }, orderBy: { id: 'asc' } });

    // ---------- ① 换绑到**已有**的型号：这一条就是第①笔那个 bug 的靶子 ----------
    const e1 = await call(`/stock/serial/${sn1.toLowerCase()}/edit`, 'POST', {
      name: pB.data?.name, cpu: pB.data?.cpu, gpu: pB.data?.gpu, ram: pB.data?.ram, disk: pB.data?.disk,
      reason: '回归：入库时录错了内存与硬盘',
    });
    const b1 = e1.data?.batch;
    check('小写 SN 也能改（SN 不区分大小写）', e1.status === 200 && !!b1, JSON.stringify(e1.data?.message ?? e1.status));
    check('批次号是 BG 开头（变更也要有可追溯的单号形状）', /^BG/.test(String(b1 ?? '')), String(b1));
    check(
      `换绑到已有配置时 target 指的就是那个型号（${pB.data?.sku}）而不是新建一份`,
      e1.data?.target?.sku === pB.data?.sku && e1.data?.target?.created === false,
      JSON.stringify(e1.data?.target),
    );
    const serial1 = await pxe.serialItem.findUnique({ where: { sn: sn1 } });
    check('这台机器的归属真的换到了乙型号', serial1?.productId === idB, String(serial1?.productId));
    check(
      '换绑**没有动库位与状态**（这个入口只管属性，位置归移位、状态归单据）',
      serial1?.locationId === locE?.id && serial1?.status === 'IN_STOCK',
      JSON.stringify({ loc: serial1?.locationId, st: serial1?.status }),
    );
    const legs1 = await legsOf(b1);
    check('在库机器换绑补了一出一进两条流水', legs1.length === 2 && legs1.some((l) => l.bizType === 'RESPEC_OUT' && l.qty === -1) && legs1.some((l) => l.bizType === 'RESPEC_IN' && l.qty === 1), JSON.stringify(legs1.map((l) => `${l.bizType}/${l.qty}`)));
    check(
      '两腿记同一个业务时间（与调拨两腿同形：分开的话流水重放会跨天串）',
      legs1.length === 2 && String(legs1[0]?.occurredAt) === String(legs1[1]?.occurredAt),
      JSON.stringify(legs1.map((l) => l.occurredAt)),
    );
    check('两腿的 productId 分别是旧型号与新型号', legs1.length === 2 && new Set(legs1.map((l) => l.productId)).size === 2 && legs1.every((l) => l.serialId === serial1?.id), JSON.stringify(legs1.map((l) => l.productId)));
    check('两侧余额跟着各减各加（余额是缓存，但必须与流水同事务更新）', (await bal(idA)) === 1 && (await bal(idB)) === 1, `甲=${await bal(idA)} 乙=${await bal(idB)}`);
    const dupKey = await pxe.product.count({ where: { specKey: pB.data?.specKey } });
    check('同配置在库里仍然只有一条档案（裂号的形状在这里最该被看见）', dupKey === 1, String(dupKey));
    const v1 = await call('/stock/verify');
    const v1Issues = (v1.data?.issues ?? []).filter((i) => [pA.data?.sku, pB.data?.sku].includes(i.sku));
    check('换绑之后对账干净', v1Issues.length === 0, JSON.stringify(v1Issues.slice(0, 2)));

    // ---------- ② 履历要答得出"以前是什么" ----------
    const rec1 = await call(`/stock/serial/${sn1}`);
    const ed1 = (rec1.data?.edits ?? []).find((x) => x.batch === b1);
    // 提交带了五项，但 cpu/gpu 本来就是那个值 —— 没变的不该进变更表
    check('履历带出这一批档案变更（按批次折叠成一条，只有真变了的三项）', !!ed1 && (ed1.items ?? []).length === 3 && (ed1.items ?? []).map((i) => i.field).sort().join(',') === 'disk,name,ram', JSON.stringify(ed1?.items?.map((i) => i.label)));
    const ramItem = (ed1?.items ?? []).find((i) => i.field === 'ram');
    check('变更里看得见**改之前**的值', ramItem?.from === '32G' && ramItem?.to === '16G', JSON.stringify(ramItem));
    check('变更记下当时这台机器的状态（它决定那批有没有配流水腿）', ed1?.serialStatus === 'IN_STOCK', String(ed1?.serialStatus));
    check('变更带操作人与原因', !!ed1?.operator && String(ed1?.reason ?? '').includes('录错'), JSON.stringify({ o: ed1?.operator, r: ed1?.reason }));

    // ---------- ③ 新建档案那一分支：型号名必须非空、组合键必须是真键 ----------
    const e3 = await call(`/stock/serial/${sn2}/edit`, 'POST', { ram: '99G', reason: '回归：一个系统里还没有的配置' });
    check(
      '目标配置不存在时新建的档案带着型号名（不是空名）',
      e3.status === 200 && e3.data?.target?.created === true && String(e3.data?.target?.name ?? '').includes('改档案甲'),
      JSON.stringify(e3.data?.target ?? e3.data?.message),
    );
    const newProd = await pxe.product.findUnique({ where: { sku: e3.data?.target?.sku } });
    check('新建的档案用真组合键（不是 LEGACY 前缀，否则下次还是命中不到）', !!newProd && !String(newProd.specKey).startsWith('LEGACY:') && !!newProd.specKey, JSON.stringify({ k: newProd?.specKey, n: newProd?.name }));
    const legs3 = await legsOf(e3.data?.batch);
    check(
      '只改内存时流水腿的备注也说得出改前改后的配置（型号名相同，光写名字等于没写）',
      legs3.length === 2 && String(legs3[0]?.remark ?? '').includes('32G') && String(legs3[0]?.remark ?? '').includes('99G'),
      JSON.stringify(legs3.map((l) => l.remark)),
    );
    check('新型号在库里只有一条（同配置不裂号）', (await pxe.product.count({ where: { specKey: newProd?.specKey } })) === 1);
    check('新型号的台数与余额对得上（1 台）', (await bal(newProd?.id)) === 1, String(await bal(newProd?.id)));
    const e4 = await call(`/stock/serial/${sn2}/edit`, 'POST', { name: '   ', ram: '8G', reason: '回归：型号名留空' });
    check('型号名留空被拒（它是组合键第一槽，空名会互相撞键）', expectFail(e4, '型号名'), JSON.stringify(e4.data?.message ?? e4.status));

    // ---------- ④ 明确拒收的字段与"什么都没改" ----------
    for (const k of ['model', 'brand', 'screen', 'color']) {
      const bad = await call(`/stock/serial/${sn1}/edit`, 'POST', { [k]: '不该收的字段', reason: '回归：越界字段' });
      check(`传 ${k} 被拒（schema 是 .strict()，静默丢掉就是"界面以为改好了"）`, expectFail(bad), JSON.stringify(bad.data?.message ?? bad.status));
    }
    const noChange = await call(`/stock/serial/${sn1}/edit`, 'POST', { ram: '16G', reason: '回归：改成一样的值' });
    check('一项都没变时不写批次也不写流水（履历里不该有"什么都没改的修改"）', noChange.status === 200 && noChange.data?.batch === null && (noChange.data?.changes ?? []).length === 0, JSON.stringify(noChange.data));
    const sameKey = await call(`/stock/serial/${sn1}/edit`, 'POST', { ram: '16g', reason: '回归：只差大小写' });
    check('大小写与空白不算新配置，明确报错而不是静默成功', expectFail(sameKey, '同一个型号'), JSON.stringify(sameKey.data?.message ?? sameKey.status));

    // ---------- ⑤ 不在库的机器：只改档案，不补腿 ----------
    const e5 = await call(`/stock/serial/${sn3}/edit`, 'POST', { ram: '64G', reason: '回归：已售出的机器改配置' });
    check('已售出的机器也能改配置（售后要能纠正档案）', e5.status === 200 && !!e5.data?.batch, JSON.stringify(e5.data?.message ?? e5.status));
    const legsSold = await legsOf(e5.data?.batch);
    check('不在库的机器**不补流水腿**（它对该型号净贡献本来就是 0，硬补会把 A 条对账弄反）', legsSold.length === 0, JSON.stringify(legsSold.map((l) => `${l.bizType}/${l.qty}`)));
    const soldRow = await pxe.serialItem.findUnique({ where: { sn: sn3 } });
    check('但它挂的型号确实变了', soldRow?.productId !== idA, String(soldRow?.productId));
    const v2 = await call('/stock/verify');
    check('不在库机器改配置之后对账仍然干净', (v2.data?.issues ?? []).filter((i) => [pA.data?.sku, pB.data?.sku].includes(i.sku)).length === 0, JSON.stringify((v2.data?.issues ?? []).slice(0, 2)));

    // ---------- ⑥ 退回：守卫比动作重要 ----------
    const u404 = await call(`/stock/serial/${sn1}/edit/BGNOPE/undo`, 'POST');
    check('退回一个不存在的批次是 404', u404.status === 404, JSON.stringify(u404.data?.message ?? u404.status));
    const e6 = await call(`/stock/serial/${sn1}/edit`, 'POST', { ram: '64G', reason: '回归：第二个人又改了一次' });
    check('同一个人连着改两次各记一批', e6.status === 200 && e6.data?.batch && e6.data?.batch !== b1, JSON.stringify(e6.data?.batch));
    const uDrift = await call(`/stock/serial/${sn1}/edit/${b1}/undo`, 'POST');
    check(
      '这批之后又有人改过 → 退回被拒，并说清现在是什么值（直接写回旧值等于悄悄盖掉后一个人的修改）',
      uDrift.status === 409 && String(uDrift.data?.message ?? '').includes('64G'),
      JSON.stringify(uDrift.data?.message ?? uDrift.status),
    );
    const uLatest = await call(`/stock/serial/${sn1}/edit/${e6.data?.batch}/undo`, 'POST');
    check('退回最近那一批能成，且 undone 就是被退的那批', uLatest.status === 200 && uLatest.data?.undone === e6.data?.batch, JSON.stringify(uLatest.data?.message ?? uLatest.status));
    const afterUndo = await pxe.serialItem.findUnique({ where: { sn: sn1 } });
    check('退回之后归属是最近那批改之前的值（64G 那批的旧值 = 16G 的乙型号）', afterUndo?.productId === idB, String(afterUndo?.productId));
    const recUndo = await call(`/stock/serial/${sn1}`);
    const undoEdits = (recUndo.data?.edits ?? []).filter((x) => String(x.reason ?? '').startsWith('撤销'));
    check('退回本身也另记一批（不是抹掉历史），且这一批的方向是"退回去"', undoEdits.length === 1 && undoEdits[0]?.items?.some((i) => i.from === '64G' && i.to === '16G'), JSON.stringify(undoEdits.map((x) => x.batch)));
    const v3 = await call('/stock/verify');
    check('退回之后对账仍然干净', (v3.data?.issues ?? []).filter((i) => [pA.data?.sku, pB.data?.sku].includes(i.sku)).length === 0, JSON.stringify((v3.data?.issues ?? []).slice(0, 2)));

    // ---------- ⑦ 两类该拒的机器身份 ----------
    const snVoid = `EDV${tag}`;
    const ordV = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId: whE?.id, locationId: locE?.id,
      lines: [{ productId: idA, qty: 1, unitCostCents: 500000, snList: [snVoid] }],
    });
    await call(`/inbound/${ordV.data?.id}/confirm`, 'POST');
    await call(`/inbound/${ordV.data?.id}/cancel`, 'POST');
    const eVoid = await call(`/stock/serial/${snVoid}/edit`, 'POST', { ram: '8G', reason: '回归：作废档案' });
    check('VOIDED 的机器改配置被拒（要恢复只能重新入库）', expectFail(eVoid, '作废'), JSON.stringify(eVoid.data?.message ?? eVoid.status));

    const prodL = await pxe.product.create({
      data: { name: `E2E 老键 ${tag}`, sku: `LNLEG${tag}`, cpu: 'i7-1365U', gpu: '核显', ram: '32G', disk: '1T SSD', specKey: `LEGACY:${tag}`, costCents: 500000, priceCents: 600000 },
    });
    const snLegacy = `EDL${tag}`;
    const ordL = await call('/inbound', 'POST', {
      type: 'PURCHASE', warehouseId: whE?.id, locationId: locE?.id,
      lines: [{ productId: prodL.id, qty: 1, unitCostCents: 500000, snList: [snLegacy] }],
    });
    await call(`/inbound/${ordL.data?.id}/confirm`, 'POST');
    const eLegacy = await call(`/stock/serial/${snLegacy}/edit`, 'POST', { ram: '16G', reason: '回归：LEGACY 键' });
    check('回填前的 LEGACY 键被拒并指路 db:backfill-spec（硬换绑等于给同一配置再建一条）', expectFail(eLegacy, 'backfill'), JSON.stringify(eLegacy.data?.message ?? eLegacy.status));

    // ---------- ⑧ 权限：这是"改账"的动作，不是"开单" ----------
    const vue = await call('/users', 'POST', { username: `e2eview${tag}`, password: 'View#12345', displayName: 'E2E 只读', role: 'VIEWER' });
    // 先确认这个身份真的存在：否则下面两条 403 测的是"一个不存在的用户被拒绝"，永远绿
    check('权限这一族的前提交代：只读账号建出来了', vue.status === 200 && !!vue.data?.id, JSON.stringify(vue.data?.message ?? vue.status));
    const loginVue = await fetch(`${BASE}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `e2eview${tag}`, password: 'View#12345' }),
    });
    const vueCookie = (loginVue.headers.getSetCookie() ?? []).map((c) => c.split(';')[0]).join('; ');
    const asVue = async (p, method = 'GET', body) => {
      const r = await fetch(BASE + p, {
        method, headers: { 'Content-Type': 'application/json', Cookie: vueCookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: await r.json().catch(() => null) };
    };
    const vueEdit = await asVue(`/stock/serial/${sn1}/edit`, 'POST', { ram: '8G', reason: '回归：只读用户' });
    check('只读用户改档案被拒 403 且说得出要 stock:adjust', vueEdit.status === 403 && String(vueEdit.data?.message ?? '').includes('stock:adjust'), JSON.stringify(vueEdit.data?.message ?? vueEdit.status));
    // P2-17：只读角色能看业务数据，但不该拿到"关于使用者本身"的数据
    const vueUsers = await asVue('/users');
    const vueAudit = await asVue('/audit?pageSize=1');
    check('只读用户读不到账号表（谁能登录、上次何时登录不是业务数据）',
      vueUsers.status === 403, String(vueUsers.status));
    check('只读用户读不到审计日志（含 IP 与登录失败记录）', vueAudit.status === 403, String(vueAudit.status));
    const vueStock = await asVue('/stock/serials?pageSize=1');
    check('只读用户照常能看库存（收窄没有误伤业务读）', vueStock.status === 200, String(vueStock.status));

    const vueUndo = await asVue(`/stock/serial/${sn1}/edit/${b1}/undo`, 'POST');
    check('只读用户连"退回"也做不了（同一个权限档）', vueUndo.status === 403, JSON.stringify(vueUndo.data?.message ?? vueUndo.status));

    // ------------------------------------------------ 界面偏好（0.2.1 起存服务器，全局一份）
    // 读要登录即可（每个人打标签都读它），写要 setting:write；局部更新不许把别的键一起覆盖。
    const anon = await fetch(`${BASE}/system/ui-settings`);
    check('未登录读不到界面偏好', anon.status === 401, String(anon.status));
    const vueRead = await asVue('/system/ui-settings');
    check('只读用户**读得到**界面偏好（打标签人人都要用，不该要 setting:write）',
      vueRead.status === 200 && typeof vueRead.data?.labelRemark === 'boolean', JSON.stringify(vueRead.data ?? vueRead.status));
    check('默认值：备注印、价格与入库人不印、不指定库位默认关',
      vueRead.data?.labelRemark === true && vueRead.data?.labelPrice === false
      && vueRead.data?.labelHandler === false && vueRead.data?.allowNoLocation === false,
      JSON.stringify(vueRead.data));
    const vueWrite = await asVue('/system/ui-settings', 'POST', { labelRemark: false });
    check('只读用户改界面偏好被拒 403 并说得出要 setting:write',
      vueWrite.status === 403 && String(vueWrite.data?.message ?? '').includes('setting:write'),
      JSON.stringify(vueWrite.data?.message ?? vueWrite.status));
    const putOne = await call('/system/ui-settings', 'POST', { allowNoLocation: true });
    check('管理员改一项返回整份且只改那一项',
      putOne.status === 200 && putOne.data?.allowNoLocation === true && putOne.data?.labelRemark === true,
      JSON.stringify(putOne.data ?? putOne.status));
    const backAgain = await asVue('/system/ui-settings');
    check('改动对**别的账号**也生效（全局一份，换机不丢）',
      backAgain.data?.allowNoLocation === true && backAgain.data?.labelPrice === false,
      JSON.stringify(backAgain.data));
    const badKey = await call('/system/ui-settings', 'POST', { nope: true });
    check('未知键报 400（不静默收下）', badKey.status === 400, `${badKey.status} ${JSON.stringify(badKey.data).slice(0, 70)}`);
    // ---------- 标签纸尺寸（换纸只改这两个数，版式自适应） ----------
    const sizeDefault = await call('/system/ui-settings');
    check(`默认纸是 ${LABEL_SIZE_DEFAULT.widthMm}×${LABEL_SIZE_DEFAULT.heightMm}mm 且随整份设置一起返回`,
      sizeDefault.data?.labelWidthMm === LABEL_SIZE_DEFAULT.widthMm
      && sizeDefault.data?.labelHeightMm === LABEL_SIZE_DEFAULT.heightMm,
      JSON.stringify([sizeDefault.data?.labelWidthMm, sizeDefault.data?.labelHeightMm]));
    const sizeSet = await call('/system/ui-settings', 'POST', { labelWidthMm: 90, labelHeightMm: 50 });
    const sizeRead = await call('/system/ui-settings');
    check('改尺寸存得下、读得回（全局一份，别的账号也拿到）',
      sizeSet.status === 200 && sizeRead.data?.labelWidthMm === 90 && sizeRead.data?.labelHeightMm === 50,
      JSON.stringify(sizeRead.data ?? sizeSet.status));
    // 只改一条时必须拿"当前生效的另一条"配起来判，否则 90→45 能绕过 长边>短边
    const sizeHalf = await call('/system/ui-settings', 'POST', { labelWidthMm: 45 });
    check('只把长边改到比现有短边还短 → 被拒并说清原因',
      sizeHalf.status === 400 && /长边/.test(String(sizeHalf.data?.message ?? '')),
      JSON.stringify(sizeHalf.data?.message ?? sizeHalf.status));
    const sizeSmall = await call('/system/ui-settings', 'POST', { labelWidthMm: 100, labelHeightMm: 8 });
    check('短边低于 15mm 被拒（条带与二维码并排放不下）', sizeSmall.status === 400,
      JSON.stringify(sizeSmall.data?.message ?? sizeSmall.status));
    const sizeBig = await call('/system/ui-settings', 'POST', { labelWidthMm: 900, labelHeightMm: 30 });
    check('长边超出可填范围被拒', sizeBig.status === 400, String(sizeBig.status));
    const sizeFrac = await call('/system/ui-settings', 'POST', { labelWidthMm: 91.5, labelHeightMm: 50 });
    check('非整数毫米被拒（热敏纸刻度到不了小数）', sizeFrac.status === 400, String(sizeFrac.status));
    await call('/system/ui-settings', 'POST', { labelWidthMm: 100, labelHeightMm: 30 });

    // 复原默认，免得这条断言把后面所有标签都改成"允许未归位"
    await call('/system/ui-settings', 'POST', { allowNoLocation: false });

    // ---------- 清理：这一节造的单据、机器、变更、流水、型号全部收掉 ----------
    const editSns = [sn1, sn2, sn3, snVoid, snLegacy];
    const myBatches = (await pxe.serialEdit.findMany({ where: { sn: { in: editSns } }, select: { batch: true } })).map((x) => x.batch);
    await pxe.stockLedger.deleteMany({ where: { bizNo: { in: myBatches } } });
    await pxe.serialEdit.deleteMany({ where: { sn: { in: editSns } } });
    const ids = [idA, idB, prodL?.id, newProd?.id].filter(Boolean);
    await pxe.inboundSerial.deleteMany({ where: { line: { orderId: { in: [ordE.data?.id, ordV.data?.id, ordL.data?.id].filter(Boolean) } } } });
    await pxe.outboundSerial.deleteMany({ where: { line: { orderId: outE.data?.id } } });
    await pxe.outboundLine.deleteMany({ where: { orderId: outE.data?.id } });
    await pxe.outboundOrder.deleteMany({ where: { id: outE.data?.id } });
    await pxe.inboundLine.deleteMany({ where: { orderId: { in: [ordE.data?.id, ordV.data?.id, ordL.data?.id].filter(Boolean) } } });
    await pxe.inboundOrder.deleteMany({ where: { id: { in: [ordE.data?.id, ordV.data?.id, ordL.data?.id].filter(Boolean) } } });
    await pxe.serialItem.deleteMany({ where: { sn: { in: editSns } } });
    await pxe.stockBalance.deleteMany({ where: { productId: { in: ids } } });
    await pxe.stockLedger.deleteMany({ where: { productId: { in: ids } } });
    await pxe.product.deleteMany({ where: { id: { in: ids } } });
    await pxe.user.deleteMany({ where: { username: `e2eview${tag}` } });
    await pxe.$disconnect();
  }

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  // 把运行期的断言条数落到一个文件里，让 `test:docs` 拿去比对文档正文——
  // "接口回归 332 项"这种话写在 README / AGENTS / 自检脚本注释里，改一条断言就漂一次
  // （本轮就漂过：文档写 251、实际 307；我修完 307 之后自己又把它变成了 326）。
  // 数字必须由跑出来的一方提供，而不是靠人记得改。
  try {
    fs.writeFileSync(
      path.join(ROOT, '.artifacts', 'assert-count.json'),
      JSON.stringify({ assertions: pass, failed: fail, at: new Date().toISOString() }),
    );
  } catch {
    /* .artifacts 不存在之类的问题不影响测试结论 */
  }
  if (fail > 0) {
    console.log('失败明细：');
    for (const f of failures) console.log('  - ' + f);
    process.exitCode = 1;
  }

  // 清理测试商品与盘点单
  return {
    productIds: [productId, quickProductId, p2?.data?.id, rtProductId].filter(Boolean),
    stocktakeIds: createdStocktakes,
    partnerIds: [customerId, offCust?.data?.id].filter(Boolean),
  };
}

const cleanupTargets = (await main().catch((err) => {
  console.error('测试异常：', err);
  process.exitCode = 1;
  return { productIds: [], stocktakeIds: [], partnerIds: [] };
})) ?? { productIds: [], stocktakeIds: [], partnerIds: [] };

const { productIds = [], stocktakeIds = [], partnerIds = [] } = cleanupTargets;

if (productIds.length > 0 || stocktakeIds.length > 0 || partnerIds.length > 0) {
  const { PrismaClient } = await import('@prisma/client');
  // 清理段必须跟着"这次自检到底跑的哪个库"走，见 scripts/lib/db-url.mjs
  process.env.DATABASE_URL = cleanupDbUrl();
  const prisma = new PrismaClient();
  try {
    for (const id of partnerIds) {
      // 出库单上的 partnerId 留着不影响对账（单据已撤销/作废），这里只清档案
      await prisma.partner.delete({ where: { id } }).catch(() => undefined);
    }
    for (const id of stocktakeIds) {
      await prisma.stocktakeItem.deleteMany({ where: { stocktakeId: id } });
      await prisma.stocktake.delete({ where: { id } }).catch(() => undefined);
    }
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

// 自己起的实例必须自己收掉：留着会变成占着库文件的孤儿 node 进程，
// 后续任何结构变更都撞 "database is locked"（这一轮真的撞过一次）。
// 异常退出路径由 instance.mjs 的 process.on('exit') 兜底，这里是正常路径。
await inst.stop();
