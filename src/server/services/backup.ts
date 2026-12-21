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
  /** 上一次启动时看到的程序版本（见 snapshotIfVersionChanged） */
  lastVersion: 'app.lastVersion',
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
  /** 头部不是 `SQLite format 3`，或小到不可能是任何库 —— 列表里必须说出来，别让它冒充"最近备份" */
  corrupt: boolean;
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

/**
 * 只看文件头判断"这份备份至少像个数据库"。
 *
 * 为什么列表要做这件事（审查 P1-27）：备份是唯一的兜底，而"最新那份其实打不开"
 * 这件事以前**只有到出事那天才会知道**。名字、大小、mtime 三项都正常不代表内容可用
 * （写一半被断电、磁盘满、被人挪动过都会留下这种文件）。
 * 这里不做 `PRAGMA quick_check`（那要打开库、成本高，且下载/恢复路径本来就会验），
 * 只做一次 16 字节的头读取 —— 便宜到可以在列表里对每一份都做。
 */
function looksLikeSqlite(full: string, size: number): boolean {
  if (size < 4096) return false; // 空库也有 4096 字节的页头
  let fd: number | null = null;
  try {
    const buf = Buffer.alloc(16);
    fd = fs.openSync(full, 'r');
    const read = fs.readSync(fd, buf, 0, 16, 0);
    if (read < 16) return false;
    return buf.subarray(0, 15).toString('utf8') === 'SQLite format 3';
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** 列出已有备份，按时间从新到旧 */
export function listBackups(): BackupFile[] {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => FILE_PATTERN.test(f))
    .map((f) => {
      const full = path.join(BACKUP_DIR, f);
      const st = fs.statSync(full);
      return { name: f, size: st.size, mtime: st.mtime.toISOString(), corrupt: !looksLikeSqlite(full, st.size) };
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
export async function createBackup(reason: 'manual' | 'auto' | 'version' | 'before-migrate' = 'manual') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const now = new Date();
  const name0 = `wms-${stamp(now)}.db`;
  let target = path.join(BACKUP_DIR, name0);
  let name = name0;
  // 同一秒内重复点「立即备份」是可预期的用户行为，不是系统故障。
  // 原来这里抛裸 Error（没有 statusCode）→ 被全局兜底翻译成 **500「服务器内部错误」**，
  // 而 `restore.ts` 还要靠正则匹配这句中文来决定要不要等一秒重试——
  // 一个错误同时背着"给用户看"和"给代码判断"两个职责，改文案就会悄悄弄坏恢复流程。
  // 现在给它专门的 409 语义，恢复侧改用显式的 `code` 判断。
  if (fs.existsSync(target)) {
    // 手工连点撞同一秒：给 409 是对的（用户就该知道"刚才那下已经备过了"）。
    // 但**自动/版本备份**没有人在等回答，撞名只可能是时钟或同一秒内的两次触发 ——
    // 这时候抛错等于"这一份备份没了"，所以让它自己往后让一秒（审查 P2-22）。
    if (reason === 'manual') {
      throw new AppError('同一秒内已经备份过一次，请等一秒再试', 409, 'BACKUP_TOO_FAST');
    }
    let moved = 0;
    let alt = target;
    while (fs.existsSync(alt) && moved < 120) {
      moved += 1;
      alt = path.join(BACKUP_DIR, `wms-${stamp(new Date(now.getTime() + moved * 1000))}.db`);
    }
    if (fs.existsSync(alt)) {
      throw new AppError('备份文件名连续 120 秒都已被占用，放弃本次自动备份', 500, 'BACKUP_NAME_CLASH');
    }
    // 返回体里的 name 必须是**真正写出来那一份**的名字。
    // 第一版只改了 target、没改 name，于是返回 `wms-…005923.db` 而文件其实落在下一秒那个名字上
    // —— 界面点「立即备份」会报一个不存在的文件名（自己写坏的，复验时才抓到）
    target = alt;
    name = path.basename(alt);
  }

  // VACUUM INTO 生成的是事务一致的快照，服务运行中调用也安全。
  // 用绑定参数而不是拼字符串（实测 SQLite 支持 `VACUUM INTO ?`）：
  // 路径虽然来自配置和时间戳、拼不出注入，但"把值拼进 SQL 文本"这个形状本身
  // 就是会被照抄到别处的东西，而别处的输入未必这么干净。
  try {
    await prisma.$executeRaw`VACUUM INTO ${target.replace(/\\/g, '/')}`;
  } catch (err) {
    // **必须清掉半成品**（审查 P1-27）。`VACUUM INTO` 抛错最典型的成因是磁盘满，
    // 而它已经按目标路径建了一个不完整的 .db。这个残文件完全符合 `FILE_PATTERN`，
    // `listBackups` 又只看名字/大小/mtime —— 于是备份列表里"最新那份很新"却根本打不开，
    // 而按名字倒序切 keep 份时还会把一份**真备份**挤出保留名单。
    // 表现恰好落在最需要备份的时候：出事那天才发现最近三份都是空的。
    fs.rmSync(target, { force: true });
    throw err;
  }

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

/**
 * 程序版本变了就先给当前库留一份备份 —— 启动阶段调用，返回要说给用户看的一句话（没变化返回 null）。
 *
 * 为什么这件事必须有个承担者：覆盖安装（setup.exe 或绿色包解压）只保证**不动 `data/`**，
 * 它不会在动手之前保护现场；而自动备份是按天调度的，撞上"新代码把旧库写坏了"的时候，
 * 最近的一份可能是昨天的。以前这一层由小包升级器做（换文件之前留 `pre-*.db` 快照），
 * 那个功能因为"更新不是常做的事"被移除，**但它的职责不能跟着一起删**。
 *
 * 两个刻意的选择：
 *   - 第一次安装（没有记录）不备份：那是一份刚建好的空库，备份它只是占一个保留名额。
 *   - 备份失败时**不记下新版本**：记下就等于"这件事以后不会再提醒"，
 *     而备份失败恰恰是最需要一直提醒的事。所以失败路径每次启动都会再说一遍。
 *
 * 写 `app.lastVersion` 走的是裸 prisma 而不是写队列 —— 和 `selfCheck()` 那条数据库探针同一个理由：
 * 这一步跑在 `listen()` 之前，不可能有并发写，排进队列只是把它送进
 * "看门狗超时 → 自杀 → 启动中止"的射程（崩溃自愈自检把上界压到 1 毫秒时就会撞上）。
 */
export async function snapshotIfVersionChanged(current: string): Promise<string | null> {
  const seen = await readSetting(KEY.lastVersion);
  if (seen === null) {
    // 写队列豁免：这一步跑在 `listen()` 之前，没有并发可言；排进队列就把它送进
    // "看门狗超时 → 自杀 → 启动中止"的射程（崩溃自愈自检把上界压到 1 毫秒时必然撞上）。
    // 与 `selfCheck()` 那条"库可写"探针同一个理由，理由也写在那儿。
    await prisma.appSetting.upsert({ where: { key: KEY.lastVersion }, create: { key: KEY.lastVersion, value: current }, update: { value: current } });
    return null;
  }
  if (seen === current) return null;
  try {
    const b = await createBackup('version');
    // 写队列豁免：同上，而且这里更窄 —— 只有"版本真的变了"那一次会写（发版后第一次启动），
    // 那一刻服务还没开始接请求，不存在和谁抢写锁
    await prisma.appSetting.upsert({ where: { key: KEY.lastVersion }, create: { key: KEY.lastVersion, value: current }, update: { value: current } });
    return `程序版本从 ${seen} 变成 ${current}，已自动备份 ${b.name}（${(b.size / 1024 / 1024).toFixed(1)} MB）`;
  } catch (err) {
    return `程序版本从 ${seen} 变成 ${current}，但自动备份没成功（${errMessage(err)}）—— `
      + '请立刻手工点一次「立即备份」；在拿到备份之前，这句话每次启动都会再说一遍';
  }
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
      const delta = Date.now() - last;
      // 时钟被往回拨（NTP 纠正、手动改日期、虚拟机恢复）时 `delta` 会是负数，
      // 按原来的写法"没到期"—— 于是自动备份**从此再也不跑**，而且一句提示都没有。
      // 回拨超过一个备份周期就当作已到期，并留下警告让人知道发生了什么（审查 P2-22）。
      if (delta < -s.intervalHours * 3_600_000) {
        console.warn(`[backup] ⚠️ 系统时钟比上次备份时间还早 ${Math.round(-delta / 3_600_000)} 小时`
          + '（时钟被回拨过？），本次按到期处理，避免自动备份从此静默停摆');
      } else if (delta < s.intervalHours * 3_600_000) {
        return;
      }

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
