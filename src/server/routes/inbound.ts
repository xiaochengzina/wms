import type { FastifyInstance } from 'fastify';
import { prisma, writeTx } from '../db.ts';
import { conflict, listQuery, notFound, paged, pageParams, parse, toDate } from '../lib/http.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { cancelInboundOrder, confirmInboundOrder, TX_OPTIONS } from '../services/stock.ts';
import { nextOrderNo } from '../lib/sku.ts';
import { claimDraft, lineSns, withSns } from '../services/orderSerials.ts';
import { handlerFromRemark, orderHandler } from '../../shared/remark.ts';
import { hasPermission } from '../../shared/constants.ts';
import { buildListWhere } from './inbound/list.ts';
import { normalizeLines, orderSchema, validateRefs } from './inbound/draft.ts';
import { createQuickInbound, quickSchema } from './inbound/quick.ts';
import { createReturnBatch, createReturnInbound, returnBatchSchema, returnSchema } from './inbound/return.ts';
import { batchSchema, createBatchInbound } from './inbound/batch.ts';

/**
 * 入库。
 *
 * 这个文件只管**注册与响应形状**：入参契约与草稿校验在 `inbound/draft.ts`、
 * 列表筛选在 `inbound/list.ts`、粘贴入库在 `inbound/quick.ts`、退货入库在 `inbound/return.ts`。
 * 切的是"依赖不同"而不是"按端点"——八个端点里真正有逻辑的只有建单/改单/粘贴/退货四条，
 * 按端点切会得到一堆两行的薄文件，而四条路径各自的依赖（校验、Excel 解析 + 型号 upsert、
 * SN 反查 + 当初入库人）本来就没有交集。
 *
 * 端点必须留在本文件的字面量里 —— `scripts/docs-drift-check.mjs` 是按静态扫描核对
 * `docs/接口清单.md` 的，路由挪进子文件它就会看不见，于是文档可以随便漂。
 */

export default async function inboundRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('inbound:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);
    const where = buildListWhere(q);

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
      const orderNo = await nextOrderNo(tx, 'RK');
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
    }, TX_OPTIONS);

    await writeAudit(req, { action: 'INBOUND_CREATE', targetType: 'InboundOrder', targetId: order.id, detail: { orderNo: order.orderNo, totalQty } });
    return withSns(order);
  });

  /** 粘贴一行即入库 —— 解析、找/建型号、建单、确认在 `inbound/quick.ts` */
  app.post('/quick', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(quickSchema, req.body);
    const r = await createQuickInbound(body, user);

    await writeAudit(req, {
      action: 'INBOUND_QUICK',
      targetType: 'InboundOrder',
      targetId: r.order.id,
      detail: { orderNo: r.order.orderNo, sn: r.sn, model: r.model, createdProduct: r.created },
    });

    return {
      orderId: r.order.id,
      orderNo: r.order.orderNo,
      sn: r.sn,
      model: r.model,
      product: {
        id: r.product.id,
        sku: r.product.sku,
        name: r.product.name,
        cpu: r.product.cpu,
        gpu: r.product.gpu,
        ram: r.product.ram,
        disk: r.product.disk,
      },
      location: r.location ? { id: r.location.id, code: r.location.code, name: r.location.name } : null,
      createdProduct: r.created,
    };
  });

  /**
   * 批量入库：一次粘贴多行 → **一张单 N 台**（解析、整批预检、建单、确认在 `inbound/batch.ts`）。
   * 预检不通过时 400 的 `data.rows` 带逐行原因，界面按行号点名，一批里一台都不会落库。
   */
  app.post('/batch', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(batchSchema, req.body);
    const r = await createBatchInbound(body, user);

    await writeAudit(req, {
      action: 'INBOUND_BATCH',
      targetType: 'InboundOrder',
      targetId: r.order.id,
      detail: { orderNo: r.order.orderNo, qty: r.qty, lines: r.lineCount, createdProducts: r.createdProducts },
    });

    return {
      id: r.order.id,
      orderNo: r.order.orderNo,
      qty: r.qty,
      lineCount: r.lineCount,
      createdProducts: r.createdProducts,
      bizDate: r.bizDate,
      handler: r.order.handler,
      location: r.location ? { id: r.location.id, code: r.location.code, name: r.location.name } : null,
      // 逐台回吐：界面上"打印这 N 张标签"要拿这些内容去建标签，不能再按单号查一遍
      serials: r.serials,
    };
  });

  /** 退货入库（客户把已售出的机器退回来）—— 取数与事务在 `inbound/return.ts` */
  app.post('/return', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(returnSchema, req.body);
    const r = await createReturnInbound(body, user);

    await writeAudit(req, {
      action: 'INBOUND_RETURN',
      targetType: 'InboundOrder',
      targetId: r.order.id,
      detail: { orderNo: r.order.orderNo, sn: r.sn, fromStatus: r.serial.status },
    });

    return {
      // 补 id：以前这里只回 orderNo，前端想接着操作这张单还得按单号再查一次。
      // 三个建单入口（/、/quick、/return）的返回形状本来就不一致，先把"能不能接着操作"这点统一掉。
      id: r.order.id,
      orderNo: r.order.orderNo,
      sn: r.sn,
      model: r.serial.product.name,
      product: r.serial.product,
      location: r.location,
      costCents: r.costCents,
    };
  });

  /**
   * 连扫收回（一批 N 台退货入库）。实现与逐台校验都在 `inbound/return.ts`，
   * 端点必须留在这个文件里 —— `scripts/docs-drift-check.mjs` 是按静态扫描核对文档的。
   */
  app.post('/return-batch', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const user = currentUser(req);
    const body = parse(returnBatchSchema, req.body);
    const r = await createReturnBatch(body, user);

    await writeAudit(req, {
      action: 'INBOUND_RETURN_BATCH',
      targetType: 'InboundOrder',
      targetId: r.order.id,
      detail: {
        orderNo: r.order.orderNo,
        qty: r.qty,
        unplaced: r.unplaced,
        // 审计只留前 20 个号：一批 500 台把整串塞进 detail 会让审计表本身变成负担，
        // 而"哪几台"的真相本来就在这张单的明细行里（底线 6：业务事实不寄存审计日志）
        sns: r.serials.slice(0, 20).map((s) => s.sn),
      },
    });

    return {
      id: r.order.id,
      orderNo: r.order.orderNo,
      qty: r.qty,
      unplaced: r.unplaced,
      location: r.location,
      serials: r.serials,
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
    }, TX_OPTIONS);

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
    // 权限判定**只在服务里的事务内做一次**（审查 P2-28）。
    // 这里以前还有一次"先读状态再判权限"：它既是第二份判据（改一处忘另一处），
    // 又让事务内那道判定在 HTTP 路径上永远轮不到 —— 并发下状态可以在两次读之间被人改掉。
    // 删掉预检之后，HTTP 上看到的 403 就是权威那道判定给的，测试也测的是它。
    const order = await cancelInboundOrder(
      id,
      { userId: user.id, username: user.username },
      undefined,
      hasPermission(user.role, 'order:cancel'),
    );
    await writeAudit(req, { action: 'INBOUND_CANCEL', targetType: 'InboundOrder', targetId: id, detail: { orderNo: order.orderNo } });
    return order;
  });
}
