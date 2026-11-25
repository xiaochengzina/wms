import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { z } from 'zod';
import { notFound, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import {
  BACKUP_DIR,
  createBackup,
  deleteBackup,
  getBackupSettings,
  listBackups,
  resolveBackupFile,
  saveBackupSettings,
} from '../services/backup.js';
import { getAutostartStatus, setAutostart } from '../services/autostart.js';
import { readHealth } from '../services/maintenance.js';
import { APP_VERSION } from '../version.js';

/**
 * 系统设置：自动备份 + 开机自启 + 体检报告。
 * 都是运维动作，权限收紧到 setting:write（管理员/主管）。
 */
const STARTED_AT = Date.now();

export default async function systemRoutes(app: FastifyInstance) {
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
    const ip = (req.ip ?? '').replace('::ffff:', '');
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
    if (!loopback) {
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
    } catch (err: any) {
      return reply.code(500).send({ message: `备份失败：${err?.message ?? err}` });
    }
  });

  app.get('/backups/:name/download', { preHandler: requirePermission('setting:write') }, async (req, reply) => {
    const { name } = req.params as { name: string };
    let full: string;
    try {
      full = resolveBackupFile(name);
    } catch (err: any) {
      throw notFound(err.message);
    }
    await writeAudit(req, { action: 'BACKUP_DOWNLOAD', targetType: 'Backup', targetId: name });
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(fs.createReadStream(full));
  });

  app.delete('/backups/:name', { preHandler: requirePermission('setting:write') }, async (req) => {
    const { name } = req.params as { name: string };
    try {
      deleteBackup(name);
    } catch (err: any) {
      throw notFound(err.message);
    }
    await writeAudit(req, { action: 'BACKUP_DELETE', targetType: 'Backup', targetId: name });
    return { ok: true };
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
    const ip = (req.ip ?? '').replace('::ffff:', '');
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
    if (!loopback) {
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
