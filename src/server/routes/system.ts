import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { z } from 'zod';
import { badRequest, errMessage, forbidden, localEndpointAllowed, notFound, parse, unauthorized } from '../lib/http.ts';
import { currentUser, requireAdmin, requirePermission, resolveUser, verifyPassword } from '../lib/auth.ts';
import { prisma } from '../db.ts';
import { writeAudit } from '../lib/audit.ts';
import { getUiSettings, saveUiSettings } from '../services/ui-settings.ts';
import { LABEL_SIZE_RANGE } from '../../shared/label-size.ts';
import { makeUploadGate, makeUploadHandler, makeUploadParser } from '../lib/upload.ts';
import { MAX_UPLOAD_BYTES, applyRestoreAndRestart, prepareRestore, RESTORE_PHRASE } from '../services/restore.ts';
import {
  BACKUP_DIR,
  createBackup,
  deleteBackup,
  getBackupSettings,
  listBackups,
  resolveBackupFile,
  saveBackupSettings,
} from '../services/backup.ts';
import { getAutostartStatus, setAutostart } from '../services/autostart.ts';
import { readHealth } from '../services/maintenance.ts';
import { APP_VERSION } from '../version.ts';

/**
 * 系统设置：自动备份 + 开机自启 + 体检报告。
 * 都是运维动作，权限收紧到 setting:write（管理员/主管）。
 * （上传通道与已移除的升级功能共用过一条实现，现在只剩备份恢复那一族在用。）
 */
const STARTED_AT = Date.now();

/** 界面偏好的入参：全部可选（局部更新），布尔到位 */
export const uiSettingsSchema = z.object({
  labelPrice: z.boolean().optional(),
  labelHandler: z.boolean().optional(),
  labelRemark: z.boolean().optional(),
  /** 关掉 = 「仅二维码」那一档标签（不画一维码，二维码独享整条短边） */
  labelBarcode: z.boolean().optional(),
  allowNoLocation: z.boolean().optional(),
  // 标签纸尺寸（毫米，整数）。上下限与"长边>短边"这类配对规则在
  // `shared/label-size.ts` 与服务层里判 —— 这里只挡明显越界的单个数。
  labelWidthMm: z.number().int().min(LABEL_SIZE_RANGE.widthMm.min).max(LABEL_SIZE_RANGE.widthMm.max).optional(),
  labelHeightMm: z.number().int().min(LABEL_SIZE_RANGE.heightMm.min).max(LABEL_SIZE_RANGE.heightMm.max).optional(),
  // 不 strict() 的话 `allowNoLocaton`（少一个 i）这种拼错会被静默丢掉，
  // 表现是"我明明发了，设置没变" —— 与隐藏列参数那条判据同一个道理
}).strict();
export default async function systemRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- 上传通道
  // 三道闸（ADMIN + 扩展名 + 体积）与流式落盘的实现都在 `lib/upload.ts`，
  // 和升级包那条路共用一份 —— 两份各写各的时候，"按 Content-Length 先拒"只在其中一条补齐过。

  app.addContentTypeParser('application/octet-stream', makeUploadParser('restore', MAX_UPLOAD_BYTES, '备份'));

  // ---------------------------------------------------------------- 恢复

  app.post(
    '/backups/upload',
    {
      preHandler: requirePermission('setting:write'),
      preParsing: makeUploadGate(/\.db$/i, '.db', MAX_UPLOAD_BYTES, '备份'),
    },
    makeUploadHandler({ action: 'BACKUP_UPLOAD', targetType: 'Backup' }),
  );

  /**
   * 从备份恢复数据库 —— 会覆盖真实数据，所以四道闸：ADMIN 角色 + 本人密码 +
   * 手动输入「恢复数据」+ 文件本身必须通过 SQLite 校验。
   *
   * 恢复完服务会自我重启（换文件必须先断开连接），前端拿到响应后就该提示"正在重启"。
   */
  app.post('/backups/restore', { preHandler: requirePermission('setting:write') }, async (req, reply) => {
    const user = currentUser(req);
    const body = parse(
      z.object({
        backupName: z.string().min(1).max(80).optional(),
        uploadId: z.string().min(1).max(80).optional(),
        password: z.string().min(1).max(128),
        phrase: z.string().max(20),
      }),
      req.body,
    );

    // 角色闸：setting:write 主管也有，恢复数据不给主管
    // 角色闸收在 `requireAdmin()` 一份（下载/删除备份现在走同一个闸）
    if (user.role !== 'ADMIN') throw forbidden('恢复数据只能由管理员账号执行');

    // 口令闸：逐字比对，不做大小写或空白宽容 —— 宽容就等于没这道闸
    if (body.phrase !== RESTORE_PHRASE) {
      throw badRequest(`请输入「${RESTORE_PHRASE}」四个字以确认，操作未执行`);
    }

    // 密码闸：验的是**当前登录者**的密码，不是别人的
    const dbUser = await prisma.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, active: true } });
    if (!dbUser || !dbUser.active) throw unauthorized('账号已停用或不存在');
    if (!verifyPassword(body.password, dbUser.passwordHash)) {
      await writeAudit(req, { action: 'BACKUP_RESTORE_DENIED', targetType: 'Database', detail: { reason: '密码不正确' } });
      throw unauthorized('管理员密码不正确，操作未执行');
    }

    const prepared = await prepareRestore({
      backupName: body.backupName,
      uploadId: body.uploadId,
    });

    // 审计必须写在断开之前 —— 连接一断就再也写不进去了
    await writeAudit(req, {
      action: 'BACKUP_RESTORE',
      targetType: 'Database',
      detail: { source: prepared.sourceLabel, safetyBackup: prepared.safetyBackup },
    });

    // 先发响应，再动手：换文件要断开连接，响应留在后面就永远发不出去了
    reply.send({
      ok: true,
      source: prepared.sourceLabel,
      safetyBackup: prepared.safetyBackup,
      restartInMs: 900,
    });

    setTimeout(() => {
      applyRestoreAndRestart(prepared.staged).catch((err) => {
        // 换文件失败时**不能停服务**：数据库还是恢复前的样子，停掉只会让人以为库坏了。
        // 留在运行态、把这行写进日志，用户可以重试或按提示手工恢复。
        console.error(
          `[恢复] 换文件/重启失败，服务继续以恢复前的数据库运行（安全备份：${prepared.safetyBackup}）：${(err as Error).message}`,
        );
      });
    }, 900);
  });

  // （这里原来是一整族「薄升级包」端点：upload / state / inspect / apply / rollback。
  //   2026-12-01 随小包升级功能一起移除 —— 覆盖安装不动 data/、备份恢复能兜住现场，
  //   而"更新不是常做的事"，不值得为它保留一条能换掉正在运行的程序文件的路径。
  //   结构怎么跟上代码，改由 `scripts/sync-schema.mjs`（「更新数据库结构.bat / .sh」）承担，
  //   它动手之前会先备份。接口清单与 AGENTS 第五节同步改了口径。）

  // ---------------------------------------------------------------- 备份

  app.get('/backups', { preHandler: requirePermission('setting:write') }, async () => {
    const settings = await getBackupSettings();
    return { settings, dir: BACKUP_DIR, files: listBackups() };
  });

  app.put('/backup-settings', { preHandler: requirePermission('setting:write') }, async (req) => {
    const body = parse(
      z.object({
        enabled: z.boolean().optional(),
        intervalHours: z.number().min(1).max(720).optional(),
        keep: z.number().min(1).max(365).optional(),
      }),
      req.body,
    );
    const settings = await saveBackupSettings(body);
    await writeAudit(req, { action: 'BACKUP_SETTINGS', targetType: 'AppSetting', detail: settings });
    return settings;
  });

  app.post('/backups/run', { preHandler: requirePermission('setting:write') }, async (req) => {
    const result = await createBackup('manual');
    await writeAudit(req, {
      action: 'BACKUP_RUN',
      targetType: 'Backup',
      targetId: result.name,
      detail: { size: result.size, removed: result.removed },
    });
    return result;
  });

  /**
   * 本机备份端点：只允许回环地址调用，无需登录（托盘程序用这条路）。
   * 与 /shutdown 同样的设计 —— 复用运行中服务的数据库连接做一致性快照，
   * 比另起一个 node 脚本更可靠（不额外开库、不受并发写锁影响）。
   */
  app.post('/backups/run-local', async (req, reply) => {
    if (!localEndpointAllowed(req)) {
      return reply.code(403).send({ message: '本机备份端点仅允许本机调用' });
    }
    try {
      const result = await createBackup('manual');
      await writeAudit(req, {
        action: 'BACKUP_RUN',
        targetType: 'Backup',
        targetId: result.name,
        detail: { size: result.size, removed: result.removed, via: 'tray' },
      });
      return result;
    } catch (err) {
      return reply.code(500).send({ message: `备份失败：${errMessage(err)}` });
    }
  });

  // 备份文件就是整库（含口令哈希）。能触发备份、能看列表 ≠ 能把库带走（审查 P1-29）
  app.get('/backups/:name/download', { preHandler: [requirePermission('setting:write'), requireAdmin()] }, async (req, reply) => {
    const { name } = req.params as { name: string };
    let full: string;
    try {
      full = resolveBackupFile(name);
    } catch (err) {
      throw notFound(errMessage(err));
    }
    await writeAudit(req, { action: 'BACKUP_DOWNLOAD', targetType: 'Backup', targetId: name });
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${name}"`);
    // 必须报 Content-Length：不报就是 chunked，浏览器算不出进度，
    // 几十 MB 的备份传完之前界面像死掉一样（前端 fetch 还要整份吸进内存）
    reply.header('Content-Length', fs.statSync(full).size);
    return reply.send(fs.createReadStream(full));
  });

  app.delete('/backups/:name', { preHandler: [requirePermission('setting:write'), requireAdmin()] }, async (req) => {
    const { name } = req.params as { name: string };
    try {
      deleteBackup(name);
    } catch (err) {
      throw notFound(errMessage(err));
    }
    await writeAudit(req, { action: 'BACKUP_DELETE', targetType: 'Backup', targetId: name });
    return { ok: true };
  });

  // ---------------------------------------------------------------- 界面偏好（服务端一份）

  /**
   * 读：**登录即可**。打标签、入库页每个人都要读它 —— 要求 `setting:write` 会让仓管
   * 连"当前是什么设置"都看不到，而那是决定他手上那张标签长什么样的东西。
   */
  app.get('/ui-settings', async (req, reply) => {
    // 必须走 resolveUser：`req.user` 不是全局钩子填的，而是各 preHandler 现解析的
    //（会话令牌只在库里存 SHA-256，解析顺带做滑动续期）。
    // 直接 `currentUser(req)` 的实测后果是**任何登录用户都拿到 401**（第一版就这样）。
    if (!(await resolveUser(req, reply))) throw unauthorized();
    return getUiSettings();
  });

  /**
   * 写：管理员 / 主管（`setting:write`）。全局一份 —— 改一次所有电脑一致，
   * 这正是"换机使用体验不丢"的语义；代价是仓管自己改不了（2026-12-22 他定的取舍）。
   * 局部更新（只写传上来的键），所以两个人同时改不同开关不会互相抹掉。
   */
  app.post('/ui-settings', { preHandler: requirePermission('setting:write') }, async (req) => {
    const body = parse(uiSettingsSchema, req.body);
    const before = await getUiSettings();
    const after = await saveUiSettings(body);
    await writeAudit(req, {
      action: 'UI_SETTINGS_UPDATE',
      targetType: 'System',
      detail: { changed: Object.keys(body), before, after },
    });
    return after;
  });

  // ---------------------------------------------------------------- 开机自启

  app.get('/autostart', { preHandler: requirePermission('setting:write') }, async () => getAutostartStatus());

  /** 系统体检报告（例行维护的最近一次结果） */
  app.get('/health-report', { preHandler: requirePermission('setting:write') }, async () => {
    const health = await readHealth();
    return { version: APP_VERSION, startedAt: new Date(STARTED_AT).toISOString(), uptimeMin: Math.round((Date.now() - STARTED_AT) / 60000), health };
  });

  // 开关机自启：改的是本机 Windows 启动文件夹，属于本机运维操作。
  // 网页端只读展示状态、不提供开关；这里也只接受本机回环调用（托盘/本机脚本走这条），
  // 远程从别的电脑点会直接被拒，避免误改服务器启动项。
  app.post('/autostart', { preHandler: requirePermission('setting:write') }, async (req, reply) => {
    if (!localEndpointAllowed(req)) {
      return reply.code(403).send({ message: '开机自动启动请在服务器本机的托盘图标上操作' });
    }
    const body = parse(z.object({ enable: z.boolean() }), req.body);
    const status = await setAutostart(body.enable);
    await writeAudit(req, {
      action: body.enable ? 'AUTOSTART_ENABLE' : 'AUTOSTART_DISABLE',
      targetType: 'System',
      detail: { taskName: status.taskName, enabled: status.enabled },
    });
    return status;
  });
}
