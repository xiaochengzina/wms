import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound, nextOrderNo, pageParams, paged, parse } from '../lib/http.js';
import { currentUser, requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { cancelInboundOrder, confirmInboundOrder, parseSnList } from '../services/stock.js';
import { findOrCreateProduct } from '../lib/sku.js';
import { parsePastedRow } from '../../shared/pastedRow.js';
import { INBOUND_TYPES, SERIAL_STATUS } from '../../shared/constants.js';

const lineSchema = z.object({
  productId: z.string().min(1, '请选择商品'),
  qty: z.number().int().positive('数量必须大于 0'),
  unitCostCents: z.number().int().min(0).default(0),
  snList: z.union([z.array(z.string()), z.string()]).optional().nullable(),
  remark: z.string().trim().max(300).optional().nullable(),
});

const orderSchema = z.object({
  type: z.enum(['PURCHASE', 'RETURN', 'LOAN_BACK', 'REPAIR_BACK', 'TRANSFER', 'OTHER']).default('PURCHASE'),
  partnerId: z.string().optional().nullable(),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  bizDate: z.string().optional().nullable(),
  refNo: z.string().trim().max(60).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  lines: z.array(lineSchema).min(1, '至少需要一行明细'),
});

/** 校验并规范化明细行，返回可直接落库的数据 */
function normalizeLines(lines: z.infer<typeof lineSchema>[], type: string) {
  const meta = INBOUND_TYPES[type];
  const seen = new Set<string>();
  let totalQty = 0;
  let totalAmount = 0;

  const rows = lines.map((line) => {
    const sns = parseSnList(line.snList);
    if (meta?.requireSn && sns.length !== line.qty) {
      throw badRequest(`第 ${lines.indexOf(line) + 1} 行：数量 ${line.qty} 与序列号个数 ${sns.length} 不一致`);
    }
    for (const sn of sns) {
      if (seen.has(sn)) throw badRequest(`序列号 ${sn} 在单据中重复`);
      seen.add(sn);
    }
    totalQty += line.qty;
    totalAmount += line.qty * line.unitCostCents;
    return {
      productId: line.productId,
      qty: line.qty,
      unitCostCents: line.unitCostCents,
      snList: sns.length ? JSON.stringify(sns) : null,
      remark: line.remark ?? null,
    };
  });

  return { rows, totalQty, totalAmount };
}

async function validateRefs(body: z.infer<typeof orderSchema>) {
  const warehouse = await prisma.warehouse.findUnique({ where: { id: body.warehouseId } });
  if (!warehouse) throw badRequest('仓库不存在');

  if (body.locationId) {
    const loc = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!loc || loc.warehouseId !== body.warehouseId) throw badRequest('库位不属于所选仓库');
  }
  if (body.partnerId) {
    const partner = await prisma.partner.findUnique({ where: { id: body.partnerId } });
    if (!partner) throw badRequest('往来单位不存在');
  }
  const ids = [...new Set(body.lines.map((l) => l.productId))];
  const products = await prisma.product.findMany({ where: { id: { in: ids } } });
  if (products.length !== ids.length) throw badRequest('明细中存在无效商品');

  const sns = body.lines.flatMap((l) => parseSnList(l.snList));
  const dupCheck = new Set<string>();
  for (const sn of sns) {
    if (dupCheck.has(sn)) throw badRequest(`序列号 ${sn} 在单据中重复`);
    dupCheck.add(sn);
  }
}

const quickSchema = z.object({
  /** 从 Excel 粘贴的原始整行，后端会自己再解析一遍，前端传的字段只作为修正 */
  raw: z.string().optional().nullable(),
  date: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  cpu: z.string().optional().nullable(),
  gpu: z.string().optional().nullable(),
  ram: z.string().optional().nullable(),
  disk: z.string().optional().nullable(),
  costYuan: z.number().optional().nullable(),
  sn: z.string().optional().nullable(),
  handler: z.string().optional().nullable(),
  remark: z.string().optional().nullable(),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().min(1, '请选择库位'),
});

export default async function inboundRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('inbound:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
    if (q.status && q.status !== 'ALL') where.status = q.status;
    if (q.type && q.type !== 'ALL') where.type = q.type;
    if (q.warehouseId) where.warehouseId = q.warehouseId;
    if (q.q) {
      where.OR = [{ orderNo: { contains: q.q } }, { refNo: { contains: q.q } }, { partner: { name: { contains: q.q } } }];
    }
    if (q.from || q.to) {
      where.bizDate = {};
      if (q.from) where.bizDate.gte = new Date(q.from);
      if (q.to) where.bizDate.lte = new Date(`${q.to} 23:59:59`);
    }

    const [items, total] = await Promise.all([
      prisma.inboundOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          partner: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          operator: { select: { id: true, displayName: true } },
          lines: { select: { id: true, qty: true } },
        },
      }),
      prisma.inboundOrder.count({ where }),
    ]);

    return paged(
      items.map((o) => ({ ...o, lineCount: o.lines.length, lines: undefined })),
      total,
      page,
      pageSize,
    );
  });

  app.get('/:id', { preHandler: requirePermission('inbound:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const order = await prisma.inboundOrder.findUnique({
      where: { id },
      include: {
        partner: true,
        warehouse: true,
        operator: { select: { id: true, displayName: true, username: true } },
        lines: { include: { product: true }, orderBy: { id: 'asc' } },
      },
    });
    if (!order) throw notFound('入库单不存在');
    return {
      ...order,
      lines: order.lines.map((l) => ({ ...l, sns: parseSnList(l.snList) })),
    };
  });

  app.post('/', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(orderSchema, req.body);
    await validateRefs(body);
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await prisma.$transaction(async (tx) => {
      const orderNo = await nextOrderNo(tx as any, 'RK');
      return tx.inboundOrder.create({
        data: {
          orderNo,
          type: body.type,
          status: 'DRAFT',
          partnerId: body.partnerId || null,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          bizDate: body.bizDate ? new Date(body.bizDate) : new Date(),
          refNo: body.refNo || null,
          remark: body.remark || null,
          operatorId: user.id,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: true },
      });
    });

    await writeAudit(req, { action: 'INBOUND_CREATE', targetType: 'InboundOrder', targetId: order.id, detail: { orderNo: order.orderNo, totalQty } });
    return order;
  });

  /**
   * 粘贴一行即入库。
   * 这是仓库实际用的入口：从 Excel 复制一行 → 系统解析 → 自动找/建型号 → 建单确认。
   * 一次只处理一台机器，符合"一次入一个"的实际做法。
   */
  app.post('/quick', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(quickSchema, req.body);
    const parsed = parsePastedRow(body.raw ?? '');
    const pick = (v: string | null | undefined, fallback: string) => (v ?? '').trim() || fallback;

    const model = pick(body.model, parsed.model);
    const sn = pick(body.sn, parsed.sn).toUpperCase();
    const cpu = pick(body.cpu, parsed.cpu);
    const gpu = pick(body.gpu, parsed.gpu);
    const ram = pick(body.ram, parsed.ram);
    const disk = pick(body.disk, parsed.disk);
    const handler = pick(body.handler, parsed.handler);
    const remark = pick(body.remark, parsed.remark);
    const dateStr = pick(body.date, parsed.date ?? '');
    const costYuan = body.costYuan ?? parsed.costYuan;

    if (!model) throw badRequest('没有识别出型号，请检查粘贴的内容是否完整');
    if (!sn) throw badRequest('没有识别出序列号，请检查粘贴的内容是否完整');

    let bizDate = new Date();
    if (dateStr) {
      bizDate = new Date(dateStr);
      if (Number.isNaN(bizDate.getTime())) throw badRequest(`入库日期「${dateStr}」无法识别`);
    }

    const location = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!location) throw badRequest('库位不存在');
    if (location.warehouseId !== body.warehouseId) throw badRequest('库位不属于所选仓库');

    // 先查序列号，避免建了单才发现重复
    const existed = await prisma.serialItem.findUnique({ where: { sn } });
    if (existed) {
      throw conflict(`序列号 ${sn} 已经在系统里（当前状态：${SERIAL_STATUS[existed.status]?.label ?? existed.status}）`);
    }

    const costCents = costYuan != null && costYuan >= 0 ? Math.round(costYuan * 100) : null;
    const { product, created } = await findOrCreateProduct({ model, cpu, gpu, ram, disk, costCents });

    // 入库人写进备注，单据列表和详情里都能直接看到
    const remarkText = [handler ? `入库人：${handler}` : '', remark].filter(Boolean).join('；');

    let order: any = null;
    try {
      order = await prisma.$transaction(async (tx) => {
        const orderNo = await nextOrderNo(tx as any, 'RK');
        return tx.inboundOrder.create({
          data: {
            orderNo,
            type: 'PURCHASE',
            status: 'DRAFT',
            warehouseId: body.warehouseId,
            locationId: body.locationId,
            bizDate,
            remark: remarkText || null,
            extra: JSON.stringify({ source: 'excel-paste', handler, raw: parsed.raw }),
            operatorId: user.id,
            totalQty: 1,
            totalAmountCents: product.costCents,
            lines: {
              create: [
                {
                  productId: product.id,
                  qty: 1,
                  unitCostCents: product.costCents,
                  snList: JSON.stringify([sn]),
                  // 备注写到行上，确认入库时会带到这台机器的记录里
                  remark: remarkText || null,
                },
              ],
            },
          },
        });
      });

      await confirmInboundOrder(order.id, { userId: user.id, username: user.username });
    } catch (err) {
      // 失败就撤销草稿；如果是这次自动建的型号，且没留下任何数据，一并删掉
      if (order) await cancelInboundOrder(order.id, { userId: user.id, username: user.username }).catch(() => undefined);
      if (created) {
        const used = await prisma.serialItem.count({ where: { productId: product.id } });
        if (used === 0) await prisma.product.delete({ where: { id: product.id } }).catch(() => undefined);
      }
      throw err;
    }

    await writeAudit(req, {
      action: 'INBOUND_QUICK',
      targetType: 'InboundOrder',
      targetId: order.id,
      detail: { orderNo: order.orderNo, sn, model, createdProduct: created },
    });

    return {
      orderId: order.id,
      orderNo: order.orderNo,
      sn,
      model,
      product: {
        id: product.id,
        sku: product.sku,
        name: product.name,
        cpu: product.cpu,
        gpu: product.gpu,
        ram: product.ram,
        disk: product.disk,
      },
      location: { id: location.id, code: location.code, name: location.name },
      createdProduct: created,
    };
  });

  app.put('/:id', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(orderSchema, req.body);
    const existing = await prisma.inboundOrder.findUnique({ where: { id } });
    if (!existing) throw notFound('入库单不存在');
    if (existing.status !== 'DRAFT') throw conflict('只有草稿状态的单据可以修改');

    await validateRefs(body);
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await prisma.$transaction(async (tx) => {
      await tx.inboundLine.deleteMany({ where: { orderId: id } });
      return tx.inboundOrder.update({
        where: { id },
        data: {
          type: body.type,
          partnerId: body.partnerId || null,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          bizDate: body.bizDate ? new Date(body.bizDate) : existing.bizDate,
          refNo: body.refNo || null,
          remark: body.remark || null,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: true },
      });
    });

    await writeAudit(req, { action: 'INBOUND_UPDATE', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return order;
  });

  app.post('/:id/confirm', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const user = currentUser(req);
    const order = await confirmInboundOrder(id, { userId: user.id, username: user.username });
    await writeAudit(req, { action: 'INBOUND_CONFIRM', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo, totalQty: order.totalQty } });
    return order;
  });

  app.post('/:id/cancel', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const user = currentUser(req);
    const order = await cancelInboundOrder(id, { userId: user.id, username: user.username });
    await writeAudit(req, { action: 'INBOUND_CANCEL', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return order;
  });
}
