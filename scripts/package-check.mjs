/**
 * 发布包出包前的完整性核对。
 *
 * 为什么值得单独一个脚本：`package.mjs` 的依赖裁剪清单（PRUNE）是手工维护的，
 * 删错了不会有任何报错 —— 症状是"部署到那台机器上服务起不来"，而打包这台机器一切正常。
 * 这里在压缩之前把包当成一个部署目标问四件事：
 *   1. 该有的文件在不在（引擎、原生二进制、启动脚本、空库模板、前端产物）
 *   2. 不该有的东西在不在（开发文档、前端源码、门禁自检脚本）—— 包是发给客户的
 *   3. 包内文本点名的 `scripts/<文件>` 是否都在包里（死指路）
 *   4. 服务端源码里每一个裸 import 能否在**这个包的 node_modules** 里解析到
 *
 * 用法：
 *   node scripts/package-check.mjs <包目录> <win|linux>   整包
 *
 * （原来还有第二种模式 `upgrade <升级包.tar>`：清单与内容逐条核对，
 *   因为薄升级包的清单是服务端判断"能不能升、跑哪几条迁移"的唯一依据，
 *   清单和内容有出入只在现场炸。2026-12-01 随小包升级功能一起移除。）
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { listFiles, stripJsComments, scriptRefs, npmRunRefs } from './lib/package-refs.mjs';
const PKG = path.resolve(process.argv[2] ?? '');
// 参数名从 green 改成 win（2026-12-01：Windows 不再出解压版，产物是 Setup.exe，
// 而它的源就是这份 staging）。认不出来的参数一律按 win 处理，与本仓库「宁可默认严格」一致。
const TARGET = process.argv[3] === 'linux' ? 'linux' : 'win';
if (!fs.existsSync(PKG)) {
  console.error(`包目录不存在：${PKG}`);
  process.exit(1);
}

let fail = 0;
const ok = (cond, msg) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    fail++;
  }
};

const has = (...p) => fs.existsSync(path.join(PKG, ...p));

// ---------------------------------------------------------------- 两包都要有的东西
for (const f of [
  'src/server/index.ts',
  'src/server/boot.mjs',
  'dist/web/index.html',
  'data/wms-template.db',
  'prisma/schema.prisma',
  'package.json',
  '安装说明.txt',
  'node_modules/.prisma/client/index.js',
]) {
  ok(has(f), `缺文件：${f}`);
}
ok(fs.readdirSync(path.join(PKG, 'prisma', 'migrations')).length >= 1, 'prisma/migrations 是空的');

// 包里不该再有转译器：服务端靠 Node 自带的类型剥离跑 .ts。
// 留着 tsx/esbuild 不只是白胖 —— 那个按平台分的原生二进制会重新变成"解到另一平台就崩"的隐患。
for (const f of ['node_modules/tsx', 'node_modules/esbuild', 'node_modules/@esbuild']) {
  ok(!has(...f.split('/')), `包里混进了转译器残留：${f}（服务端应该只用 Node 原生类型剥离）`);
}

// 开发期的包不许进发布包。**从 package.json 现读**，不另抄一份名单：
// 2026-12-21 实测 0.2.0 两个包里都有 eslint 一族（约 13.5MB），因为裁剪清单是人写的、
// 落后于依赖树，而《安装说明》写着"已删掉开发用的包"。抄一份"不许有哪些包"的清单
// 会和那份一起落后，所以判据直接问 `devDependencies`。
{
  // 读**包里那份** package.json：核对的是"这个包自己声明的开发依赖有没有混进来"，
  // 不依赖仓库还在不在（现场也可能拿这份脚本去核一个已解包的目录）
  const dev = Object.keys(JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).devDependencies ?? {});
  const leaked = dev.filter((d) => has('node_modules', ...d.split('/')));
  ok(leaked.length === 0, `包里混进 ${leaked.length} 个开发依赖：${leaked.slice(0, 8).join('、')}`
    + '（裁剪应以 `npm ls --omit=dev` 的生产依赖树为准，见 package.mjs 的 productionTopLevel）');
}

// 上一条只查"包里没有 tsx"，**没查"包里的脚本还在喊 tsx"** —— 而事故恰恰出在这里：
// `更新数据库结构.bat` 生成时写的是 `node_modules\tsx\dist\cli.mjs`，包里没有那个目录
// （正是上面这条断言保证的），于是绿色包用户唯一的结构升级手段一执行就 Cannot find module。
// 两条规定各自都"对"，合起来是坏的，而没有任何一方检查引用是否可满足。
{
  // 分两类扫，不能混成一锅正则：
  //   · 真正会被执行的 .bat/.sh —— 出现任何 tsx 字样就是坏引用（它们没有"注释讲历史"这回事）
  //   · .mjs 脚本 —— 只匹配**调用点**（execSync/spawn 里带 tsx）。
  // 只写一条"文件里出现 node_modules\tsx 就报错"的正则，会被自己写的解释性注释命中：
  // 第一次跑就把 `package.mjs` 里那段"以前这里写的是 tsx"的判断说明判成了违规。
  const shellFiles = ['更新数据库结构.bat', '更新数据库结构.sh', '重置数据.bat', '重置数据.sh', 'start.sh', 'start.bat'];
  const jsFiles = [
    'scripts/package.mjs', 'scripts/launch-hidden.mjs', 'scripts/stop-server.mjs', 'scripts/start-console.mjs',
    'scripts/sync-schema.mjs', 'scripts/restart-after.mjs', 'scripts/build-tray.mjs', 'src/server/boot.mjs',
  ];
  const offenders = [];
  for (const rel of [...shellFiles, ...jsFiles]) {
    const abs = path.join(PKG, ...rel.split('/'));
    if (!fs.existsSync(abs)) continue; // 有的包没有 bat / 没有 sh，缺文件由上面的"缺文件"检查负责
    const raw = fs.readFileSync(abs, 'utf8');
    // 先把注释剥掉再匹配。第一次写这条检查时没剥，结果它把 `package.mjs` 里
    // 那段"以前这里写的是 node_modules\tsx\dist\cli.mjs"的**解释性注释**判成了违规 ——
    // 一条拦事的检查，拦到的第一个人是自己写的说明书，这种检查会被直接删掉。
    // （只剥整行与块注释；行尾追加的注释仍可能误报，真遇到再说。）
    const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)\s*\/\/[^\n]*/g, '$1');
    const bad = shellFiles.includes(rel)
      ? /tsx/.test(raw)
      : /(execSync|execFileSync|spawn|spawnSync)\s*\([\s\S]{0,60}?tsx|node_modules[/\\]+tsx/.test(text);
    if (bad) offenders.push(rel);
  }
  ok(offenders.length === 0, `这些地方还在调用包里必然不存在的 tsx：${offenders.join('、')}`);
}

/**
 * 空库模板必须带迁移历史，而**包里不许有现场库**。
 *
 * 历史那一条的由来：以前用 `db push` 建库，历史是空的（实测命中 0 次），于是"包里带着
 * prisma/migrations"这件事纯属装饰 —— 从包安装的实例一补 db:migrate 就撞 `table already exists`，
 * 而补救脚本《安装说明》从未提过。
 *
 * 后一条是 2026-12-01 定的：整包原来带着建好的 `data/wms.db`，用户照《安装说明》"解压覆盖"
 * 字面做（Linux 上没有任何机械保护）就会把现场库换成空库，且服务照常起来不报错。
 * 现在任何产物都不带这个文件，首启由 `boot.mjs` 从模板建库 —— 这条断言就是把这件事钉住：
 * 谁哪天"顺手"把 wms.db 加回包里，这里必须红。（原来那版写成 `if (existsSync(db))`，
 * 文件不在就整段静默跳过 —— 判据空转和判据通过长得一模一样。）
 */
{
  const tpl = path.join(PKG, 'data', 'wms-template.db');
  if (!fs.existsSync(tpl)) {
    ok(false, '包里没有 data/wms-template.db（首启没东西可建库，装机后是"服务起不来"）');
  } else {
    const raw = fs.readFileSync(tpl);
    ok(raw.includes('_prisma_migrations'), '内置模板没有迁移历史（_prisma_migrations 不存在），装机后 db:migrate 会重跑 init');
  }
  ok(!fs.existsSync(path.join(PKG, 'data', 'wms.db')),
    '包里不该带 data/wms.db —— 带着它，"解压覆盖"就会把现场数据库换成空库（2026-12-01 Linux 实测）');
}

// ---------------------------------------------------------------- 各自的原生二进制
const engines = fs.existsSync(path.join(PKG, 'node_modules', '.prisma', 'client'))
  ? fs.readdirSync(path.join(PKG, 'node_modules', '.prisma', 'client')).filter((f) => /(_engine|\.node$)/.test(f) && !f.includes('bg'))
  : [];

if (TARGET === 'linux') {
  ok(engines.some((f) => /\.so\.node$/.test(f)), `没有 Linux 的 Prisma 查询引擎，只有：${engines.join('、') || '无'}`);
  const so = engines.find((f) => /\.so\.node$/.test(f));
  if (so) ok(isElf(path.join(PKG, 'node_modules', '.prisma', 'client', so)), `${so} 不是 ELF`);
  // shell 脚本带 \r 的话，Linux 上是 `bash\r: command not found`
  for (const f of ['start.sh', 'wms.service', '更新数据库结构.sh', '重置数据.sh']) {
    ok(has(f), `缺 ${f}`);
    if (has(f)) ok(!fs.readFileSync(path.join(PKG, f), 'utf8').includes('\r'), `${f} 里有 \\r，Linux 跑不了`);
  }
  ok(!has('WMS-Tray.exe') && !has('start.bat'), 'Linux 包里不该有 Windows 入口');
  ok(!fs.readdirSync(path.join(PKG, 'scripts')).some((f) => /\.(bat|ps1|cs)$/.test(f)), 'Linux 包的 scripts/ 里混进了 .bat/.ps1/.cs');
} else {
  ok(engines.some((f) => f.endsWith('.dll.node')), `没有 Windows 的 Prisma 查询引擎，只有：${engines.join('、') || '无'}`);
  ok(has('WMS-Tray.exe'), '缺 WMS-Tray.exe（绿色包唯一的入口）');
  ok(has('runtime', 'node.exe'), '缺 runtime/node.exe（说好零安装的）');
  ok(has('更新数据库结构.bat') && has('重置数据.bat'), '缺根目录那两个 .bat');
  // 托盘与 Setup 的「开机自动启动」都调这一份脚本（口径只有一份实现）。
  // 缺了它的表现是：托盘点一下没反应、装完没有自启 —— 两处都只留一句日志，没人会去翻。
  ok(has('scripts', 'autostart-cli.mjs'), '缺 scripts/autostart-cli.mjs（托盘与 Setup 的自启开关都靠它）');
  // 安装程序脚本引用的东西也必须全在这里（另一处逐条核对在 package-installer.mjs）
  ok(has('scripts', 'open-firewall.ps1'), '缺 scripts/open-firewall.ps1（Setup 的防火墙步骤调它）');
  ok(has('scripts', 'stop-server.mjs'), '缺 scripts/stop-server.mjs（Setup 覆盖安装前要先优雅停服）');
}

// ---------------------------------------------------------------- 客户拿到的包里只该有能用的东西
/**
 * 2026-12-01 起发布包只带运行时需要的那一份（`package.mjs` 的 RUNTIME_INCLUDE + trimToRuntime()）。
 * 两头都要钉，因为两头的失败都是静默的：
 *
 *   · **多了**：内部资料随包外发。查这一条时实测到发出去的那份 tar 里，`CHANGELOG.md` 有 4 处
 *     已销毁云机的公网 IP，`AGENTS.md` 第六节写着默认口令和没做的加固，`docs/审查发现.md`
 *     是一份 299KB 的完整缺陷清单 —— 客户不懂技术，会翻到的恰恰是替他方运维和别有用心的那个人。
 *   · **少了**：收口算法漏掉一个运行时真被调用的脚本。`scripts/restart-after.mjs` 由服务在
 *     恢复数据库之后 spawn，指路既不在《安装说明》也不在启动脚本里，漏掉的表现是
 *     "恢复完服务起不来"——打包机上全绿。下面那条"包内文本点名的脚本必须在包里"是它的兜底。
 */
{
  for (const f of [
    'docs', 'web', 'AGENTS.md', 'DESIGN.md', 'CHANGELOG.md', 'README.md',
    'package-lock.json', 'tsconfig.json', 'vite.config.ts',
  ]) {
    ok(!has(f), `这个包是给客户的，不该带 ${f}（仓库里有，需要时从仓库取）`);
  }
  const here = fs.existsSync(path.join(PKG, 'scripts')) ? fs.readdirSync(path.join(PKG, 'scripts')) : [];
  const dev = here.filter((f) => /(-check\.mjs$|\.test\.mjs$|^package\.mjs$|^package-installer|^walk|^browser|e2e-|bench|fuzz|installer|-shot\.mjs$|make-demo|make-loadtest|make-qr|\.py$)/.test(f));
  ok(dev.length === 0, `scripts/ 里残留开发期脚本：${dev.join('、')}（收口只该留运行时真被调用到的那几个）`);
  ok(!fs.existsSync(path.join(PKG, 'prisma', 'seed.ts')),
    'prisma/seed.ts 还在包里 —— 造数是打包机上建 wms-template.db 时做的事，客户机器用不到');
}

// 包内任何文本点名的 scripts/<文件>，包里就必须真有这个文件（死指路）。
// 口径与打包时收口用的完全同一份（`scripts/lib/package-refs.mjs`）：两份各写一遍正是本仓库的老坑。
{
  const npmScripts = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).scripts ?? {};
  const texts = [];
  const push = (rel, strip) => {
    const abs = path.join(PKG, rel);
    if (fs.existsSync(abs)) texts.push({ rel, raw: fs.readFileSync(abs, 'utf8'), strip });
  };
  for (const rel of listFiles(path.join(PKG, 'src'))) push(path.relative(PKG, path.join(PKG, 'src', rel)).replaceAll('\\', '/'), true);
  for (const rel of listFiles(path.join(PKG, 'scripts'))) push(`scripts/${rel}`, true);
  // 会被执行的壳与客户读的说明：里面的中文提示不是注释，不能剥
  for (const rel of [
    '安装说明.txt', 'start.sh', 'start.bat', 'wms.service',
    '更新数据库结构.sh', '更新数据库结构.bat', '重置数据.sh', '重置数据.bat',
  ]) push(rel, false);

  const missing = [];
  for (const t of texts) {
    const body = t.strip ? stripJsComments(t.raw) : t.raw;
    const refs = scriptRefs(body);
    // 文案里的 "npm run xxx" 也算指路（`sync-schema.mjs` 的拒绝提示、启动横幅那句都是），
    // 口径与 package.mjs 的收口完全一致
    refs.push(...npmRunRefs(body, npmScripts));
    for (const f of refs) {
      // Linux 包按设计不收 .ps1/.bat/.cs（LINUX_SKIP_EXT），那几处的指路在 Windows 上才成立
      if (TARGET === 'linux' && /\.(ps1|bat|cmd|cs|exe)$/i.test(f)) continue;
      if (!fs.existsSync(path.join(PKG, 'scripts', f))) missing.push(`${t.rel} → scripts/${f}`);
    }
  }
  ok(missing.length === 0, `包里有指路指向不存在的脚本：${missing.join('、')}`);
}

/**
 * **.bat 必须纯 ASCII。** cmd.exe 在 `chcp 65001` 下读带中文的批处理会按字节错位：
 * 括号块里那句中文（`if /i not "%ok%"=="y" ( echo 已取消。& pause & exit /b 0 )`）之后，
 * 下一条命令被从中间开始执行，实测报 `'t' is not recognized as an internal or external command`
 * —— 已发布的 v0.1.6 / v0.1.7 的「更新数据库结构.bat」就是这么坏的，而且这两个壳此前
 * **没有任何断言覆盖**（结构自检只测服务端 `db:sync` 那条路）。6 行批处理就能复现，不需要管道。
 * 修法是把文案搬进 `scripts/db-maint.mjs`（node 读 UTF-8 没问题），壳只留 ASCII 几行。
 */
for (const f of ['更新数据库结构.bat', '重置数据.bat', 'start.bat']) {
  if (!has(f)) continue;
  const buf = fs.readFileSync(path.join(PKG, f));
  const at = buf.findIndex((b) => b > 0x7f);
  ok(at === -1, `${f} 第 ${at + 1} 个字节是非 ASCII（中文或 BOM）—— cmd.exe 读它会错位，文案请放 .mjs 里`);
}

// ---------------------------------------------------------------- 包内代码的 import 能否解析
const tsFiles = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|mjs)$/.test(e.name)) tsFiles.push(p);
  }
}
walk(path.join(PKG, 'src'));
// 收口留下的那几个脚本也一起问：它们同样在被交付的那台机器上跑（`sync-schema.mjs` 里就有
// `import { prisma } from '../src/server/db.ts'`），而 `ts.preProcessFile` 认得了 .mjs。
// 少了这一段，"留下的脚本 import 了一个被裁掉的包"就没人管 —— 表现是装机后跑结构同步才崩。
if (fs.existsSync(path.join(PKG, 'scripts'))) walk(path.join(PKG, 'scripts'));

const specs = new Set();
for (const f of tsFiles) {
  if (!fs.existsSync(f)) continue;
  const text = fs.readFileSync(f, 'utf8');
  // 用 TS 自己的解析器抽说明符：手写正则会把注释里的"import"和中文字符串也算进来，
  // 结果是一堆假失败（曾经 81 项）
  for (const r of ts.preProcessFile(text, true, true).importedFiles) {
    const s = r.fileName;
    if (!s.startsWith('.') && !s.startsWith('node:')) specs.add(s);
  }
  for (const m of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!m[1].startsWith('.') && !m[1].startsWith('node:')) specs.add(m[1]);
  }
}
// **不能用 `createRequire(PKG/src/...)` 的 resolve**：`release/` 就在仓库里面，
// Node 沿着目录往上爬会爬到 `D:\Dev\wms\node_modules`，于是"包里被裁掉的包"照样解析成功 ——
// 这条门禁上线以来对 2026-12-22 那次"整个 scope 被删光"（`@fastify` / `@prisma` 全没了）
// 报的是 ✓。判据必须限定在包内，所以直接看 `<包>/node_modules/<包名>/package.json` 在不在。
const nmRoot = path.join(PKG, 'node_modules');
let unresolved = 0;
for (const s of [...specs].sort()) {
  const parts = s.split('/');
  const name = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (!has('node_modules', ...name.split('/'), 'package.json')) {
    unresolved += 1;
    ok(false, `包里的 node_modules 解析不到 '${s}'（裁剪清单删多了？装到现场是第一次 import 才崩）`);
  }
}
if (unresolved === 0 && fs.existsSync(nmRoot)) {
  console.log(`  裸 import 全部在包内解析（${specs.size} 个说明符，只看包内 node_modules/，不爬父目录）`);
}

// 托盘二进制是否落后于它的源码。
// 起因是 2026-11-28 打包时才发现包里的 WMS-Tray.exe 还是 11-27 那份，而 `scripts/WMS-Tray.cs`
// 在 08:37 的提交里刚修完"托盘把 <项目>\backups 写死两处，设了 WMS_BACKUP_DIR 后打开错目录"，
// 却没人重新编译。二进制是仓库里的产物，当时**没有任何断言**守着它和源码的关系 ——
// 于是"已修的 bug"被原样发进包里，第一个撞见它的人是实机测试的人，也就是你。
// 修法就是把这条变成出包前的一问：exe 的时间必须不早于 .cs。
if (TARGET === 'win') {
  const repo = path.resolve(import.meta.dirname, '..');
  const csPath = path.join(repo, 'scripts', 'WMS-Tray.cs');
  const exePath = path.join(PKG, 'WMS-Tray.exe');
  if (fs.existsSync(csPath) && fs.existsSync(exePath)) {
    const csMs = fs.statSync(csPath).mtimeMs;
    const exeMs = fs.statSync(exePath).mtimeMs;
    ok(
      exeMs >= csMs,
      `包里的 WMS-Tray.exe 比 scripts/WMS-Tray.cs 旧（exe ${new Date(exeMs).toLocaleString('zh-CN')} / ` +
        `源码 ${new Date(csMs).toLocaleString('zh-CN')}）—— 先跑 npm run build:tray 再打包。` +
        `托盘在跑时编译会被文件占用挡下，先退出托盘（服务已停的话，退托盘不会连带停服）。`,
    );
  }
}

console.log(
  fail
    ? `✗ 发布包核对：${fail} 项不通过（${TARGET}，${specs.size} 个运行时依赖）`
    : `✓ 发布包核对：${TARGET} —— 关键文件齐、原生二进制是本平台格式、${specs.size} 个运行时依赖全部解析成功`,
);
process.exit(fail ? 1 : 0);

/** ELF 魔数：\x7f 'E' 'L' 'F' */
function isElf(file) {
  if (!fs.existsSync(file)) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    return b[0] === 0x7f && b.toString('latin1', 1, 4) === 'ELF';
  } finally {
    fs.closeSync(fd);
  }
}

