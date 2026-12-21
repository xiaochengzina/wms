/**
 * 对账：A 流水重算 == 余额表，G 余额表 == 在库 SN 计数，再加六条业务状态哨兵。
 * 这里的判据必须与 ./shared.ts 的 bumpBalance 同口径（带符号求和、余额键含仓库）：
 * 切成两个文件之后，最大的风险就是两处口径各自漂移，所以改那边要同时改这里。
 */

import { prisma } from '../../db.ts';

/** 一条对账不通过的原因（`/api/stock/verify` 的 issues 就是这个数组）。
 *  `sku` / `warehouse` 允许 undefined：它们来自 `key.split('::')`，而拆不出仓库的行确实存在。
 */
type VerifyIssue = {
  type: string;
  sku: string | undefined;
  productName: string;
  warehouse: string | undefined;
  balanceQty: number;
  ledgerQty?: number;
  serialQty?: number;
  diff: number;
  count?: number;
  /** 哨兵类问题给人看的那句说明（业务对账问题不用它） */
  detail?: string;
};

/**
 * 按同一对键**串行重读**一次余额与流水合计。
 *
 * 为什么需要它（审查 P2-31）：A 条的两条聚合是 `Promise.all` 并发跑的，不在同一个快照里 ——
 * 中间只要落一笔写（别人正在入库），两边读到的就不是同一时刻，于是一次**假 MISMATCH**。
 * 对账是"报出问题给人看"的，假阳性比漏报更伤信任：它会让人去查一个不存在的问题，
 * 并开始怀疑真问题。
 * 复核只读一行余额 + 一条带索引的聚合，成本可以忽略；仍然对不上才算真差异。
 */
async function recheckPair(productId: string, warehouseId: string | null | undefined) {
  const wh = warehouseId ?? null;
  // StockBalance.warehouseId 是 NOT NULL —— 键里是 null 时**不可能有余额行**，
  // 不能把 `undefined` 传进 where（那等于不限制仓库，会把别的仓库的余额算进来）
  const bal = wh === null ? null : await prisma.stockBalance.findFirst({
    where: { productId, warehouseId: wh },
    select: { qty: true },
  });
  const led = await prisma.stockLedger.aggregate({
    where: { productId, warehouseId: wh },
    _sum: { qty: true },
  });
  const serial = wh === null ? 0 : await prisma.serialItem.count({
    where: { productId, warehouseId: wh, status: 'IN_STOCK' },
  });
  return { balanceQty: bal?.qty ?? 0, ledgerQty: led._sum.qty ?? 0, serialQty: serial };
}

export async function verifyBalances() {
  const [balances, grouped] = await Promise.all([
    prisma.stockBalance.findMany({
      include: { product: { select: { sku: true, name: true } }, warehouse: { select: { name: true } } },
    }),
    prisma.stockLedger.groupBy({
      by: ['productId', 'warehouseId'],
      _sum: { qty: true },
    }),
  ]);

  const map = new Map<string, number>();
  for (const g of grouped) {
    map.set(`${g.productId}::${g.warehouseId ?? ''}`, g._sum.qty ?? 0);
  }

  const issues: VerifyIssue[] = [];
  for (const b of balances) {
    const expected = map.get(`${b.productId}::${b.warehouseId}`) ?? 0;
    if (expected !== b.qty) {
      // 先复核再报（P2-31）：两条聚合是并发读的，不在同一快照，
      // 中间落一笔写就会造出一个**假 MISMATCH**。对账报假警比漏报更伤信任。
      const again = await recheckPair(b.productId, b.warehouseId ?? null);
      if (again.balanceQty !== again.ledgerQty) {
        issues.push({
          type: 'MISMATCH',
          sku: b.product.sku,
          productName: b.product.name,
          warehouse: b.warehouse.name,
          balanceQty: again.balanceQty,
          ledgerQty: again.ledgerQty,
          diff: again.balanceQty - again.ledgerQty,
        });
      }
    }
    map.delete(`${b.productId}::${b.warehouseId}`);
  }
  for (const [key, qty] of map) {
    if (qty === 0) continue;
    const productId = key.split('::')[0] ?? '';
    const warehouseId = key.split('::')[1] ?? '';
    const again = await recheckPair(productId, warehouseId || null);
    if (again.balanceQty !== again.ledgerQty) {
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
      const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
      issues.push({
        type: 'MISSING_BALANCE',
        sku: product?.sku ?? productId,
        productName: product?.name ?? '',
        warehouse: warehouse?.name ?? warehouseId,
        balanceQty: again.balanceQty,
        ledgerQty: again.ledgerQty,
        diff: again.balanceQty - again.ledgerQty,
      });
    }
  }

  // ---------- G. 余额表 vs 在库序列号计数（账实相符） ----------
  // 用一条 SQL 把两边全量对齐比对：数量对不上，说明某个业务把「流水口径」
  // 和「单件状态口径」拧开了（比如归还入库时机器挂的商品和明细行不一致）。
  const serialRows: { productId: string; warehouseId: string; cnt: bigint }[] = await prisma.$queryRawUnsafe(
    `SELECT productId, warehouseId, COUNT(*) AS cnt FROM SerialItem
      WHERE status = 'IN_STOCK' AND warehouseId IS NOT NULL
      GROUP BY productId, warehouseId`,
  );
  const balRows: { productId: string; warehouseId: string; qty: number }[] = await prisma.$queryRawUnsafe(
    `SELECT productId, warehouseId, qty FROM StockBalance WHERE qty != 0`,
  );
  const serialMap = new Map<string, number>();
  for (const r of serialRows) serialMap.set(`${r.productId}::${r.warehouseId}`, Number(r.cnt));
  const balMap = new Map<string, number>();
  for (const r of balRows) balMap.set(`${r.productId}::${r.warehouseId}`, r.qty);

  for (const [key, serialCnt] of serialMap) {
    const balQty = balMap.get(key) ?? 0;
    if (balQty !== serialCnt) {
      const productId = key.split('::')[0] ?? '';
      const warehouseId = key.split('::')[1] ?? '';
      // 同样先复核：两条原生 SQL 也是分别执行的（P2-31）
      const again = await recheckPair(productId, warehouseId || null);
      if (again.balanceQty === again.serialQty) continue;
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
      const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
      issues.push({
        type: 'SERIAL_MISMATCH',
        sku: product?.sku ?? productId,
        productName: product?.name ?? '',
        warehouse: warehouse?.name ?? warehouseId,
        balanceQty: again.balanceQty,
        serialQty: again.serialQty,
        diff: again.balanceQty - again.serialQty,
      });
    }
  }
  for (const key of balMap.keys()) {
    if (!serialMap.has(key)) {
      const productId = key.split('::')[0] ?? '';
      const warehouseId = key.split('::')[1] ?? '';
      const again = await recheckPair(productId, warehouseId || null);
      if (again.balanceQty === again.serialQty) continue;
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
      const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
      issues.push({
        type: 'SERIAL_MISMATCH',
        sku: product?.sku ?? productId,
        productName: product?.name ?? '',
        warehouse: warehouse?.name ?? warehouseId,
        balanceQty: again.balanceQty,
        serialQty: again.serialQty,
        diff: again.balanceQty - again.serialQty,
      });
    }
  }

  // ---- 五条"业务状态自相矛盾"哨兵 ----------------------------------------------
  //
  // 模糊测试里断言过 A~H 八条，但正式系统的体检**只查 A 和 G**。剩下这几条一旦被违反
  // （改错一处、或某条历史数据本来就是这样），永远不会被发现 —— 界面照常显示、对账照常报平。
  // 它们都很便宜（走索引的聚合/存在性查询），没有理由只活在自检里。
  const sentinels: { type: string; sql: string }[] = [
    {
      // D：余额不该为负。负数意味着出库记了两次或入库漏记。
      type: 'NEGATIVE_BALANCE',
      sql: `SELECT COUNT(*) AS n FROM StockBalance WHERE qty < 0`,
    },
    {
      // B1：在库的机器不应该还挂着出库单号（那是"人已把机器拿走"的标记）。
      type: 'IN_STOCK_WITH_OUTBOUND',
      sql: `SELECT COUNT(*) AS n FROM SerialItem WHERE status = 'IN_STOCK' AND outboundOrderNo IS NOT NULL`,
    },
    {
      // B2：不在库的机器必须挂着一张**已确认**的出库单，否则它"去哪了"没有凭据。
      type: 'OUTBOUND_MISSING_ORDER',
      sql: `SELECT COUNT(*) AS n FROM SerialItem s
              WHERE s.status NOT IN ('IN_STOCK','VOIDED')
                AND (s.outboundOrderNo IS NULL
                     OR NOT EXISTS (SELECT 1 FROM OutboundOrder o
                                    WHERE o.orderNo = s.outboundOrderNo AND o.status = 'CONFIRMED'))`,
    },
    {
      // B3：作废档案（撤销过采购入库）不该还占着仓库或出库单号。
      type: 'VOIDED_STILL_ASSIGNED',
      sql: `SELECT COUNT(*) AS n FROM SerialItem
              WHERE status = 'VOIDED' AND (warehouseId IS NOT NULL OR outboundOrderNo IS NOT NULL)`,
    },
    {
      // C：作废/撤销过的单据，其流水净额必须为零（撤销是反向冲销，不是删流水）。
      type: 'CANCELLED_ORDER_NOT_ZERO',
      sql: `SELECT COUNT(*) AS n FROM (
                SELECT l.bizNo FROM StockLedger l
                 WHERE l.bizNo IN (SELECT orderNo FROM InboundOrder WHERE status = 'CANCELLED')
                    OR l.bizNo IN (SELECT orderNo FROM OutboundOrder WHERE status = 'CANCELLED')
                 GROUP BY l.bizNo HAVING SUM(l.qty) <> 0) e`,
    },
    {
      // direction 与 qty 符号必须一致。SQLite 没有 CHECK 约束，这条以前只靠约定，
      // 而分叉的后果是"首页按 qty 正负分桶、趋势按 direction 分桶"——两个数互相矛盾，
      // 且 A/G 两条对账都查不出来（余额用的是带符号求和，方向写反照样自洽）。
      type: 'LEDGER_DIRECTION_SIGN',
      sql: `SELECT COUNT(*) AS n FROM StockLedger
              WHERE (direction = 'IN' AND qty <= 0) OR (direction = 'OUT' AND qty >= 0)`,
    },
  ];

  const sentinelResults: { type: string; found: number }[] = [];
  for (const s of sentinels) {
    try {
      const rows = (await prisma.$queryRawUnsafe(s.sql)) as { n: number | bigint }[];
      const found = Number(rows[0]?.n ?? 0);
      sentinelResults.push({ type: s.type, found });
      if (found > 0) {
        issues.push({ type: s.type, sku: '', productName: '', warehouse: '', balanceQty: 0, ledgerQty: 0, diff: found, count: found });
      }
    } catch (err) {
      // 跑不动**必须让体检变成不通过**，而不是记一个 -1 然后照常报 ok=true。
      // 这条不是吹毛求疵：写完这五个哨兵的第一版里，`NEGATIVE_BALANCE` 因为列名写错
      // （`balanceQty`，实际叫 `qty`）每次都抛异常，而 `/api/stock/verify` 依然回 `ok: true` ——
      // 一个"跑不起来但显示全绿"的哨兵，比没有哨兵更危险。
      const message = (err as Error)?.message ?? String(err);
      console.warn('[verifyBalances] 哨兵', s.type, '执行失败：', message);
      sentinelResults.push({ type: s.type, found: -1 });
      issues.push({
        type: 'SENTINEL_ERROR',
        sku: '',
        productName: s.type,
        warehouse: '',
        balanceQty: 0,
        ledgerQty: 0,
        diff: 0,
        count: 1,
        detail: message.slice(0, 200),
      });
    }
  }

  return {
    ok: issues.length === 0,
    checked: balances.length,
    invariants: sentinels.length + 2, // +A（流水重算）+G（账实相符）
    issues,
    sentinels: sentinelResults,
  };
}
