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
  // 递归传进来的是**绝对路径**，不能再和 ROOT 拼一次。
  // 原来拼成了 `D:\Dev\wms\D:\Dev\wms\src\server\routes` → existsSync 为 false → 直接 return，
  // 于是"只扫子目录"的几条规则（写排队、tsx 残留、.mjs 标注、AuditLog 读取）
  // **只看得到目录第一层的文件，子目录一个都没扫**，却照样打印 ✓。
  // 这是一条会永久绿的死检查，比没有检查更糟 —— 它让人以为有人在守。
  const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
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
// 判据要回看前几行：`await queuedWrite(() =>` 常常独占一行，下一行才是 `prisma.xxx.create(...)`。
// 只看同一行会把**已经排队**的调用误报成违规（第一版就误报了 lib/audit.ts 和 users.ts）。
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
      // 跨行回看 3 行：`await queuedWrite(() =>` 单独占一行、下一行才是 prisma.xxx 的写法很常见
      // （只看同一行的话，`lib/audit.ts`、`users.ts` 这类**已经排队**的调用会被误报）。
      const near = rawLines.slice(Math.max(0, i - 3), i + 1).join(' ');
      if (/queuedWrite|writeTx|withWriteQueue|deleteExpired/.test(near)) return;
      // 显式豁免：标记写在注释里（"写队列豁免"），所以要回看**原文**而不是剥掉注释的文本。
      // 该豁免的现有三处，理由同一条：**跑在 `listen()` 之前，不存在并发**，
      // 而排进队列就等于把它们送进"看门狗超时 → 自杀 → 启动中止"的射程
      // （崩溃自愈自检把上界压到 1 毫秒时必然撞上）：
      //   · `startup.ts` 的"库可写"探针
      //   · `backup.ts` 的 `snapshotIfVersionChanged` 两处写 `app.lastVersion`（第二次还只在版本真变时才写）
      // 加新豁免时必须能说出"为什么那一刻没有并发"，说不出就该排队。
      // 而且一旦排进队列就会被看门狗超时打挂，导致"压小上界测自愈"的自检连服务都起不来。
      // 有标记才放行，是为了让每一处豁免都在代码里留下可见的理由，而不是靠白名单文件。
      if (rawLines.slice(Math.max(0, i - 6), i).join(' ').includes('写队列豁免')) return;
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

// ---------------------------------------------------------------- 7) 路由层不许直接改库存
// docs/扩展开发指南.md 的"路由层不许直接改库存"以前只是句话。
// 判据要精确：`tx.serialItem.updateMany(...)` 在 writeTx 里是**合法的**（移库就是这么做的），
// 不合法的是拿全局 `prisma.` 直接改那三张表 —— 那意味着事务边界在路由里、
// 而路由没法保证"流水 + 余额 + 状态"三步同生同死。
{
  const hits = [];
  walk(path.join('src', 'server', 'routes'), (p) => {
    if (!p.endsWith('.ts')) return;
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    src.split('\n').forEach((line, i) => {
      if (/prisma\.(stockLedger|stockBalance|serialItem)\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\s*\(/.test(line)) {
        hits.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}:${i + 1}：${line.trim().slice(0, 88)}`);
      }
    });
  });
  if (hits.length) fails.push({ label: '路由层不直接改库存（走 services/stock.ts 或事务内的 tx）', hits, hint: '绕过服务层就会漏掉事务边界：流水写了、余额没动，或状态改了、机器还挂着旧单号。事务内用 tx.xxx 是合法的，全局 prisma.xxx 不是。' });
  else notes.push('✓ 路由层不直接改库存（走 services/stock.ts 或事务内的 tx）');
}

// ---------------------------------------------------------------- 8) 审计日志不被当业务数据读
// 底线 6 的机械版：`AuditLog` 有保留期清理（默认 730 天），
// 任何"界面上要长期看到的东西"都必须有自己的表。`LocationMove` 就是这么来的。
// 以前 /history/moves 查的是 AuditLog.detail 的 JSON —— 审计一被清理，业务历史**静默消失且不报错**。
{
  const ALLOW = ['audit.ts']; // routes/audit.ts 就是审计查询页，合法
  const hits = [];
  walk(path.join('src', 'server'), (p) => {
    if (!p.endsWith('.ts')) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    if (rel.endsWith(path.join('routes', 'audit.ts').replace(/\\/g, '/')) || ALLOW.includes(path.basename(p))) return;
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    const rawLines = fs.readFileSync(p, 'utf8').split('\n'); // 标记在注释里，必须用原文找
    src.split('\n').forEach((line, i) => {
      if (!/(prisma|tx)\.auditLog\.(findMany|findFirst|findUnique|count|groupBy)\s*\(/.test(line)) return;
      // 保留期清理本身必须按 id 批量查出来再删，那是审计的**维护路径**而不是业务读取，
      // 所以给它一个显式标记位（同样写在注释里，回看原文才找得到）。
      const nearby = rawLines.slice(Math.max(0, i - 6), i).join(' ');
      if (nearby.includes('审计豁免')) return;
      hits.push(`${rel}:${i + 1}：${line.trim().slice(0, 88)}`);
    });
  });
  if (hits.length) fails.push({ label: '业务查询不读 AuditLog（它有保留期清理）', hits, hint: '要回答"谁在什么时候干了什么"才用审计日志；界面上要长期展示的东西必须有自己的表（见 AGENTS.md 底线 6 与 LocationMove 的来历）。' });
  else notes.push('✓ 业务查询不读 AuditLog（它有保留期清理）');
}

// ---------------------------------------------------------------- 9) 文件行数棘轮
// docs/审查标准.md 写了"400 行软上限 / 800 行硬上限"，但一直只有这句话、没有断言，
// 所以它只会朝一个方向漂：巨页越滚越大，而拆分永远是"以后再说"。
// 做成**棘轮**而不是硬阈值：现存超标文件逐个登记当前行数，只许降不许升；
// 硬阈值会把 Inbound/History 这种历史巨页直接判红，等于宣布自检永远不可能绿。
// 新文件超过 400 行则直接失败 —— 要么拆开，要么显式登记并说明理由。
const SIZE_SOFT = 400;
// 上调任何一行都必须在提交说明里写清为什么（2026-11-28 唯一一次上调：Stocktake 765→775，
// 给 web 开 noUncheckedIndexedAccess 时把 `Record<string, …>` 的状态字典换成具名键 + 取值助手）。
// 拆完就把那一行删掉，别留着当"已处理"的假凭证（2026-11-28 删了两行：
// services/stock.ts 1051 按业务动作切进 services/stock/ 六片，最大 199 行；
// routes/stock.ts 807 按端点切进 routes/stock/ 五片，最大 331 行，注册语句仍留在原文件）。
// 2026-11-28 又降一刀：Settings.tsx 799→632 —— 「系统状态」那块（三个只读端点的表 + 对账标签）
// 切进 web/src/components/SystemStatusCard.tsx（182 行）。切法仍是"按可见块"，
// 这块的边界特别干净：它只读、不写、不碰表单。
// 2026-11-29 删掉一行：routes/history.ts 462 → 108，按**依赖不同**切进 routes/history/ 三片
// （query 取数 170 / sheets 表形状 77 / moves 原生 SQL 与批次折叠 141），
// 端点注册全部留在原文件的字面量里 —— 挪走就会被 docs-drift 的静态扫描看不见，文档可以随便漂。
// 2026-11-29 第二刀，同一套切法：routes/inbound.ts 499 → 236，切进 routes/inbound/ 四片
// （list 列表筛选 28 / draft 入参契约与草稿校验 100 / quick 粘贴入库 128 / return 退货入库 102）。
// 这里也不按端点切：八个端点里真正有逻辑的只有建单/改单/粘贴/退货四条，而它们的依赖本来就没有交集
// （校验与跨单据占位 / Excel 整行解析 + 型号 upsert / SN 反查 + 当初入库人）。按端点切只会得到
// 四个两行的薄文件；按依赖切之后，注册那一侧只剩 parse → 调实现 → 写审计 → 拼响应。
// 2026-11-29 第三刀，前端第一刀：Locations.tsx 490 → 205，切的是**要不要碰渲染**这一条线，
// 状态层（选择状态 / 取数 / 变更 / 危险确认 / 弹窗开关）进 pages/locations/useLocationsState.tsx，
// 根文件只剩 Tab 布局 + 可视块装配。这一页的可见块早就拆过了（同目录九个组件），
// 所以剩下的能切的只有状态层 —— 这个形状也是后面六个前端巨页的切法（见 docs/架构.md）。
// 2026-11-29 第四刀，同一形状：Inbound.tsx 576 行 → 311 行，状态层进 pages/inbound/useInboundState.tsx（304 行），
// 跨文件引用的类型另放 pages/inbound/types.ts（45 行）：原先 InboundPanels.tsx 反向
// `import type { QuickResult } from '../Inbound'`，类型住在页面根文件里，页面一变薄它就断。
// 这一页没有"展示块"可切了（那五块 11-28 已切走），剩下的可切物只有状态层。
// 2026-11-29 第五刀：Users.tsx 500 → 330，同一形状（状态层 pages/users/useUsersState.tsx 190 行，
// 角色三张表 + 类型 pages/users/types.ts 54 行）。这一页是"编辑甲再编辑乙会把甲的角色写给乙"
// 那个真缺陷的现场，动它之前 `users-crud` 那条界面自检已在守，切完照跑。
// 2026-11-29 第六刀，服务端：index.ts 463 → 241，按**依赖不同**切三片
// （request-handlers.ts 请求体解析与错误映射 80 / startup.ts 启动自检与横幅 122 / lan-url.ts 局域网地址 79）。
// /api/health 与 /api/system/shutdown 两个顶层端点的注册、以及被三处动态 import 的 shutdown() 都留在
// index.ts —— docs-drift 只认这一层，挪走就等于把端点从文档门禁里摘掉。
// 顺带堵掉一处双真相：services/https.ts 里原本有一份逐字相同的 lanAddresses()，现在两边引同一份。
// 2026-11-29 第七刀：Screen.tsx 683 → 157。这一页早就切过两块（Trend / LocationHeatPanel），
// 剩下的 526 行里 470 行是渲染，所以一刀分成六片：状态层 useScreenState.tsx（163）+
// TopCards 192 / StatCards 94 / SidePanels 159 / ScreenModals 161，根文件只剩装配与 PANEL_H。
// 代价比前两刀大（同一家族 1083 → 1327 行，多 244）：分成五个文件就有五份文件头和 import 清单。
// 换到的是"改一张卡的间距不再要在四段 useQuery 之间跳"，以及这页的三块渲染各自能单独读懂。
// 2026-11-29 第八刀：Loans.tsx 692 → 106，状态层 useLoansState.tsx（231）+ 三片渲染
// （LoansHeader 汇总与筛选 128 / LoanTable 表格与 DueTag 226 / LoanModals 归还与续借 174）+ types.ts 68。
// 这一刀的失误值得记：删登记时手快把**没拆过的 Stocktake 775** 那一行也删了，
// 补回后才跑门禁 —— 删名单行要一次只删那一刀对应的那一行，别整段重写。
// 2026-11-29 第九刀：Outbound.tsx 592 → 111，状态层 useOutboundState.tsx（259）+ 三张卡
// （ScanCard 56 / VerifyCard 168 / ReasonCard 220）+ types.ts 36（TYPE_KEYS、MAX_RESOLVE、分组类型）。
// 这一刀又犯了一次"为了搬家新增机制"：初稿在状态层里凭空造了个 useOutboundOptions hook 把两份下拉
// 包起来 —— 那是原文件里没有的东西，已退回成原样的 useQuery + useMemo。
// 2026-11-29 第十刀：Settings.tsx 632 → 73。这一页本来就有三个内部组件（BackupSection / AuditSection /
// 页面装配），切法只是把整块搬进 settings/ 目录（constants.ts 106 / BackupSection 262 / AuditSection 196），
// 所以没有 props 化带来的胶水：631 → 637 行，只多 6 行。
// 这一刀多做了机器核对：四段正文与搬家前逐行比，只允许多出 import 与 export 行，结果全部逐字节一致。
// **搬整块文件比搬重写过的 JSX 好证明**，剩下的巨页优先用这种切法。
// 2026-11-29 收口：Stocktake.tsx 775 → 52（状态层 349 + 三块渲染 + types.ts 95），名单清空。
// **从现在起这张表应当一直是空的**：400 行软限对全仓库生效，新文件超线就当场拆开，不再登记。
// 真要往这里加一行，提交说明必须写清为什么不能拆（上一刀拆到这里为空，就是不给例外留口子）。
const SIZE_BASELINE = {
};
{
  const hits = [];
  const shrunk = [];
  const lineCount = (p) => fs.readFileSync(p, 'utf8').split('\n').length;
  for (const dir of ['web/src', path.join('src', 'server'), 'src/shared']) {
    walk(dir, (p) => {
      if (!/\.(ts|tsx)$/.test(p)) return;
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      const lines = lineCount(p);
      const cap = SIZE_BASELINE[rel];
      if (cap === undefined) {
        if (lines > SIZE_SOFT) {
          hits.push(`${rel}：${lines} 行，超过 ${SIZE_SOFT} 行软上限。要么拆开，要么在 SIZE_BASELINE 登记并说明为什么`);
        }
      } else if (lines > cap) {
        hits.push(`${rel}：${lines} 行 > 登记的 ${cap} 行（棘轮只许降不许升）`);
      }
    });
  }
  for (const [rel, cap] of Object.entries(SIZE_BASELINE)) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) {
      hits.push(`SIZE_BASELINE 登记的 ${rel} 已经不存在了，从名单里删掉`);
      continue;
    }
    const lines = lineCount(p);
    if (lines <= SIZE_SOFT) shrunk.push(`${rel} 已降到 ${lines} 行（登记的 ${cap}），可以从 SIZE_BASELINE 删掉`);
  }
  if (hits.length) fails.push({
    label: `文件行数棘轮（超过 ${SIZE_SOFT} 行的文件必须登记，且只许变短）`,
    hits,
    hint:
      '巨页的问题是"改一处要在两个 Tab 和四个弹窗之间滚上滚下"，而它只会自己变大，不会自己变小。'
      + '拆的时候按可见块切（一页 → 状态层 + 每块一个组件），拆完把 SIZE_BASELINE 里那一行删掉或调低。'
      + '参考 web/src/pages/locations/ 的拆法与回归网（scripts/ui-check.mjs 的 locations-* 步骤）。',
  });
  else notes.push(`✓ 文件行数棘轮（登记 ${Object.keys(SIZE_BASELINE).length} 个历史巨页，只许降不许升）`);
  for (const s of shrunk) notes.push(`  · ${s}`);
}

// ---------------------------------------------------------------- 10) 分页配置不许就地写
// 九个页面各写过一遍同样的九行 antd 分页配置，只有 total 与量词不同：
// showSizeChanger / pageSizeOptions / "换每页条数要连着把页码重置"这些真规则被抄了九份，
// 漏一处的表现是"某个页面换每页条数没反应"，不会报错。收进 ui/pagination.ts 的 tablePagination()。
{
  const hits = [];
  for (const dir of ['web/src']) {
    walk(dir, (p) => {
      if (!/\.tsx$/.test(p)) return;
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      if (rel === 'web/src/ui/pagination.ts') return;
      const src = fs.readFileSync(p, 'utf8');
      for (const key of ['showSizeChanger', 'pageSizeOptions', 'showTotal']) {
        const re = new RegExp(`(^|\\s)${key}:`, 'gm');
        src.split('\n').forEach((line, i) => {
          if (re.test(line)) hits.push(`${rel}:${i + 1} 就地写了 \`${key}\``);
        });
      }
    });
  }
  if (hits.length) fails.push({
    label: '表格分页只走 ui/pagination.ts 的 tablePagination()',
    hits,
    hint:
      '分页的真规则（可换每页条数、可选档位、换档位时页码一起改、文案「共 N <量词>」）只有一份。'
      + '接口分页：`pagination={tablePagination({ page, pageSize, total, unit: \'台\', setPage, setPageSize })}`；'
      + '本地小表（没有页码 state）：`pagination={localPagination({ pageSize: 50, unit: \'行\' })}`。'
      + '行为网是 `test:ui` 的 pagination-size 步骤（先造 24 台再翻页/换档位，档位从下拉文案里读、不写死数字）。',
  });
  else notes.push('✓ 表格分页只走 tablePagination()');
}

// ---------------------------------------------------------------- 11) 输入框不许留着浏览器的"记忆填充"
// 用户报的是"搜索框里弹出一串以前输过的值"：那既不是本系统的历史，也没人清理过，
// 还会把上一个人输的内容留给下一个人（共用工位时是真串味）。
// 密码框不算这一类 —— 那是密码管理器该干的活，`current-password`/`new-password`
// 是让浏览器能存/填凭据的语义，关掉等于把登录体验砸了。
//
// 属性经常换行写，所以按 JSX **起始标签的完整属性区间**读，不能逐行正则
// （逐行正则会把 `<Input\n  placeholder=...>` 判成"没写 autoComplete"，也会漏掉写在第二行的）。
{
  /** 登录页的账号框与密码框配对，供密码管理器使用，不是"记忆填充" */
  const CREDENTIAL_FILES = new Set(['web/src/pages/Login.tsx']);
  const OFF_OK = new Set(['off']);
  const PWD_OK = new Set(['current-password', 'new-password']);
  const hits = [];

  /** 从 `<` 处读到深度 0 的 `>`，返回起始标签原文（跳过字符串内的括号与尖括号） */
  const openingTag = (src, start) => {
    let depth = 0;
    let quote = '';
    for (let i = start; i < src.length; i++) {
      const c = src[i];
      if (quote) {
        if (c === quote) quote = '';
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === '{' || c === '(' || c === '[') depth++;
      else if (c === '}' || c === ')' || c === ']') depth--;
      else if (c === '>' && depth === 0) return src.slice(start, i + 1);
    }
    return src.slice(start, start + 500);
  };

  walk('web/src', (p) => {
    if (!/\.tsx$/.test(p)) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    const re = /<(Input|AutoComplete)(?:\.(TextArea|Search|Password))?\b/g;
    let m;
    while ((m = re.exec(src))) {
      const [, base, sub] = m;
      const tag = sub ? `${base}.${sub}` : base;
      const line = src.slice(0, m.index).split('\n').length;
      const open = openingTag(src, m.index);
      const got = /autoComplete\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(open);
      const val = got ? (got[1] ?? got[2]) : null;
      if (sub === 'Password') {
        if (!PWD_OK.has(val ?? '')) hits.push(`${rel}:${line} <${tag}> 的 autoComplete=${val === null ? '（没写）' : `"${val}"`}，密码框必须是 current-password/new-password`);
        continue;
      }
      if (val === null) {
        hits.push(`${rel}:${line} <${tag}> 没写 autoComplete → 浏览器会记忆填充以前输过的值`);
      } else if (!OFF_OK.has(val) && !(CREDENTIAL_FILES.has(rel) && val === 'username')) {
        hits.push(`${rel}:${line} <${tag}> 的 autoComplete="${val}"，记忆填充没关掉（非密码框只许 "off"）`);
      }
    }
  });

  if (hits.length) fails.push({
    label: '输入框关掉浏览器记忆填充（非密码框 autoComplete="off"）',
    hits,
    hint:
      '非密码的 Input / Input.TextArea / Input.Search / AutoComplete 一律 autoComplete="off"；'
      + '密码框用 current-password / new-password（那是密码管理器语义，不许关）。'
      + '登录页的账号框允许 username（与密码框配对）。新增输入框漏写会在这里点名到行。',
  });
  else notes.push('✓ 输入框关掉了浏览器记忆填充（非密码框一律 autoComplete="off"）');
}

// ---------------------------------------------------------------- 12) 破坏性操作的确认口令只许有一份定义
// 界面上写的口令和后端比对的是同一个字符串。抄两份的下场是"界面写着 A、后端要 B"，
// 而那种不一致不会报错，只会让人以为功能坏了。（`RestoreCard` 里原本就抄着
// `const PHRASE = '恢复数据'` —— 这条规则上线时第一次跑就把它点出来了。）
{
  const PHRASES = ['恢复数据', '升级系统', '回到上一版'];
  const ALLOWED = new Set(['src/shared/constants.ts']);
  const hits = [];
  // 只扫 src（前后端都扫）；scripts/ 里的自检**本来就该把期望口令写出来**，那是断言不是定义
  for (const dir of ['src', 'web']) {
    walk(dir, (p) => {
      if (!/\.(ts|tsx)$/.test(p)) return;
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      if (ALLOWED.has(rel)) return;
      const src = codeOnly(fs.readFileSync(p, 'utf8'));
      src.split('\n').forEach((line, i) => {
        for (const ph of PHRASES) {
          // 只认"整段字面量就是口令"的写法：`'恢复数据'`。
          // 提示文案里那种「逐字输入『恢复数据』」是长字符串的一部分，不该被抓
          if (new RegExp(`(['"\`])${ph}\\1`).test(line)) {
            hits.push(`${rel}:${i + 1} 把确认口令「${ph}」又抄了一份：请 import 共享定义（${[...ALLOWED].join(' / ')}）`);
          }
        }
      });
    });
  }
  if (hits.length) {
    fails.push({
      label: '破坏性操作的确认口令只许在 src/shared 定义一份',
      hits,
      hint:
        '「恢复数据」在 src/shared/constants.ts。（「升级系统」/「回到上一版」原来在 src/shared/upgrade.ts，随小包升级功能于 2026-12-01 移除。）'
        + '界面提示与后端比对必须是同一个字符串 —— 抄两份时改一处不会报错，只会变成界面写着 A、后端要 B。',
    });
  } else notes.push('✓ 破坏性操作的确认口令只有一份定义');
}

// ---------------------------------------------------------------- 13) 批量写事务必须显式传超时
// Prisma 交互式事务**默认 5 秒**，而"一次盘亏开 8000 台"这种批量确认就是会跑过 5 秒：
// 报出来是 P2028「Transaction not found」，界面上只剩一句"服务器内部错误"
// （2026-11-29 实测：8000 台在第 5.09 秒整失败，135 台却成功 —— 数量决定炸不炸）。
// 这几个文件里的写事务都可能一次上千行，所以每一个 writeTx 都必须显式带上超时。
// 判据是把 `writeTx(` 后面配对的括号整段取出来看有没有 TX_OPTIONS ——
// 只看同一行会把"参数换行写"的正常写法误报成违规（第 2 条规则已经为此回看过 3 行）。
{
  const BULK_TX_FILES = [
    'src/server/routes/inbound.ts',
    'src/server/routes/outbound.ts',
    'src/server/routes/stocktakes.ts',
    'src/server/routes/inbound/quick.ts',
    'src/server/routes/inbound/return.ts',
    'src/server/routes/stock/movement.ts',
  ];
  const hits = [];
  for (const rel of BULK_TX_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      hits.push(`${rel} 不存在（规则 13 的文件清单需要更新）`);
      continue;
    }
    const src = codeOnly(fs.readFileSync(abs, 'utf8'));
    let from = 0;
    for (;;) {
      const at = src.indexOf('writeTx(', from);
      if (at < 0) break;
      let depth = 1;
      let j = at + 'writeTx('.length;
      while (j < src.length && depth > 0) {
        if (src[j] === '(') depth++;
        else if (src[j] === ')') depth--;
        j++;
      }
      const call = src.slice(at, j);
      const line = src.slice(0, at).split('\n').length;
      // 确认/撤销这些服务自己会带超时（confirmInboundOrder(id, ctx, tx) 那种不算独立事务）；
      // 这里只管"本文件自己开的 writeTx"
      if (!call.includes('TX_OPTIONS')) hits.push(`${rel}:${line} 这个 writeTx 没显式传超时（Prisma 默认 5 秒）`);
      from = j;
    }
  }
  if (hits.length) {
    fails.push({
      label: '批量入口里的写事务必须显式传 TX_OPTIONS',
      hits,
      hint:
        '这些 writeTx 一次可能写上千行（粘贴入库、按盘亏开单、批量移库）。默认 5 秒不是保护，只是把'
        + '"批量就是失败"藏起来。加第二个参数 writeTx(fn, TX_OPTIONS)（见 services/stock/shared.ts）。',
    });
  } else notes.push('✓ 批量入口的写事务都显式传了超时');
}

// ---------------------------------------------------------------- 14) 表单取值必须走 validateOrNone
// 随机漫游抓到过一条真缺陷：`await form.validateFields()` 的拒绝没人接，
// 校验失败时浏览器留一条**未处理的 Promise 拒绝**（控制台只有一个 `Object`，连消息都没有）。
// 人平时都是填完整了才点提交，所以这条分支在界面层从来没被走过 —— 而 `test:ui` 全绿。
// 漫游能撞到它，但"再写一遍裸 await"这种事当场点名比等随机撞更便宜。
{
  const hits = [];
  walk(path.join('web', 'src'), (p) => {
    if (!/\.(ts|tsx)$/.test(p)) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    if (rel.endsWith('utils.ts')) return; // 唯一该出现的地方就是 validateOrNone 自己
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    src.split(String.fromCharCode(10)).forEach((line, n) => {
      if (!/await\s+[A-Za-z0-9_.]*[Ff]orm\.validateFields\s*\(/.test(line)) return;
      if (line.includes('catch')) return;
      hits.push(`${rel}:${n + 1}：${line.trim().slice(0, 88)}`);
    });
  });
  if (hits.length) {
    fails.push({
      label: '表单取值必须走 validateOrNone（别裸 await validateFields）',
      hits,
      hint:
        '裸 await 在校验失败时会留下未处理的 Promise 拒绝（控制台只有一个 Object）。' +
        '改成 `const values = await validateOrNone(form); if (values === null) return;`（web/src/utils.ts）。' +
        '它只接住带 errorFields 的校验拒绝，其它异常照原样抛 —— 别用 .catch(() => null) 一把吞。',
    });
  } else notes.push('✓ 表单取值都走 validateOrNone（校验失败不再留未处理的拒绝）');
}

// ---------------------------------------------------------------- 15) 长 IN 列表不许和否定过滤写在同一层
// 2026-11-29 实测（.artifacts 里两份探针脚本，结论抄在这儿）：
//   `serialId: { in: [...] }` + `bizNo: { not: ... }` 写在**同一层**时，撤销 2000 台的退货入库单
//   直接 500 —— P2029「参数超限，本该拆成多条查询，但你用了否定过滤所以拆不了」。999 台过、1000 台崩。
//   同一个 IN 去掉 not 之后到 8000 都照过；而把 not 挪进关系里（`line: { orderId: { not: … } }`，
//   即 orderSerials.ts 的 findDraftHold）也照过 8000。**所以限制不是 SQLite 的，是 Prisma 拆分器的，
//   且只针对"同层否定"**。这类东西不看一次报错永远不会知道，而它又正好是"台数决定炸不炸"那一类。
// 行为断言（e2e 那条 1500 台）只守得住已经改过的两处；这条静态规则守的是"再写第三处"。
{
  const hits = [];
  /** 从位置 k 往前找包住它的那个 `{`，再配对回来，返回该对象字面量的文本（含花括号） */
  function enclosingObject(src, k) {
    let depth = 0;
    let start = -1;
    for (let i = k; i >= 0; i--) {
      if (src[i] === '}') depth++;
      else if (src[i] === '{') {
        depth--;
        if (depth < 0) {
          start = i;
          break;
        }
      }
    }
    if (start < 0) return null;
    let d = 0;
    for (let i = start; i < src.length; i++) {
      if (src[i] === '{') d++;
      else if (src[i] === '}') {
        d--;
        if (d === 0) return src.slice(start, i + 1);
      }
    }
    return null;
  }
  /** 只看这一层的直接子键（嵌套进去的不算 —— 关系里的 not 实测是可以拆的） */
  function directSiblings(objText) {
    const body = objText.slice(1, -1);
    const out = [];
    let d = 0;
    let seg = '';
    for (const ch of body) {
      if (ch === '{' || ch === '[' || ch === '(') d++;
      else if (ch === '}' || ch === ']' || ch === ')') d--;
      else if (ch === ',' && d === 0) {
        out.push(seg);
        seg = '';
        continue;
      }
      seg += ch;
    }
    out.push(seg);
    return out.map((s) => /^\s*([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(s)).filter(Boolean).map((m) => [m[1], m[2].trim()]);
  }
  walk(path.join('src'), (p) => {
    if (!/\.(ts)$/.test(p)) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    const re = /([A-Za-z_$][\w$]*)\s*:\s*\{\s*(in|notIn|nin)\s*:/g;
    let m;
    while ((m = re.exec(src))) {
      const obj = enclosingObject(src, m.index);
      if (!obj) continue;
      const neg = directSiblings(obj).find(([, v]) => /^\{\s*(not|notIn|nin)\s*:/.test(v));
      if (!neg) continue;
      const line = src.slice(0, m.index).split(String.fromCharCode(10)).length;
      hits.push(`${rel}:${line} —— 「${m[1]}: { ${m[2]}: … }」和「${neg[0]}: { not… }」写在同一层`);
    }
  });
  if (hits.length) {
    fails.push({
      label: '同层的 in + not 会让 Prisma 放弃拆分查询（1000 条即 P2029）',
      hits,
      hint:
        '把否定条件挪到 JS 里过滤（inbound-cancel 用的是 validLedgerRows(rows, order.orderNo)，'
        + '它本来就会排除本单自己），或者把 not 放进关系过滤里（`line: { orderId: { not: … } }` 实测可拆）。'
        + '别靠缩小 IN_CHUNK 绕过去：那条线在拆分器里，不在 SQLite 里。',
    });
  } else notes.push('✓ 没有"同层 in + not"的查询（P2029 那个 1000 条硬线不会被写出来）');
}

// ---------------------------------------------------------------- 16) 每个弹窗都得登记谁在守它
// `walk-dialogs.mjs` 那张枚举表是手写的，于是有一个必然的漏洞：**新增一个弹窗、忘了登记，
// 什么都不会红** —— 台账只是少几个控件，而少掉的正好是"没人碰过的那间房"。
// 2026-11-29 第一次把这张表和源码对账就抓到三个真窟窿：顶栏「修改密码」和「退出登录」
// 从来没被任何自检点开过（全仓 grep 这两个词只命中界面自己的文案），
// 入库页草稿那一列的「作废」只断言了按钮存在、没断言点下去是什么，
// 而单据中心的补打标签弹窗在入口搬家之后就成了没人管的孤儿。
// 判据要能自己证明自己没失效，所以除了逐文件对账，还钉两条非空断言：
// 扫到的弹窗总数少于 30 就红（正则被改坏时会静悄悄扫出 0 个，然后一路放行）。
{
  const { DIALOGS, WALK_ASK, POPUP_COVER } = await import('./walk-dialogs.mjs');
  const POPUP_RE = /<Modal\b|<Drawer\b|<Popconfirm\b|modal\.confirm\(|Modal\.confirm\(|modal\.warning\(|Modal\.warning\(/g;
  const found = new Map();
  walk(path.join('web', 'src'), (p) => {
    if (!/\.tsx?$/.test(p)) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    const hits = src.match(POPUP_RE);
    if (hits?.length) found.set(rel, hits.length);
  });

  const UI_STEPS = fs.readFileSync(path.join(ROOT, 'scripts', 'ui-check.mjs'), 'utf8');
  const MOBILE_STEPS = fs.readFileSync(path.join(ROOT, 'scripts', 'mobile-check.mjs'), 'utf8');
  const total = [...found.values()].reduce((a, b) => a + b, 0);
  // 非空断言：扫描本身没干活就等于这条规则不存在
  if (total < 30) {
    fails.push({
      label: '弹窗登记对账没扫到足够的弹窗（判据本身失效）',
      hits: [`扫到 ${total} 处，少于 30`],
      hint: '要么是正则被改坏了，要么是 web/src 真的空了 —— 两种都不能让这条门禁继续打印 ✓。',
    });
  }

  /** by 里的说法必须查得到实物，写不出引用就只能写 gap（所以它是 async 的：FLOW 要读流程表） */
  async function tokenBad(tok) {
    if (/^DIALOGS:/.test(tok)) {
      const [, page, ...rest] = tok.split(':');
      const opener = rest.join(':');
      const hit = DIALOGS.find((d) => d.page === page
        && [d.opener, d.openerCell, d.aria, d.tab].filter(Boolean).some((x) => String(x).replace(/\s+/g, '') === opener.replace(/\s+/g, '')));
      return hit ? null : `DIALOGS 表里没有 ${page} 的入口「${opener}」`;
    }
    const ui = /^UI:([a-z0-9-]+)$/.exec(tok);
    if (ui) return UI_STEPS.includes(`step('${ui[1]}'`) ? null : `ui-check.mjs 里没有名为 ${ui[1]} 的步骤`;
    const mo = /^MOBILE:([a-z0-9-]+)$/.exec(tok);
    if (mo) return MOBILE_STEPS.includes(`step('${mo[1]}'`) ? null : `mobile-check.mjs 里没有名为 ${mo[1]} 的步骤`;
    const ck = /^CHECK:([\w.-]+):(.+)$/.exec(tok);
    if (ck) {
      const file = path.join(ROOT, 'scripts', ck[1]);
      if (!fs.existsSync(file)) return `scripts/${ck[1]} 不存在`;
      return fs.readFileSync(file, 'utf8').includes(ck[2]) ? null : `scripts/${ck[1]} 里找不到「${ck[2]}」这个控件名`;
    }
    const fl = /^FLOW:(.+)$/.exec(tok);
    if (fl) {
      const { FLOWS } = await import('./walk-flows.mjs');
      return FLOWS.some((f) => String(f.label).includes(fl[1])) ? null : `walk-flows.mjs 里没有标签含「${fl[1]}」的真动作流程`;
    }
    const fb = /^FORBID:(.+)$/.exec(tok);
    if (fb) return WALK_ASK.includes(fb[1]) ? null : `「${fb[1]}」不在 WALK_ASK 禁点名单里（那它就该被走查点开并登记）`;
    return `无法识别的引用写法「${tok}」（可用前缀：DIALOGS: / UI: / MOBILE: / CHECK: / FLOW: / FORBID:）`;
  }

  const bad = [];
  const gaps = [];
  for (const e of POPUP_COVER) {
    const n = found.get(e.src);
    if (n === undefined) {
      bad.push(`${e.src}：登记了 ${e.n} 个弹窗，但源码里一处都没扫到（弹窗被删了？表要一起删）`);
      continue;
    }
    if (n !== e.n) bad.push(`${e.src}：源码里有 ${n} 处弹窗，登记表写的是 ${e.n}`);
    if (!Array.isArray(e.what) || e.what.length !== e.n) {
      bad.push(`${e.src}:what 有 ${(e.what ?? []).length} 条，和 n=${e.n} 对不上（每个弹窗都得单独说清是什么）`);
    }
    for (const tok of e.by ?? []) {
      const why = await tokenBad(tok);
      if (why) bad.push(`${e.src}：by 里的「${tok}」查不到实物 —— ${why}`);
    }
    if (e.gap) {
      if (String(e.gap).length < 10) bad.push(`${e.src}：gap 只写了「${e.gap}」，说不清为什么没人守`);
      gaps.push(`${e.src} —— ${e.gap}`);
    }
  }
  for (const [rel, n] of found) {
    if (!POPUP_COVER.some((e) => e.src === rel)) bad.push(`${rel}：源码里有 ${n} 处弹窗，登记表里完全没有这一项（新增的弹窗没人守，也没人说明为什么不守）`);
  }

  if (bad.length) {
    fails.push({
      label: '有弹窗没登记谁在守它（walk-dialogs 的 POPUP_COVER 与源码不一致）',
      hits: bad,
      hint:
        '在 scripts/walk-dialogs.mjs 的 POPUP_COVER 里补一条：src / n / what（每个弹窗是什么）/ by（谁在守）。'
        + ' by 的写法必须是查得到实物的引用：DIALOGS:<页面>:<入口> · UI:<步名> · MOBILE:<步名> · '
        + 'CHECK:<脚本名>:<控件名> · FORBID:<禁点标签>。确实没人守就写 gap，并写清为什么不守（gap 每次跑都会打印出来）。',
    });
  } else {
    notes.push(
      `✓ 弹窗登记齐全（${total} 处 / ${found.size} 个文件，${gaps.length} 处写明由谁守或为何不守）`
      + (gaps.length ? `\n      未点开的弹窗：\n        - ${gaps.join('\n        - ')}` : ''),
    );
  }
}

// ---------------------------------------------------------------- 17) CHANGELOG 的分隔线后面必须有标题
// 今天三次撞上同一个 Edit 失误：用"在某节标题之前插入新节"的写法改 CHANGELOG，
// `new_string` 结尾只写了 `---` 没把下一节的标题写回去 —— 标题静默消失、正文还在，
// 目录里少一节而全文看起来没毛病。人眼查不出这种缺失，所以给它一条断言。
{
  const src = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').split('\n');
  const hits = [];
  let fence = false;
  src.forEach((line, i) => {
    if (line.startsWith('```')) { fence = !fence; return; }
    if (fence || line.trim() !== '---') return;
    let k = i + 1;
    while (k < src.length && src[k].trim() === '') k += 1;
    const next = k < src.length ? src[k] : '<文件结束>';
    if (!/^#{1,4} /.test(next)) {
      hits.push(`CHANGELOG.md:${i + 1} —— 分隔线后面不是标题（${next.slice(0, 40)}），大概率是上一节被吃掉的那行标题`);
    }
  });
  // 反向也要查：每节标题前面得有分隔线。少了它，"插到某一节末尾"这类操作会静默插错节
  // （本轮就因此把一段补记插到了别的节里）—— 而只看"分隔线后面有没有标题"抓不到这种缺失。
  const heads = [];
  let fence2 = false;
  src.forEach((line, i) => {
    if (line.startsWith('```')) { fence2 = !fence2; return; }
    if (fence2 || !/^## /.test(line)) return;
    heads.push(i);
  });
  for (const h of heads.slice(1)) {
    let k = h - 1;
    while (k >= 0 && src[k].trim() === '') k -= 1;
    if (k < 0 || src[k].trim() !== '---') {
      hits.push(`CHANGELOG.md:${h + 1} —— 这一节前面没有 \`---\` 分隔线（${src[h].slice(0, 40)}）`);
    }
  }

  // 非空断言：一条规则如果什么都扫不到，得能看出是"文件变了"还是"判据空转"
  const seps = src.filter((l) => l.trim() === '---').length;
  if (seps < 5) {
    fails.push({
      label: 'CHANGELOG 分隔线对账没干活（扫到的分隔线少于 5 条）',
      hits: [`实际 ${seps} 条`],
      hint: '要么文件格式变了，要么这条判据该跟着改读法 —— 别让它悄悄变成一条永远绿的检查。',
    });
  } else if (hits.length) {
    fails.push({
      label: 'CHANGELOG 里有分隔线后面没有标题（标题被编辑吃掉了）',
      hits,
      hint:
        '两种缺失分开补：分隔线后面没有标题 → 把那一节的 `## 未发布 —— …` 标题补回去（正文里看不出来，只在目录少一节）；'
        + '标题前面没有分隔线 → 在该行上面补一行 `---`（否则"往某一节末尾插一段"会静默插到下一节里去）。',
    });
  } else {
    notes.push(`✓ CHANGELOG 的 ${seps} 条分隔线后面都有标题（没有整节标题被编辑吃掉）`);
  }
}

// ---------------------------------------------------------------- 18) 手机端自检必须逐页走到
// `scripts/mobile-check.mjs` 里"这一页要不要看"是**手写的一串 step()**，它不读导航表 ——
// 所以新加一个页面时，桌面那边（`test:walk` 的身份矩阵）会红，手机端不会：
// 390×844 的横向溢出恰恰是最容易只在新页面出现的那类问题。
// 而且本轮盘点时发现文档里"覆盖全部 15 页"对不上任何一种口径（NAV 13 页 / 页面组件 14 个 /
// mobile 的 step 15 个，其中两个不是页面）—— 手抄的数一多就等着漂，这里改成从 `AppShell.tsx` 现读。
{
  const { readNav } = await import('./lib/nav.mjs');
  // 必须过 `codeOnly`：把进页面的那一行注释掉，算不算"走过了"？不剥注释的话答案会是"算"
  // （变异测试就是这样撞出来的：`// await nav('系统设置');` 仍然被正则数进去）
  const src = codeOnly(fs.readFileSync(path.join(ROOT, 'scripts', 'mobile-check.mjs'), 'utf8'));
  const navs = readNav();
  const called = [...src.matchAll(/nav\('([^']+)'\)/g)].map((m) => m[1]);
  if (called.length < 8) {
    fails.push({
      label: '手机端覆盖对账没干活（`nav()` 调用少于 8 次）',
      hits: [`实际 ${called.length} 次`],
      hint: '要么 mobile-check 的写法变了（不再用 nav(标签) 进页面），要么它真的空了。两种都不能让它继续打印 ✓。',
    });
  } else {
    // 进页面只有两种合法证据：`nav('<标签>')`，或按路由 `goto(BASE + '/<key>')`。
    // **不能写成"标签名在文件里出现过"** —— 那第一版就是这么写的，`measure('系统设置')` 里
    // 就有这三个字，于是我把 `nav('系统设置')` 注释掉它照样打印 ✓（假绿）。
    // 登录后直接落地的那一页（库存大屏）不调任何跳转，用下面的例外名单点名它并写明理由。
    const LANDED = { '/screen': '登录后就落在这页，step(screen) 直接量它' };
    const entered = (n) => called.includes(n.label) || src.includes(`'${n.key}'`) || LANDED[n.key];
    const missed = navs.filter((n) => !entered(n));
    const stale = [...new Set(called)].filter((l) => !navs.some((n) => n.label === l));
    const hits = [
      ...missed.map((n) => `${n.key}（${n.label}）在导航表里，但 mobile-check 从没进过这一页`),
      ...stale.map((l) => `mobile-check 还在点「${l}」，可它已经不在导航表里了（页面改名或被删 —— 这一步会超时，却不会有人说为什么）`),
    ];
    if (hits.length) {
      fails.push({
        label: '手机端逐页覆盖与导航表不一致',
        hits,
        hint: '在 scripts/mobile-check.mjs 里补一个 step 并真的进这一页：`await nav(' + "'<菜单标签>'" + ')`，或按路由 `goto(BASE + "/<路由>")`。'
          + '登录后不用点就落地的那一页，写进本规则里的 LANDED 例外名单并写明理由。依据只有一份：web/src/ui/AppShell.tsx 的 NAV。',
      });
    } else {
      notes.push(`✓ 手机端逐页覆盖对得上导航表（NAV ${navs.length} 页全部走到：${called.length} 页靠 nav() 进，`
        + `其余靠路由或"登录后落地"的例外名单）`);
    }
  }
}

// ---------------------------------------------------------------- 19) 注入的假故障要登记，登记了要撤销
// `ui-check` 靠 `plannedFail` 告诉全局监听器"这条 5xx 是我自己造的"。两侧都会出错，而且都不是崩溃：
// 漏登记 = 一条正确行为被报成几十条故障（第一次跑就是这样冒出 32 条，人下一步就是去关断言）；
// **登记了忘了撤 = 后面每一步的真故障被一起吞掉**，那才是真的危险。
{
  const src = codeOnly(fs.readFileSync(path.join(ROOT, 'scripts', 'ui-check.mjs'), 'utf8'));
  const marks = [...src.matchAll(/step\('([a-z0-9-]+)'/g)];
  const segs = marks.map((m, i) => ({
    name: m[1],
    body: src.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : src.length),
  }));
  const hits = [];
  let injected = 0;
  let registered = 0;
  for (const s of segs) {
    const routes = (s.body.match(/page\.route\(/g) ?? []).length;
    // 不能写成 `plannedFail\s*=\s*(?!null)`：`\s*` 会回退成零宽，于是
    // `plannedFail = null` 也被当成"一次登记"（第一版就是这样，注释掉真的登记行它照样 ✓）
    const sets = (s.body.match(/plannedFail\s*=\s*([^;]+)/g) ?? []).filter((x) => !/= null\b/.test(x)).length;
    const resets = (s.body.match(/plannedFail\s*=\s*null/g) ?? []).length;
    injected += routes;
    registered += sets;
    if (routes && !sets) hits.push(`步骤 ${s.name}：有 ${routes} 处 page.route 注入，却一次 plannedFail 都没登记（这些 5xx 会被当成真故障报出来）`);
    if (sets && !resets) hits.push(`步骤 ${s.name}：登记了 plannedFail 却没有 \`plannedFail = null\`（漏到后面每一步，会把那几步的真故障一起吞掉）`);
  }
  if (segs.length < 20) {
    fails.push({
      label: 'plannedFail 对账没干活（切出的步骤少于 20 个）',
      hits: [`实际 ${segs.length} 个`],
      hint: 'ui-check.mjs 里 step 的写法变了，判据就切不开步骤了 —— 改读法，别让它一路打印 ✓。',
    });
  } else if (hits.length) {
    fails.push({ label: '注入的假故障与 plannedFail 登记不一致', hits, hint: '注入前后各加一句：`plannedFail = /该接口/` 与（在 finally 里）`plannedFail = null`。' });
  } else {
    notes.push(`✓ 注入的假故障与 plannedFail 一致（${segs.length} 个步骤，${injected} 处注入 / ${registered} 处登记，登记过的都在同一步撤掉）`);
  }
}

// ---------------------------------------------------------------- 20) 前端构建时效检查只有一份，而且必须被接上
// 2026-11-30：源码做完变异测试还原了、`dist/web` 却没重建，于是正式实例把带变异版本的界面服务了约 8 分钟，
// 期间接口全绿、`git status` 干净。判据现在在 `src/server/lib/web-fresh.ts` 一份，三处消费它。
// 这条规则守的是"别把它拆回两份、也别把某一处接线的代码删掉"。
{
  const hits = [];
  const need = [
    ['src/server/lib/web-fresh.ts', /export function webFreshness\(/, '判据本体（webFreshness）不见了'],
    ['scripts/lib/instance.mjs', /web-fresh\.ts/, '自检的按需重建没有复用判据本体（自己另写了一份扫描？）'],
    ['scripts/launch-hidden.mjs', /webFreshness\(/, '启动路径没接构建时效检查（发旧界面不会有人说）'],
    ['src/server/startup.ts', /describeFreshness\(/, '启动横幅没接构建时效检查'],
    ['src/server/index.ts', /webFreshnessCached\(/, '/api/health 没有 webStale 这个来源'],
  ];
  for (const [rel, re, why] of need) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      hits.push(`${rel} 不存在 —— 判据接线无法核对`);
      continue;
    }
    if (!re.test(fs.readFileSync(abs, 'utf8'))) hits.push(`${rel}：${why}`);
  }
  if (hits.length) {
    fails.push({
      label: '前端构建时效检查的接线不完整',
      hits,
      hint: '判据只写一份（src/server/lib/web-fresh.ts），启动脚本 / 自检重建 / 启动横幅 / 健康检查四处都调它。'
        + '少一处，就会出现"源码是干净的、服务的是旧构建"这种全绿却错着的状态。',
    });
  } else {
    notes.push('✓ 前端构建时效判据只有一份，且自检重建 / 启动 / 横幅 / 健康检查四处都接上了');
  }
}

// ---------------------------------------------------------------- 21) Prisma Client 必须与 schema 同步
// AGENTS 底线里那条"`migrate deploy` 不会重新生成 Client"的坑（2026-11-26：库是新结构、
// Client 是旧结构 → 每个接口 P2022 → 整套系统 500，而自检只报"覆盖：出库 0 次"）。
// 判据在 `src/server/lib/client-fresh.ts`：**比内容不比时间**（生成产物里带着 schema 的副本，
// Prisma 会重排空白与注释，所以归一成"去掉注释、压缩空白、排序的行集合"再比）。
// 这条放进 `check`，于是"改了 schema 忘了 generate"在开发期就会红，而不是等第一次写入。
{
  const { clientSchemaFreshness, describeClientFreshness } = await import('../src/server/lib/client-fresh.ts');
  const hits = [];
  const f = clientSchemaFreshness(ROOT);
  if (!f.hasBoth) {
    hits.push('缺 prisma/schema.prisma 或 node_modules/.prisma/client/schema.prisma —— 没 generate 过，运行时会在第一次查询时崩');
  } else if (!f.fresh) {
    hits.push(describeClientFreshness(f) ?? 'Client 与 schema 不一致');
  }
  for (const [rel, re, why] of [
    ['src/server/startup.ts', /clientSchemaFreshness\(/, '启动自检没接 Client 同步检查'],
    ['scripts/package.mjs', /clientSchemaFreshness\(/, '打包流程没接 Client 同步检查（会打出一个一打开就 500 的包）'],
  ]) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || !re.test(fs.readFileSync(abs, 'utf8'))) hits.push(`${rel}：${why}`);
  }
  if (hits.length) {
    fails.push({
      label: 'Prisma Client 与 schema.prisma 不同步（或检查没接上）',
      hits,
      hint: '跑 npm run db:migrate（它含 prisma generate）。**跑之前先停服务** —— 运行中的进程占着查询引擎 DLL，'
        + '替换会 EPERM，结果是"库新 Client 旧"。',
    });
  } else {
    notes.push('✓ Prisma Client 与 schema 同步，且启动自检与打包两处都接了这项检查');
  }
}

// ---------------------------------------------------------------- 22) 筛选区的「重置」必须 resetFields，不许 setFieldsValue(INITIAL)
// 2026-11-30 由界面走查新加的筛选流程当场抓到 `/query`：`INITIAL` 里只有 `status: 'IN_STOCK'`，
// 而重置写的是 `form.setFieldsValue(INITIAL)`。**`setFieldsValue` 只清它列出来的那几个键** ——
// 于是点完「重置」，列表查的是全部在库机器，型号 / CPU / 显卡 / 序列号那几格却还显示着上一次的条件。
// "界面写着条件、查的是另一套"不会报错，用户只会认为筛选坏了。
// `resetFields()` 回到 `<Form initialValues>`，以后在筛选卡里加字段不会漏（`setFilters(INITIAL)` 保留，
// 那半句才是查询口径）。行为侧由 `walk-flows` 的「每一页筛选区」那条盯着（重置后读界面）。
{
  const hits = [];
  let scanned = 0;
  walk(path.join(ROOT, 'web', 'src'), (p2) => {
    if (!/\.tsx?$/.test(p2)) return;
    scanned += 1;
    fs.readFileSync(p2, 'utf8').split('\n').forEach((l, i) => {
      if (/^\s*(\/\/|\*)/.test(l)) return;
      if (!/setFieldsValue\(\s*(INITIAL|\{\s*\})/.test(l)) return;
      hits.push(`${path.relative(ROOT, p2)}:${i + 1} ${l.trim().slice(0, 90)}`);
    });
  });
  if (scanned < 30) {
    fails.push({
      label: '「筛选重置」这条规则没扫到足够文件',
      hits: [`web/src 只扫到 ${scanned} 个 .ts/.tsx 文件`],
      hint: '目录写错或 `walk()` 坏了 —— 扫不到东西却打印 ✓ 就是假绿，比没有检查更糟',
    });
  } else if (hits.length) {
    fails.push({
      label: '筛选区的「重置」用 setFieldsValue(INITIAL) 而不是 resetFields()',
      hits,
      hint: '`setFieldsValue` 只清它列出的那几个键：漏掉的字段会在界面上继续显示着**已经不生效**的筛选条件。'
        + '改成 `form.resetFields()`（回到 `<Form initialValues>`），后面的 `setFilters(INITIAL)` 保留。',
    });
  } else notes.push(`✓ 筛选重置一律走 resetFields()（扫了 ${scanned} 个前端文件）`);
}


// ---------------------------------------------------------------- 23) 文案里"去某处改"必须指得到实物
// 2026-12-01 立这条的原因很具体：「修改这台机器」的抽屉写着"品牌 / 机型请到「基础资料 → 型号」改"，
// 而那一页**根本不存在** —— NAV 的「基础资料」分组里只有客户管理，`Product` 整张表没有任何界面入口
// （`POST /products`、`PUT /products/:id` 都有，消费者是零）。这类谎不会报错：用户按文案点过去找不到
// 地方，只能回来问人；而写文案的人（我）是照着"应该有这一页"的想象写的。
//
// 判据：指路短语（"到 / 去 / 在 / 请到 + 「X」+ 改 / 补 / 维护 / 填 / 查"）里 **最后那一段** 的名字，
// 必须是**点得到的地方** —— NAV 的页面 / 分组，或下面 `EXTRA_PLACES` 显式登记过的界面地名。
//
// 为什么不自动把源码里所有 `label:` / `title:` 收进词表：**第一版就是这么写的，然后它放过了本次这个错**。
// 「型号」既是表格列名也是 Form.Item 标签，于是"去「型号」改"看起来完全合法。词表一旦混进字段名，
// 这条就退化成"文案提到的词在界面上出现过"，那拦不住任何指路错误。
// 代价是新增标签页时要在这里补一行 —— 而补这一行会强制去看它到底存不存在（EXTRA_PLACES 自带实物核对）。
{
  const shell = fs.readFileSync(path.join(ROOT, 'web', 'src', 'ui', 'AppShell.tsx'), 'utf8');
  const pages = new Set([...shell.matchAll(/key:\s*'\/[\w-]+',\s*label:\s*'([^']+)'/g)].map((m) => m[1]));
  const groups = new Set([...shell.matchAll(/group:\s*'([^']+)'/g)].map((m) => m[1]));
  /** 不在 NAV 里、但确实点得到的地方：`[名字, 定义在哪个文件]`。文件里找不到这个名字就红。 */
  const EXTRA_PLACES = [
    ['数据备份', 'web/src/pages/Settings.tsx'],
    ['系统状态', 'web/src/pages/Settings.tsx'],
    ['审计日志', 'web/src/pages/Settings.tsx'],
    ['仓库与库位档案', 'web/src/pages/Locations.tsx'],
    ['库位移动记录', 'web/src/pages/History.tsx'],
  ];
  const badPlace = [];
  for (const [name, where] of EXTRA_PLACES) {
    const abs = path.join(ROOT, where);
    if (!fs.existsSync(abs) || !fs.readFileSync(abs, 'utf8').includes(name)) {
      badPlace.push(`登记了「${name}」（说它在 ${where}），可那个文件里找不到这三个字`);
    }
  }
  const places = new Set([...pages, ...groups, ...EXTRA_PLACES.map((x) => x[0])]);

  const scan = [];
  const gather = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') gather(p);
      } else if (/\.(tsx?|mjs)$/.test(e.name)) scan.push(p);
    }
  };
  gather(path.join(ROOT, 'web', 'src'));
  gather(path.join(ROOT, 'src'));
  scan.push(path.join(ROOT, 'README.md'));
  for (const f of fs.readdirSync(path.join(ROOT, 'docs'))) {
    if (f.endsWith('.md')) scan.push(path.join(ROOT, 'docs', f));
  }

  const re = /(请到|到|去|在)\s*[「]([^」]{1,16})[」]\s*(改|补|里改|维护|填|查)/g;
  const hits = [];
  let found = 0;
  for (const p of scan) {
    if (!fs.existsSync(p)) continue;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    fs.readFileSync(p, 'utf8').split('\n').forEach((l, i) => {
      for (const m of l.matchAll(re)) {
        found += 1;
        // 「系统设置 → 数据备份」这种写法里，用户真正要点开的是**最后一段**
        const last = m[2].split(/[→>/]/).pop().trim();
        if (last && !places.has(last)) {
          hits.push(`${rel}:${i + 1} ${m[0].trim()}｜界面上没有「${last}」这一页 / 分组 / 标签页`);
        }
      }
    });
  }
  if (badPlace.length) {
    fails.push({
      label: '「指路文案」的地名登记表与源码不一致',
      hits: badPlace,
      hint: '登记了不存在的东西比不登记更糟 —— 判据会开始放过真的错。',
    });
  } else if (found < 4) {
    fails.push({
      label: '「指路文案」这条规则没扫到足够引用',
      hits: [`只扫到 ${found} 处"到「X」改 / 请到「X」"的写法`],
      hint: '正则或扫描目录坏了 —— 扫不到东西却打印 ✓ 就是假绿。这条拦的是"文案指到一个不存在的入口"：'
        + '那种错不会报错，只会让用户在界面里找不到地方。',
    });
  } else if (hits.length) {
    fails.push({
      label: '文案里的"去某处改"指到了界面上不存在的入口',
      hits,
      hint: '要么改成真的页面 / 分组 / 标签页名，要么**说实话**："本系统没有这一页，只能在 API / 对接里改"。'
        + `（NAV 的页面：${[...pages].join('、')}；已登记的其他地名：${EXTRA_PLACES.map((x) => x[0]).join('、')}）`,
    });
  } else notes.push(`✓ 文案里的"去某处改"都指得到实物（扫 ${scan.length} 个文件、${found} 处指路）`);
}

// ---------------------------------------------------------------- 24) 换绑补腿必须同时判"在库"，这条只能静态守
// `respec.ts` 里那对流水腿的守卫是 `serial.status === 'IN_STOCK' && serial.warehouseId`。
// 第二个条件今天**顺带**挡住了第一个条件管的事：出库（含借出 / 送修 / 报废）会把机器的
// `warehouseId` 置空，所以"忘了判状态"这种写法在现在的 schema 下造不出错误数据 ——
// 于是演示库那条行为断言（"不在库的变更不许有腿"）**红不了**，因为它压根触发不了。
// 不能因此当"已经有人守了"：这条规矩真正会破的场景很具体 —— 哪天出库改成
// "借出仍保留归属仓库"（为了让待还清单按仓筛），漏判状态就会给不在库的机器补腿，
// 表现是已售出的机器凭空进了某个型号的在库数。所以这里用静态判据钉住那半个条件。
// 已做变异测试：把 `serial.status === 'IN_STOCK' &&` 摘掉 → 红并报出改后的那一行。
{
  const rel = 'src/server/services/stock/respec.ts';
  const src = fs.readFileSync(path.join(ROOT, 'src', 'server', 'services', 'stock', 'respec.ts'), 'utf8');
  const guard = /if \(serial\.status === 'IN_STOCK' && serial\.warehouseId\) \{/;
  const line = src.split('\n').find((l) => /warehouseId/.test(l) && /^\s*if \(/.test(l) && !/IN_STOCK/.test(l));
  if (guard.test(src)) {
    notes.push('✓ 换绑补腿的守卫同时判「在库」与「有归属仓库」（静态钉住，理由见规则内注释）');
  } else {
    fails.push({
      label: '换绑补流水腿时没判机器状态（不在库的机器不该有腿）',
      hits: [line ? `${rel}:${line.trim().slice(0, 90)}` : `${rel}: 找不到那条守卫（写法变了要同步这条规则与注释）`],
      hint: '不在库的机器对该型号净贡献本来就是 0，给它补腿会把 A 条对账弄反。'
        + '这条是静态判据：它会在"守卫挪了位置"时也红，那种红不是故障，'
        + '是要你确认新位置仍然同时判状态与仓库，然后把这里的模式一起改掉。',
    });
  }
}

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
