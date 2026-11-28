/**
 * 系统升级的 handler（注册语句留在 `routes/system.ts` 里，这里只有函数体）。
 *
 * 切法照 `routes/stock/`：`test:docs` 的端点识别只认顶层路由文件里的字面量注册，
 * 所以注册那一行不能搬进来；能搬的是判断与 IO 的编排。这样 `system.ts` 不会因为
 * 升级这一族有四个端点就顶穿 400 行软上限，`index.ts` 也不用多一段布线（它在行数棘轮里）。
 *
 * 四步各自的角色：
 *   1. `/upgrade/upload`  —— 上传，拿 `uploadId`（三道闸在 `lib/upload.ts`，与备份共用一份实现）
 *   2. `/upgrade/state`   —— 这台机器的现状 + 上次升级做到哪了 + 能不能回退
 *   3. `/upgrade/inspect` —— **只读预检**：会升到哪版、跑几条迁移、哪里不对劲
 *   4. `/upgrade/apply`   —— 下令动手（ADMIN + 本人密码 + 逐字口令 + 必须刚预检过同一个包）
 *      `/upgrade/rollback` —— 退到上一版（同一套闸，口令换成「回到上一版」）
 *
 * 3 与 4 分开的理由：3 不写任何东西，所以不该要求人输口令；4 会覆盖代码与数据库，
 * 所以它的每一道闸都按 `恢复数据` 那一档来。
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../db.ts';
import { badRequest, forbidden, parse, unauthorized } from '../../lib/http.ts';
import { currentUser, verifyPassword } from '../../lib/auth.ts';
import { writeAudit } from '../../lib/audit.ts';
import { APP_VERSION } from '../../version.ts';
import {
  MAX_UPGRADE_BYTES,
  inspectUpgrade,
  noteInspected,
  prepareRollback,
  prepareUpgradeApply,
  readLiveInstall,
  readPending,
  rollbackState,
  startUpdater,
} from '../../services/upgrade.ts';
import { planSummary, ROLLBACK_PHRASE, UPGRADE_PHRASE } from '../../../shared/upgrade.ts';

const commandSchema = z.object({
  password: z.string().min(1).max(128),
  phrase: z.string().max(20),
});
const applySchema = commandSchema.extend({ uploadId: z.string().min(1).max(80) });

/**
 * 动手级闸门：ADMIN 角色 + **本人密码** + **逐字口令**。
 *
 * 会话已由路由的 `preHandler`（`requirePermission`）解出来，这里只补两道更贵的闸。
 * 逐字比对、不做大小写与空白宽容 —— 宽容就等于没这道闸（`恢复数据` 那条是同样的写法）。
 * 密码错要记审计：那是"有人拿别人的会话在试"的唯一线索。
 */
async function requireCommand(
  req: FastifyRequest,
  expectPhrase: string,
  label: string,
  deniedAction: string,
  schema: z.ZodTypeAny = commandSchema,
) {
  const body = parse(schema, req.body);
  const user = currentUser(req);
  if (user.role !== 'ADMIN') throw forbidden(`${label}只能由管理员账号执行`);
  if (body.phrase !== expectPhrase) throw badRequest(`请输入「${expectPhrase}」四个字以确认，操作未执行`);
  const dbUser = await prisma.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, active: true } });
  if (!dbUser || !dbUser.active) throw unauthorized('账号已停用或不存在');
  if (!verifyPassword(body.password, dbUser.passwordHash)) {
    await writeAudit(req, { action: deniedAction, targetType: 'System', detail: { reason: '密码不正确' } });
    throw unauthorized('管理员密码不正确，操作未执行');
  }
  return body;
}

/**
 * 现场真相 + 上次升级的状态 + 能不能回退。
 *
 * 界面用它说"当前 v0.1.4，这台机器是 Windows，已登记 9 条迁移"；
 * 接口回归用它造一个"应当通过"的包 —— 让测试自己猜这几个值，测出来的只是
 * "我猜的和代码算的一样"，不是"代码算对了"。
 */
export async function upgradeStateHandler() {
  const live = await readLiveInstall();
  return { ...live, maxUploadBytes: MAX_UPGRADE_BYTES, pending: readPending(), rollback: rollbackState() };
}

/**
 * 只读预检。**不写任何东西**：不建 staging、不动安装文件、不碰数据库。
 *
 * 所以它只要 `setting:write`，不要密码也不要口令 —— 看一眼和下令是两件事。
 * 混在一起（每问一次都要重输一遍口令）的结局是人不再看结论直接点确认，
 * 那才是真正危险的用法。
 *
 * 结论会记进 `noteInspected`：那是 `/apply` 的凭据，"先看过再动手"这条流程顺序
 * 靠它才是真的，而不只是界面上按钮的禁用状态。
 */
export async function upgradeInspectHandler(req: FastifyRequest) {
  const body = parse(z.object({ uploadId: z.string().min(1).max(80) }), req.body);
  const r = await inspectUpgrade(body.uploadId);
  noteInspected(body.uploadId, r.plan);
  await writeAudit(req, {
    action: 'UPGRADE_INSPECT',
    targetType: 'System',
    detail: {
      source: r.source,
      from: r.plan.from,
      to: r.plan.to,
      ok: r.plan.ok,
      problems: r.plan.problems,
      warnings: r.plan.warnings,
    },
  });
  return {
    ok: r.plan.ok,
    problems: r.plan.problems,
    warnings: r.plan.warnings,
    summary: planSummary(r.plan),
    from: r.plan.from,
    to: r.plan.to,
    pendingMigrations: r.plan.pendingMigrations,
    extraMigrations: r.plan.extraMigrations,
    files: r.plan.files,
    bytes: r.plan.bytes,
    manifest: r.manifest,
    source: r.source,
  };
}

/**
 * 执行升级。**响应先发、服务后退**：换文件不能让还开着数据库连接的进程挡着。
 *
 * 顺序上有两处讲究：
 *   1. 先确认升级器进程真的起来了（`startUpdater` 等 `spawn` 事件）再退出本进程。
 *      反过来做就是"点了确认，服务停了，没人干活" —— 那个现场只能靠人手工启动，
 *      和用户直接删目录重装没区别，整套功能的意义就没了。
 *   2. 升级器失败会自己把代码和库退回并重新拉起（见 `scripts/upgrade-apply.mjs`），
 *      所以这里退出之后不需要再有人看着。
 */
export async function upgradeApplyHandler(req: FastifyRequest) {
  const body = await requireCommand(req, UPGRADE_PHRASE, '升级系统', 'UPGRADE_APPLY_DENIED', applySchema);
  const pending = prepareUpgradeApply(body.uploadId);
  const up = await startUpdater();
  if (!up.ok) {
    // 起不来就**不退服**：数据库和代码都还是原样，停掉才是问题
    await writeAudit(req, { action: 'UPGRADE_APPLY_FAILED', targetType: 'System', detail: { error: up.error, to: pending.to } });
    throw badRequest(`升级器没能启动，服务继续以当前版本运行：${up.error ?? '未知原因'}`);
  }
  await writeAudit(req, {
    action: 'UPGRADE_APPLY',
    targetType: 'System',
    detail: { from: pending.from, to: pending.to, uploadId: pending.uploadId, pendingMigrations: pending.pendingMigrations },
  });
  scheduleExit('系统升级：换文件与迁移由升级器执行');
  return {
    ok: true,
    from: pending.from,
    to: pending.to,
    pendingMigrations: pending.pendingMigrations,
    restartInMs: 900,
    message: `正在升级到 v${pending.to}。服务会停几十秒，起来后这个页面会自动刷新。`,
  };
}

/**
 * 退到上一版：换回上一版的文件 **并且** 把数据库退回升级前那份快照。
 *
 * 两件必须一起做：只换代码不换库就是"库是新 schema、Client 是旧的"，每个接口 500
 * （AGENTS.md 底线里 2026-11-26 那次事故的同一种形状）。
 */
export async function upgradeRollbackHandler(req: FastifyRequest) {
  await requireCommand(req, ROLLBACK_PHRASE, '回到上一版', 'UPGRADE_ROLLBACK_DENIED');
  const pending = prepareRollback();
  const up = await startUpdater();
  if (!up.ok) {
    await writeAudit(req, { action: 'UPGRADE_ROLLBACK_FAILED', targetType: 'System', detail: { error: up.error, to: pending.to } });
    throw badRequest(`升级器没能启动，服务继续以当前版本运行：${up.error ?? '未知原因'}`);
  }
  await writeAudit(req, { action: 'UPGRADE_ROLLBACK', targetType: 'System', detail: { from: APP_VERSION, to: pending.to, snapshot: pending.snapshot } });
  scheduleExit('系统升级：回退到上一版由升级器执行');
  return { ok: true, to: pending.to, restartInMs: 900, message: `正在退回 v${pending.to}，服务会停几十秒。` };
}

/**
 * 延迟一点退出：让响应先送达浏览器（它得靠这句响应显示"正在升级"）。
 * 与恢复流程同一个做法，900ms 是实测够用的值。
 */
function scheduleExit(reason: string) {
  setTimeout(() => {
    void (async () => {
      try {
        // 动态 import：index.ts 会加载路由，路由又加载本模块，静态 import 是循环依赖
        const { shutdown } = await import('../../index.ts');
        await shutdown(reason);
      } catch (err) {
        console.error(`[升级] ${reason}之后退出失败，请手工重启服务：${(err as Error).message}`);
      }
    })();
  }, 900);
}
