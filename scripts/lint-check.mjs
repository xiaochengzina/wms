/**
 * lint 自检 —— 跑 eslint，并且**把 `no-explicit-any` 做成棘轮**。
 *
 * 为什么不能只 `eslint .`：配置文件里这条规则是 `warn`，而脚本只把 error 当失败
 * （`--max-warnings` 又会被"临时先加一个 any"顺手调大）。结果就是 131 条警告在那里躺了不知道多久，
 * 谁都不知道是在变多还是变少 —— 和本仓库其他"只有注释没有断言"的规矩同一个下场。
 *
 * 做法：按文件数当前条数，**只许降不许升**；降到 0 的文件从表里删掉。
 * 与 `SIZE_BASELINE` 同一套哲学：硬阈值会被现存债务当场判红，而"门禁不可能绿"的下场就是被人关掉。
 *
 * 运行：node scripts/lint-check.mjs（= npm run test:lint，已并入 npm run check）
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 2026-11-29 那一轮从 131 降到 1；剩下的每一条都要写清为什么留 */
const ANY_BASELINE = {
  // 造数脚本：形状只对本文件负责。换成 Prisma 的 CreateInput 要把下面几十处下标访问
  // 全补上空值判断，而那些数字全是编出来的假数据（AGENTS 第六节：造数工具不进任何门禁判据）。
  'prisma/seed.ts': 1,
};

/** 除 any 之外的 eslint 警告上限：2026-11-29 把 17 条清到 0，所以这里是 0 */
const OTHER_BASELINE = 0;

/**
 * 直接用 node 跑 eslint 的入口，不走 `npx`：
 * `execFileSync('npx', …)` 在 Windows 上没有 shell 时根本起不来（npx 是 .cmd），
 * 而失败被 catch 住之后 `e.stdout` 是空串 → 解析成空数组 → 棘轮读到"0 条 any"照样通过。
 * **这是一道"检查器自己不干活"的假绿**，比漏掉 100 条 any 更糟。
 * 所以下面还有一条硬性断言：扫到的文件数为 0 就直接失败。
 */
const ESLINT_BIN = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
let json;
try {
  json = JSON.parse(execFileSync(process.execPath, [ESLINT_BIN, '.', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
} catch (e) {
  // eslint 有 error 时退出码非 0，但 stdout 仍然完整
  const out = typeof e.stdout === 'string' ? e.stdout : '';
  if (!out.trim()) {
    console.error('✗ eslint 没有产出任何结果（命令失败且 stdout 为空）—— 这条门禁拒绝在"看不到"的情况下判通过');
    console.error(`  入口：${ESLINT_BIN}`);
    console.error(String(e.message ?? e).split('\n')[0]);
    process.exit(1);
  }
  json = JSON.parse(out);
}
if (!Array.isArray(json) || json.length === 0) {
  console.error('✗ eslint 扫到 0 个文件，这条 lint 棘轮正在比较空气');
  process.exit(1);
}

/* ---- 先把人看的输出打出来（原样，含路径/行号/规则名） ---- */
let errorCount = 0;
let warnCount = 0;
for (const f of json) {
  if (!f.messages.length) continue;
  const rel = path.relative(ROOT, f.filePath).replace(/\\/g, '/');
  console.log(`\n${rel}`);
  for (const m of f.messages) {
    if (m.severity === 2) errorCount++;
    else warnCount++;
    console.log(`  ${m.line}:${m.column}  ${m.severity === 2 ? 'error  ' : 'warning'}  ${m.message}  ${m.ruleId ?? ''}`);
  }
}

/* ---- 棘轮 ---- */
const fails = [];
const notes = [];
const counts = {};
for (const f of json) {
  const rel = path.relative(ROOT, f.filePath).replace(/\\/g, '/');
  const n = f.messages.filter((m) => m.ruleId === '@typescript-eslint/no-explicit-any').length;
  if (n) counts[rel] = n;
}

// 其余规则也一起做棘轮：`no-useless-assignment` / `no-unused-vars` 那 17 条清完之后，
// 没有这条的话它们会像 any 一样悄悄涨回来（any 躺了 131 条就是没人看见的前例）。
let otherNow = 0;
for (const f of json) for (const m of f.messages) if ((m.ruleId || '') !== '@typescript-eslint/no-explicit-any') otherNow++;
if (otherNow > OTHER_BASELINE) {
  fails.push(`除 any 之外还有 ${otherNow} 条 eslint 警告，登记上限 ${OTHER_BASELINE} 条 —— 一条条改掉，别调高这个数（能调高的门禁等于没有）`);
} else if (otherNow < OTHER_BASELINE) {
  notes.push(`  · 非 any 警告已降到 ${otherNow} 条（登记 ${OTHER_BASELINE}），把 OTHER_BASELINE 调低`);
}
const seen = new Set();
for (const [rel, n] of Object.entries(counts)) {
  seen.add(rel);
  const cap = ANY_BASELINE[rel];
  if (cap === undefined) {
    if (n > 0) fails.push(`${rel}：${n} 条 no-explicit-any，而它不在登记表里（新债要么当场消掉，要么在提交说明里写清为什么消不掉）`);
    continue;
  }
  if (n > cap) fails.push(`${rel}：${n} 条 no-explicit-any > 登记的 ${cap} 条（棘轮只许降不许升）`);
}
for (const [rel, cap] of Object.entries(ANY_BASELINE)) {
  const now = counts[rel] ?? 0;
  if (!seen.has(rel) || now === 0) notes.push(`  ✓ ${rel} 的 ${cap} 条 any 已经清了，从 ANY_BASELINE 删掉这一行`);
  else if (now < cap) notes.push(`  ✓ ${rel} 已降到 ${now} 条（登记的 ${cap}），把 ANY_BASELINE 调低`);
}

const total = Object.values(counts).reduce((s, n) => s + n, 0);
console.log(`\nlint：${errorCount} 个错误，${warnCount} 个警告；no-explicit-any 共 ${total} 条（登记合计 ${Object.values(ANY_BASELINE).reduce((s, n) => s + n, 0)}）`);
for (const n of notes) console.log(n);
if (fails.length) {
  console.log(`\n✗ lint 自检不通过（${fails.length} 处）：`);
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
if (errorCount) {
  console.log(`\n✗ 有 ${errorCount} 个 eslint 错误`);
  process.exit(1);
}
console.log('✓ lint 通过（含 any 棘轮只降不升）');
