import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.js';
import { pageParams, paged, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { parseSnList } from '../services/stock.js';
import { INBOUND_TYPES, OUTBOUND_TYPES, ORDER_STATUS, SERIAL_STATUS } from '../../shared/constants.js';
import { z } from 'zod';
import writeXlsxFile from 'write-excel-file/node';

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
const EXPORT_LIMIT = 20000;

/** 把筛选条件翻译成 Prisma where（入库、出库两张表共用同一套结构） */
function buildWhere(f: HistoryFilter) {
  const common: any = {};

  if (f.from || f.to) {
    common.createdAt = {};
    if (f.from) common.createdAt.gte = new Date(f.from);
    if (f.to) common.createdAt.lte = new Date(`${f.to} 23:59:59`);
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

  const type = (f.type ?? '').trim();
  if (type && type !== 'ALL') common.type = type;

  const keyword = (f.q ?? '').trim();
  if (keyword) {
    common.OR = [
      { orderNo: { contains: keyword } },
      { remark: { contains: keyword } },
      { lines: { some: { snList: { contains: keyword.toUpperCase() } } } },
      { lines: { some: { product: { name: { contains: keyword } } } } },
    ];
  }

  return common;
}

/** 把入库单/出库单统一成界面要的形状 */
function normalize(o: any, direction: 'IN' | 'OUT') {
  const sns = (o.lines ?? []).flatMap((l: any) => parseSnList(l.snList));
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
    totalQty: o.totalQty,
    totalAmountCents: o.totalAmountCents,
    warehouse: o.warehouse?.name ?? '',
    operator: o.operator?.displayName ?? '-',
    partner: o.partner?.name ?? '',
    productNames: names,
    sns,
    remark: o.remark ?? '',
  };
}

const include = {
  warehouse: { select: { id: true, name: true } },
  operator: { select: { displayName: true } },
  partner: { select: { name: true } },
  lines: { include: { product: { select: { name: true, sku: true } } } },
} as const;

/** 拉取符合条件的记录（已合并、已按时间倒序） */
async function fetchHistory(f: HistoryFilter, opts: { take: number; skip?: number }) {
  const where = buildWhere(f);
  const wantIn = f.direction !== 'OUT';
  const wantOut = f.direction !== 'IN';
  const skip = opts.skip ?? 0;
  const take = opts.take;

  // 合并分页：两边都取到 skip+take，合并排序后再切片，保证顺序正确
  const deep = skip + take;

  const [ins, outs, inTotal, outTotal] = await Promise.all([
    wantIn
      ? prisma.inboundOrder.findMany({ where, orderBy: { createdAt: 'desc' }, take: deep, include })
      : Promise.resolve([] as any[]),
    wantOut
      ? prisma.outboundOrder.findMany({ where, orderBy: { createdAt: 'desc' }, take: deep, include })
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

/** 一张表：表头 + 数据行 + 列宽，CSV 和 Excel 共用同一份数据 */
interface Sheet {
  header: string[];
  rows: (string | number)[][];
  /** 每列宽度（Excel 用，单位约等于字符数） */
  widths: number[];
  name: string;
}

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
      '序列号',
      '数量',
      '金额(元)',
      '仓库',
      '操作人',
      '往来单位',
      '备注',
    ],
    widths: [12, 18, 8, 18, 12, 10, 30, 26, 8, 12, 10, 10, 20, 24],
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
      r.sns.join(' '),
      r.totalQty,
      Number((r.totalAmountCents / 100).toFixed(2)),
      r.warehouse,
      r.operator,
      r.partner,
      r.remark,
    ]),
  };
}

function buildMoveSheet(items: ReturnType<typeof mapMove>[]): Sheet {
  return {
    name: '库位移动记录',
    header: ['时间', '操作人', '从', '到', '台数', '序列号', '仓库'],
    widths: [18, 12, 18, 18, 8, 40, 12],
    rows: items.map((m) => [timeText(m.at), m.operator, m.from, m.to, m.count, m.sns.join(' '), m.warehouse]),
  };
}

// ---------------------------------------------------------------- 导出：CSV / XLSX

/** CSV 单元格转义：含逗号、引号、换行的都要用引号包起来 */
function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v);
  // 防 CSV 注入：以 = + - @ 开头的单元格前面加个单引号，Excel 就不会当公式执行
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function sheetToCsv(sheet: Sheet): string {
  const lines = [sheet.header, ...sheet.rows].map((r) => r.map(csvCell).join(','));
  // BOM 让 Excel 正确识别 UTF-8（否则中文乱码）
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** 生成真正的 .xlsx（表头加粗灰底、冻结首行、列宽按内容预设、数字保持数字） */
async function sheetToXlsx(sheet: Sheet): Promise<Buffer> {
  const data: any[][] = [
    sheet.header.map((h) => ({ value: h, fontWeight: 'bold', backgroundColor: '#F2F2F2' })),
    ...sheet.rows,
  ];
  const file = writeXlsxFile(data, {
    columns: sheet.widths.map((w) => ({ width: w })),
    stickyRowsCount: 1,
  });
  return file.toBuffer();
}

/** 生成时间戳文件名用的字符串 */
function stamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function sendFile(reply: any, body: string | Buffer, ext: 'csv' | 'xlsx', name: string, rows: number) {
  const mime =
    ext === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'text/csv; charset=utf-8';
  const ascii = `export-${stamp()}.${ext}`;
  reply
    .type(mime)
    .header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .header('X-Total-Rows', String(rows));
  return reply.send(body);
}

export default async function historyRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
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
    const q = req.query as Record<string, string>;
    const f = parse(historySchema, q);
    const { merged } = await fetchHistory(f, { take: EXPORT_LIMIT });

    const sheet = buildHistorySheet(merged);
    const buffer = await sheetToXlsx(sheet);
    return sendFile(reply, buffer, 'xlsx', `${sheet.name}-${stamp()}.xlsx`, sheet.rows.length);
  });

  /** 同一份数据导出 CSV（给脚本、或想用别的软件打开的场合） */
  app.get('/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = req.query as Record<string, string>;
    const f = parse(historySchema, q);
    const { merged } = await fetchHistory(f, { take: EXPORT_LIMIT });

    const sheet = buildHistorySheet(merged);
    return sendFile(reply, sheetToCsv(sheet), 'csv', `${sheet.name}-${stamp()}.csv`, sheet.rows.length);
  });

  /** 库位移动记录（来自审计日志） */
  app.get('/moves', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = { action: 'MOVE_LOCATION' };
    if (q.q) {
      where.OR = [{ username: { contains: q.q } }, { detail: { contains: q.q.toUpperCase() } }, { detail: { contains: q.q } }];
    }
    if (q.from || q.to) {
      where.at = {};
      if (q.from) where.at.gte = new Date(q.from);
      if (q.to) where.at.lte = new Date(`${q.to} 23:59:59`);
    }

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, skip, take }),
      prisma.auditLog.count({ where }),
    ]);

    return paged(items.map(mapMove), total, page, pageSize);
  });

  /** 库位移动记录导出（Excel） */
  app.get('/moves/export.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const items = await findMoves(req.query as Record<string, string>);
    const sheet = buildMoveSheet(items.map(mapMove));
    const buffer = await sheetToXlsx(sheet);
    return sendFile(reply, buffer, 'xlsx', `${sheet.name}-${stamp()}.xlsx`, sheet.rows.length);
  });

  /** 库位移动记录导出（CSV） */
  app.get('/moves/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const items = await findMoves(req.query as Record<string, string>);
    const sheet = buildMoveSheet(items.map(mapMove));
    return sendFile(reply, sheetToCsv(sheet), 'csv', `${sheet.name}-${stamp()}.csv`, sheet.rows.length);
  });

  /** 状态与类型字典，给前端筛选下拉用 */
  app.get('/dict', { preHandler: requirePermission('stock:read') }, async () => ({
    orderStatus: Object.entries(ORDER_STATUS).map(([value, v]) => ({ value, label: v.label })),
    serialStatus: Object.entries(SERIAL_STATUS).map(([value, v]) => ({ value, label: v.label })),
    inboundTypes: Object.entries(INBOUND_TYPES).map(([value, v]) => ({ value, label: v.label })),
    outboundTypes: Object.entries(OUTBOUND_TYPES).map(([value, v]) => ({ value, label: v.label })),
  }));
}

/** 库位移动记录查询（列表和导出共用筛选） */
async function findMoves(q: Record<string, string>) {
  const where: any = { action: 'MOVE_LOCATION' };
  if (q.q) {
    where.OR = [{ username: { contains: q.q } }, { detail: { contains: q.q.toUpperCase() } }, { detail: { contains: q.q } }];
  }
  if (q.from || q.to) {
    where.at = {};
    if (q.from) where.at.gte = new Date(q.from);
    if (q.to) where.at.lte = new Date(`${q.to} 23:59:59`);
  }
  return prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, take: EXPORT_LIMIT });
}

function mapMove(a: any) {
  let detail: any = {};
  try {
    detail = a.detail ? JSON.parse(a.detail) : {};
  } catch {
    detail = {};
  }
  return {
    id: a.id,
    at: a.at,
    operator: a.username,
    from: detail.from ?? '-',
    to: detail.to ?? '-',
    count: detail.count ?? 0,
    sns: detail.sns ?? [],
    warehouse: detail.warehouse ?? '',
  };
}
