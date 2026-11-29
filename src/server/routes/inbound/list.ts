import { Prisma } from '@prisma/client';
import { dateRange } from '../../lib/http.ts';

/**
 * 入库单列表的筛选条件（从 `routes/inbound.ts` 切出来）。
 *
 * 切法按的是**依赖不同**：这一片只依赖 `lib/http` 的日期解析，不碰 prisma、不碰 Fastify。
 * 原来它和「建草稿要校验占位」「粘贴入库要解析整行 + upsert 型号」挤在一个 500 行文件里，
 * 于是文件顶部那串 import 是四段互不相干的逻辑共用的 —— 改列表筛选要滚过退货事务，
 * 改退货占位要滚过列表的 where 拼装。端点注册仍然留在 `routes/inbound.ts`，
 * 因为 `scripts/docs-drift-check.mjs` 只静态扫顶层路由文件。
 */

/** 把 query 翻译成 Prisma where。返回类型写明：字段名拼错从此是编译错误，而不是运行时一条看不懂的 500 */
export function buildListWhere(q: Record<string, string>): Prisma.InboundOrderWhereInput {
  const where: Prisma.InboundOrderWhereInput = {};
  if (q.status && q.status !== 'ALL') where.status = q.status;
  if (q.type && q.type !== 'ALL') where.type = q.type;
  if (q.warehouseId) where.warehouseId = q.warehouseId;
  if (q.q) {
    where.OR = [{ orderNo: { contains: q.q } }, { refNo: { contains: q.q } }, { partner: { name: { contains: q.q } } }];
  }
  const bizDate = dateRange(q.from, q.to);
  if (bizDate) where.bizDate = bizDate;
  return where;
}
