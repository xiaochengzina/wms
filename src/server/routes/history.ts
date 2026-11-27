import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.ts';
import { listQuery, pageParams, paged, parse, toDate } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { lineSns } from '../services/orderSerials.ts';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES, ORDER_STATUS, SERIAL_STATUS } from '../../shared/constants.ts';
import { handlerFromRemark, orderHandler } from '../../shared/remark.ts';
import { specLine } from '../../shared/spec.ts';
import { z } from 'zod';
import { sheetToCsv, sheetToXlsx, sendSheet, type Sheet } from '../lib/sheet.ts';

/**
 * 历史记录。
 *
 * 入库单和出库单在库里是两张表，界面要的是"一条按时间倒序的记录流"，
 * 所以这里各取一段、合并、再排序切页。数据量级（每天几十单）下完全够用。
 */

const historySchema = z.object({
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

type HistoryFilter = z.infer<typeof historySchema>;

/** 导出时的上限，避免一次拉爆内存（正常情况下一年也就几千单） */
const EXPORT_LIMIT = LIMITS.exportRows;

/**
 * type 支持两种写法：裸值 `SALE`，或带方向前缀 `OUT:SALE` / `IN:PURCHASE`。
 *
 * 前缀是给界面用的：TRANSFER 和 OTHER 在入库表和出库表里**同名**，
 * 只按裸值筛会把两个方向一起带出来 —— 用户选「出库 · 其它」却看到一堆入库单，
 * 而且前端下拉的 option value 会出现重复 key。裸值保持兼容（老链接、脚本照旧可用）。
 */
function splitType(raw?: string): { value: string; dir: 'ALL' | 'IN' | 'OUT' } {
  const t = (raw ?? '').trim();
  if (!t) return { value: '', dir: 'ALL' };
  const m = t.match(/^(IN|OUT):(.+)$/);
  if (m && m[2]) return { value: m[2], dir: m[1] as 'IN' | 'OUT' };
  return { value: t, dir: 'ALL' };
}

/** 把筛选条件翻译成 Prisma where（入库、出库两张表共用同一套结构） */
function buildWhere(f: HistoryFilter) {
  const common: any = {};

  // 日期范围按「业务日期」过滤 —— 界面上那一列就是业务日期；
  // 按录入时间过滤的话，批量导入的历史单会全部挤在导入那一天，筛选形同虚设
  if (f.from || f.to) {
    common.bizDate = {};
    if (f.from) common.bizDate.gte = toDate(f.from, '起始日期');
    if (f.to) common.bizDate.lte = toDate(`${f.to} 23:59:59`, '截止日期');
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

/** 把入库单/出库单统一成界面要的形状 */
function normalize(o: any, direction: 'IN' | 'OUT') {
  const sns = (o.lines ?? []).flatMap((l: any) => lineSns(l));
  const names = Array.from(new Set((o.lines ?? []).map((l: any) => l.product?.name).filter(Boolean)));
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
    products: (o.lines ?? []).map((l: any) => l.product).filter(Boolean),
    sns,
    /** 入库人：新单取 extra.handler，老单从备注前缀兜底；备注列只留人写真备注 */
    handler: direction === 'IN' ? orderHandler(o) : null,
    remark: handlerFromRemark(o.remark).remark ?? '',
  };
}

const include = {
  warehouse: { select: { id: true, name: true } },
  operator: { select: { displayName: true } },
  partner: { select: { name: true } },
  lines: { include: { product: { select: { name: true, sku: true, cpu: true, gpu: true, ram: true, disk: true } }, serials: true } },
} as const;

/** 拉取符合条件的记录（已合并、已按时间倒序） */
async function fetchHistory(f: HistoryFilter, opts: { take: number; skip?: number }) {
  const where = buildWhere(f);
  // 类型带了方向前缀时，只查那一张表 —— 与 direction 取交集，两者都指定时以交集为准
  const tdir = splitType(f.type).dir;
  const wantIn = f.direction !== 'OUT' && tdir !== 'OUT';
  const wantOut = f.direction !== 'IN' && tdir !== 'IN';
  const skip = opts.skip ?? 0;
  const take = opts.take;

  // 合并分页：两边都取到 skip+take，合并排序后再切片，保证顺序正确
  const deep = skip + take;

  const [ins, outs, inTotal, outTotal] = await Promise.all([
    wantIn
      ? prisma.inboundOrder.findMany({ where, orderBy: [{ bizDate: 'desc' }, { createdAt: 'desc' }], take: deep, include })
      : Promise.resolve([] as any[]),
    wantOut
      ? prisma.outboundOrder.findMany({ where, orderBy: [{ bizDate: 'desc' }, { createdAt: 'desc' }], take: deep, include })
      : Promise.resolve([] as any[]),
    wantIn ? prisma.inboundOrder.count({ where }) : Promise.resolve(0),
    wantOut ? prisma.outboundOrder.count({ where }) : Promise.resolve(0),
  ]);

  // 按「业务日期」倒序排（补录的历史单据才有正确的时间顺序），同一天再按录入时间
  const merged = [
    ...ins.map((o: any) => normalize(o, 'IN')),
    ...outs.map((o: any) => normalize(o, 'OUT')),
  ].sort((a, b) => {
    const byBiz = new Date(b.bizDate).getTime() - new Date(a.bizDate).getTime();
    if (byBiz !== 0) return byBiz;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  return { merged, total: inTotal + outTotal };
}

// ---------------------------------------------------------------- 导出：表格数据结构

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function timeText(v: string | Date): string {
  const d = new Date(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildHistorySheet(merged: ReturnType<typeof normalize>[]): Sheet {
  return {
    name: '出入库记录',
    header: [
      '业务日期',
      '录入时间',
      '方向',
      '单号',
      '类型',
      '状态',
      '型号',
      '配置',
      '序列号',
      '数量',
      '金额(元)',
      '仓库',
      '操作人',
      '往来单位',
      '入库人',
      '备注',
    ],
    widths: [12, 18, 8, 18, 12, 10, 30, 30, 26, 8, 12, 10, 10, 20, 12, 24],
    rows: merged.map((r) => [
      // 业务日期 = 单据上的入库/出库日期（补录的历史单以它为准）
      timeText(r.bizDate).slice(0, 10),
      // 录入时间 = 系统里真正点确认的时间
      timeText(r.confirmedAt ?? r.createdAt),
      r.direction === 'IN' ? '入库' : '出库',
      r.orderNo,
      r.typeLabel,
      ORDER_STATUS[r.status as keyof typeof ORDER_STATUS]?.label ?? r.status,
      r.productNames.join('、'),
      Array.from(new Set(r.products.map((p: any) => specLine(p)).filter(Boolean))).join('、'),
      r.sns.join(' '),
      r.totalQty,
      Number((r.totalAmountCents / 100).toFixed(2)),
      r.warehouse,
      r.operator,
      r.partner,
      r.handler ?? '',
      r.remark,
    ]),
  };
}

/** 界面上"一次移动操作"的一行（由多台机器的 LocationMove 折叠而来） */
interface MoveBatch {
  id: string;
  at: string;
  operator: string;
  from: string;
  to: string;
  count: number;
  sns: string[];
  warehouse: string;
}

function buildMoveSheet(items: MoveBatch[]): Sheet {
  return {
    name: '库位移动记录',
    header: ['时间', '操作人', '从', '到', '台数', '序列号', '仓库'],
    widths: [18, 12, 18, 18, 8, 40, 12],
    rows: items.map((m) => [timeText(m.at), m.operator, m.from, m.to, m.count, m.sns.join(' '), m.warehouse]),
  };
}

export default async function historyRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);
    const f = parse(historySchema, q);

    const { merged, total } = await fetchHistory(f, { take, skip });
    return paged(merged.slice(skip, skip + take), total, page, pageSize);
  });

  /**
   * 导出 Excel（.xlsx）。
   *
   * 和列表用完全相同的筛选条件，但**不受分页限制**：当前筛选下的所有记录都会导出。
   * 生成的表格：表头加粗带底色的、首行冻结、列宽预设好，数字列仍是数字（可求和/排序）。
   */
  app.get('/export.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = listQuery(req);
    const f = parse(historySchema, q);
    const { merged, total } = await fetchHistory(f, { take: EXPORT_LIMIT });

    const sheet = buildHistorySheet(merged);
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', merged.length < total);
    return reply.send(buffer);
  });

  /** 同一份数据导出 CSV（给脚本、或想用别的软件打开的场合） */
  app.get('/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = listQuery(req);
    const f = parse(historySchema, q);
    const { merged, total } = await fetchHistory(f, { take: EXPORT_LIMIT });

    const sheet = buildHistorySheet(merged);
    sendSheet(reply, sheet, 'csv', merged.length < total);
    return reply.send(sheetToCsv(sheet));
  });

  /** 库位移动记录（来自审计日志） */
  app.get('/moves', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);
    const { items, total } = await queryMoveBatches(q, { skip, take });
    return paged(items, total, page, pageSize);
  });

  /** 库位移动记录导出（Excel） */
  app.get('/moves/export.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const { items, total } = await queryMoveBatches(listQuery(req));
    const sheet = buildMoveSheet(items);
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', total >= EXPORT_LIMIT);
    return reply.send(buffer);
  });

  /** 库位移动记录导出（CSV） */
  app.get('/moves/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const { items, total } = await queryMoveBatches(listQuery(req));
    const sheet = buildMoveSheet(items);
    sendSheet(reply, sheet, 'csv', total >= EXPORT_LIMIT);
    return reply.send(sheetToCsv(sheet));
  });

  /**
   * 状态与类型字典，给前端筛选下拉用。
   *
   * 除了中文名，还带 `requiresPartner` / `requiresTargetWarehouse` / `requiresReturn` 三条规则：
   * 这样**脚本**（如 `scripts/integrity-fuzz.mjs` 用 node 直跑，import 不了 .ts 的 shared 常量）
   * 也能拿到"哪几种出库必须挂客户"，不必再手抄一份清单当第四处真相。
   */
  app.get('/dict', { preHandler: requirePermission('stock:read') }, async () => ({
    orderStatus: Object.entries(ORDER_STATUS).map(([value, v]) => ({ value, label: v.label })),
    serialStatus: Object.entries(SERIAL_STATUS).map(([value, v]) => ({ value, label: v.label })),
    inboundTypes: Object.entries(INBOUND_TYPES).map(([value, v]) => ({ value, label: v.label })),
    outboundTypes: Object.entries(OUTBOUND_TYPES).map(([value, v]) => ({
      value,
      label: v.label,
      requiresPartner: !!v.requiresPartner,
      requiresTargetWarehouse: !!v.requiresTargetWarehouse,
      // 开这种单需要的最低权限（null = 该类型自带的 :write 档）。
      // 回传而不是让界面各抄一份：界面要据此藏按钮、模糊测试要据此换身份下单，
      // 三处手写就会有"界面放行、后端 403"。
      minPermission: v.minPermission ?? null,
      requiresReturn: !!v.requiresReturn,
    })),
  }));
}

/**
 * 库位移动记录：读 `LocationMove`（一台一行），按 batch 折叠成"一次操作"。
 *
 * 以前这里是查 AuditLog 再 JSON.parse(detail) —— 把"谁干了什么"的追溯载体当成业务数据的存储。
 * 后果很具体：AuditLog 有保留期清理，两年后这份历史会**静默消失且不报错**。
 *
 * 分页单位是"一次操作"（batch），不是"一台机器"，所以先 GROUP BY 取批次、再按批次取明细。
 * 筛选值全部走 `?` 绑定，不拼进 SQL 文本。
 */
interface MoveFilter {
  sql: string;
  params: unknown[];
}

function buildMoveFilter(q: Record<string, string>): MoveFilter {
  const parts: string[] = [];
  const params: unknown[] = [];

  const kw = (q.q ?? '').trim();
  if (kw) {
    parts.push(`(UPPER("sn") LIKE ? OR "operatorName" LIKE ? OR "fromCode" LIKE ? OR "toCode" LIKE ?)`);
    const like = `%${kw.toUpperCase()}%`;
    const likeRaw = `%${kw}%`;
    params.push(like, likeRaw, like, like);
  }
  if (q.from) {
    parts.push('"at" >= ?');
    params.push(toDate(q.from, '起始日期').getTime());
  }
  if (q.to) {
    parts.push('"at" <= ?');
    params.push(toDate(`${q.to} 23:59:59`, '截止日期').getTime());
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

/** Prisma 原生查询返回的原始批次行 */
interface MoveRowRaw {
  batch: string;
  sn: string;
  at: number | bigint;
  productId: string;
  warehouseId: string;
  fromCode: string;
  toCode: string;
  operatorName: string;
}

async function queryMoveBatches(
  q: Record<string, string>,
  pageOpts?: { skip: number; take: number },
): Promise<{ items: MoveBatch[]; total: number }> {
  const f = buildMoveFilter(q);

  const countRows = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(DISTINCT "batch") AS n FROM "LocationMove"${f.sql}`,
    ...f.params,
  )) as { n: number | bigint }[];
  const total = Number(countRows[0]?.n ?? 0);

  // 分页单位是"一次操作"，不是"一台机器"：先按 batch 分组分页，再把整批的行取回来。
  // 曾经写成"按行 LIMIT/OFFSET 再折叠"，结果 pageSize=1 只折出 1 台，
  // 一次挪 3 台在界面上显示成 1 台 —— 分页语义错了，折叠出来的一定是残缺批次。
  const limit = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${EXPORT_LIMIT}`;
  const batchRows = (await prisma.$queryRawUnsafe(
    `SELECT "batch", MAX("at") AS at FROM "LocationMove"${f.sql}
      GROUP BY "batch" ORDER BY at DESC${limit}`,
    ...(pageOpts ? [...f.params, pageOpts.take, pageOpts.skip] : f.params),
  )) as { batch: string; at: number | bigint }[];

  if (!batchRows.length) return { items: [], total };

  // 整批取回（不再套筛选条件）：一次操作命中了，就该看到它完整挪了哪几台
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT "batch", "sn", "at", "productId", "warehouseId", "fromCode", "toCode", "operatorName"
       FROM "LocationMove"
      WHERE "batch" IN (${batchRows.map(() => '?').join(',')})
      ORDER BY "at" DESC, "sn" ASC`,
    ...batchRows.map((b) => b.batch),
  )) as MoveRowRaw[];

  // 仓库名不在移动表里冗余（仓库不会被删），一次查全表建映射
  const warehouses = await prisma.warehouse.findMany({ select: { id: true, name: true } });
  const whName = new Map(warehouses.map((w) => [w.id, w.name]));

  // 按分组查询的批次顺序输出（明细查询自己的排序会把批次顺序打乱）
  const folded = foldBatches(rows, whName);
  const byBatch = new Map(folded.map((b) => [b.id, b]));
  const items = batchRows.map((b) => byBatch.get(b.batch)).filter((x): x is MoveBatch => !!x);

  return { items, total };
}

/** 把"每台一行"折叠成界面用的一次操作一行 */
function foldBatches(rows: MoveRowRaw[], whName: Map<string, string>): MoveBatch[] {
  const groups = new Map<string, MoveBatch & { froms: Set<string> }>();

  for (const r of rows) {
    let g = groups.get(r.batch);
    if (!g) {
      g = {
        id: r.batch,
        at: new Date(Number(r.at)).toISOString(),
        operator: r.operatorName,
        from: r.fromCode,
        to: r.toCode,
        count: 0,
        sns: [],
        warehouse: whName.get(r.warehouseId) ?? '',
        froms: new Set<string>(),
      };
      groups.set(r.batch, g);
    }
    g.count += 1;
    g.sns.push(r.sn);
    g.froms.add(r.fromCode);
  }

  return [...groups.values()].map(({ froms, ...g }) => ({
    ...g,
    // 一次移动跨多个来源库位时，原审计式写法是拼一串编码；这里明确说"等 N 个库位"
    from: froms.size > 1 ? `${[...froms].slice(0, 2).join('、')} 等 ${froms.size} 个库位` : g.from,
  }));
}
