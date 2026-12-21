/**
 * 数据库备份。
 * 用 SQLite 的 VACUUM INTO 生成一致性快照（服务运行中也能安全备份，
 * 直接复制 .db 文件在 WAL 模式下可能拿到不一致的数据）。
 *
 * 运行：npm run db:backup
 */
import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbFile } from './lib/paths.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 备份目录与服务侧 backup.ts 同口径：WMS_BACKUP_DIR 优先，否则 <ROOT>/backups。
// 两边不一致的话，CLI 备到 A 盘、服务端备到 B 盘，出事了在备份列表里找不到对方那份。
const BACKUP_DIR = (() => {
  const raw = process.env.WMS_BACKUP_DIR;
  if (!raw) return path.join(ROOT, 'backups');
  const dir = path.resolve(raw);
  if (dir === ROOT || dir === path.dirname(ROOT)) {
    console.warn(`[backup] WMS_BACKUP_DIR=${raw} 会覆盖项目根，忽略，按默认 backups\\ 处理`);
    return path.join(ROOT, 'backups');
  }
  return dir;
})();
const KEEP = 30;

// 库位置与服务侧 env.ts 同口径，且**只住在 `lib/paths.mjs` 的 `dbFile()` 一份**：
// 原来这里写死 ROOT/data/wms.db，用 WMS_DB_FILE 指到别处的部署，CLI 备份和服务端备份
// 会不是同一个库 —— 备了一份空库还以为备了全部。2026-12-21 审查 P1-28 发现
// `db-maint.mjs` 的"重置数据"当年漏了同一件事，于是把口径收成一个函数。
const DB = dbFile();
process.env.DATABASE_URL = `file:${DB.replace(/\\/g, '/')}`;

fs.mkdirSync(BACKUP_DIR, { recursive: true });

const now = new Date();
const p = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
const target = path.join(BACKUP_DIR, `wms-${stamp}.db`);

const prisma = new PrismaClient();
try {
  await prisma.$executeRawUnsafe(`VACUUM INTO '${target.replace(/\\/g, '/')}'`);

  // 与服务端 backup.ts 同样：写完立刻验快照。只 stat 一下大小就报"备份成功"，
  // 等于把备份的价值留到出事那天去验证。
  const check = new PrismaClient({ datasources: { db: { url: `file:${target.replace(/\\/g, '/')}` } } });
  try {
    const rows = await check.$queryRawUnsafe('PRAGMA quick_check;');
    const verdict = String(Object.values(rows[0] ?? {})[0] ?? '');
    if (verdict !== 'ok') {
      fs.rmSync(target, { force: true });
      throw new Error(`快照自检未通过，已删除这份备份：${verdict.slice(0, 300)}`);
    }
  } finally {
    await check.$disconnect().catch(() => undefined);
  }

  const size = (fs.statSync(target).size / 1024).toFixed(0);
  console.log(`备份完成（快照已 quick_check 通过）：${target}（${size} KB）`);

  // 只保留最近 30 份。筛选口径与服务端 backup.ts 的 FILE_PATTERN 一致：
  // 只轮转系统自己生成的 wms-YYYYMMDD-HHMMSS.db。原来用 startsWith('wms-')，
  // 手工改名留下的 wms-keep-2026.db 这种会被当成"最旧的一份"悄悄删掉 —— 丢的是唯一存档。
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => /^wms-\d{8}-\d{6}\.db$/.test(f))
    .sort();
  const excess = files.slice(0, Math.max(0, files.length - KEEP));
  for (const f of excess) {
    fs.unlinkSync(path.join(BACKUP_DIR, f));
    console.log(`已清理旧备份：${f}`);
  }
  console.log(`当前保留 ${Math.min(files.length, KEEP)} 份备份。`);
} catch (err) {
  console.error('备份失败：', err.message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
