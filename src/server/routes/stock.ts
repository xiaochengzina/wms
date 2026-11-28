import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { computeModelStats } from '../services/stats.ts';
import { assertLocationCapacity } from '../services/capacity.ts';
import { sheetToCsv, sheetToXlsx, sendSheet, type Sheet } from '../lib/sheet.ts';
import { prisma, writeTx } from '../db.ts';
import { badRequest, conflict, endOfDay, listQuery, notFound, pageParams, paged, parse, toDate } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { verifyBalances } from '../services/stock.ts';
import { TX_OPTIONS } from '../services/stock.ts';
import { SERIAL_STATUS, LIMITS, OUT_ON_LOAN_STATUS, OUTBOUND_TYPES } from '../../shared/constants.ts';
import { handlerFromRemark, orderHandler } from '../../shared/remark.ts';

/** 下拉选项一次最多带多少个商品；超过就标记 productsTruncated，让前端提示改用搜索 */
const PRODUCTS_OPTIONS_LIMIT = LIMITS.optionsProducts;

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
  const orderNos = Array.from(new Set(items.map((i) => i.inboundOrderNo).filter(Boolean))) as string[];
  const orders = orderNos.length
    ? await prisma.inboundOrder.findMany({
        where: { orderNo: { in: orderNos } },
        select: { orderNo: true, handler: true, extra: true, remark: true },
      })
    : [];
  const orderByNo = new Map(orders.map((o) => [o.orderNo, o]));
  return items.map((i) => {
    const stripped = handlerFromRemark(i.remark);
    const order = i.inboundOrderNo ? orderByNo.get(i.inboundOrderNo) : undefined;
    return { ...i, handler: (order ? orderHandler(order) : null) ?? stripped.handler, remark: stripped.remark };
  });
}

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

export default async function stockRoutes(app: FastifyInstance) {
  /** 按 商品 × 仓库 汇总的库存 */
  app.get('/summary', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const productWhere: any = { active: true };
    if (q.q) {
      productWhere.OR = [
        { sku: { contains: q.q } },
        { name: { contains: q.q } },
        { brand: { contains: q.q } },
        { model: { contains: q.q } },
      ];
    }

    const balanceWhere: any = { product: productWhere };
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
  });

  /** 序列号级库存明细 —— 回答"这一台现在在哪" */
  app.get('/serials', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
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
    const productWhere: any = {};
    if (q.model) productWhere.name = { contains: q.model.trim() };
    if (q.cpu) productWhere.cpu = { contains: q.cpu.trim() };
    if (q.gpu) productWhere.gpu = { contains: q.gpu.trim() };
    if (q.ram) productWhere.ram = { contains: q.ram.trim() };
    if (q.disk) productWhere.disk = { contains: q.disk.trim() };
    if (Object.keys(productWhere).length) where.product = productWhere;

    // 库位查询页按库位排序，找"这一排货架有什么"更直观
    const orderBy: any =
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
  });

  /** 单个序列号的完整生命周期 —— 售后追溯的核心接口 */
  app.get('/serial/:sn', { preHandler: requirePermission('stock:read') }, async (req) => {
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
    const locIds = [...new Set(serial.ledgers.map((l: any) => l.locationId).filter(Boolean))] as string[];
    const [moves, outOrder, locRows] = await Promise.all([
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
    ]);
    const locById = new Map(locRows.map((l: any) => [l.id, l]));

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
    };
  });

  /** 库存流水 */
  app.get('/ledger', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
    if (q.productId) where.productId = q.productId;
    if (q.direction && q.direction !== 'ALL') where.direction = q.direction;
    if (q.bizNo) where.bizNo = { contains: q.bizNo };
    if (q.warehouseId) where.warehouseId = q.warehouseId;
    if (q.from || q.to) {
      where.occurredAt = {};
      if (q.from) where.occurredAt.gte = toDate(q.from, '起始日期');
      if (q.to) where.occurredAt.lte = endOfDay(q.to);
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
  });

  /** 对账：流水汇总 vs 余额表 */
  app.get('/verify', { preHandler: requirePermission('stock:read') }, async () => {
    return verifyBalances();
  });

  /** 出入库统计（首页图表） */
  app.get('/stats', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const days = Math.min(90, Math.max(7, Number(q.days ?? 14)));

    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - days + 1);

    const rows = await prisma.stockLedger.findMany({
      where: { occurredAt: { gte: since } },
      select: { occurredAt: true, direction: true, qty: true },
    });

    const buckets = new Map<string, { date: string; in: number; out: number }>();
    for (let i = 0; i < days; i += 1) {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      const key = `${d.getMonth() + 1}/${d.getDate()}`;
      buckets.set(key, { date: key, in: 0, out: 0 });
    }
    for (const r of rows) {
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
  });

  /**
   * 移动库位：把已在库的机器从一个库位挪到另一个库位。
   * 只改库位归属，不产生库存数量变化（同仓库内移动），因此不写 StockLedger，
   * 但必须写审计日志——否则以后谁挪的都查不到。
   */
  app.post('/move-location', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const body = parse(
      z.object({
        serialIds: z.array(z.string().min(1)).min(1, '请先选择要移动的机器').max(LIMITS.serialResolve),
        locationId: z.string().min(1, '请选择目标库位'),
      }),
      req.body,
    );

    const target = await prisma.location.findUnique({
      where: { id: body.locationId },
      include: { warehouse: { select: { id: true, name: true } } },
    });
    if (!target) throw badRequest('目标库位不存在');

    // 校验与写入放进同一个事务，并且写入带条件：
    // 原来先 for 循环校验、再 updateMany({where:{id}}) —— 校验与写入之间若并发出库，
    // 会把一台刚变成「已售」的机器悄悄改了库位（与确认/撤销那两处是同一类问题）。
    // 先去重：界面理论上不给重复项，但一旦给了（连点、脚本重放），原来的
    // `serials.length !== body.serialIds.length` 会把"重复 id"报成「部分机器不存在」——
    // 一个和真实原因完全无关的提示，人只会以为是数据坏了。
    const wanted = [...new Set(body.serialIds)];
    const moved = await writeTx(
      async (tx) => {
        const serials = await tx.serialItem.findMany({
          where: { id: { in: wanted } },
          include: { location: { select: { code: true } }, warehouse: { select: { id: true } } },
        });
        if (serials.length !== wanted.length) throw badRequest('部分机器不存在，请刷新后重试');

        for (const s of serials) {
          if (s.status !== 'IN_STOCK') {
            throw conflict(`序列号 ${s.sn} 当前状态为「${SERIAL_STATUS[s.status]?.label ?? s.status}」，只有在库机器可以移动`);
          }
          if (s.warehouseId !== target.warehouseId) {
            throw conflict(`序列号 ${s.sn} 不在同一个仓库，跨仓请用「调拨出库」`);
          }
          if (s.locationId === target.id) {
            throw conflict(`序列号 ${s.sn} 已经在库位 ${target.code} 里了`);
          }
        }

        // 目标库位有上限时，一次要搬进去的台数必须装得下
        await assertLocationCapacity(tx, {
          locationId: target.id,
          need: serials.length,
        });

        const res = await tx.serialItem.updateMany({
          where: {
            id: { in: body.serialIds },
            status: 'IN_STOCK',
            warehouseId: target.warehouseId,
          },
          data: { locationId: target.id },
        });
        if (res.count !== wanted.length) {
          // 条件没全命中说明中途状态变了；抛错让上面已写的部分一起回滚
          throw conflict('部分机器的状态或仓库在这期间发生了变化，请刷新后重试');
        }

        // 业务事实单独落表，一台一行。审计日志那边照写（"谁在什么时候动了"的追溯），
        // 但界面的「库位移动记录」读这张表 —— 审计日志的保留期不该能带走业务数据。
        const batch = randomUUID();
        await tx.locationMove.createMany({
          data: serials.map((s: any) => ({
            batch,
            sn: s.sn,
            productId: s.productId,
            warehouseId: target.warehouseId,
            fromLocationId: s.locationId,
            fromCode: s.location?.code ?? '未归位',
            toLocationId: target.id,
            toCode: target.code,
            operatorId: req.user?.id ?? null,
            operatorName: req.user?.displayName ?? '未知',
          })),
        });
        return { count: res.count, serials };
      },
      TX_OPTIONS,
    );

    await writeAudit(req, {
      action: 'MOVE_LOCATION',
      targetType: 'Location',
      targetId: target.id,
      detail: {
        count: moved.serials.length,
        sns: moved.serials.map((s: any) => s.sn),
        from: Array.from(new Set(moved.serials.map((s: any) => s.location?.code ?? '未归位'))).join(','),
        to: target.code,
        warehouse: target.warehouse.name,
      },
    });

    return { moved: moved.count, location: { id: target.id, code: target.code, name: target.name } };
  });

  /**
   * 批量解析序列号。
   * 简化版出库界面靠它实现"扫码即知是哪台机器、在哪个库位"，不用先选商品。
   */
  app.post('/resolve', { preHandler: requirePermission('stock:read') }, async (req) => {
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
  });

  /**
   * 库存大屏的聚合数据。
   * 一次请求拿全：总量、各仓库、各库位、各机型，避免大屏轮询时打一堆接口。
   */
  app.get('/screen', { preHandler: requirePermission('stock:read') }, async (req) => {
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
            WHERE ${trendWhere.join(' AND ')}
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
  });

  /**
   * 在库机型统计（只统计，不改任何数据）。
   *
   * 默认按「型号 + CPU + 显卡」分组；byRam / byDisk 传 1 再按内存、硬盘细分。
   * 返回按数量从多到少排好的分组，前端可以自己再切换正序/倒序。
   */
  app.get('/model-stats', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const byRam = q.byRam === '1' || q.byRam === 'true';
    const byDisk = q.byDisk === '1' || q.byDisk === 'true';

    const stats = await computeModelStats({ warehouseId: q.warehouseId, byRam, byDisk });
    const items = [...stats.items].sort((a, b) =>
      q.sort === 'asc' ? a.qty - b.qty || a.name.localeCompare(b.name) : b.qty - a.qty || a.name.localeCompare(b.name),
    );

    return {
      ...stats,
      items,
      byRam,
      byDisk,
      sort: q.sort === 'asc' ? 'asc' : 'desc',
    };
  });

  /**
   * 在库机型统计导出（Excel / CSV），筛选条件与列表完全一致。
   *
   * docs-endpoints: GET /api/stock/model-stats/export.xlsx, GET /api/stock/model-stats/export
   * ↑ 这两个是循环里动态注册的，scripts/docs-drift-check.mjs 静态扫不出来，
   *   所以在这里显式声明给文档自检看；改路径时这行要一起改，否则自检会报"文档有代码无"。
   */
  for (const [pathname, ext] of [
    ['/model-stats/export.xlsx', 'xlsx'],
    ['/model-stats/export', 'csv'],
  ] as const) {
    app.get(pathname, { preHandler: requirePermission('stock:read') }, async (req, reply) => {
      const q = listQuery(req);
      const byRam = q.byRam === '1' || q.byRam === 'true';
      const byDisk = q.byDisk === '1' || q.byDisk === 'true';
      const sheet = await buildModelSheet({ warehouseId: q.warehouseId, byRam, byDisk, sort: q.sort });

      if (ext === 'xlsx') {
        const buffer = await sheetToXlsx(sheet);
        sendSheet(reply, sheet, 'xlsx');
        return reply.send(buffer);
      }
      sendSheet(reply, sheet, 'csv');
      return reply.send(sheetToCsv(sheet));
    });
  }
}

/**
 * 把在库机型统计拼成一张可导出的表。
 *
 * 与页面显示保持一致：内存/硬盘列只有在勾选了对应细分时才出现；
 * 末尾补一行「合计」，方便直接拿去汇报。
 */
async function buildModelSheet(opts: {
  warehouseId?: string;
  byRam: boolean;
  byDisk: boolean;
  sort?: string;
}): Promise<Sheet> {
  const stats = await computeModelStats({ warehouseId: opts.warehouseId, byRam: opts.byRam, byDisk: opts.byDisk });
  const items = [...stats.items].sort((a, b) =>
    opts.sort === 'asc' ? a.qty - b.qty || a.name.localeCompare(b.name) : b.qty - a.qty || a.name.localeCompare(b.name),
  );

  const header = ['型号', 'CPU', '显卡'];
  const widths = [34, 16, 16];
  if (opts.byRam) {
    header.push('内存');
    widths.push(10);
  }
  if (opts.byDisk) {
    header.push('硬盘');
    widths.push(14);
  }
  header.push('在库数量', '占比(%)', '在库成本(元)');
  widths.push(10, 10, 14);

  const rows: (string | number)[][] = items.map((i) => {
    const row: (string | number)[] = [i.name, i.cpu || '—', i.gpu || '核显'];
    if (opts.byRam) row.push(i.ram || '');
    if (opts.byDisk) row.push(i.disk || '');
    row.push(
      i.qty,
      stats.totalQty ? Number(((i.qty / stats.totalQty) * 100).toFixed(1)) : 0,
      Number((i.costCents / 100).toFixed(2)),
    );
    return row;
  });

  // 合计行：前面留空，最后三列填合计数
  const emptyLead = header.length - 3;
  rows.push([
    '合计',
    ...Array(Math.max(0, emptyLead - 1)).fill(''),
    stats.totalQty,
    100,
    Number((stats.totalCostCents / 100).toFixed(2)),
  ]);

  return { name: '在库机型统计', header, widths, rows };
}

/** 供前端下拉框使用的基础数据 */
export async function optionRoutes(app: FastifyInstance) {
  app.get('/options', { preHandler: requirePermission('stock:read') }, async () => {
    // 超过上限必须说出来，不能静默截断 —— 下拉框缺项比报错更难查。
    // count 一起进 Promise.all：它原本串行跟在后面，等于白等一次往返。
    const [warehouses, partners, products, productsTotal] = await Promise.all([
      prisma.warehouse.findMany({
        where: { active: true },
        orderBy: { createdAt: 'asc' },
        include: { locations: { where: { active: true }, orderBy: { code: 'asc' } } },
      }),
      prisma.partner.findMany({
        where: { active: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, type: true, code: true },
      }),
      prisma.product.findMany({
        where: { active: true },
        orderBy: { createdAt: 'desc' },
        take: PRODUCTS_OPTIONS_LIMIT + 1,
        select: { id: true, sku: true, name: true, brand: true, model: true, costCents: true, priceCents: true },
      }),
      prisma.product.count({ where: { active: true } }),
    ]);

    const productsTruncated = products.length > PRODUCTS_OPTIONS_LIMIT;
    return {
      warehouses,
      partners,
      products: productsTruncated ? products.slice(0, PRODUCTS_OPTIONS_LIMIT) : products,
      productsTotal,
      productsTruncated,
    };
  });

}
