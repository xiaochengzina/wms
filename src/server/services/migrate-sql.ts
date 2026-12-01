/**
 * 在没有 Prisma CLI 的部署上执行待跑的迁移。
 *
 * 为什么必须自己跑：发布包按精简依赖打包，`prisma` CLI 与 schema engine 都被剪掉了
 * （`scripts/package.mjs` 的 PRUNE 清单），所以现场既跑不了 `npm run db:migrate`，
 * 也不该指望用户去开发机上补。
 *
 * 2026-12-01 小包升级器移除之后，**这里是发布路径上唯一能执行完整迁移 SQL 的地方**，
 * 消费者是 `scripts/sync-schema.mjs`（「更新数据库结构.bat / .sh」）。
 * 文件名从 `upgrade-migrate.ts` 改成这个：它不属于升级功能，它属于"结构怎么跟上代码"，
 * 而这件事在移除之后反而更重要 —— 留着 "upgrade" 这个名字，下一个人会以为它跟着一起没用了。
 *
 * 三条口径写在下面，都是有意选择，不是"先这么写着"：
 *
 * 1. **不套事务**，每条语句各自自动提交。
 *    Prisma 生成的 RedefineTables 形状带 `PRAGMA foreign_keys=OFF` / `defer_foreign_keys=ON`，
 *    而 SQLite **在事务里会忽略这两条 PRAGMA** —— 套上事务反而会让"建新表→删旧表→改名"
 *    在的外键约束下当场失败。不套事务和现在「更新数据库结构.bat」(`sync-schema.mjs`) 的行为一致。
 *    中间断掉的后果由调用方兜：`sync-schema.mjs` 动手之前先 `VACUUM INTO` 备份一份库，失败就整体不往下走。
 *
 * 2. **按引号/注释切分**，不是简单 `split(';')`。
 *    迁移 SQL 里有中文注释、`DEFAULT 'IN_STOCK'` 这样的字符串、以及 `'LEGACY:' || "id"` 这种
 *    混用单双引号的表达式；`split(';')` 早晚会切坏一条然后把半截 DDL 送进库里。
 *    遇到看不懂的东西（未闭合的引号/注释、触发器体）一律**报错拒绝**，不猜。
 *
 * 3. **执行完照 Prisma 的形状登记** `_prisma_migrations`（checksum 用 SQL 文件的 sha256）。
 *    不登记就是"跑过了但历史里没有"，下一次 `db:migrate` 会重跑同一条 CREATE TABLE 撞车 ——
 *    这正是 AGENTS.md 里 `db push` 那个雷的另一种写法。
 *    表结构与 `scripts/baseline-migrations.ts` 完全一致，两处必须一样，否则
 *    `migrate deploy` 会认为历史损坏。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.ts';

// 抽「这条迁移应该留下什么」是纯逻辑，住在 src/shared/migration-artifacts.ts（那边能被单测直接打）
export { expectedArtifacts, type MigrationArtifacts } from '../../shared/migration-artifacts.ts';

/**
 * `prisma/migrations/<时间戳>_<名字>/migration.sql` 的目录名，升序。
 *
 * 为什么住在这儿而不是"打包那份清单"里：`sync-schema.mjs` 要知道"哪些迁移还没跑"，
 * 而判断"什么算一条迁移"（目录里必须有 migration.sql）必须和发版时写进清单的那份**同一个实现**。
 * 两边各写一遍就会出现"清单认为有 10 条、现场只跑 9 条"那种分叉 ——
 * 原来它住在 `upgrade-package.ts`，那个文件随小包升级一起删了，就搬到这里来。
 */
export function listMigrations(prismaDir: string): string[] {
  const dir = path.join(prismaDir, 'migrations');
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'migration.sql')))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** 建历史表 —— 语句与 `scripts/baseline-migrations.ts` 逐字一致 */
const ENSURE_TABLE = `
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "checksum" TEXT NOT NULL,
    "finished_at" DATETIME,
    "migration_name" TEXT NOT NULL,
    "logs" TEXT,
    "rolled_back_at" DATETIME,
    "started_at" DATETIME NOT NULL DEFAULT (current_timestamp),
    "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
);`;

/**
 * 按顶层 `;` 切分 SQL。字符串、标识符引号、`--` 行注释、`/* *\/` 块注释里的分号不算分隔符。
 *
 * 看不懂就抛：未闭合的引号或注释意味着后面的内容都不可信，而"尽量切一切"的结果是
 * 半截 DDL 进库 —— 那种现场看不出是切分问题，只报一个语法错误。
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  let i = 0;
  const flush = () => {
    const t = cur.trim();
    if (t) out.push(t);
    cur = '';
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false;
        cur += ch;
      }
      i++;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i += 2;
        cur += ' ';
        continue;
      }
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote) {
          cur += ch + next;
          i += 2;
          continue;
        }
        quote = null;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      lineComment = true;
      i += 2;
      cur += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ';') {
      flush();
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (quote !== null) throw new Error('迁移 SQL 里有未闭合的引号，无法安全切分');
  if (blockComment) throw new Error('迁移 SQL 里有未闭合的块注释，无法安全切分');
  flush();
  // 触发器/存储过程体里带自己的分号（BEGIN ... END;），切分器会把它们切碎。
  // 本项目的迁移从来不需要这些对象，撞上就拒绝，而不是"尽力而为"把一个对象切成三条。
  for (const s of out) {
    if (/^\s*CREATE\s+(TRIGGER|PROCEDURE)\b/i.test(s)) {
      throw new Error(`迁移 SQL 里有触发器/存储过程，这个执行器会把它切碎，请人工执行：${s.slice(0, 60)}…`);
    }
  }
  return out;
}

export interface AppliedMigration {
  name: string;
  statements: number;
}

/** `_prisma_migrations` 这张表在不在。不在 = 这台机器的库从没登记过迁移（早期 db push 建的） */
export async function historyTableExists(): Promise<boolean> {
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='_prisma_migrations'`,
  )) as unknown[];
  return rows.length > 0;
}

/** 已登记的迁移名（调用方先用 `historyTableExists()` 区分"没历史"和"查不出"） */
export async function appliedMigrationNames(): Promise<string[]> {
  const r = (await prisma.$queryRawUnsafe(
    `SELECT migration_name FROM "_prisma_migrations" ORDER BY migration_name`,
  )) as { migration_name: string }[];
  return r.map((x) => x.migration_name);
}

/**
 * 执行待跑迁移。任何一条失败都直接抛，**不做半成品修补** ——
 * 现场交给调用方：`sync-schema.mjs` 动手之前已经 `VACUUM INTO` 备份过一份库，
 * 半成品的恢复办法就是那份备份，而不是在这里猜着补几列。
 */
export async function runPendingMigrations(migrationsDir: string, pending: string[]): Promise<AppliedMigration[]> {
  if (!pending.length) return [];
  await prisma.$executeRawUnsafe(ENSURE_TABLE);
  const done: AppliedMigration[] = [];
  for (const name of [...pending].sort()) {
    if (!/^\d{14}_[\w-]+$/.test(name)) throw new Error(`迁移名形状不对：${name}`);
    const file = path.join(migrationsDir, name, 'migration.sql');
    if (!fs.existsSync(file)) throw new Error(`升级包声明了迁移 ${name}，但包里没有 prisma/migrations/${name}/migration.sql`);
    const sql = fs.readFileSync(file, 'utf8');
    const checksum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const statements = splitSqlStatements(sql);

    // 先记 started_at：万一进程被杀掉，历史里留一条"开始了没完成"，
    // 和 Prisma 自己的做法一致（`migrate resolve` 就是处理这种行的）
    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "applied_steps_count") VALUES (?, ?, ?, ?, 0)`,
      id,
      checksum,
      name,
      Date.now(),
    );
    let n = 0;
    for (const s of statements) {
      try {
        await prisma.$executeRawUnsafe(s);
      } catch (err) {
        throw new Error(`迁移 ${name} 的第 ${n + 1} 条语句失败：${(err as Error).message}\n  语句：${s.slice(0, 200)}`, { cause: err });
      }
      n++;
    }
    await prisma.$executeRawUnsafe(
      `UPDATE "_prisma_migrations" SET "finished_at" = ?, "applied_steps_count" = ? WHERE "id" = ?`,
      Date.now(),
      n,
      id,
    );
    done.push({ name, statements: n });
  }
  return done;
}
