/**
 * 「数据表」的端点注册：一份表定义（`TableDef`）→ 查询 / 导出。
 *
 * 为什么查询是 POST 而导出是 GET：导出的那条链接会被《安装说明》与脚本抄走复用，
 * 也要能被浏览器直接下载；而查询每次都带一份 JSON 定义，塞进 query 里只是给自己加转义坑。
 * **两条路共用 `parseTableDef` 同一个解析**（`data-table/query.ts`），否则"界面上能出、导出对不上"
 * 这种错不会有信号。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { TX_OPTIONS } from '../services/stock.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/http.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { hasPermission, LIMITS } from '../../shared/constants.ts';
import { BUILTIN_DATA_VIEWS } from '../../shared/data-table.ts';
import { sendSheet, sheetToCsv, sheetToXlsx, type Sheet } from '../lib/sheet.ts';
import { parseDefParam, parseTableDef, runDataTable, type DataTableResult } from './data-table/query.ts';

export default async function dataTableRoutes(app: FastifyInstance) {
  // 查询与导出同一个形状（`?def=<JSON>`）：一条解析路径、可被浏览器缓存与分享，
  // 也让「每一页的刷新都必须真发一次接口」那条判据看得见它（它只数 GET）
  app.get('/query', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = req.query as { def?: unknown };
    return runDataTable(parseDefParam(typeof q.def === 'string' ? q.def : undefined));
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
  // ------------------------------------------------------------ 视图存储（0.2.2）

  /**
   * 内置视图（随代码走、只读）排在前面，然后是"我存的"和"别人共享的"。
   * 一个人最多存 `LIMITS.dataViews` 张 —— 不拦的话这一页的选择器会被堆到没法用，
   * 而删自己建的表本来就该随手能做，不需要为此再开一页管理。
   */
  app.get('/views', { preHandler: requirePermission('stock:read') }, async (req) => {
    const me = currentUser(req);
    const mine = await prisma.dataView.findMany({ where: { ownerId: me.id }, orderBy: [{ sort: 'asc' }, { createdAt: 'desc' }] });
    const shared = await prisma.dataView.findMany({
      where: { shared: true, NOT: { ownerId: me.id } },
      orderBy: [{ sort: 'asc' }, { createdAt: 'desc' }],
    });
    return { builtin: BUILTIN_DATA_VIEWS, mine: mine.map(shapeView), shared: shared.map(shapeView) };
  });

  app.post('/views', { preHandler: requirePermission('stock:read') }, async (req) => {
    const me = currentUser(req);
    const body = parseViewNew(req.body);
    assertCanShare(me, body.shared ?? false);
    await assertRoom(me.id);
    const created = await writeTx((tx) => tx.dataView.create({
      data: {
        name: body.name,
        def: JSON.stringify(parseTableDef(body.def)),
        ownerId: me.id,
        ownerName: me.displayName || me.username,
        shared: body.shared ?? false,
      },
    }), TX_OPTIONS);
    return shapeView(created);
  });

  app.put('/views/:id', { preHandler: requirePermission('stock:read') }, async (req) => {
    const me = currentUser(req);
    const row = await ownedView(req.params as { id?: string }, me.id);
    const body = parseViewPatch(req.body);
    if (body.shared !== undefined && body.shared !== row.shared) assertCanShare(me, body.shared);
    const updated = await writeTx((tx) => tx.dataView.update({
      where: { id: row.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.def !== undefined ? { def: JSON.stringify(parseTableDef(body.def)) } : {}),
        ...(body.shared !== undefined ? { shared: body.shared } : {}),
      },
    }), TX_OPTIONS);
    return shapeView(updated);
  });

  app.delete('/views/:id', { preHandler: requirePermission('stock:read') }, async (req) => {
    const me = currentUser(req);
    const row = await ownedView(req.params as { id?: string }, me.id);
    await writeTx((tx) => tx.dataView.delete({ where: { id: row.id } }), TX_OPTIONS);
    return { ok: true };
  });
}

const viewSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  def: z.unknown().optional(),
  shared: z.boolean().optional(),
}).strict();

/** 新建时名字与定义都必填；改的时候只传要动的那几项（局部更新，和界面偏好那套一个规矩） */
function parseView(raw: unknown) {
  const p = viewSchema.safeParse(raw);
  if (!p.success) {
    const issue = p.error.issues[0];
    throw badRequest(`视图参数不对：${issue ? `${issue.path.join('.') || '整体'} ${issue.message}` : '格式不符'}`);
  }
  return p.data;
}

/** 新建：名字与定义都得给（只给一半的"半成品视图"存下来就是一张打不开的表） */
function parseViewNew(raw: unknown) {
  const d = parseView(raw);
  if (!d.name || d.def === undefined) throw badRequest('新建视图要同时给 name 与 def');
  return { name: d.name, def: d.def, shared: d.shared };
}

/** 修改：只动传上来的那几项，空请求直接拒（否则"点了保存什么都没变"会被当成保存坏了） */
function parseViewPatch(raw: unknown) {
  const d = parseView(raw);
  if (d.name === undefined && d.def === undefined && d.shared === undefined) throw badRequest('没有要改的东西');
  return d;
}

async function assertRoom(ownerId: string) {
  const n = await prisma.dataView.count({ where: { ownerId } });
  if (n >= LIMITS.dataViews) throw conflict(`一个人最多存 ${LIMITS.dataViews} 张表，请先删掉不用的`);
}

/**
 * 只有本人或管理员能改/删。
 * 不做"共享视图管理员也能改"之外的宽松匹配：`ownerId` 是账号 id，
 * 而账号可以被改名 —— 按名字认人会让"改名即夺表"这种事发生。
 */
async function ownedView(params: { id?: string }, meId: string) {
  const id = String(params.id ?? '');
  const row = id ? await prisma.dataView.findUnique({ where: { id } }) : null;
  if (!row) throw notFound('没有这张视图');
  if (row.ownerId !== meId) throw badRequest('只能改自己存的视图（别人的可以"另存为"改成自己的）');
  return row;
}

/** 把视图开放给全员是"改别人的界面"，所以那道门与系统设置同一条（`setting:write`） */
function assertCanShare(me: { role: string }, to: boolean) {
  if (to && !hasPermission(me.role, 'setting:write')) {
    throw forbidden('把视图设为「全员可见」需要系统设置权限');
  }
}

function shapeView(v: { id: string; name: string; def: string; shared: boolean; ownerName: string; sort: number }) {
  let def: unknown;
  try {
    def = JSON.parse(v.def);
  } catch {
    // 存进去之前一定过了解析器，所以这里读不出 JSON 只可能是有人绕过接口直接改过库。
    // 报出来而不是静默丢掉那张视图 —— 人的反应会是"我存的表呢"，与"数据丢了"没法区分。
    def = null;
  }
  return { id: v.id, name: v.name, def, shared: v.shared, ownerName: v.ownerName, sort: v.sort, builtin: false };
}
/** 导出走 query string：`?def=<JSON>`（与界面查询共用同一份定义与同一个解析） */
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
