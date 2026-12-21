/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { prisma } from '../../db.ts';
import { dateRange, listQuery, paged, pageParams, parse } from '../../lib/http.ts';
import { specProductWhere } from '../../lib/spec-filter.ts';
import { z } from 'zod';
import { LIMITS } from '../../../shared/constants.ts';
import { docStatusMap, LEDGER_NON_BUSINESS_BIZ_TYPES } from '../../services/stock.ts';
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

  // 按机器的配置属性查：型号 / CPU / 显卡 / 内存 / 硬盘，都支持模糊匹配。
  // 谓词住在 `lib/spec-filter.ts`，专项盘点用的是**同一份**——两边口径不一致的话，
  // 表现是"库位查询找得到的机器，盘点说没有"，而它不报错。
  const productWhere = specProductWhere(q);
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

  // `business=1`（大屏「最近出入库」用）：只列真发生了业务的流水。
  // 两类东西必须排除，它们和业务腿长得一模一样（有方向、有台数、有单号）：
  //   ① 撤销写的反向腿、换绑写的那一对账目腿——留着就是"撤回一张入库单，大屏多出一条出库"；
  //   ② 作废单的原始腿——那张单已经不算了。
  // ① 能进 SQL（只有四个值），② 进不了：流水表上没有单据外键，只能按 `bizNo` 回查单据状态，
  // 而那正是 `docStatusMap` 在 JS 侧做的事（趋势用 SQL 片段，同一口径由 test:api 的断言钉住）。
  // 所以先多取一批候选、筛完再切回 pageSize：这一档**不参与翻页**，
  // `total` 仍是查询条件下的总条数（大屏那张表 pagination=false，只取最近几条）。
  const businessOnly = q.business === '1';
  if (businessOnly) where.bizType = { notIn: [...LEDGER_NON_BUSINESS_BIZ_TYPES] };

  const [found, total] = await Promise.all([
    prisma.stockLedger.findMany({
      where,
      skip,
      take: businessOnly ? Math.min(take * 6, LIMITS.pageSizeMax) : take,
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

  let items = found;
  if (businessOnly) {
    const statuses = await docStatusMap(prisma, found.map((r) => r.bizNo));
    items = found.filter((r) => statuses.get(r.bizNo) !== 'CANCELLED').slice(0, take);
  }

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
