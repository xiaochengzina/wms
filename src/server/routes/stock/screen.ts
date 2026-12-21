/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import type { FastifyRequest } from 'fastify';
import { prisma } from '../../db.ts';
import { listQuery } from '../../lib/http.ts';
import { computeModelStats } from '../../services/stats.ts';
import { docStatusMap, LEDGER_EXCLUDE_CANCELLED } from '../../services/stock.ts';
import { OUT_ON_LOAN_STATUS } from '../../../shared/constants.ts';

/** 本机时区的第 offsetDays 天零点的 UTC 时刻（offsetDays=0 即今天 00:00） */
function localDayStart(offsetDays: number) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

/** 本机时区的 YYYY-MM-DD（与 SQL 里 strftime(..., 'localtime') 同口径） */
function localDayKey(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface TrendRow {
  day: string;
  inQty: number;
  outQty: number;
  inOrders: number;
  outOrders: number;
}

/** 大屏折线图用：近 7 个自然日，缺数据的日期补 0，保证 x 轴恒为 7 个点 */
function buildTrend(rows: TrendRow[]): TrendRow[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out: TrendRow[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = localDayKey(localDayStart(-i));
    const r = byDay.get(day);
    out.push({
      day,
      inQty: Number(r?.inQty ?? 0),
      outQty: Number(r?.outQty ?? 0),
      inOrders: Number(r?.inOrders ?? 0),
      outOrders: Number(r?.outOrders ?? 0),
    });
  }
  return out;
}

export async function statsHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const days = Math.min(90, Math.max(7, Number(q.days ?? 14)));

  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - days + 1);

  const rows = await prisma.stockLedger.findMany({
    where: { occurredAt: { gte: since } },
    select: { occurredAt: true, direction: true, qty: true, bizNo: true },
  });

  // 作废单的腿不算台数：撤销写的是同 bizNo 的反向行，留着它一张作废单会同时充入"入库"和"出库"
  const statuses = await docStatusMap(prisma, rows.map((r) => r.bizNo));
  const liveRows = rows.filter((r) => statuses.get(r.bizNo) !== 'CANCELLED');

  const buckets = new Map<string, { date: string; in: number; out: number }>();
  for (let i = 0; i < days; i += 1) {
    const d = new Date(since);
    d.setDate(since.getDate() + i);
    const key = `${d.getMonth() + 1}/${d.getDate()}`;
    buckets.set(key, { date: key, in: 0, out: 0 });
  }
  for (const r of liveRows) {
    const d = r.occurredAt;
    const key = `${d.getMonth() + 1}/${d.getDate()}`;
    const b = buckets.get(key);
    if (!b) continue;
    // 分桶口径只认 `direction`，不认 `qty` 的正负 —— 下面 7 日趋势那条 SQL 用的也是 direction。
    // 两处以前一套按 `qty > 0`、一套按 `direction = 'IN'`，只要有一条写入路径把
    // `direction` 和 `qty` 符号写反，首页和"近 7 天"就会互相矛盾而**没有任何一处会报错**。
    // 现在统一按 direction，并且 `verifyBalances` 里加了一条哨兵专门盯这个不变量。
    if (r.direction === 'IN') b.in += Math.abs(r.qty);
    else b.out += Math.abs(r.qty);
  }

  return Array.from(buckets.values());
}

export async function screenHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const scope = q.warehouseId ? { warehouseId: q.warehouseId } : {};

  // 近 7 个自然日的出入库趋势。
  // 两个坑，都是实测出来的：
  //   1. Prisma + SQLite 把 DateTime 存成 **整数毫秒**（typeof = integer），不是文本日期。
  //      直接 strftime('%Y-%m-%d', occurredAt, 'localtime') 会让 SQLite 把这个整数当
  //      儒略日序号解释，静默返回 NULL / 2000-01-01 之类的垃圾值 —— 必须先 /1000 再走 unixepoch。
  //   2. occurredAt 存的是 UTC 毫秒，按 UTC 切日会把本机时区早上 8 点前的单据归到前一天，
  //      所以分组用 'localtime'，与前端 toLocaleDateString 的口径一致。
  const trendFrom = localDayStart(-6);
  const trendWhere = ['occurredAt >= ?'];
  // 显式传整数毫秒：ISO 文本参数会因 SQLite 类型序（TEXT 恒大于 INTEGER）静默匹配 0 行
  const trendParams: unknown[] = [trendFrom.getTime()];
  if (q.warehouseId) {
    trendWhere.push('warehouseId = ?');
    trendParams.push(q.warehouseId);
  }

  const [
    locations,
    countsByLocation,
    countsByProduct,
    countsByWarehouse,
    inStockAgg,
    loaned,
    warehouses,
    unassigned,
    trendRows,
  ] = await Promise.all([
      prisma.location.findMany({
        where: { active: true, ...(q.warehouseId ? { warehouseId: q.warehouseId } : {}) },
        orderBy: [{ warehouseId: 'asc' }, { code: 'asc' }],
      }),
      prisma.serialItem.groupBy({
        by: ['locationId'],
        where: { status: 'IN_STOCK', ...scope },
        _count: { _all: true },
      }),
      prisma.serialItem.groupBy({
        by: ['productId'],
        where: { status: 'IN_STOCK', ...scope },
        _count: { _all: true },
        orderBy: { _count: { productId: 'desc' } },
        take: 12,
      }),
      prisma.serialItem.groupBy({
        by: ['warehouseId'],
        where: { status: 'IN_STOCK', ...scope },
        _count: { _all: true },
      }),
      prisma.serialItem.aggregate({
        where: { status: 'IN_STOCK', ...scope },
        _count: { _all: true },
        _sum: { costCents: true },
      }),
      // 外借未还 = 借出 + 送修，两者都还在外面没回来
      prisma.serialItem.count({ where: { status: { in: OUT_ON_LOAN_STATUS } } }),
      prisma.warehouse.findMany({ where: { active: true }, select: { id: true, code: true, name: true } }),
      prisma.serialItem.count({ where: { status: 'IN_STOCK', locationId: null, ...scope } }),
      // 出入库趋势：流水是 append-only，撤销以反向行冲销，所以按 direction 汇总即为净额
      prisma.$queryRawUnsafe<TrendRow[]>(
        `SELECT strftime('%Y-%m-%d', occurredAt/1000, 'unixepoch', 'localtime') AS day,
                COALESCE(SUM(CASE WHEN direction = 'IN'  THEN qty  ELSE 0 END), 0) AS inQty,
                COALESCE(SUM(CASE WHEN direction = 'OUT' THEN -qty ELSE 0 END), 0) AS outQty,
                COUNT(DISTINCT CASE WHEN direction = 'IN'  THEN bizNo END) AS inOrders,
                COUNT(DISTINCT CASE WHEN direction = 'OUT' THEN bizNo END) AS outOrders
           FROM StockLedger
          WHERE ${trendWhere.join(' AND ')}${LEDGER_EXCLUDE_CANCELLED}
          GROUP BY day
          ORDER BY day`,
        ...trendParams,
      ),
    ]);

  const locQty = new Map(countsByLocation.map((c) => [c.locationId ?? '', c._count._all]));
  const whQty = new Map(countsByWarehouse.map((c) => [c.warehouseId ?? '', c._count._all]));
  const whName = new Map(warehouses.map((w) => [w.id, w.name]));

  const productIds = countsByProduct.map((c) => c.productId);
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, sku: true, name: true, brand: true },
  });
  const productMap = new Map(products.map((p) => [p.id, p]));

  // 大屏「在库机型」按「型号 + CPU + 显卡」细分，和「在库机型」页面口径一致
  const modelStats = await computeModelStats({ warehouseId: q.warehouseId });
  const models = [...modelStats.items].sort((a, b) => b.qty - a.qty);

  return {
    updatedAt: new Date().toISOString(),
    /** 近 7 个自然日的出入库净额（本机时区切日），大屏折线图用 */
    trend: buildTrend(trendRows as TrendRow[]),
    totals: {
      qty: inStockAgg._count._all ?? 0,
      valueCents: inStockAgg._sum.costCents ?? 0,
      productKinds: modelStats.groups,
      loaned,
      locationCount: locations.length,
      unassigned,
    },
    warehouses: warehouses.map((w) => ({ ...w, qty: whQty.get(w.id) ?? 0 })),
    locations: locations.map((l) => ({
      id: l.id,
      code: l.code,
      name: l.name,
      warehouseId: l.warehouseId,
      warehouseName: whName.get(l.warehouseId) ?? '',
      qty: locQty.get(l.id) ?? 0,
    })),
    /** 按配置细分的在库机型（大屏只显示前 8 条，完整列表见 /stock/model-stats） */
    models: models.slice(0, 8),
    modelsTotal: models.length,
    products: countsByProduct
      .map((c) => {
        const p = productMap.get(c.productId);
        return p ? { ...p, qty: c._count._all } : null;
      })
      .filter(Boolean),
  };
}
