import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.ts';
import { pageParams, paged, toDate } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';

export default async function auditRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('audit:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
    if (q.action && q.action !== 'ALL') where.action = q.action;
    if (q.username) where.username = { contains: q.username };
    if (q.from || q.to) {
      where.at = {};
      if (q.from) where.at.gte = toDate(q.from, '起始日期');
      if (q.to) where.at.lte = toDate(`${q.to} 23:59:59`, '截止日期');
    }

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, skip, take }),
      prisma.auditLog.count({ where }),
    ]);
    return paged(items, total, page, pageSize);
  });

  app.get('/actions', { preHandler: requirePermission('audit:read') }, async () => {
    const rows = await prisma.auditLog.findMany({ select: { action: true }, distinct: ['action'] });
    return rows.map((r) => r.action).sort();
  });
}
