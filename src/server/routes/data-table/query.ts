/**
 * 「数据表」的查询侧：把一份 `TableDef` 翻成一条按**当前库存**分组的 SQL。
 *
 * 三件事决定怎么写：
 * ① 算的是此刻：只读 `SerialItem` 现在的 `productId / status / warehouseId / locationId / costCents`，
 *    不碰 `StockLedger`（那是流水，归「出入库记录」与大屏「库存流水」）。
 * ② 一切键名走白名单：维度、度量、排序键都只能从 `shared/data-table.ts` 那张表里取。
 *    界面传上来的字符串**永远不进 SQL 文本**（值走占位符，名字走查表）—— 这是这一页唯一的注入面。
 * ③ 行数是护栏：按库位 × 型号这种组合能出上千行，一次最多回 `LIMITS.dataTableRows` 行，
 *    并如实说被截断（静默截断比报错更糟：人会拿半张表去对账）。
 *
 * 列清单与 SELECT 由**同一个函数**算出来（`planColumns`）。分成两份的话，
 * "表头说有三列、数据只有两列"这种错位不会报错，只会让人以为数据丢了。
 */
import { prisma } from '../../db.ts';
import { z } from 'zod';
import { badRequest } from '../../lib/http.ts';
import { LIMITS } from '../../../shared/constants.ts';
import {
  DATA_AGE_BANDS,
  DATA_BLANK_CELL,
  DATA_DIMENSIONS,
  DATA_MEASURES,
  DATA_SPLIT_STATUSES,
  dataStatusLabel,
  type DimKey,
  type MeasureKey,
  type TableDef,
} from '../../../shared/data-table.ts';

/** 本机时区偏移（毫秒）。SQL 里要用常量，不能查完再换算 */
const LOCAL_OFFSET_MS = -new Date().getTimezoneOffset() * 60_000;

const DIM_LABEL = new Map<string, string>(DATA_DIMENSIONS.map((d) => [d.key, d.label]));
const MEASURE_LABEL = new Map<string, string>(DATA_MEASURES.map((m) => [m.key, m.label]));
const MEASURE_NEEDS = new Map<string, string>(
  DATA_MEASURES.filter((m) => 'needsDim' in m).map((m) => [m.key, String((m as { needsDim?: string }).needsDim)]),
);

/** 一列：键名、表头、渲染口径、以及它的 SQL 表达式 */
interface Planned {
  key: string;
  label: string;
  kind: 'dim' | 'count' | 'money' | 'days' | 'seats';
  sql: string;
}

function dimSql(key: DimKey, now: number): string {
  const blank = `'${DATA_BLANK_CELL}'`;
  switch (key) {
    case 'product.name': return '"p"."name"';
    case 'product.brand': return `COALESCE(NULLIF(TRIM("p"."brand"), ''), ${blank})`;
    case 'product.model': return `COALESCE(NULLIF(TRIM("p"."model"), ''), ${blank})`;
    case 'product.cpu': return `COALESCE(NULLIF(TRIM("p"."cpu"), ''), ${blank})`;
    case 'product.gpu': return `COALESCE(NULLIF(TRIM("p"."gpu"), ''), ${blank})`;
    case 'product.ram': return `COALESCE(NULLIF(TRIM("p"."ram"), ''), ${blank})`;
    case 'product.disk': return `COALESCE(NULLIF(TRIM("p"."disk"), ''), ${blank})`;
    case 'product.screen': return `COALESCE(NULLIF(TRIM("p"."screen"), ''), ${blank})`;
    case 'product.color': return `COALESCE(NULLIF(TRIM("p"."color"), ''), ${blank})`;
    case 'warehouse.name': return `COALESCE("w"."name", ${blank})`;
    case 'location.code': return `COALESCE("l"."code", ${blank})`;
    case 'serial.status': return '"s"."status"';
    /**
     * 入库月份按**本地日历月**。时间列存的是 UTC 毫秒，直接 `strftime` 会按 UTC 取月，
     * 于是每月头几天入库的机器串到上个月（与 P0-4 那条 `toDate('YYYY-MM-DD')` 同源）。
     */
    case 'serial.inboundMonth': return `CASE WHEN "s"."inboundAt" IS NULL THEN ${blank}
        ELSE strftime('%Y-%m', ("s"."inboundAt" + ${LOCAL_OFFSET_MS}) / 1000, 'unixepoch') END`;
    /** 库龄按入库时刻算；没入库时间的单独一档，不拿建档时间 `createdAt` 冒充 */
    case 'serial.ageBand': {
      const days = `(${now} - "s"."inboundAt") / 86400000.0`;
      const when = DATA_AGE_BANDS.map(
        (d, i) => `WHEN ${days} <= ${d} THEN '${String(i + 1).padStart(2, '0')} ≤${d}天'`,
      ).join(' ');
      const last = DATA_AGE_BANDS[DATA_AGE_BANDS.length - 1];
      const over = String(DATA_AGE_BANDS.length + 1).padStart(2, '0');
      return `CASE WHEN "s"."inboundAt" IS NULL THEN '99 ${DATA_BLANK_CELL}' ${when} ELSE '${over} >${last}天' END`;
    }
  }
}

function measureSql(key: MeasureKey): string {
  switch (key) {
    case 'count': return 'COUNT(*)';
    case 'costCents': return 'COALESCE(SUM("s"."costCents"), 0)';
    case 'avgCostCents': return 'CAST(ROUND(COALESCE(AVG("s"."costCents"), 0)) AS INTEGER)';
    /** 「最久未变动」= 这一组里最安静的那台已经多少天没被动过（移动 / 改档案 / 出入库都会跳 `updatedAt`） */
    case 'stillDays': return `CAST((${NOW} - MIN("s"."updatedAt")) / 86400000 AS INTEGER)`;
    /** 容量：按库位分组时就是这一格的容量；`null` = 不设上限，界面上显示「不限」而不是 0 */
    case 'capacity': return 'MAX("l"."capacity")';
    case 'freeSeats': return `CASE WHEN MAX("l"."capacity") IS NULL THEN NULL
        ELSE MAX("l"."capacity") - COUNT(*) END`;
  }
}

/** 每次查询算一次（SQL 里要写死这个数，不能查完再减） */
let NOW = Date.now();

/**
 * 列清单 = SELECT 清单。规则：
 * - 勾了「按状态拆列」就不再单出「台数」列（各状态之和就是台数，并排两列只会让人问"哪个才是"）；
 * - 没勾时「台数」一定在最前面（哪怕用户只勾了金额），否则那张表连"这批有多少台"都读不出来。
 */
function planColumns(def: TableDef): Planned[] {
  const cols: Planned[] = def.dims.map((k) => ({
    key: k, label: DIM_LABEL.get(k) ?? k, kind: 'dim', sql: dimSql(k, NOW),
  }));
  const wanted = new Set<MeasureKey>(def.measures);
  if (def.splitStatus) {
    for (const st of DATA_SPLIT_STATUSES) {
      cols.push({ key: `status:${st}`, label: dataStatusLabel(st), kind: 'count', sql: `SUM(CASE WHEN "s"."status" = '${st}' THEN 1 ELSE 0 END)` });
    }
    for (const m of DATA_MEASURES) {
      if (!wanted.has(m.key) || m.key === 'count') continue;
      cols.push({ key: m.key, label: MEASURE_LABEL.get(m.key) ?? m.key, kind: kindOf(m.key), sql: measureSql(m.key) });
    }
  } else {
    cols.push({ key: 'count', label: '台数', kind: 'count', sql: 'COUNT(*)' });
    for (const m of DATA_MEASURES) {
      if (!wanted.has(m.key) || m.key === 'count') continue;
      cols.push({ key: m.key, label: MEASURE_LABEL.get(m.key) ?? m.key, kind: kindOf(m.key), sql: measureSql(m.key) });
    }
  }
  return cols;
}

function kindOf(key: MeasureKey): Planned['kind'] {
  if (key === 'costCents' || key === 'avgCostCents') return 'money';
  if (key === 'stillDays') return 'days';
  if (key === 'capacity' || key === 'freeSeats') return 'seats';
  return 'count';
}

const dimKeys = DATA_DIMENSIONS.map((d) => d.key) as [DimKey, ...DimKey[]];
const measureKeys = DATA_MEASURES.map((m) => m.key) as [MeasureKey, ...MeasureKey[]];

/**
 * 入参校验。**界面查询、导出、视图保存三条路共用它**：视图里存的就是它验过的形状，
 * 所以"存进去的视图打不开"这种错不成立。
 */
const defSchema = z.object({
  dims: z.array(z.enum(dimKeys)).min(1, '至少要有一个分组维度').max(LIMITS.dataTableDims),
  measures: z.array(z.enum(measureKeys)).min(1).max(DATA_MEASURES.length).default(['count']),
  splitStatus: z.boolean().optional(),
  filters: z.object({
    warehouseIds: z.array(z.string().max(40)).max(50).optional(),
    statuses: z.array(z.string().max(20)).max(10).optional(),
    q: z.string().max(80).optional(),
    atLocation: z.enum(['ANY', 'NONE', 'HAS']).optional(),
  }).strict().optional(),
  sort: z.object({ key: z.string().max(40), desc: z.boolean().optional() }).optional(),
}).strict()
  /** 拦的是**度量与维度不匹配**（比如没按库位分组却要「库位容量」）：那种列加起来没有含义 */
  .superRefine((d, ctx) => {
    for (const m of d.measures) {
      const need = MEASURE_NEEDS.get(m);
      if (need && !d.dims.includes(need as DimKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['measures'],
          message: `「${MEASURE_LABEL.get(m)}」只有按「${DIM_LABEL.get(need)}」分组时才有意义`,
        });
      }
    }
  });

export function parseTableDef(raw: unknown): TableDef {
  const p = defSchema.safeParse(raw);
  if (!p.success) {
    const issue = p.error.issues[0];
    throw badRequest(`数据表定义不对：${issue ? `${issue.path.join('.') || '整体'} ${issue.message}` : '格式不符'}`);
  }
  return p.data as TableDef;
}

/** 从 `?def=<JSON>` 取定义（导出是 GET，界面是 POST，同一份解析） */
export function parseDefParam(raw: string | undefined): TableDef {
  if (!raw) throw badRequest('缺少参数 def（这张表要按什么分组）');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw badRequest('参数 def 不是合法 JSON');
  }
  return parseTableDef(json);
}

export interface DataTableResult {
  columns: { key: string; label: string; kind: Planned['kind'] }[];
  rows: Record<string, string | number | null>[];
  /** 分组行的总数（可能大于返回行数 = 被截断） */
  total: number;
  truncated: boolean;
  /** 这套筛选一共盖到多少台机器（分母，让"这批占多少"看得见） */
  serialTotal: number;
  /** 生效的状态口径（界面要把"默认只在库"这件事写清楚） */
  statuses: string[];
}

export async function runDataTable(def: TableDef): Promise<DataTableResult> {
  NOW = Date.now();
  const cols = planColumns(def);
  const select = cols.map((c, i) => `${c.sql} AS "c${i}"`);
  const groupBy = def.dims.map((_k, i) => `"c${i}"`);
  const { where, params } = buildFilters(def);
  const from = `FROM "SerialItem" "s"
     JOIN "Product" "p" ON "p"."id" = "s"."productId"
     LEFT JOIN "Warehouse" "w" ON "w"."id" = "s"."warehouseId"
     LEFT JOIN "Location" "l" ON "l"."id" = "s"."locationId"`;
  const orderBy = buildOrderBy(def, cols);
  const limit = LIMITS.dataTableRows + 1;

  const raw = (await prisma.$queryRawUnsafe(
    `SELECT ${select.join(', ')} ${from} ${where} GROUP BY ${groupBy.join(', ')}${orderBy} LIMIT ${limit}`,
    ...params,
  )) as Record<string, unknown>[];

  const truncated = raw.length > LIMITS.dataTableRows;
  const rows = (truncated ? raw.slice(0, LIMITS.dataTableRows) : raw).map((r) => {
    const out: Record<string, string | number | null> = {};
    cols.forEach((c, i) => {
      const v = r[`c${i}`];
      if (c.kind === 'dim') out[c.key] = v == null ? DATA_BLANK_CELL : String(v);
      else out[c.key] = v == null ? null : Number(v);
    });
    return out;
  });

  /**
   * 组数。**这里不能沿用主查询那份 `GROUP BY "c0"`**：别名只在它所在的那层 SELECT 里成立，
   * 子查询里 SQLite 认不到 `c0`，会把整个结果集折成一组 —— 于是"按型号分组"明明有几十组却报
   * `total: 1`，而下面的行数是对的（两个数打架，人先信的是那个大的）。
   * 所以计数这一层老老实实重复一遍维度表达式。
   */
  const groupExprs = def.dims.map((k) => dimSql(k, NOW));
  const counted = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(*) AS n FROM (SELECT 1 ${from} ${where} GROUP BY ${groupExprs.join(', ')})`,
    ...params,
  )) as { n: number | bigint }[];
  const serial = (await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n ${from} ${where}`, ...params)) as { n: number | bigint }[];

  return {
    columns: cols.map(({ key, label, kind }) => ({ key, label, kind })),
    rows,
    total: Number(counted[0]?.n ?? 0),
    truncated,
    serialTotal: Number(serial[0]?.n ?? 0),
    statuses: def.filters?.statuses?.length ? def.filters.statuses : ['IN_STOCK'],
  };
}

/** 过滤条件：值一律占位符。**默认只在库**（这一页的默认口径，界面上必须写明） */
function buildFilters(def: TableDef) {
  const f = def.filters ?? {};
  const parts: string[] = [];
  const params: unknown[] = [];
  const statuses = f.statuses?.length ? f.statuses : ['IN_STOCK'];
  parts.push(`"s"."status" IN (${statuses.map(() => '?').join(',')})`);
  params.push(...statuses);
  if (f.warehouseIds?.length) {
    parts.push(`"s"."warehouseId" IN (${f.warehouseIds.map(() => '?').join(',')})`);
    params.push(...f.warehouseIds);
  }
  if (f.atLocation === 'NONE') parts.push('"s"."locationId" IS NULL');
  if (f.atLocation === 'HAS') parts.push('"s"."locationId" IS NOT NULL');
  if (f.q) {
    parts.push('("s"."sn" LIKE ? OR "p"."name" LIKE ? OR "p"."sku" LIKE ?)');
    const like = `%${f.q}%`;
    params.push(like, like, like);
  }
  return { where: `WHERE ${parts.join(' AND ')}`, params };
}

/** 排序键只认这一张表算出来的列名（不认传进来的任何字符串） */
function buildOrderBy(def: TableDef, cols: Planned[]) {
  const allowed = new Map(cols.map((c, i) => [c.key, `"c${i}"`]));
  const key = def.sort?.key;
  // 默认按维度列排序。`planColumns` 把维度固定放在最前面，所以别名就是 c0..cN ——
  // 这里不能拿"过滤后的下标"当别名（那是另一个序列，排序会悄悄落到金额列上）
  if (!key) return ` ORDER BY ${def.dims.map((_k, i) => `"c${i}"`).join(', ')}`;
  const expr = allowed.get(key);
  if (!expr) return '';
  return ` ORDER BY ${expr} ${def.sort?.desc ? 'DESC' : 'ASC'}`;
}
