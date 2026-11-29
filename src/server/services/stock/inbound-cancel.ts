/**
 * 入库撤销：以流水为准找回本单动过的机器，反向冲销 + 回滚余额，再把机器归位。
 * 采购撤销转 VOIDED（不删档）；归还/退货类撤销回放流水，回到"归还前"的状态。
 */

import {writeTx, type Tx} from '../../db.ts';
import { conflict, notFound } from '../../lib/http.ts';
import { releaseHolds } from '../orderSerials.ts';
import { INBOUND_TYPES, OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { TX_OPTIONS, statusLabel, bookingTimeOf, bumpBalance, docStatusMap, validLedgerRows } from './shared.ts';
import { Prisma } from '@prisma/client';
import type { OpCtx } from './shared.ts';

export async function cancelInboundOrder(orderId: string, ctx: OpCtx, executor?: Tx) {
  if (executor) return cancelInboundTx(executor, orderId, ctx);
  return writeTx((tx) => cancelInboundTx(tx, orderId, ctx), TX_OPTIONS);
}

async function cancelInboundTx(tx: Tx, orderId: string, ctx: OpCtx) {
  const order = await tx.inboundOrder.findUnique({
    where: { id: orderId },
    include: { lines: { include: { product: true, serials: true } } },
  });
  if (!order) throw notFound('入库单不存在');
  if (order.status === 'CANCELLED') throw conflict('单据已作废，无需重复操作');

  // 并发双击防线：原子地把单据置为 CANCELLED，抢不到的那次直接失败。
  // 必须抢在冲销之前 —— 同一张单被并发撤销两次会写两批反向流水，余额被多扣一倍，
  // 而这两批流水各自都合法，对账（不变量 A/C）都查不出来。
  // 中途任何校验失败，本事务回滚，状态一起退回原样。
  const claim = await tx.inboundOrder.updateMany({
    where: { id: orderId, status: { not: 'CANCELLED' } },
    data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
  });
  if (claim.count !== 1) throw conflict('单据已作废，无需重复操作');

  // 草稿被撤销时必须释放 heldSn 占位，否则那台机器永远进不了新草稿；
  // 已确认的单在确认时就释放过了，这里再跑一次是空操作。
  await releaseHolds(tx, 'IN', orderId);

  // 草稿直接作废，不涉及库存
  if (order.status === 'DRAFT') {
    return tx.inboundOrder.update({
      where: { id: orderId },
      data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
    });
  }

  // ---------- 本单动了哪些机器：以流水为准（流水是唯一真相） ----------
  // 旧实现按 SerialItem.inboundOrderNo 反查：机器归还入库后该字段会被新单覆盖，
  // 老采购单撤销就会"漏掉"这台机器，作废单的流水净额不再为零。改成查本单的 IN 流水。
  const forwardRows = await tx.stockLedger.findMany({
    where: { bizNo: order.orderNo, direction: 'IN' },
    select: { serialId: true },
  });
  const serialIds = [...new Set(forwardRows.map((r) => r.serialId).filter(Boolean) as string[])];
  if (serialIds.length === 0) throw conflict('未找到该单入库的序列号，无法撤销');
  const serials = await tx.serialItem.findMany({ where: { id: { in: serialIds } } });

  // ---------- 通用防线：本单确认之后，这些机器还被别的"有效"单据动过吗？ ----------
  // 旧逻辑靠"状态恰好没变"来判断，归还/退货类只能整体拒绝；
  // 现在统一查流水，任何后续挂过非作废单据的机器都不允许撤销。
  const laterRows = await tx.stockLedger.findMany({
    where: {
      serialId: { in: serialIds },
      bizNo: { not: order.orderNo },
      createdAt: { gte: order.confirmedAt ?? order.createdAt },
    },
    select: { serialId: true, bizNo: true },
  });
  const laterStatus = await docStatusMap(tx, laterRows.map((r) => r.bizNo));
  for (const r of laterRows) {
    if (laterStatus.get(r.bizNo) !== 'CANCELLED') {
      const s = serials.find((x) => x.id === r.serialId);
      throw conflict(
        `序列号 ${s?.sn ?? r.serialId} 在本单之后还有有效业务（单据 ${r.bizNo}），不能撤销本单，请先作废后续单据`,
      );
    }
  }

  // 机器当前归属必须还挂着本单（防止本单之后有草稿在途、或数据被外部改过）
  for (const s of serials) {
    if (s.inboundOrderNo !== order.orderNo) {
      throw conflict(`序列号 ${s.sn} 已续接到新的入库单（${s.inboundOrderNo ?? '无'}），不能撤销本单`);
    }
    if (order.type === 'PURCHASE' && (s.status !== 'IN_STOCK' || s.outboundOrderNo)) {
      throw conflict(
        `序列号 ${s.sn} 已发生后续业务（状态：${statusLabel(s.status)}），不能撤销本单，请先冲销后续单据`,
      );
    }
    if (order.type !== 'PURCHASE' && s.status !== 'IN_STOCK') {
      throw conflict(
        `序列号 ${s.sn} 当前状态为「${statusLabel(s.status)}」，本单之后的账已续接下去，不能撤销本单`,
      );
    }
  }

  // ---------- 反向流水 + 回滚余额 ----------
  const reverseRows: Prisma.StockLedgerCreateManyInput[] = [];
  // 键里编码两个字段、回头再 split 拆回来，是这个函数里最容易被改坏的地方：
  // `wh` 是 `string | null`，模板串会把 null 变成字面量 'null'，split 之后拿到的是
  // **truthy 的字符串 'null'** —— 于是撤销一张无仓库的流水时，余额会被记到一个
  // 仓库号为 "null" 的行上，而 A/G 两条对账都查不出来（两边都错得一致）。
  // 改成直接存结构化值，这类错位就不存在了。
  const balanceDelta = new Map<string, { productId: string; warehouseId: string | null; delta: number }>();
  for (const s of serials) {
    // 冲哪笔记哪笔：用本单当初 IN 流水的口径（商品/仓库）反向，作废净额才严格归零
    const src = await tx.stockLedger.findFirst({
      where: { bizNo: order.orderNo, serialId: s.id, direction: 'IN' },
      select: { productId: true, warehouseId: true, occurredAt: true },
    });
    const productId = src?.productId ?? s.productId;
    const wh = src?.warehouseId ?? order.warehouseId;
    reverseRows.push({
      productId,
      warehouseId: wh,
      locationId: s.locationId,
      // 冲销记在被冲那一笔的时间上，作废单在任何一个时间口径里净额才都是零。
      // 省略这个字段会落到 @default(now())：撤销一张三个月前的补录单，IN 腿在三个月前、
      // OUT 腿在今天，大屏趋势和流水筛选从此对不上账（理由同 `outbound.ts` 的调拨两腿）。
      occurredAt: src?.occurredAt ?? order.bookedAt ?? bookingTimeOf(order.bizDate),
      qty: -1,
      direction: 'OUT',
      bizType: 'REVERSE_IN',
      bizNo: order.orderNo,
      serialId: s.id,
      operatorId: ctx.userId,
      remark: order.type === 'PURCHASE' ? '撤销入库确认' : `撤销${INBOUND_TYPES[order.type]?.label ?? '入库'}`,
    });
    const key = `${productId}::${wh ?? ''}`;
    const prev = balanceDelta.get(key);
    balanceDelta.set(key, { productId, warehouseId: wh, delta: (prev?.delta ?? 0) + 1 });
  }
  await tx.stockLedger.createMany({ data: reverseRows });
  for (const e of balanceDelta.values()) {
    // `StockBalance.warehouseId` 是必填且带外键的 —— 没有仓库的流水**没有对应的余额行**。
    // 原来这里把 null 拼进键、再 split 回来拿到字符串 'null'（truthy），
    // 于是撤销这类流水时要么因外键失败、要么写出一条仓库号为 "null" 的假余额；
    // 两种都不会被 A/G 对账抓到，因为两边错得一致。
    if (!e.warehouseId) continue;
    await bumpBalance(tx, e.productId, e.warehouseId, -e.delta);
  }

  // ---------- 机器归位 ----------
  if (order.type === 'PURCHASE') {
    // 采购撤销 = 档案作废（VOIDED），不再物理删除：
    // SN 继续占用保证全局唯一，流水的 serialId 引用保留，重扫 /serial/:sn 仍是完整生命周期。
    await tx.serialItem.updateMany({
      where: { id: { in: serialIds } },
      data: { status: 'VOIDED', warehouseId: null, locationId: null },
    });
  } else {
    // 归还/退货撤销 = 回放流水，把机器恢复成"归还前"的状态（借出/已售/维修 + 原出库单号）
    for (const s of serials) {
      const rows = await tx.stockLedger.findMany({
        where: { serialId: s.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const history = await validLedgerRows(tx, rows, order.orderNo);

      const priorOut = [...history].reverse().find((r) => r.direction === 'OUT' && r.bizType !== 'TRANSFER_OUT');
      if (!priorOut) {
        throw conflict(`序列号 ${s.sn} 无法确定归还前的状态（流水里没有有效的出库记录），请改用反向出库单冲销`);
      }
      const priorOrder = await tx.outboundOrder.findUnique({
        where: { orderNo: priorOut.bizNo },
        select: { type: true, warehouseId: true },
      });
      const priorStatus = OUTBOUND_TYPES[priorOrder?.type ?? 'SALE']?.serialStatus ?? 'SOLD';

      // 归还前挂在哪个入库单：该出库之前的最后一笔有效入库流水
      const priorIn = [...history]
        .reverse()
        .find((r) => r.direction === 'IN' && r.bizType !== 'TRANSFER_IN' && r.createdAt <= priorOut.createdAt);

      const restoredLoc = priorOut.locationId
        ? await tx.location.findUnique({ where: { id: priorOut.locationId }, select: { id: true } })
        : null;

      await tx.serialItem.update({
        where: { id: s.id },
        data: {
          status: priorStatus,
          warehouseId: priorOut.warehouseId ?? priorOrder?.warehouseId ?? null,
          locationId: restoredLoc?.id ?? null,
          inboundOrderNo: priorIn?.bizNo ?? null,
          inboundAt: priorIn?.occurredAt ?? null,
          outboundOrderNo: priorOut.bizNo,
          outboundAt: priorOut.occurredAt ?? priorOut.createdAt,
        },
      });
    }
  }

  return tx.inboundOrder.update({
    where: { id: orderId },
    data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
  });
}
