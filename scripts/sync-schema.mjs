/**
 * 只补加法的数据库结构同步。
 *
 * 存在的理由：绿色包把 Prisma CLI 剪掉了（`package.mjs` 的 GREEN_PRUNE），
 * 所以"发版后结构落后"这件事在那种部署上没法用 `npm run db:push` 解决，
 * 而用户手里只有一个双击的 bat。
 *
 * 边界（宁可少做）：
 *   - 只做 ADD COLUMN；缺表、改名、改类型一律拒绝，让人手工处理
 *   - 执行前打印完整语句清单并要确认
 *   - 执行前必须先停服务（结构变更 + 活动连接 = 未知状态）
 *
 * 运行：node --import tsx scripts/sync-schema.mjs [--yes]
 */
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { prisma } from '../src/server/db.js';
import { checkSchemaDrift, driftMessage, buildAdditiveSql } from '../src/server/services/schema-check.js';

const d = await checkSchemaDrift();

if (d.ok) {
  console.log('数据库结构与代码一致，无需更新。');
  await prisma.$disconnect();
  process.exit(0);
}

console.log('\n' + driftMessage(d));

if (d.missingTables.length) {
  console.error('\n缺的是整张表（' + d.missingTables.join('、') + '）—— 这不是"加一列"能解决的。');
  console.error('请手工处理：全新环境跑 npm run setup；已有数据的环境先备份再找运维。');
  await prisma.$disconnect();
  process.exit(1);
}

const sql = buildAdditiveSql(d);
if (!sql || !sql.length) {
  console.error('\n无法自动生成安全语句，请手工执行 npm run db:push。');
  await prisma.$disconnect();
  process.exit(1);
}

console.log('\n将要执行（只加列，不改不删任何已有数据）：');
for (const s of sql) console.log('  ' + s);
console.log('\n提示：NOT NULL 列在没有默认值时会补 0 或空串，事后请核对这些列的实际取值。');

if (!process.argv.includes('--yes')) {
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question('\n确认执行？输入 y 回车：');
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    console.log('已取消，未改动数据库。');
    await prisma.$disconnect();
    process.exit(0);
  }
}

try {
  for (const s of sql) {
    await prisma.$executeRawUnsafe(s);
    console.log('  已执行：' + s);
  }
  const after = await checkSchemaDrift();
  if (after.ok) {
    console.log('\n结构已同步，可以重新启动服务。');
  } else {
    console.log('\n⚠️ 仍有差异：' + driftMessage(after));
    process.exitCode = 1;
  }
} catch (err) {
  console.error('\n执行失败：' + (err?.message ?? err));
  console.error('数据库可能只加了一部分列。请先 npm run db:backup 保护现场，再手工处理。');
  process.exitCode = 1;
}

await prisma.$disconnect();
