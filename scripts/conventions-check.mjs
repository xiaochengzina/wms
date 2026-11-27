/**
 * 工程约定自检（零依赖）：把散在注释里的规矩变成会失败的断言。
 *
 * 为什么单独一个脚本：`AGENTS.md` 与各处代码注释写了十几条"必须/不要"，
 * 其中只有一部分有机械校验。没有校验的规矩**一定会漂移**，而且漂移时没有任何信号 ——
 * 本轮审查就是这样抓到 28 处未排队的写、12 处裸转的查询串，
 * 而 `docs-drift-check` 一边打印"✓ 写事务都走 writeTx"一边全绿。
 *
 * 每条规则都尽量做成"点名到文件:行"，因为不点名的检查等于让人重新全文搜一遍。
 *
 * 运行：node scripts/conventions-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const fails = [];
const notes = [];

/** 把注释行剥掉再匹配。不剥的话，检查会命中"解释为什么不能用 X"的那句注释本身 */
function codeOnly(src) {
  return src
    .split('\n')
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l))
    .join('\n');
}

function walk(dir, visit) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const p = path.join(abs, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') walk(p, visit);
    } else visit(p);
  }
}

/** 逐行找，返回 file:line + 原文，方便直接跳过去 */
function scan(dir, re, label, hint) {
  const hits = [];
  walk(dir, (p) => {
    if (!/\.(ts|tsx|mjs)$/.test(p)) return;
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    src.split('\n').forEach((line, i) => {
      if (re.test(line)) hits.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}:${i + 1}：${line.trim().slice(0, 88)}`);
    });
  });
  if (hits.length) {
    fails.push({ label, hits, hint });
  } else {
    notes.push(`✓ ${label}`);
  }
}

// ---------------------------------------------------------------- 1) 查询串不许裸转
// Fastify 对重复键给出数组，`req.query as Record<string,string>` 之后一个 .toUpperCase() 就是 500。
// 统一走 lib/http.ts 的 listQuery(req)。
scan(
  path.join('src', 'server', 'routes'),
  /req\.query\s+as\s+Record/,
  '查询串一律走 listQuery(req)，不许裸转 Record<string,string>',
  '重复参数名会变成数组，随后 .trim()/.toUpperCase() 直接 500。请改用 listQuery(req)。',
);

// ---------------------------------------------------------------- 2) 写必须排队
// 只匹配"同一行没有出现 queuedWrite / writeTx / withWriteQueue 包裹"的裸写。
// 真正的多行嵌套（回调换行写）这里抓不到，抓到的都是最常见的形状。
{
  const hits = [];
  walk(path.join('src', 'server'), (p) => {
    if (!p.endsWith('.ts')) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    if (rel.endsWith('db.ts') || rel.endsWith('writeQueue.ts')) return; // 队列自己与唯一入口
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    // 注意要用**原文**行来找豁免标记：上面的 src 是 codeOnly(...) 之后的版本，
    // 整行注释已经被剥掉了 —— 拿它去找写在注释里的标记，永远找不到（第一版就是这样，
    // 标了豁免却仍然被报违规）。
    const rawLines = fs.readFileSync(p, 'utf8').split('\n');
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      if (!/prisma\.[A-Za-z]+\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\s*\(/.test(line)) return;
      if (/queuedWrite|writeTx|withWriteQueue/.test(line)) return;
      // 显式豁免：往上找 4 行，看到"写队列豁免"就放过。
      // 目前只有一处该豁免 —— 启动时的"库可写"探针，它跑在 listen 之前、不存在并发，
      // 而且一旦排进队列就会被看门狗超时打挂，导致"压小上界测自愈"的自检连服务都起不来。
      // 有标记才放行，是为了让每一处豁免都在代码里留下可见的理由，而不是靠白名单文件。
      const near = rawLines.slice(Math.max(0, i - 6), i).join(' ');
      if (near.includes('写队列豁免')) return;
      hits.push(`${rel}:${i + 1}：${line.trim().slice(0, 88)}`);
    });
  });
  if (hits.length) fails.push({
    label: `所有写都排进写队列（单条写也要）`,
    hits,
    hint:
      'SQLite 只有一个写者。不排队的写既躲过看门狗计时（写路径卡死时自愈链数不到它），'
      + '也会在长事务占锁时变成 5 秒后的裸 500。单条包 queuedWrite(...)，多条走 writeTx(...)。见 services/writeQueue.ts。',
  });
  else notes.push('✓ 所有写都排进写队列（单条写也要）');
}

// ---------------------------------------------------------------- 3) 不许再出现转译器
// AGENTS.md 底线 8：不再引入 tsx/esbuild 这类"每个平台一份原生二进制"的依赖。
// 注意必须剥注释：否则会被"以前这里是 npx tsx"这类解释性注释自己命中。
{
  const hits = [];
  // 这两个文件的职责就是"检测这些字样"，它们的正则里必然含有被检测的字符串本身
  const SELF = ['scripts/conventions-check.mjs', 'scripts/package-check.mjs'];
  for (const dir of ['src', path.join('scripts'), 'prisma']) {
    walk(dir, (p) => {
      if (!/\.(ts|tsx|mjs|bat|sh)$/.test(p)) return;
      if (SELF.includes(path.relative(ROOT, p).replace(/\\/g, '/'))) return;
      const raw = fs.readFileSync(p, 'utf8');
      const isShell = /\.(bat|sh)$/.test(p);
      const text = isShell ? raw : codeOnly(raw);
      if ((isShell ? /tsx/ : /npx\s+tsx|node_modules[/\\]+tsx/).test(text)) {
        hits.push(path.relative(ROOT, p).replace(/\\/g, '/'));
      }
    });
  }
  if (hits.length) fails.push({ label: '代码里不再引用转译器 tsx', hits, hint: '服务端用 Node 原生类型剥离直接跑 .ts（见 AGENTS.md 底线 8）。' });
  else notes.push('✓ 代码里不再引用转译器 tsx');
}

// ---------------------------------------------------------------- 4) .mjs 里不许写 TS 标注
// Node 只在 .ts 里剥类型，.mjs 里的 `function f(): string` 是运行时 SyntaxError；
// 而 `tsc --noEmit` 也会检查 .mjs（allowJs 场景）或干脆不管 —— 两种情况都可能一路放行到运行才炸。
{
  const hits = [];
  for (const dir of ['src', path.join('scripts'), 'prisma']) {
    walk(dir, (p) => {
      if (!p.endsWith('.mjs')) return;
      const src = codeOnly(fs.readFileSync(p, 'utf8'));
      src.split('\n').forEach((line, i) => {
        if (/function\s+\w+\s*\([^)]*\)\s*:\s*\w/.test(line) || /:\s*(string|number|boolean|void|unknown)\s*[={]/.test(line)) {
          hits.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}:${i + 1}：${line.trim().slice(0, 80)}`);
        }
      });
    });
  }
  if (hits.length) fails.push({ label: '.mjs 文件里没有 TypeScript 类型标注', hits, hint: 'Node 不在 .mjs 里剥类型，写了标注是运行时 SyntaxError（本轮自愈链就断在这里）。把文件改成 .ts 或去掉标注。' });
  else notes.push('✓ .mjs 文件里没有 TypeScript 类型标注');
}

// ---------------------------------------------------------------- 5) 不许恒真断言
// "测了但不会失败"正是本项目定义的那类假绿；历史上出现过只截图不判定的界面自检。
scan(
  'scripts',
  /(?:check|assert|ok)\(\s*['"`][^'"`]+['"`]\s*,\s*(?:true|1)\s*[,)]/,
  '自检里没有恒真断言（check(..., true)）',
  '断言的第二个参数必须是真判据。写死 true 等于这条从没测过，而报告仍然是一片绿。',
);

// ---------------------------------------------------------------- 6) 相对导入必须写实际扩展名
// 与 docs-drift-check 里那条重复了一部分，这里补的是**跨行**与 .js 的形态：
// 服务端靠 Node 原生类型剥离跑 .ts，Node 不会把 ./foo.js 猜成 ./foo.ts。
{
  const hits = [];
  walk('src', (p) => {
    if (!/\.(ts|tsx)$/.test(p)) return;
    const src = fs.readFileSync(p, 'utf8');
    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)\.js['"]/g)) {
      hits.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}：${m[0]}`);
    }
  });
  if (hits.length) fails.push({ label: '相对导入不写 .js（必须写实际文件名）', hits, hint: 'Node 不会把 ./x.js 猜成 ./x.ts；tsc 两种都放过，所以类型检查全绿而生产一启动就 ERR_MODULE_NOT_FOUND。' });
  else notes.push('✓ 相对导入不写 .js（必须写实际文件名）');
}

// ---------------------------------------------------------------- 输出
for (const n of notes) console.log('  ' + n);
if (fails.length) {
  console.log(`\n✗ 工程约定自检：${fails.length} 条规则不通过`);
  for (const f of fails) {
    console.log(`\n【${f.label}】${f.hits.length} 处`);
    for (const h of f.hits.slice(0, 12)) console.log('    - ' + h);
    if (f.hits.length > 12) console.log(`    … 另有 ${f.hits.length - 12} 处`);
    console.log('  → ' + f.hint);
  }
  process.exit(1);
}
console.log(`\n✓ 工程约定自检通过（${notes.length} 条规则）`);
