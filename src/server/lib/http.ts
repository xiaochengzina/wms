import type { FastifyRequest } from 'fastify';
import type { z, ZodTypeAny } from 'zod';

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

/** 业务异常：会被统一错误处理器翻译成对应 HTTP 状态码与中文提示 */
export class AppError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 400, code = 'BAD_REQUEST') {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const badRequest = (msg: string) => new AppError(msg, 400, 'BAD_REQUEST');
export const unauthorized = (msg = '请先登录') => new AppError(msg, 401, 'UNAUTHORIZED');
export const forbidden = (msg = '没有操作权限') => new AppError(msg, 403, 'FORBIDDEN');
export const notFound = (msg = '数据不存在') => new AppError(msg, 404, 'NOT_FOUND');
export const conflict = (msg: string) => new AppError(msg, 409, 'CONFLICT');

/** 用 zod 校验入参，失败时抛出带中文字段提示的业务异常 */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue.path.join('.');
    throw badRequest(field ? `参数 ${field} 有误：${issue.message}` : `参数有误：${issue.message}`);
  }
  return result.data;
}

/** 分页参数标准化 */
export function pageParams(query: Record<string, unknown>) {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(query.pageSize ?? 20) || 20));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

/** 统一分页返回结构 */
export function paged<T>(items: T[], total: number, page: number, pageSize: number) {
  return { items, total, page, pageSize };
}

/** 生成人类可读的单据号：RK20261124-0001 */
export async function nextOrderNo(
  tx: { sequence: { upsert: (args: any) => Promise<{ value: number }> } },
  prefix: string,
  date = new Date(),
): Promise<string> {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const key = `${prefix}:${y}${m}${d}`;
  const seq = await tx.sequence.upsert({
    where: { key },
    create: { key, value: 1 },
    update: { value: { increment: 1 } },
  });
  return `${prefix}${y}${m}${d}-${String(seq.value).padStart(4, '0')}`;
}
