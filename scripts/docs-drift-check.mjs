/**
 * 文档漂移自检（硬性规定的机械执行者）。
 *
 * 两条规则：
 *   1. 覆盖率：代码里每个端点都必须在 docs/接口清单.md 里出现，文档里也不能残留
 *      代码中已不存在的端点。曾经的实际事故：`/stock/loans` 早就改名 `/loans` 了，
 *      文档还在写；而托盘依赖的 `/system/shutdown`、`/system/backups/run-local`
 *      和体检用的 `/system/health-report` 三个端点从来没进过文档。
 *   2. 同步性：改动到后端接口层（src/server/**、src/shared/**）却没有任何 docs/** 一起改，
 *      就是规定里说的那次"漏更新"。
 *
 * 运行：node scripts/docs-drift-check.mjs [对比基线，默认 origin/main]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const DOC = 'docs/接口清单.md';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const METHODS = ['get', 'post', 'put', 'delete'];
const REG_SITE = new RegExp(`app\\.(${METHODS.join('|')})\\(\\s*'[^']+'`, 'g');

/**
 * 数"字面量注册点"，但**跳过注释**。
 *
 * 第一版直接对整份文件正则，结果这条"防误报"的检查自己产生了误报：
 * 我在 `routes/system/upgrade.ts` 的文件头注释里写了一句举例 `app.get('/路径')`，
 * 它就算成一个扫描器漏认的端点，而报话还指着"不许靠删文档行让它变绿" —— 绕不过去，
 * 只能来改它。解释性注释里举代码的例子是常态（这个仓库尤其多），不算注册点才对。
 */
function regSites(text) {
  let n = 0;
  let inBlock = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (t.startsWith('//') || t.startsWith('*')) continue;
    n += (line.match(REG_SITE) ?? []).length;
  }
  return n;
}

// routes 下的 .ts，**递归**。原来这里只有 readdirSync 一层 + 直接 readFileSync，
// 于是任何人给路由建一个子目录（services/stock.ts 拆分就是这么做的），
// 这条自检不是报红而是抛 EISDIR 崩掉 —— 门把自己关掉了。
function routeFiles(dir = 'src/server/routes', acc = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) routeFiles(p, acc);
    else if (e.name.endsWith('.ts')) acc.push(p);
  }
  return acc;
}

// ---------------------------------------------------------------- 1. 代码里的端点
function codeEndpoints() {
  const index = read('src/server/index.ts');

  // 先认 import：`import stockRoutes, { optionRoutes } from './routes/stock.ts'`
  // 一个文件可能导出两个路由函数、挂在不同前缀下（stock.ts 的 /api/stock 与 /api/options），
  // 只按文件认前缀会把 /options 错标成 /stock/options —— 那正是文档失真的同类成因。
  // 后缀两种都认：服务端改用 Node 原生类型剥离后写的是 `.ts`，
  // 这里若只认 `.js`，扫描器会一个端点都找不到 —— 然后报"文档有、代码无"54 个，
  // 看着像文档烂了，其实是扫描器自己的假设过期了。
  const fnToFile = new Map();
  for (const m of index.matchAll(/import\s+(\w+)?\s*(?:,\s*\{([^}]+)\})?\s*from\s*'\.\/routes\/([\w-]+)\.(?:js|ts)'/g)) {
    const [, defaultName, named, file] = m;
    if (defaultName) fnToFile.set(defaultName, file);
    for (const n of (named ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      fnToFile.set(n, file);
    }
  }

  // 再认挂载：app.register(xRoutes, { prefix: '/api/x' })
  const out = new Set();
  const perFileFound = new Map(); // 每个路由文件被认到几个端点（下面用来抓扫描器自己的盲点）
  const fileCache = new Map();
  const srcOf = (file) => {
    if (!fileCache.has(file)) fileCache.set(file, read(`src/server/routes/${file}.ts`));
    return fileCache.get(file);
  };

  for (const m of index.matchAll(/register\((\w+),\s*\{\s*prefix:\s*'([^']+)'\s*\}\)/g)) {
    const [, varName, prefix] = m;
    const file = fnToFile.get(varName);
    if (!file || !fs.existsSync(path.join(ROOT, 'src/server/routes', `${file}.ts`))) continue;
    const src = srcOf(file);
    // 找到该函数体的范围：从它的定义到下一个同级的 export function
    const start = src.search(new RegExp(`(export\\s+default\\s+)?function\\s+${varName}\\b`));
    if (start < 0) continue;
    const rest = src.slice(start + 1);
    const nextDef = rest.search(/\nexport\s+(default\s+)?(async\s+)?function\s+\w+/);
    const body = nextDef < 0 ? rest : rest.slice(0, nextDef);
    for (const r of body.matchAll(new RegExp(`app\\.(${METHODS.join('|')})\\(\\s*'([^']+)'`, 'g'))) {
      out.add(`${r[1].toUpperCase()} ${prefix}${r[2]}`.replace(/\/+$/, ''));
      perFileFound.set(file, (perFileFound.get(file) ?? 0) + 1);
    }
  }

  // index.ts 里直接注册的顶层端点
  for (const m of index.matchAll(new RegExp(`app\\.(${METHODS.join('|')})\\(\\s*'(/api/[^']+)'`, 'g'))) {
    out.add(`${m[1].toUpperCase()} ${m[2]}`);
  }

  // 循环里动态注册的端点静态扫不出来，靠源码里的 `docs-endpoints:` 标记声明
  // （目前只有 stock.ts 的机型统计导出用到，见那里的注释）。
  for (const f of routeFiles()) {
    for (const m of read(f).matchAll(/docs-endpoints:\s*([^\n*]+)/g)) {
      for (const e of m[1].split(',')) {
        const t = e.trim();
        if (t) out.add(t);
      }
    }
  }

  // **扫描器盲点守卫**：routes 下任何文件里有字面量 `app.get('/x')` 注册，
  // 但扫描器认到的数量更少，就说明它漏认了 —— 表现是报"文档有、代码无 N 个"，
  // 看着像文档烂了，其实是扫描器的假设过期（这类误报历史上吃过一次：只认 `.js` 后缀）。
  // 现在改成端点搬到子目录/搬出被扫函数体时，直接指着文件说"是扫描器没跟上"，
  // 而不是让下一个人去删文档里明明存在的条目。
  const blind = [];
  for (const f of routeFiles()) {
    const mod = path.basename(f, '.ts');
    const sites = regSites(read(f));
    if (!sites) continue;
    const found = perFileFound.get(mod) ?? 0;
    if (found < sites) blind.push(`${f}：${sites} 处字面量注册，扫描器只认到 ${found} 个`);
  }
  if (blind.length) {
    throw new Error(
      `扫描器漏认端点，**不是文档烂了**：\n  ${blind.join('\n  ')}\n` +
      '  它只认 index.ts 里 import 的 src/server/routes/<文件>.ts，并且只扫该注册函数体内、到下一个 export function 为止。\n' +
      '  两条出路：把 app.<method>(...) 留在顶层路由文件里（handler 函数体可以搬出去），或者扩展本脚本的识别范围 —— 不许靠删文档行让它变绿。',
    );
  }
  return [...out].sort();
}

// ---------------------------------------------------------------- 2. 文档里的端点
function docEndpoints() {
  const doc = read(DOC);
  const out = new Set();
  // 文档里一律不带 /api 前缀书写（`/stock/serials`），代码侧带 —— 两边都归一到 /api/...
  const norm = (p) => (p.startsWith('/api') ? p : `/api${p}`);

  for (const m of doc.matchAll(/\|\s*(GET|POST|PUT|DELETE)\s*\|\s*`?([^`\s|]+)`?\s*\|/gi)) {
    out.add(`${m[1].toUpperCase()} ${norm(m[2])}`.replace(/\/+$/, ''));
  }
  for (const m of doc.matchAll(/(GET|POST|PUT|DELETE)\s+`([^`]+)`/gi)) {
    out.add(`${m[1].toUpperCase()} ${norm(m[2])}`.replace(/\/+$/, ''));
  }
  return [...out].sort();
}

// ---------------------------------------------------------------- 3. 同步性检查
/**
 * 对比基线。**默认是 `github/main`，不再是 `origin/main`**：2026-12-02 起主仓库换到 github，
 * 而 `origin` 是那个"不要求同步"的 Gitee 私备仓（AGENTS 第五节）。基线留在 origin/main 的实测后果
 * 是 diff 拉到几百个提交之前 —— 于是这条"改了接口层必须同一次提交改文档"的机械防线开始报
 * **上一轮已经修好并推过的代码**（本轮就是它指着 `maintenance.ts` 的 `MAX_DELETE_BATCHES`，
 * 而那笔是 eec2e4a，早就进了主仓库），读起来像一条新缺陷。
 * 两个远端都拿不到时退回 `HEAD~1`：至少"这一笔动没动文档"还查得到，不会静默跳过（假绿更糟）。
 */
function resolveBase() {
  const arg = process.argv[2];
  if (arg && !arg.startsWith('--')) return arg;
  const has = (ref) => {
    try {
      execFileSync('git', ['rev-parse', '--verify', ref], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  for (const ref of ['refs/remotes/github/main', 'refs/remotes/origin/main']) {
    if (has(ref)) return ref.replace('refs/remotes/', '');
  }
  return 'HEAD~1';
}

const BASE = resolveBase();

function changedFiles(base) {
  // core.quotepath=off 必须加：这个仓库有中文文件名（docs/接口清单.md），
  // 默认会被转义成 "docs/\346\216\245\345\217\243..."，于是 startsWith('docs/') 永远不成立，
  // 同步性检查就变成"改了接口层没改文档"的假阳性。
  const git = (args) =>
    execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    const out = git(['diff', '--name-only', `${base}...HEAD`]);
    const staged = git(['diff', '--name-only', '--cached']);
    const working = git(['status', '--porcelain'])
      .split('\n').filter(Boolean).map((l) => l.slice(3).trim());
    return new Set([...out.split('\n'), ...staged.split('\n'), ...working].map((s) => s.trim()).filter(Boolean));
  } catch (err) {
    // 以前这里是 catch → 打一行警告 → **整条同步性检查静默跳过**。
    // 而"拿不到基线"恰恰是新克隆 / 浅克隆 / CI 上的常态：
    // 那条检查是 `AGENTS.md` 核心硬规定唯一的机械防线，
    // 于是会得到"文档检查通过"的绿，实际什么都没验——这是最大号的假绿。
    // 现在：默认失败，除非显式指定基线确实存在或明确声明跳过。
    console.error(`\n✗ 拿不到对比基线（${BASE}）：${String(err.message).split('\n')[0]}`);
    console.error('  同步性检查没法执行，因此**不能算通过**。三种处理方式：');
    console.error('  1) 拉一下远端：git fetch origin main');
    console.error('  2) 明确指定一个存在的基线：node scripts/docs-drift-check.mjs HEAD~1');
    console.error('  3) 确实只想查端点覆盖率（不查同步性）：加 --skip-sync');
    if (process.argv.includes('--skip-sync')) {
      console.warn('  → 已按 --skip-sync 跳过同步性检查（本次运行不代表文档已同步）');
      return null;
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------- 主流程
const code = codeEndpoints();
const documented = docEndpoints();
const docSet = new Set(documented);
const codeSet = new Set(code);

console.log(`\n接口文档自检：代码 ${code.length} 个端点 / 文档记录 ${documented.length} 条`);

let failed = false;

// ---------------------------------------------------------- 0b. 文档里的"接口回归 N 项"必须对得上
// 数字由 `test:api` 写在 .artifacts/assert-count.json 里（跑出来的一方提供），
// 而不是靠人记得改文档。文件不在（没跑过 api）时报出来，但不算失败——
// 因为 `check` 的顺序保证了跑到这里之前 test:api 已经跑过。
{
  const statFile = path.join(ROOT, '.artifacts', 'assert-count.json');
  if (fs.existsSync(statFile)) {
    let actual;
    try {
      actual = Number(JSON.parse(read(path.join('.artifacts', 'assert-count.json'))).assertions) || 0;
    } catch {
      actual = 0;
    }
    if (actual > 0) {
      const stale = [];
      for (const f of ['README.md', 'AGENTS.md', 'docs/扩展开发指南.md', 'scripts/ui-check.mjs', 'scripts/concurrency-check.mjs']) {
        if (!fs.existsSync(path.join(ROOT, f))) continue;
        const text = read(f);
        for (const m of text.matchAll(/(?:接口回归|接口自检)\s*(\d{3,4})\s*项/g)) {
          if (Number(m[1]) !== actual) stale.push(`${f}：写着 ${m[1]} 项`);
        }
      }
      if (stale.length) {
        failed = true;
        console.log(`\n✗ 文档/注释里抄写的接口回归条数与运行结果不符（本次实测 ${actual} 项）：`);
        for (const s of stale) console.log(`    - ${s}`);
        console.log('  改文档，或者干脆别在正文里写死这个数字。');
      } else {
        console.log(`  ✓ 文档里的"接口回归 N 项"与运行结果一致（${actual}）`);
      }
    }
  } else {
    console.log('  （没找到 .artifacts/assert-count.json —— 跳过断言数比对；跑过 npm run test:api 就有了）');
  }


// 同一套办法管住第二个手抄数字：文档里"queryKey 约定 N 项"
{
  let qk;
  try {
    qk = Number(JSON.parse(read(path.join('.artifacts', 'assert-count.json'))).querykey) || 0;
  } catch {
    qk = 0;
  }
  if (qk > 0) {
    const stale = [];
    for (const f of ['README.md', 'AGENTS.md', 'docs/工程门禁.md', 'docs/审查标准.md']) {
      if (!fs.existsSync(path.join(ROOT, f))) continue;
      for (const m of read(f).matchAll(/queryKey 约定.{0,12}?(\d+) 项/g)) {
        if (Number(m[1]) !== qk) stale.push(`${f}：写着 ${m[1]} 项`);
      }
    }
    if (stale.length) {
      failed = true;
      console.log(`
✗ 文档里抄写的 queryKey 约定项数与运行结果不符（本次实测 ${qk} 项）：`);
      for (const s of stale) console.log(`    - ${s}`);
      console.log('  要么改文档，要么把正文里这个死数字删掉。');
    } else {
      console.log(`  ✓ 文档里的"queryKey 约定 N 项"与运行结果一致（${qk}）`);
    }
  }
}

// ---------------------------------------------------------- 0c. 文档里的"单元测试 N 项"也不许手抄
// 出处是测试文件本身：顶层 `test(` 的个数就是一项一项数出来的。
// 这个数以前只在 README 里手抄，改一次测试就漂一次（这次一口气从 19 涨到 39）。
// 如果将来有人在循环里动态 `test(...)`，这条会立刻报错 —— 那种写法本身就该被看见。
{
  const src = read('scripts/unit-check.test.mjs');
  const n = [...src.matchAll(/^\s*test\(/gm)].length;
  if (n) {
    const stale = [];
    for (const f of ['README.md', 'AGENTS.md', 'docs/工程门禁.md']) {
      if (!fs.existsSync(path.join(ROOT, f))) continue;
      for (const m of read(f).matchAll(/单元测试\s*(\d+)\s*项/g)) {
        if (Number(m[1]) !== n) stale.push(`${f}：写着 ${m[1]} 项`);
      }
    }
    if (stale.length) {
      failed = true;
      console.log(`\n✗ 文档里抄写的单元测试条数与测试文件不符（实际 ${n} 项）：`);
      for (const s of stale) console.log(`    - ${s}`);
      console.log('  要么改文档，要么别在正文里写死这个数字。');
    } else {
      console.log(`  ✓ 文档里的"单元测试 N 项"与测试文件一致（${n}）`);
    }
  }
}
}

// ---------------------------------------------------------- 0. 文档里的端点数必须对得上
// 本轮实测：README 两处 + 接口清单开头都写着"82 个端点"，而代码里是 87 ——
// 上面的覆盖率检查**抓不到这种漂移**（它只比集合内容，不比文中抄写的数字）。
// 手抄的数字没有出处就是必然漂，所以这里直接拿运行期算出来的值去对。
{
  const files = ['docs/接口清单.md', 'README.md', 'docs/架构.md', 'AGENTS.md'];
  const stale = [];
  for (const f of files) {
    if (!fs.existsSync(path.join(ROOT, f))) continue;
    const text = read(f);
    for (const m of text.matchAll(/(\d{2,3})\s*个\s*(?:端点|接口)/g)) {
      if (Number(m[1]) !== code.length) stale.push(`${f}：写着 ${m[1]} 个`);
    }
  }
  if (stale.length) {
    failed = true;
    console.log(`\n✗ 文档里手抄的端点数与实际不符（代码里实测 ${code.length} 个）：`);
    for (const s of stale) console.log(`    - ${s}`);
    console.log('  要么改文档，要么别在正文里写死这个数字。');
  } else {
    console.log(`  ✓ 文档里出现的"N 个端点/接口"都与代码一致（${code.length}）`);
  }
}

const missing = code.filter((e) => !docSet.has(e));
if (missing.length) {
  failed = true;
  console.log(`\n✗ 代码里有、文档里没有（${missing.length} 个）：`);
  for (const e of missing) console.log(`    - ${e}`);
}

const ghosts = documented.filter((e) => !codeSet.has(e) && !e.includes('{') && !e.includes(':'));
if (ghosts.length) {
  failed = true;
  console.log(`\n✗ 文档里写了、代码里已不存在（${ghosts.length} 个）：`);
  for (const e of ghosts) console.log(`    - ${e}`);
}

const changed = changedFiles(BASE);
if (changed) {
  const touchedApi = [...changed].some((f) => f.startsWith('src/server/') || f.startsWith('src/shared/'));
  const touchedDocs = [...changed].some((f) => f.startsWith('docs/') || f === 'README.md');
  if (touchedApi && !touchedDocs) {
    failed = true;
    console.log(`\n✗ 改了接口层（src/server/** 或 src/shared/**）却没有同时改 docs/** 或 README.md。`);
    console.log('  规定：每次提交推送必须同步更新接口文档与架构文档（见 AGENTS.md）。');
  } else if (touchedApi) {
    console.log('  ✓ 本次改动动了接口层，文档也一起动了');
  }
}

// ---------------------------------------------------------------- 限额必须只有一处定义
// 和"业务规则别抄三份"是同一类问题：`const MAX_RESOLVE = 500` 在前端、
// `EXPORT_LIMIT = 20000` 在后端各写一份时，改一处忘另一处 = 界面放行、后端 400。
// 只匹配"常量定义"，不匹配 `.max(500)` 这种入参校验（备注字数和 SN 条数是两回事）。
{
  const constantsSrc = fs.readFileSync(path.join(ROOT, 'src/shared/constants.ts'), 'utf8');
  const limitsBlock = constantsSrc.match(/export const LIMITS = \{([\s\S]*?)\n\}/);
  if (!limitsBlock) {
    failed = true;
    console.log('\n✗ src/shared/constants.ts 里找不到 LIMITS 定义');
  } else {
    const limitValues = new Map(
      [...limitsBlock[1].matchAll(/(\w+):\s*([\d_]+)/g)].map((m) => [m[1], Number(m[2].replace(/_/g, ''))]),
    );
    const offenders = [];
    const scan = (absDir) => {
      for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
        const p = path.join(absDir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules') scan(p);
        } else if (/\.(ts|tsx)$/.test(e.name) && p !== path.join(ROOT, 'src', 'shared', 'constants.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          for (const m of src.matchAll(/(?:const|let)\s+([A-Za-z_0-9]*)?(MAX|LIMIT)[A-Za-z_0-9]*\s*=\s*(\d[\d_]*)\s*;/gi)) {
            const value = Number(m[3].replace(/_/g, ''));
            if (limitValues.has('pageDepth') && [...limitValues.values()].includes(value)) {
              offenders.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}：${m[0].trim()}（应引用 LIMITS）`);
            }
          }
        }
      }
    };
    for (const d of ['src', path.join('web', 'src')]) scan(path.join(ROOT, d));
    if (offenders.length) {
      failed = true;
      console.log(`\n✗ 有限额数字被就地硬编码（${offenders.length} 处）：`);
      for (const o of offenders) console.log(`    - ${o}`);
      console.log('  改一处忘另一处就是"界面放行、后端 400"。请统一引用 src/shared/constants.ts 的 LIMITS。');
    } else {
      console.log(`  ✓ 限额集中在 LIMITS（${limitValues.size} 个），没有就地硬编码`);
    }
  }
}

// ---------------------------------------------------------------- 写事务必须走 writeTx
// 直接 prisma.$transaction(...) 也能跑，而且跑得挺好 —— 只有在"几个人同时点确认"时才暴露：
// 等数据库写锁的那段时间里连接被占着，池子占满之后连读都要排队（实测 2 核机 4 个并发
// 就把中位耗时顶到 5 秒、45% 请求 500）。这条规矩光靠注释守不住，所以机械检查。
{
  const offenders = [];
  const scan = (absDir) => {
    for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
      const p = path.join(absDir, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.name.endsWith('.ts') && p !== path.join(ROOT, 'src', 'server', 'db.ts')) {
        const src = fs.readFileSync(p, 'utf8');
        src.split('\n').forEach((line, i) => {
          if (/prisma\.\$transaction\s*\(/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)) {
            offenders.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}:${i + 1}：${line.trim().slice(0, 90)}`);
          }
        });
      }
    }
  };
  scan(path.join(ROOT, 'src', 'server'));
  if (offenders.length) {
    failed = true;
    console.log(`\n✗ 有 ${offenders.length} 处绕开写队列直接开事务：`);
    for (const o of offenders) console.log(`    - ${o}`);
    console.log('  多语句写事务请走 db.ts 的 writeTx(...)，否则并发下会占着连接等写锁（见 services/writeQueue.ts）。');
  } else {
    console.log('  ✓ 写事务都走 writeTx（并发下不会占着连接等写锁）');
  }
}

// ---------------------------------------------------------------- 相对导入必须写 .ts
// 服务端靠 Node 自带的类型剥离直接跑 .ts，而 Node **不会**把 `./env.js` 猜成 `./env.ts`。
// 坑在于 `tsc --noEmit` 两种写法都接受（Bundler 解析会做 .js→.ts 映射），
// 所以类型检查全绿、生产一启动就 ERR_MODULE_NOT_FOUND —— 必须机械拦一道。
{
  const offenders = [];
  const scan = (absDir) => {
    for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
      const p = path.join(absDir, e.name);
      if (e.isDirectory()) scan(p);
      else if (/\.(ts|mjs)$/.test(e.name)) {
        fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
          if (/(?:from\s+|import\s*\(\s*|^\s*import\s+)['"]\.[^'"]*\.js['"]/.test(line)) {
            offenders.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}:${i + 1}：${line.trim().slice(0, 90)}`);
          }
        });
      }
    }
  };
  for (const d of ['src', 'prisma']) scan(path.join(ROOT, d));
  if (offenders.length) {
    failed = true;
    console.log(`\n✗ 有 ${offenders.length} 处相对导入写成 .js（Node 原生类型剥离不会把它映射到 .ts）：`);
    for (const o of offenders) console.log(`    - ${o}`);
    console.log('  相对导入请写实际文件名 `.ts`；tsc 两种都放过，运行时只认 `.ts`。');
  } else {
    console.log('  ✓ 相对导入都写 .ts（与 Node 原生类型剥离的解析规则一致）');
  }
}

if (!failed) console.log('\n✓ 接口文档与代码一致，且接口层改动已同步文档。');
else process.exitCode = 1;
