import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { badRequest, parse, unauthorized } from '../lib/http.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import {
  clearSessionCookie,
  createSession,
  currentUser,
  hashPassword,
  requireLogin,
  resolveUser,
  setSessionCookie,
  verifyPassword,
} from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { ROLE_LABELS, ROLE_PERMISSIONS, type Role } from '../../shared/constants.ts';

const loginSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名'),
  password: z.string().min(1, '请输入密码'),
});

// 极简防爆破：同一 IP 连续失败 10 次，锁 5 分钟
const loginFailures = new Map<string, { count: number; until: number }>();
const MAX_FAILURES = 10;
const LOCK_MS = 5 * 60 * 1000;

/**
 * 防爆破用的假散列：用户名不存在时也要花同样的时间，
 * 否则"用户名不存在"分支直接跳过 scrypt，响应快一截 —— 局域网内也能靠耗时枚举出有效用户名。
 * 用一个固定 salt 的常量串即可，它的结果永远不会被当成密码通过。
 */
const DUMMY_HASH = hashPassword('__wms_nonexistent_user__');

/**
 * 清理过期的失败计数。
 * 原来只在"该 IP 登录成功"时 delete，于是每个失败过的 IP 都永久留在 Map 里：
 * 长跑的服务 + 扫描类客户端会让它只增不减。
 */
function pruneLoginFailures(now: number) {
  for (const [ip, entry] of loginFailures) {
    if (entry.until <= now) loginFailures.delete(ip);
  }
}

export default async function authRoutes(app: FastifyInstance) {
  app.post('/login', async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const ip = req.ip;

    const fail = loginFailures.get(ip);
    if (fail && fail.count >= MAX_FAILURES && fail.until > Date.now()) {
      throw badRequest('登录失败次数过多，请 5 分钟后再试');
    }

    const user = await prisma.user.findUnique({ where: { username: body.username } });
    // 用户名不存在时也走一次真实散列比较（拿固定假散列，结果必假）：
    // 原来的 `user && verifyPassword(...)` 会在缺用户时短路跳过 scrypt，
    // 两条路径耗时差一截，靠响应时间就能枚举出哪些用户名是有效的。
    const ok = verifyPassword(body.password, user?.passwordHash ?? DUMMY_HASH) && !!user?.active;

    if (!ok) {
      const now = Date.now();
      pruneLoginFailures(now);
      const entry = loginFailures.get(ip) ?? { count: 0, until: 0 };
      entry.count += 1;
      entry.until = now + LOCK_MS;
      loginFailures.set(ip, entry);
      // 直接传 req：失败路径上 req.user 本来就是 undefined（requireLogin 没跑），
      // 别用 { ...req } 去"清除" —— 展开会丢掉 req.ip 这类原型 getter，审计 IP 会变 null
      await writeAudit(req, { action: 'LOGIN_FAILED', detail: { username: body.username } });
      throw unauthorized('用户名或密码错误');
    }

    loginFailures.delete(ip);

    const { token, expiresAt } = await createSession(user!.id, req.headers['user-agent']);
    setSessionCookie(reply, token, expiresAt);
    // 排队走：这是一条真写，而 SQLite 只有一个写者。不排队的写既躲过看门狗计时
    // （写路径卡死时它数不到，"连续卡死就自愈"那条链就永远不触发），
    // 也会在长事务占锁时撞成 5 秒后的裸 500。见 services/writeQueue.ts
    await queuedWrite(() => prisma.user.update({ where: { id: user!.id }, data: { lastLoginAt: new Date() } }));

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
    if (user && req.sessionTokenHash) {
      await queuedWrite(() => prisma.session.deleteMany({ where: { tokenHash: req.sessionTokenHash } }));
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
      z.object({ oldPassword: z.string().min(1), newPassword: z.string().min(6, '新密码至少 6 位').max(64) }),
      req.body,
    );

    const dbUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!verifyPassword(body.oldPassword, dbUser.passwordHash)) {
      throw badRequest('原密码不正确');
    }
    // 改密 + 踢掉其它设备的会话，必须同生同死。
    // 原来分两条裸写：第二条失败 = 密码已经换了、旧会话还在别处活着，
    // 而界面回的是"失败"，用户以为没改成会再点一次。
    await writeTx(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: hashPassword(body.newPassword) },
      });
      // 修改密码后，其它设备上的会话全部失效（保留当前这一个）
      // 改密要踢掉**其它**会话，留下当前这条（否则用户改完立刻被登出，像改坏了）。
      // 比对的是库里的 tokenHash，浏览器那串原始令牌不进 SQL。
      return tx.session.deleteMany({ where: { userId: user.id, tokenHash: { not: req.sessionTokenHash ?? '' } } });
    });
    await writeAudit(req, { action: 'CHANGE_PASSWORD', targetType: 'User', targetId: user.id });
    return { ok: true };
  });
}
