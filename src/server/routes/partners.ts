import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {prisma, writeTx, type Tx} from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { conflict, listQuery, notFound, paged, pageParams, parse } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';

const partnerSchema = z.object({
  type: z.enum(['SUPPLIER', 'CUSTOMER', 'BOTH']).default('BOTH'),
  /** 留空由服务端按前缀取现有最大号 +1 自动生成，前端不必先取号再提交（避免抢在号返回前提交） */
  code: z.string().trim().max(40).optional(),
  name: z.string().trim().min(1, '名称不能为空').max(120),
  contact: z.string().trim().max(60).optional().nullable(),
  phone: z.string().trim().max(60).optional().nullable(),
  address: z.string().trim().max(200).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  active: z.boolean().default(true),
});

/** 客户 KH0001…、供应商 GYS0001…（BOTH 走供应商段，与历史行为一致） */
function codePrefix(type: 'SUPPLIER' | 'CUSTOMER' | 'BOTH') {
  return type === 'CUSTOMER' ? 'KH' : 'GYS';
}

/** 同前缀里当前最大序号（手工建的号也算进来，所以号段永远不会往回踩） */
async function maxPartnerCode(executor: Tx, prefix: string) {
  const rows = await executor.partner.findMany({ where: { code: { startsWith: prefix } }, select: { code: true } });
  return rows.reduce((m: number, r: { code: string }) => Math.max(m, Number(r.code.slice(prefix.length)) || 0), 0);
}

/**
 * 取下一个单位编码。
 *
 * 以前这里是"读全表算 max+1"然后直接 create —— 那是典型的读改写竞态：
 * 实测 8 个人同时点「新建客户」，**只有 1 个成功**，其余 7 个拿到同一个号，
 * 撞唯一索引后被翻成两种互不相干的错误（"单位编码 KH0003 已存在" 和兜底的
 * "数据重复，违反唯一性约束"），用户完全看不出自己什么都没做错。
 *
 * 现在整段放进调用方的事务里，而写事务由 `writeQueue` 串行化（同一时刻只有一个写进引擎），
 * 所以竞态从根上不存在。仍然**取 max 而不是只信 Sequence 表**：
 * 历史库里已经有一堆手工号，纯计数器会和实际号段脱节、从此每次新增都撞车
 * （商品编码那条是同一个坑，见 lib/sku.ts 的 bumpProductSkuPast）。
 */
/** `GET /next-code` 用的只读预览：不改任何数据，所以不进事务 */
async function peekPartnerCode(type: 'SUPPLIER' | 'CUSTOMER' | 'BOTH') {
  const prefix = codePrefix(type);
  return `${prefix}${String((await maxPartnerCode(prisma, prefix)) + 1).padStart(4, '0')}`;
}

export async function nextPartnerCode(tx: Tx, type: 'SUPPLIER' | 'CUSTOMER' | 'BOTH') {
  const prefix = codePrefix(type);
  return `${prefix}${String((await maxPartnerCode(tx, prefix)) + 1).padStart(4, '0')}`;
}

export default async function partnerRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('partner:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize, skip, take } = pageParams(q);

    const where: Prisma.PartnerWhereInput = {};
    if (q.q) where.OR = [{ name: { contains: q.q } }, { code: { contains: q.q } }, { phone: { contains: q.q } }, { contact: { contains: q.q } }];
    if (q.type && q.type !== 'ALL') where.type = { in: [q.type, 'BOTH'] };
    if (q.active === '0') where.active = false;
    else if (q.active !== 'all') where.active = true;

    const [items, total] = await Promise.all([
      prisma.partner.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.partner.count({ where }),
    ]);
    return paged(items, total, page, pageSize);
  });

  app.get('/next-code', { preHandler: requirePermission('partner:read') }, async (req) => {
    const q = listQuery(req);
    const type = (['SUPPLIER', 'CUSTOMER', 'BOTH'].includes(q.type ?? '') ? q.type : 'BOTH') as
      | 'SUPPLIER'
      | 'CUSTOMER'
      | 'BOTH';
    return { code: await peekPartnerCode(type) };
  });

  app.post('/', { preHandler: requirePermission('partner:write') }, async (req) => {
    const body = parse(partnerSchema, req.body);
    // 取号与建号必须在同一个写事务里：分开的话并发下两个人拿到同一个号，
    // 第二个撞唯一索引，报出来的是一句谁也看不懂的"数据重复"（实测 8 个并发只成 1 个）
    const partner = await writeTx(async (tx) => {
      const code = body.code?.trim() || (await nextPartnerCode(tx, body.type));
      const dup = await tx.partner.findUnique({ where: { code } });
      if (dup) throw conflict(`单位编码 ${code} 已存在`);
      return tx.partner.create({ data: { ...body, code } });
    });
    await writeAudit(req, { action: 'PARTNER_CREATE', targetType: 'Partner', targetId: partner.id, detail: body });
    return partner;
  });

  app.put('/:id', { preHandler: requirePermission('partner:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(partnerSchema.partial(), req.body);
    const existing = await prisma.partner.findUnique({ where: { id } });
    if (!existing) throw notFound('往来单位不存在');

    if (body.code && body.code !== existing.code) {
      const dup = await prisma.partner.findUnique({ where: { code: body.code } });
      if (dup) throw conflict(`单位编码 ${body.code} 已被占用`);
    }
    const partner = await queuedWrite(() => prisma.partner.update({ where: { id }, data: body }));
    await writeAudit(req, { action: 'PARTNER_UPDATE', targetType: 'Partner', targetId: id, detail: body });
    return partner;
  });
}
