import { z } from 'zod';
import { prisma, writeTx } from '../../db.ts';
import { badRequest, notFound } from '../../lib/http.ts';
import { confirmInboundOrder, parseSnList, statusLabel, TX_OPTIONS } from '../../services/stock.ts';
import { nextOrderNo } from '../../lib/sku.ts';
import { writeExtra } from '../../lib/extra.ts';
import { originalInboundHandler } from '../../services/inboundHandler.ts';
import { snTokens } from '../../../shared/sn-list.ts';
import { LIMITS, RETURN_INBOUND_STATUS } from '../../../shared/constants.ts';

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

  /**
   * 界面没选库位时，沿用这台机器**出库时挂的那一格**（从本机的出库流水腿里取）。
   *
   * 以前留空就等于"未归位"：机器实际还在原来的架子上，账上却变成无库位，
   * 大屏热力图少一台、库位查询里它排到最后，第二天还得人再去移一次。
   * 原来的库位满了则**明确要人指定**，不擅自换一格 —— 替人决定放哪，
   * 事后没人记得住是哪一格（容量这条底线见 services/capacity.ts）。
   */
  let locationId = body.locationId || null;
  let autoLocation = false;
  if (!locationId) {
    // 这台机器最后一次"出去"时挂的那一格（撤销出库归位用的是同一个取法）。
    // 只按 direction=OUT 取：调拨转入腿本来就是 IN，不需要再排它出去。
    const lastOut = await prisma.stockLedger.findFirst({
      where: { serialId: serial.id, direction: 'OUT' },
      orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
      select: { locationId: true },
    });
    locationId = lastOut?.locationId ?? null;
    autoLocation = !!locationId;
  }

  const order = await writeTx(
    async (tx) => {
      if (autoLocation && locationId) {
        const loc = await tx.location.findUnique({
          where: { id: locationId },
          select: { id: true, code: true, name: true, capacity: true, warehouseId: true },
        });
        // 那个库位后来被删了，或者这次退回的是**另一个仓库** —— 都不该沿用：
        // 机器的仓库以本次选择为准，挂上别仓的库位就是一台机器两个归属（底线 5）
        if (!loc || loc.warehouseId !== body.warehouseId) locationId = null;
        else if (loc.capacity != null) {
          const occupied = await tx.serialItem.count({ where: { locationId: loc.id, status: 'IN_STOCK' } });
          if (occupied + 1 > loc.capacity) {
            throw badRequest(
              `这台机器原来放在「${loc.code} ${loc.name}」，但那个库位已经放满（${occupied}/${loc.capacity} 台）。` +
                `请在「放到哪个库位」里指定一个库位，或先腾出位置。`,
            );
          }
        }
      }

      const orderNo = await nextOrderNo(tx, 'RK');
      const draft = await tx.inboundOrder.create({
        data: {
          orderNo,
          type: 'RETURN',
          status: 'DRAFT',
          warehouseId: body.warehouseId,
          locationId,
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

/**
 * 连扫收回（`POST /return-batch`）—— 一次把 N 台已贴自家标签的机器收回来。
 *
 * 为什么单独一条路而不是把 `/return` 改成能吃多个号：那条端点的契约是"一台"，
 * 界面、审计与对接方都按一台写；改成可多可少会让"半批成功"这件事没有形状。
 * 批量这条路自己定自己的规则，但**每台机器的校验仍走引擎那一份**
 * （`confirmInboundOrder` 里的 `RETURN_INBOUND_STATUS` 守卫），不在这里另写一套状态表。
 *
 * 与单机退货的三处不同，都是"一批只能有一个答案"逼出来的：
 * - **库位**：单机那条会沿用这台机器出去时那一格；一批 N 台来自不同格子，
 *   一张单只有一个 `locationId`，所以要么整批显式选一格（按 N 台做容量守卫），
 *   要么整批未归位（返回里如实报 `unplaced`，界面必须说出来）。
 * - **价格与经手人**：留空时**逐台**沿用各自当初的入库成本 / 入库人，不取第一个的值。
 * - **预检**：一行错整批不入（与批量入库同一条规矩）。预检的产物是"点名的前几台"，
 *   不是"第 37 行失败"——扫码枪场景里人数不出行号。
 */
export const returnBatchSchema = z.object({
  /** 一串序列号（数组或换行/逗号分隔的文本都行；自家标签码会先换成号） */
  sns: z.union([z.array(z.string()), z.string()]),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  priceYuan: z.number().min(0).max(1_000_000).optional().nullable(),
  handler: z.string().trim().max(60).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
}).strict();

export async function createReturnBatch(
  body: z.infer<typeof returnBatchSchema>,
  user: { id: string; username: string },
) {
  const sns = snTokens(body.sns);
  if (!sns.length) throw badRequest('请扫描或输入至少一个序列号');
  if (sns.length > LIMITS.batchInbound) {
    throw badRequest(`一次最多收回 ${LIMITS.batchInbound} 台，当前 ${sns.length} 个号，请分批`);
  }

  const serials = await prisma.serialItem.findMany({
    where: { sn: { in: sns } },
    include: { product: { select: { id: true, name: true, sku: true } } },
  });
  const bySn = new Map(serials.map((s) => [s.sn, s]));
  const missing = sns.filter((x) => !bySn.has(x));
  if (missing.length) {
    throw badRequest(
      `这些序列号不在系统里：${nameList(missing)}`
      + ' —— 标签是我们入库时才打印的，扫到自家标签说明这台已有档案；新机器请走「采购入库」',
    );
  }
  /** 状态守卫读引擎那一份（`RETURN_INBOUND_STATUS.RETURN`），不在这里抄第二份 */
  const allowed = RETURN_INBOUND_STATUS.RETURN ?? [];
  const wrong = serials.filter((s) => !allowed.includes(s.status));
  if (wrong.length) {
    throw badRequest(
      `这些机器不能退货收回：${wrong.slice(0, 5).map((s) => `${s.sn}（${statusLabel(s.status)}）`).join('、')}`
      + (wrong.length > 5 ? ` 等 ${wrong.length} 台` : '')
      + ` —— 退货只收「${allowed.map(statusLabel).join('、')}」的机器；借出的请用「归还」，维修中的请用「返库」`,
    );
  }

  // 批量这条**不自动沿用**每台原来那一格（一张单只有一个 locationId），所以这里不会被改写 → const
  const locationId = body.locationId || null;
  if (locationId) {
    const loc = await prisma.location.findFirst({
      where: { id: locationId, warehouseId: body.warehouseId },
      select: { id: true, code: true, name: true, capacity: true, active: true },
    });
    if (!loc) throw badRequest('那个库位不属于所选仓库（或已被删除）');
    if (!loc.active) throw badRequest(`库位「${loc.code} ${loc.name}」已停用，请换一格或留空整批未归位`);
    if (loc.capacity != null) {
      const occupied = await prisma.serialItem.count({ where: { locationId: loc.id, status: 'IN_STOCK' } });
      if (occupied + sns.length > loc.capacity) {
        throw badRequest(
          `「${loc.code} ${loc.name}」只能再放 ${Math.max(0, loc.capacity - occupied)} 台，这批有 ${sns.length} 台`
          + `（容量 ${loc.capacity}，已放 ${occupied}）。请换一格、分两批，或留空让这批先未归位。`,
        );
      }
    }
  }

  const order = await writeTx(
    async (tx) => {
      const orderNo = await nextOrderNo(tx, 'RK');
      const lines = await Promise.all(
        sns.map(async (sn) => {
          const serial = bySn.get(sn);
          const costCents = body.priceYuan != null ? Math.round(body.priceYuan * 100) : (serial?.costCents ?? 0);
          const lineRemark = body.remark?.trim() || serial?.remark || null;
          return {
            productId: serial?.productId ?? '',
            qty: 1,
            unitCostCents: costCents,
            serials: { create: [{ sn, heldSn: sn }] },
            remark: lineRemark,
            handler: body.handler?.trim() || (serial ? await originalInboundHandler(tx, serial) : null),
          };
        }),
      );
      const totalAmountCents = lines.reduce((a, l) => a + l.unitCostCents, 0);
      const draft = await tx.inboundOrder.create({
        data: {
          orderNo,
          type: 'RETURN',
          status: 'DRAFT',
          warehouseId: body.warehouseId,
          locationId,
          bizDate: new Date(),
          remark: body.remark?.trim() || '连扫收回',
          handler: body.handler?.trim() || null,
          extra: writeExtra({ source: 'return-batch' }),
          operatorId: user.id,
          totalQty: sns.length,
          totalAmountCents,
          lines: { create: lines },
        },
      });
      // 建单 + 确认同一个事务：任何一台在确认时被拦下（状态、归属、容量）整批回滚，
      // 不留"入了 87 台、剩 13 台挂在草稿上"这种半批
      await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
      return tx.inboundOrder.findUniqueOrThrow({ where: { id: draft.id } });
    },
    TX_OPTIONS,
  );

  const location = order.locationId
    ? await prisma.location.findUnique({ where: { id: order.locationId }, select: { code: true, name: true } })
    : null;

  return {
    order,
    qty: sns.length,
    /** 整批没落格子时的台数（界面必须把它说出来，否则人以为已经上架了） */
    unplaced: order.locationId ? 0 : sns.length,
    location,
    serials: sns.map((sn) => ({ sn, model: bySn.get(sn)?.product?.name ?? '' })),
  };
}

/** 点名的上限：报 5 个够看清，报 500 个会把提示撑成一屏日志 */
function nameList(list: string[]): string {
  return list.length <= 5 ? `${list.join('、')} ` : `${list.slice(0, 5).join('、')} 等 ${list.length} 个 `;
}
