import { z } from 'zod';
import { prisma, writeTx } from '../../db.ts';
import { badRequest, notFound } from '../../lib/http.ts';
import { confirmInboundOrder, parseSnList, TX_OPTIONS } from '../../services/stock.ts';
import { nextOrderNo } from '../../lib/sku.ts';
import { writeExtra } from '../../lib/extra.ts';
import { originalInboundHandler } from '../../services/inboundHandler.ts';

/**
 * 退货入库（`POST /return` 的实现，从 `routes/inbound.ts` 切出来）。
 *
 * 它和草稿那条路径唯一的共同点是都写 `InboundOrder`，依赖却完全不同：
 * 明细行的 productId 由 **SN 反查**（操作员不需要知道型号内部编码），
 * 经手人在界面留空时退回**这台机器当初的入库人**（`originalInboundHandler`，
 * 它自己又要翻两级：机器档案上的单号 → 以流水为准）。
 *
 * 这条路以前在界面上完全不存在：采购入库会因"SN 已存在"拒绝、借出归还要求状态是借出、
 * 维修返库要求状态是维修中，一台 SOLD 的机器**没有任何入口能收回库**，只能去改数据库。
 */

export const returnSchema = z.object({
  sn: z.string().min(1, '请扫描或输入序列号'),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  /** 退回价格：留空沿用这台机器当初的入库成本 */
  priceYuan: z.number().min(0).max(1_000_000).optional().nullable(),
  handler: z.string().trim().max(60).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
});

export async function createReturnInbound(
  body: z.infer<typeof returnSchema>,
  user: { id: string; username: string },
) {
  const sns = parseSnList(body.sn);
  if (sns.length !== 1) throw badRequest('退货入库一次只处理一台，请只填一个序列号');
  const sn = sns[0];
  if (!sn) throw badRequest('退货入库一次只处理一台，请只填一个序列号');

  const serial = await prisma.serialItem.findUnique({
    where: { sn },
    include: { product: { select: { id: true, name: true, sku: true } } },
  });
  if (!serial) {
    throw notFound(`序列号 ${sn} 不在系统里 —— 新机器请走「采购入库」`);
  }

  const costCents = body.priceYuan != null ? Math.round(body.priceYuan * 100) : serial.costCents;
  // 留空就沿用这台机器当初的备注：机器档案那层本来就跟着机器走（stock.ts 的 existing.remark 兜底），
  // 但单据上的备注列以前会是空的 —— 出入库记录里这张退货单看起来"什么都没写"。
  // 现在和经手人一样，界面留空 = 用旧值，界面填了 = 用填的。
  const returnRemark = body.remark?.trim() || serial.remark || null;

  const order = await writeTx(
    async (tx) => {
      const orderNo = await nextOrderNo(tx as any, 'RK');
      const draft = await tx.inboundOrder.create({
        data: {
          orderNo,
          type: 'RETURN',
          status: 'DRAFT',
          warehouseId: body.warehouseId,
          locationId: body.locationId || null,
          bizDate: new Date(),
          remark: returnRemark,
          // 界面上填了就用填的；留空就沿用这台机器当初的入库人（而不是留一行空白）
          handler: body.handler?.trim() || (await originalInboundHandler(tx, serial)),
          extra: writeExtra({ source: 'return-ui' }),
          operatorId: user.id,
          totalQty: 1,
          totalAmountCents: costCents,
          lines: {
            create: [
              {
                productId: serial.productId,
                qty: 1,
                unitCostCents: costCents,
                // 建单即占位：如果这个 SN 已被别的草稿占着，唯一索引会让整个事务回滚，
                // 不会出现"建了草稿、确认时才报错、机器却已经贴了标签"的情况
                serials: { create: [{ sn, heldSn: sn }] },
                remark: returnRemark,
              },
            ],
          },
        },
      });
      // 建单 + 确认同一个事务：确认失败（状态不是已售等）整体回滚，不留孤儿草稿
      await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
      return tx.inboundOrder.findUniqueOrThrow({
        where: { id: draft.id },
        include: { lines: true },
      });
    },
    TX_OPTIONS,
  );

  const location = order.locationId
    ? await prisma.location.findUnique({ where: { id: order.locationId }, select: { code: true, name: true } })
    : null;

  return { order, serial, sn, costCents, location };
}
