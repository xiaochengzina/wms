import type { FastifyInstance } from 'fastify';
import { badRequest, listQuery, paged, pageParams, parse } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { sheetToCsv, sheetToXlsx, sendSheet } from '../lib/sheet.ts';
import { INBOUND_TYPES, OUTBOUND_TYPES, ORDER_STATUS, SERIAL_STATUS } from '../../shared/constants.ts';
import { DAILY_REPORTS, parseHiddenColumns, type DailyReportKind } from '../../shared/history-columns.ts';
import { EXPORT_LIMIT, fetchHistory, historySchema } from './history/query.ts';
import type { Sheet } from '../lib/sheet.ts';
import { buildMoveSheet, buildHistorySheet, buildDailySheet } from './history/sheets.ts';
import { queryMoveBatches } from './history/moves.ts';

/**
 * 历史记录。
 *
 * 入库单和出库单在库里是两张表，界面要的是"一条按时间倒序的记录流"，
 * 所以各取一段、合并、再排序切页。数据量级（每天几十单）下完全够用。
 *
 * **一条记录 = 一台机器**（2026-12-02 起，见 `history/query.ts` 的 `expandOrder`）：
 * 一张 50 台的销售单在这里是 50 行、同一个时刻，而不是"一行 50 台 + 悬浮看清单"。
 * 作废/撤销仍然是**整单**动作（单据才是记账单位），所以那一列的按钮作用在 `orderId` 上。
 *
 * 这个文件只管**注册与响应形状**：取数在 `history/query.ts`、导出的表形状在
 * `history/sheets.ts`、库位移动（原生 SQL + 批次折叠）在 `history/moves.ts`。
 * 端点必须留在本文件的字面量里 —— `scripts/docs-drift-check.mjs` 是按静态扫描核对
 * `docs/接口清单.md` 的，路由挪进循环或子文件它就会看不见，于是文档可以随便漂。
 */

/**
 * 读 `?hidden=a,b,c`。校验放在这里而不是塞进 `historySchema`：zod 的报错是给开发者的
 * （`Invalid enum value` 那一类），而这一条要指着列名说人话
 * （「未知的列「foo」，可隐藏的列是：time=操作时间、…」），未知与锁定两种情况还各有说法。
 */
function hiddenOr400(q: Record<string, string | undefined>): string[] {
  const parsed = parseHiddenColumns(q.hidden);
  if (!parsed.ok) throw badRequest(parsed.message);
  return parsed.keys;
}

export default async function historyRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);
    const f = parse(historySchema, q);

    const { rows, total } = await fetchHistory(f, { take, skip });
    return paged(rows.slice(skip, skip + take), total, page, pageSize);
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
    const hidden = hiddenOr400(q);
    // 一条记录 = 一台机器，所以上限限的是**行数**（以前限的是单据数，一张 50 台的单只算 1 行）
    const { rows, total } = await fetchHistory(f, { take: EXPORT_LIMIT });
    const sheet = buildHistorySheet(rows.slice(0, EXPORT_LIMIT), hidden);
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', sheet.rows.length < total);
    return reply.send(buffer);
  });

  /** 同一份数据导出 CSV（给脚本、或想用别的软件打开的场合） */
  app.get('/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = listQuery(req);
    const f = parse(historySchema, q);
    const hidden = hiddenOr400(q);
    const { rows, total } = await fetchHistory(f, { take: EXPORT_LIMIT });

    const sheet = buildHistorySheet(rows.slice(0, EXPORT_LIMIT), hidden);
    sendSheet(reply, sheet, 'csv', sheet.rows.length < total);
    return reply.send(sheetToCsv(sheet));
  });

  /**
   * 每日入库表 / 每日出货表（一键导出一天的明细，出入库记录页顶部那两个按钮）。
   *
   * 三条口径写在这里而不是靠界面解释：
   * - **按业务日期**（`bizDate`）算"哪一天"，与这一页的日期筛选同一个口径；
   * - **排除作废单**（`status=VALID`）—— 作废的那笔今天不算发生过；
   * - **排除库内操作**（`direction=IN|OUT` 天然把它挡在外面）—— 改档案不是一进一出；
   * - 每日入库表再去掉**退货入库**（那是"收回"，混进当天新入的货会让数对不上）。
   *
   * 端点必须留在本文件的字面量里 —— `scripts/docs-drift-check.mjs` 按静态扫描核对文档。
   */
  app.get('/daily.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = listQuery(req);
    const { sheet, truncated } = await dailySheet(q, hiddenOr400(q));
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', truncated);
    return reply.send(buffer);
  });

  app.get('/daily', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const q = listQuery(req);
    const { sheet, truncated } = await dailySheet(q, hiddenOr400(q));
    sendSheet(reply, sheet, 'csv', truncated);
    return reply.send(sheetToCsv(sheet));
  });

  /** 库位移动记录（来自 `LocationMove`，不是审计日志） */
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
 * 组一张日报表：`?kind=IN|OUT`（默认 IN）+ `?date=YYYY-MM-DD`（默认今天，按本地日历日）。
 *
 * 退货入库是在取回之后按类型剔掉的（`buildWhere` 只支持"等于某个类型"，
 * 不支持"不等于"，而这里要的正是排除一项）。一天的量级远小于 `EXPORT_LIMIT`，
 * 先取后筛不会漏；真到某天超过上限时，`truncated` 会照实带出去。
 */
async function dailySheet(q: Record<string, string>, hidden: string[] = []) {
  const kind: DailyReportKind = q.kind === 'OUT' ? 'OUT' : 'IN';
  const cfg = DAILY_REPORTS[kind];
  const d = q.date?.trim();
  const today = new Date();
  const date = d || `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const f = parse(historySchema, { direction: cfg.direction, status: 'VALID', from: date, to: date });
  const { rows, total } = await fetchHistory(f, { take: EXPORT_LIMIT });
  const exclude = cfg.excludeTypes as readonly string[];
  const kept = exclude.length ? rows.filter((r) => !exclude.includes(r.type)) : rows;
  if (!kept.length && total) {
    // 一天里全是被排除的类型（例如只有退货）→ 给一张只有表头的空表，而不是报错：
    // 空表本身就是答案（"今天没有正常入库"）
  }
  // 界面上勾掉的列同样不进日报（与「导出 Excel」同一条 `hidden` 通道）
  const sheet: Sheet = buildDailySheet(kept.slice(0, EXPORT_LIMIT), kind, hidden);
  return { sheet, truncated: total > EXPORT_LIMIT, date };
}
