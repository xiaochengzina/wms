import { prisma } from '../../db.ts';
import { endOfDay, toDate } from '../../lib/http.ts';
import { EXPORT_LIMIT } from './query.ts';

/**
 * 库位移动记录：读 `LocationMove`（一台一行），按 batch 折叠成"一次操作"。
 *
 * 以前这里是查 AuditLog 再 JSON.parse(detail) —— 把"谁干了什么"的追溯载体当成业务数据的存储。
 * 后果很具体：AuditLog 有保留期清理，两年后这份历史会**静默消失且不报错**。
 *
 * 分页单位是"一次操作"（batch），不是"一台机器"，所以先 GROUP BY 取批次、再按批次取明细。
 * 筛选值全部走 `?` 绑定，不拼进 SQL 文本。
 */

export interface MoveFilter {
  sql: string;
  params: unknown[];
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

export function buildMoveFilter(q: Record<string, string>): MoveFilter {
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
    params.push(endOfDay(q.to).getTime());
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

export async function queryMoveBatches(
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

/** 界面上"一次移动操作"的一行（由多台机器的 LocationMove 折叠而来） */
export interface MoveBatch {
  id: string;
  at: string;
  operator: string;
  from: string;
  to: string;
  count: number;
  sns: string[];
  warehouse: string;
}

/** 把"每台一行"折叠成界面用的一次操作一行 */
export function foldBatches(rows: MoveRowRaw[], whName: Map<string, string>): MoveBatch[] {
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
