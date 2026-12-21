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
    /** 本条会话在库里的**哈希**（删自己那条会话时用） */
    sessionTokenHash?: string;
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

/**
 * 库里只存这个哈希，不存原始令牌（审查 P2-14）。
 *
 * 原来 `Session.token` 存的就是浏览器送来的那 32 字节十六进制本体，
 * 于是**任何能读到库文件的东西都等于拿到一批可用会话**：备份文件（默认留在同盘、
 * 可被下载）、`.db` 的拷贝、以及一条能读表的注入。备份里还同时有口令哈希，
 * 两者放在一起会让"离线爆破口令"这条本就很慢的路变成"直接挑一个活会话用"。
 * 浏览器侧仍然带原始令牌，服务端按哈希查 —— 数据库泄露不再给出可用凭据。
 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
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
  await queuedWrite(() =>
    prisma.session.create({ data: { tokenHash: hashToken(token), userId, expiresAt, userAgent: userAgent ?? null } }),
  );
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
export async function resolveUser(req: FastifyRequest, reply?: FastifyReply): Promise<CurrentUser | null> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;

  const tokenHash = hashToken(token);
  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: { user: { select: { id: true, username: true, displayName: true, role: true, active: true } } },
  });

  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) {
    await queuedWrite(() => prisma.session.delete({ where: { tokenHash } })).catch(() => undefined);
    return null;
  }
  if (!session.user.active) return null;

  req.sessionTokenHash = tokenHash;

  // 滑动过期（审查 P2-14 的另一半）：固定 7 天意味着"周一登录，下周一同一刻突然被踢"，
  // 而正在操作的人不该在填表中途掉登录。规则：**剩余不到一半**时才续期，
  // 于是活跃用户最多每 3.5 天写一次（不是每个请求都写），不活跃的用户仍然按原期限失效。
  // 没有 reply 时只续库、不动 Cookie（调用方可能是后台任务或测试）。
  const full = config.sessionDays * 24 * 3600_000;
  if (full > 0 && session.expiresAt.getTime() - Date.now() < full / 2) {
    const until = new Date(Date.now() + full);
    await queuedWrite(() => prisma.session.update({ where: { tokenHash }, data: { expiresAt: until } }))
      .catch(() => undefined);
    if (reply) setSessionCookie(reply, token, until);
  }
  return {
    id: session.user.id,
    username: session.user.username,
    displayName: session.user.displayName,
    role: session.user.role,
  };
}

/** 必须登录 */
export async function requireLogin(req: FastifyRequest, reply?: FastifyReply): Promise<void> {
  const user = await resolveUser(req, reply);
  if (!user) throw unauthorized();
  req.user = user;
}

/** 必须拥有某个权限 */
export function requirePermission(perm: Permission) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await requireLogin(req, reply);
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
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await requireLogin(req, reply);
    if (req.user?.role !== 'ADMIN') throw forbidden('这个操作只能由管理员账号执行');
  };
}

/** 取当前用户（已确保登录） */
export function currentUser(req: FastifyRequest): CurrentUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
