/**
 * 演示库 / 压测库的"什么叫对"——唯一出处。
 *
 * 为什么单独一个文件：`make-loadtest.mjs` 生成完要自检，`npm run test:demo-data`（小尺度门禁）
 * 也要自检，两边必须是**同一把尺**。上一版生成器的问题正是"造完不验"，于是坏数据被当成
 * "事实"用（压测、演示对账结果、界面点数），红字分不清是产品坏还是数据坏。
 *
 * 两类断言：
 *   1. 产品自己的对账 —— 直接用 `services/stock/verify.ts` 的 `verifyBalances()`
 *      （A 流水重算 == 余额、G 余额 == 在库 SN 数，外加 D/B1/B2/B3/C/方向符号 六个哨兵）。
 *      不在这儿另写一套 SQL 口径：那套口径已经散在两个文件里漂过一次了。
 *   2. 对账看不见、演示库又必须成立的结构断言：时间不许落在未来、每条流水要有凭据、
 *      每张已确认单要有流水、`bookedAt` 不许空、机器状态要等于最后一条流水的方向、
 *      只有草稿占位、库位移动记录要与机器现在的库位一致…
 *
 * 注意 SQLite 里这些时间列存的是**整数毫秒**，所以比较一律用数值：
 * `WHERE createdAt > datetime('now')` 这种写法不会报错，它只是永远为假
 * （整数与文本比较在 SQLite 里恒小于），我实测被它骗过一次"未来条数为 0"。
 */

/** 余额表按流水重算一遍（与对账 A 同口径：带符号求和、余额键含仓库） */
/** 多大算「大批量单据」：跟着台数缩，否则小尺度门禁（400 台）永远造不出大单，断言就是假的 */
export const bulkMinFor = (scale) => Math.max(20, Math.round(Number(scale || 10000) * 0.05));

export async function writeBalances(prisma, defaultWarehouseId) {
  const agg = await prisma.$queryRawUnsafe(
    'SELECT productId, warehouseId, SUM(qty) AS total FROM StockLedger GROUP BY productId, warehouseId',
  );
  const rows = agg
    .filter((a) => Number(a.total) !== 0)
    .map((a, i) => ({ id: `lt_bal_${i}`, productId: a.productId, warehouseId: a.warehouseId ?? defaultWarehouseId, qty: Number(a.total) }));
  await prisma.stockBalance.deleteMany({});
  for (let i = 0; i < rows.length; i += 2000) await prisma.stockBalance.createMany({ data: rows.slice(i, i + 2000) });
  return rows.length;
}

/**
 * 跑全部断言。`verify` 是 `verifyBalances()` 的返回值 —— 由调用方传进来，
 * 免得这里再 import 一次产品代码、变成第二个入口。
 */
export async function checkDemoData(prisma, verify, opts = {}) {
  const BULK_MIN = Number(opts.bulkMin ?? 300);
  const lines = [];
  const fails = [];
  const now = Date.now();
  const at = async (name, sql) => {
    const rows = await prisma.$queryRawUnsafe(sql);
    const n = Number(rows[0]?.n ?? 0);
    if (n) fails.push(`${name}：${n} 处`);
    lines.push(`${n ? '✗' : '✓'} ${name}${n ? `（${n} 处）` : ''}`);
  };

  // ---------- 0. 排序列有没有索引（审查 P2-18）----------
  // 库位查询默认按 `updatedAt` 倒序，那是全站最大的一张表。
  // 少了这条索引，表现不是报错而是"翻页越翻越慢"，在万台库里也只会慢慢显形 ——
  // 所以它必须是一条会红的断言，而不是一次性的手工 EXPLAIN。
  {
    const idx = await prisma.$queryRawUnsafe(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND tbl_name='SerialItem' AND sql LIKE '%updatedAt%'",
    );
    const has = Number(idx[0]?.n ?? 0) > 0;
    if (!has) fails.push('SerialItem.updatedAt 没有索引（库位查询的默认排序会全表扫 + 排序）');
    lines.push(`${has ? '✓' : '✗'} SerialItem.updatedAt 有索引（默认排序不吃全表扫）`);
  }

  // ---------- 1. 产品自己的对账 ----------
  const kinds = {};
  for (const i of verify.issues ?? []) kinds[i.type] = (kinds[i.type] ?? 0) + 1;
  if (!verify.ok) fails.push(`对账不通过：${Object.entries(kinds).map(([k, v]) => `${k}×${v}`).join('、')}`);
  lines.push(`${verify.ok ? '✓' : '✗'} 产品对账 ok=${verify.ok}（问题 ${verify.issues?.length ?? '?'} 条；哨兵 ${(verify.sentinels ?? []).map((s) => `${s.type}=${s.found}`).join(' ')}）`);

  // ---------- 2. 结构断言：对账看不见的那一半 ----------
  await at('没有任何流水时间落在未来', `SELECT COUNT(*) AS n FROM StockLedger WHERE occurredAt > ${now} OR createdAt > ${now}`);
  await at('单据的四个时间都不在未来', `SELECT COUNT(*) AS n FROM (
      SELECT confirmedAt a, bookedAt b, createdAt c, bizDate d FROM InboundOrder
      UNION ALL SELECT confirmedAt, bookedAt, createdAt, bizDate FROM OutboundOrder)
      WHERE a > ${now} OR b > ${now} OR c > ${now} OR d > ${now}`);
  await at('机器上的进/出时刻不在未来', `SELECT COUNT(*) AS n FROM SerialItem WHERE inboundAt > ${now} OR outboundAt > ${now}`);
  // 凭据有两种：单据号（RK/CK…）与**变更批次号**（BG…）。换绑带出来的两条腿不属于任何单据，
  // 它的凭据在 `SerialEdit` —— 不认这一类的话，演示库一有档案变更就被这条判成坏数据。
  await at('每条流水都指得着一张真单据或一次真变更（假单号会让撤销守卫误判）', `SELECT COUNT(*) AS n FROM StockLedger l
      WHERE NOT EXISTS (SELECT 1 FROM InboundOrder i WHERE i.orderNo = l.bizNo)
        AND NOT EXISTS (SELECT 1 FROM OutboundOrder o WHERE o.orderNo = l.bizNo)
        AND NOT EXISTS (SELECT 1 FROM SerialEdit e WHERE e.batch = l.bizNo)`);
  await at('每张已确认单据都有流水（确认必然记账）', `SELECT COUNT(*) AS n FROM (
      SELECT orderNo FROM InboundOrder WHERE status = 'CONFIRMED'
      UNION ALL SELECT orderNo FROM OutboundOrder WHERE status = 'CONFIRMED') e
      WHERE NOT EXISTS (SELECT 1 FROM StockLedger l WHERE l.bizNo = e.orderNo)`);
  await at('已确认单据的 bookedAt 非空（记账时间列不能是空的）', `SELECT COUNT(*) AS n FROM (
      SELECT bookedAt b FROM InboundOrder WHERE status = 'CONFIRMED'
      UNION ALL SELECT bookedAt FROM OutboundOrder WHERE status = 'CONFIRMED') e WHERE e.b IS NULL`);
  await at('单据 bookedAt == 它自己流水的 occurredAt', `SELECT COUNT(*) AS n FROM (
      SELECT orderNo, bookedAt FROM InboundOrder WHERE status = 'CONFIRMED'
      UNION ALL SELECT orderNo, bookedAt FROM OutboundOrder WHERE status = 'CONFIRMED') e
      JOIN StockLedger l ON l.bizNo = e.orderNo
      WHERE e.bookedAt IS NOT l.occurredAt`);
  await at('明细行数量之和 == 单据 totalQty', `SELECT COUNT(*) AS n FROM (
      SELECT o.id, o.totalQty, (SELECT SUM(ol.qty) FROM InboundLine ol WHERE ol.orderId = o.id) s
        FROM InboundOrder o WHERE o.status != 'DRAFT'
      UNION ALL
      SELECT o.id, o.totalQty, (SELECT SUM(ol.qty) FROM OutboundLine ol WHERE ol.orderId = o.id)
        FROM OutboundOrder o WHERE o.status != 'DRAFT') e WHERE e.s IS NOT e.totalQty`);
  await at('单据挂的 SN 条数 == totalQty（底线 1：落到具体机器）', `SELECT COUNT(*) AS n FROM (
      SELECT o.id, o.totalQty, (SELECT COUNT(*) FROM InboundSerial s JOIN InboundLine l ON l.id = s.lineId
                                  WHERE l.orderId = o.id) c
        FROM InboundOrder o WHERE o.status != 'DRAFT' AND o.type != 'OTHER'
      UNION ALL
      SELECT o.id, o.totalQty, (SELECT COUNT(*) FROM OutboundSerial s JOIN OutboundLine l ON l.id = s.lineId
                                 WHERE l.orderId = o.id)
        FROM OutboundOrder o WHERE o.status != 'DRAFT') e WHERE e.c != e.totalQty`);
  await at('机器状态 == 最后一条流水的方向（在库↔进、在外↔出）', `SELECT COUNT(*) AS n FROM SerialItem s
      WHERE (s.status = 'IN_STOCK' AND (SELECT l.direction FROM StockLedger l WHERE l.serialId = s.id
                 ORDER BY l.createdAt DESC, l.rowid DESC LIMIT 1) = 'OUT')
         OR (s.status IN ('SOLD','LOANED','REPAIR','SCRAP') AND (SELECT l.direction FROM StockLedger l WHERE l.serialId = s.id
                 ORDER BY l.createdAt DESC, l.rowid DESC LIMIT 1) = 'IN')`);
  await at('占位只在草稿期间生效（非草稿单的 SN 行 heldSn 必须为空）', `SELECT COUNT(*) AS n FROM (
      SELECT s.heldSn h, o.status st FROM InboundSerial s
        JOIN InboundLine l ON l.id = s.lineId JOIN InboundOrder o ON o.id = l.orderId
      UNION ALL
      SELECT s.heldSn, o.status FROM OutboundSerial s
        JOIN OutboundLine l ON l.id = s.lineId JOIN OutboundOrder o ON o.id = l.orderId) e
      WHERE (e.st = 'DRAFT' AND e.h IS NULL) OR (e.st != 'DRAFT' AND e.h IS NOT NULL)`);
  await at('库位移动记录的终点 == 机器现在的库位', `SELECT COUNT(*) AS n FROM LocationMove mv
      JOIN SerialItem s ON s.sn = mv.sn
      WHERE s.status = 'IN_STOCK'
        AND mv.id = (SELECT m2.id FROM LocationMove m2 WHERE m2.sn = mv.sn ORDER BY m2.at DESC, m2.rowid DESC LIMIT 1)
        AND s.locationId IS NOT mv.toLocationId`);
  await at('盘点单的计数与明细行一致', `SELECT COUNT(*) AS n FROM Stocktake t
      WHERE t.expectedCount != (SELECT COUNT(*) FROM StocktakeItem i WHERE i.stocktakeId = t.id AND i.expected = 1)
         OR t.scannedCount != (SELECT COUNT(*) FROM StocktakeItem i WHERE i.stocktakeId = t.id AND i.scannedAt IS NOT NULL)`);
  await at('VOIDED 档案不带仓库/库位/出库单号', `SELECT COUNT(*) AS n FROM SerialItem
      WHERE status = 'VOIDED' AND (warehouseId IS NOT NULL OR locationId IS NOT NULL OR outboundOrderNo IS NOT NULL)`);
  await at('在库机器都有仓库', `SELECT COUNT(*) AS n FROM SerialItem
      WHERE status = 'IN_STOCK' AND warehouseId IS NULL`);
  await at('库位容量不许小于现有台数（"限容 0 台却有 3 台"是文档点名要避免的怪状态）', `SELECT COUNT(*) AS n FROM Location l
      WHERE l.capacity IS NOT NULL AND l.capacity < (
        SELECT COUNT(*) FROM SerialItem s WHERE s.locationId = l.id AND s.status = 'IN_STOCK')`);
  await at('调拨单的两条腿记同一个业务时间（否则流水重放会跨天串）', `SELECT COUNT(*) AS n FROM StockLedger
      WHERE bizType = 'TRANSFER_IN' AND NOT EXISTS (
        SELECT 1 FROM StockLedger o WHERE o.bizNo = StockLedger.bizNo AND o.serialId = StockLedger.serialId
          AND o.bizType = 'TRANSFER_OUT' AND o.occurredAt = StockLedger.occurredAt)`);
  await at('调拨过去的机器仍是「在库」且没挂出库单号（不变量 B1）', `SELECT COUNT(*) AS n FROM StockLedger l
      JOIN SerialItem s ON s.id = l.serialId WHERE l.bizType = 'TRANSFER_IN'
        AND (s.status != 'IN_STOCK' OR s.outboundOrderNo IS NOT NULL)`);
  await at('借出/送修的机器都挂了到期日以外的完整凭据（出库单已确认）', `SELECT COUNT(*) AS n FROM SerialItem s
      WHERE s.status IN ('SOLD','LOANED','REPAIR','SCRAP')
        AND NOT EXISTS (SELECT 1 FROM OutboundOrder o WHERE o.orderNo = s.outboundOrderNo AND o.status = 'CONFIRMED')`);

  // 换绑的账：腿必须由服务层成对写、同一个业务时间；不在库的机器一条都不许有。
  // 这两条不是"多写一条断言"——它们各管一种会静默歪掉的形状：少一条腿 = 型号台数与流水不一致
  // （A 条会报，但报的是对账而不是"这条变更没记账"），多一条腿 = 已售出的机器凭空进了在库数。
  await at('换绑的两腿成对且同业务时间（缺一腿就是凭空多/少一台）', `SELECT COUNT(*) AS n FROM StockLedger l
      WHERE l.bizType = 'RESPEC_IN' AND NOT EXISTS (SELECT 1 FROM StockLedger o
        WHERE o.bizNo = l.bizNo AND o.serialId = l.serialId AND o.bizType = 'RESPEC_OUT'
          AND o.occurredAt = l.occurredAt)`);
  await at('档案变更的腿只给**当时在库**的那批改（不在库补腿会把 A 条对账弄反）', `SELECT COUNT(*) AS n FROM (
      SELECT e.batch, e.serialStatus, e.field,
        (SELECT COUNT(*) FROM StockLedger l WHERE l.bizNo = e.batch) legs
      FROM (SELECT DISTINCT batch, serialStatus, field FROM SerialEdit) e) x
      WHERE (x.serialStatus != 'IN_STOCK' AND x.legs > 0)
         OR (x.serialStatus = 'IN_STOCK' AND x.field IN ('name','cpu','gpu','ram','disk') AND x.legs != 2)`);

  // ---------- 3. 非空断言：造得太少就是没造，上面那些 ✓ 全是空转 ----------
  const DAY = 86400000;
  const counts = {
    机器: await prisma.serialItem.count(),
    流水: await prisma.stockLedger.count(),
    已作废单据: (await prisma.outboundOrder.count({ where: { status: 'CANCELLED' } })) + (await prisma.inboundOrder.count({ where: { status: 'CANCELLED' } })),
    草稿单据: (await prisma.outboundOrder.count({ where: { status: 'DRAFT' } })) + (await prisma.inboundOrder.count({ where: { status: 'DRAFT' } })),
    多明细单据: await prisma.outboundLine.count({ where: { qty: { gt: 1 } } }),
    大批量单据: await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM (
        SELECT totalQty q FROM InboundOrder WHERE status = 'CONFIRMED'
        UNION ALL SELECT totalQty FROM OutboundOrder WHERE status = 'CONFIRMED') e WHERE q >= ${BULK_MIN}`)
      .then((r) => Number(r[0]?.n ?? 0)),
    库位移动记录: await prisma.locationMove.count(),
    盘点单: await prisma.stocktake.count(),
    补录单: await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM (
        SELECT confirmedAt - bookedAt AS gap FROM InboundOrder WHERE bookedAt IS NOT NULL
        UNION ALL SELECT confirmedAt - bookedAt FROM OutboundOrder WHERE bookedAt IS NOT NULL) e
        WHERE e.gap > ${7 * DAY}`).then((r) => Number(r[0]?.n ?? 0)),
    未盘到的盘点明细: await prisma.stocktakeItem.count({ where: { scannedAt: null } }),
    // 下面四项是"演示形状"本身：它们消失不代表报错，只代表界面上某条路径点不出来了
    第二个仓库的在库机器: await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM SerialItem s
        WHERE s.status = 'IN_STOCK' AND s.warehouseId != (SELECT id FROM Warehouse ORDER BY code LIMIT 1)`)
      .then((r) => Number(r[0]?.n ?? 0)),
    调拨单: await prisma.outboundOrder.count({ where: { type: 'TRANSFER', status: 'CONFIRMED' } }),
    满位货架: await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM Location l
        WHERE l.capacity IS NOT NULL AND l.capacity = (
          SELECT COUNT(*) FROM SerialItem s WHERE s.locationId = l.id AND s.status = 'IN_STOCK')`)
      .then((r) => Number(r[0]?.n ?? 0)),
    设了上限的货架: await prisma.location.count({ where: { capacity: { not: null } } }),
    未归位的在库机器: await prisma.serialItem.count({ where: { status: 'IN_STOCK', locationId: null } }),
    // 档案变更这三项同样是"演示形状"：没有它们，履历里那条「修改档案」、`edits` 那六个字段、
    // 以及"看得见改之前的值"这件事在所有自检里都只是**无证据跳过**，不是通过。
    档案变更批次: await prisma.$queryRawUnsafe('SELECT COUNT(DISTINCT batch) AS n FROM SerialEdit')
      .then((r) => Number(r[0]?.n ?? 0)),
    其中换绑类: await prisma.serialEdit.count({ where: { field: { in: ['name', 'cpu', 'gpu', 'ram', 'disk'] } } }),
    不在库机器的变更: await prisma.serialEdit.count({ where: { serialStatus: { not: 'IN_STOCK' } } }),
  };
  const MIN = { 机器: 50, 流水: 100, 已作废单据: 1, 草稿单据: 2, 多明细单据: 1, 大批量单据: 1, 库位移动记录: 20, 盘点单: 2, 补录单: 1, 未盘到的盘点明细: 1, 第二个仓库的在库机器: 1, 调拨单: 1, 满位货架: 1, 设了上限的货架: 2, 未归位的在库机器: 1, 档案变更批次: 4, 其中换绑类: 3, 不在库机器的变更: 1 };
  // 加了 counts 却忘了登记 MIN = 这条"非空断言"根本不跑，而输出的 ✓ 看起来和跑了没两样。
  // 我自己刚踩过一次（大批量单据那条就这么静默消失过），所以这里直接断言两边对齐。
  const orphan = Object.keys(counts).filter((k) => MIN[k] === undefined);
  if (orphan.length) fails.push(`非空断言登记表漏了这些键：${orphan.join('、')}（计数了但没人检查它）`);
  const missing = Object.keys(MIN).filter((k) => counts[k] === undefined);
  if (missing.length) fails.push(`非空断言要求这些键，但没人为它们计数：${missing.join('、')}`);
  lines.push(`${orphan.length || missing.length ? '✗' : '✓'} 非空断言登记表与被检项对齐（${Object.keys(MIN).length} 项）`);
  for (const [k, min] of Object.entries(MIN)) {
    const got = Number(counts[k] ?? 0);
    if (got < min) fails.push(`${k} 只有 ${got} 条，低于这条门禁要验的最小量 ${min} —— 上面那些 ✓ 可能是空转`);
    lines.push(`${got >= min ? '✓' : '✗'} ${k} ${got.toLocaleString()} 条（至少 ${min}）`);
  }

  return { ok: fails.length === 0, fails, lines, counts };
}
