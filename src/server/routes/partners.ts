import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.ts';
import { conflict, notFound, pageParams, paged, parse } from '../lib/http.ts';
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

/** 客户 KH0001…、供应商 GYS0001…：按同前缀的现有最大序号往后排，不留空洞 */
async function nextPartnerCode(type: 'SUPPLIER' | 'CUSTOMER' | 'BOTH') {
  const prefix = type === 'CUSTOMER' ? 'KH' : 'GYS';
  const rows = await prisma.partner.findMany({ where: { code: { startsWith: prefix } }, select: { code: true } });
  const max = rows.reduce((m, r) => Math.max(m, Number(r.code.slice(prefix.length)) || 0), 0);
  return `${prefix}${String(max + 1).padStart(4, '0')}`;
}

export default async function partnerRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('partner:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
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
    const q = req.query as Record<string, string>;
    const type = (['SUPPLIER', 'CUSTOMER', 'BOTH'].includes(q.type ?? '') ? q.type : 'BOTH') as
      | 'SUPPLIER'
      | 'CUSTOMER'
      | 'BOTH';
    return { code: await nextPartnerCode(type) };
  });

  app.post('/', { preHandler: requirePermission('partner:write') }, async (req) => {
    const body = parse(partnerSchema, req.body);
    const code = body.code?.trim() || (await nextPartnerCode(body.type));
    const dup = await prisma.partner.findUnique({ where: { code } });
    if (dup) throw conflict(`单位编码 ${code} 已存在`);

    const partner = await prisma.partner.create({ data: { ...body, code } });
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
    const partner = await prisma.partner.update({ where: { id }, data: body });
    await writeAudit(req, { action: 'PARTNER_UPDATE', targetType: 'Partner', targetId: id, detail: body });
    return partner;
  });
}
