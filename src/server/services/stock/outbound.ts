/**
 * 出库确认：校验在库状态与商品归属 → 改单件状态 → 流水 → 余额。
 * 调拨是这里唯一的特例：同一件写一出一进两条腿，两腿必须记同一个 occurredAt。
 */

import { Prisma, type SerialItem } from '@prisma/client';
import { writeTx, type Tx } from '../../db.ts';
import { badRequest, conflict, notFound } from '../../lib/http.ts';
import { readExtra } from '../../lib/extra.ts';
import { lineSns, releaseHolds } from '../orderSerials.ts';
import { OUTBOUND_TYPES, OUTBOUND_BIZ_TYPE } from '../../../shared/constants.ts';
import { TX_OPTIONS, statusLabel, orderStatusLabel, bookingTimeOf, bumpBalance } from './shared.ts';
import type { OpCtx } from './shared.ts';

export async function confirmOutboundOrder(orderId: string, ctx: OpCtx, executor?: Tx) {
  // executor 传入既有事务时，"建草稿 + 确认"原子完成 —— 与 confirmInboundOrder 同一条路子。
  // 出库页原来是两次 HTTP 调用（POST /outbound 再 POST /:id/confirm），
  // 后一步失败就留下一张孤儿草稿：机器没动、单据却挂着，界面上还看不见。
  const body = async (tx: Tx) => {
    const order = await tx.outboundOrder.findUnique({
      where: { id: orderId },
      include: { lines: { include: { product: true, serials: true } } },
    });
    if (!order) throw notFound('出库单不存在');
    if (order.status !== 'DRAFT') {
      throw conflict(`单据当前为「${orderStatusLabel(order.status)}」状态，只有草稿才能确认`);
    }
    if (order.lines.length === 0) throw badRequest('单据没有明细行，无法确认');

    // 与入库确认同一道防线：原子抢占草稿状态，不靠"读到的状态是 DRAFT"。
    const claim = await tx.outboundOrder.updateMany({
      where: { id: orderId, status: 'DRAFT' },
      data: { status: 'CONFIRMED' },
    });
    if (claim.count !== 1) throw conflict('单据当前不是草稿状态，不能重复确认');

    const meta = OUTBOUND_TYPES[order.type];
    if (!meta) throw badRequest(`未知的出库类型：${order.type}`);

    // 调拨必须指定目标仓库
    let targetWarehouseId: string | null = null;
    if (order.type === 'TRANSFER') {
      // 目标仓优先读自己的列；老库（或没跑迁移的绿色包部署）回落到 extra，
      // 脏 extra 会读成 null，于是下面那句"必须指定目标仓库"是人能看懂的报错而不是 500
      targetWarehouseId =
        order.targetWarehouseId ?? readExtra<{ targetWarehouseId?: string }>(order.extra).targetWarehouseId ?? null;
      if (!targetWarehouseId) throw badRequest('调拨出库必须在「其它信息」中指定目标仓库');
      if (targetWarehouseId === order.warehouseId) throw badRequest('目标仓库不能与调出仓库相同');
      const target = await tx.warehouse.findUnique({ where: { id: targetWarehouseId } });
      if (!target) throw badRequest('目标仓库不存在');
    }

    // ---------- 全量校验 ----------
    const planned: { line: (typeof order.lines)[number]; sns: string[]; serials: SerialItem[] }[] = [];
    const seenInOrder = new Set<string>();

    for (const line of order.lines) {
      if (line.qty <= 0) throw badRequest(`商品「${line.product.name}」的数量必须大于 0`);
      const sns = lineSns(line);

      if (meta.requireSn && sns.length !== line.qty) {
        throw badRequest(
          `商品「${line.product.name}」数量为 ${line.qty}，但选择了 ${sns.length} 个序列号，必须一一对应`,
        );
      }

      const serials: SerialItem[] = [];
      for (const sn of sns) {
        if (seenInOrder.has(sn)) throw badRequest(`序列号 ${sn} 在本单中重复出现`);
        seenInOrder.add(sn);

        const s = await tx.serialItem.findUnique({ where: { sn } });
        if (!s) throw conflict(`序列号 ${sn} 不存在于系统中`);
        if (s.productId !== line.productId) {
          throw conflict(`序列号 ${sn} 不属于商品「${line.product.name}」，请检查单据明细`);
        }
        if (s.status !== 'IN_STOCK') {
          throw conflict(`序列号 ${sn} 当前状态为「${statusLabel(s.status)}」，不能出库（只有在库机器可以出库）`);
        }
        if (s.warehouseId !== order.warehouseId) {
          const wh = s.warehouseId
            ? (await tx.warehouse.findUnique({ where: { id: s.warehouseId } }))?.name ?? s.warehouseId
            : '未知仓库';
          throw conflict(`序列号 ${sn} 不在本单的仓库中（实际在：${wh}）`);
        }
        serials.push(s);
      }
      planned.push({ line, sns, serials });
    }

    // ---------- 落库 ----------
    const ledgerRows: Prisma.StockLedgerCreateManyInput[] = [];
    const bizType = OUTBOUND_BIZ_TYPE[order.type as keyof typeof OUTBOUND_BIZ_TYPE] ?? 'ADJUST_OUT';
    let totalQty = 0;
    let totalAmount = 0;
    const occurredAt = bookingTimeOf(order.bizDate);

    for (const { line, serials } of planned) {
      for (const s of serials) {
        if (order.type === 'TRANSFER' && targetWarehouseId) {
          // 调拨：单件不离开库存，只换仓库；流水写一出一进。
          // **不写 outboundOrderNo** —— 机器仍然是「在库」，挂一个出库单号会直接违反
          // 不变量 B1（在库机器不应挂出库单号），而撤销调拨需要的"原仓库/原库位"
          // 本来就从本单的出库流水腿里取，不依赖这个字段。
          await tx.serialItem.update({
            where: { id: s.id },
            data: { warehouseId: targetWarehouseId, locationId: null },
          });
        } else {
          await tx.serialItem.update({
            where: { id: s.id },
            data: {
              status: meta.serialStatus ?? 'SOLD',
              warehouseId: null,
              locationId: null,
              outboundOrderNo: order.orderNo,
              outboundAt: occurredAt,
            },
          });
        }

        ledgerRows.push({
          productId: line.productId,
          warehouseId: order.warehouseId,
          locationId: s.locationId,
          qty: -1,
          direction: 'OUT',
          bizType,
          bizNo: order.orderNo,
          serialId: s.id,
          operatorId: ctx.userId,
          remark: meta.label,
          occurredAt,
        });

        if (order.type === 'TRANSFER' && targetWarehouseId) {
          ledgerRows.push({
            productId: line.productId,
            warehouseId: targetWarehouseId,
            locationId: null,
            qty: 1,
            direction: 'IN',
            bizType: 'TRANSFER_IN',
            bizNo: order.orderNo,
            serialId: s.id,
            operatorId: ctx.userId,
            remark: `${meta.label}（转入）`,
            // 配对的出/入两腿必须记同一个业务时间：补录历史调拨时，
            // 少了这行转入腿会默认落在"今天"，一出一进跨两天，流水重放就串了
            occurredAt,
          });
        }
        totalQty += 1;
        totalAmount += line.unitPriceCents;
      }

      await bumpBalance(tx, line.productId, order.warehouseId, -serials.length);
      if (order.type === 'TRANSFER' && targetWarehouseId) {
        await bumpBalance(tx, line.productId, targetWarehouseId, serials.length);
      }
    }

    if (ledgerRows.length > 0) await tx.stockLedger.createMany({ data: ledgerRows });

    // 确认之后占位必须消失（理由同入库侧：账已落到流水上）
    await releaseHolds(tx, 'OUT', order.id);

    return tx.outboundOrder.update({
      where: { id: order.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        // 与流水同一时刻落定，撤销时复用（见 bookingTimeOf）
        bookedAt: occurredAt,
        operatorId: ctx.userId,
        totalQty,
        totalAmountCents: totalAmount,
      },
    });
  };

  if (executor) return body(executor);
  return writeTx(body, TX_OPTIONS);
}
