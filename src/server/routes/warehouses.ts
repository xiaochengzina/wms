import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { conflict, notFound, parse } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';

const warehouseSchema = z.object({
  code: z.string().trim().min(1, '仓库编码不能为空').max(30),
  name: z.string().trim().min(1, '仓库名称不能为空').max(80),
  address: z.string().trim().max(200).optional().nullable(),
  manager: z.string().trim().max(60).optional().nullable(),
  active: z.boolean().default(true),
});

const locationSchema = z.object({
  code: z.string().trim().min(1, '库位编码不能为空').max(30),
  name: z.string().trim().min(1, '库位名称不能为空').max(80),
  active: z.boolean().default(true),
  /**
   * 容量上限：null / 不传 = 无限制；数字 = 该库位上最多能放几台在库机器。
   * 故意不收 0 —— 想封一个库位应该用"停用"，把上限设成 0 既拦不住已在架上的机器，
   * 又会让界面上出现一个"限容 0 台却还有 3 台"的怪状态。
   */
  capacity: z.number().int('容量必须是整数台数').min(1, '容量至少 1 台；要封住这个库位请改成停用').nullable().optional(),
});

export default async function warehouseRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- 仓库
  app.get('/', { preHandler: requirePermission('warehouse:read') }, async () => {
    const items = await prisma.warehouse.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        _count: { select: { locations: true, serials: true } },
      },
    });
    return items.map((w) => ({
      ...w,
      locationCount: w._count.locations,
      serialCount: w._count.serials,
      _count: undefined,
    }));
  });

  app.post('/', { preHandler: requirePermission('warehouse:write') }, async (req) => {
    const body = parse(warehouseSchema, req.body);
    const dup = await prisma.warehouse.findUnique({ where: { code: body.code } });
    if (dup) throw conflict(`仓库编码 ${body.code} 已存在`);
    // 单条写也要排队：SQLite 只有一个写者，不排队的写既等不到看门狗计时、
    // 也会在被长事务占住时撞 5 秒 busy_timeout 变成裸 500（见 services/writeQueue.ts）
    const wh = await queuedWrite(() => prisma.warehouse.create({ data: body }));
    await writeAudit(req, { action: 'WAREHOUSE_CREATE', targetType: 'Warehouse', targetId: wh.id, detail: body });
    return wh;
  });

  app.put('/:id', { preHandler: requirePermission('warehouse:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(warehouseSchema.partial(), req.body);
    const existing = await prisma.warehouse.findUnique({ where: { id } });
    if (!existing) throw notFound('仓库不存在');
    if (body.code && body.code !== existing.code) {
      const dup = await prisma.warehouse.findUnique({ where: { code: body.code } });
      if (dup) throw conflict(`仓库编码 ${body.code} 已被占用`);
    }
    const wh = await queuedWrite(() => prisma.warehouse.update({ where: { id }, data: body }));
    await writeAudit(req, { action: 'WAREHOUSE_UPDATE', targetType: 'Warehouse', targetId: id, detail: body });
    return wh;
  });

  // ---------------------------------------------------------------- 库位
  app.get('/:id/locations', { preHandler: requirePermission('warehouse:read') }, async (req) => {
    const { id } = req.params as { id: string };
    return prisma.location.findMany({ where: { warehouseId: id }, orderBy: { code: 'asc' } });
  });

  app.post('/:id/locations', { preHandler: requirePermission('warehouse:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(locationSchema, req.body);
    const wh = await prisma.warehouse.findUnique({ where: { id } });
    if (!wh) throw notFound('仓库不存在');

    const dup = await prisma.location.findUnique({ where: { warehouseId_code: { warehouseId: id, code: body.code } } });
    if (dup) throw conflict(`库位编码 ${body.code} 在该仓库中已存在`);

    const loc = await queuedWrite(() => prisma.location.create({ data: { ...body, warehouseId: id } }));
    await writeAudit(req, { action: 'LOCATION_CREATE', targetType: 'Location', targetId: loc.id, detail: body });
    return loc;
  });

  app.put('/:id/locations/:locationId', { preHandler: requirePermission('warehouse:write') }, async (req) => {
    const { id, locationId } = req.params as { id: string; locationId: string };
    const body = parse(locationSchema.partial(), req.body);
    // 必须确认这个库位真的属于路径上那个仓库：原来直接按 locationId 更新、整个没用过 :id，
    // 任何有 warehouse:write 的角色都能改到别人仓库的库位（同文件删除分支是有这道守卫的）
    const before = await prisma.location.findUnique({ where: { id: locationId } });
    if (!before) throw notFound('库位不存在');
    if (before.warehouseId !== id) throw notFound('库位不属于该仓库');
    const loc = await queuedWrite(() => prisma.location.update({ where: { id: locationId }, data: body }));
    await writeAudit(req, { action: 'LOCATION_UPDATE', targetType: 'Location', targetId: locationId, detail: body });
    return loc;
  });

  app.delete('/:id/locations/:locationId', { preHandler: requirePermission('warehouse:write') }, async (req) => {
    const { id, locationId } = req.params as { id: string; locationId: string };

    const loc = await prisma.location.findUnique({ where: { id: locationId } });
    if (!loc) throw notFound('库位不存在');
    if (loc.warehouseId !== id) throw notFound('库位不属于该仓库');

    // 「先数一遍再删」中间有窗口：并发的移库可以在这两条语句之间把机器搬进来，
    // 而 `SerialItem.locationId` 的外键是 `ON DELETE SET NULL`（见 init 迁移）——
    // 于是删除照样成功，那几台机器**静默变成未归位**，正是下面这句话想防的事。
    // 写队列同一时刻只放一个写进引擎，所以把"数"和"删"收进同一个 writeTx 就消除了窗口。
    await writeTx(async (tx) => {
      const used = await tx.serialItem.count({ where: { locationId } });
      if (used > 0) {
        throw conflict(`库位 ${loc.code} 上还有 ${used} 台机器，请先移到别的库位再删除`);
      }
      return tx.location.delete({ where: { id: locationId } });
    });
    await writeAudit(req, {
      action: 'LOCATION_DELETE',
      targetType: 'Location',
      targetId: locationId,
      detail: { code: loc.code, name: loc.name, warehouseId: loc.warehouseId },
    });
    return { ok: true };
  });
}
