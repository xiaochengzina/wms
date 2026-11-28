import { prisma, writeTx } from '../db.ts';
import { badRequest, conflict, notFound } from '../lib/http.ts';
import { readExtra } from '../lib/extra.ts';
import { assertLocationCapacity } from './capacity.ts';
import {
  INBOUND_TYPES,
  INBOUND_BIZ_TYPE,
  OUTBOUND_TYPES,
  OUTBOUND_BIZ_TYPE,
  RETURN_INBOUND_STATUS,
  SERIAL_STATUS,
} from '../../shared/constants.ts';
import { lineSns, releaseHolds } from './orderSerials.ts';

/** 交互式事务配置：序列号逐件处理可能较慢，放宽超时 */
export const TX_OPTIONS = { timeout: 30_000, maxWait: 15_000 };

interface OpCtx {
  userId: string;
  username: string;
}

const statusLabel = (s: string) => SERIAL_STATUS[s]?.label ?? s;
const orderStatusLabel = (s: string) =>
  s === 'DRAFT' ? '草稿' : s === 'CONFIRMED' ? '已确认' : s === 'CANCELLED' ? '已作废' : s;

/**
 * 决定这笔业务记在哪个时间点，并把它存进单据的 `bookedAt`。
 *
 * 两套时间口径，用途不同，看报表时先分清：
 *   - 单据 bizDate：业务上属于哪天 —— 历史记录、对账、导出都按它筛（这是给人对账的口径）。
 *   - 流水 occurredAt / 单据 bookedAt：这笔账"记"在什么时候 —— 当天作业记真实时间
 *     （能看到"刚才几点动的"），补录记业务日期（几个月前的采购不会全挤在今天）。
 *
 * 原来这里是 `gap > 36 小时 ? bizDate : now`。36 小时那个魔法数站不住：
 * `bizDate` 是当天 00:00，所以"昨天的单"离现在的间隔在 24–48 小时之间浮动 ——
 * 同一张昨天的补录单，早上确认记在今天、晚上确认记在昨天，
 * 记账时间取决于操作员几点上班。本系统这两个撤销时间 bug 都出在它身上。
 * 现在按**日历天**判定（不是今天就记在业务日期上），并且把算出来的值存进 `bookedAt`，
 * 撤销时直接复用，不再重算。
 */
function bookingTimeOf(bizDate: Date, now = new Date()): Date {
  const sameDay =
    bizDate.getFullYear() === now.getFullYear() &&
    bizDate.getMonth() === now.getMonth() &&
    bizDate.getDate() === now.getDate();
  return sameDay ? now : bizDate;
}

/**
 * 解析序列号文本：支持换行、逗号、空格、分号、制表符混合分隔（扫码枪逐行扫入或粘贴 Excel 列）。
 * 统一转大写并去重，避免同一台机器因大小写差异产生两条档案。
 */
export function parseSnList(input: unknown): string[] {
  if (!input) return [];
  let arr: unknown[] = [];
  if (Array.isArray(input)) {
    arr = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    // 兼容 JSON 数组字符串
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        /* 当作普通文本处理 */
      }
    }
    if (arr.length === 0) {
      arr = trimmed.split(/[\s,;，；、\t]+/);
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of arr) {
    const sn = String(raw ?? '').trim().toUpperCase();
    if (!sn) continue;
    if (seen.has(sn)) continue;
    seen.add(sn);
    out.push(sn);
  }
  return out;
}

/** 调整库存余额（在事务内调用；数量为有符号增量） */
async function bumpBalance(
  tx: any,
  productId: string,
  warehouseId: string,
  delta: number,
): Promise<void> {
  if (delta === 0) return;
  await tx.stockBalance.upsert({
    where: { productId_warehouseId: { productId, warehouseId } },
    create: { productId, warehouseId, qty: delta },
    update: { qty: { increment: delta } },
  });
}

// ============================================================================
//  入库
// ============================================================================

/**
 * 确认入库单。
 * executor 传入既有事务时可以"建草稿 + 确认"原子完成（粘贴入库走这条路）；
 * 不传则自己开一个独立事务。
 */
export async function confirmInboundOrder(orderId: string, ctx: OpCtx, executor?: any) {
  if (executor) return confirmInboundTx(executor, orderId, ctx);
  return writeTx((tx) => confirmInboundTx(tx, orderId, ctx), TX_OPTIONS);
}

async function confirmInboundTx(tx: any, orderId: string, ctx: OpCtx) {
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
  const planned: { line: any; sn: string; existing: any }[] = [];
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

  const ledgerRows: any[] = [];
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

export async function cancelInboundOrder(orderId: string, ctx: OpCtx, executor?: any) {
  if (executor) return cancelInboundTx(executor, orderId, ctx);
  return writeTx((tx) => cancelInboundTx(tx, orderId, ctx), TX_OPTIONS);
}

/** 查一批单据号各自的当前状态（流水 bizNo → 单据 status） */
async function docStatusMap(tx: any, orderNos: unknown[]): Promise<Map<string, string>> {
  const nos = [...new Set(orderNos.filter(Boolean) as string[])];
  const map = new Map<string, string>();
  if (!nos.length) return map;
  const [ins, outs] = await Promise.all([
    tx.inboundOrder.findMany({ where: { orderNo: { in: nos } }, select: { orderNo: true, status: true } }),
    tx.outboundOrder.findMany({ where: { orderNo: { in: nos } }, select: { orderNo: true, status: true } }),
  ]);
  for (const o of [...ins, ...outs]) map.set(o.orderNo, o.status);
  return map;
}

/** 流水行去噪：去掉挂在本单和已作废单据上的行，剩下的才是"真实续接的历史" */
async function validLedgerRows(tx: any, rows: any[], excludeOrderNo: string) {
  const statuses = await docStatusMap(tx, rows.map((r) => r.bizNo));
  return rows.filter((r) => r.bizNo !== excludeOrderNo && statuses.get(r.bizNo) !== 'CANCELLED');
}

async function cancelInboundTx(tx: any, orderId: string, ctx: OpCtx) {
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
  const serialIds = [...new Set(forwardRows.map((r: any) => r.serialId).filter(Boolean) as string[])];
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
  const laterStatus = await docStatusMap(tx, laterRows.map((r: any) => r.bizNo));
  for (const r of laterRows) {
    if (laterStatus.get(r.bizNo) !== 'CANCELLED') {
      const s = serials.find((x: any) => x.id === r.serialId);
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
  const reverseRows: any[] = [];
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
      // OUT 腿在今天，大屏趋势和流水筛选从此对不上账（同本文件调拨两腿的理由）。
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

      const priorOut = [...history].reverse().find((r: any) => r.direction === 'OUT' && r.bizType !== 'TRANSFER_OUT');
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
        .find((r: any) => r.direction === 'IN' && r.bizType !== 'TRANSFER_IN' && r.createdAt <= priorOut.createdAt);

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

// ============================================================================
//  出库
// ============================================================================

export async function confirmOutboundOrder(orderId: string, ctx: OpCtx, executor?: any) {
  // executor 传入既有事务时，"建草稿 + 确认"原子完成 —— 与 confirmInboundOrder 同一条路子。
  // 出库页原来是两次 HTTP 调用（POST /outbound 再 POST /:id/confirm），
  // 后一步失败就留下一张孤儿草稿：机器没动、单据却挂着，界面上还看不见。
  const body = async (tx: any): Promise<any> => {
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
    const planned: { line: any; sns: string[]; serials: any[] }[] = [];
    const seenInOrder = new Set<string>();

    for (const line of order.lines) {
      if (line.qty <= 0) throw badRequest(`商品「${line.product.name}」的数量必须大于 0`);
      const sns = lineSns(line);

      if (meta.requireSn && sns.length !== line.qty) {
        throw badRequest(
          `商品「${line.product.name}」数量为 ${line.qty}，但选择了 ${sns.length} 个序列号，必须一一对应`,
        );
      }

      const serials: any[] = [];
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
    const ledgerRows: any[] = [];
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

export async function cancelOutboundOrder(orderId: string, ctx: OpCtx) {
  return writeTx(async (tx) => {
    const order = await tx.outboundOrder.findUnique({ where: { id: orderId } });
    if (!order) throw notFound('出库单不存在');
    if (order.status === 'CANCELLED') throw conflict('单据已作废，无需重复操作');

    // 并发双击防线：原子地把单据置为 CANCELLED，抢不到的那次直接失败。
    // 必须抢在冲销之前 —— 同一张单被并发撤销两次会写两批反向流水，余额被多扣一倍，
    // 而这两批流水各自都合法，对账（不变量 A/C）都查不出来。
    // 中途任何校验失败，本事务回滚，状态一起退回原样。
    // 注意是 outboundOrder：这一段的守卫文本与入库撤销完全相同，改动时极易串台。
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
    const serialIds = [...new Set(forwardRows.map((r: any) => r.serialId).filter(Boolean) as string[])];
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
      if (laterValid.length) {
        const hit = serials.find((s: any) => s.id === laterValid[0].serialId);
        throw conflict(
          `序列号 ${hit?.sn ?? '?'} 在本单之后还有有效业务（单据 ${laterValid[0].bizNo}），不能撤销本单，请先作废后续单据`,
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

    const reverseRows: any[] = [];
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

// ============================================================================
//  对账：两套口径互验
//  A. 流水重算 == 余额表（账内自洽）
//  G. 余额表 == 在库序列号计数（账实相符 —— 单件状态和数量口径不许分裂，
//     历史上入库不校验 SN 归属、归还撤销缺防线，都只会分裂这套而不分裂那套）
// ============================================================================

export async function verifyBalances() {
  const [balances, grouped] = await Promise.all([
    prisma.stockBalance.findMany({
      include: { product: { select: { sku: true, name: true } }, warehouse: { select: { name: true } } },
    }),
    prisma.stockLedger.groupBy({
      by: ['productId', 'warehouseId'],
      _sum: { qty: true },
    }),
  ]);

  const map = new Map<string, number>();
  for (const g of grouped) {
    map.set(`${g.productId}::${g.warehouseId ?? ''}`, g._sum.qty ?? 0);
  }

  const issues: any[] = [];
  for (const b of balances) {
    const expected = map.get(`${b.productId}::${b.warehouseId}`) ?? 0;
    if (expected !== b.qty) {
      issues.push({
        type: 'MISMATCH',
        sku: b.product.sku,
        productName: b.product.name,
        warehouse: b.warehouse.name,
        balanceQty: b.qty,
        ledgerQty: expected,
        diff: b.qty - expected,
      });
    }
    map.delete(`${b.productId}::${b.warehouseId}`);
  }
  for (const [key, qty] of map) {
    if (qty === 0) continue;
    const [productId, warehouseId] = key.split('::');
    const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
    const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
    issues.push({
      type: 'MISSING_BALANCE',
      sku: product?.sku ?? productId,
      productName: product?.name ?? '',
      warehouse: warehouse?.name ?? warehouseId,
      balanceQty: 0,
      ledgerQty: qty,
      diff: -qty,
    });
  }

  // ---------- G. 余额表 vs 在库序列号计数（账实相符） ----------
  // 用一条 SQL 把两边全量对齐比对：数量对不上，说明某个业务把「流水口径」
  // 和「单件状态口径」拧开了（比如归还入库时机器挂的商品和明细行不一致）。
  const serialRows: { productId: string; warehouseId: string; cnt: bigint }[] = await prisma.$queryRawUnsafe(
    `SELECT productId, warehouseId, COUNT(*) AS cnt FROM SerialItem
      WHERE status = 'IN_STOCK' AND warehouseId IS NOT NULL
      GROUP BY productId, warehouseId`,
  );
  const balRows: { productId: string; warehouseId: string; qty: number }[] = await prisma.$queryRawUnsafe(
    `SELECT productId, warehouseId, qty FROM StockBalance WHERE qty != 0`,
  );
  const serialMap = new Map<string, number>();
  for (const r of serialRows) serialMap.set(`${r.productId}::${r.warehouseId}`, Number(r.cnt));
  const balMap = new Map<string, number>();
  for (const r of balRows) balMap.set(`${r.productId}::${r.warehouseId}`, r.qty);

  for (const [key, serialCnt] of serialMap) {
    const balQty = balMap.get(key) ?? 0;
    if (balQty !== serialCnt) {
      const [productId, warehouseId] = key.split('::');
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
      const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
      issues.push({
        type: 'SERIAL_MISMATCH',
        sku: product?.sku ?? productId,
        productName: product?.name ?? '',
        warehouse: warehouse?.name ?? warehouseId,
        balanceQty: balQty,
        serialQty: serialCnt,
        diff: balQty - serialCnt,
      });
    }
  }
  for (const [key, balQty] of balMap) {
    if (!serialMap.has(key)) {
      const [productId, warehouseId] = key.split('::');
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true } });
      const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { name: true } });
      issues.push({
        type: 'SERIAL_MISMATCH',
        sku: product?.sku ?? productId,
        productName: product?.name ?? '',
        warehouse: warehouse?.name ?? warehouseId,
        balanceQty: balQty,
        serialQty: 0,
        diff: balQty,
      });
    }
  }

  // ---- 五条"业务状态自相矛盾"哨兵 ----------------------------------------------
  //
  // 模糊测试里断言过 A~H 八条，但正式系统的体检**只查 A 和 G**。剩下这几条一旦被违反
  // （改错一处、或某条历史数据本来就是这样），永远不会被发现 —— 界面照常显示、对账照常报平。
  // 它们都很便宜（走索引的聚合/存在性查询），没有理由只活在自检里。
  const sentinels: { type: string; sql: string }[] = [
    {
      // D：余额不该为负。负数意味着出库记了两次或入库漏记。
      type: 'NEGATIVE_BALANCE',
      sql: `SELECT COUNT(*) AS n FROM StockBalance WHERE qty < 0`,
    },
    {
      // B1：在库的机器不应该还挂着出库单号（那是"人已把机器拿走"的标记）。
      type: 'IN_STOCK_WITH_OUTBOUND',
      sql: `SELECT COUNT(*) AS n FROM SerialItem WHERE status = 'IN_STOCK' AND outboundOrderNo IS NOT NULL`,
    },
    {
      // B2：不在库的机器必须挂着一张**已确认**的出库单，否则它"去哪了"没有凭据。
      type: 'OUTBOUND_MISSING_ORDER',
      sql: `SELECT COUNT(*) AS n FROM SerialItem s
              WHERE s.status NOT IN ('IN_STOCK','VOIDED')
                AND (s.outboundOrderNo IS NULL
                     OR NOT EXISTS (SELECT 1 FROM OutboundOrder o
                                    WHERE o.orderNo = s.outboundOrderNo AND o.status = 'CONFIRMED'))`,
    },
    {
      // B3：作废档案（撤销过采购入库）不该还占着仓库或出库单号。
      type: 'VOIDED_STILL_ASSIGNED',
      sql: `SELECT COUNT(*) AS n FROM SerialItem
              WHERE status = 'VOIDED' AND (warehouseId IS NOT NULL OR outboundOrderNo IS NOT NULL)`,
    },
    {
      // C：作废/撤销过的单据，其流水净额必须为零（撤销是反向冲销，不是删流水）。
      type: 'CANCELLED_ORDER_NOT_ZERO',
      sql: `SELECT COUNT(*) AS n FROM (
                SELECT l.bizNo FROM StockLedger l
                 WHERE l.bizNo IN (SELECT orderNo FROM InboundOrder WHERE status = 'CANCELLED')
                    OR l.bizNo IN (SELECT orderNo FROM OutboundOrder WHERE status = 'CANCELLED')
                 GROUP BY l.bizNo HAVING SUM(l.qty) <> 0) e`,
    },
    {
      // direction 与 qty 符号必须一致。SQLite 没有 CHECK 约束，这条以前只靠约定，
      // 而分叉的后果是"首页按 qty 正负分桶、趋势按 direction 分桶"——两个数互相矛盾，
      // 且 A/G 两条对账都查不出来（余额用的是带符号求和，方向写反照样自洽）。
      type: 'LEDGER_DIRECTION_SIGN',
      sql: `SELECT COUNT(*) AS n FROM StockLedger
              WHERE (direction = 'IN' AND qty <= 0) OR (direction = 'OUT' AND qty >= 0)`,
    },
  ];

  const sentinelResults: { type: string; found: number }[] = [];
  for (const s of sentinels) {
    try {
      const rows = (await prisma.$queryRawUnsafe(s.sql)) as { n: number | bigint }[];
      const found = Number(rows[0]?.n ?? 0);
      sentinelResults.push({ type: s.type, found });
      if (found > 0) {
        issues.push({ type: s.type, sku: '', productName: '', warehouse: '', balanceQty: 0, ledgerQty: 0, diff: found, count: found });
      }
    } catch (err) {
      // 跑不动**必须让体检变成不通过**，而不是记一个 -1 然后照常报 ok=true。
      // 这条不是吹毛求疵：写完这五个哨兵的第一版里，`NEGATIVE_BALANCE` 因为列名写错
      // （`balanceQty`，实际叫 `qty`）每次都抛异常，而 `/api/stock/verify` 依然回 `ok: true` ——
      // 一个"跑不起来但显示全绿"的哨兵，比没有哨兵更危险。
      const message = (err as Error)?.message ?? String(err);
      console.warn('[verifyBalances] 哨兵', s.type, '执行失败：', message);
      sentinelResults.push({ type: s.type, found: -1 });
      issues.push({
        type: 'SENTINEL_ERROR',
        sku: '',
        productName: s.type,
        warehouse: '',
        balanceQty: 0,
        ledgerQty: 0,
        diff: 0,
        count: 1,
        detail: message.slice(0, 200),
      });
    }
  }

  return {
    ok: issues.length === 0,
    checked: balances.length,
    invariants: sentinels.length + 2, // +A（流水重算）+G（账实相符）
    issues,
    sentinels: sentinelResults,
  };
}
