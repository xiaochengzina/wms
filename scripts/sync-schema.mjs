/**
 * 把数据库结构补齐到当前程序版本 —— 发布包里双击就行的那一条。
 *
 * 存在的理由：绿色包把 Prisma CLI 剪掉了（`package.mjs` 的 PRUNE 清单），
 * 所以"发版后结构落后"在那种部署上没法用 `npm run db:migrate` 解决，而用户手里只有这个。
 *
 * **2026-12-01 起它跑的是真迁移，不再只加列。** 原来的边界是"只做 ADD COLUMN，
 * 缺表 / 改名 / 改类型一律拒绝，让人手工处理"—— 那个"手工处理"在现场并不存在：
 * 小包升级器（已移除）是唯一能执行完整迁移 SQL 的路径，删掉它之后如果这里仍然只加列，
 * 仓库历史上那几条改名 / 改类型的迁移（`extra_to_columns`、`drop_stale_extra_keys`、
 * `spec_key_not_null`）在装好的机器上就没人能跑了。
 *
 * 三条边界：
 *   1. **动手之前先备份**（旧版只在失败后才说"请先 db:backup"，那是让运气负责）；
 *   2. 库里没有 `_prisma_migrations` 就**拒绝**并指路 `db:baseline` ——
 *      没历史的库直接跑迁移会去重跑建表语句撞车，而"跑了一半"比"没跑"难恢复得多；
 *   3. 执行前打印完整清单并要确认，且必须先停服务（结构变更 + 活动连接 = 未知状态）。
 *
 * 运行：node scripts/sync-schema.mjs [--yes]
 */
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/server/db.ts';
import { checkSchemaDrift, driftMessage } from '../src/server/services/schema-check.ts';
import {
  appliedMigrationNames,
  historyTableExists,
  runPendingMigrations,
} from '../src/server/services/migrate-sql.ts';
// `listMigrations` 也来自同一个模块：什么算一条迁移，必须和登记历史时用的是同一份判断，
// 各写一遍就会出现「那边认为有 10 条、这里只跑 9 条」那种分叉
import { listMigrations } from '../src/server/services/migrate-sql.ts';
import { createBackup } from '../src/server/services/backup.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = path.join(ROOT, 'prisma', 'migrations');
const auto = process.argv.includes('--yes');

const d = await checkSchemaDrift();
if (d.ok) {
  console.log('数据库结构与代码一致，无需更新。');
  // 结构一致但**没有迁移历史**也要说一句：这种库今天不用改，可下一次发版就没法安全地跑迁移
  // （直接跑会去重跑建表语句撞车）。今天把它说出来，比到那天再让人现场发现便宜得多。
  // 这条不是假设：写自检时撞出来的 —— 老库（早期 `db push` 建的）正好就是这个形状。
  if (!(await historyTableExists())) {
    console.warn('⚠ 但这个库里没有 `_prisma_migrations`：下一次结构变更时它没法安全地跑迁移。');
    console.warn('  请在停服状态下先跑一次基线（源码仓库：npm run db:baseline；发布包里没装 npm，用 node scripts/baseline-migrations.ts）—— 只补迁移历史，不动业务数据。');
  }
  await prisma.$disconnect();
  process.exit(0);
}

console.log('\n' + driftMessage(d));

// ---------------------------------------------------------------- 1. 先问有没有迁移历史
if (!(await historyTableExists())) {
  console.error('\n✗ 这个库里没有 `_prisma_migrations`（从没按迁移建过 / 老库没基线化）。');
  console.error('  直接跑迁移会去重跑建表语句撞车，而"跑到一半"比"没跑"难恢复得多。');
  console.error('  请先在停服状态下补齐迁移历史（只补历史、不动业务数据）：源码仓库跑 npm run db:baseline，');
  console.error('  发布包里没有 npm，用 node scripts/baseline-migrations.ts —— 然后回来跑本脚本。');
  await prisma.$disconnect();
  process.exit(1);
}

const all = await listMigrations(path.join(ROOT, 'prisma'));
const applied = new Set(await appliedMigrationNames());
const pending = all.filter((m) => !applied.has(m));

if (!pending.length) {
  // 迁移都跑过了，结构却还和代码不一样 —— 这是"改了 schema 忘了生成迁移"的形状，
  // 而它正是 AGENTS 第一节要拦的那件事。这里绝不"顺手补几列"把它盖过去。
  console.error('\n✗ 迁移记录里已经没有待跑的条目，但库结构与代码仍然不一致。');
  console.error('  这说明有人改了 prisma/schema.prisma 却没生成迁移 —— 这不是现场能修的：');
  console.error('  回**源码仓库那台机器**补一条迁移（prisma migrate dev --name 描述这次改了什么）再重新出包。');
  console.error('  发布包里没有 Prisma CLI，现场手写 ALTER 只会把这件事盖过去，下次发版再炸一遍。');
  await prisma.$disconnect();
  process.exit(1);
}

console.log(`\n将要执行 ${pending.length} 条迁移（这是发布包里唯一能跑改名 / 改类型的地方）：`);
for (const m of pending) console.log(`  · ${m}`);

if (!auto) {
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question('\n确认执行？输入 y 回车：');
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    console.log('已取消，未改动数据库。');
    await prisma.$disconnect();
    process.exit(0);
  }
}

// ---------------------------------------------------------------- 2. 动手之前先备份
// 旧版只在失败之后提示"请先 db:backup" —— 那等于把恢复交给运气，而失败恰恰是意料之外的事。
// 这里失败就停：没有备份不动结构。
try {
  const b = await createBackup('before-migrate');
  console.log(`\n已备份当前库：${b.name}（${(b.size / 1024 / 1024).toFixed(1)} MB）—— 出问题就恢复这一份`);
} catch (err) {
  console.error(`\n✗ 备份没成功，因此没有改动数据库：${err?.message ?? err}`);
  console.error('  请检查 backups 目录是否可写（或设 WMS_BACKUP_DIR 指到别的盘），再重跑。');
  await prisma.$disconnect();
  process.exit(1);
}

// ---------------------------------------------------------------- 3. 跑迁移并登记
try {
  const done = await runPendingMigrations(MIGRATIONS, pending);
  for (const m of done) console.log(`  已执行：${m.name}（${m.statements} 条语句，已登记进迁移历史）`);
} catch (err) {
  console.error(`\n✗ 迁移执行失败：${err?.message ?? err}`);
  console.error('  结构可能只改了一半。恢复办法：停服、起服务后在「系统设置 → 数据备份」里选刚才那份备份恢复；')
  console.error('  恢复会先给当前库再留一份安全备份，所以这一步本身也可回退。');
  await prisma.$disconnect();
  process.exit(1);
}

const after = await checkSchemaDrift();
if (!after.ok) {
  console.log('\n⚠️ 迁移都登记了，但结构与代码仍有差异：');
  console.log(driftMessage(after));
  console.log('  请把上面这段连同刚才的备份名一起反馈，不要重新启动服务写数据。');
  await prisma.$disconnect();
  process.exit(1);
}

console.log('\n✓ 结构已同步，可以重新启动服务。');
await prisma.$disconnect();
