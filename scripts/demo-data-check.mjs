/**
 * `npm run test:demo-data` —— 小尺度跑一遍演示数据生成器，并要求它的自检通过。
 *
 * 为什么要有这条门禁（而不是"用的时候再说"）：生成器坏一次，之后所有拿这份库做的事都建立在
 * 坏数据上 —— 压测数字、演示对账结果、界面点数、"撤销大批量单据"到底能不能成，
 * 全都会指着一个不存在的靶子。上一版就是造完不验，于是 B2 悬空单号在库里躺了一整个版本周期。
 * 这条门禁跑 400 台（一万台是同一份代码、只多跑几分钟），耗时进 `check` 划算。
 *
 * 用法：
 *   npm run test:demo-data
 *   node scripts/demo-data-check.mjs --machines=2000
 *   node scripts/demo-data-check.mjs --inject=future   # 变异测试：见下
 *
 * **`--inject` 是给门禁自己用的**：一条阈值/覆盖率型门禁必须用它的目标 bug 撞一次才知道它有用。
 * 这里注入四种真出过的坏数据（未来时间戳、悬空出库单号、已确认单没流水、bookedAt 空），
 * 期望是"自检必须红"——**红才算通过**，绿就说明这条门禁抓不住它想防的东西。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
const MACHINES = Number(flag('machines', '400'));
const INJECT = flag('inject', '');

const tmpDir = path.join(ROOT, '.artifacts', `demo-check-${Date.now()}`);
fs.mkdirSync(tmpDir, { recursive: true });
const DB = path.join(tmpDir, 'demo.db');
const url = `file:${DB.replace(/\\/g, '/')}`;
const env = { ...process.env, WMS_DB_FILE: DB, DATABASE_URL: url, WMS_LT_MACHINES: String(MACHINES) };

const run = (args, label, extra = {}) => {
  process.stdout.write(`  ${label} … `);
  const t = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: { ...env, ...extra }, encoding: 'utf8', timeout: 900_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0) {
    console.log('✗');
    console.log(out.split('\n').slice(-40).join('\n'));
    return { ok: false, out };
  }
  console.log(`完成（${((Date.now() - t) / 1000).toFixed(1)} 秒）`);
  return { ok: true, out };
};

const cleanup = () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* 句柄还没释放，下次跑之前清 */
  }
};

const dbUrl = (file) => `file:${file.replace(/\\/g, '/')}`;
/**
 * 注入用裸 SQL。刻意**不走 `prisma db execute`**：那条命令要 `--file`/`--stdin` 加 `--url`，
 * 我第一次写成了 `--script`（不存在），它只回一句 "Command failed"，把变异测试本身变成了猜谜。
 * 这里已经有 PrismaClient 可用，少一层 CLI 就少一处平台差异。
 */
const { PrismaClient } = await import('@prisma/client');
const px = new PrismaClient({ datasources: { db: { url: dbUrl(DB) } } });
const sql = async (stmt) => {
  await px.$executeRawUnsafe(stmt);
};

console.log(`演示库生成自检：${MACHINES} 台 → ${path.relative(ROOT, DB)}`);
// 建表走迁移，不走 db push：改过 schema 忘了生成迁移时要在这里当场红（同 scripts/lib/instance.mjs 的理由）
const deploy = run([path.join('scripts', 'prisma-cli.mjs'), 'migrate', 'deploy'], '建表（migrate deploy）');
const seeded = deploy.ok ? run([path.join('prisma', 'seed.ts')], '灌基础资料') : { ok: false };
const gen = seeded.ok ? run([path.join('scripts', 'make-loadtest.mjs')], `生成 ${MACHINES} 台`) : { ok: false };
if (!gen.ok) {
  console.error('✗ 生成器这一关就没过');
  cleanup();
  process.exit(1);
}
console.log(gen.out.split('\n').filter((l) => /^\s+(✓|✗)/.test(l) || /^完成：/.test(l)).join('\n'));

if (!INJECT) {
  // 默认这一趟必须全绿（生成器自己已经跑过自检并以退出码报过，能走到这里就是绿的）
  console.log('\n✓ 演示数据生成器自检通过');
  cleanup();
  process.exit(0);
}

// ---------------- 变异测试：注入坏数据，自检必须红 ----------------
const INJECTORS = {
  future: () => sql(`UPDATE StockLedger SET occurredAt = ${Date.now() + 30 * 86400000} WHERE rowid = (SELECT MIN(rowid) FROM StockLedger);`),
  orphan: () => sql(`UPDATE SerialItem SET outboundOrderNo = 'NO-SUCH-ORDER' WHERE status = 'SOLD' AND rowid = (SELECT MIN(rowid) FROM SerialItem WHERE status = 'SOLD');`),
  noledger: () => sql(`UPDATE StockLedger SET bizNo = 'GHOST-ORDER' WHERE bizNo = (SELECT orderNo FROM InboundOrder WHERE status = 'CONFIRMED' LIMIT 1);`),
  nobooked: () => sql(`UPDATE InboundOrder SET bookedAt = NULL WHERE status = 'CONFIRMED' AND rowid = (SELECT MIN(rowid) FROM InboundOrder WHERE status = 'CONFIRMED');`),
  emptystocktake: () => sql(`DELETE FROM Stocktake;`),
  // ↓ 这一轮新加的两条结构断言各自的靶子（非空断言那一族已用 emptystocktake 证明会红）
  overcap: () => sql(`UPDATE Location SET capacity = 0 WHERE capacity IS NOT NULL;`),
  badtransfer: () => sql(`UPDATE StockLedger SET occurredAt = occurredAt + 86400000 WHERE bizType = 'TRANSFER_IN' AND rowid = (SELECT MIN(rowid) FROM StockLedger WHERE bizType = 'TRANSFER_IN');`),
};
if (!INJECTORS[INJECT]) {
  console.error(`✗ 不认识要注入什么：${INJECT}（可选 ${Object.keys(INJECTORS).join(' / ')}）`);
  cleanup();
  process.exit(1);
}
console.log(`\n注入坏数据「${INJECT}」，然后要求自检变红（红 = 这条门禁有用）…`);
await INJECTORS[INJECT]();
await px.$disconnect();
const again = run([path.join('scripts', 'demo-data-verify.mjs')], '复检');
cleanup();
if (again.ok) {
  console.error(`✗ 注入「${INJECT}」之后自检仍然全绿 —— 这条门禁抓不住它想防的东西，别把它当保障。`);
  process.exit(1);
}
console.log(`✓ 注入「${INJECT}」被抓出来了（自检红）`);
