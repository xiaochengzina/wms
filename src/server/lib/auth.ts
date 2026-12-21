import type { FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { prisma } from '../db.ts';
import { config } from '../env.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { forbidden, unauthorized } from './http.ts';
import { hasPermission, type Permission } from '../../shared/constants.ts';

export const SESSION_COOKIE = 'wms_sid';

export interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: CurrentUser;
    sessionToken?: string;
  }
}

// ------------------------------------------------------------------ 口令散列
// 使用 Node 内置 scrypt，不引入任何原生依赖，避免 Windows 上装不上的问题。
// 存储格式：scrypt$N$r$p$salt(hex)$hash(hex)

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, N, r, p, saltHex, hashHex] = parts;
    // 上面只判了长度，没判"每一段都非空"；`Buffer.from(undefined,'hex')` 会抛 TypeError，
    // 而这里的调用方（登录）没有 catch TypeError 的分支 —— 一条被手工改坏的 passwordHash
    // 会让登录变成 500 而不是"密码错误"。
    if (!N || !r || !p || !saltHex || !hashHex) return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ 会话

export function newToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export async function createSession(userId: string, userAgent?: string) {
  const token = newToken();
  // 必须用 config.sessionDays，不要再自己 Number(process.env.SESSION_DAYS)：
  // env.ts 里的 numEnv() 已经做了"填错→警告→回落默认值"，而这里绕过它的话，
  // `SESSION_DAYS=abc` 会得到 NaN，`new Date(Date.now() + NaN)` 是 Invalid Date，
  // 于是**所有人登录即失败**，而且错误出现在写 session 的那一刻，看不出和配置有关。
  const days = config.sessionDays;
  const expiresAt = new Date(Date.now() + days * 24 * 3600 * 1000);
  // 排队：登录看起来是"读一下口令再写一行"，其实它是最频繁的一条写。
  // 不排队的话，写路径卡死时它连看门狗都数不到（实测：登录 20 秒不返回、NRestarts 一直是 0）
  await queuedWrite(() => prisma.session.create({ data: { token, userId, expiresAt, userAgent: userAgent ?? null } }));
  return { token, expiresAt };
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: false, // 局域网 HTTP 访问，不能开 secure，否则浏览器不发送 Cookie
    expires: expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

/** 解析当前请求的会话，未登录返回 null */
export async function resolveUser(req: FastifyRequest): Promise<CurrentUser | null> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;

  const session = await prisma.session.findUnique({
    where: { token },
    include: { user: { select: { id: true, username: true, displayName: true, role: true, active: true } } },
  });

  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) {
    await queuedWrite(() => prisma.session.delete({ where: { token } })).catch(() => undefined);
    return null;
  }
  if (!session.user.active) return null;

  req.sessionToken = token;
  return {
    id: session.user.id,
    username: session.user.username,
    displayName: session.user.displayName,
    role: session.user.role,
  };
}

/** 必须登录 */
export async function requireLogin(req: FastifyRequest): Promise<void> {
  const user = await resolveUser(req);
  if (!user) throw unauthorized();
  req.user = user;
}

/** 必须拥有某个权限 */
export function requirePermission(perm: Permission) {
  return async (req: FastifyRequest): Promise<void> => {
    await requireLogin(req);
    if (!hasPermission(req.user?.role, perm)) {
      throw forbidden(`当前账号角色无权执行该操作（需要 ${perm}）`);
    }
  };
}

/**
 * 必须是管理员账号（不是"某个权限"）。
 *
 * 为什么单独立一个而不是塞进 `requirePermission`：`ROLE_PERMISSIONS` 里 ADMIN 是全集、
 * MANAGER 只少一个 `user:write`，于是"只有 admin 能做"这件事**没有对应的权限位**——
 * 拿 `user:write` 当代理会随权限表改动静默失效（哪天给主管加了 `user:write`，
 * 恢复数据就跟着漏给主管了）。
 *
 * 用在三处"整库级"的动作上：恢复数据、下载备份、删除备份。后两处以前只判 `setting:write`，
 * 而备份文件就是整库（含 `User.passwordHash`）—— 审查 P1-29。
 */
export function requireAdmin() {
  return async (req: FastifyRequest): Promise<void> => {
    await requireLogin(req);
    if (req.user?.role !== 'ADMIN') throw forbidden('这个操作只能由管理员账号执行');
  };
}

/** 取当前用户（已确保登录） */
export function currentUser(req: FastifyRequest): CurrentUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
