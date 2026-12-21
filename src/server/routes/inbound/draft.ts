import { z } from 'zod';
import { prisma } from '../../db.ts';
import { badRequest, conflict } from '../../lib/http.ts';
import { parseSnList } from '../../services/stock.ts';
import { findDraftHold, serialCreates } from '../../services/orderSerials.ts';
import { INBOUND_TYPE_KEYS, INBOUND_TYPES, LIMITS } from '../../../shared/constants.ts';

/**
 * 入库**草稿**这一条路径：入参契约 + 明细规范化 + 外部引用与占位校验。
 *
 * `POST /` 与 `PUT /:id` 共用这一套（建草稿和改草稿的校验必须一模一样，
 * 以前改草稿少查一次跨单据占位，就能把别人的 SN 抢进自己那张单）。
 * 依赖只有 prisma 与共享口径，不碰 Fastify 的 reply，也不碰粘贴解析和型号 upsert
 * —— 那两件事在 `quick.ts` / `return.ts` 里。
 */

export const lineSchema = z.object({
  productId: z.string().min(1, '请选择商品'),
  qty: z.number().int().positive('数量必须大于 0'),
  unitCostCents: z.number().int().min(0).default(0),
  snList: z.union([z.array(z.string()), z.string()]).optional().nullable(),
  remark: z.string().trim().max(300).optional().nullable(),
  /** 这一行的收货人。留空 = 沿用单据的 `handler`；批量到货"一台一个收货人"时逐行写 */
  handler: z.string().trim().max(40).optional().nullable(),
});

export const orderSchema = z.object({
  // 没有 TRANSFER：跨仓移动由「调拨出库」一张单写完两腿流水，"调拨入库"既没有创建入口
  // 也没有确认路径（RETURN_INBOUND_STATUS 里没有它），是个建出来就确认不了的死类型，
  // 已从 INBOUND_TYPES 一并删除。要恢复它请先回答：两腿流水归谁写、余额怎么对冲、撤销怎么办。
  type: z.enum(INBOUND_TYPE_KEYS).default('PURCHASE'),
  partnerId: z.string().optional().nullable(),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  bizDate: z.string().optional().nullable(),
  refNo: z.string().trim().max(60).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  lines: z.array(lineSchema).min(1, '至少需要一行明细'),
});

export type OrderBody = z.infer<typeof orderSchema>;

/** 校验并规范化明细行，返回可直接落库的数据 */
export function normalizeLines(lines: z.infer<typeof lineSchema>[], type: string) {
  const meta = INBOUND_TYPES[type];
  const seen = new Set<string>();
  let totalQty = 0;
  let totalAmount = 0;

  const rows = lines.map((line, idx) => {
    const sns = parseSnList(line.snList);
    if (meta?.requireSn && sns.length !== line.qty) {
      throw badRequest(`第 ${idx + 1} 行：数量 ${line.qty} 与序列号个数 ${sns.length} 不一致`);
    }
    for (const sn of sns) {
      if (seen.has(sn)) throw badRequest(`序列号 ${sn} 在单据中重复`);
      seen.add(sn);
      // 资源护栏（审查 P1-24）：确认入库要在一个事务里写完所有档案+流水，
      // 写队列又是单写者 —— 一次十万个号会把全系统的写顶到超时。
      // 放在这里（而不是只放粘贴入口）是因为 /inbound 这个 API 入口以前**完全没有上限**。
      if (seen.size > LIMITS.orderSerials) {
        throw badRequest(`一张单据最多 ${LIMITS.orderSerials} 个序列号，请分单录入`);
      }
    }
    totalQty += line.qty;
    totalAmount += line.qty * line.unitCostCents;
    return {
      productId: line.productId,
      qty: line.qty,
      unitCostCents: line.unitCostCents,
      // 序列号进子表（草稿期间在 heldSn 上占位），不再存 JSON 字符串
      serials: { create: serialCreates(sns, true) },
      remark: line.remark ?? null,
      handler: line.handler?.trim() || null,
    };
  });

  return { rows, totalQty, totalAmount };
}

export async function validateRefs(body: OrderBody, excludeOrderId?: string) {
  const warehouse = await prisma.warehouse.findUnique({ where: { id: body.warehouseId } });
  if (!warehouse) throw badRequest('仓库不存在');

  if (body.locationId) {
    const loc = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!loc || loc.warehouseId !== body.warehouseId) throw badRequest('库位不属于所选仓库');
  }
  if (body.partnerId) {
    const partner = await prisma.partner.findUnique({ where: { id: body.partnerId } });
    if (!partner) throw badRequest('往来单位不存在');
  }
  const ids = [...new Set(body.lines.map((l) => l.productId))];
  const products = await prisma.product.findMany({ where: { id: { in: ids } } });
  if (products.length !== ids.length) throw badRequest('明细中存在无效商品');

  const sns = body.lines.flatMap((l) => parseSnList(l.snList));
  const dupCheck = new Set<string>();
  for (const sn of sns) {
    if (dupCheck.has(sn)) throw badRequest(`序列号 ${sn} 在单据中重复`);
    dupCheck.add(sn);
  }

  // 跨单据占位：一台机器不能同时被两张入库草稿占着。
  // 数据库的 InboundSerial_heldSn_key 是唯一防线（并发下靠它），这里先查一次是为了
  // 能说清"被哪张单占着"——只报"已存在"的话，仓管得自己翻草稿列表去找。
  const held = await findDraftHold('IN', sns, excludeOrderId);
  if (held) throw conflict(`序列号 ${held.sn} 已被入库单「${held.orderNo}」的草稿占用，请先撤销那张单`);
}
