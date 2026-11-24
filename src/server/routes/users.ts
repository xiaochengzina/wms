import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound, parse } from '../lib/http.js';
import { currentUser, hashPassword, requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { ROLES, ROLE_LABELS } from '../../shared/constants.js';

const createSchema = z.object({
  username: z.string().trim().min(3, '用户名至少 3 位').max(30).regex(/^[a-zA-Z0-9_.-]+$/, '只能包含字母、数字、下划线、点和减号'),
  password: z.string().min(6, '密码至少 6 位').max(64),
  displayName: z.string().trim().min(1, '请填写姓名').max(30),
  role: z.enum(ROLES),
});

const updateSchema = z.object({
  displayName: z.string().trim().min(1).max(30).optional(),
  role: z.enum(ROLES).optional(),
  active: z.boolean().optional(),
});

export default async function userRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('user:read') }, async () => {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, username: true, displayName: true, role: true,
        active: true, createdAt: true, lastLoginAt: true,
      },
    });
    return users.map((u) => ({ ...u, roleLabel: ROLE_LABELS[u.role as keyof typeof ROLE_LABELS] ?? u.role }));
  });

  app.post('/', { preHandler: requirePermission('user:write') }, async (req) => {
    const body = parse(createSchema, req.body);
    const dup = await prisma.user.findUnique({ where: { username: body.username } });
    if (dup) throw conflict(`用户名 ${body.username} 已存在`);

    const user = await prisma.user.create({
      data: {
        username: body.username,
        passwordHash: hashPassword(body.password),
        displayName: body.displayName,
        role: body.role,
      },
      select: { id: true, username: true, displayName: true, role: true, active: true, createdAt: true },
    });
    await writeAudit(req, { action: 'USER_CREATE', targetType: 'User', targetId: user.id, detail: { username: user.username, role: user.role } });
    return user;
  });

  app.put('/:id', { preHandler: requirePermission('user:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(updateSchema, req.body);
    const me = currentUser(req);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) throw notFound('用户不存在');

    // 不允许把自己降级或停用，避免把自己锁在门外
    if (id === me.id) {
      if (body.role && body.role !== me.role) throw badRequest('不能修改自己的角色');
      if (body.active === false) throw badRequest('不能停用自己的账号');
    }

    // 系统必须至少保留一个启用的管理员
    if ((body.role && body.role !== 'ADMIN') || body.active === false) {
      if (target.role === 'ADMIN') {
        const adminCount = await prisma.user.count({ where: { role: 'ADMIN', active: true } });
        if (adminCount <= 1) throw badRequest('系统必须保留至少一个启用的管理员');
      }
    }

    const user = await prisma.user.update({
      where: { id },
      data: body,
      select: { id: true, username: true, displayName: true, role: true, active: true },
    });

    // 停用后立即踢掉该用户所有会话
    if (body.active === false) {
      await prisma.session.deleteMany({ where: { userId: id } });
    }

    await writeAudit(req, { action: 'USER_UPDATE', targetType: 'User', targetId: id, detail: body });
    return user;
  });

  app.post('/:id/reset-password', { preHandler: requirePermission('user:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ password: z.string().min(6, '密码至少 6 位').max(64) }), req.body);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) throw notFound('用户不存在');

    await prisma.user.update({ where: { id }, data: { passwordHash: hashPassword(body.password) } });
    await prisma.session.deleteMany({ where: { userId: id } });
    await writeAudit(req, { action: 'USER_RESET_PASSWORD', targetType: 'User', targetId: id });
    return { ok: true };
  });
}
