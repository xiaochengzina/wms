import { prisma } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/http.js';
import {
  INBOUND_TYPES,
  INBOUND_BIZ_TYPE,
  OUTBOUND_TYPES,
  OUTBOUND_BIZ_TYPE,
  RETURN_IN_ALLOWED_STATUS,
  SERIAL_STATUS,
} from '../../shared/constants.js';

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
 * 决定这笔业务记在哪个时间点。
 * 当天作业用真实时间（便于看"刚才谁动的"）；补录历史数据时用单据上的业务日期，
 * 否则几个月前的采购会全部挤在今天。
 */
function occurredAtOf(bizDate: Date): Date {
  const now = new Date();
  const gap = Math.abs(now.getTime() - bizDate.getTime());
  return gap > 36 * 3600 * 1000 ? bizDate : now;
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

export async function confirmInboundOrder(orderId: string, ctx: OpCtx) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.inboundOrder.findUnique({
      where: { id: orderId },
      include: { lines: { include: { product: true } } },
    });
    if (!order) throw notFound('入库单不存在');
    if (order.status !== 'DRAFT') {
      throw conflict(`单据当前为「${orderStatusLabel(order.status)}」状态，只有草稿才能确认`);
    }
    if (order.lines.length === 0) throw badRequest('单据没有明细行，无法确认');

    const meta = INBOUND_TYPES[order.type];
    if (!meta) throw badRequest(`未知的入库类型：${order.type}`);

    // ---------- 第一步：先做全量校验，任何一条不通过就整单拒绝 ----------
    const planned: { line: any; sns: string[] }[] = [];
    const seenInOrder = new Set<string>();

    for (const line of order.lines) {
      if (line.qty <= 0) throw badRequest(`商品「${line.product.name}」的数量必须大于 0`);
      const sns = parseSnList(line.snList);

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
          if (existing) {
            throw conflict(`序列号 ${sn} 已存在（当前状态：${statusLabel(existing.status)}），不能重复采购入库`);
          }
        } else {
          if (!existing) throw conflict(`序列号 ${sn} 不存在，无法办理「${meta.label}」`);
          if (existing.status === 'IN_STOCK') {
            throw conflict(`序列号 ${sn} 已在库，不需要再次入库`);
          }
          if (!RETURN_IN_ALLOWED_STATUS.includes(existing.status)) {
            throw conflict(
              `序列号 ${sn} 当前状态为「${statusLabel(existing.status)}」，不允许办理「${meta.label}」`,
            );
          }
        }
      }
      planned.push({ line, sns });
    }

    // ---------- 第二步：落库（序列号 / 流水 / 余额 / 单据状态） ----------
    const ledgerRows: any[] = [];
    const bizType = INBOUND_BIZ_TYPE[order.type as keyof typeof INBOUND_BIZ_TYPE] ?? 'ADJUST_IN';
    let totalQty = 0;
    let totalAmount = 0;
    const occurredAt = occurredAtOf(order.bizDate);

    for (const { line, sns } of planned) {
      for (const sn of sns) {
        let serialId: string;
        const existing = await tx.serialItem.findUnique({ where: { sn } });

        if (existing) {
          // 退货/归还/返修：把已有单件收回库存
          const updated = await tx.serialItem.update({
            where: { id: existing.id },
            data: {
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
      }
      await bumpBalance(tx, line.productId, order.warehouseId, sns.length);
    }

    if (ledgerRows.length > 0) {
      await tx.stockLedger.createMany({ data: ledgerRows });
    }

    return tx.inboundOrder.update({
      where: { id: order.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        operatorId: ctx.userId,
        totalQty,
        totalAmountCents: totalAmount,
      },
    });
  }, TX_OPTIONS);
}

export async function cancelInboundOrder(orderId: string, ctx: OpCtx) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.inboundOrder.findUnique({
      where: { id: orderId },
      include: { lines: { include: { product: true } } },
    });
    if (!order) throw notFound('入库单不存在');
    if (order.status === 'CANCELLED') throw conflict('单据已作废，无需重复操作');

    // 草稿直接作废，不涉及库存
    if (order.status === 'DRAFT') {
      return tx.inboundOrder.update({
        where: { id: orderId },
        data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
      });
    }

    // 已确认单据：只有"采购入库"可以撤销，因为它的每一台机器都带 inbounOrderNo 可精确追溯
    if (order.type !== 'PURCHASE') {
      throw conflict('只有「采购入库」支持撤销确认；退货、归还类单据请开一张反向出库单冲销');
    }

    const serials = await tx.serialItem.findMany({ where: { inboundOrderNo: order.orderNo } });
    if (serials.length === 0) throw conflict('未找到该单入库的序列号，无法撤销');

    for (const s of serials) {
      if (s.status !== 'IN_STOCK' || s.outboundOrderNo) {
        throw conflict(
          `序列号 ${s.sn} 已发生后续业务（状态：${statusLabel(s.status)}），不能撤销本单，请先冲销后续单据`,
        );
      }
    }

    // 反向流水
    const reverseRows = serials.map((s) => ({
      productId: s.productId,
      warehouseId: s.warehouseId ?? order.warehouseId,
      locationId: s.locationId,
      qty: -1,
      direction: 'OUT',
      bizType: 'REVERSE_IN',
      bizNo: order.orderNo,
      serialId: s.id,
      operatorId: ctx.userId,
      remark: '撤销入库确认',
    }));
    await tx.stockLedger.createMany({ data: reverseRows });

    // 回滚余额
    const byProduct = new Map<string, { qty: number; wh: string }>();
    for (const s of serials) {
      const wh = s.warehouseId ?? order.warehouseId;
      const key = `${s.productId}::${wh}`;
      const cur = byProduct.get(key) ?? { qty: 0, wh };
      cur.qty += 1;
      byProduct.set(key, cur);
    }
    for (const [key, v] of byProduct) {
      await bumpBalance(tx, key.split('::')[0], v.wh, -v.qty);
    }

    // 先解除流水的序列号引用（对应 schema 里的 onDelete: SetNull，这里显式兜底）
    await tx.stockLedger.updateMany({
      where: { bizNo: order.orderNo, serialId: { in: serials.map((s) => s.id) } },
      data: { serialId: null },
    });
    await tx.serialItem.deleteMany({ where: { inboundOrderNo: order.orderNo } });

    return tx.inboundOrder.update({
      where: { id: orderId },
      data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
    });
  }, TX_OPTIONS);
}

// ============================================================================
//  出库
// ============================================================================

export async function confirmOutboundOrder(orderId: string, ctx: OpCtx) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.outboundOrder.findUnique({
      where: { id: orderId },
      include: { lines: { include: { product: true } } },
    });
    if (!order) throw notFound('出库单不存在');
    if (order.status !== 'DRAFT') {
      throw conflict(`单据当前为「${orderStatusLabel(order.status)}」状态，只有草稿才能确认`);
    }
    if (order.lines.length === 0) throw badRequest('单据没有明细行，无法确认');

    const meta = OUTBOUND_TYPES[order.type];
    if (!meta) throw badRequest(`未知的出库类型：${order.type}`);

    // 调拨必须指定目标仓库
    let targetWarehouseId: string | null = null;
    if (order.type === 'TRANSFER') {
      try {
        targetWarehouseId = JSON.parse(order.extra ?? '{}').targetWarehouseId ?? null;
      } catch {
        targetWarehouseId = null;
      }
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
      const sns = parseSnList(line.snList);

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
    const occurredAt = occurredAtOf(order.bizDate);

    for (const { line, sns, serials } of planned) {
      for (const s of serials) {
        if (order.type === 'TRANSFER' && targetWarehouseId) {
          // 调拨：单件不离开库存，只换仓库；流水写一出一进
          await tx.serialItem.update({
            where: { id: s.id },
            data: { warehouseId: targetWarehouseId, locationId: null, outboundOrderNo: order.orderNo },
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

    return tx.outboundOrder.update({
      where: { id: order.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        operatorId: ctx.userId,
        totalQty,
        totalAmountCents: totalAmount,
      },
    });
  }, TX_OPTIONS);
}

export async function cancelOutboundOrder(orderId: string, ctx: OpCtx) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.outboundOrder.findUnique({ where: { id: orderId } });
    if (!order) throw notFound('出库单不存在');
    if (order.status === 'CANCELLED') throw conflict('单据已作废，无需重复操作');

    if (order.status === 'DRAFT') {
      return tx.outboundOrder.update({
        where: { id: orderId },
        data: { status: 'CANCELLED', cancelledAt: new Date(), operatorId: ctx.userId },
      });
    }

    const meta = OUTBOUND_TYPES[order.type];
    if (!meta) throw badRequest(`未知的出库类型：${order.type}`);

    const serials = await tx.serialItem.findMany({ where: { outboundOrderNo: order.orderNo } });
    if (serials.length === 0) throw conflict('未找到该单出库的序列号，无法撤销');

    // 安全校验：这些机器必须还停在本单造成的状态上，不能被别的单据动过
    const expectStatus = order.type === 'TRANSFER' ? 'IN_STOCK' : (meta.serialStatus ?? 'SOLD');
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
        select: { locationId: true },
      });
      // 库位有可能在这期间被删掉（机器当时不在库，允许删），所以要确认它还在
      const restored = original?.locationId
        ? await tx.location.findUnique({ where: { id: original.locationId }, select: { id: true } })
        : null;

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
      reverseRows.push({
        productId: s.productId,
        warehouseId: curWh,
        locationId: restored?.id ?? null,
        qty: 1,
        direction: 'IN',
        bizType: 'REVERSE_OUT',
        bizNo: order.orderNo,
        serialId: s.id,
        operatorId: ctx.userId,
        remark: '撤销出库确认',
      });

      if (curWh !== homeWarehouse) {
        reverseRows.push({
          productId: s.productId,
          warehouseId: homeWarehouse,
          locationId: null,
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
//  对账：用流水重算余额，与余额表比对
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

  return { ok: issues.length === 0, checked: balances.length, issues };
}
