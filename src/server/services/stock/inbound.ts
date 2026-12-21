/**
 * 入库确认：全量校验 → 序列号建档或复活 → 流水 → 余额 → 单据状态，一个事务里做完。
 * 校验必须整批跑在落库之前，否则半单落库后才发现冲突，机器已经"进来"了。
 */

import type { SerialItem } from '@prisma/client';
import {writeTx, type Tx} from '../../db.ts';
import { badRequest, conflict, notFound } from '../../lib/http.ts';
import { assertLocationCapacity } from '../capacity.ts';
import { lineSns, releaseHolds } from '../orderSerials.ts';
import { INBOUND_TYPES, RETURN_INBOUND_STATUS } from '../../../shared/constants.ts';
import { INBOUND_BIZ_TYPE } from '../../../shared/ledger-biz.ts';
import { TX_OPTIONS, statusLabel, orderStatusLabel, bookingTimeOf, bumpBalance } from './shared.ts';
import { Prisma } from '@prisma/client';
import type { OpCtx } from './shared.ts';

/**
 * 确认入库单。
 * executor 传入既有事务时可以"建草稿 + 确认"原子完成（粘贴入库走这条路）；
 * 不传则自己开一个独立事务。
 */
export async function confirmInboundOrder(orderId: string, ctx: OpCtx, executor?: Tx) {
  if (executor) return confirmInboundTx(executor, orderId, ctx);
  return writeTx((tx) => confirmInboundTx(tx, orderId, ctx), TX_OPTIONS);
}

async function confirmInboundTx(tx: Tx, orderId: string, ctx: OpCtx) {
  const order = await tx.inboundOrder.findUnique({
    where: { id: orderId },
    include: { lines: { include: { product: true, serials: true } } },
  });
  if (!order) throw notFound('入库单不存在');
  if (order.status !== 'DRAFT') {
    throw conflict(`单据当前为「${orderStatusLabel(order.status)}」状态，只有草稿才能确认`);
  }
  if (order.lines.length === 0) throw badRequest('单据没有明细行，无法确认');

  // 并发双击防线：**原子地**把单据从 DRAFT 抢过来，只有真正改到那一行的请求才继续做。
  // 上面的 findUnique + 状态判断是 find-then-update，两个并发请求会同时通过检查。
  // 现在没出事只是因为 Prisma 用单连接把请求串行了 —— 换库或加大连接数就静默失效，
  // 而失效的表现是"同一单确认两次、库存翻倍"，两条流水各自都合法，对账查不出来。
  const claim = await tx.inboundOrder.updateMany({
    where: { id: orderId, status: 'DRAFT' },
    data: { status: 'CONFIRMED' },
  });
  if (claim.count !== 1) throw conflict('单据当前不是草稿状态，不能重复确认');

  const meta = INBOUND_TYPES[order.type];
  if (!meta) throw badRequest(`未知的入库类型：${order.type}`);

  // ---------- 第一步：先做全量校验，任何一条不通过就整单拒绝 ----------
  // line 用 `(typeof order.lines)[number]`：它就是上面那条 include 查出来的行类型，
  // 写死字段名等于再抄一份真相（原来这里是 line: any，改一个字段名不会报错）。
  const planned: { line: (typeof order.lines)[number]; sn: string; existing: SerialItem | null }[] = [];
  const seenInOrder = new Set<string>();

  for (const line of order.lines) {
    if (line.qty <= 0) throw badRequest(`商品「${line.product.name}」的数量必须大于 0`);
    const sns = lineSns(line);

    if (meta.requireSn && sns.length !== line.qty) {
      throw badRequest(
        `商品「${line.product.name}」数量为 ${line.qty}，但填写了 ${sns.length} 个序列号，必须一一对应`,
      );
    }
    for (const sn of sns) {
      if (seenInOrder.has(sn)) throw badRequest(`序列号 ${sn} 在本单中重复出现`);
      seenInOrder.add(sn);

      const existing = await tx.serialItem.findUnique({ where: { sn } });
      if (order.type === 'PURCHASE') {
        // VOIDED = 采购入库被撤销后留下的档案：SN 仍占用（唯一性/追溯不断链），但允许重新采购建档
        if (existing && existing.status !== 'VOIDED') {
          throw conflict(`序列号 ${sn} 已存在（当前状态：${statusLabel(existing.status)}），不能重复采购入库`);
        }
      } else {
        if (!existing) throw conflict(`序列号 ${sn} 不存在，无法办理「${meta.label}」`);
        if (existing.status === 'IN_STOCK') {
          throw conflict(`序列号 ${sn} 已在库，不需要再次入库`);
        }
        if (existing.status === 'VOIDED') {
          throw conflict(`序列号 ${sn} 的档案已作废，请按「采购入库」重新建档`);
        }
        // 状态必须和单据类型对上：借出归还只能收借出的、退货入库只能收已售的。
        // 混用会让单据类型、流水 bizType、审计全部错位。
        const allowed = RETURN_INBOUND_STATUS[order.type] ?? [];
        if (!allowed.includes(existing.status)) {
          if (!allowed.length) {
            throw conflict(`「${meta.label}」不走收回流程：跨仓移动请用「调拨出库」`);
          }
          const need = allowed.map(statusLabel).join('、');
          throw conflict(
            `序列号 ${sn} 当前状态为「${statusLabel(existing.status)}」，「${meta.label}」只接收「${need}」的机器，请选对入库类型`,
          );
        }
        // SN 的商品归属必须和明细行一致（出库有这道守卫，入库同样必须有，
        // 否则余额记在 A 机型、机器留在 B 机型，两套库存口径从此分裂且对账查不出来）
        if (existing.productId !== line.productId) {
          const cur = await tx.product.findUnique({
            where: { id: existing.productId },
            select: { name: true },
          });
          throw conflict(
            `序列号 ${sn} 属于商品「${cur?.name ?? '未知'}」，不能挂到「${line.product.name}」名下入库`,
          );
        }
      }
      planned.push({ line, sn, existing });
    }
  }

  // ---------- 第二步：落库（序列号 / 流水 / 余额 / 单据状态） ----------
  // 库位有上限时，这一单要进的机器数必须装得下 —— 拦在真正记账之前，
  // 不能先建好档案再发现放不下（那时序列号已经落库了）
  await assertLocationCapacity(tx, {
    locationId: order.locationId,
    need: planned.length,
    orderNo: order.orderNo,
  });

  const ledgerRows: Prisma.StockLedgerCreateManyInput[] = [];
  const bizType = INBOUND_BIZ_TYPE[order.type as keyof typeof INBOUND_BIZ_TYPE] ?? 'ADJUST_IN';
  let totalQty = 0;
  let totalAmount = 0;
  const occurredAt = bookingTimeOf(order.bizDate);

  for (const { line, sn, existing } of planned) {
    let serialId: string;

    if (existing) {
      // 退货/归还/返修：把已有单件收回库存；VOIDED 档案复活：同时挂到本单明细的商品上
      const updated = await tx.serialItem.update({
        where: { id: existing.id },
        data: {
          productId: existing.status === 'VOIDED' ? line.productId : undefined,
          status: 'IN_STOCK',
          warehouseId: order.warehouseId,
          locationId: order.locationId ?? null,
          inboundOrderNo: order.orderNo,
          inboundAt: occurredAt,
          outboundOrderNo: null,
          outboundAt: null,
          costCents: line.unitCostCents || existing.costCents,
          // 备注跟着机器走（行备注优先，其次单据备注），别只留在单据上
          remark: line.remark ?? order.remark ?? existing.remark,
        },
      });
      serialId = updated.id;
    } else {
      const created = await tx.serialItem.create({
        data: {
          sn,
          productId: line.productId,
          status: 'IN_STOCK',
          warehouseId: order.warehouseId,
          locationId: order.locationId ?? null,
          costCents: line.unitCostCents,
          inboundOrderNo: order.orderNo,
          inboundAt: occurredAt,
          // 备注要落到每台机器上，否则库位查询/序列号里看不到（原来这里漏了）
          remark: line.remark ?? order.remark ?? null,
        },
      });
      serialId = created.id;
    }

    ledgerRows.push({
      productId: line.productId,
      warehouseId: order.warehouseId,
      locationId: order.locationId ?? null,
      qty: 1,
      direction: 'IN',
      bizType,
      bizNo: order.orderNo,
      serialId,
      operatorId: ctx.userId,
      remark: `${meta.label}`,
      occurredAt,
    });
    totalQty += 1;
    totalAmount += line.unitCostCents;
    await bumpBalance(tx, line.productId, order.warehouseId, 1);
  }

  if (ledgerRows.length > 0) {
    await tx.stockLedger.createMany({ data: ledgerRows });
  }

  // 确认之后占位必须消失：账已落到流水上，再占着会让同一台机器进不了下一张草稿
  await releaseHolds(tx, 'IN', order.id);

  return tx.inboundOrder.update({
    where: { id: order.id },
    data: {
      status: 'CONFIRMED',
      confirmedAt: new Date(),
      // 记账时间和流水一起落定，撤销时复用（见 bookingTimeOf）
      bookedAt: occurredAt,
      operatorId: ctx.userId,
      totalQty,
      totalAmountCents: totalAmount,
    },
  });
}
