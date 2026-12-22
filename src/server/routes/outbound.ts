import { Prisma } from '@prisma/client';
import { nextPartnerCode } from './partners.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { badRequest, conflict, dateRange, forbidden, listQuery, notFound, paged, pageParams, parse, toDate } from '../lib/http.ts';
import { nextOrderNo } from '../lib/sku.ts';
import { readExtra } from '../lib/extra.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { cancelOutboundOrder, confirmOutboundOrder, parseSnList, TX_OPTIONS } from '../services/stock.ts';
import {OUTBOUND_TYPE_KEYS, OUTBOUND_TYPES, hasPermission, outboundRequiresPartner, outboundRequiresTargetWarehouse, LIMITS } from '../../shared/constants.ts';
import { claimDraft, findDraftHold, lineSns, serialCreates, withSns } from '../services/orderSerials.ts';

const lineSchema = z.object({
  productId: z.string().min(1, '请选择商品'),
  qty: z.number().int().positive('数量必须大于 0'),
  unitPriceCents: z.number().int().min(0).default(0),
  snList: z.union([z.array(z.string()), z.string()]).optional().nullable(),
  remark: z.string().trim().max(300).optional().nullable(),
});

const orderSchema = z.object({
  // 枚举取自 shared，不在这儿再抄一份清单（原来这里和 web/src/pages/Outbound.tsx 各有一份，
  // 加一种出库原因要改三处，漏一处就是"前端能提交、后端 400"）
  type: z.enum(OUTBOUND_TYPE_KEYS).default('SALE'),
  partnerId: z.string().optional().nullable(),
  /**
   * 0.2.1：出库时直接写一个档案里还没有的客户名，系统顺手建客户档案。
   * 建在**同一个写事务里**（见下面的 writeTx）—— 分两步就会留下
   * 「客户建了、出库失败」的孤儿档案，而那种残留没人会去清。
   */
  partnerName: z.string().trim().max(60).optional().nullable(),
  warehouseId: z.string().min(1, '请选择仓库'),
  targetWarehouseId: z.string().optional().nullable(),
  bizDate: z.string().optional().nullable(),
  dueDate: z.string().optional().nullable(),
  refNo: z.string().trim().max(60).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  lines: z.array(lineSchema).min(1, '至少需要一行明细'),
  /** 仅 POST 生效：建单与确认同一个事务完成，避免留下孤儿草稿 */
  confirm: z.boolean().optional(),
});

function normalizeLines(lines: z.infer<typeof lineSchema>[], type: string) {
  const meta = OUTBOUND_TYPES[type];
  let totalQty = 0;
  let totalAmount = 0;
  // 与入库同一道资源护栏（审查 P1-24）：确认出库也是单写者事务里的整批写
  let seenSns = 0;

  const rows = lines.map((line, idx) => {
    const sns = parseSnList(line.snList);
    if (meta?.requireSn && sns.length !== line.qty) {
      throw badRequest(`第 ${idx + 1} 行：数量 ${line.qty} 与序列号个数 ${sns.length} 不一致`);
    }
    seenSns += sns.length;
    if (seenSns > LIMITS.orderSerials) {
      throw badRequest(`一张单据最多 ${LIMITS.orderSerials} 个序列号，请分单录入`);
    }
    totalQty += line.qty;
    totalAmount += line.qty * line.unitPriceCents;
    return {
      productId: line.productId,
      qty: line.qty,
      unitPriceCents: line.unitPriceCents,
      // 序列号进子表（草稿期间在 heldSn 上占位），不再存 JSON 字符串
      serials: { create: serialCreates(sns, true) },
      remark: line.remark ?? null,
    };
  });

  return { rows, totalQty, totalAmount };
}

async function validateRefs(body: z.infer<typeof orderSchema>, excludeOrderId?: string) {
  const warehouse = await prisma.warehouse.findUnique({ where: { id: body.warehouseId } });
  if (!warehouse) throw badRequest('仓库不存在');

  if (outboundRequiresTargetWarehouse(body.type)) {
    if (!body.targetWarehouseId) throw badRequest('调拨出库必须选择目标仓库');
    if (body.targetWarehouseId === body.warehouseId) throw badRequest('目标仓库不能与调出仓库相同');
    const target = await prisma.warehouse.findUnique({ where: { id: body.targetWarehouseId } });
    if (!target) throw badRequest('目标仓库不存在');
  }

  // 出库 / 借出 / 送修都必须挂客户：待还清单的「借给」和对账都靠这个字段
  // （"哪几种必须挂"写在 shared/constants.ts 的 requiresPartner 上，前端必填标记读同一份）
  if (outboundRequiresPartner(body.type)) {
    if (!body.partnerId && !body.partnerName) {
      throw badRequest(`「${OUTBOUND_TYPES[body.type]?.label ?? body.type}」必须选择客户，或直接输入一个新的客户名称`);
    }
  }

  const wantedPartnerName = String(body.partnerName ?? '').trim();
  if (wantedPartnerName && !body.partnerId) {
    // 同名档案已存在就复用它：客户名没有唯一约束，不查就会一年建出五个「张三」
    const hit = await prisma.partner.findFirst({ where: { name: wantedPartnerName } });
    if (hit) {
      if (hit.type === 'SUPPLIER') throw badRequest(`「${hit.name}」是供应商，不能挂到出库单上`);
      if (!hit.active) throw badRequest(`客户「${hit.name}」已停用，请重新选择`);
    }
  }

  if (body.partnerId) {
    const partner = await prisma.partner.findUnique({ where: { id: body.partnerId } });
    if (!partner) throw badRequest('往来单位不存在');
    if (partner.type === 'SUPPLIER') throw badRequest(`「${partner.name}」是供应商，不能挂到出库单上`);
    if (!partner.active) throw badRequest(`客户「${partner.name}」已停用，请重新选择`);
  }

  const ids = [...new Set(body.lines.map((l) => l.productId))];
  const products = await prisma.product.findMany({ where: { id: { in: ids } } });
  if (products.length !== ids.length) throw badRequest('明细中存在无效商品');

  // 提前校验序列号：能在草稿阶段就发现扫错的号，不用等到确认
  const allSns = [...new Set(body.lines.flatMap((l) => parseSnList(l.snList)))];
  if (allSns.length === 0) return;

  // 跨单据占位：一台机器不能同时被两张出库草稿选中（同一批机器分两次点确认会重复扣减，
  // 以前要到确认时才被"这台不在库"拦下）。数据库的唯一索引是并发下的最终防线，
  // 这里先查一次是为了报出"被哪张单占着"。
  const held = await findDraftHold('OUT', allSns, excludeOrderId);
  if (held) throw conflict(`序列号 ${held.sn} 已在出库单「${held.orderNo}」的草稿里，请先撤销或完成那张单`);

  const serials = await prisma.serialItem.findMany({
    where: { sn: { in: allSns } },
    select: { sn: true, status: true, productId: true, warehouseId: true },
  });
  const bySn = new Map(serials.map((s) => [s.sn, s]));

  for (const line of body.lines) {
    for (const sn of parseSnList(line.snList)) {
      const s = bySn.get(sn);
      if (!s) throw badRequest(`序列号 ${sn} 不存在，请先入库存档`);
      if (s.status !== 'IN_STOCK') throw badRequest(`序列号 ${sn} 当前不在库（状态：${s.status}）`);
      if (s.productId !== line.productId) throw badRequest(`序列号 ${sn} 不属于该行所选商品`);
      if (s.warehouseId !== body.warehouseId) throw badRequest(`序列号 ${sn} 不在所选仓库中`);
    }
  }
}

export default async function outboundRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('outbound:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const where: Prisma.OutboundOrderWhereInput = {};
    if (q.status && q.status !== 'ALL') where.status = q.status;
    if (q.type && q.type !== 'ALL') where.type = q.type;
    if (q.warehouseId) where.warehouseId = q.warehouseId;
    if (q.q) {
      where.OR = [{ orderNo: { contains: q.q } }, { refNo: { contains: q.q } }, { partner: { name: { contains: q.q } } }];
    }
    const bizDate = dateRange(q.from, q.to);
    if (bizDate) where.bizDate = bizDate;

    const [items, total] = await Promise.all([
      prisma.outboundOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          partner: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          operator: { select: { id: true, displayName: true } },
          lines: { select: { id: true } },
        },
      }),
      prisma.outboundOrder.count({ where }),
    ]);

    return paged(
      items.map((o) => ({ ...o, lineCount: o.lines.length, lines: undefined })),
      total,
      page,
      pageSize,
    );
  });

  app.get('/:id', { preHandler: requirePermission('outbound:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const order = await prisma.outboundOrder.findUnique({
      where: { id },
      include: {
        partner: true,
        warehouse: true,
        operator: { select: { id: true, displayName: true, username: true } },
        lines: { include: { product: true, serials: true }, orderBy: { id: 'asc' } },
      },
    });
    if (!order) throw notFound('出库单不存在');
    return {
      ...order,
      extra: undefined,
      // 目标仓现在有自己的列；读老库（没跑迁移或绿色包老部署）时回落到 extra
      targetWarehouseId:
        order.targetWarehouseId ?? readExtra<{ targetWarehouseId?: string }>(order.extra).targetWarehouseId ?? null,
      // 响应形状不变：lines[].sns 仍是字符串数组，只是来源从 JSON 列换成子表
      lines: order.lines.map((l) => ({ ...l, serials: undefined, sns: lineSns(l) })),
    };
  });

  app.post('/', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(orderSchema, req.body);
    // 按类型再抬一档（报废 / 调拨需要 stock:adjust，见 shared 的 minPermission）。
    // 只有 outbound:write 的角色（销售）能开卖出和借出，但开不了报废与调拨 ——
    // 前者不可逆、后者跨仓搬两腿账，都不该由"只能开单"的人独立完成。
    const meta = OUTBOUND_TYPES[body.type];
    if (meta?.minPermission && !hasPermission(user.role, meta.minPermission)) {
      throw forbidden(`${meta.label ?? body.type}需要「${meta.minPermission}」权限，你不能直接开这种单`);
    }
    await validateRefs(body);
    // 名字要在本handler里再取一次：`validateRefs` 里那份只管"同名档案是不是供应商/已停用"，
    // 而这里要的是"没有 partnerId 时该建/复用哪一个"（两者跨函数，不共享变量）
    const wantedPartnerName = String(body.partnerName ?? '').trim();
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await writeTx(async (tx) => {
      // 名字 → 档案：在事务里做，与单据同生同灭
      let partnerIdForOrder: string | null = body.partnerId || null;
      if (!partnerIdForOrder && wantedPartnerName) {
        const same = await tx.partner.findFirst({ where: { name: wantedPartnerName } });
        partnerIdForOrder = same
          ? same.id
          : (await tx.partner.create({
              data: { name: wantedPartnerName, type: 'CUSTOMER', code: await nextPartnerCode(tx, 'CUSTOMER') },
            })).id;
      }

      const orderNo = await nextOrderNo(tx, 'CK');
      const created = await tx.outboundOrder.create({
        data: {
          orderNo,
          type: body.type,
          status: 'DRAFT',
          partnerId: partnerIdForOrder,
          warehouseId: body.warehouseId,
          // 调拨目标仓是自己的列（以前塞在 extra 的 JSON 里，查不了也加不了索引）
          targetWarehouseId: body.targetWarehouseId || null,
          bizDate: body.bizDate ? toDate(body.bizDate, '业务日期') : new Date(),
          dueDate: body.dueDate ? toDate(body.dueDate, '应还日期') : null,
          refNo: body.refNo || null,
          remark: body.remark || null,
          operatorId: user.id,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: { include: { serials: true } } },
      });

      // confirm=true：建单与确认放进同一个事务，中途失败整体回滚。
      // 原来出库页要分两次调用（POST /outbound 再 POST /:id/confirm），
      // 后一步失败就留下一张"机器没动、单据却挂着"的孤儿草稿，界面上还看不见。
      if (body.confirm) {
        await confirmOutboundOrder(created.id, { userId: user.id, username: user.username }, tx);
        return tx.outboundOrder.findUniqueOrThrow({ where: { id: created.id }, include: { lines: { include: { serials: true } } } });
      }
      return created;
    }, TX_OPTIONS);

    await writeAudit(req, { action: 'OUTBOUND_CREATE', targetType: 'OutboundOrder', targetId: order.id, detail: { orderNo: order.orderNo, totalQty } });
    return withSns(order);
  });

  app.put('/:id', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(orderSchema, req.body);
    const existing = await prisma.outboundOrder.findUnique({ where: { id } });
    if (!existing) throw notFound('出库单不存在');
    if (existing.status !== 'DRAFT') throw conflict('只有草稿状态的单据可以修改');

    // 改草稿时不能把自己那张单当成"别人占位"
    await validateRefs(body, id);
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await writeTx(async (tx) => {
      // 与入库同一处防线：状态读在事务外挡不住"我编辑的同时别人确认了"，
      // 那样会把已记账的出库单换成另一批机器，而流水还是原来那批（A/G 都查不出来）
      if (!(await claimDraft(tx, 'outbound', id))) {
        throw conflict('这张出库单在这期间已被确认或作废，不能修改。请刷新后再试');
      }
      await tx.outboundLine.deleteMany({ where: { orderId: id } });
      return tx.outboundOrder.update({
        where: { id },
        data: {
          type: body.type,
          partnerId: body.partnerId || null,
          warehouseId: body.warehouseId,
          targetWarehouseId: body.targetWarehouseId || null,
          bizDate: body.bizDate ? toDate(body.bizDate, '业务日期') : existing.bizDate,
          dueDate: body.dueDate ? toDate(body.dueDate, '应还日期') : null,
          refNo: body.refNo || null,
          remark: body.remark || null,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: { include: { serials: true } } },
      });
    }, TX_OPTIONS);

    await writeAudit(req, { action: 'OUTBOUND_UPDATE', targetType: 'OutboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return withSns(order);
  });

  app.post('/:id/confirm', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const user = currentUser(req);
    const order = await confirmOutboundOrder(id, { userId: user.id, username: user.username });
    await writeAudit(req, { action: 'OUTBOUND_CONFIRM', targetType: 'OutboundOrder', targetId: id, detail: { orderNo: order.orderNo, totalQty: order.totalQty } });
    return order;
  });

  app.post('/:id/cancel', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const user = currentUser(req);
    // 与入库同一套：区分"作废草稿"与"撤销已确认单"的判定只在事务里做一次
    // （判据不留两份，且并发下状态可能在两次读之间被人改掉 —— 审查 P2-28）
    const order = await cancelOutboundOrder(
      id,
      { userId: user.id, username: user.username },
      hasPermission(user.role, 'order:cancel'),
    );
    await writeAudit(req, { action: 'OUTBOUND_CANCEL', targetType: 'OutboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return order;
  });
}
