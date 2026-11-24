import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { conflict, notFound, pageParams, paged, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';

const partnerSchema = z.object({
  type: z.enum(['SUPPLIER', 'CUSTOMER', 'BOTH']).default('BOTH'),
  code: z.string().trim().min(1, '编码不能为空').max(40),
  name: z.string().trim().min(1, '名称不能为空').max(120),
  contact: z.string().trim().max(60).optional().nullable(),
  phone: z.string().trim().max(60).optional().nullable(),
  address: z.string().trim().max(200).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  active: z.boolean().default(true),
});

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
    const prefix = q.type === 'CUSTOMER' ? 'KH' : 'GYS';
    const count = await prisma.partner.count();
    return { code: `${prefix}${String(count + 1).padStart(4, '0')}` };
  });

  app.post('/', { preHandler: requirePermission('partner:write') }, async (req) => {
    const body = parse(partnerSchema, req.body);
    const dup = await prisma.partner.findUnique({ where: { code: body.code } });
    if (dup) throw conflict(`单位编码 ${body.code} 已存在`);

    const partner = await prisma.partner.create({ data: body });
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
