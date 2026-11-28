/**
 * 发布包出包前的完整性核对。
 *
 * 为什么值得单独一个脚本：`package.mjs` 的依赖裁剪清单（PRUNE）是手工维护的，
 * 删错了不会有任何报错 —— 症状是"部署到那台机器上服务起不来"，而打包这台机器一切正常。
 * 这里在压缩之前把包当成一部署目标问两件事：
 *   1. 该有的文件在不在（引擎、原生二进制、启动脚本、初始库、前端产物）
 *   2. 服务端源码里每一个裸 import 能否在**这个包的 node_modules** 里解析到
 *
 * 用法：
 *   node scripts/package-check.mjs <包目录> <green|linux>   整包
 *   node scripts/package-check.mjs upgrade <升级包.tar>      薄升级包（清单与内容逐条核对）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { UPGRADE_MANIFEST_NAME } from '../src/shared/upgrade.ts';
import { diffAgainstManifest, listMigrations } from '../src/server/services/upgrade-package.ts';
import { readManifest, tarParse } from '../src/server/services/upgrade-tar.ts';

if (process.argv[2] === 'upgrade') {
  checkUpgradePackage(process.argv[3]);
}

const PKG = path.resolve(process.argv[2] ?? '');
const TARGET = process.argv[3] === 'linux' ? 'linux' : 'green';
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
  'data/wms.db',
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

// 内置库必须带迁移历史。以前用 `db push` 建库，历史是空的（实测命中 0 次），
// 于是"包里带着 prisma/migrations"这件事纯属装饰：从包安装的实例一补 db:migrate 就撞
// `table already exists`，而补救脚本《安装说明》从未提过。
{
  const db = path.join(PKG, 'data', 'wms.db');
  if (fs.existsSync(db)) {
    const raw = fs.readFileSync(db);
    ok(raw.includes('_prisma_migrations'), '内置库没有迁移历史（_prisma_migrations 不存在），装机后 db:migrate 会重跑 init');
  }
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

// ---------------------------------------------------------------- 服务端 import 能否解析
const tsFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.ts')) tsFiles.push(p);
  }
})(path.join(PKG, 'src'));

const specs = new Set();
for (const f of tsFiles.concat([path.join(PKG, 'prisma', 'seed.ts')])) {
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
const req = createRequire(path.join(PKG, 'src', 'server', 'index.ts'));
for (const s of [...specs].sort()) {
  try {
    req.resolve(s);
  } catch {
    ok(false, `包里的 node_modules 解析不到 '${s}'（裁剪清单删多了？）`);
  }
}

// 托盘二进制是否落后于它的源码。
// 起因是 2026-11-28 打包时才发现包里的 WMS-Tray.exe 还是 11-27 那份，而 `scripts/WMS-Tray.cs`
// 在 08:37 的提交里刚修完"托盘把 <项目>\backups 写死两处，设了 WMS_BACKUP_DIR 后打开错目录"，
// 却没人重新编译。二进制是仓库里的产物，当时**没有任何断言**守着它和源码的关系 ——
// 于是"已修的 bug"被原样发进包里，第一个撞见它的人是实机测试的人，也就是你。
// 修法就是把这条变成出包前的一问：exe 的时间必须不早于 .cs。
if (TARGET === 'green') {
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

/**
 * 薄升级包的核对：**清单说自己有什么，包里就必须真有什么；不该有的一个都不能有。**
 *
 * 这一层为什么不能省：升级包的清单是服务端判断"能不能升、要执行哪几条迁移"的唯一依据，
 * 而 apply 是照着清单往安装目录里写文件的。清单和内容有出入不会在打包这台机器上表现出来，
 * 表现的是现场"升完起来一堆 500"或"少了某个文件服务起不来" —— 正是 AGENTS.md 底线里
 * "库是新 schema、Client 是旧的"那一类只有另一台机器才知道的坏法。
 */
function checkUpgradePackage(tarPath) {
  const errs = [];
  const bad = (m) => {
    console.error(`  ✗ ${m}`);
    errs.push(m);
  };
  if (!tarPath) {
    console.error('用法：node scripts/package-check.mjs upgrade <升级包.tar>');
    process.exit(1);
  }
  if (!fs.existsSync(tarPath)) {
    console.error(`✗ 升级包不存在：${tarPath}`);
    process.exit(1);
  }
  const buf = fs.readFileSync(tarPath);
  let manifest;
  let entries;
  try {
    manifest = readManifest(buf);
    entries = tarParse(buf);
  } catch (err) {
    console.error(`✗ 升级包读不出来：${err.message}`);
    process.exit(1);
  }
  console.log(`\n—— 薄升级包核对：${path.basename(tarPath)} ——`);

  const repoPkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  if (manifest.version !== repoPkg.version) bad(`清单版本 v${manifest.version} ≠ 仓库 package.json v${repoPkg.version}`);
  if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version ?? ''))) bad(`清单版本号形状不对：${manifest.version}`);
  if (!Number.isFinite(Date.parse(manifest.builtAt ?? ''))) bad(`builtAt 不是合法时间：${manifest.builtAt}`);
  if (!/^[0-9a-f]{64}$/.test(String(manifest.depsFingerprint ?? ''))) bad('depsFingerprint 不是 64 位十六进制');
  const min = manifest.node?.min;
  if (!Array.isArray(min) || min.length !== 2 || !min.every((n) => Number.isInteger(n) && n >= 0)) {
    bad(`node.min 形状不对（要 [major, minor]）：${JSON.stringify(min)}`);
  } else {
    // match 的第 0 项是整段（`>=22.18`），别把它当成 major —— 第一版就是这样把
    // "22,18" 和 ">=22.18" 的 '22'/'18' 错位比了一次，核对当场把这条判成不通过（好事：说明它在管事）
    const m = repoPkg.engines?.node?.match(/(\d+)\.(\d+)/);
    if (m && (Number(m[1]) !== min[0] || Number(m[2]) !== min[1])) {
      bad(`node.min [${min}] 与 package.json 的 engines.node「${repoPkg.engines.node}」不一致`);
    }
  }

  const listed = manifest.files ?? [];
  const names = new Set(listed.map((f) => f.path));
  if (!listed.length) bad('清单里一个文件都没有');
  for (const f of listed) {
    if (!f.path || f.path.startsWith('/') || f.path.includes('\\') || f.path.split('/').includes('..')) bad(`清单路径不合法：${f.path}`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256 ?? '')) bad(`清单哈希不合法：${f.path}`);
    if (!Number.isInteger(f.size) || f.size < 0) bad(`清单大小不合法：${f.path}`);
  }
  if (names.size !== listed.length) bad('清单里有重复路径');
  const sorted = [...listed].map((f) => f.path);
  if (sorted.join('|') !== [...sorted].sort().join('|')) bad('清单没有按路径排序（两次打包的清单应当可比）');

  // 内容逐条核对：缺文件、大小不符、哈希不符、清单外多出来的东西
  for (const d of diffAgainstManifest(manifest, entries).slice(0, 12)) bad(`${d.path}：${d.why}`);
  if (names.has(UPGRADE_MANIFEST_NAME)) bad('清单里不应包含 manifest.json 自己');

  // 禁入项
  const forbidden = (p) =>
    p.startsWith('data/') || p.startsWith('runtime/') || p.startsWith('backups/') || p.startsWith('logs/') ||
    p.startsWith('release/') || p.startsWith('.artifacts/') || p === '.env' ||
    (p.startsWith('node_modules/') && !p.startsWith('node_modules/.prisma/client/'));
  for (const p of names) if (forbidden(p)) bad(`薄升级包不该带这个：${p}`);
  for (const e of entries) if (/_engine-.*\.(dll|so)\.node$/.test(e.name)) bad(`升级包带了平台绑定的 Prisma 引擎：${e.name}`);

  // 必备项：少了这些，升级完之后要么服务起不来，要么"库新 Client 旧"
  for (const f of [
    'src/server/index.ts', 'src/server/boot.mjs', 'dist/web/index.html', 'prisma/schema.prisma',
    'package.json', 'CHANGELOG.md', '安装说明.txt',
    'node_modules/.prisma/client/index.js', 'node_modules/.prisma/client/schema.prisma',
    // 升级器本体必须在包里：它是"用这个包升级"这件事的执行者。漏了它的表现是
    // 预检全过、下令之后没人干活 —— 服务已退，只剩一个停在半途的 pending.json。
    'scripts/upgrade-apply.mjs', 'scripts/lib/wait-down.mjs', 'scripts/lib/paths.mjs',
    'src/server/services/upgrade-migrate.ts', 'src/server/services/upgrade-tar.ts', 'src/server/services/upgrade-package.ts',
  ]) {
    if (!names.has(f)) bad(`升级包缺必备文件：${f}`);
  }

  // 平台一致性（文件名后缀也要对上，别把 win 包命名成 -linux）
  const expectSuffix = manifest.platform === 'linux' ? '-linux.tar' : '-win.tar';
  if (!path.basename(tarPath).endsWith(expectSuffix)) bad(`${path.basename(tarPath)} 的命名与清单平台 ${manifest.platform} 不符（应以 ${expectSuffix} 结尾）`);
  if (manifest.platform === 'win32') {
    for (const f of ['WMS-Tray.exe', '更新数据库结构.bat', '重置数据.bat']) if (!names.has(f)) bad(`Windows 升级包缺 ${f}`);
  } else {
    for (const f of ['start.sh', 'wms.service', '更新数据库结构.sh']) if (!names.has(f)) bad(`Linux 升级包缺 ${f}`);
    for (const p of names) if (/\.(exe|bat|cmd|ps1|cs)$/i.test(p)) bad(`Linux 升级包里混进了 Windows 入口：${p}`);
    for (const p of names) if (p.endsWith('.sh') && (p.includes('/') === false) && entries.find((e) => e.name === p)?.mode !== 0o755) {
      bad(`${p} 没有可执行位（Linux 解包后要能直接 sh 调用）`);
    }
  }

  // 迁移：清单说的和包里真有的必须一致 —— apply 用清单决定跑哪几条，用包里的 SQL 文件执行
  const inTar = entries
    .filter((e) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(e.name))
    .map((e) => e.name.split('/')[2])
    .sort();
  const claimed = [...(manifest.migrations ?? [])].sort();
  if (inTar.join('|') !== claimed.join('|')) {
    bad(`manifest.migrations 与包内 prisma/migrations 不一致：清单 [${claimed.join('、')}] / 包内 [${inTar.join('、')}]`);
  }
  const disk = listMigrations(path.resolve(import.meta.dirname, '..'));
  if (disk.length && claimed.length && disk.join('|') !== claimed.join('|')) {
    bad(`包里的迁移清单与仓库 prisma/migrations 不同步：仓库 [${disk.join('、')}]`);
  }

  const bytes = listed.reduce((s, f) => s + f.size, 0);
  console.log(
    errs.length
      ? `✗ 薄升级包核对：${errs.length} 项不通过（v${manifest.version} / ${manifest.platform}）`
      : `✓ 薄升级包核对：v${manifest.version} · ${manifest.platform} · ${listed.length} 个文件 ${(bytes / 1024 / 1024).toFixed(1)}MB（归档 ${(buf.length / 1024 / 1024).toFixed(1)}MB）· ${claimed.length} 条迁移 · 依赖指纹 ${manifest.depsFingerprint.slice(0, 12)}…`,
  );
  process.exit(errs.length ? 1 : 0);
}
