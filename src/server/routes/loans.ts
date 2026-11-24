import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { badRequest, nextOrderNo, notFound, pageParams, paged, parse } from '../lib/http.js';
import { currentUser, requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { cancelInboundOrder, confirmInboundOrder } from '../services/stock.js';
import { SERIAL_STATUS } from '../../shared/constants.js';

/**
 * 借出 / 待还管理。
 *
 * 借出在数据上就是：序列号状态 = LOANED，出库单 type=LOAN，可带 dueDate。
 * 这里把它们整理成"谁借了、什么时候该还、逾期几天"，并提供归还与续借。
 */

const DAY = 86_400_000;

export default async function loanRoutes(app: FastifyInstance) {
  /** 借出中清单 */
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize } = pageParams(q);
    const keyword = (q.q ?? '').trim().toUpperCase();

    // 借出的机器通常只有几十台，全部取回算完逾期天数再分页，比在库里排序简单可靠
    const serials = await prisma.serialItem.findMany({
      where: { status: 'LOANED' },
      orderBy: { outboundAt: 'desc' },
      include: {
        product: { select: { id: true, sku: true, name: true, cpu: true, gpu: true, ram: true, disk: true } },
      },
    });

    const orderNos = [...new Set(serials.map((s) => s.outboundOrderNo).filter(Boolean))] as string[];
    const orders = orderNos.length
      ? await prisma.outboundOrder.findMany({
          where: { orderNo: { in: orderNos } },
          include: {
            partner: { select: { id: true, name: true, phone: true } },
            warehouse: { select: { id: true, name: true } },
          },
        })
      : [];
    const byNo = new Map(orders.map((o) => [o.orderNo, o]));

    const now = Date.now();
    let items = serials.map((s) => {
      const o = s.outboundOrderNo ? byNo.get(s.outboundOrderNo) : undefined;
      const due = o?.dueDate ?? null;
      const days = due ? Math.floor((now - due.getTime()) / DAY) : null;
      const overdueDays = days !== null && days > 0 ? days : 0;
      const daysLeft = due ? Math.ceil((due.getTime() - now) / DAY) : null;
      return {
        id: s.id,
        sn: s.sn,
        product: s.product,
        costCents: s.costCents,
        orderNo: s.outboundOrderNo ?? null,
        borrowedAt: s.outboundAt,
        dueDate: due,
        overdue: overdueDays > 0,
        overdueDays,
        daysLeft,
        dueSoon: daysLeft !== null && daysLeft >= 0 && daysLeft <= 3,
        customer: o?.partner?.name ?? null,
        customerPhone: o?.partner?.phone ?? null,
        sourceWarehouse: o?.warehouse?.name ?? null,
        remark: o?.remark ?? '',
      };
    });

    const summary = {
      total: items.length,
      overdue: items.filter((i) => i.overdue).length,
      dueSoon: items.filter((i) => i.dueSoon).length,
      noDueDate: items.filter((i) => !i.dueDate).length,
    };

    if (keyword) {
      items = items.filter(
        (i) =>
          i.sn.includes(keyword) ||
          (i.product?.name ?? '').toUpperCase().includes(keyword) ||
          (i.customer ?? '').toUpperCase().includes(keyword),
      );
    }
    if (q.overdue === '1') items = items.filter((i) => i.overdue);

    // 逾期久的排前面，没设还期的排最后
    items.sort((a, b) => {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
      if (a.overdue && b.overdue) return b.overdueDays - a.overdueDays;
      const at = a.dueDate ? new Date(a.dueDate).getTime() : Infinity;
      const bt = b.dueDate ? new Date(b.dueDate).getTime() : Infinity;
      if (at !== bt) return at - bt;
      const ab = a.borrowedAt ? new Date(a.borrowedAt).getTime() : 0;
      const bb = b.borrowedAt ? new Date(b.borrowedAt).getTime() : 0;
      return ab - bb;
    });

    const pageItems = items.slice((page - 1) * pageSize, page * pageSize);
    return { ...paged(pageItems, items.length, page, pageSize), summary };
  });

  /** 归还：自动开一张「借出归还」入库单并确认，机器回到指定库位 */
  app.post('/:id/return', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ locationId: z.string().min(1, '请选择归还到哪个库位') }), req.body);
    const user = currentUser(req);

    const serial = await prisma.serialItem.findUnique({ where: { id } });
    if (!serial) throw notFound('机器不存在');
    if (serial.status !== 'LOANED') {
      throw badRequest(`这台机器当前状态是「${SERIAL_STATUS[serial.status]?.label ?? serial.status}」，不在借出中`);
    }

    const loc = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!loc) throw badRequest('库位不存在');

    const src = serial.outboundOrderNo
      ? await prisma.outboundOrder.findUnique({ where: { orderNo: serial.outboundOrderNo } })
      : null;

    const draft = await prisma.$transaction(async (tx) => {
      const orderNo = await nextOrderNo(tx as any, 'RK');
      return tx.inboundOrder.create({
        data: {
          orderNo,
          type: 'LOAN_BACK',
          status: 'DRAFT',
          warehouseId: loc.warehouseId,
          locationId: loc.id,
          partnerId: src?.partnerId ?? null,
          bizDate: new Date(),
          remark: `借出归还（原出库单 ${serial.outboundOrderNo ?? '-'}）`,
          operatorId: user.id,
          totalQty: 1,
          totalAmountCents: serial.costCents,
          lines: {
            create: [
              {
                productId: serial.productId,
                qty: 1,
                unitCostCents: serial.costCents,
                snList: JSON.stringify([serial.sn]),
              },
            ],
          },
        },
      });
    });

    try {
      await confirmInboundOrder(draft.id, { userId: user.id, username: user.username });
    } catch (err) {
      await cancelInboundOrder(draft.id, { userId: user.id, username: user.username }).catch(() => undefined);
      throw err;
    }

    await writeAudit(req, {
      action: 'LOAN_RETURN',
      targetType: 'InboundOrder',
      targetId: draft.id,
      detail: { sn: serial.sn, orderNo: draft.orderNo, location: loc.code },
    });

    return { orderNo: draft.orderNo, sn: serial.sn, location: { id: loc.id, code: loc.code, name: loc.name } };
  });

  /** 续借：改应还日期 */
  app.post('/:id/extend', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ dueDate: z.string().min(1, '请选择新的应还日期') }), req.body);

    const due = new Date(body.dueDate);
    if (Number.isNaN(due.getTime())) throw badRequest('应还日期格式不对');

    const serial = await prisma.serialItem.findUnique({ where: { id } });
    if (!serial) throw notFound('机器不存在');
    if (serial.status !== 'LOANED') throw badRequest('这台机器不在借出中');
    if (!serial.outboundOrderNo) throw badRequest('找不到对应的借出单');

    const order = await prisma.outboundOrder.findUnique({ where: { orderNo: serial.outboundOrderNo } });
    if (!order) throw notFound('借出单不存在');

    await prisma.outboundOrder.update({ where: { id: order.id }, data: { dueDate: due } });
    await writeAudit(req, {
      action: 'LOAN_EXTEND',
      targetType: 'OutboundOrder',
      targetId: order.id,
      detail: { sn: serial.sn, orderNo: order.orderNo, dueDate: body.dueDate },
    });

    return { ok: true, dueDate: due.toISOString() };
  });
}
