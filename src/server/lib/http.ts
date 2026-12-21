import os from 'node:os';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import type { ZodTypeAny } from 'zod';
import { LIMITS, PAGINATION } from '../../shared/constants.ts';
import { lanAddresses } from '../lan-url.ts';

/**
 * 是否本机（回环）发起的请求。
 *
 * 只看 TCP 连接的真实源地址，**不看 req.ip** —— req.ip 会被
 * X-Forwarded-For 之类的头改写（Fastify 开了 trustProxy 时尤其如此），
 * 而这几个守卫端点前面根本没有反向代理：远程伪造一个头就能"冒充本机"，
 * 直接关停服务 / 触发备份 / 改启动项。绕过代理层，从 socket 上取。
 */
export function isLocalRequest(req: FastifyRequest): boolean {
  const raw = (req.raw.socket.remoteAddress ?? '').replace('::ffff:', '').replace(/^\[|\]$/g, '');
  return raw === '127.0.0.1' || raw === '::1' || raw === 'localhost';
}

/**
 * 本机免登录端点（关停服务 / 本机备份 / 改启动项）到底放不放行。
 *
 * 光有回环地址这一条守卫不够：这几个端点不查会话，而"在服务器那台机器的浏览器里
 * 挂一个网页"发出来的跨站 POST 恰好就是来自 127.0.0.1、不带 Cookie 的请求 ——
 * 任何人诱使运维打开一个网页，就能关停系统或把备份目录刷满。
 *
 * 区分点是浏览器一定会给跨站非 GET 请求带上 Origin / Sec-Fetch-Site，
 * 而本机进程（托盘、curl、PowerShell、自检脚本）不带：
 * 带了头就要求同源，没带头才当作本机进程。
 */
/**
 * 本机免登录端点允许被叫的 Host。
 *
 * 为什么不能只比 `Origin.host === Host`（审查 P2-16）：DNS 重绑定能让
 * 攻击者域名在 TTL=0 下解析到 127.0.0.1，此时浏览器发出的 Origin 与 Host
 * 都是那个外站域名、`Sec-Fetch-Site` 也是 same-origin、socket 确实是回环 ——
 * 三道判据全过，而它其实不是本机进程。
 *
 * 白名单取"回环 + 这台机器自己的网卡地址"，因此**不改变任何合法调用**
 * （托盘与脚本走 127.0.0.1/localhost，本机浏览器也可能用局域网 IP 打开页面），
 * 只把"外站域名指到回环"这一类挡掉。
 */
function allowedLocalHosts(): Set<string> {
  const host = os.hostname().toLowerCase();
  return new Set(['localhost', '127.0.0.1', '::1', '[::1]', host, `${host}.`, ...lanAddresses()]);
}

export function localEndpointAllowed(req: FastifyRequest): boolean {
  if (!isLocalRequest(req)) return false;
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const rawHost = String(req.headers.host ?? '').toLowerCase().trim();
  // 去端口：`127.0.0.1:8443` → `127.0.0.1`；IPv6 的字面量带方括号，原样保留
  const bare = rawHost.startsWith('[') ? rawHost.slice(0, rawHost.indexOf(']') + 1) : rawHost.split(':')[0] ?? '';
  if (!bare) return false;
  if (!allowedLocalHosts().has(bare)) return false;
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (!origin) return true;
  try {
    return new URL(origin).host === rawHost;
  } catch {
    return false;
  }
}

/** 业务异常：会被统一错误处理器翻译成对应 HTTP 状态码与中文提示 */
export class AppError extends Error {
  statusCode: number;
  code: string;
  /**
   * 随错误一起回给前端的结构化内容（批量预检那种"哪几行错、错在哪"）。
   * 只有 message 的话，界面只能弹一句"参数有误"，人得一行一行试才知道错在哪。
   */
  data?: unknown;

  constructor(message: string, statusCode = 400, code = 'BAD_REQUEST', data?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

export const badRequest = (msg: string) => new AppError(msg, 400, 'BAD_REQUEST');
export const unauthorized = (msg = '请先登录') => new AppError(msg, 401, 'UNAUTHORIZED');
export const forbidden = (msg = '没有操作权限') => new AppError(msg, 403, 'FORBIDDEN');
export const notFound = (msg = '数据不存在') => new AppError(msg, 404, 'NOT_FOUND');
export const conflict = (msg: string) => new AppError(msg, 409, 'CONFLICT');
/** 413：必须能在**读 body 之前**用它拒掉 —— 边收边断流会让浏览器只拿到 Failed to fetch */
export const payloadTooLarge = (msg: string) => new AppError(msg, 413, 'BODY_TOO_LARGE');

/**
 * 把"不知道是什么"的错误翻成人话。
 *
 * 加这一个函数的代价是两个 `no-explicit-any`（原来 18 处 `catch (err)` 全靠 any 才编得过），
 * 收益是把 `errMessage(err)` 从 13 处副本收成 1 处 —— 而且 `any` 那种写法下，
 * 把 err 打成 e、把 message 打成 massage 都不会报错，静默变成"错误信息丢了"。
 */
export function errMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  const m = (err as { message?: unknown })?.message;
  if (typeof m === 'string' && m) return m;
  return String(err);
}

/** 错误码（Prisma 的 P2002、Node 的 EADDRINUSE…），取不到就空串 */
export function errCode(err: unknown): string {
  const c = (err as { code?: unknown })?.code;
  return typeof c === 'string' ? c : '';
}

/** 用 zod 校验入参，失败时抛出带中文字段提示的业务异常 */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    // `issues[0]` 并不保证存在（zod 在某些自定义 refine 的失败路径上会给空数组）。
    // 直接取的话这里抛的是 TypeError —— 而 TypeError 没有 statusCode，
    // 会被全局错误处理器翻成 500「服务器内部错误」：**用户填错一个字段，收到的是服务器故障**。
    // 这条是开 noUncheckedIndexedAccess 时暴露出来的真问题，不是类型噪音。
    const issue = result.error.issues[0];
    if (!issue) throw badRequest('参数有误');
    const field = issue.path.join('.');
    throw badRequest(field ? `参数 ${field} 有误：${issue.message}` : `参数有误：${issue.message}`);
  }
  return result.data;
}

/**
 * 翻页深度上限（条）。
 * /history 是"入库表 + 出库表各取到 skip+take 行再合并排序"，没有上界的话
 * ?page=999999&pageSize=500 会把两张单据表连同明细整表装进内存。
 * 真要遍历请用筛选或导出（导出接口本来就不受分页限制）。
 */
/** 取值来自 shared/LIMITS，和界面文案、其它限额同一处定义（不在这里另立一份数字） */
export const MAX_PAGE_DEPTH = LIMITS.pageDepth;

/**
 * 列表接口的查询串。**必须走这里，不要再写 `req.query as Record<string, string>`。**
 *
 * 那个类型断言是谎话：Fastify 默认的 query 解析遇到重复键会给出**数组**
 * （`?q=a&q=b` → `q.q = ['a','b']`），于是 `q.q.toUpperCase()` / `q.sn.trim()` 当场炸，
 * 用户看到的是一句"服务器内部错误"。实测 `/api/stock/serials?q=a&q=b` 与
 * `/api/partners?q=x&q=y` 都是 500 —— 而 12 个列表端点里只有 `history.ts` 做过校验。
 *
 * 这里把"必须是标量"这件事一次性做实：重复键明确报 400 并说出是哪个键。
 * 不静默取第一个值 —— 那等于把调用方的 bug 藏起来，而本项目栽过好几次
 * "静默兼容 → 界面放行、后端 400" 的同类坑。
 */
export function listQuery(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      throw badRequest(`查询参数 ${key} 重复了（每个参数只能出现一次）`);
    } else {
      throw badRequest(`查询参数 ${key} 格式不对`);
    }
  }
  return out;
}

/** 分页参数标准化 */
export function pageParams(query: Record<string, unknown>) {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  // 上限取自 LIMITS.pageSizeMax（以前这里写死 500，是"同一个数字的第二份"）
  const pageSize = Math.min(LIMITS.pageSizeMax, Math.max(1, Number(query.pageSize ?? PAGINATION.defaultPageSize) || PAGINATION.defaultPageSize));
  const skip = (page - 1) * pageSize;
  if (skip + pageSize > MAX_PAGE_DEPTH) {
    throw badRequest(`翻页最多支持前 ${MAX_PAGE_DEPTH} 条，请缩小筛选范围或改用导出`);
  }
  return { page, pageSize, skip, take: pageSize };
}

/**
 * 只写了日期、没写时刻的形状：`2026-12-21`、`2026/12/21`（Excel 粘过来常见斜杠）。
 * 带 `T` 或空格的（ISO 与 `YYYY-MM-DD HH:mm:ss`）不算，那是明确给了时刻。
 */
const DATE_ONLY = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/;

/**
 * 把日期入参翻译成 Date，无效值直接 400。
 *
 * 原来各处都是裸的 `new Date(q.from)`：填个 'abc' 得到 Invalid Date，一路传到 Prisma
 * 才炸，抛的是 PrismaClientValidationError（没有 statusCode），于是命中兜底分支变成 500，
 * 而 isProd 为假时还会把含完整请求体的 Prisma 原文回给客户端 —— 一个错别字换来一条泄露。
 *
 * **只给日期时按服务端本地日历天解释**（2026-12-21 修 P0-4）：裸 `new Date('2026-12-21')`
 * 走的是 UTC 零点，在 UTC+8 等于本地 08:00 —— 于是"今天"的筛选静默漏掉 00:00–08:00 那一截，
 * 而 `bookingTimeOf` 判定"是不是今天"用的是本地日历天，两边口径不一致且不报错。
 * 斜杠写法 `new Date('2026/12/21')` 又是本地零点，所以**同一个界面里的两种写法会归到不同天**。
 * 这条统一在这里做，写入侧（`/inbound`、`/inbound/quick`、`/inbound/batch`）也走同一个函数。
 */
export function toDate(value: unknown, label: string): Date {
  const raw = typeof value === 'string' ? value.trim() : '';
  let d: Date;
  if (DATE_ONLY.test(raw)) {
    const parts = raw.split(/[-/]/).map(Number);
    d = new Date(parts[0] as number, (parts[1] as number) - 1, parts[2] as number);
  } else {
    d = new Date((typeof value === 'string' ? raw : (value as string | number)) as string | number);
  }
  if (Number.isNaN(d.getTime())) throw badRequest(`${label}不是合法日期：${String(value)}`);
  return d;
}

/** 当天的第一刻（服务端本地时区）。与 `endOfDay` 成对，缺一半就会漏掉一天的头或尾 */
export function startOfDay(value: unknown, label = '起始日期'): Date {
  const d = toDate(value, label);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/**
 * 把界面上的"截止日期"翻译成当天最后一刻（服务端本地时区）。
 *
 * 这个形状以前在 6 处各拼一遍「日期字符串 + 23:59:59」：日期字段名不同（bizDate / occurredAt / at），
 * 但"含最后一天"是同一个规则。抄六份的后果和抄限额一样——改一处（比如改成当天 23:59:59.999）
 * 其余五处不会跟着变，也不报错，只会让不同页面的"截止日期"含义悄悄分叉。
 *
 * 不再拼字符串交给引擎猜（`'2026-12-21 23:59:59'` 的解析归属是引擎行为），
 * 改成取本地日历分量自己拼 —— 与 `startOfDay` 同一个口径，看得见。
 */
export function endOfDay(value: unknown, label = '截止日期'): Date {
  const d = toDate(value, label);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

/**
 * 起止日期 → Prisma 的时间过滤条件；两端都没给就返回 undefined（不参与筛选）。
 *
 * 加它不是为了少写两行，是为了让 `where` 能被类型检查：
 * `where.bizDate = {}; where.bizDate.gte = …` 这种写法只有在 `where: any` 下才编得过，
 * 换成 `const r = dateRange(q.from, q.to); if (r) where.bizDate = r;` 之后
 * `where` 可以标成 `Prisma.InboundOrderWhereInput` —— 字段名拼错就变成编译错误，
 * 而不是"筛选静默失效"或线上一条看不懂的 500。
 */
export function dateRange(from?: string | null, to?: string | null): Prisma.DateTimeFilter | undefined {
  const r: Prisma.DateTimeFilter = {};
  if (from) r.gte = startOfDay(from);
  if (to) r.lte = endOfDay(to);
  return r.gte || r.lte ? r : undefined;
}

/** 校验"确实是日期"的 zod 字段：接受 'YYYY-MM-DD' / ISO / 毫秒时间戳，返回 Date */
export const dateField = (label: string) =>
  z.union([z.string(), z.number()]).refine((v) => !Number.isNaN(new Date(v as string | number).getTime()), {
    message: `${label}不是合法日期`,
  });

/** 统一分页返回结构 */
export function paged<T>(items: T[], total: number, page: number, pageSize: number) {
  return { items, total, page, pageSize };
}
