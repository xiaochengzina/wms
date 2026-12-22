/**
 * 「数据表」的端点注册：一份表定义（`TableDef`）→ 查询 / 导出。
 *
 * 为什么查询是 POST 而导出是 GET：导出的那条链接会被《安装说明》与脚本抄走复用，
 * 也要能被浏览器直接下载；而查询每次都带一份 JSON 定义，塞进 query 里只是给自己加转义坑。
 * **两条路共用 `parseTableDef` 同一个解析**（`data-table/query.ts`），否则"界面上能出、导出对不上"
 * 这种错不会有信号。
 */
import type { FastifyInstance } from 'fastify';
import { requirePermission } from '../lib/auth.ts';
import { LIMITS } from '../../shared/constants.ts';
import { sendSheet, sheetToCsv, sheetToXlsx, type Sheet } from '../lib/sheet.ts';
import { parseDefParam, parseTableDef, runDataTable, type DataTableResult } from './data-table/query.ts';

export default async function dataTableRoutes(app: FastifyInstance) {
  app.post('/query', { preHandler: requirePermission('stock:read') }, async (req) => {
    const def = parseTableDef(req.body);
    return runDataTable(def);
  });

  app.get('/export.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const data = await queryByDef(req.query);
    const sheet = buildSheet(data);
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', data.truncated);
    return reply.send(buffer);
  });

  app.get('/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const data = await queryByDef(req.query);
    const sheet = buildSheet(data);
    sendSheet(reply, sheet, 'csv', data.truncated);
    return reply.send(sheetToCsv(sheet));
  });
}

/** 导出走 query string：`?def=<JSON>`（与界面共享一份定义形状） */
async function queryByDef(query: unknown) {
  const raw = (query as { def?: unknown })?.def;
  const def = parseDefParam(typeof raw === 'string' ? raw : undefined);
  return runDataTable(def);
}

/**
 * 表形状：维度列在前、算出来的列在后。
 *
 * 金额换成「元」的数值（不是字符串），Excel 里才能直接求和；
 * 容量那两列没设上限时留空 —— 写 0 会被当成"这个架子放满了"。
 */
export function buildSheet(data: DataTableResult): Sheet {
  const header = data.columns.map((c) => c.label);
  const rows = data.rows.map((r) =>
    data.columns.map((c) => {
      const v = r[c.key];
      if (v === null || v === undefined) return '';
      if (c.kind === 'money') return Number((Number(v) / 100).toFixed(2));
      if (c.kind === 'dim') return String(v);
      return Number(v);
    }),
  );
  // 合计行：台数与金额加起来有意义，平均值/天数/容量加起来没有 —— 那种留空而不是编一个数
  const totals = data.columns.map((c) => {
    if (c.kind === 'money' || c.kind === 'count') {
      const sum = data.rows.reduce((acc, r) => acc + (typeof r[c.key] === 'number' ? Number(r[c.key]) : 0), 0);
      return c.kind === 'money' ? Number((sum / 100).toFixed(2)) : sum;
    }
    return '';
  });
  if (data.rows.length > 1) {
    rows.push(data.columns.map((_col, i) => (i === 0 ? `合计（${data.rows.length} 组，最多 ${LIMITS.dataTableRows} 行）` : totals[i] ?? '')));
  }
  return {
    header,
    rows,
    widths: data.columns.map((c) => (c.kind === 'dim' ? 22 : 14)),
    name: '数据表',
  };
}
