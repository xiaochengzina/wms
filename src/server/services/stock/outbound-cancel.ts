/**
 * 出库撤销：反向冲销并把机器放回原库位（归位同样受库位容量约束，不做"允许它回去"的例外）。
 * 调拨撤销要补两条腿：反向 IN 记在机器实际回去的仓库，反向 OUT 记在它此刻挂着的仓库。
 */

import { writeTx } from '../../db.ts';
import { badRequest, conflict, notFound } from '../../lib/http.ts';
import { assertLocationCapacity } from '../capacity.ts';
import { releaseHolds } from '../orderSerials.ts';
import { OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { TX_OPTIONS, statusLabel, bookingTimeOf, bumpBalance, validLedgerRows } from './shared.ts';
import { Prisma } from '@prisma/client';
import type { OpCtx } from './shared.ts';

export async function cancelOutboundOrder(orderId: string, ctx: OpCtx) {
  return writeTx(async (tx) => {
    const order = await tx.outboundOrder.findUnique({ where: { id: orderId } });
    if (!order) throw notFound('出库单不存在');
    if (order.status === 'CANCELLED') throw conflict('单据已作废，无需重复操作');

    // 并发双击防线：原子地把单据置为 CANCELLED，抢不到的那次直接失败。
    // 必须抢在冲销之前 —— 同一张单被并发撤销两次会写两批反向流水，余额被多扣一倍，
    // 而这两批流水各自都合法，对账（不变量 A/C）都查不出来。
    // 中途任何校验失败，本事务回滚，状态一起退回原样。
    // 注意是 outboundOrder：这段守卫文本与 ./inbound-cancel.ts 完全相同，改动时极易串台。
    const claim = await tx.outboundOrder.updateMany({
      where: { id: orderId, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
    });
    if (claim.count !== 1) throw conflict('单据已作废，无需重复操作');

    // 释放 heldSn 占位（理由同入库撤销那段）
    await releaseHolds(tx, 'OUT', orderId);

    if (order.status === 'DRAFT') {
      return tx.outboundOrder.update({
        where: { id: orderId },
        data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
      });
    }

    const meta = OUTBOUND_TYPES[order.type];
    if (!meta) throw badRequest(`未知的出库类型：${order.type}`);

    // 本单动了哪些机器：以流水为准。旧实现按 SerialItem.outboundOrderNo 反查，
    // 一退货/归还该字段就被清空 —— 多台单里"已归还"的那台会漏出冲销范围，
    // 作废单的流水净额不再为零（不变量 C 的洞）。
    const forwardRows = await tx.stockLedger.findMany({
      where: { bizNo: order.orderNo, direction: 'OUT' },
      select: { serialId: true },
    });
    const serialIds = [...new Set(forwardRows.map((r) => r.serialId).filter(Boolean) as string[])];
    if (serialIds.length === 0) throw conflict('未找到该单出库的序列号，无法撤销');
    const serials = await tx.serialItem.findMany({ where: { id: { in: serialIds } } });

    // 安全校验：这些机器必须还停在本单造成的状态上，不能被别的单据动过
    const expectStatus = order.type === 'TRANSFER' ? 'IN_STOCK' : (meta.serialStatus ?? 'SOLD');

    if (order.type === 'TRANSFER') {
      // 调拨的机器不挂出库单号（见 confirm 那边），所以"本单之后有没有被动过"只能问流水：
      // 取本单之后、且不属于已作废单据的其它流水，有就说明这台机器续接了新业务。
      const anchor = await tx.stockLedger.findFirst({
        where: { bizNo: order.orderNo },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const laterRaw = await tx.stockLedger.findMany({
        where: {
          serialId: { in: serialIds },
          bizNo: { not: order.orderNo },
          createdAt: { gt: anchor?.createdAt ?? new Date(0) },
        },
        select: { bizNo: true, serialId: true, createdAt: true },
      });
      const laterValid = await validLedgerRows(tx, laterRaw, order.orderNo);
      // 先取出来再判：`if (arr.length)` 之后写 `arr[0].x` 在 noUncheckedIndexedAccess 下
      // 并不是"已经被证明存在"，绑成变量才是
      const [firstLater] = laterValid;
      if (firstLater) {
        const hit = serials.find((s) => s.id === firstLater.serialId);
        throw conflict(
          `序列号 ${hit?.sn ?? '?'} 在本单之后还有有效业务（单据 ${firstLater.bizNo}），不能撤销本单，请先作废后续单据`,
        );
      }
    } else {
      for (const s of serials) {
        if (s.outboundOrderNo !== order.orderNo) {
          throw conflict(
            `序列号 ${s.sn} 之后已续接新单据（${s.outboundOrderNo ?? '已归还入库'}），不能撤销本单，请先作废后续单据`,
          );
        }
      }
    }

    for (const s of serials) {
      if (s.status !== expectStatus) {
        throw conflict(
          `序列号 ${s.sn} 状态已变更为「${statusLabel(s.status)}」，说明已发生后续业务，不能撤销本单`,
        );
      }
    }

    const reverseRows: Prisma.StockLedgerCreateManyInput[] = [];
    const balanceDelta = new Map<string, { productId: string; warehouseId: string; delta: number }>();

    for (const s of serials) {
      const homeWarehouse = order.warehouseId;

      // 撤销后要把机器放回原来的库位：从本单的出库流水里取当时的库位。
      // （出库时库位被清空是对的，但撤销就该还回去，否则机器会变成"未归位"。）
      const original = await tx.stockLedger.findFirst({
        where: { serialId: s.id, bizNo: order.orderNo, direction: 'OUT' },
        select: { locationId: true, occurredAt: true },
      });
      // 库位有可能在这期间被删掉（机器当时不在库，允许删），所以要确认它还在
      const restored = original?.locationId
        ? await tx.location.findUnique({ where: { id: original.locationId }, select: { id: true } })
        : null;

      // 归位也是"进入库位"，所以同样受容量限制（按决定：拦住并提示先腾位）。
      // 不做"允许它回去"的例外 —— 上限若能被"出库再撤销"绕过，就不是约束而是装饰。
      await assertLocationCapacity(tx, {
        locationId: restored?.id ?? null,
        need: 1,
        orderNo: order.orderNo,
      });

      await tx.serialItem.update({
        where: { id: s.id },
        data: {
          status: 'IN_STOCK',
          warehouseId: homeWarehouse,
          locationId: restored?.id ?? null,
          outboundOrderNo: null,
          outboundAt: null,
        },
      });

      const curWh = s.warehouseId ?? homeWarehouse;
      // 反向腿要和"机器实际回到哪里"一致：撤销后机器回到本单的调出仓库（homeWarehouse），
      // 所以 IN 记在 homeWarehouse；若它此刻在别的仓库（调拨过去的），再补一条 OUT 从那个仓库减掉。
      // 原来这两条正好记反（IN 记 curWh、OUT 记 home），与下面的 balanceDelta 相反 ——
      // 撤销一张调拨单后流水重算和余额表就对不上了（不变量 A）。
      // 这条路径此前从未被随机跑到，是补上调拨覆盖之后才暴露的。
      reverseRows.push({
        productId: s.productId,
        warehouseId: homeWarehouse,
        locationId: restored?.id ?? null,
        occurredAt: original?.occurredAt ?? order.bookedAt ?? bookingTimeOf(order.bizDate),
        qty: 1,
        direction: 'IN',
        bizType: 'REVERSE_OUT',
        bizNo: order.orderNo,
        serialId: s.id,
        operatorId: ctx.userId,
        remark: curWh === homeWarehouse ? '撤销出库确认' : '撤销调拨',
      });

      if (curWh !== homeWarehouse) {
        reverseRows.push({
          productId: s.productId,
          warehouseId: curWh,
          locationId: null,
          occurredAt: original?.occurredAt ?? order.bookedAt ?? bookingTimeOf(order.bizDate),
          qty: -1,
          direction: 'OUT',
          bizType: 'REVERSE_OUT',
          bizNo: order.orderNo,
          serialId: s.id,
          operatorId: ctx.userId,
          remark: '撤销调拨',
        });
      }

      const key = `${s.productId}::${homeWarehouse}`;
      const item = balanceDelta.get(key) ?? { productId: s.productId, warehouseId: homeWarehouse, delta: 0 };
      item.delta += 1;
      balanceDelta.set(key, item);

      if (curWh !== homeWarehouse) {
        const key2 = `${s.productId}::${curWh}`;
        const item2 = balanceDelta.get(key2) ?? { productId: s.productId, warehouseId: curWh, delta: 0 };
        item2.delta -= 1;
        balanceDelta.set(key2, item2);
      }
    }

    await tx.stockLedger.createMany({ data: reverseRows });
    for (const v of balanceDelta.values()) {
      await bumpBalance(tx, v.productId, v.warehouseId, v.delta);
    }

    return tx.outboundOrder.update({
      where: { id: orderId },
      data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
    });
  }, TX_OPTIONS);
}
