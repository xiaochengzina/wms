import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { z } from 'zod';
import { badRequest, forbidden, localEndpointAllowed, notFound, parse, payloadTooLarge, unauthorized } from '../lib/http.ts';
import { currentUser, requireLogin, requirePermission, verifyPassword } from '../lib/auth.ts';
import { prisma } from '../db.ts';
import { writeAudit } from '../lib/audit.ts';
import {
  MAX_UPLOAD_BYTES,
  applyRestoreAndRestart,
  newUploadTarget,
  prepareRestore,
  RESTORE_PHRASE,
  sweepUploads,
  writeUploadMeta,
} from '../services/restore.ts';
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
 */
const STARTED_AT = Date.now();

/**
 * 原始文件名走 header，而 header 值是字节串 —— 中文文件名必须由前端先
 * `encodeURIComponent`，这里再解回来；解不动就当没给（后面会因为不是 .db 被拒）。
 */
function decodeFileName(value: string | string[] | undefined): string {
  const rawValue = Array.isArray(value) ? value[0] : value;
  if (!rawValue) return '';
  try {
    return decodeURIComponent(rawValue).slice(0, 120);
  } catch {
    return String(rawValue).slice(0, 120);
  }
}

export default async function systemRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- 恢复

  /**
   * 上传一份备份文件到临时区，返回 `uploadId`（真正的恢复由 /backups/restore 完成）。
   *
   * 为什么单独一步、为什么不塞进 JSON：恢复的四道闸要求逐字输入中文口令，
   * 而口令不能放 URL（访问日志会把整条 url 记下来），也不适合放 header
   * （header 值必须是字节串，中文还得自己编码）。所以把"传大文件"和"下口令"
   * 拆成两次调用，各自的形状都干净。
   *
   * 解析器**故意不传 parseAs**：那样 Fastify 会把原始 stream 直接交给这里，
   * 跳过 rawBody 与 bodyLimit —— 内存占用与文件多大无关，代价是上限必须自己数着管。
   */
  app.addContentTypeParser('application/octet-stream', (req, raw, done) => {
    // 扩展名与角色都由上面的 preParsing 管，这里不再重复判一遍：
    // 两层同样的检查意味着内层那句提示永远说不出口（上一轮就是这么把诚实提示做成死代码的）
    const name = decodeFileName(req.headers['x-file-name']);
    const { file, uploadId } = newUploadTarget();
    const ws = fs.createWriteStream(file);
    let received = 0;
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      ws.destroy();
      fs.rmSync(file, { force: true });
      done(err instanceof Error ? err : new Error(String(err)), undefined);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      writeUploadMeta(file, { name, size: received });
      done(null, { uploadId, name, size: received });
    };

    raw.on('data', (chunk: Buffer) => {
      received += chunk.length;
      // 超限立刻断流：继续收下去只会把磁盘写满，而且对方已经不可能拿到成功的响应
      // 兜底：分块传输没有 Content-Length 时只能边收边数。此时客户端还在写，
      // 响应能不能送达不看运气——所以带 Content-Length 的正常路径在上面就拒了。
      if (received > MAX_UPLOAD_BYTES) {
        raw.destroy();
        fail(payloadTooLarge(`上传的备份超过 ${(MAX_UPLOAD_BYTES / 1048576).toFixed(0)}MB 上限，已丢弃`));
      }
    });
    raw.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', succeed);
    raw.pipe(ws);
  });

  app.post(
    '/backups/upload',
    {
      preHandler: requirePermission('setting:write'),
      /**
       * 角色与扩展名必须在**落盘之前**查。
       *
       * `preHandler` 跑在 body 解析之后，而解析器就是"边收边写盘"——把 ADMIN 判断放在
       * preHandler 里，主管（有 setting:write 但没恢复权）照样能把文件写进 data/，
       * 只是最后恢复不了。那等于给一个低权限账号开了往服务器落文件的口子。
       * `preParsing` 在解析之前跑，才是这道闸该待的位置。
       */
      preParsing: async (req) => {
        // 会话解析本来在 preHandler（requirePermission）里，而那时 body 已经在落盘了。
        // 所以这里显式走一遍同一个 requireLogin —— 用它而不是自己查 session，
        // 免得复制出一套语义略不同的判断（过期、停用、清 session 那些细节都在里面）。
        await requireLogin(req);
        if (req.user?.role !== 'ADMIN') throw forbidden('上传备份只能由管理员账号执行');
        const name = decodeFileName(req.headers['x-file-name']);
        if (!/\.db$/i.test(name)) throw badRequest('只能上传 .db 备份文件');
        // 先按声明的长度拒掉。只靠"边收边数、超了就断流"是不够的：客户端还在往上写
        // 的时候把连接掐了，浏览器读不到响应，用户看到的又是一句 Failed to fetch
        // —— 那正是这条改动要修的症状。浏览器发 File body 一定会带 Content-Length。
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
          throw payloadTooLarge(
            `要上传的备份有 ${(declared / 1048576).toFixed(0)}MB，超过 ${(MAX_UPLOAD_BYTES / 1048576).toFixed(0)}MB 上限，请求未处理`,
          );
        }
      },
    },
    async (req, reply) => {
      sweepUploads();
      const body = req.body as { uploadId?: string; name?: string; size?: number } | undefined;
      if (!body?.uploadId) throw badRequest('上传内容为空，请确认以 application/octet-stream 发送文件本体');
      await writeAudit(req, {
        action: 'BACKUP_UPLOAD',
        targetType: 'Backup',
        targetId: body.uploadId,
        detail: { name: body.name, size: body.size },
      });
      reply.header('Content-Type', 'application/json');
      return { ok: true, uploadId: body.uploadId, name: body.name, size: body.size };
    },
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
    // 必须报 Content-Length：不报就是 chunked，浏览器算不出进度，
    // 几十 MB 的备份传完之前界面像死掉一样（前端 fetch 还要整份吸进内存）
    reply.header('Content-Length', fs.statSync(full).size);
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
