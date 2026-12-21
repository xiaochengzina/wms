/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { prisma } from '../../db.ts';
import { dateRange, listQuery, notFound, paged, pageParams, parse } from '../../lib/http.ts';
import { z } from 'zod';
import { LIMITS, OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { SERIAL_EDIT_LABELS, type SerialEditFieldKey } from '../../../shared/serial-edit.ts';
import { handlerFromRemark, orderHandler } from '../../../shared/remark.ts';

/**
 * 给机器行补上「入库人」，并把备注里的历史前缀剥掉。
 *
 * 权威值在入库单的 extra.handler；机器档案的备注历史上被拼过「入库人：xxx」前缀，
 * 读的时候两种都要认。/serials（库位查询、批量补打）和 /resolve（顶栏补打、出库核对）
 * 必须是同一个口径 —— 曾经 resolve 少给了 handler，补打出来的标签就比入库时少印一行入库人。
 */
export async function attachHandler<
  T extends { remark: string | null; inboundOrderNo: string | null },
>(items: T[]) {
  const sns = Array.from(new Set(items.map((i) => (i as { sn?: string }).sn).filter(Boolean))) as string[];
  const orderNos = Array.from(new Set(items.map((i) => i.inboundOrderNo).filter(Boolean))) as string[];
  const orders = orderNos.length
    ? await prisma.inboundOrder.findMany({
        where: { orderNo: { in: orderNos } },
        select: { orderNo: true, handler: true, extra: true, remark: true },
      })
    : [];
  // 批量入库时"谁收的这台"是**逐行**的（一批可能不止一个人收货），真相在 `InboundLine.handler`。
  // 一次整批改一条查询：逐台查就是每台一次往返，而这里服务的是列表接口。
  // 只按 sn + 单号过滤，不掺否定条件 —— `in:[长列表]` 与同层否定写在一条里会撞 P2029。
  const lineRows = sns.length
    ? await prisma.inboundSerial.findMany({
        where: { sn: { in: sns } },
        select: { sn: true, line: { select: { handler: true, order: { select: { orderNo: true } } } } },
      })
    : [];
  const lineHandler = new Map(
    lineRows.map((r) => [`${r.sn}|${r.line.order.orderNo}`, r.line.handler] as const),
  );
  const orderByNo = new Map(orders.map((o) => [o.orderNo, o]));
  return items.map((i) => {
    const stripped = handlerFromRemark(i.remark);
    const order = i.inboundOrderNo ? orderByNo.get(i.inboundOrderNo) : undefined;
    const fromLine = i.inboundOrderNo
      ? lineHandler.get(`${(i as { sn?: string }).sn ?? ''}|${i.inboundOrderNo}`) ?? null
      : null;
    return {
      ...i,
      handler: fromLine ?? (order ? orderHandler(order) : null) ?? stripped.handler,
      remark: stripped.remark,
    };
  });
}

export async function summaryHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const { page, pageSize, skip, take } = pageParams(q);

  const productWhere: Prisma.ProductWhereInput = { active: true };
  if (q.q) {
    productWhere.OR = [
      { sku: { contains: q.q } },
      { name: { contains: q.q } },
      { brand: { contains: q.q } },
      { model: { contains: q.q } },
    ];
  }

  const balanceWhere: Prisma.StockBalanceWhereInput = { product: productWhere };
  if (q.warehouseId) balanceWhere.warehouseId = q.warehouseId;
  if (q.onlyPositive === '1') balanceWhere.qty = { gt: 0 };

  const [items, total] = await Promise.all([
    prisma.stockBalance.findMany({
      where: balanceWhere,
      skip,
      take,
      orderBy: [{ productId: 'asc' }],
      include: {
        product: {
          select: {
            id: true, sku: true, name: true, brand: true, model: true,
            cpu: true, gpu: true, ram: true, disk: true, costCents: true, priceCents: true, minStock: true,
          },
        },
        warehouse: { select: { id: true, code: true, name: true } },
      },
    }),
    prisma.stockBalance.count({ where: balanceWhere }),
  ]);

  return paged(items, total, page, pageSize);
}

export async function serialsHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const { page, pageSize, skip, take } = pageParams(q);

  const where: Prisma.SerialItemWhereInput = {};
  if (q.q) {
    where.OR = [
      { sn: { contains: q.q.toUpperCase() } },
      { remark: { contains: q.q } },
      { product: { name: { contains: q.q } } },
      { product: { sku: { contains: q.q } } },
      { product: { cpu: { contains: q.q } } },
      { product: { gpu: { contains: q.q } } },
    ];
  }
  if (q.status && q.status !== 'ALL') where.status = q.status;
  // VOIDED（撤销采购入库留下的作废档案）默认不出现在库存明细里：
  // 它既不在库也不在外，只是"这台 SN 存在过"的痕迹；要看历史用 /serial/:sn 生命周期。
  else where.status = { not: 'VOIDED' };
  if (q.warehouseId) where.warehouseId = q.warehouseId;
  if (q.productId) where.productId = q.productId;
  if (q.locationId) where.locationId = q.locationId;

  // 精确按序列号查（前缀匹配，扫码枪扫完整 SN 也命中）
  if (q.sn) where.sn = { contains: q.sn.trim().toUpperCase() };

  // 按机器的配置属性查：型号 / CPU / 显卡 / 内存 / 硬盘，都支持模糊匹配
  const productWhere: Prisma.ProductWhereInput = {};
  if (q.model) productWhere.name = { contains: q.model.trim() };
  if (q.cpu) productWhere.cpu = { contains: q.cpu.trim() };
  if (q.gpu) productWhere.gpu = { contains: q.gpu.trim() };
  if (q.ram) productWhere.ram = { contains: q.ram.trim() };
  if (q.disk) productWhere.disk = { contains: q.disk.trim() };
  if (Object.keys(productWhere).length) where.product = productWhere;

  // 库位查询页按库位排序，找"这一排货架有什么"更直观
  const orderBy: Prisma.SerialItemOrderByWithRelationInput[] =
    q.sort === 'location' ? [{ location: { code: 'asc' } }, { sn: 'asc' }] : [{ updatedAt: 'desc' }];

  const [items, total] = await Promise.all([
    prisma.serialItem.findMany({
      where,
      skip,
      take,
      orderBy,
      include: {
        product: { select: { id: true, sku: true, name: true, brand: true, model: true, cpu: true, gpu: true, ram: true, disk: true } },
        warehouse: { select: { id: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
      },
    }),
    prisma.serialItem.count({ where }),
  ]);

  const rows = await attachHandler(items);

  return paged(rows, total, page, pageSize);
}

export async function serialDetailHandler(req: FastifyRequest) {
  const sn = String((req.params as { sn: string }).sn).toUpperCase();
  const serial = await prisma.serialItem.findUnique({
    where: { sn },
    include: {
      // 显式列出，和 `/serials` 用**同一份字段集**（见上面 select）。
      // 以前这里写 `product: true`，同名字段在两个接口里装着不同的东西：
      // 列表给子集、详情给整张表（含 specKey / active / remark / 内部成本价），
      // 于是"详情比列表多几个字段"这件事只在某台机器点开时才暴露，
      // 而前端 types.ts 是手抄 DTO、少字段不会报错、多字段没人用。
      product: { select: { id: true, sku: true, name: true, brand: true, model: true, cpu: true, gpu: true, ram: true, disk: true } },
      warehouse: { select: { id: true, name: true } },
      location: { select: { id: true, code: true, name: true } },
      ledgers: {
        orderBy: { occurredAt: 'asc' },
        include: {
          warehouse: { select: { name: true } },
          // 型号：机器中途可能被改挂到别的型号（撤销重录、VOIDED 复活），
          // 履历里按"当时挂的型号"记，才能和现在对照出差异
          product: { select: { name: true, sku: true } },
          operator: { select: { displayName: true } },
        },
      },
    },
  });
  if (!serial) throw notFound(`序列号 ${sn} 不存在`);

  // 履历页要回答的是"这台机器经历了什么"，光有流水不够：
  //   - 入库人：口径必须和库位查询/补打一致，所以复用 attachHandler，不在这里再拼一遍
  //   - 库位移动：不在流水里（它是独立业务表 LocationMove），漏掉就等于"搬过架子"查不出来
  //   - 现在在谁手上：已售/借出/送修时，出库单上的客户才是答案，光看状态标签没用
  // 库位：流水上只有 locationId（StockLedger 没有到库位的关系，只有这个标量列），
  // 所以按 id 批量查一次再映射。查不到 = 那个库位后来被删了，
  // 这和"当时没归位"是两回事，必须分开显示，不然历史会被读成"机器乱放"。
  const locIds = [...new Set(serial.ledgers.map((l) => l.locationId).filter(Boolean))] as string[];
  const [moves, outOrder, locRows, editRows] = await Promise.all([
    prisma.locationMove.findMany({
      where: { sn },
      orderBy: { at: 'asc' },
      select: { at: true, fromCode: true, toCode: true, operatorName: true, batch: true },
    }),
    serial.outboundOrderNo
      ? prisma.outboundOrder.findUnique({
          where: { orderNo: serial.outboundOrderNo },
          select: { orderNo: true, type: true, dueDate: true, partner: { select: { name: true } } },
        })
      : Promise.resolve(null),
    locIds.length
      ? prisma.location.findMany({ where: { id: { in: locIds } }, select: { id: true, code: true, name: true } })
      : Promise.resolve([]),
    // 档案变更史（改配置 / 成本 / 备注）。它**不在流水里**：一次换绑确实有两腿流水，
    // 但"从 32G 改成 16G"这句话只有 SerialEdit 说得出（改前的值在流水里根本不存在）。
    // 也不在审计日志里——审计有保留期，业务历史不能寄存（见 SerialEdit 的表注释）。
    prisma.serialEdit.findMany({
      where: { sn },
      orderBy: { at: 'asc' },
      select: {
        batch: true, at: true, field: true, fromText: true, toText: true,
        serialStatus: true, operatorName: true, reason: true,
      },
    }),
  ]);
  const locById = new Map(locRows.map((l) => [l.id, l]));

  // 每一笔事件"关联的是哪个客户/供应商"：流水上只有单号，往来单位在单据那边。
  // 原来只有当前那张出库单显示得出客户，历史上借给过谁、从哪家供应商进的货都查不到。
  const bizNos = [...new Set(serial.ledgers.map((l) => l.bizNo).filter(Boolean))] as string[];
  const [inOrders, outOrders] = bizNos.length
    ? await Promise.all([
        prisma.inboundOrder.findMany({
          where: { orderNo: { in: bizNos } },
          select: { orderNo: true, refNo: true, partner: { select: { name: true } } },
        }),
        prisma.outboundOrder.findMany({
          where: { orderNo: { in: bizNos } },
          select: { orderNo: true, dueDate: true, partner: { select: { name: true } } },
        }),
      ])
    : [[], []];
  const byNo = new Map<string, { partner: string | null; refNo: string | null; dueDate: Date | null }>();
  for (const o of inOrders) byNo.set(o.orderNo, { partner: o.partner?.name ?? null, refNo: o.refNo, dueDate: null });
  for (const o of outOrders) {
    const prev = byNo.get(o.orderNo);
    byNo.set(o.orderNo, { partner: o.partner?.name ?? prev?.partner ?? null, refNo: prev?.refNo ?? null, dueDate: o.dueDate });
  }

  const [withHandler] = await attachHandler([serial]);
  return {
    ...withHandler,
    /** 这台机器当前挂在外面时：哪张出库单、什么类型、借给谁、应还日期 */
    holder: outOrder
      ? {
          orderNo: outOrder.orderNo,
          type: outOrder.type,
          typeLabel: OUTBOUND_TYPES[outOrder.type]?.label ?? outOrder.type,
          partner: outOrder.partner?.name ?? null,
          dueDate: outOrder.dueDate,
        }
      : null,
    timeline: serial.ledgers.map((l) => ({
      id: l.id,
      at: l.occurredAt,
      /**
       * 这笔记进流水的真实时刻。撤销腿的 `at` 是被撤销那一笔的时间（作废单在任何口径净额
       * 才都为零），只看 `at` 分不出「出库」和「撤销这笔出库」谁先发生 —— 时间线就会
       * 在两条同刻的记录之间随机排。带上它，界面才排得对、也才说得清为什么这么排。
       */
      recordedAt: l.createdAt,
      direction: l.direction,
      bizType: l.bizType,
      bizNo: l.bizNo,
      warehouse: l.warehouse?.name ?? '-',
      locationId: l.locationId,
      // 有 locationId 却查不到 = 库位已被删除；没有 locationId = 当时就没归位
      location: l.locationId ? (locById.get(l.locationId)?.code ?? null) : null,
      locationName: l.locationId ? (locById.get(l.locationId)?.name ?? null) : null,
      locationGone: !!l.locationId && !locById.has(l.locationId),
      product: l.product?.name ?? null,
      productSku: l.product?.sku ?? null,
      partner: byNo.get(l.bizNo)?.partner ?? null,
      refNo: byNo.get(l.bizNo)?.refNo ?? null,
      dueDate: byNo.get(l.bizNo)?.dueDate ?? null,
      operator: l.operator?.displayName ?? '-',
      remark: l.remark,
    })),
    moves,
    /**
     * 按批次折叠的档案变更（一次提交同时改内存和硬盘，履历上算一条记录）。
     * 每批带上"当时这台机器是什么状态"，因为它决定那一批有没有配一对流水腿 ——
     * 没有这个信息，看到"型号变了"却查不到台数为什么跟着变，就只能去翻流水猜。
     */
    edits: [...new Set(editRows.map((e) => e.batch))].flatMap((batch) => {
      const items = editRows.filter((e) => e.batch === batch);
      const head = items[0];
      if (!head) return [];
      return [{
        batch,
        at: head.at,
        operator: head.operatorName,
        reason: head.reason,
        serialStatus: head.serialStatus,
        items: items.map((e) => ({
          field: e.field,
          label: SERIAL_EDIT_LABELS[e.field as SerialEditFieldKey] ?? e.field,
          from: e.fromText,
          to: e.toText,
        })),
      }];
    }),
  };
}

export async function ledgerHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const { page, pageSize, skip, take } = pageParams(q);

  const where: Prisma.StockLedgerWhereInput = {};
  if (q.productId) where.productId = q.productId;
  if (q.direction && q.direction !== 'ALL') where.direction = q.direction;
  if (q.bizNo) where.bizNo = { contains: q.bizNo };
  if (q.warehouseId) where.warehouseId = q.warehouseId;
  if (q.from || q.to) {
    const occurredAt = dateRange(q.from, q.to);
    if (occurredAt) where.occurredAt = occurredAt;
  }
  if (q.q) {
    // 以前这里是 `{ serialId: { contains: q.q } }` —— `serialId` 是 cuid，操作员输入的是机身上
    // 那个序列号，所以**按 SN 搜流水永远搜不到**（实测：真 SN 返回 0 条，改用内部 id 才出得来），
    // 还顺手对最大的那张表做了一次全表扫。要按 SN 查就得走关系。
    where.OR = [
      { serial: { sn: { contains: q.q.toUpperCase() } } },
      { bizNo: { contains: q.q } },
      { product: { name: { contains: q.q } } },
      { product: { sku: { contains: q.q.toUpperCase() } } },
    ];
  }

  const [items, total] = await Promise.all([
    prisma.stockLedger.findMany({
      where,
      skip,
      take,
      orderBy: { occurredAt: 'desc' },
      include: {
        product: { select: { id: true, sku: true, name: true, cpu: true, gpu: true, ram: true, disk: true } },
        warehouse: { select: { name: true } },
        serial: { select: { sn: true } },
        operator: { select: { displayName: true } },
      },
    }),
    prisma.stockLedger.count({ where }),
  ]);

  return paged(items, total, page, pageSize);
}

export async function resolveHandler(req: FastifyRequest) {
  const body = parse(z.object({ sns: z.array(z.string()).max(LIMITS.serialResolve) }), req.body);
  const sns = [...new Set(body.sns.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];

  const serials = await prisma.serialItem.findMany({
    where: { sn: { in: sns } },
    include: {
      // 补打标签与出库核对都要展示/打印配置，缺了 cpu/gpu/ram/disk 会打出没有配置的标签
      product: {
        select: {
          id: true,
          sku: true,
          name: true,
          brand: true,
          model: true,
          cpu: true,
          gpu: true,
          ram: true,
          disk: true,
          priceCents: true,
          costCents: true,
        },
      },
      location: { select: { id: true, code: true, name: true } },
      warehouse: { select: { id: true, name: true, code: true } },
    },
  });
  // 补打标签走的就是这条：入库人和备注口径必须与 /serials 完全一致，否则顶栏补打出来的
  // 标签会比入库时自动打印少一行「入库人」。
  const withHandler = await attachHandler(serials);
  const map = new Map(withHandler.map((s) => [s.sn, s]));

  return {
    items: sns.map((sn) => {
      const s = map.get(sn);
      return s ? { ...s, found: true } : { sn, found: false };
    }),
  };
}
