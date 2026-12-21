import { z } from 'zod';
import { prisma, writeTx } from '../../db.ts';
import { AppError, badRequest, toDate } from '../../lib/http.ts';
import { confirmInboundOrder, TX_OPTIONS } from '../../services/stock.ts';
import { findOrCreateProduct, nextOrderNo, specKeyOf } from '../../lib/sku.ts';
import { listDraftHolds } from '../../services/orderSerials.ts';
import { parsePastedRows } from '../../../shared/pastedRow.ts';
import { LIMITS } from '../../../shared/constants.ts';
import { statusLabel } from '../../services/stock/shared.ts';
import { writeExtra } from '../../lib/extra.ts';

/**
 * 批量入库（`POST /inbound/batch` 的实现）：一次粘贴多行 → **一张单 N 台**。
 *
 * 与 `quick.ts`（一次一台）的差别只在"收多少行、怎么报错"，落库走的是同一个引擎：
 * 型号按 specKey 找/建、建草稿即占位、同一个事务里确认。所以撤销、对账、流水口径
 * 与单机入库完全一致，没有第二套记账逻辑。
 *
 * 三条刻意的设计，改之前先读理由：
 *
 * 1. **先整批预检，一行有错就一台都不入**。错误按行号点名（`data.rows`），
 *    因为"入了 87 台、剩 13 台不知道去哪了"比"重粘一次"贵得多。
 * 2. **业务日期取整批那一个，入库人逐行取第 8 列**。`InboundOrder` 只有一个 `bizDate` 列，
 *    一台机器一条日期在这套模型里存不下，界面上也不显示行日期参与记账；
 *    而"谁收的这台"是**每台机器各自的事实**（一批可能不止一个人收货），所以落在明细行的
 *    `handler` 列上，读取时 行 → 单据 → 备注前缀 三级取。单据级那一列在全批同名时写同一个名字，
 *    出现多个不同名字时留空 —— 留空比"随便挑一个冒充整批"诚实。
 *    备注同样是每行各自的（明细行有 `remark`，确认时落到每台机器上）。
 * 3. **库位容量不在这里预检**。那条判据住在 `services/capacity.ts`，只在"真正记账那一刻"
 *    执行（见它文件头的理由）；在这里再算一遍就是第二份真相，改上限的行为会分叉。
 *    装不下时事务整体回滚，同样满足"一行错整批不入库"。
 */

export const batchSchema = z.object({
  /** 整段粘贴内容（一行一台）；后端自己再解析一遍，前端不参与判定 */
  raw: z.string().min(1, "请粘贴要入库的行"),
  warehouseId: z.string().min(1, '请选择仓库'),
  locationId: z.string().optional().nullable(),
  /** 与 `/quick` 同一条规则：未归位必须显式声明，不能靠"没传库位"蒙过去 */
  allowNoLocation: z.boolean().optional().nullable(),
  bizDate: z.string().optional().nullable(),
  refNo: z.string().trim().max(60).optional().nullable(),
  partnerId: z.string().optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
});

export type BatchBody = z.infer<typeof batchSchema>;

/** 预检报出来的单行问题 */
export interface BatchRowError {
  /** 粘贴内容里看得见的行号（空行不占号） */
  line: number;
  sn: string;
  reason: string;
}

export class BatchPrecheckError extends AppError {
  constructor(rows: BatchRowError[]) {
    super(`${rows.length} 行有问题，这一批一台都没有入库`, 400, 'BATCH_PRECHECK', { rows });
    this.name = 'BatchPrecheckError';
  }
}

/** 一台机器要落进的那一行明细：型号 + 单价 + 行备注 + 入库人四者共同决定分组 */
interface PendingRow {
  line: number;
  sn: string;
  model: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  costCents: number;
  remark: string | null;
  handler: string | null;
}

async function precheck(body: BatchBody) {
  const rows = parsePastedRows(body.raw);
  if (rows.length === 0) {
    throw badRequest('没有识别到任何一行。请从 Excel 里选中整行复制（Ctrl+C）再粘贴，手工敲空格会被拒绝');
  }
  if (rows.length > LIMITS.batchInbound) {
    throw badRequest(
      `一次最多入 ${LIMITS.batchInbound} 台，这次粘了 ${rows.length} 行。请分几次提交（每张单最多 ${LIMITS.batchInbound} 台）`,
    );
  }

  const errors: BatchRowError[] = [];
  const seen = new Map<string, number>();
  const ok: PendingRow[] = [];

  for (const r of rows) {
    const sn = r.sn.toUpperCase();
    if (r.issues.length) {
      errors.push({ line: r.line, sn, reason: r.issues.join('；') });
      continue;
    }
    const first = seen.get(sn);
    if (first !== undefined) {
      errors.push({ line: r.line, sn, reason: `序列号与第 ${first} 行重复（同一批里不许出现两次）` });
      continue;
    }
    seen.set(sn, r.line);
    ok.push({
      line: r.line,
      sn,
      model: r.model,
      cpu: r.cpu,
      gpu: r.gpu,
      ram: r.ram,
      disk: r.disk,
      // 价格留空按 0 记账（与单机入库同一口径：costCents 非空，缺成本是常态不是错误）
      costCents: r.costYuan != null ? Math.round(r.costYuan * 100) : 0,
      remark: r.remark?.trim() || null,
      handler: r.handler?.trim() || null,
    });
  }

  // 格式错的行先记下但**不提前抛**：一次把两类问题都报全，让人改一遍就够，
  // 而不是"改完格式再撞序列号重复"来回两趟
  const sns = ok.map((r) => r.sn);
  const [existing, holds] = await Promise.all([
    prisma.serialItem.findMany({ where: { sn: { in: sns } }, select: { sn: true, status: true } }),
    listDraftHolds('IN', sns),
  ]);
  const existed = new Map(existing.map((e) => [e.sn, e]));
  const held = new Map(holds.map((h) => [h.sn, h.orderNo]));

  for (const r of ok) {
    // VOIDED = 采购单被撤销后留下的档案：SN 仍占用，但允许重新采购建档（与 quick 同一条例外）
    const hit = existed.get(r.sn);
    if (hit && hit.status !== 'VOIDED') {
      errors.push({ line: r.line, sn: r.sn, reason: `已在系统里（${statusLabel(hit.status)}），不能重复采购入库` });
    }
    const orderNo = held.get(r.sn);
    if (orderNo) errors.push({ line: r.line, sn: r.sn, reason: `被未确认的入库单 ${orderNo} 占着，请先确认或作废那张单` });
  }
  if (errors.length) throw new BatchPrecheckError(errors);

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

  return { rows, ok, location };
}

/**
 * 整批入库：预检 → 建型号 → 建单 → 确认，全在同一个写事务里（任何一步失败整体回滚）。
 * 返回**数据**，响应形状仍由 `routes/inbound.ts` 拼。
 */
export async function createBatchInbound(body: BatchBody, user: { id: string; username: string }) {
  const { ok, location } = await precheck(body);

  let bizDate = new Date();
  if (body.bizDate) {
    bizDate = toDate(body.bizDate, '业务日期');
    if (Number.isNaN(bizDate.getTime())) throw badRequest(`业务日期「${body.bizDate}」无法识别`);
  }
  const { order, lineCount, createdProducts, serials } = await writeTx(async (tx) => {
    // 先按**配置**去重：500 台同型号只查/建一次型号（逐台就是 500 次往返，
    // 而写事务里只有一个写者，这段时间全系统的写都在排队）
    const productOf = new Map<string, { id: string; name: string }>();
    let createdCount = 0;
    for (const r of ok) {
      const key = specKeyOf({ model: r.model, cpu: r.cpu, gpu: r.gpu, ram: r.ram, disk: r.disk });
      if (productOf.has(key)) continue;
      const found = await findOrCreateProduct(
        { model: r.model, cpu: r.cpu, gpu: r.gpu, ram: r.ram, disk: r.disk, costCents: r.costCents },
        tx,
      );
      productOf.set(key, { id: found.product.id, name: found.product.name });
      if (found.created) createdCount += 1;
    }

    // 明细按「型号 + 单价 + 行备注 + 入库人」归组：这四样都是确认时从明细行落到**每台机器**上的
    // （`SerialItem.costCents` / `remark`，入库人走本行新增的 `handler` 列），
    // 少一个分组键就会把"张三收的"和"李四收的"挤成一行，事后谁也分不出来。
    const groups = new Map<
      string,
      { productId: string; unitCostCents: number; remark: string | null; handler: string | null; sns: string[] }
    >();
    for (const r of ok) {
      const key = specKeyOf({ model: r.model, cpu: r.cpu, gpu: r.gpu, ram: r.ram, disk: r.disk });
      const product = productOf.get(key);
      if (!product) continue; // 配置去重后必然有，这里只是让类型收窄
      const gk = `${product.id}|${r.costCents}|${r.remark ?? ''}|${r.handler ?? ''}`;
      const g = groups.get(gk) ?? { productId: product.id, unitCostCents: r.costCents, remark: r.remark, handler: r.handler, sns: [] };
      g.sns.push(r.sn);
      groups.set(gk, g);
    }

    const lines = [...groups.values()];
    // 单据级那一列只在**全批同一个名字**时写它；出现多个不同名字就留空 ——
    // 随便挑一个冒充整批，等于在"这台是谁收的"上面造假。逐行的真相在 lines[].handler。
    const names = [...new Set(lines.map((l) => l.handler).filter(Boolean) as string[])];
    const orderNo = await nextOrderNo(tx, 'RK');
    const draft = await tx.inboundOrder.create({
      data: {
        orderNo,
        type: 'PURCHASE',
        status: 'DRAFT',
        partnerId: body.partnerId || null,
        warehouseId: body.warehouseId,
        locationId: body.locationId || null,
        bizDate,
        refNo: body.refNo || null,
        remark: body.remark?.trim() || null,
        handler: names.length === 1 ? names[0] : null,
        // extra 只留诊断信息：来源 + 原始粘贴（逐行的原始内容在 remarks 里查不到，靠它回溯）
        extra: writeExtra({ source: 'excel-paste-batch', lines: ok.length, raw: body.raw.slice(0, 4000) }),
        operatorId: user.id,
        totalQty: ok.length,
        totalAmountCents: lines.reduce((a, l) => a + l.unitCostCents * l.sns.length, 0),
        lines: {
          create: lines.map((l) => ({
            productId: l.productId,
            qty: l.sns.length,
            unitCostCents: l.unitCostCents,
            remark: l.remark,
            // 一批可能不止一个人收货：入库人落在自己那一行，读取时 行 → 单据 → 备注前缀 三级取
            handler: l.handler,
            // 建单即占位：并发下同一台机器进不了两张草稿（唯一索引是最终防线）
            serials: { create: l.sns.map((sn) => ({ sn, heldSn: sn })) },
          })),
        },
      },
    });
    await confirmInboundOrder(draft.id, { userId: user.id, username: user.username }, tx);
    // 逐台回吐：界面上"打印这 N 张标签"要拿这些内容建标签（标签印的是型号名与配置，
    // 不是粘贴原文），少给一个字段界面上那一行就是空的 —— 投影漏字段踩过两次
    const serials = ok.map((r) => ({
      sn: r.sn,
      model: productOf.get(specKeyOf({ model: r.model, cpu: r.cpu, gpu: r.gpu, ram: r.ram, disk: r.disk }))?.name ?? r.model,
      cpu: r.cpu,
      gpu: r.gpu,
      ram: r.ram,
      disk: r.disk,
      priceYuan: r.costCents / 100,
      remark: r.remark,
      handler: r.handler,
    }));
    return { order: draft, lineCount: lines.length, createdProducts: createdCount, serials };
  }, TX_OPTIONS);

  return { order, location, qty: ok.length, lineCount, createdProducts, serials, bizDate };
}
