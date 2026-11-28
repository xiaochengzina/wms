/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import type { FastifyRequest } from 'fastify';
import { prisma, writeTx } from '../../db.ts';
import { badRequest, conflict, parse } from '../../lib/http.ts';
import { writeAudit } from '../../lib/audit.ts';
import { TX_OPTIONS } from '../../services/stock.ts';
import { assertLocationCapacity } from '../../services/capacity.ts';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { SERIAL_STATUS, LIMITS } from '../../../shared/constants.ts';

export async function moveLocationHandler(req: FastifyRequest) {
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
}
