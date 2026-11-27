/**
 * queryKey 约定自检：拦住"库存派生视图绕过 stockKey()"的写法。
 *
 * 存在的理由：`refreshStockViews()` 以前靠一份手工清单，新页面忘了登记就永远不刷新，
 * 而且不报错。改成前缀约定之后，唯一会破掉约定的情况是有人写了字面量数组
 * `queryKey: ['screen']` —— 那样它就落在 `['stock']` 前缀之外，又回到"忘了登记"的老问题。
 * 这个脚本就是那条约定的机械校验（思路同 `docs-drift-check.mjs`：不靠自觉）。
 *
 * 运行：node scripts/querykey-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'web', 'src');

/** 与库存无关、允许保持自己前缀的域（它们不该在每次入库时被重拉） */
const NON_STOCK_DOMAINS = ['system', 'users', 'partners', 'partners-next-code', 'health', 'label-reprint', 'auth'];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** 从 STOCK_VIEWS 那份目录里读出视图名（约定和代码同一处定义，不在这儿再抄一份清单） */
function readStockViews() {
  const src = fs.readFileSync(path.join(SRC, 'queryKeys.ts'), 'utf8');
  const block = src.match(/export const STOCK_VIEWS = \[([\s\S]*?)\]/);
  if (!block) throw new Error('queryKeys.ts 里找不到 STOCK_VIEWS，脚本需要同步更新');
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

const STOCK_VIEWS = readStockViews();
const files = walk(SRC);
let pass = 0;
const failures = [];

const check = (name, cond, detail = '') => {
  if (cond) pass++;
  else failures.push(`${name}${detail ? `：${detail}` : ''}`);
};

// 1) 库存派生视图不许写字面量数组；不认识的域也要当场问清楚
const bare = [];
const unknown = [];
// 2) 记录实际用到的 stockKey 视图名
const used = new Set();
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/queryKey:\s*\[\s*'([^']+)'/g)) {
    const first = m[1];
    const where = `${rel}: queryKey: ['${first}']`;
    if (STOCK_VIEWS.includes(first)) bare.push(where);
    else if (!NON_STOCK_DOMAINS.includes(first)) unknown.push(where);
  }
  // 视图名有两种合法出现方式：直接 `stockKey('screen')`，或传给共用 hook 的 `view: 'outbound'`
  // （`useSnResolve` / 详情页那类 helper 在内部自己拼 key）。
  // 以前只匹配前一种，于是把 key 收进 helper 之后调用点全部"隐身"，
  // 反过来把还在用的目录条目报成过期 —— 本轮就红了两次，而代码是对的、脚本才是错的。
  for (const m of src.matchAll(/stockKey\(\s*'([^']+)'/g)) used.add(m[1]);
  for (const m of src.matchAll(/\bview:\s*'([^']+)'/g)) used.add(m[1]);
}
check(
  '没有库存派生视图绕过 stockKey()',
  bare.length === 0,
  bare.slice(0, 5).join(' ; ') + (bare.length > 5 ? ` …共 ${bare.length} 处` : ''),
);
check(
  '没有来历不明的 queryKey 前缀',
  unknown.length === 0,
  unknown.slice(0, 4).join(' ; ') +
    (unknown.length > 4 ? ` …共 ${unknown.length} 处` : '') +
    ' —— 库存派生就用 stockKey()，确实与库存无关就加进 NON_STOCK_DOMAINS 并说明为什么',
);

// 3) 目录里登记的视图必须真在用（漏了就说明清单和代码又开始各说各话）
const unused = STOCK_VIEWS.filter((v) => !used.has(v));
check('STOCK_VIEWS 目录没有过期条目', unused.length === 0, unused.join('/'));

// 4) 刷新函数必须按前缀失效，而不是逐条清单
const refresh = fs.readFileSync(path.join(SRC, 'refresh.ts'), 'utf8');
check(
  'refreshStockViews 按 [STOCK_ROOT] 前缀失效',
  /queryKey:\s*\[\s*STOCK_ROOT\s*\]/.test(refresh) && !/STOCK_VIEWS/.test(refresh),
  'refresh.ts 不应再引用视图清单',
);

// 5) 每个 stockKey 视图至少被一个页面使用，且 refresh 不需要改动 —— 这条是"约定即防线"的说明性断言
check('stockKey 覆盖的视图数与目录一致', used.size === STOCK_VIEWS.length, `用到 ${used.size}，目录 ${STOCK_VIEWS.length}`);

console.log(`queryKey 约定自检：通过 ${pass} 项，失败 ${failures.length} 项`);
for (const line of [...bare, ...unknown].slice(0, 8)) console.log(`  - ${line}`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exitCode = 1;
} else {
  console.log('✓ 库存派生视图都在 stockKey() 前缀下，动过库存后会被一并刷新。');
}
