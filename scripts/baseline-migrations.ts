/**
 * 给"已经在跑的老库"补上迁移历史（基线化 baseline）。
 *
 * 背景：本项目一直用 `prisma db push`，历史库里从来没有 `_prisma_migrations` 表。
 * 现在 `prisma/migrations/…_init/` 有了基线 SQL，但老库必须先被标记成"这条已经应用过了"，
 * 否则 `migrate deploy` 会去重跑建表语句，直接撞 `table already exists`。
 *
 * 这个脚本只做两件事：建历史表 + 插一行"已应用"记录。**不动任何业务数据。**
 *
 * 用法（务必先停服务、先备份）：
 *   npm run db:backup
 *   npm run db:baseline
 *   npm run db:migrate        # 之后应输出 "database schema is up to date"
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/server/db.js';
import { ROOT_DIR } from '../src/server/env.js';

const MIGRATIONS_DIR = path.join(ROOT_DIR, 'prisma', 'migrations');

const dirs = fs
  .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^\d{14}_/.test(d.name))
  .map((d) => d.name)
  .sort();

if (!dirs.length) {
  console.error('prisma/migrations 下没有找到任何迁移目录，先把基线生成出来。');
  process.exit(1);
}

async function main() {
  const tables = (await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
  )) as { name: string }[];

  // 空库不需要基线：直接 migrate deploy 就会自己建表
  if (!tables.some((t) => t.name === 'User')) {
    console.log('这个库看起来是空的（没有 User 表）—— 不需要基线，直接跑 npm run db:migrate 即可。');
    return;
  }

  await prisma.$executeRawUnsafe(`
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "checksum" TEXT NOT NULL,
    "finished_at" DATETIME,
    "migration_name" TEXT NOT NULL,
    "logs" TEXT,
    "rolled_back_at" DATETIME,
    "started_at" DATETIME NOT NULL DEFAULT (current_timestamp),
    "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
);`);

  let inserted = 0;
  for (const name of dirs) {
    const file = path.join(MIGRATIONS_DIR, name, 'migration.sql');
    if (!fs.existsSync(file)) {
      console.error(`迁移 ${name} 缺 migration.sql，中止。`);
      process.exit(1);
    }
    const checksum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const already = (await prisma.$queryRawUnsafe(
      `SELECT id FROM "_prisma_migrations" WHERE migration_name = ?`,
      name,
    )) as unknown[];
    if (already.length) {
      console.log(`  跳过（已有记录）：${name}`);
      continue;
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
       VALUES (?, ?, ?, ?, 1)`,
      crypto.randomUUID(),
      checksum,
      Date.now(),
      name,
    );
    inserted += 1;
    console.log(`  已标记为应用：${name}`);
  }

  console.log(`\n基线化完成（新标记 ${inserted} 条）。`);
  console.log('下一步核对：npm run prisma -- migrate status 应该报告结构已是最新。');
}

try {
  await main();
} finally {
  await prisma.$disconnect();
}
