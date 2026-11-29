import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { badRequest, listQuery, notFound, paged, pageParams, parse } from '../lib/http.ts';
import { nextOrderNo } from '../lib/sku.ts';
import { claimDraft } from '../services/orderSerials.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { parseSnList, TX_OPTIONS } from '../services/stock.ts';
import { LIMITS } from '../../shared/constants.ts';

/**
 * 盘点。
 * 只回答两个问题：这个范围里"系统认为应该有哪几台"，以及"实际扫到了哪几台"。
 * 不产生任何库存调整（不写流水、不改余额），差异留给人工判断。
 */

interface ItemLike {
  expected: boolean;
  scannedAt: Date | null;
}

function summarize(items: ItemLike[]) {
  const expected = items.filter((i) => i.expected).length;
  const scanned = items.filter((i) => i.scannedAt).length;
  const scannedExpected = items.filter((i) => i.expected && i.scannedAt).length;
  const missing = items.filter((i) => i.expected && !i.scannedAt).length;
  const extra = items.filter((i) => !i.expected && i.scannedAt).length;
  return { expected, scanned, scannedExpected, missing, extra };
}

export default async function stocktakeRoutes(app: FastifyInstance) {
  /** 盘点单列表 */
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const where: Prisma.StocktakeWhereInput = {};
    if (q.status && q.status !== 'ALL') where.status = q.status;

    const [rows, total] = await Promise.all([
      prisma.stocktake.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
      }),
      prisma.stocktake.count({ where }),
    ]);

    // stat 用一条 groupBy 聚合出来，而不是把每单的明细行全部载入。
    // 原来 include:{items} 在"20 单 × 每单上千条明细"下会把整张明细表搬进内存，
    // 而列表页每单只需要五个数字。
    //
    // "已扫到多少条"以前靠第二条查询（`scannedAt: { not: null }`）。改成 `_count: { scannedAt: true }`：
    // 它编译成 SQL 的 `COUNT(scannedAt)`，而 COUNT(列) 天然忽略 NULL —— 少一条查询，
    // 也少一处"同层 in + not"（那种组合会让 Prisma 放弃拆分查询，1000 条就 P2029，见约定自检第 15 条）。
    const ids = rows.map((r) => r.id);
    const grouped = ids.length
      ? await prisma.stocktakeItem.groupBy({
          by: ['stocktakeId', 'expected'],
          where: { stocktakeId: { in: ids } },
          _count: { _all: true, scannedAt: true },
        })
      : [];

    const statOf = (id: string) => {
      const g = (expected: boolean) => grouped.find((x) => x.stocktakeId === id && x.expected === expected);
      const scannedOf = (expected: boolean) => g(expected)?._count.scannedAt ?? 0;
      const expected = g(true)?._count._all ?? 0;
      const scannedExpected = scannedOf(true);
      return {
        expected,
        scanned: scannedOf(true) + scannedOf(false),
        scannedExpected,
        missing: expected - scannedExpected,
        extra: g(false)?._count._all ?? 0,
      };
    };

    const [warehouses, locations] = await Promise.all([
      prisma.warehouse.findMany({ select: { id: true, name: true } }),
      prisma.location.findMany({ select: { id: true, code: true, name: true } }),
    ]);
    const whName = new Map(warehouses.map((w) => [w.id, w.name]));
    const locMap = new Map(locations.map((l) => [l.id, l]));

    return paged(
      rows.map((r) => ({
        id: r.id,
        code: r.code,
        status: r.status,
        warehouseName: whName.get(r.warehouseId) ?? '',
        locationCode: r.locationId ? (locMap.get(r.locationId)?.code ?? '') : null,
        locationName: r.locationId ? (locMap.get(r.locationId)?.name ?? '') : null,
        remark: r.remark,
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
        stat: statOf(r.id),
      })),
      total,
      page,
      pageSize,
    );
  });

  /** 新建盘点：把范围内的在库机器快照下来 */
  app.post('/', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const body = parse(
      z.object({
        warehouseId: z.string().min(1, '请选择仓库'),
        locationId: z.string().optional().nullable(),
        remark: z.string().max(200).optional().nullable(),
      }),
      req.body,
    );
    const user = currentUser(req);

    const wh = await prisma.warehouse.findUnique({ where: { id: body.warehouseId } });
    if (!wh) throw badRequest('仓库不存在');

    if (body.locationId) {
      const loc = await prisma.location.findUnique({ where: { id: body.locationId } });
      if (!loc || loc.warehouseId !== body.warehouseId) throw badRequest('库位不属于所选仓库');
    }

    const serials = await prisma.serialItem.findMany({
      where: {
        status: 'IN_STOCK',
        warehouseId: body.warehouseId,
        ...(body.locationId ? { locationId: body.locationId } : {}),
      },
      include: { product: { select: { id: true, name: true } } },
    });

    if (serials.length === 0) {
      throw badRequest('这个范围里没有在库机器，不需要盘点');
    }

    const created = await writeTx(async (tx) => {
      const code = await nextOrderNo(tx, 'PD');
      return tx.stocktake.create({
        data: {
          code,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          status: 'DRAFT',
          expectedCount: serials.length,
          scannedCount: 0,
          createdById: user.id,
          remark: body.remark || null,
          items: {
            create: serials.map((s) => ({
              sn: s.sn,
              productId: s.productId,
              productName: s.product?.name ?? null,
              expected: true,
            })),
          },
        },
      });
    }, TX_OPTIONS);

    await writeAudit(req, {
      action: 'STOCKTAKE_CREATE',
      targetType: 'Stocktake',
      targetId: created.id,
      detail: { code: created.code, expected: serials.length, locationId: body.locationId ?? null },
    });

    return created;
  });

  /** 盘点单详情 */
  app.get('/:id', { preHandler: requirePermission('stock:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const st = await prisma.stocktake.findUnique({
      where: { id },
      include: { items: { orderBy: [{ expected: 'desc' }, { sn: 'asc' }] } },
    });
    if (!st) throw notFound('盘点单不存在');

    const wh = await prisma.warehouse.findUnique({ where: { id: st.warehouseId }, select: { name: true } });
    const loc = st.locationId
      ? await prisma.location.findUnique({ where: { id: st.locationId }, select: { code: true, name: true } })
      : null;

    // 明细行只快照了型号名。配置按 productId 现查现挂：盘点时要靠 CPU/显卡/内存硬盘
    // 确认"这台是不是那台"——同型号不同配置的情况太常见了。
    const pids = [...new Set(st.items.map((i) => i.productId).filter(Boolean))] as string[];
    const prods = pids.length
      ? await prisma.product.findMany({
          where: { id: { in: pids } },
          select: { id: true, name: true, cpu: true, gpu: true, ram: true, disk: true },
        })
      : [];
    const prodById = new Map(prods.map((p) => [p.id, p]));

    return {
      ...st,
      items: st.items.map((i) => ({ ...i, product: i.productId ? (prodById.get(i.productId) ?? null) : null })),
      warehouseName: wh?.name ?? '',
      locationCode: loc?.code ?? null,
      locationName: loc?.name ?? null,
      stat: summarize(st.items),
    };
  });

  /** 扫码：把扫到的序列号标记为已盘；快照里没有的记为"多出来的" */
  app.post('/:id/scan', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ sns: z.union([z.array(z.string()), z.string()]) }), req.body);
    const sns = parseSnList(body.sns);
    if (sns.length === 0) throw badRequest('没有识别到序列号');
    // 一次粘几万条是会把事务拖死的（原来逐条 update + 逐条 create，两条循环各一次往返）。
    // 上限来自 shared/LIMITS：扫码枪一次扫一整架也够用，超了就分批。
    // 提示语里的数字和被拦的数字必须是同一个值，所以两处都读常量。
    if (sns.length > LIMITS.stocktakeScan) {
      throw badRequest(`一次最多登记 ${LIMITS.stocktakeScan} 条，当前 ${sns.length} 条，请分批`);
    }

    const st = await prisma.stocktake.findUnique({ where: { id } });
    if (!st) throw notFound('盘点单不存在');
    if (st.status !== 'DRAFT') throw badRequest('这单已经结束了，不能再扫');

    const now = new Date();
    const result = await writeTx(async (tx) => {
      // 上面那句 `st.status !== 'DRAFT'` 读在事务外，挡不住"我扫的同时别人点了结束"：
      // 真到这一步，一张已 DONE 的单会被追加明细、`scannedCount` 也不再等于明细行数，
      // 导出的差异表与实际记录就对不上了。事务内用条件 UPDATE 再抢一次状态。
      if (!(await claimDraft(tx, 'stocktake', id))) {
        throw badRequest('这单在这期间已结束或作废，不能再登记扫码');
      }
      const existing = await tx.stocktakeItem.findMany({ where: { stocktakeId: id, sn: { in: sns } } });
      const bySn = new Map(existing.map((i) => [i.sn, i]));

      // 已有的：一条 updateMany 批量标记（原来是 for 循环逐条 update，
      // 既是 N 次数据库往返，也不是原子操作）
      const mark = await tx.stocktakeItem.updateMany({
        where: { stocktakeId: id, sn: { in: sns }, scannedAt: null },
        data: { scannedAt: now },
      });
      const updated = mark.count;

      // 快照里没有的：查一下系统里是不是真有这台，附带型号方便判断
      const missingSns = sns.filter((sn) => !bySn.has(sn));
      let added = 0;
      if (missingSns.length) {
        const serials = await tx.serialItem.findMany({
          where: { sn: { in: missingSns } },
          include: { product: { select: { id: true, name: true } } },
        });
        const serialBySn = new Map(serials.map((s) => [s.sn, s]));
        const created = await tx.stocktakeItem.createMany({
          data: missingSns.map((sn) => {
            const s = serialBySn.get(sn);
            return {
              stocktakeId: id,
              sn,
              expected: false,
              scannedAt: now,
              productId: s?.productId ?? null,
              productName: s?.product?.name ?? null,
            };
          }),
          // 注：SQLite 的 createMany 不支持 skipDuplicates（Prisma 类型里就是 never），
          // 并发重复提交会撞 (stocktakeId, sn) 唯一约束报 409 —— 与原来逐条 create 的行为一致。
        });
        added = created.count;
      }

      const items = await tx.stocktakeItem.findMany({ where: { stocktakeId: id }, select: { expected: true, scannedAt: true } });
      const stat = summarize(items);
      await tx.stocktake.update({ where: { id }, data: { scannedCount: stat.scanned } });
      return { updated, added, stat };
    }, TX_OPTIONS);

    // 盘点扫码以前是这个模块里唯一不写审计的写接口 ——
    // "谁在什么时候盘了哪几台"查不到，而盘点对账争议恰恰最需要这条。
    await writeAudit(req, {
      action: 'STOCKTAKE_SCAN',
      targetType: 'Stocktake',
      targetId: id,
      detail: { code: st.code, submitted: sns.length, updated: result.updated, added: result.added },
    });

    return result;
  });

  /** 结束盘点 */
  app.post('/:id/finish', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const { id } = req.params as { id: string };
    const st = await prisma.stocktake.findUnique({ where: { id }, include: { items: true } });
    if (!st) throw notFound('盘点单不存在');
    if (st.status !== 'DRAFT') throw badRequest('这单已经结束了');

    const stat = summarize(st.items);
    // 条件更新：并发双击"结束"时只有一次真正改到状态（与单据确认/撤销同一套防线）
    const claimed = await queuedWrite(() => prisma.stocktake.updateMany({
      where: { id, status: 'DRAFT' },
      data: {
        status: 'DONE',
        finishedAt: new Date(),
        expectedCount: stat.expected,
        scannedCount: stat.scanned,
      },
    }));
    if (claimed.count !== 1) throw badRequest('这单已经结束了');
    const updated = await prisma.stocktake.findUniqueOrThrow({ where: { id } });

    await writeAudit(req, {
      action: 'STOCKTAKE_FINISH',
      targetType: 'Stocktake',
      targetId: id,
      detail: { code: st.code, ...stat },
    });

    return { ...updated, stat };
  });

  /** 作废盘点单（不想要了，不影响任何库存） */
  app.post('/:id/cancel', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const { id } = req.params as { id: string };
    const st = await prisma.stocktake.findUnique({ where: { id } });
    if (!st) throw notFound('盘点单不存在');
    if (st.status === 'CANCELLED') throw badRequest('这单已经作废了');

    const claimed = await queuedWrite(() => prisma.stocktake.updateMany({
      where: { id, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', finishedAt: new Date() },
    }));
    if (claimed.count !== 1) throw badRequest('这单已经作废了');
    const updated = await prisma.stocktake.findUniqueOrThrow({ where: { id } });
    await writeAudit(req, { action: 'STOCKTAKE_CANCEL', targetType: 'Stocktake', targetId: id, detail: { code: st.code } });
    return updated;
  });
}
