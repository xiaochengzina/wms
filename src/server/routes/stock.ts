import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { computeModelStats } from '../services/stats.js';
import { sheetToCsv, sheetToXlsx, sendSheet, type Sheet } from '../lib/sheet.js';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound, pageParams, paged, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { verifyBalances } from '../services/stock.js';
import { parseSnList } from '../services/stock.js';
import { SERIAL_STATUS, OUT_ON_LOAN_STATUS } from '../../shared/constants.js';

export default async function stockRoutes(app: FastifyInstance) {
  /** 按 商品 × 仓库 汇总的库存 */
  app.get('/summary', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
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
    const q = req.query as Record<string, string>;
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

    return paged(items, total, page, pageSize);
  });

  /** 单个序列号的完整生命周期 —— 售后追溯的核心接口 */
  app.get('/serial/:sn', { preHandler: requirePermission('stock:read') }, async (req) => {
    const sn = String((req.params as { sn: string }).sn).toUpperCase();
    const serial = await prisma.serialItem.findUnique({
      where: { sn },
      include: {
        product: true,
        warehouse: { select: { id: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
        ledgers: {
          orderBy: { occurredAt: 'asc' },
          include: {
            warehouse: { select: { name: true } },
            operator: { select: { displayName: true } },
          },
        },
      },
    });
    if (!serial) throw notFound(`序列号 ${sn} 不存在`);

    return {
      ...serial,
      timeline: serial.ledgers.map((l) => ({
        id: l.id,
        at: l.occurredAt,
        direction: l.direction,
        bizType: l.bizType,
        bizNo: l.bizNo,
        warehouse: l.warehouse?.name ?? '-',
        operator: l.operator?.displayName ?? '-',
        remark: l.remark,
      })),
    };
  });

  /** 库存流水 */
  app.get('/ledger', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
    if (q.productId) where.productId = q.productId;
    if (q.direction && q.direction !== 'ALL') where.direction = q.direction;
    if (q.bizNo) where.bizNo = { contains: q.bizNo };
    if (q.warehouseId) where.warehouseId = q.warehouseId;
    if (q.from || q.to) {
      where.occurredAt = {};
      if (q.from) where.occurredAt.gte = new Date(q.from);
      if (q.to) where.occurredAt.lte = new Date(`${q.to} 23:59:59`);
    }
    if (q.q) {
      where.OR = [
        { serialId: { contains: q.q } },
        { product: { name: { contains: q.q } } },
        { product: { sku: { contains: q.q } } },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.stockLedger.findMany({
        where,
        skip,
        take,
        orderBy: { occurredAt: 'desc' },
        include: {
          product: { select: { id: true, sku: true, name: true } },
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

  /** 借出未归还（可筛选逾期） */
  app.get('/loans', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const where: any = { status: 'LOANED' };
    if (q.overdue === '1') {
      const rows = await prisma.serialItem.findMany({
        where,
        include: { product: { select: { sku: true, name: true } }, warehouse: { select: { name: true } } },
      });
      const orders = await prisma.outboundOrder.findMany({
        where: { type: 'LOAN', status: 'CONFIRMED' },
        select: { orderNo: true, dueDate: true, partner: { select: { name: true } } },
      });
      const dueMap = new Map(orders.map((o) => [o.orderNo, o]));
      const now = Date.now();
      return rows
        .map((r) => {
          const o = dueMap.get(r.outboundOrderNo ?? '');
          return {
            ...r,
            dueDate: o?.dueDate ?? null,
            customer: o?.partner?.name ?? null,
            overdueDays: o?.dueDate ? Math.floor((now - o.dueDate.getTime()) / 86400000) : null,
          };
        })
        .filter((r) => r.overdueDays !== null && r.overdueDays > 0)
        .sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0));
    }

    const rows = await prisma.serialItem.findMany({
      where,
      orderBy: { outboundAt: 'desc' },
      include: { product: { select: { sku: true, name: true } } },
    });
    return rows;
  });

  /** 出入库统计（首页图表） */
  app.get('/stats', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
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
      if (r.qty > 0) b.in += r.qty;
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
        serialIds: z.array(z.string().min(1)).min(1, '请先选择要移动的机器').max(500),
        locationId: z.string().min(1, '请选择目标库位'),
      }),
      req.body,
    );

    const target = await prisma.location.findUnique({
      where: { id: body.locationId },
      include: { warehouse: { select: { id: true, name: true } } },
    });
    if (!target) throw badRequest('目标库位不存在');

    const serials = await prisma.serialItem.findMany({
      where: { id: { in: body.serialIds } },
      include: { location: { select: { code: true } }, warehouse: { select: { id: true } } },
    });
    if (serials.length !== body.serialIds.length) throw badRequest('部分机器不存在，请刷新后重试');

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

    await prisma.serialItem.updateMany({
      where: { id: { in: body.serialIds } },
      data: { locationId: target.id },
    });

    await writeAudit(req, {
      action: 'MOVE_LOCATION',
      targetType: 'Location',
      targetId: target.id,
      detail: {
        count: serials.length,
        sns: serials.map((s) => s.sn),
        from: Array.from(new Set(serials.map((s) => s.location?.code ?? '未归位'))).join(','),
        to: target.code,
        warehouse: target.warehouse.name,
      },
    });

    return { moved: serials.length, location: { id: target.id, code: target.code, name: target.name } };
  });

  /**
   * 批量解析序列号。
   * 简化版出库界面靠它实现"扫码即知是哪台机器、在哪个库位"，不用先选商品。
   */
  app.post('/resolve', { preHandler: requirePermission('stock:read') }, async (req) => {
    const body = parse(z.object({ sns: z.array(z.string()).max(500) }), req.body);
    const sns = [...new Set(body.sns.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];

    const serials = await prisma.serialItem.findMany({
      where: { sn: { in: sns } },
      include: {
        product: { select: { id: true, sku: true, name: true, brand: true, model: true, priceCents: true, costCents: true } },
        location: { select: { id: true, code: true, name: true } },
        warehouse: { select: { id: true, name: true, code: true } },
      },
    });
    const map = new Map(serials.map((s) => [s.sn, s]));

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
    const q = req.query as Record<string, string>;
    const scope = q.warehouseId ? { warehouseId: q.warehouseId } : {};

    const [locations, countsByLocation, countsByProduct, countsByWarehouse, inStockAgg, loaned, warehouses, unassigned] =
      await Promise.all([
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
    const q = req.query as Record<string, string>;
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

  /** 在库机型统计导出（Excel / CSV），筛选条件与列表完全一致 */
  for (const [pathname, ext] of [
    ['/model-stats/export.xlsx', 'xlsx'],
    ['/model-stats/export', 'csv'],
  ] as const) {
    app.get(pathname, { preHandler: requirePermission('stock:read') }, async (req, reply) => {
      const q = req.query as Record<string, string>;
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

  const header = ['型号', '品牌', 'CPU', '显卡'];
  const widths = [32, 12, 16, 16];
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
    const row: (string | number)[] = [i.name, i.brand || '', i.cpu || '—', i.gpu || '核显'];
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
    const [warehouses, partners, products] = await Promise.all([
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
        take: 3000,
        select: { id: true, sku: true, name: true, brand: true, model: true, costCents: true, priceCents: true },
      }),
    ]);

    return { warehouses, partners, products };
  });

}
