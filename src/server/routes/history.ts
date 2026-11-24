import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.js';
import { pageParams, paged, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { parseSnList } from '../services/stock.js';
import { INBOUND_TYPES, OUTBOUND_TYPES, ORDER_STATUS, SERIAL_STATUS } from '../../shared/constants.js';
import { z } from 'zod';

/**
 * 历史记录。
 *
 * 入库单和出库单在库里是两张表，界面要的是"一条按时间倒序的记录流"，
 * 所以这里各取一段、合并、再排序切页。数据量级（每天几十单）下完全够用。
 */

const historySchema = z.object({
  direction: z.enum(['ALL', 'IN', 'OUT']).default('ALL'),
  status: z.string().optional(),
  q: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export default async function historyRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);
    const f = parse(historySchema, q);

    const keyword = (f.q ?? '').trim();
    const range: any = {};
    if (f.from) range.gte = new Date(f.from);
    if (f.to) range.lte = new Date(`${f.to} 23:59:59`);

    const common: any = {};
    if (Object.keys(range).length) common.createdAt = range;
    if (f.status && f.status !== 'ALL') common.status = f.status;
    if (keyword) {
      common.OR = [
        { orderNo: { contains: keyword } },
        { remark: { contains: keyword } },
        { lines: { some: { snList: { contains: keyword.toUpperCase() } } } },
        { lines: { some: { product: { name: { contains: keyword } } } } },
      ];
    }

    const wantIn = f.direction !== 'OUT';
    const wantOut = f.direction !== 'IN';

    // 合并分页：两边都取到 skip+take，合并排序后再切片，保证顺序正确
    const deep = skip + take;

    const [ins, outs, inTotal, outTotal] = await Promise.all([
      wantIn
        ? prisma.inboundOrder.findMany({
            where: common,
            orderBy: { createdAt: 'desc' },
            take: deep,
            include: {
              warehouse: { select: { id: true, name: true } },
              operator: { select: { displayName: true } },
              partner: { select: { name: true } },
              lines: { include: { product: { select: { name: true, sku: true } } } },
            },
          })
        : Promise.resolve([]),
      wantOut
        ? prisma.outboundOrder.findMany({
            where: common,
            orderBy: { createdAt: 'desc' },
            take: deep,
            include: {
              warehouse: { select: { id: true, name: true } },
              operator: { select: { displayName: true } },
              partner: { select: { name: true } },
              lines: { include: { product: { select: { name: true, sku: true } } } },
            },
          })
        : Promise.resolve([]),
      wantIn ? prisma.inboundOrder.count({ where: common }) : Promise.resolve(0),
      wantOut ? prisma.outboundOrder.count({ where: common }) : Promise.resolve(0),
    ]);

    const normalize = (o: any, direction: 'IN' | 'OUT') => {
      const sns = (o.lines ?? []).flatMap((l: any) => parseSnList(l.snList));
      const names = Array.from(new Set((o.lines ?? []).map((l: any) => l.product?.name).filter(Boolean)));
      return {
        id: o.id,
        direction,
        orderNo: o.orderNo,
        type: o.type,
        typeLabel: (direction === 'IN' ? INBOUND_TYPES : OUTBOUND_TYPES)[o.type]?.label ?? o.type,
        status: o.status,
        bizDate: o.bizDate,
        confirmedAt: o.confirmedAt,
        createdAt: o.createdAt,
        totalQty: o.totalQty,
        totalAmountCents: o.totalAmountCents,
        warehouse: o.warehouse?.name ?? '',
        operator: o.operator?.displayName ?? '-',
        partner: o.partner?.name ?? '',
        productNames: names,
        sns,
        remark: o.remark ?? '',
      };
    };

    const merged = [
      ...ins.map((o) => normalize(o, 'IN')),
      ...outs.map((o) => normalize(o, 'OUT')),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return paged(merged.slice(skip, skip + take), inTotal + outTotal, page, pageSize);
  });

  /** 库位移动记录（来自审计日志） */
  app.get('/moves', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = { action: 'MOVE_LOCATION' };
    if (q.q) {
      where.OR = [{ username: { contains: q.q } }, { detail: { contains: q.q.toUpperCase() } }, { detail: { contains: q.q } }];
    }
    if (q.from || q.to) {
      where.at = {};
      if (q.from) where.at.gte = new Date(q.from);
      if (q.to) where.at.lte = new Date(`${q.to} 23:59:59`);
    }

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, skip, take }),
      prisma.auditLog.count({ where }),
    ]);

    return paged(
      items.map((a) => {
        let detail: any = {};
        try {
          detail = a.detail ? JSON.parse(a.detail) : {};
        } catch {
          detail = {};
        }
        return {
          id: a.id,
          at: a.at,
          operator: a.username,
          from: detail.from ?? '-',
          to: detail.to ?? '-',
          count: detail.count ?? 0,
          sns: detail.sns ?? [],
          warehouse: detail.warehouse ?? '',
        };
      }),
      total,
      page,
      pageSize,
    );
  });

  /** 状态与类型字典，给前端筛选下拉用 */
  app.get('/dict', { preHandler: requirePermission('stock:read') }, async () => ({
    orderStatus: Object.entries(ORDER_STATUS).map(([value, v]) => ({ value, label: v.label })),
    serialStatus: Object.entries(SERIAL_STATUS).map(([value, v]) => ({ value, label: v.label })),
    inboundTypes: Object.entries(INBOUND_TYPES).map(([value, v]) => ({ value, label: v.label })),
    outboundTypes: Object.entries(OUTBOUND_TYPES).map(([value, v]) => ({ value, label: v.label })),
  }));
}
