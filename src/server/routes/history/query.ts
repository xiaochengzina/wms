import { Prisma } from '@prisma/client';
import { prisma } from '../../db.ts';
import { endOfDay, toDate } from '../../lib/http.ts';
import { lineSns } from '../../services/orderSerials.ts';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { handlerFromRemark, orderHandler } from '../../../shared/remark.ts';
import { z } from 'zod';

/**
 * 出入库记录的取数一侧（从 `routes/history.ts` 切出来）。
 *
 * 切这一刀的界线不是"文件太长"，而是**依赖不同**：这里只依赖 prisma 与共享口径，
 * 不碰 Fastify 的 reply/sheet；注册那一侧反过来只管参数解析和响应形状。
 * 混在一起时，改导出格式要滚过筛选逻辑，改筛选要滚过 Excel 表头 —— 而接口回归只测得到行为。
 */

export const historySchema = z.object({
  direction: z.enum(['ALL', 'IN', 'OUT']).default('ALL'),
  /**
   * ALL      全部
   * VALID    只看有效的（排除已作废）
   * CANCELLED 只看已作废
   * 其它值    按状态精确匹配（DRAFT / CONFIRMED / CANCELLED）
   */
  status: z.string().optional(),
  /** 业务类型，如 PURCHASE / SALE / LOAN / REPAIR */
  type: z.string().optional(),
  q: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export type HistoryFilter = z.infer<typeof historySchema>;

/** 导出时的上限，避免一次拉爆内存（正常情况下一年也就几千单） */
export const EXPORT_LIMIT = LIMITS.exportRows;

/**
 * type 支持两种写法：裸值 `SALE`，或带方向前缀 `OUT:SALE` / `IN:PURCHASE`。
 *
 * 前缀是给界面用的：TRANSFER 和 OTHER 在入库表和出库表里**同名**，
 * 只按裸值筛会把两个方向一起带出来 —— 用户选「出库 · 其它」却看到一堆入库单，
 * 而且前端下拉的 option value 会出现重复 key。裸值保持兼容（老链接、脚本照旧可用）。
 */
export function splitType(raw?: string): { value: string; dir: 'ALL' | 'IN' | 'OUT' } {
  const t = (raw ?? '').trim();
  if (!t) return { value: '', dir: 'ALL' };
  const m = t.match(/^(IN|OUT):(.+)$/);
  if (m && m[2]) return { value: m[2], dir: m[1] as 'IN' | 'OUT' };
  return { value: t, dir: 'ALL' };
}

/**
 * 入库 / 出库两张表共用的筛选形状。
 * 用两个 WhereInput 的**交集**而不是自己拼一份字段清单：自己拼就会漏（`lines: { some: … }` 这种
 * 嵌套写法第一次就漏了），而交集保证两边能用的字段完全一致 —— 这正是这张共用筛选的前提。
 * 原来这里是 `const common: any`：字段名拼错编译得过，运行时才变成一条 Prisma 的 500。
 */
type CommonWhere = Prisma.InboundOrderWhereInput & Prisma.OutboundOrderWhereInput;

/** 把筛选条件翻译成 Prisma where（入库、出库两张表共用同一套结构） */
export function buildWhere(f: HistoryFilter) {
  const common: CommonWhere = {};

  // 日期范围按「业务日期」过滤 —— 界面上那一列就是业务日期；
  // 按录入时间过滤的话，批量导入的历史单会全部挤在导入那一天，筛选形同虚设
  if (f.from || f.to) {
    common.bizDate = {};
    if (f.from) common.bizDate.gte = toDate(f.from, '起始日期');
    if (f.to) common.bizDate.lte = endOfDay(f.to);
  }

  const status = (f.status ?? '').trim();
  if (status && status !== 'ALL') {
    if (status === 'VALID') {
      // 「只看有效的」= 排除已作废
      common.status = { not: 'CANCELLED' };
    } else {
      common.status = status;
    }
  }

  const type = splitType(f.type);
  if (type.value && type.value !== 'ALL') common.type = type.value;

  const keyword = (f.q ?? '').trim();
  if (keyword) {
    common.OR = [
      { orderNo: { contains: keyword } },
      { remark: { contains: keyword } },
      // 走子表的关系查询（sn 上有索引），不再对 JSON 字符串做 contains 全表扫
      { lines: { some: { serials: { some: { sn: { contains: keyword.toUpperCase() } } } } } },
      { lines: { some: { product: { name: { contains: keyword } } } } },
    ];
  }

  return common;
}

/**
 * 两边共用的一份 include。**放在 normalize 之前**是因为下面要用 `typeof include` 推行类型。
 */
const include = {
  warehouse: { select: { id: true, name: true } },
  operator: { select: { displayName: true } },
  partner: { select: { name: true } },
  lines: { include: { product: { select: { name: true, sku: true, cpu: true, gpu: true, ram: true, disk: true } }, serials: true } },
} as const;

/** 入库单行 / 出库单行（带明细与商品）—— normalize 的入参形状 */
type OrderRow =
  | Prisma.InboundOrderGetPayload<{ include: typeof include }>
  | Prisma.OutboundOrderGetPayload<{ include: typeof include }>;

/**
 * 明细行的联合类型。**必须显式写出来**：`o.lines` 是两个数组类型的联合，
 * 直接 `.map((l: OrderLine) => …)` 时 TS 不会替我们分发（报"隐式 any"），
 * 而原来这里是 `(l: any)` —— 一个 any 掩盖的正是这一步没写出来的联合。
 */
type OrderLine = OrderRow extends { lines: (infer L)[] } ? L : never;

/** 把入库单/出库单统一成界面要的形状 */
export function normalize(o: OrderRow, direction: 'IN' | 'OUT') {
  const sns = (o.lines ?? []).flatMap((l: OrderLine) => lineSns(l));
  const names = Array.from(new Set((o.lines ?? []).map((l: OrderLine) => l.product?.name).filter(Boolean)));
  return {
    id: o.id,
    direction,
    orderNo: o.orderNo,
    type: o.type,
    typeLabel: (direction === 'IN' ? INBOUND_TYPES : OUTBOUND_TYPES)[o.type]?.label ?? o.type,
    status: o.status,
    bizDate: o.bizDate,
    confirmedAt: o.confirmedAt,
    createdAt: o.createdAt,
    /**
     * 记账时间：这笔业务真正落在流水上的那一刻（= 该单流水的 occurredAt）。
     * 和 confirmedAt 不是一回事 —— 补录三个月前的单，confirmedAt 是今天、bookedAt 是三个月前；
     * 界面现在只显示前者，把后者也带出来，调"为什么流水和大屏对不上"时不用再翻数据库。
     */
    bookedAt: o.bookedAt,
    totalQty: o.totalQty,
    totalAmountCents: o.totalAmountCents,
    warehouse: o.warehouse?.name ?? '',
    operator: o.operator?.displayName ?? '-',
    partner: o.partner?.name ?? '',
    productNames: names,
    /** 明细行上的商品（带配置字段）：流水表要显示「配置」列，只有型号名拼不出来 */
    products: (o.lines ?? []).map((l: OrderLine) => l.product).filter(Boolean),
    sns,
    /** 入库人：新单取 extra.handler，老单从备注前缀兜底；备注列只留人写真备注 */
    handler: direction === 'IN' ? orderHandler(o) : null,
    remark: handlerFromRemark(o.remark).remark ?? '',
  };
}

export type HistoryRow = ReturnType<typeof normalize>;

/**
 * 这条记录"是什么时候发生的"—— 取**真正操作的那一刻**：
 *   已确认/已撤销的单 = 确认时刻；草稿没确认过 = 录入时刻。
 *
 * 为什么不用业务日期（这是原来的口径）：业务日期是给人对账的，一张今天补录的三个月前的单
 * 会掉到三个月前的位置，"我刚点的那笔呢"。也不用记账时间 `bookedAt`：补录单故意记在
 * 业务日期上（作废/报表口径要一致），拿它排序等于拿业务日期排序，这个页面就白改了 ——
 * 要看记账口径请去「库存流水」，那一列本来就是 occurredAt。
 */
function happensAt(r: { confirmedAt: Date | string | null; createdAt: Date | string }): number {
  return new Date(r.confirmedAt ?? r.createdAt).getTime();
}

/**
 * 同一秒之内（批量导入的几千张单就是同一秒）再按业务日期倒序 —— 否则那一整块看着是乱序的，
 * 而"批量导入时业务日期才是你要看的时间"这句话仍然成立。
 * SQL 里的排序键必须和这个比较器**逐项一致**，否则翻页会漏记录。
 */
function compareRows(a: HistoryRow, b: HistoryRow): number {
  const byOp = happensAt(b) - happensAt(a);
  if (byOp !== 0) return byOp;
  const byBiz = new Date(b.bizDate).getTime() - new Date(a.bizDate).getTime();
  if (byBiz !== 0) return byBiz;
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

/** 拉取符合条件的记录（已合并、已按操作时间倒序） */
export async function fetchHistory(f: HistoryFilter, opts: { take: number; skip?: number }) {
  const base = buildWhere(f);
  // 类型带了方向前缀时，只查那一张表 —— 与 direction 取交集，两者都指定时以交集为准
  const tdir = splitType(f.type).dir;
  const wantIn = f.direction !== 'OUT' && tdir !== 'OUT';
  const wantOut = f.direction !== 'IN' && tdir !== 'IN';
  const skip = opts.skip ?? 0;
  const take = opts.take;

  // 合并分页：两边都取到 skip+take，合并排序后再切片，保证顺序正确
  const deep = skip + take;

  // 排序键分两半各查一次：SQL 里写不了 `COALESCE(confirmedAt, createdAt)`，
  // 而"取前 deep 条"必须和被排的键一致，否则翻到第二页就会漏记录/重记录。
  // 确认过的（按 confirmedAt）与还没确认的草稿（按 createdAt）各取前 deep 条，
  // 并集一定包含真正的前 deep 条 —— 少取任何一半都不行。
  const confirmed = { ...base, confirmedAt: { not: null } };
  const draftOnly = { ...base, confirmedAt: null };

  const [ins, inUnconfirmed, outs, outUnconfirmed, inTotal, outTotal] = await Promise.all([
    wantIn
      ? prisma.inboundOrder.findMany({
          where: confirmed,
          orderBy: [{ confirmedAt: 'desc' }, { bizDate: 'desc' }, { createdAt: 'desc' }],
          take: deep,
          include,
        })
      : Promise.resolve([] as OrderRow[]),
    wantIn
      ? prisma.inboundOrder.findMany({ where: draftOnly, orderBy: [{ createdAt: 'desc' }, { bizDate: 'desc' }], take: deep, include })
      : Promise.resolve([] as OrderRow[]),
    wantOut
      ? prisma.outboundOrder.findMany({
          where: confirmed,
          orderBy: [{ confirmedAt: 'desc' }, { bizDate: 'desc' }, { createdAt: 'desc' }],
          take: deep,
          include,
        })
      : Promise.resolve([] as OrderRow[]),
    wantOut
      ? prisma.outboundOrder.findMany({ where: draftOnly, orderBy: [{ createdAt: 'desc' }, { bizDate: 'desc' }], take: deep, include })
      : Promise.resolve([] as OrderRow[]),
    wantIn ? prisma.inboundOrder.count({ where: base }) : Promise.resolve(0),
    wantOut ? prisma.outboundOrder.count({ where: base }) : Promise.resolve(0),
  ]);

  // 按操作时间倒序（刚做的那一笔在最上面），同一秒再按业务日期、再按录入时间
  const merged = [
    ...ins.map((o) => normalize(o, 'IN')),
    ...inUnconfirmed.map((o) => normalize(o, 'IN')),
    ...outs.map((o) => normalize(o, 'OUT')),
    ...outUnconfirmed.map((o) => normalize(o, 'OUT')),
  ].sort(compareRows);

  return { merged, total: inTotal + outTotal };
}
