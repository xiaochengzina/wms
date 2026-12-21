import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { badRequest, listQuery, notFound, paged, pageParams, parse } from '../lib/http.ts';
import { nextOrderNo } from '../lib/sku.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import {
  specFilterSchema,
  filterColumns,
  filterFromRow,
  inStockWhere,
  previewSpecMatch,
  remainingByLocation,
} from '../services/stocktakeSpec.ts';
import { normalizeSpecFilter } from '../lib/spec-filter.ts';
import { scanItems, summarize } from '../services/stocktakeScan.ts';
import { parseSnList, TX_OPTIONS } from '../services/stock.ts';
import { LIMITS } from '../../shared/constants.ts';

/**
 * 盘点。
 * 只回答两个问题：这个范围里"系统认为应该有哪几台"，以及"实际扫到了哪几台"。
 * 不产生任何库存调整（不写流水、不改余额），差异留给人工判断。
 */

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
        // 列表也要看得出这是专项单：过两周回看，两张 3 台的单长得一模一样，
        // 而其中一张其实只盘某个机型
        filter: filterFromRow(r),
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

  /** 新建盘点：把范围内的在库机器快照下来（可加配置筛选 = 专项盘点） */
  app.post('/', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const body = parse(
      z.object({
        warehouseId: z.string().min(1, '请选择仓库'),
        locationId: z.string().optional().nullable(),
        remark: z.string().max(200).optional().nullable(),
        filter: specFilterSchema.optional().nullable(),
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

    // 五项全空 → null → 普通盘点，行为与从前逐字一致
    const filter = normalizeSpecFilter(body.filter ?? {});

    const serials = await prisma.serialItem.findMany({
      where: inStockWhere(body.warehouseId, body.locationId ?? null, filter),
      include: { product: { select: { id: true, name: true } } },
    });

    if (serials.length === 0) {
      throw badRequest(
        filter
          ? '这个范围里没有符合专项条件的在库机器，不需要盘点（先确认机型/CPU/显卡的写法）'
          : '这个范围里没有在库机器，不需要盘点',
      );
    }

    const created = await writeTx(async (tx) => {
      const code = await nextOrderNo(tx, 'PD');
      return tx.stocktake.create({
        data: {
          code,
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          ...filterColumns(filter),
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
      detail: { code: created.code, expected: serials.length, locationId: body.locationId ?? null, filter },
    });

    // 建单回话也带 `filter` 对象：详情接口给的是 `filter`，这里只回 `filterModel` 五列的话，
    // 同一个概念就有两种形状，前端得写两套取法（本仓库为这类分叉改过好几次）
    return { ...created, filter };
  });

  /**
   * 专项盘点建单前的预览：这批几台、分布在哪些库位各几台。
   * 静态路由必须注册在 `/:id` 之前——Fastify 的基数树会优先匹配静态段，
   * 但把它写在 `/:id` 之后会让读代码的人以为 `match-preview` 会被当成 id。
   */
  app.get('/match-preview', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    if (!q.warehouseId) throw badRequest('请选择仓库');
    const wh = await prisma.warehouse.findUnique({ where: { id: q.warehouseId }, select: { id: true } });
    if (!wh) throw badRequest('仓库不存在');
    if (q.locationId) {
      const loc = await prisma.location.findUnique({ where: { id: q.locationId } });
      if (!loc || loc.warehouseId !== q.warehouseId) throw badRequest('库位不属于所选仓库');
    }
    const filter = normalizeSpecFilter({
      model: q.model,
      cpu: q.cpu,
      gpu: q.gpu,
      ram: q.ram,
      disk: q.disk,
    });
    return previewSpecMatch(q.warehouseId, q.locationId ?? null, filter);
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

    // 明细行只快照了型号名。配置要现查——盘点时靠 CPU/显卡/内存硬盘确认"这台是不是那台"，
    // 同型号不同配置的情况太常见了。
    //
    // **配置去重后单独给一份 `products`，不再逐行挂 `product` 对象**（审查 P2-20）：
    // 万台库里那张 6,030 行的整仓盘点单涉及 207 个不同商品，逐行挂等于把同一份配置复制 6030 遍，
    // 详情响应现量 1,871,369 字节 → 去重后 935,461 字节（每台 310 → 155 字节）。
    // 手机上这就是"点开抽屉转好几秒"的直接原因。行内只留 `productId`，前端拿这张表按 id 查。
    const pids = [...new Set(st.items.map((i) => i.productId).filter(Boolean))] as string[];
    const products = pids.length
      ? await prisma.product.findMany({
          where: { id: { in: pids } },
          select: { id: true, name: true, cpu: true, gpu: true, ram: true, disk: true },
        })
      : [];

    return {
      ...st,
      // `stocktakeId` 每行都重复一遍（它就是 URL 里那个 id），一起去掉
      items: st.items.map(({ stocktakeId: _stocktakeId, ...i }) => i),
      products,
      warehouseName: wh?.name ?? '',
      locationCode: loc?.code ?? null,
      locationName: loc?.name ?? null,
      stat: summarize(st.items),
      // 专项条件原样回吐：抽屉标题要说清"这是针对 R9000P 的专项盘点"，
      // 否则过两天回看，一张 30 台的单和一张 300 台的单长得一模一样
      filter: filterFromRow(st),
      // 库位导航：每个格子应盘几台 / 还剩几台没扫，没盘完的排前面。
      // 只在还没结束时算——结束后这棵树没有意义，且明细可能上千行
      locationHints: st.status === 'DRAFT' ? await remainingByLocation(id) : null,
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

    // 实现搬到了 `services/stocktakeScan.ts`（加专项拦截后这个 handler 会让本文件顶破 400 行）。
    // 端点注册仍留在路由文件里——`docs-drift-check` 静态扫的就是这里。
    const result = await writeTx(
      (tx) => scanItems(tx, { id, filter: filterFromRow(st) }, sns, new Date()),
      TX_OPTIONS,
    );

    // 盘点扫码以前是这个模块里唯一不写审计的写接口 ——
    // "谁在什么时候盘了哪几台"查不到，而盘点对账争议恰恰最需要这条。
    await writeAudit(req, {
      action: 'STOCKTAKE_SCAN',
      targetType: 'Stocktake',
      targetId: id,
      detail: { code: st.code, submitted: sns.length, updated: result.updated, added: result.added, rejected: result.rejected.length },
    });

    return result;
  });

  /** 结束盘点 */
  app.post('/:id/finish', { preHandler: requirePermission('stock:adjust') }, async (req) => {
    const { id } = req.params as { id: string };
    // 抢状态与算台数必须在**同一个事务里**（审查 P2-29）。
    // 以前是先把明细全捞出来算好 stat，再去条件更新 —— 这中间别人扫的码会落进明细，
    // 却不会落进 `expectedCount` / `scannedCount` 这两个缓存列。
    // 详情每次重算所以看着是对的，而列表读缓存列 —— 表现是"列表说盘到 41，点开详情 43"，
    // 且不报错。事务内先抢到再说，读到什么就写什么。
    const { stat, updated, code } = await writeTx(async (tx) => {
      const claimed = await tx.stocktake.updateMany({
        where: { id, status: 'DRAFT' },
        data: { status: 'DONE', finishedAt: new Date() },
      });
      if (claimed.count !== 1) {
        const exists = await tx.stocktake.count({ where: { id } });
        throw exists ? badRequest('这单已经结束了') : notFound('盘点单不存在');
      }
      const items = await tx.stocktakeItem.findMany({
        where: { stocktakeId: id },
        select: { expected: true, scannedAt: true },
      });
      const s = summarize(items);
      await tx.stocktake.update({
        where: { id },
        data: { expectedCount: s.expected, scannedCount: s.scanned },
      });
      const row = await tx.stocktake.findUniqueOrThrow({ where: { id } });
      return { stat: s, updated: row, code: row.code };
    }, TX_OPTIONS);

    await writeAudit(req, {
      action: 'STOCKTAKE_FINISH',
      targetType: 'Stocktake',
      targetId: id,
      detail: { code, ...stat },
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
