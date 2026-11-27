import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.ts';
import { requireLogin } from '../lib/auth.ts';
import { SERIAL_STATUS } from '../../shared/constants.ts';

export default async function dashboardRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requireLogin }, async () => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [productCount, statusGroups, inStockAgg, todayLedger, lowStockRaw, loanOrders] = await Promise.all([
      prisma.product.count({ where: { active: true } }),
      prisma.serialItem.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.serialItem.aggregate({
        where: { status: 'IN_STOCK' },
        _sum: { costCents: true },
        _count: { _all: true },
      }),
      prisma.stockLedger.groupBy({
        by: ['direction'],
        where: { occurredAt: { gte: todayStart } },
        _sum: { qty: true },
        _count: { _all: true },
      }),
      prisma.product.findMany({
        where: { active: true, minStock: { gt: 0 } },
        select: {
          id: true, sku: true, name: true, brand: true, minStock: true,
          balances: { select: { qty: true } },
        },
      }),
      prisma.outboundOrder.findMany({
        where: { type: 'LOAN', status: 'CONFIRMED' },
        select: { orderNo: true, dueDate: true },
      }),
    ]);

    // 用 entries 而不是 Object.keys(...)[key]：后者在索引签名下取到的值类型是
    // "可能 undefined"，而这个数组是**大屏每一行的状态标签**，一个 undefined 就是整块 500。
    const statusCounts = Object.entries(SERIAL_STATUS).map(([key, meta]) => {
      const found = statusGroups.find((g) => g.status === key);
      return {
        status: key,
        label: meta.label,
        color: meta.color,
        count: found?._count._all ?? 0,
      };
    });
    // 把库里出现过的自定义状态也带上
    for (const g of statusGroups) {
      if (!SERIAL_STATUS[g.status]) {
        statusCounts.push({ status: g.status, label: g.status, color: 'default', count: g._count._all });
      }
    }

    const lowStock = lowStockRaw
      .map((p) => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        brand: p.brand,
        minStock: p.minStock,
        stockQty: p.balances.reduce((s, b) => s + b.qty, 0),
      }))
      .filter((p) => p.stockQty < p.minStock)
      .sort((a, b) => a.stockQty - b.stockQty)
      .slice(0, 10);

    // 逾期未还
    const dueMap = new Map(loanOrders.filter((o) => o.dueDate).map((o) => [o.orderNo, o.dueDate!]));
    const loaned = await prisma.serialItem.findMany({
      where: { status: 'LOANED' },
      select: { sn: true, outboundOrderNo: true, product: { select: { name: true } } },
    });
    const now = Date.now();
    const overdueLoans = loaned
      .map((s) => {
        const due = dueMap.get(s.outboundOrderNo ?? '');
        if (!due) return null;
        const days = Math.floor((now - due.getTime()) / 86400000);
        return days > 0 ? { sn: s.sn, product: s.product.name, dueDate: due, overdueDays: days, orderNo: s.outboundOrderNo } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (b!.overdueDays ?? 0) - (a!.overdueDays ?? 0))
      .slice(0, 10);

    const todayIn = todayLedger.find((t) => t.direction === 'IN');
    const todayOut = todayLedger.find((t) => t.direction === 'OUT');

    return {
      totals: {
        products: productCount,
        inStockQty: inStockAgg._count._all ?? 0,
        inStockValueCents: inStockAgg._sum.costCents ?? 0,
        todayInQty: todayIn?._sum.qty ?? 0,
        todayOutQty: Math.abs(todayOut?._sum.qty ?? 0),
        todayInOrders: todayIn?._count._all ?? 0,
        todayOutOrders: todayOut?._count._all ?? 0,
        loanedQty: statusCounts.find((s) => s.status === 'LOANED')?.count ?? 0,
        overdueLoans: overdueLoans.length,
      },
      statusCounts,
      lowStock,
      overdueLoans,
    };
  });
}
