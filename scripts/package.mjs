/**
 * 打包发布 —— 固定两个包：
 *
 *   node scripts/package.mjs              两个都打（发版就是这条）
 *   node scripts/package.mjs --green      只打 Windows 绿色包（内置 Node 运行时，解压即用）
 *   node scripts/package.mjs --linux      只打 Linux 服务器包（目标机器自己装了 Node）
 *
 * 每个平台**只有一个产物**（整包）。Windows 另外多一个 Setup.exe（安装程序，给不懂技术的人），
 * 它是同一份 staging 的另一种落地方式，不是第三种内容。
 *
 * 以前每个平台还会在整包之外多出一个**薄升级包**（几 MB、不带 node_modules，给已装好的机器
 * 在网页里换文件用），2026-12-01 随「小包升级」功能一起移除：覆盖安装不动 `data/`、
 * 备份恢复能兜住现场，而更新本来就不是常做的事 —— 不值得为省一次重装，
 * 保留一条"换掉正在运行的程序文件"的路径。发版清单因此从五个文件变三个。
 *
 * 以前有三种打包模式（小包 / 含依赖 / 绿色版）。实际只会用到两个，而多出来那条路让
 * "这次该发哪些文件"变成每次都要重新想一遍的问题，所以收成固定产物。
 *
 * 两个包共同的三件事：
 *   1. 精简 node_modules：删掉纯前端和开发用的包（antd、react、typescript、vite、prisma CLI…），
 *      只留服务端运行时 import 得到的东西
 *   2. 内置一份已建好表、建好管理员账号的**空库模板**（SQLite 文件跨平台，两个包共用同一套建库代码）。
 *      2026-12-01 起包里**不再带 data/wms.db**：带着它，用户照《安装说明》"解压覆盖"字面做
 *      就会把现场库换成空库（Linux 实测：库 md5 变了、服务照常起、日志零告警）。首启由 boot.mjs 建库。
 *   3. **压缩完核对条目数 == 目录文件数** —— 漏文件不会报错，只会在实机上撞到"某个文件不存在"
 *
 * Windows 绿色包额外把当前正在跑的 node.exe 复制进 runtime\，做到零安装。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { webIsStale } from './lib/instance.mjs';
import { clientSchemaFreshness, describeClientFreshness } from '../src/server/lib/client-fresh.ts';

const ROOT = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

const KNOWN_FLAGS = ['--green', '--linux', '--help'];
// 未知参数以前是**静默忽略**的：`node scripts/package.mjs --hepl` 或者打错一个 flag，
// 不会报任何问题，而是闷头把两个包都打一遍（robocopy + tar，几分钟，还覆盖 release/）。
// 发版脚本的默认行为不该是"看不懂的参数就当没看见"。
const unknown = process.argv.slice(2).filter((a) => !KNOWN_FLAGS.includes(a));
if (unknown.length) {
  console.error(`✗ 不认识的参数：${unknown.join(' ')}`);
  console.error('  可用：（无参数=两个包都打）--green 只打 Windows 绿色包，--linux 只打 Linux 服务器包');
  process.exit(1);
}
if (process.argv.includes('--help')) {
  console.log(
    [
      '用法：node scripts/package.mjs [--green|--linux]',
      '',
      '  （无参数）  两个平台各一个整包：wms-<版本>-green.zip / wms-<版本>-linux.tar.gz',
      '             Windows 还多一个 wms-<版本>-setup.exe（安装程序，同一份 staging）',
      '  --green     只打 Windows（内置 Node 运行时，解压即用；连带出 Setup.exe）',
      '  --linux     只打 Linux（目标机器自己装了 Node ≥ 22.18）',
      '',
      '打包机需要：Git Bash 的 GNU tar、能访问 npm registry、以及跑过 npm run prisma -- generate',
      '（binaryTargets 里要有 Linux 目标，见 prisma/schema.prisma 的注释）。',
      '打包末尾会自动跑 scripts/package-check.mjs，核对不过就不产出文件。',
    ].join('\n'),
  );
  process.exit(0);
}

const TARGETS = process.argv.includes('--green')
  ? ['green']
  : process.argv.includes('--linux')
    ? ['linux']
    : ['green', 'linux'];

const RELEASE_DIR = path.join(ROOT, 'release');
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** 两个包都带的东西 */
const SHARED_INCLUDE = [
  'src',
  'web',
  'prisma',
  'scripts',
  'docs',
  'dist',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  '.env.example',
  'README.md',
  // 协作规定与设计约定要跟着包走：接手部署的人（或 AI 助手）先看这三份才知道边界
  'AGENTS.md',
  'DESIGN.md',
  'CHANGELOG.md',
];

/** 只属于 Windows 包的入口 */
const WINDOWS_ONLY = ['WMS-Tray.exe'];

const SKIP_INSIDE = new Set(['node_modules', '.git', 'data', 'backups', '.artifacts', 'release', '.env']);
/** Linux 包里不放的扩展名 —— 留着只会让人以为能在服务器上跑 */
const LINUX_SKIP_EXT = new Set(['.ps1', '.bat', '.cmd', '.cs', '.exe']);

/**
 * 可以删掉的包：全部是前端（已经打进 dist）或开发期工具，服务端运行时不 import。
 *
 * 服务端运行时实际只 import 这 7 个（`grep` 过 `src/server` + `src/shared`）：
 * fastify、@fastify/cookie、@fastify/static、@prisma/client、zod、selfsigned、write-excel-file。
 * 它们现在也确实都在 `package.json` 的 `dependencies` 里 —— 以前前端那 9 个包被错放在
 * `dependencies`，才需要下面这份手工清单去把它们捞回来；分类修正后这份清单剩下的作用是
 * "删掉那些**运行时用得到但发布包用不到**的开发期包"（比如 prisma CLI 只在跑迁移时才需要）。
 * 下面那条 assert 保证：`dependencies` 里的任何一个都不许出现在这份清单里。
 */
const PRUNE = [
  'antd', '@ant-design', '@rc-component', 'effect', 'react', 'react-dom', 'react-router-dom', 'scheduler',
  '@tanstack', '@zxing', 'jsbarcode',
  'typescript', 'playwright-core', 'vite', '@vitejs', '@types', 'concurrently',
  'prisma', '@prisma/engines', '.cache',
  // 服务端不再需要转译器：Node 22.18+ 自己会把 .ts 里的类型剥掉。esbuild（连同那个按平台分目录
  // 的原生二进制）只是 vite 的开发期依赖，绝不该进发布包 —— 它原本是 Linux 包里最容易静默
  // 出问题的一块：要额外从 registry 取一份、要处理可执行位、要断言它在不在。现在由
  // package-check 直接断言"包里不许有 esbuild"。
  'esbuild', '@esbuild',
];

// PRUNE 与 dependencies 不能互相打脸：把某个运行时真正要用的包写进 PRUNE，
// 表现是"打包成功、装到服务器上第一次请求才 500（Cannot find module）"——
// 那是最难查的一类现场，因为它只在**另一台机器**上发生。
{
  const deps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies ?? {});
  const scoped = (n) => (n.startsWith('@') ? n.split('/')[0] : n);
  const conflict = deps.filter((d) => PRUNE.includes(d) || PRUNE.includes(scoped(d)));
  if (conflict.length) {
    console.error(`✗ PRUNE 里删掉了 dependencies 中的包：${conflict.join('、')}`);
    console.error('  这会让发布包在目标机器上第一次 import 时才崩。要么它不该在 dependencies，要么不该在 PRUNE。');
    process.exit(1);
  }
}

/** `tar` 必须是 GNU tar：Windows 自带的同名程序是 bsdtar，在这套依赖上会段错误并静默少文件。 */
function gnuTar() {
  let flavor = '';
  try {
    flavor = execFileSync('tar', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  } catch {
    console.error('✗ 需要 tar 命令（Git Bash / WSL / Linux 自带），这台机器上没找到');
    process.exit(1);
  }
  if (!/GNU tar/.test(flavor)) {
    console.error(`✗ 这里的 tar 是 ${flavor || '未知版本'}，不是 GNU tar。`);
    console.error('   bsdtar 打这套依赖会段错误、静默少文件 —— 请从 Git Bash 里跑打包。');
    process.exit(1);
  }
  return 'tar';
}

function copyRecursive(src, dest, linux) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_INSIDE.has(name)) continue;
      if (linux && LINUX_SKIP_EXT.has(path.extname(name).toLowerCase())) continue;
      copyRecursive(path.join(src, name), path.join(dest, name), linux);
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else total += fs.statSync(p).size;
  }
  return total;
}

const countFiles = (dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length;

/** 脚本里写 \r\n 的 shell 文件在 Linux 上会以 `bash\r: command not found` 收场 */
function writeSh(file, lines) {
  const text = lines.join('\n') + '\n';
  if (text.includes('\r')) {
    console.error(`✗ ${path.basename(file)} 里混进了 \\r，Linux 上跑不了`);
    process.exit(1);
  }
  fs.writeFileSync(file, text, 'utf8');
}

// ---------------------------------------------------------------- 准备一个干净的数据库
function buildDatabase(targetFile) {
  const tmp = path.join(RELEASE_DIR, '.tmp-db');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const url = `file:${path.join(tmp, 'wms.db').replace(/\\/g, '/')}`;
  // DATABASE_URL 给 prisma CLI 用；WMS_DB_FILE 给 seed.ts 用（它会经过 env.ts，那里以 WMS_DB_FILE 为准）
  const env = { ...process.env, DATABASE_URL: url, WMS_DB_FILE: path.join(tmp, 'wms.db') };

  // 三处都刻意不走 `npx`：npx 在本地解析不到时会**联网去装一个包**。
  // 以前这里是 `npx prisma db push` + `npx tsx prisma/seed.ts` —— 后者尤其离谱：
  // tsx 早从依赖里删掉了（`AGENTS.md` 底线 8），能跑通只是因为打包机的 `npm-cache/_npx` 里
  // 还留着上一次下载的东西。换一台干净的离线机器打包，发版就在第一步断掉，
  // 而且报的是"下载失败"，看不出和发版有任何关系。
  const prismaBin = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  const runNode = (args) => execFileSync(process.execPath, args, { cwd: ROOT, env, stdio: 'pipe' });

  console.log('  建表（走迁移，让内置库带上迁移历史）…');
  // 以前用 `db push --skip-generate`：建出来的库**没有 `_prisma_migrations`**（实测内置库里
  // 命中 0 次，而开发库有 2 次）。于是从包安装的实例第一次补 `db:migrate` 就会去重跑
  // `20261126000000_init` 撞 `table already exists`，而补救用的 `db:baseline` 是开发机脚本、
  // 《安装说明》从未提过。用 `migrate deploy` 建库，这件事从根上不存在。
  runNode([prismaBin, 'migrate', 'deploy']);
  console.log('  初始化管理员账号…');
  // 服务端改用 Node 原生类型剥离直接跑 .ts，seed 也一样：裸 node 就可以
  runNode([path.join(ROOT, 'prisma', 'seed.ts')]);

  // **自证**：不只要"建出来了"，还要确认那套迁移历史是真的可用 ——
  // 否则发出去的包带着一个"看着有历史、实际对不上"的库，比没有历史更难查。
  const status = runNode([prismaBin, 'migrate', 'status']).toString();
  if (!/up to date/i.test(status)) {
    console.error('✗ 内置库的迁移状态不是 "up to date"，这个包发出去后 db:migrate 会撞车：');
    console.error(status.split('\n').slice(0, 12).join('\n'));
    process.exit(1);
  }
  const counted = (status.match(/(\d+) migrations? found/i) ?? [])[1] ?? '?';
  console.log(`  迁移历史已写入并核对通过（${counted} 条）`);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'wms.db'), targetFile);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 依赖
function copyNodeModules(dest, linux) {
  console.log('  复制依赖（约 1 分钟）…');
  try {
    // robocopy 比 fs 递归快一个数量级（打包机是 Windows；Linux 包也是在这台机器上产的）
    execFileSync(
      'robocopy',
      [path.join(ROOT, 'node_modules'), dest, '/E', '/MT:8', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP'],
      { stdio: 'ignore' },
    );
  } catch (err) {
    // robocopy 用 0~7 表示成功（1=有文件被复制），8 以上才是真失败
    if ((err.status ?? 99) > 7) throw err;
  }
  console.log('  精简依赖（删掉纯前端和开发用的包）…');
  for (const name of PRUNE) {
    const p = path.join(dest, name);
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
  // 手工裁剪清单最容易出的问题不是"多删"，而是"删不掉还没人知道"：
  // 依赖改名、装成传递依赖、或拼错一个字母，那一项就静默地留在包里，
  // 包一点点变胖而没人察觉。所以裁剪后要回头核对每一项确实处理过了。
  const notFound = PRUNE.filter((n) => !fs.existsSync(path.join(ROOT, 'node_modules', n)));
  if (notFound.length) {
    console.warn(`⚠️  PRUNE 里这些包在本机 node_modules 找不到，等于没被裁剪：${notFound.join('、')}`);
    console.warn('   依赖改名或换包时请同步这份清单（它不会自动跟着 package.json 变）。');
  }
  for (const entry of fs.readdirSync(dest)) {
    if (entry.startsWith('rc-')) fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
  }
  // Prisma 的原生引擎按平台分文件名，另一个平台那份是死重量
  // （`binaryTargets` 加了 Linux 目标之后才会出现，不删 Windows 包白胖 17MB）。
  const clientDir = path.join(dest, '.prisma', 'client');
  if (fs.existsSync(clientDir)) {
    const foreign = linux ? /query_engine-.*\.dll\.node$/ : /^libquery_engine-.*\.so\.node$/;
    for (const f of fs.readdirSync(clientDir)) {
      // `*.dll.node.tmp12345` 是 generate 时目标被运行中的服务占住、改名失败留下的半成品。
      // 它不影响运行，但实测在仓库里堆了 6 个 = 126MB，会跟着 robocopy 原样进每一个发布包。
      if (foreign.test(f) || /\.tmp\d+$/.test(f)) fs.rmSync(path.join(clientDir, f), { force: true });
    }
  }
}

// ---------------------------------------------------------------- Windows 绿色包
function buildWindows(stage) {
  // Node 运行时：直接用当前跑着的这个 node.exe，版本肯定对
  const runtimeDir = path.join(stage, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(runtimeDir, 'node.exe'));
  console.log(`  已内置 Node ${process.version}`);

  // 启动脚本统一用仓库里那份（内部会自动找 runtime\node.exe）。
  // .bat 只保留 ASCII 三行，中文提示由 scripts/start-console.mjs 打 ——
  // cmd.exe 读 .bat 用的是当前代码页，写中文会被拆错。

  fs.writeFileSync(
    path.join(stage, '重置数据.bat'),
    [
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'echo 这会把数据库恢复成刚装好的样子（账号 admin/123456，业务数据清空）。',
      'echo 如果只是想清空业务数据、保留自己建的账号，请改用「系统设置」里的备份/或在系统内操作。',
      'echo.',
      'set /p ok=确定要继续吗？输入 y 回车：',
      'if /i not "%ok%"=="y" ( echo 已取消。& pause & exit /b 0 )',
      // 必须先停服务：WAL 模式下服务还在写的话，覆盖 .db 之后活动连接的 WAL 会回放到新库上，
      // 得到的是一个"模板 + 半截旧数据"的混合体。同文件里的恢复说明都写了"停服务→复制→删 wal"，
      // 这个脚本原来却没停，等于把最危险的一步留给了不知情的人。
      // 停法同「更新数据库结构.bat」：走 stop-server.mjs，它知道实际端口（原来 curl 写死 80）。
      'set "NODE=node"',
      'if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"',
      'echo 正在停止服务…（按 .env 里的实际端口）',
      '"%NODE%" scripts\\stop-server.mjs',
      'ping -n 3 127.0.0.1 >nul',
      'move /y "data\\wms.db" "data\\wms.db.bak" >nul 2>&1',
      'if errorlevel 1 (',
      '  echo 数据库文件仍被占用，说明服务没停下来。',
      '  echo 请先用右下角托盘右键「停止服务」，再重新运行本脚本。',
      '  pause',
      '  exit /b 1',
      ')',
      'copy /y "data\\wms-template.db" "data\\wms.db" >nul',
      'del /q "data\\wms.db-wal" "data\\wms.db-shm" 2>nul',
      'echo 已重置。原数据库另存为 data\\wms.db.bak',
      'pause',
      '',
    ].join('\r\n'),
    'utf8',
  );

  // 结构同步：绿色包把 Prisma CLI 剪掉了，`db push` 在这种部署里根本跑不了，
  // 而"发版后旧库少一列"恰恰是它最容易撞上的问题。给用户一个双击就能做的加法。
  fs.writeFileSync(
    path.join(stage, '更新数据库结构.bat'),
    [
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'echo 这一步按发布包里的迁移记录，把数据库结构补齐到当前程序版本（可能加表、加列，也可能改列）。',
      'echo 执行前会自动备份一次到 backups 目录，出问题就用界面「系统设置 → 数据备份」恢复那一份。',
      'echo 只在启动时看到"数据库结构落后于代码"的提示时才需要运行。',
      'echo.',
      'set /p ok=确定要继续吗？输入 y 回车：',
      'if /i not "%ok%"=="y" ( echo 已取消。& pause & exit /b 0 )',
      // 停服走 stop-server.mjs：它按 readPort() 打**实际端口**的优雅停服端点，PID 文件丢了再按端口找。
      // 这里原来是 curl 写死的 127.0.0.1（80）—— 装在别的端口时那句打空，然后照样改结构。
      'set "NODE=node"',
      'if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"',
      'echo 正在停止服务…（按 .env 里的实际端口）',
      '"%NODE%" scripts\\stop-server.mjs',
      'if errorlevel 1 (',
      '  echo 服务没停下来，因此没有改动数据库结构。',
      '  pause',
      '  exit /b 1',
      ')',
      'ping -n 3 127.0.0.1 >nul',
      // 裸 node 跑 .ts（Node 22.18+ 自带类型剥离）。这里以前写的是
      // `node_modules\\tsx\\dist\\cli.mjs scripts\\sync-schema.mjs` —— 而 `package-check.mjs`
      // 正是**断言包里不许有 tsx** 的那一条，于是这个 bat 指着一个必然不存在的文件：
      // 绿色包用户唯一的结构升级手段一执行就 "Cannot find module"。
      // 两条规定互相掩蔽，谁都没发现，因为没有任何一方检查"bat 引用的东西在不在包里"。
      '"%NODE%" scripts\\sync-schema.mjs --yes',
      'set RC=%ERRORLEVEL%',
      'echo.',
      // 退出码必须传出去：上一版末尾只有 echo / pause，于是这个壳**永远返回 0**，
      // 而它里面的 node 实际退 1（2026-12-01 在 Linux 上实测到同一形状：sh 退 0 / node 退 1）。
      // 看退出码判断成败的人会被骗成"补结构成功了"。
      'if not "%RC%"=="0" echo 结构同步没成功（退出码 %RC%）：先用 backups 里刚才那份备份恢复，再看上面那段。',
      'if "%RC%"=="0" echo 完成后重新双击 WMS-Tray.exe 启动。',
      'pause',
      'exit /b %RC%',
      '',
    ].join('\r\n'),
    'utf8',
  );
}

// ---------------------------------------------------------------- Linux 服务器包
function buildLinux(stage) {
  // Prisma 默认只带"打包这台机器"的查询引擎。少了 Linux 那一个，包解到服务器上
  // 是 PrismaClient 连不上库，而且错只在现场出 —— 所以在这里当场拦住。
  const engines = fs.readdirSync(path.join(stage, 'node_modules', '.prisma', 'client')).filter((f) => /libquery_engine-.*\.so\.node$/.test(f));
  if (!engines.length) {
    console.error('✗ 包里没有 Linux 的 Prisma 查询引擎，Linux 上跑不起来。');
    console.error('   请在 prisma/schema.prisma 的 generator.client.binaryTargets 里加上目标（见该处注释），');
    console.error('   再跑 npm run prisma -- generate（跑之前先停服务，否则替换引擎会 EPERM）。');
    process.exit(1);
  }
  console.log(`  Linux 查询引擎：${engines.join('、')}`);

  writeSh(path.join(stage, 'start.sh'), [
    '#!/bin/sh',
    '# 笔记本仓库管理系统 —— 前台启动（Ctrl+C 停止）。常驻后台请装 wms.service，见 安装说明.txt',
    'cd "$(dirname "$0")" || exit 1',
    '# Node 22.18+ 自带类型剥离，直接跑 .ts，不需要任何转译器',
    'exec node src/server/boot.mjs',
  ]);

  writeSh(path.join(stage, 'wms.service'), [
    '[Unit]',
    'Description=WMS laptop warehouse management system',
    'After=network-online.target',
    '# 起不来就别无限重试：实测 Node 版本不够时每 3 秒崩一次，NRestarts 很快上到几十，',
    '# 机器被一个永远不可能成功的循环占着。连续 5 次失败后 systemd 会放弃并置为 failed，',
    '# 这时 journalctl -u wms 里能看到 boot.mjs 那句"需要 Node 22.18 或更高"。',
    'StartLimitIntervalSec=600',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    '# 装到别处的话，改这两处路径',
    'WorkingDirectory=/opt/wms',
    'ExecStart=/bin/sh /opt/wms/start.sh',
    'Restart=always',
    'RestartSec=3',
    'Environment=NODE_ENV=production',
    '',
    '# 默认端口 80/443 是特权端口。要么用普通端口（在目录里建 .env 写 PORT=8080 HTTPS_PORT=8443），',
    '# 要么给 node 授权绑低端口：',
    '#   sudo setcap cap_net_bind_service=+ep $(readlink -f $(command -v node))',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ]);

  writeSh(path.join(stage, '更新数据库结构.sh'), [
    '#!/bin/sh',
    '# 按发布包里的迁移记录，把数据库结构补齐到当前程序版本（可能加表、加列，也可能改列）。',
    '# 执行前会自动备份一次到 backups/，出问题就用界面「系统设置 → 数据备份」恢复那一份。',
    '# 只在启动时看到「数据库结构落后于代码」的提示时才需要跑。',
    'cd "$(dirname "$0")" || exit 1',
    'printf "确定要继续吗？输入 y 回车："',
    'read ok',
    '[ "$ok" = "y" ] || { echo "已取消。"; exit 0; }',
    // 停服一律走 stop-server.mjs：它按 readPort() 打实际端口的优雅停服端点，PID 丢了再按端口找。
    // 这里原来是自己 curl 写死的 127.0.0.1（80）+ `|| true` —— 服务跑在别的端口时那句打空，
    // 而 `|| true` 把"没停下来"这件事也一起吞掉，于是它对着**活动连接**改结构（2026-12-01 实测）。
    'echo "正在停止服务…（按 .env 里的实际端口，不是写死 80）"',
    'if ! node scripts/stop-server.mjs; then',
    '  echo "服务没停下来，因此没有改动数据库结构。请先 systemctl stop wms 再重跑。"',
    '  exit 1',
    'fi',
    'sleep 2',
    'node scripts/sync-schema.mjs --yes',
    // 退出码必须原样传出去：上一版末尾那句 echo 是最后一条命令，于是这个壳**永远返回 0**，
    // 而它里面的 node 实际退 1（实测同一个库：sh 退 0 / node 退 1）—— 看退出码的自动化会被骗成成功。
    'rc=$?',
    'if [ "$rc" = "0" ]; then',
    '  echo "完成后重新 systemctl start wms（或 sh start.sh）。"',
    'else',
    '  echo "结构同步没成功（退出码 $rc）：结构可能只改了一半，用 backups/ 里刚才那份备份恢复。"',
    'fi',
    'exit $rc',
  ]);

  writeSh(path.join(stage, '重置数据.sh'), [
    '#!/bin/sh',
    '# 把数据库恢复成刚装好的样子（账号 admin/123456，业务数据清空）。',
    'cd "$(dirname "$0")" || exit 1',
    'printf "确定要继续吗？输入 y 回车："',
    'read ok',
    '[ "$ok" = "y" ] || { echo "已取消。"; exit 0; }',
    // 同「更新数据库结构.sh」：停服走 stop-server.mjs（它知道实际端口），并且停下来才算数。
    // 原来这里 curl 写死 80 + `|| true`，而 Linux 上 `mv` 一个正被打开的文件是**会成功的**
    // —— 于是服务继续写那个已改名的 inode，界面上看到的却是刚套上的空模板。
    'echo "正在停止服务…（按 .env 里的实际端口）"',
    'if ! node scripts/stop-server.mjs; then',
    '  echo "服务没停下来，因此没有动数据库。"',
    '  exit 1',
    'fi',
    'sleep 2',
    'if ! mv data/wms.db data/wms.db.bak 2>/dev/null; then',
    '  echo "数据库文件搬不动，说明服务没停下来。请先 systemctl stop wms，再重新运行本脚本。"',
    '  exit 1',
    'fi',
    'cp data/wms-template.db data/wms.db',
    'rm -f data/wms.db-wal data/wms.db-shm',
    'echo "已重置。原数据库另存为 data/wms.db.bak"',
  ]);
}

// ---------------------------------------------------------------- 安装说明
function notes(target) {
  if (target === 'green') {
    return `笔记本电脑仓库管理系统 v${VERSION} —— Windows 部署与日常管理
${'='.repeat(46)}

不用装任何东西：Node 运行时、依赖、数据库都在包里。

【〇、推荐装法：双击 Setup.exe】
  同一个版本还出一个 wms-${VERSION}-setup.exe（发版包里的第五个文件），给不懂技术的人用：
    1. 双击 Setup.exe
    2. 一路「下一步」——默认装到 D:\\WMS，数据也在同一个目录的 data\\ 里
    3. 保持这两个勾：「开机自动启动」「允许局域网其它电脑访问」
    4. 中途会弹一次「是否允许应用更改」，点「是」；最后点「完成」
  装完桌面上有「打开系统」图标，右下角有托盘图标，浏览器就能用。
  **以后换版本**：拿新版本的 Setup.exe 直接覆盖安装即可 —— 它只换程序文件，
    你的 data（数据库）、backups、logs 三处都不会动；装完先双击「更新数据库结构.bat」。

  下面【一】起是"绿色版手工解压"那条路 —— 只在两种情况下需要：公司策略拦安装程序，
  或者你想装到非常规位置。两种装法装出来的东西一模一样，之后的日常管理没有区别。

【一、开始用（三步）】
  1. 把整个文件夹解压到比如 D:\\WMS
     （路径建议用英文，别放桌面或压缩包里直接双击）
  2. 双击 WMS-Tray.exe —— 任务栏右下角出现一个小图标，服务已在后台跑起来了。
     **以后所有操作都在这个图标上完成，不需要任何命令行。**
  3. 右键图标 →「打开系统」，或浏览器打开：
        本机访问   http://localhost
        局域网访问 http://192.168.x.x
     手机扫码头：https://192.168.x.x（首次提示证书不受信任，点「继续访问」）

  默认账号 admin / 123456，登录后请立刻在右上角改密码。

【二、让其它电脑和手机能访问】
  用管理员 PowerShell 运行：scripts\\open-firewall.ps1
  （放行 80 和 443 端口，只需做一次）

【三、托盘图标右键菜单（这就是全部日常管理）】
  打开系统（浏览器）      —— 或双击图标
  查看运行日志            —— 服务输出都写到 logs\\server.log
  打开备份目录
  ────────────
  启动服务                —— 服务停了时点这里
  重启服务
  停止服务                —— 会先让数据落盘再退出（优雅关闭）
  立即备份数据
  ────────────
  ✓ 开机自动启动          —— 勾上后开机自动出现托盘图标（弹一次授权窗口，点是）
  ────────────
  退出（停止服务）

  菜单项会随服务状态自动变灰/可点：在跑时"启动"变灰，停了时"停止/重启/备份"变灰。
  启停、备份完成都有气泡提示。这个 exe 是"窗口子系统"程序，Windows 不给它分配控制台，
  所以从机制上不会出现黑框。
  开机自动拉起如果一次没成功（登录那一阵机器忙），托盘每 3 秒自己再试一次、最多 12 次，
  原因会写在 logs\\server.log 的 [tray] 行里。

【四、开机自动启动】
  在服务器右下角的托盘图标上右键 → 勾选「开机自动启动」。
  写的是本机注册表启动项（HKLM\\...\\Run\\WMS-Tray），所以屏幕上会弹一次
  「是否允许应用更改」的授权窗口 —— 点「是」，只有那一次。
  勾上之后在任务管理器「启动应用」里能看到这一行，指向 WMS-Tray.exe。
  网页「系统设置 → 系统状态」只显示当前状态：已开启 / 未开启 / 已失效。
  「已失效」= 启动项还在，但它指向的文件不在了（换过安装目录会出现这种），
  重新勾一次即可修正。
  更早的版本在「启动」文件夹放过 WMS-Tray.bat，现在不再新建；注册表那一份生效后
  服务启动时会自动把它删掉（两份并存会在登录时把托盘拉起两次）。

【五、备份】
  「系统设置」里默认已开启自动备份（每天一次，保留 30 份），备份在 backups\\ 目录。
  恢复：停服务 → 把备份文件复制成 data\\wms.db（删掉 data\\wms.db-wal 和 wms.db-shm）→ 启动。
  网页「系统设置 → 数据备份」也能直接恢复（需要管理员账号 + 管理员密码）。

【六、想恢复成刚装好的样子】
  双击 重置数据.bat（会把当前数据库另存为 data\\wms.db.bak，再套用模板）。

【七、这个包里有什么】
  runtime\\node.exe        这就是 Node 运行时（88MB），系统里不用装
  WMS-Tray.exe             唯一入口：双击启动，右键管理一切
  node_modules\\           运行依赖（已删掉前端构建用的包）
  dist\\web\\               已经构建好的网页
  data\\wms-template.db     空库模板：**首次启动自动建成 data\\wms.db**，重置数据也用它
  src\\ prisma\\ scripts\\   源码和脚本（想改代码的话）

  包里**没有 data\\wms.db**（2026-12-01 起）。以前带着它，于是"解压覆盖"会把现场数据库换成空库
  —— 服务照样正常启动，一声不响。不带着它，覆盖就不可能碰到你的库；第一次启动时系统自己把
  模板落成正式库。

【八、注意】
  - 不要把这个文件夹放在网盘同步目录里（数据库文件被同步会损坏）
  - 不要在两个地方同时启动同一份数据（会锁库）
  - 想改端口：新建 .env 文件，写一行 PORT=8080（参考 .env.example）

版本：v${VERSION}
`;
  }
  return `笔记本电脑仓库管理系统 v${VERSION} —— Linux 服务器版
${'='.repeat(46)}

这个包**不带 Node**，服务器上得自己装（面向已经有 Node 环境的机器）。
数据库、依赖、构建好的网页都在包里，解包即可跑，不需要 npm install。

【一、要求】
  **Node.js 22.18 或更高**（package.json 的 engines 就是这个要求）。
  服务端直接跑 TypeScript，靠的是 Node 自带的类型剥离 —— 不再需要 tsx / esbuild，
  所以版本下限就是这条特性的下限。**Debian/Ubuntu 的 apt 版本不够**：
  Debian 13 的 apt 只给 20.19，跑起来会直接报找不到模块或语法错误。装 Node 三条路：
    · NodeSource（推荐，进 apt 管理）：
        curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
    · 官方二进制包（离线机友好，解开就能用）：
        wget https://nodejs.org/dist/v22-latest/node-v22-latest-linux-x64.tar.xz
        sudo tar -xJf node-v22-latest-linux-x64.tar.xz -C /usr/local --strip-components=1
    · nvm：nvm install 22 && nvm alias default 22
  检查：node -v   （必须 >= 22.18）
  发行版：glibc + OpenSSL 3 —— Ubuntu 22.04/24.04、Debian 12、RHEL/Rocky 9。
  Alpine(musl) 或 CentOS 7 这类要改 prisma/schema.prisma 的 binaryTargets（见该处注释）再重新打包。
  包内已带 Linux 版 Prisma 查询引擎，跑起来不需要联网。

【二、安装】
  sudo mkdir -p /opt/wms
  sudo tar -xzf wms-${VERSION}-linux.tar.gz -C /opt/wms --strip-components=1
  cd /opt/wms
  sh start.sh                      ← 先这么跑一次，确认界面能打开、能登录 admin / 123456

  脚本不需要 chmod（都是 sh xxx.sh 方式调用）。默认端口 80/443 是特权端口，两种办法：
    · 用普通端口：新建 .env 写 PORT=8080 与 HTTPS_PORT=8443
    · 或者给 node 授权：sudo setcap cap_net_bind_service=+ep $(readlink -f $(command -v node))
  用非 root 跑的话（在 wms.service 里加 User=wms），要保证 data/ 与 backups/ 对那个用户可写：
    sudo mkdir -p data backups && sudo chown -R wms:wms data backups

【三、开机常驻（systemd）】
  sudo cp wms.service /etc/systemd/system/wms.service
  # 装的路径不是 /opt/wms 的话，改 wms.service 里的 WorkingDirectory 和 ExecStart
  sudo systemctl daemon-reload
  sudo systemctl enable --now wms
  systemctl status wms
  journalctl -u wms -f              ← 运行日志走 journald
                                    （logs/server.log 是 Windows 托盘那条路的产物，systemd 下不会有）

  停止：sudo systemctl stop wms     ← 会走优雅关闭，数据先落盘
  重启：sudo systemctl restart wms

【四、让局域网其它电脑/手机能访问】
  开放端口（按发行版选一种）：
    sudo ufw allow 80/tcp   && sudo ufw allow 443/tcp
    sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
  启动横幅里会直接打印本机与局域网地址；网页「系统设置 → 系统状态」也显示同一份地址。

【五、备份与恢复】
  「系统设置」里默认已开启自动备份（每天一次，保留 30 份），文件在 backups/。
  网页上可以直接从备份恢复（需要管理员账号 + 管理员密码，恢复后会重启服务）。
  systemd 下这一步的重启由 systemd 负责（服务自己退出，Restart=always 把它带回来），
  不会再另起一个进程抢同一个端口。
  手工恢复：systemctl stop wms → 把备份复制成 data/wms.db → 删掉 data/wms.db-wal 与 wms.db-shm
            → systemctl start wms
  想让自动备份目录挂到别的盘：在 .env 里写 WMS_BACKUP_DIR=/srv/backup-wms（绝对路径），
  不设就是 <安装目录>/backups。网页「系统设置 → 备份目录」显示的是实际生效的那个；
  Windows 托盘的「打开备份目录」始终打开默认的 backups\\，设了变量就得自己去那个目录找。

【六、升级】
  1. 先在网页「系统设置 → 数据备份」点一次「立即备份」
  2. sudo systemctl stop wms
  3. 解压新版本覆盖 —— **包里已经没有 data/wms.db**（2026-12-01 起），所以这一步不可能碰到你的库：
     以前整包带着建好的库，照"解压覆盖"字面做会把现场数据库换成空库，而且服务照样起来不报错。
     backups/ 不在包里；data/ 里只带一份空库模板（wms-template.db），覆盖它不影响你的业务数据。
  4. sh 更新数据库结构.sh   ← 按发布包里的迁移逐条补齐并登记，动手前自动备份；结构没落后它直接说"无需更新"。
     库里没有迁移历史时它会**拒绝**并说明原因（那种库要先跑 npm run db:baseline），
     并且**原样返回退出码**（以前末尾一句 echo 把它吞了，永远返回 0）。
     本包按精简依赖打包，不含 Prisma CLI，所以这一族迁移只能在系统内跑，别去别处找「npx prisma」。
  5. sudo systemctl start wms

【七、想恢复成刚装好的样子】
  sh 重置数据.sh（当前数据库另存为 data/wms.db.bak，再套用空库模板）

【八、这个包里有什么】
  src/ prisma/ scripts/   服务端源码与脚本（前端已经构建进 dist/web）
  dist/web/               网页
  node_modules/           运行依赖（已删掉前端与开发用的包）
  data/wms-template.db    空库模板：**首次启动自动建成 data/wms.db**，重置数据也用它
                          （整包刻意不带 data/wms.db，见第六节第 3 步）
  start.sh                前台启动
  wms.service             systemd 服务单元（开机常驻、崩溃自动重启）
  更新数据库结构.sh        按迁移补齐结构（先自动备份）
  重置数据.sh             恢复成刚装好的状态

【九、注意】
  - 不要放在网盘/NFS 弱一致性挂载上（SQLite 的 WAL 需要正常的文件锁）
  - 同一份 data/wms.db 只能被一个进程打开（会锁库）
  - 网页「系统状态」里的「开机自动启动」在 Linux 上不适用 —— 那是 Windows 启动项，
    Linux 用上面的 systemd

版本：v${VERSION}
`;
}

// ---------------------------------------------------------------- 主流程
console.log(`\n打包 v${VERSION}：${TARGETS.map((t) => (t === 'green' ? 'Windows 绿色包' : 'Linux 服务器包')).join(' + ')}\n`);

if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html'))) {
  console.error('dist/web 不存在，先跑 npm run build');
  process.exit(1);
}

// dist/web 存在但**是旧的**，比不存在更危险：包能打开、界面也能用，只是装的是上一个版本的前端，
// 而"这次改的页面没生效"在装机现场会被当成"改错了"。判断口径复用自检那一份（webIsStale），
// 不在这里再抄一遍"哪些目录算前端源码"。
{
  const stale = webIsStale();
  if (stale.stale) {
    console.error(`✗ dist/web 比前端源码旧（最新的是 ${stale.newestFile || '未知文件'}），先跑 npm run build 再打包`);
    process.exit(1);
  }
}

// 托盘 exe 是提交进仓库的编译产物，而 release 流程不含 build:tray（重编需要 .NET csc，
// 不是每台机器都有）。源码改了忘了重编，发布包里就还是一个旧 exe —— 至少当场喊一声。
const trayCs = path.join(ROOT, 'scripts', 'WMS-Tray.cs');
const trayExe = path.join(ROOT, 'WMS-Tray.exe');
if (fs.existsSync(trayCs) && fs.existsSync(trayExe) && fs.statSync(trayCs).mtimeMs > fs.statSync(trayExe).mtimeMs) {
  // 从"喊一声"升级成"停下来"：发布包里带一个旧托盘 exe，和用户已经装上托盘时，
  // 差别是"托盘行为没更新"，而 release 的其余部分全绿 —— 这种静默的旧产物不能靠人看住警告行。
  console.error('scripts/WMS-Tray.cs 比 WMS-Tray.exe 新：先跑 npm run build:tray 再打包（确实不需要重编就 touch WMS-Tray.exe）');
  process.exit(1);
}
// Prisma Client 与 schema 是否同步（判内容不是判时间：发布包里的时间是打包时刻）
{
  const stale = describeClientFreshness(clientSchemaFreshness(ROOT));
  if (stale) {
    console.error(`打包中止：${stale}`);
    process.exit(1);
  }
}

// 两个包都靠 node_modules/.prisma/client 里已生成的产物运行（prisma CLI 会被剪掉）。
// 没跑过 prisma generate 的机器上打包，得到的是一个"一打开就崩"的包，而现场看不出原因。
if (!fs.existsSync(path.join(ROOT, 'node_modules', '.prisma', 'client', 'index.js'))) {
  console.error('node_modules/.prisma/client 不存在：先跑 npm run prisma -- generate 再打包');
  process.exit(1);
}

fs.mkdirSync(RELEASE_DIR, { recursive: true });
const built = [];
const setupBuilt = [];

for (const target of TARGETS) {
  const linux = target === 'linux';
  const stage = path.join(RELEASE_DIR, `wms-${VERSION}-${target}`);
  const archive = path.join(RELEASE_DIR, `wms-${VERSION}-${target}${linux ? '.tar.gz' : '.zip'}`);
  console.log(`\n—— ${linux ? 'Linux 服务器包' : 'Windows 绿色包'} ——`);

  fs.rmSync(stage, { recursive: true, force: true });
  if (fs.existsSync(archive)) fs.rmSync(archive, { force: true });
  fs.mkdirSync(stage, { recursive: true });

  for (const item of [...SHARED_INCLUDE, ...(linux ? [] : WINDOWS_ONLY)]) {
    const src = path.join(ROOT, item);
    if (!fs.existsSync(src)) {
      console.warn(`  跳过（不存在）：${item}`);
      continue;
    }
    copyRecursive(src, path.join(stage, item), linux);
  }

  copyNodeModules(path.join(stage, 'node_modules'), linux);
  /**
   * 只打一份空库模板，**不再打 `data/wms.db`**。
   *
   * 2026-12-01 在 Linux 上实测到的静默丢数据：包里带着建好的 `data/wms.db`，而《安装说明》
   * 第六节只写了"解压新版本覆盖，不要覆盖 data/" —— 那是靠人自己加 `--exclude`。
   * 照字面做（不加 exclude）实测结果：库的 md5 从 `a93802e7…` 变成包内空库的 `2c256845…`、
   * 哨兵行没了、**服务照样正常起来一声不响**，而哨兵文件还在（tar 不删多余文件），
   * 看上去就像"目录没被动过"。Windows 的 Setup.exe 一直有 `onlyifdoesntexist` 兜着，
   * 绿色包和 Linux 包没有 —— 所以修法不是补一句文档，而是**让任何产物都没有可被覆盖的库**。
   * 首启由 `src/server/boot.mjs` 从模板建库（覆盖 Windows 托盘 / Linux start.sh / systemd 全入口）。
   */
  buildDatabase(path.join(stage, 'data', 'wms-template.db'));

  if (linux) buildLinux(stage);
  else buildWindows(stage);

  fs.writeFileSync(path.join(stage, '安装说明.txt'), notes(target), 'utf8');

  // 压缩之前先按"部署目标"把包问一遍：裁剪清单删错东西不会在任何地方报错，
  // 只会在服务器上表现为"服务起不来"
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package-check.mjs'), stage, target], {
    stdio: 'inherit',
  });

  // ------------------------------------------------------------ 压缩
  // 打包机制两个包共用一套断言：条目数必须等于目录里的文件数。
  // 试过系统自带的 bsdtar：在这套 node_modules 上会段错误（0xC0000005），
  // 产物少 300~1500 个文件却仍然"看着像成功" —— 这类静默少文件比直接报错危险得多。
  const stageFiles = countFiles(stage);
  console.log('  压缩中…');
  // 不写初值：两条分支各自都会赋值，而下面那句比较才是判据 ——
  // 留个 -1 当哨兵反而会让"哪条分支没跑"这种问题被哨兵值掩盖成"少了一个文件"
  let packed;
  if (linux) {
    const tar = gnuTar();
    // 全部用相对路径 + cwd：GNU tar 在 Git Bash 下拿到 `D:\...` 这种绝对路径会写失败
    // （表现为 `Cannot write: Broken pipe`，看着像磁盘问题，其实是路径形式）
    execFileSync(tar, ['--format', 'gnu', '-czf', path.basename(archive), '-C', '.', path.basename(stage)], {
      cwd: RELEASE_DIR,
      stdio: 'inherit',
    });
    packed = Number(
      execFileSync(tar, ['-tzf', path.basename(archive)], {
        cwd: RELEASE_DIR,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\n').filter((l) => l && !l.endsWith('/')).length,
    );
  } else {
    // 不用 `Compress-Archive`：它把条目名写成**反斜杠**，而 zip 规范（APPNOTE 4.6）要求正斜杠。
    // 资源管理器和 7-Zip 认反斜杠，换别的解压器（unzip、Python zipfile、Mac 归档工具）解出来
    // 就是一堆乱码文件名 —— 现象是"这个包坏了"，而打包这台机器上验过一切正常，最难联想到原因。
    const zipPs = [
      `$ErrorActionPreference='Stop'`,
      'Add-Type -AssemblyName System.IO.Compression; Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$root=(Resolve-Path -LiteralPath '${stage}').Path.TrimEnd('\\')`,
      `$pre=(Split-Path -Leaf $root)+'/'`,
      `$dst='${archive}'`,
      'if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }',
      '$fs=[IO.File]::Open($dst,[IO.FileMode]::Create)',
      'try {',
      '  $arc=New-Object IO.Compression.ZipArchive($fs,[IO.Compression.ZipArchiveMode]::Create)',
      '  try {',
      '    $n=0',
      "    foreach ($f in [IO.Directory]::GetFiles($root,'*',[IO.SearchOption]::AllDirectories)) {",
      "      $rel=$pre+$f.Substring($root.Length+1).Replace('\\','/')",
      '      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($arc,$f,$rel,[IO.Compression.CompressionLevel]::Optimal) | Out-Null',
      '      $n++',
      '    }',
      '    Write-Output "entries=$n"',
      '  } finally { $arc.Dispose() }',
      '} finally { $fs.Dispose() }',
    ].join('; ');
    const zipOut = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', zipPs], {
      encoding: 'utf8',
    });
    packed = Number((String(zipOut).match(/entries=(\d+)/) ?? [])[1] ?? -1);
  }
  if (packed !== stageFiles) {
    console.error(`✗ 压缩条目数 ${packed} ≠ 目录文件数 ${stageFiles}，这个包不能用`);
    process.exit(1);
  }

  built.push({ name: path.basename(archive), dir: mb(dirSize(stage)), file: mb(fs.statSync(archive).size), files: stageFiles });
  console.log(`  ✓ ${packed} 个文件全部入包`);

  // （这里原来是"薄升级包"：清单 + tar，从同一份 staging 出发，约 8MB，
  //   给已经装好的机器在网页里换文件用。2026-12-01 随小包升级功能一起移除 ——
  //   覆盖安装不动 data/、备份恢复能兜住现场、而更新本来不常做，
  //   不值得为省一次重装保留一条"换掉正在运行的程序文件"的路径。
  //   结构怎么跟上代码，改由发布包里的「更新数据库结构.bat / .sh」负责，它动手前会先备份。）

  // ------------------------------------------------------------ 安装程序（只有 Windows）
  // 同样从**这份 staging** 出发：装出来的东西必须和绿色包逐文件相同，
  // 否则"同一个版本两条落地路线给出不一样的一套文件"，而那没有任何地方会报错。
  if (!linux) {
    console.log('  生成 Setup.exe（Inno Setup）…');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package-installer.mjs'), stage, VERSION], { stdio: 'inherit' });
    const exe = path.join(RELEASE_DIR, `wms-${VERSION}-setup.exe`);
    setupBuilt.push({ name: path.basename(exe), file: mb(fs.statSync(exe).size) });
  }
}

console.log('');
for (const b of built) {
  console.log(`  整包    ${b.name}  解压后 ${b.dir} → 压缩包 ${b.file}（${b.files} 个文件）`);
}
for (const s of setupBuilt) {
  console.log(`  安装器  ${s.name}  ${s.file}（给不懂技术的人：双击 → 下一步 ×3 → 完成）`);
}
console.log('');
console.log('  整包不含：data（只带空库模板，首次启动自己建库）、backups、.env、node_modules 里的前端与开发依赖');
console.log('  已装好的机器更新 = 覆盖安装（Setup.exe 或整包解压）；**包里不带 data/wms.db，所以覆盖不可能吃掉现场库**');
console.log('');
