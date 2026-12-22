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
import { chunk, TX_OPTIONS, statusLabel, orderStatusLabel, bookingTimeOf, bumpBalance } from './shared.ts';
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

  // ---------- 第一步：整批把这一单涉及的序列号档案取回来 ----------
  // 以前这里是"每台一次 findUnique + 每台一次 update/create + 每台一次 bumpBalance"，
  // 8000 台就是 24000 次往返。写队列只有一个写者，这段时间**全系统的写都在排队**
  // （出库侧 2026-11-29 已经批量掉，入库这半边一直没动 —— 审查 P1-24）。
  // 现在：一次 findMany 取档案 → 纯内存逐条校验 → 按分组 updateMany / createMany。
  const planned: { line: (typeof order.lines)[number]; sn: string; existing: SerialItem | null }[] = [];
  const seenInOrder = new Set<string>();
  const lineOfSn = new Map<string, (typeof order.lines)[number]>();
  const allSns: string[] = [];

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
      lineOfSn.set(sn, line);
      allSns.push(sn);
    }
  }

  const existingBySn = new Map<string, SerialItem>();
  // `in` 分片：单写者下一条语句绑上万个参数本身就会顶到 Prisma 拆分器的线
  for (const part of chunk(allSns)) {
    const found = await tx.serialItem.findMany({ where: { sn: { in: part } } });
    for (const s of found) existingBySn.set(s.sn, s);
  }

  // 校验逐条做，但**只在内存里**（唯一还会打库的是"报错文案要带商品名"那条查询，
  // 它只在已经要失败的路径上）
  for (const sn of allSns) {
    const line = lineOfSn.get(sn)!;
    const existing = existingBySn.get(sn) ?? null;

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
  const occurredAt = bookingTimeOf(order.bizDate);
  const totalQty = planned.length;
  const totalAmount = planned.reduce((sum, p) => sum + p.line.unitCostCents, 0);

  // 已有档案（退货 / 归还 / 返修 / VOIDED 复活）：按"数据完全相同"分组，一条 updateMany 打一组。
  // `productId` 一律写本行的商品：收回路径上校验已经保证它本来就相等，VOIDED 复活正是要改过去，
  // 所以去掉原来那个 `existing.status === 'VOIDED' ? ... : undefined` 的分支也不改变行为。
  const groups = new Map<string, { ids: string[]; data: Prisma.SerialItemUncheckedUpdateInput }>();
  for (const { line, existing } of planned) {
    if (!existing) continue;
    const fixedRemark = line.remark ?? order.remark;
    // 成本与备注"没有新值就保留机器原来的"，这会让同一批里出现不同的 update 数据，
    // 所以分组键必须带上这两项 —— 键相同才允许合并成一条语句
    /**
     * 分组键必须带上**成本的值本身**。
     * 原来带的是 `unitCostCents > 0 ? 1 : 0`（只区分"有没有成本"），于是同一型号、
     * 成本不同的两台会被并成一组，`data` 取第一台的那条 → 两台都被写成第一个成本。
     * 2026-12-22 做「连扫收回」时被接口回归撞出来（两台 4100 / 5900 收回后都变成 4100）。
     * 常见情况（整批同价）仍然并成一条语句，正确性优先于少一条语句。
     */
    const key = `${line.productId}|${line.unitCostCents}|${fixedRemark ?? ''}`;
    const data: Prisma.SerialItemUncheckedUpdateInput = {
      productId: line.productId,
      status: 'IN_STOCK',
      warehouseId: order.warehouseId,
      locationId: order.locationId ?? null,
      inboundOrderNo: order.orderNo,
      inboundAt: occurredAt,
      outboundOrderNo: null,
      outboundAt: null,
    };
    if (line.unitCostCents > 0) data.costCents = line.unitCostCents;
    if (fixedRemark) data.remark = fixedRemark;
    const g = groups.get(key) ?? { ids: [], data };
    g.ids.push(existing.id);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    for (const part of chunk(g.ids)) {
      await tx.serialItem.updateMany({ where: { id: { in: part } }, data: g.data });
    }
  }

  // 新档案：createMany 一把建完（它不返回 id，所以下面按 sn 整批取回来给流水用）
  const toCreate = planned.filter((p) => !p.existing);
  for (const part of chunk(toCreate)) {
    await tx.serialItem.createMany({
      data: part.map(({ line, sn }) => ({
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
      })),
    });
  }
  const idBySn = new Map<string, string>();
  for (const part of chunk(toCreate.map((p) => p.sn))) {
    const got = await tx.serialItem.findMany({ where: { sn: { in: part } }, select: { id: true, sn: true } });
    for (const g of got) idBySn.set(g.sn, g.id);
  }
  // 建完却查不到 = 这个事务里没落上，绝不能静默补一条没有 serialId 的流水
  const missing = toCreate.map((p) => p.sn).filter((sn) => !idBySn.has(sn));
  if (missing.length) throw badRequest(`建档失败：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' 等' : ''} 没有写入`);

  for (const { line, sn, existing } of planned) {
    ledgerRows.push({
      productId: line.productId,
      warehouseId: order.warehouseId,
      locationId: order.locationId ?? null,
      qty: 1,
      direction: 'IN',
      bizType,
      bizNo: order.orderNo,
      serialId: existing ? existing.id : (idBySn.get(sn) as string),
      operatorId: ctx.userId,
      remark: `${meta.label}`,
      occurredAt,
    });
  }

  if (ledgerRows.length > 0) {
    await tx.stockLedger.createMany({ data: ledgerRows });
  }

  // 余额按商品聚合，一个商品一次 upsert（以前是每台一次，同一行被反复 upsert N 次）
  const qtyByProduct = new Map<string, number>();
  for (const { line } of planned) {
    qtyByProduct.set(line.productId, (qtyByProduct.get(line.productId) ?? 0) + 1);
  }
  for (const [productId, n] of qtyByProduct) {
    await bumpBalance(tx, productId, order.warehouseId, n);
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
