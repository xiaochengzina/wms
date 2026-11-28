/**
 * 系统升级的 handler（注册语句留在 `routes/system.ts` 里，这里只有函数体）。
 *
 * 切法照 `routes/stock/`：`test:docs` 的端点识别只认顶层路由文件里的 `app.get('/路径')`，
 * 所以注册那一行不能搬进来；能搬的是判断与 IO 的编排。这样 `system.ts` 不会因为
 * "升级这一族至少四个端点"而顶穿 400 行软上限，`index.ts` 也不用多一段前缀。
 *
 * 三步各自的角色：
 *   1. `/upgrade/upload`  —— 上传，拿 `uploadId`（三道闸在 `lib/upload.ts`，与备份共用一份实现）
 *   2. `/upgrade/state`   —— 这台机器的现状（版本 / 平台 / Node / 依赖指纹 / 迁移历史）
 *   3. `/upgrade/inspect` —— **只读预检**：这个包会升到哪版、跑几条迁移、哪里不对劲
 *   （第 4 步 `/upgrade/apply` 在下一笔：口令与恢复同级，失败连数据库一起退回。）
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parse } from '../../lib/http.ts';
import { writeAudit } from '../../lib/audit.ts';
import { MAX_UPGRADE_BYTES, inspectUpgrade, readLiveInstall } from '../../services/upgrade.ts';
import { planSummary } from '../../../shared/upgrade.ts';

/**
 * 现场真相。界面用它说"当前 v0.1.4，这台机器是 Windows，已登记 9 条迁移"；
 * 接口回归用它造一个"应当通过"的包 —— 让测试自己猜这几个值，测出来的就只是
 * "我猜的和代码算的一样"，不是"代码算对了"。
 */
export async function upgradeStateHandler() {
  const live = await readLiveInstall();
  return { ...live, maxUploadBytes: MAX_UPGRADE_BYTES };
}

/**
 * 只读预检。**不写任何东西**：不建 staging、不动安装文件、不碰数据库。
 *
 * 所以它只要 `setting:write`，不要密码也不要口令 —— 看一眼和下令是两件事。
 * 混在一起（每问一次都要重输一遍口令）的结局是人不再看结论，直接点确认，
 * 那才是真正危险的用法。
 */
export async function upgradeInspectHandler(req: FastifyRequest) {
  const body = parse(z.object({ uploadId: z.string().min(1).max(80) }), req.body);
  const r = await inspectUpgrade(body.uploadId);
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
