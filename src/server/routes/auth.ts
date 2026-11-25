import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { badRequest, parse, unauthorized } from '../lib/http.js';
import {
  clearSessionCookie,
  createSession,
  currentUser,
  hashPassword,
  requireLogin,
  resolveUser,
  setSessionCookie,
  verifyPassword,
} from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { ROLE_LABELS, ROLE_PERMISSIONS, type Role } from '../../shared/constants.js';

const loginSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名'),
  password: z.string().min(1, '请输入密码'),
});

// 极简防爆破：同一 IP 连续失败 10 次，锁 5 分钟
const loginFailures = new Map<string, { count: number; until: number }>();
const MAX_FAILURES = 10;
const LOCK_MS = 5 * 60 * 1000;

export default async function authRoutes(app: FastifyInstance) {
  app.post('/login', async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const ip = req.ip;

    const fail = loginFailures.get(ip);
    if (fail && fail.count >= MAX_FAILURES && fail.until > Date.now()) {
      throw badRequest('登录失败次数过多，请 5 分钟后再试');
    }

    const user = await prisma.user.findUnique({ where: { username: body.username } });
    const ok = user && user.active && verifyPassword(body.password, user.passwordHash);

    if (!ok) {
      const entry = loginFailures.get(ip) ?? { count: 0, until: 0 };
      entry.count += 1;
      entry.until = Date.now() + LOCK_MS;
      loginFailures.set(ip, entry);
      // 直接传 req：失败路径上 req.user 本来就是 undefined（requireLogin 没跑），
      // 别用 { ...req } 去"清除" —— 展开会丢掉 req.ip 这类原型 getter，审计 IP 会变 null
      await writeAudit(req, { action: 'LOGIN_FAILED', detail: { username: body.username } });
      throw unauthorized('用户名或密码错误');
    }

    loginFailures.delete(ip);

    const { token, expiresAt } = await createSession(user!.id, req.headers['user-agent']);
    setSessionCookie(reply, token, expiresAt);
    await prisma.user.update({ where: { id: user!.id }, data: { lastLoginAt: new Date() } });

    req.user = {
      id: user!.id,
      username: user!.username,
      displayName: user!.displayName,
      role: user!.role,
    };
    await writeAudit(req, { action: 'LOGIN', targetType: 'User', targetId: user!.id });

    return {
      user: req.user,
      permissions: ROLE_PERMISSIONS[user!.role as Role] ?? [],
    };
  });

  app.post('/logout', async (req, reply) => {
    const user = await resolveUser(req);
    if (user && req.sessionToken) {
      await prisma.session.deleteMany({ where: { token: req.sessionToken } });
      req.user = user;
      await writeAudit(req, { action: 'LOGOUT', targetType: 'User', targetId: user.id });
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  /** 当前登录用户 + 权限清单（前端据此隐藏按钮）。未登录返回空对象而不是 401，避免首屏报错 */
  app.get('/me', async (req) => {
    const user = await resolveUser(req);
    if (!user) return { user: null, roleLabel: '', permissions: [] };
    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    return {
      user: { ...user, lastLoginAt: dbUser?.lastLoginAt ?? null },
      roleLabel: ROLE_LABELS[user.role as Role] ?? user.role,
      permissions: ROLE_PERMISSIONS[user.role as Role] ?? [],
    };
  });

  /** 修改自己的密码 */
  app.post('/change-password', async (req) => {
    await requireLogin(req);
    const user = currentUser(req);
    const body = parse(
      z.object({ oldPassword: z.string().min(1), newPassword: z.string().min(6, '新密码至少 6 位') }),
      req.body,
    );

    const dbUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!verifyPassword(body.oldPassword, dbUser.passwordHash)) {
      throw badRequest('原密码不正确');
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: hashPassword(body.newPassword) },
    });
    // 修改密码后，其它设备上的会话全部失效（保留当前）
    await prisma.session.deleteMany({
      where: { userId: user.id, token: { not: req.sessionToken ?? '' } },
    });
    await writeAudit(req, { action: 'CHANGE_PASSWORD', targetType: 'User', targetId: user.id });
    return { ok: true };
  });
}
