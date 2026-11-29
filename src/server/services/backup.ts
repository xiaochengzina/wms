import fs from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../db.ts';
import { ROOT_DIR } from '../env.ts';
import { withWriteQueue } from './writeQueue.ts';
import { AppError, errMessage } from '../lib/http.ts';

/**
 * 数据库自动备份。
 *
 * 用 SQLite 的 VACUUM INTO 生成一致性快照 —— 服务运行中也能安全备份，
 * 直接复制 .db 文件在 WAL 模式下可能拿到不完整的数据。
 *
 * 设置存在 AppSetting 表里，重启不丢。
 */

/**
 * 备份目录。默认 `<项目>/backups`，可以用 `WMS_BACKUP_DIR` 指到别的盘。
 *
 * 为什么要能改：备份和数据库放同一块盘，盘坏了一起没 —— 这是运维迟早要做的事，
 * 不该靠"手动改代码"。另外自检也用它把临时实例的备份写到自己的临时目录里，
 * 不再往仓库 `backups/` 堆真实备份文件（以前每跑一次接口回归就多几份）。
 *
 * 注意：Windows 托盘的「打开备份目录」和卸载提示走的是默认路径，
 * 设了这个变量就得自己去那个目录找（见 README「数据备份」）。
 */
export const BACKUP_DIR = (() => {
  const raw = process.env.WMS_BACKUP_DIR;
  if (!raw) return path.join(ROOT_DIR, 'backups');
  const dir = path.resolve(raw);
  if (dir === ROOT_DIR || dir === path.dirname(ROOT_DIR)) {
    console.warn(`[backup] WMS_BACKUP_DIR=${raw} 会覆盖项目根，忽略，按默认 backups\\ 处理`);
    return path.join(ROOT_DIR, 'backups');
  }
  return dir;
})();
const FILE_PATTERN = /^wms-\d{8}-\d{6}\.db$/;

/**
 * 快照写完立刻验一遍。
 *
 * 备份的唯一价值是"出事那天打得开"，而坏快照平时看不出任何问题 ——
 * 只 stat 一下文件大小，等于把"备份成功"当成了一句自我安慰。
 * quick_check 比 integrity_check 快（不逐一校验索引 B 树），对这个量级是毫秒级。
 * 验不过就删掉这份快照并报错：宁可让运维看到"备份失败"，也不能留一份假的安心。
 */
/** 打开一个 SQLite 文件跑 PRAGMA quick_check；不合法就抛错。恢复上传的文件也用它把关。 */
export async function verifySnapshot(file: string): Promise<void> {
  const probe = new PrismaClient({
    datasources: { db: { url: `file:${file.replace(/\\/g, '/')}` } },
  });
  try {
    const rows: Record<string, string>[] = await probe.$queryRawUnsafe('PRAGMA quick_check;');
    const verdict = String(Object.values(rows[0] ?? {})[0] ?? '');
    if (verdict !== 'ok') {
      throw new Error(`备份快照自检未通过：${verdict.slice(0, 300)}`);
    }
  } finally {
    await probe.$disconnect().catch(() => undefined);
  }
}

const KEY = {
  enabled: 'backup.enabled',
  interval: 'backup.intervalHours',
  keep: 'backup.keep',
  lastRun: 'backup.lastRunAt',
};

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  keep: number;
  lastRunAt: string | null;
}

export interface BackupFile {
  name: string;
  size: number;
  mtime: string;
}

async function readSetting(key: string): Promise<string | null> {
  const row = await prisma.appSetting.findUnique({ where: { key } });
  return row?.value ?? null;
}

async function writeSetting(key: string, value: string): Promise<void> {
  await withWriteQueue(() => prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } }));
}

export async function getBackupSettings(): Promise<BackupSettings> {
  const [enabled, interval, keep, lastRun] = await Promise.all([
    readSetting(KEY.enabled),
    readSetting(KEY.interval),
    readSetting(KEY.keep),
    readSetting(KEY.lastRun),
  ]);
  return {
    enabled: enabled === '1',
    intervalHours: Number(interval ?? 24) || 24,
    keep: Number(keep ?? 30) || 30,
    lastRunAt: lastRun,
  };
}

export async function saveBackupSettings(input: Partial<BackupSettings>): Promise<BackupSettings> {
  if (typeof input.enabled === 'boolean') await writeSetting(KEY.enabled, input.enabled ? '1' : '0');
  if (typeof input.intervalHours === 'number') {
    await writeSetting(KEY.interval, String(Math.min(720, Math.max(1, Math.round(input.intervalHours)))));
  }
  if (typeof input.keep === 'number') {
    await writeSetting(KEY.keep, String(Math.min(365, Math.max(1, Math.round(input.keep)))));
  }
  return getBackupSettings();
}

/** 列出已有备份，按时间从新到旧 */
export function listBackups(): BackupFile[] {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => FILE_PATTERN.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      return { name: f, size: st.size, mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** 校验文件名，防止路径穿越 */
export function resolveBackupFile(name: string): string {
  if (!FILE_PATTERN.test(name)) throw new Error('备份文件名不合法');
  const full = path.join(BACKUP_DIR, name);
  if (!full.startsWith(BACKUP_DIR)) throw new Error('备份文件名不合法');
  if (!fs.existsSync(full)) throw new Error('备份文件不存在');
  return full;
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 立刻生成一份备份，并按保留份数清理旧的 */
export async function createBackup(reason: 'manual' | 'auto' = 'manual') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const now = new Date();
  const name = `wms-${stamp(now)}.db`;
  const target = path.join(BACKUP_DIR, name);
  // 同一秒内重复点「立即备份」是可预期的用户行为，不是系统故障。
  // 原来这里抛裸 Error（没有 statusCode）→ 被全局兜底翻译成 **500「服务器内部错误」**，
  // 而 `restore.ts` 还要靠正则匹配这句中文来决定要不要等一秒重试——
  // 一个错误同时背着"给用户看"和"给代码判断"两个职责，改文案就会悄悄弄坏恢复流程。
  // 现在给它专门的 409 语义，恢复侧改用显式的 `code` 判断。
  if (fs.existsSync(target)) {
    throw new AppError('同一秒内已经备份过一次，请等一秒再试', 409, 'BACKUP_TOO_FAST');
  }

  // VACUUM INTO 生成的是事务一致的快照，服务运行中调用也安全。
  // 用绑定参数而不是拼字符串（实测 SQLite 支持 `VACUUM INTO ?`）：
  // 路径虽然来自配置和时间戳、拼不出注入，但"把值拼进 SQL 文本"这个形状本身
  // 就是会被照抄到别处的东西，而别处的输入未必这么干净。
  await prisma.$executeRaw`VACUUM INTO ${target.replace(/\\/g, '/')}`;

  try {
    await verifySnapshot(target);
  } catch (err) {
    // 验不过的快照留着只会占保留名额、还会被误当成"最近备份成功"
    fs.rmSync(target, { force: true });
    throw err;
  }

  const size = fs.statSync(target).size;
  await writeSetting(KEY.lastRun, now.toISOString());

  // 只保留最近 N 份
  const { keep } = await getBackupSettings();
  const files = listBackups();
  const removed: string[] = [];
  for (const f of files.slice(keep)) {
    try {
      fs.unlinkSync(path.join(BACKUP_DIR, f.name));
      removed.push(f.name);
    } catch {
      // 删不掉就算了，不影响本次备份
    }
  }

  return { name, size, at: now.toISOString(), reason, removed };
}

export function deleteBackup(name: string): void {
  fs.unlinkSync(resolveBackupFile(name));
}

// ------------------------------------------------------------------ 定时器

let timer: NodeJS.Timeout | null = null;

/** 启动后台检查：每分钟看一眼该不该备份 */
export function startBackupScheduler(): void {
  if (timer) return;

  const tick = async () => {
    try {
      const s = await getBackupSettings();
      if (!s.enabled) return;

      const last = s.lastRunAt ? new Date(s.lastRunAt).getTime() : 0;
      const due = Date.now() - last >= s.intervalHours * 3_600_000;
      if (!due) return;

      const r = await createBackup('auto');
      console.log(`[backup] 自动备份完成：${r.name}（${Math.round(r.size / 1024)} KB）`);
    } catch (err) {
      console.error('[backup] 自动备份失败：', errMessage(err));
    }
  };

  timer = setInterval(tick, 60_000);
  timer.unref?.();
  // 启动 30 秒后先查一次（服务可能是开机刚起来）
  setTimeout(tick, 30_000).unref?.();
  console.log('[backup] 自动备份检查已启动（每分钟检查一次）');
}
