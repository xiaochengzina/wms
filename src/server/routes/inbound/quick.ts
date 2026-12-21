import { z } from 'zod';
import { prisma, writeTx } from '../../db.ts';
import { badRequest, conflict, toDate } from '../../lib/http.ts';
import { confirmInboundOrder, TX_OPTIONS } from '../../services/stock.ts';
import { findOrCreateProduct, nextOrderNo } from '../../lib/sku.ts';
import { parsePastedRow } from '../../../shared/pastedRow.ts';
import { SERIAL_STATUS } from '../../../shared/constants.ts';
import { writeExtra } from '../../lib/extra.ts';

/**
 * 粘贴一行即入库（`POST /quick` 的实现，从 `routes/inbound.ts` 切出来）。
 *
 * 这一片的依赖和草稿那条完全不同：要解析 Excel 整行（`parsePastedRow`）、
 * 要按「型号+CPU+显卡+内存+硬盘」找/建型号（`findOrCreateProduct`，specKey 唯一约束那条底线在这里落地）、
 * 要把原始整行留在 `extra` 里当诊断信息。把它们和建草稿的校验放在一个文件里，
 * 顶部就得同时 import 两套毫不相干的东西。
 *
 * 返回**数据**，响应形状仍由 `routes/inbound.ts` 拼 —— 契约只在注册文件出现一次。
 */

export const quickSchema = z.object({
  /** 从 Excel 粘贴的原始整行，后端会自己再解析一遍，前端传的字段只作为修正 */
  raw: z.string().optional().nullable(),
  date: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  cpu: z.string().optional().nullable(),
  gpu: z.string().optional().nullable(),
  ram: z.string().optional().nullable(),
  disk: z.string().optional().nullable(),
  costYuan: z.number().optional().nullable(),
  sn: z.string().optional().nullable(),
  handler: z.string().optional().nullable(),
  remark: z.string().optional().nullable(),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  /**
   * 确实要"未归位入库"时**必须显式带这个**。界面上对应「允许不指定库位」开关（默认关）。
   * 不把 `locationId` 直接改成可选就完事：那样前端哪天出个 bug 没传库位，
   * 就会静默建出一堆未归位机器 —— 而"没落位"在列表里看着和"还没摆"一样，没人会发现。
   */
  allowNoLocation: z.boolean().optional().nullable(),
});

/**
 * 粘贴一行即入库：解析 → 自动找/建型号 → 建单 → 确认，一台一次。
 * 这是仓库实际用的入口（从 Excel 复制一行 → 系统解析 → 直接入库），
 * 符合"一次入一个"的实际做法。
 */
export async function createQuickInbound(
  body: z.infer<typeof quickSchema>,
  user: { id: string; username: string },
) {
  const parsed = parsePastedRow(body.raw ?? '');
  const pick = (v: string | null | undefined, fallback: string) => (v ?? '').trim() || fallback;

  const model = pick(body.model, parsed.model);
  const sn = pick(body.sn, parsed.sn).toUpperCase();
  const cpu = pick(body.cpu, parsed.cpu);
  const gpu = pick(body.gpu, parsed.gpu);
  const ram = pick(body.ram, parsed.ram);
  const disk = pick(body.disk, parsed.disk);
  const handler = pick(body.handler, parsed.handler);
  const remark = pick(body.remark, parsed.remark);
  const dateStr = pick(body.date, parsed.date ?? '');
  const costYuan = body.costYuan ?? parsed.costYuan;

  if (!model) throw badRequest('没有识别出型号，请检查粘贴的内容是否完整');
  if (!sn) throw badRequest('没有识别出序列号，请检查粘贴的内容是否完整');

  // 走 `toDate` 而不是裸 `new Date(dateStr)`：横杠写法会得到 UTC 零点、斜杠写法得到本地零点，
  // 同一格里两种写法能把同一笔归到不同天（P0-4 的写入侧）
  let bizDate = new Date();
  if (dateStr) bizDate = toDate(dateStr, '入库日期');

  if (!body.locationId && !body.allowNoLocation) {
    throw badRequest('请选择库位；确实要"未归位入库"请打开「允许不指定库位」开关');
  }
  let location = null;
  if (body.locationId) {
    const found = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!found) throw badRequest('库位不存在');
    if (found.warehouseId !== body.warehouseId) throw badRequest('库位不属于所选仓库');
    location = found;
  }

  // 先查序列号，避免建了单才发现重复；VOIDED 档案（采购单被撤销）允许重新采购建档
  const existed = await prisma.serialItem.findUnique({ where: { sn } });
  if (existed && existed.status !== 'VOIDED') {
    throw conflict(`序列号 ${sn} 已经在系统里（当前状态：${SERIAL_STATUS[existed.status]?.label ?? existed.status}）`);
  }

  const costCents = costYuan != null && costYuan >= 0 ? Math.round(costYuan * 100) : null;

  // 入库人存自己的列 InboundOrder.handler（见下方 create），不再拼进备注：
  // 备注是给人写的，拼进前缀后前端就得拆字符串才能分列显示。
  const remarkText = remark?.trim() || null;

  // 建型号 + 建草稿 + 确认，全在同一个事务里：中途任何一步失败整体回滚。
  // 原来 findOrCreateProduct 在事务外，"SN 重复"这类后面才失败的请求会留下
  // 一个没有任何机器挂着的半成品型号 —— 而接口文档一直写着"不会留下半成品型号"。
  const { order, product, created } = await writeTx(async (tx) => {
    const found = await findOrCreateProduct({ model, cpu, gpu, ram, disk, costCents }, tx);
    const orderNo = await nextOrderNo(tx, 'RK');
    const draft = await tx.inboundOrder.create({
      data: {
        orderNo,
        type: 'PURCHASE',
        status: 'DRAFT',
        warehouseId: body.warehouseId,
        locationId: body.locationId || null,
        bizDate,
        remark: remarkText || null,
        // 入库人进自己的列；extra 只留诊断信息（来源 + 粘贴的原始整行）
        handler: handler || null,
        extra: writeExtra({ source: 'excel-paste', raw: parsed.raw }),
        operatorId: user.id,
        totalQty: 1,
        totalAmountCents: found.product.costCents,
        lines: {
          create: [
            {
              productId: found.product.id,
              qty: 1,
              unitCostCents: found.product.costCents,
              // 建单即占位：如果这个 SN 已被别的草稿占着，唯一索引会让整个事务回滚，
              // 不会出现"建了草稿、确认时才报错、机器却已经贴了标签"的情况
              serials: { create: [{ sn, heldSn: sn }] },
              // 备注写到行上，确认入库时会带到这台机器的记录里
              remark: remarkText || null,
            },
          ],
        },
      },
    });
    await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
    return { order: draft, product: found.product, created: found.created };
  }, TX_OPTIONS);

  return { order, product, created, sn, model, location };
}
