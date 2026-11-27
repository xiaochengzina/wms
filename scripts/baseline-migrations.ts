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
import { prisma } from '../src/server/db.ts';
import { ROOT_DIR } from '../src/server/env.ts';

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

/**
 * 从一条迁移的 SQL 里抽出"执行之后库里应该多出来的东西"，再去库里逐个查。
 *
 * 为什么不能只看"有没有 User 表"：那是上一版的判据，于是**只跑到第 2 批迁移的老库**
 * 也会被标记成连 `InboundSerial` / `LocationMove` 都建好了 —— 随后 `migrate status`
 * 报"已是最新"，真正缺的结构永远不会被补上，迁移历史与库实际结构**永久背离**。
 * 那比没有历史更难查：所有工具都告诉你结构是对的。
 *
 * 返回 `count`（可探测产物的数量）而不是直接返回"是否已应用"：
 * 有些迁移只做删除（`DROP COLUMN`），抽不出"应该存在"的东西，那种情况必须让调用方知道
 * "无法判定"，不能当成"没应用"（否则会把已经跑过的删列再跑一遍）。
 */
async function probeMissing(sql: string): Promise<{ missing: string[]; count: number }> {
  const tables = [
    ...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"([A-Za-z0-9_]+)"/g),
  ].map((m) => m[1]).filter((x): x is string => !!x);
  const columns = [
    ...sql.matchAll(/ALTER TABLE "([A-Za-z0-9_]+)" ADD COLUMN (?:IF NOT EXISTS )?"([A-Za-z0-9_]+)"/g),
  ]
    .map((m) => ({ table: m[1], column: m[2] }))
    .filter((c): c is { table: string; column: string } => !!c.table && !!c.column);
  const indexes = [
    ...sql.matchAll(/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"([A-Za-z0-9_]+)"/g),
  ].map((m) => m[1]).filter((x): x is string => !!x);

  // `$queryRawUnsafe` 的返回类型是 `Promise<unknown>`，不先当数组断言就没法 .map
  const q = async (sql: string) => (await prisma.$queryRawUnsafe(sql)) as { name: string }[];

  const existingTables = new Set(
    (
      await q(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
      )
    ).map((r) => r.name),
  );
  const existingIndexes = new Set(await q(`SELECT name FROM sqlite_master WHERE type='index'`).then((rs) => rs.map((r) => r.name)));

  const missing: string[] = [];
  for (const t of tables) if (!existingTables.has(t)) missing.push(`表 ${t}`);
  for (const i of indexes) if (!existingIndexes.has(i)) missing.push(`索引 ${i}`);
  for (const c of columns) {
    if (!existingTables.has(c.table)) {
      missing.push(`列 ${c.table}.${c.column}`);
      continue;
    }
    const cols = (await q(`PRAGMA table_info("${c.table}")`)).map((r) => r.name);
    if (!cols.includes(c.column)) missing.push(`列 ${c.table}.${c.column}`);
  }
  return { missing, count: tables.length + columns.length + indexes.length };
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

  /** 一条迁移在库里的判定结果：yes = 产物都在，no = 至少一样缺，unknown = SQL 里没有可探测的产物（纯删列那类） */
  type State = 'yes' | 'no' | 'unknown';
  const states: { name: string; state: State; missing: string[] }[] = [];
  for (const name of dirs) {
    const file = path.join(MIGRATIONS_DIR, name, 'migration.sql');
    if (!fs.existsSync(file)) {
      console.error(`迁移 ${name} 缺 migration.sql，中止。`);
      process.exit(1);
    }
    const { missing, count } = await probeMissing(fs.readFileSync(file, 'utf8'));
    states.push({ name, state: count === 0 ? 'unknown' : missing.length ? 'no' : 'yes', missing });
  }

  /**
   * 把 unknown 归到"已应用"当且仅当**后面有确定的已应用**：迁移是按顺序跑的，
   * 第 7 条的产物在，就说明第 1~6 条都跑过（第 1~6 条里那些"只删列"的没法直接探测）。
   */
  for (let i = states.length - 1; i >= 0; i--) {
    const s = states[i];
    if (!s || s.state !== 'unknown') continue;
    s.state = states.slice(i + 1).some((x) => x.state === 'yes') ? 'yes' : 'no';
  }

  // 非单调 = 这个库不是迁移历史的一个干净前缀（例如中途手工改过结构、或只补过后面几条）。
  // 这种情况**必须停下来问人**：基线化就是在对历史签字，签错了后面每次 db:migrate 都会
  // 要么跳过该做的 ALTER、要么重跑已做过的 CREATE TABLE。宁可让人来看一眼。
  const firstNo = states.findIndex((s) => s.state === 'no');
  if (firstNo >= 0 && states.slice(firstNo).some((s) => s.state === 'yes')) {
    console.error('\n✗ 这个库的结构不是迁移历史的一个干净前缀，不能自动基线化：');
    for (const s of states) console.error(`    ${s.state === 'no' ? '缺' : s.state === 'yes' ? '有' : '?  '} ${s.name}${s.missing.length ? `（缺 ${s.missing.join('、')}）` : ''}`);
    console.error('  请人工比对结构后再决定从哪一条开始记历史（npm run db:sync 可以按 schema 补列）。');
    process.exit(1);
  }

  const baseline = firstNo < 0 ? states : states.slice(0, firstNo);
  console.log(`按库里实际结构判定：前 ${baseline.length} 条已应用，后面 ${states.length - baseline.length} 条交给 migrate deploy 执行。`);
  for (const s of states) console.log(`  ${s.state === 'no' ? '· 待执行' : '✓ 已标记'} ${s.name}${s.state === 'no' && s.missing.length ? `（缺 ${s.missing.join('、')}）` : ''}`);

  let inserted = 0;
  for (const s of baseline) {
    const checksum = crypto.createHash('sha256').update(fs.readFileSync(path.join(MIGRATIONS_DIR, s.name, 'migration.sql'))).digest('hex');
    const already = (await prisma.$queryRawUnsafe(
      `SELECT id FROM "_prisma_migrations" WHERE migration_name = ?`,
      s.name,
    )) as unknown[];
    if (already.length) {
      console.log(`  跳过（已有记录）：${s.name}`);
      continue;
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
       VALUES (?, ?, ?, ?, 1)`,
      crypto.randomUUID(),
      checksum,
      Date.now(),
      s.name,
    );
    inserted += 1;
  }

  const skipped = states.length - baseline.length;
  console.log(`\n基线化完成（新标记 ${inserted} 条，留给 db:migrate 的 ${skipped} 条）。`);
  console.log('下一步核对：npm run db:migrate 应只执行上面标为"待执行"的那几条，然后 npm run prisma -- migrate status 报已是最新。');
}

try {
  await main();
} finally {
  await prisma.$disconnect();
}
