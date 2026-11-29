/**
 * 只复检、不重造：拿 `scripts/lib/loadtest-verify.mjs` 那一套断言检查一份**已经存在**的库。
 *
 * 为什么要单独一个入口：注入坏数据之后要"再验一次"，而重跑生成器会把坏数据覆盖掉。
 * 顺手也让"这份库到底干不干净"变成一条可以单独跑的命令（比如正式实例那份演示库）。
 *
 *   WMS_DB_FILE=D:/WMS/data/wms.db node scripts/demo-data-verify.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.WMS_DB_FILE) {
  console.error('需要 WMS_DB_FILE 指向要检查的库');
  process.exit(1);
}
process.env.WMS_DB_FILE = path.resolve(ROOT, process.env.WMS_DB_FILE);
const { prisma } = await import('../src/server/db.ts');
const { verifyBalances } = await import('../src/server/services/stock/verify.ts');
const { bulkMinFor, checkDemoData } = await import('./lib/loadtest-verify.mjs');

const verify = await verifyBalances();
const report = await checkDemoData(prisma, verify, { bulkMin: bulkMinFor(process.env.WMS_LT_MACHINES) });
for (const line of report.lines) console.log(`  ${line}`);
await prisma.$disconnect();
if (!report.ok) {
  console.log('\n✗ 自检不通过：');
  for (const f of report.fails) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('\n✓ 自检通过');
