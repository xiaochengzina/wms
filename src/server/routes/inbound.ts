import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { badRequest, conflict, endOfDay, forbidden, listQuery, notFound, pageParams, paged, parse, toDate } from '../lib/http.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { cancelInboundOrder, confirmInboundOrder, parseSnList, TX_OPTIONS } from '../services/stock.ts';
import { findOrCreateProduct, nextOrderNo } from '../lib/sku.ts';
import { parsePastedRow } from '../../shared/pastedRow.ts';
import { INBOUND_TYPE_KEYS, INBOUND_TYPES, SERIAL_STATUS, hasPermission } from '../../shared/constants.ts';
import { handlerFromRemark, orderHandler } from '../../shared/remark.ts';
import { claimDraft, findDraftHold, lineSns, serialCreates, withSns } from '../services/orderSerials.ts';
import { writeExtra } from '../lib/extra.ts';
import { originalInboundHandler } from '../services/inboundHandler.ts';

const lineSchema = z.object({
  productId: z.string().min(1, '请选择商品'),
  qty: z.number().int().positive('数量必须大于 0'),
  unitCostCents: z.number().int().min(0).default(0),
  snList: z.union([z.array(z.string()), z.string()]).optional().nullable(),
  remark: z.string().trim().max(300).optional().nullable(),
});

const orderSchema = z.object({
  // 没有 TRANSFER：跨仓移动由「调拨出库」一张单写完两腿流水，"调拨入库"既没有创建入口
  // 也没有确认路径（RETURN_INBOUND_STATUS 里没有它），是个建出来就确认不了的死类型，
  // 已从 INBOUND_TYPES 一并删除。要恢复它请先回答：两腿流水归谁写、余额怎么对冲、撤销怎么办。
  type: z.enum(INBOUND_TYPE_KEYS).default('PURCHASE'),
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

  const rows = lines.map((line, idx) => {
    const sns = parseSnList(line.snList);
    if (meta?.requireSn && sns.length !== line.qty) {
      throw badRequest(`第 ${idx + 1} 行：数量 ${line.qty} 与序列号个数 ${sns.length} 不一致`);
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

  // 跨单据占位：一台机器不能同时被两张入库草稿占着。
  // 数据库的 InboundSerial_heldSn_key 是唯一防线（并发下靠它），这里先查一次是为了
  // 能说清"被哪张单占着"——只报"已存在"的话，仓管得自己翻草稿列表去找。
  const held = await findDraftHold('IN', sns, excludeOrderId);
  if (held) throw conflict(`序列号 ${held.sn} 已被入库单「${held.orderNo}」的草稿占用，请先撤销那张单`);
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
    const q = listQuery(req);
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
      if (q.from) where.bizDate.gte = toDate(q.from, '起始日期');
      if (q.to) where.bizDate.lte = endOfDay(q.to);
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
        lines: { include: { product: true, serials: true }, orderBy: { id: 'asc' } },
      },
    });
    if (!order) throw notFound('入库单不存在');
    return {
      ...order,
      handler: orderHandler(order),
      remark: handlerFromRemark(order.remark).remark,
      // 响应形状不变：仍然是 lines[].sns 字符串数组，只是来源从 JSON 列换成子表
      lines: order.lines.map((l) => ({ ...l, serials: undefined, sns: lineSns(l) })),
    };
  });

  app.post('/', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(orderSchema, req.body);
    await validateRefs(body);
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await writeTx(async (tx) => {
      const orderNo = await nextOrderNo(tx as any, 'RK');
      return tx.inboundOrder.create({
        data: {
          orderNo,
          type: body.type,
          status: 'DRAFT',
          partnerId: body.partnerId || null,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          bizDate: body.bizDate ? toDate(body.bizDate, '业务日期') : new Date(),
          refNo: body.refNo || null,
          remark: body.remark || null,
          operatorId: user.id,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: { include: { serials: true } } },
      });
    });

    await writeAudit(req, { action: 'INBOUND_CREATE', targetType: 'InboundOrder', targetId: order.id, detail: { orderNo: order.orderNo, totalQty } });
    return withSns(order);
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

    // 先查序列号，避免建了单才发现重复；VOIDED 档案（采购单被撤销）允许重新采购建档
    const existed = await prisma.serialItem.findUnique({ where: { sn } });
    if (existed && existed.status !== 'VOIDED') {
      throw conflict(`序列号 ${sn} 已经在系统里（当前状态：${SERIAL_STATUS[existed.status]?.label ?? existed.status}）`);
    }

    const costCents = costYuan != null && costYuan >= 0 ? Math.round(costYuan * 100) : null;

    // 入库人存自己的列 InboundOrder.handler（见下方 create），不再拼进备注：
    // 备注是给人写的，拼进前缀后前端就得拆字符串才能分列显示。
    const remarkText = remark?.trim() || null;

    // 建型号 + 建草稿 + 确认，全在同一个事务里：中途任何一步失败整体回滚。
    // 原来 findOrCreateProduct 在事务外，"SN 重复"这类后面才失败的请求会留下
    // 一个没有任何机器挂着的半成品型号 —— 而接口文档一直写着"不会留下半成品型号"。
    const { order, product, created } = await writeTx(async (tx) => {
      const { product, created } = await findOrCreateProduct({ model, cpu, gpu, ram, disk, costCents }, tx);
      const orderNo = await nextOrderNo(tx as any, 'RK');
      const draft = await tx.inboundOrder.create({
        data: {
          orderNo,
          type: 'PURCHASE',
          status: 'DRAFT',
          warehouseId: body.warehouseId,
          locationId: body.locationId,
          bizDate,
          remark: remarkText || null,
          // 入库人进自己的列；extra 只留诊断信息（来源 + 粘贴的原始整行）
          handler: handler || null,
          extra: writeExtra({ source: 'excel-paste', raw: parsed.raw }),
          operatorId: user.id,
          totalQty: 1,
          totalAmountCents: product.costCents,
          lines: {
            create: [
              {
                productId: product.id,
                qty: 1,
                unitCostCents: product.costCents,
                // 建单即占位：如果这个 SN 已被别的草稿占着，唯一索引会让整个事务回滚，
                // 不会出现"建了草稿、确认时才报错、机器却已经贴了标签"的情况
                serials: { create: [{ sn, heldSn: sn }] },
                // 备注写到行上，确认入库时会带到这台机器的记录里
                remark: remarkText || null,
              },
            ],
          },
        },
      });
      await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
      return { order: draft, product, created };
    }, TX_OPTIONS);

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

  /**
   * 退货入库（客户把已售出的机器退回来）。
   *
   * 这条路以前在界面上完全不存在：采购入库会因"SN 已存在"拒绝、借出归还要求状态是借出、
   * 维修返库要求状态是维修中，一台 SOLD 的机器**没有任何入口能收回库**，只能去改数据库。
   * 明细行的 productId 由 SN 反查，不需要操作员知道型号内部编码。
   */
  app.post('/return', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(
      z.object({
        sn: z.string().min(1, '请扫描或输入序列号'),
        warehouseId: z.string().min(1, '请选择仓库'),
        locationId: z.string().optional().nullable(),
        /** 退回价格：留空沿用这台机器当初的入库成本 */
        priceYuan: z.number().min(0).max(1_000_000).optional().nullable(),
        handler: z.string().trim().max(60).optional().nullable(),
        remark: z.string().trim().max(500).optional().nullable(),
      }),
      req.body,
    );

    const sns = parseSnList(body.sn);
    if (sns.length !== 1) throw badRequest('退货入库一次只处理一台，请只填一个序列号');
    const sn = sns[0];
    if (!sn) throw badRequest('退货入库一次只处理一台，请只填一个序列号');

    const serial = await prisma.serialItem.findUnique({
      where: { sn },
      include: { product: { select: { id: true, name: true, sku: true } } },
    });
    if (!serial) {
      throw notFound(`序列号 ${sn} 不在系统里 —— 新机器请走「采购入库」`);
    }

    const costCents = body.priceYuan != null ? Math.round(body.priceYuan * 100) : serial.costCents;
    // 留空就沿用这台机器当初的备注：机器档案那层本来就跟着机器走（stock.ts 的 existing.remark 兜底），
    // 但单据上的备注列以前会是空的 —— 出入库记录里这张退货单看起来"什么都没写"。
    // 现在和经手人一样，界面留空 = 用旧值，界面填了 = 用填的。
    const returnRemark = body.remark?.trim() || serial.remark || null;

    const order = await writeTx(
      async (tx) => {
        const orderNo = await nextOrderNo(tx as any, 'RK');
        const draft = await tx.inboundOrder.create({
          data: {
            orderNo,
            type: 'RETURN',
            status: 'DRAFT',
            warehouseId: body.warehouseId,
            locationId: body.locationId || null,
            bizDate: new Date(),
            remark: returnRemark,
            // 界面上填了就用填的；留空就沿用这台机器当初的入库人（而不是留一行空白）
            handler: body.handler?.trim() || (await originalInboundHandler(tx, serial)),
            extra: writeExtra({ source: 'return-ui' }),
            operatorId: user.id,
            totalQty: 1,
            totalAmountCents: costCents,
            lines: {
              create: [
                {
                  productId: serial.productId,
                  qty: 1,
                  unitCostCents: costCents,
                  // 建单即占位：如果这个 SN 已被别的草稿占着，唯一索引会让整个事务回滚，
                  // 不会出现"建了草稿、确认时才报错、机器却已经贴了标签"的情况
                  serials: { create: [{ sn, heldSn: sn }] },
                  remark: returnRemark,
                },
              ],
            },
          },
        });
        // 建单 + 确认同一个事务：确认失败（状态不是已售等）整体回滚，不留孤儿草稿
        await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
        return tx.inboundOrder.findUniqueOrThrow({
          where: { id: draft.id },
          include: { lines: true },
        });
      },
      TX_OPTIONS,
    );

    const location = order.locationId
      ? await prisma.location.findUnique({ where: { id: order.locationId }, select: { code: true, name: true } })
      : null;

    await writeAudit(req, {
      action: 'INBOUND_RETURN',
      targetType: 'InboundOrder',
      targetId: order.id,
      detail: { orderNo: order.orderNo, sn, fromStatus: serial.status },
    });

    return {
      // 补 id：以前这里只回 orderNo，前端想接着操作这张单还得按单号再查一次。
      // 三个建单入口（/、/quick、/return）的返回形状本来就不一致，先把"能不能接着操作"这点统一掉。
      id: order.id,
      orderNo: order.orderNo,
      sn,
      model: serial.product.name,
      product: serial.product,
      location,
      costCents,
    };
  });

  app.put('/:id', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(orderSchema, req.body);
    const existing = await prisma.inboundOrder.findUnique({ where: { id } });
    if (!existing) throw notFound('入库单不存在');
    if (existing.status !== 'DRAFT') throw conflict('只有草稿状态的单据可以修改');

    // 改草稿时不能把自己那张单当成"别人占位"
    await validateRefs(body, id);
    const { rows, totalQty, totalAmount } = normalizeLines(body.lines, body.type);

    const order = await writeTx(async (tx) => {
      // 上面那句 `existing.status !== 'DRAFT'` 读在事务外，挡不住"我编辑的同时别人确认了"：
      // 真到这一步，删建行会把**已记账**单据的机器集合换掉，而流水还是原来那批 ——
      // 余额和 SN 都没动，A/G 两条对账查不出来，撤销时还会按新明细去冲错机器。
      // 所以事务内再用条件 UPDATE 抢一次状态（和"双击确认只成一次"是同一套防线）。
      if (!(await claimDraft(tx, 'inbound', id))) {
        throw conflict('这张入库单在这期间已被确认或作废，不能修改。请刷新后再试');
      }
      await tx.inboundLine.deleteMany({ where: { orderId: id } });
      return tx.inboundOrder.update({
        where: { id },
        data: {
          type: body.type,
          partnerId: body.partnerId || null,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          bizDate: body.bizDate ? toDate(body.bizDate, '业务日期') : existing.bizDate,
          refNo: body.refNo || null,
          remark: body.remark || null,
          totalQty,
          totalAmountCents: totalAmount,
          lines: { create: rows },
        },
        include: { lines: { include: { serials: true } } },
      });
    });

    await writeAudit(req, { action: 'INBOUND_UPDATE', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return withSns(order);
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
    // **作废草稿**和**撤销已确认单**是两件不同风险的事，不能共用一档：
    //   · 草稿只占着 SN、没动过库存 —— 那是"丢弃自己点错的那一下"，留在 inbound:write，
    //     否则销售连自己误建的草稿都清不掉。
    //   · 已确认单被撤销会产生反向流水、改变机器状态 —— 这才是需要 order:cancel 的动作。
    const before = await prisma.inboundOrder.findUnique({ where: { id }, select: { status: true } });
    if (!before) throw notFound('入库单不存在');
    if (before.status === 'CONFIRMED' && !hasPermission(user.role, 'order:cancel')) {
      throw forbidden('撤销已确认的入库单需要「order:cancel」权限；草稿可以直接作废');
    }
    const order = await cancelInboundOrder(id, { userId: user.id, username: user.username });
    await writeAudit(req, { action: 'INBOUND_CANCEL', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return order;
  });
}
