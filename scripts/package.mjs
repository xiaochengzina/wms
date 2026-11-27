/**
 * 打包发布。
 *
 * 三种模式：
 *   node scripts/package.mjs                 小包（约 1.5MB）：源码 + 已构建前端，目标机器自己 npm install
 *   node scripts/package.mjs --with-deps     含依赖（约 150MB）：目标机器可离线，但仍需装 Node
 *   node scripts/package.mjs --green         绿色版（约 80MB）：连 Node 运行时都带上，解压即用、零安装
 *
 * 绿色版额外做了三件事：
 *   1. 把当前跑着的 node.exe 复制进包里的 runtime\ 目录
 *   2. 精简 node_modules：删掉纯前端/开发用的包（antd、react、typescript、vite…），只留服务端运行需要的
 *   3. 内置一个已经建好表和管理员账号的空数据库，第一次打开就能登录，不需要任何命令
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';

const ROOT = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

const GREEN = process.argv.includes('--green');
const WITH_DEPS = process.argv.includes('--with-deps') || GREEN;

const RELEASE_DIR = path.join(ROOT, 'release');
const SUFFIX = GREEN ? '-green' : '';
const STAGE = path.join(RELEASE_DIR, `wms-${VERSION}${SUFFIX}`);
const ZIP = path.join(RELEASE_DIR, `wms-${VERSION}${SUFFIX}.zip`);

/** 要打进包里的东西 */
const INCLUDE = [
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
  'WMS-Tray.exe',
];

const SKIP_INSIDE = new Set(['node_modules', '.git', 'data', 'backups', '.artifacts', 'release', '.env']);

/**
 * 绿色版里可以删掉的包：全部是前端（已经打进 dist）或开发期工具，服务端运行时不 import。
 * 服务端实际只用到：fastify、@fastify/cookie、@fastify/static、@prisma/client、zod、selfsigned。
 */
const GREEN_PRUNE = [
  'antd', '@ant-design', '@rc-component', 'effect', 'react', 'react-dom', 'react-router-dom', 'scheduler',
  '@tanstack', '@zxing', 'jsbarcode',
  'typescript', 'playwright-core', 'vite', '@vitejs', '@types', 'concurrently',
  'prisma', '@prisma/engines', '.cache',
];

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_INSIDE.has(name)) continue;
      copyRecursive(path.join(src, name), path.join(dest, name));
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

// ---------------------------------------------------------------- 准备一个干净的数据库
function buildDatabase(targetFile) {
  const tmp = path.join(RELEASE_DIR, '.tmp-db');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const url = `file:${path.join(tmp, 'wms.db').replace(/\\/g, '/')}`;
  // DATABASE_URL 给 prisma CLI 用；WMS_DB_FILE 给 seed.ts 用（它会经过 env.ts，那里以 WMS_DB_FILE 为准）
  const env = { ...process.env, DATABASE_URL: url, WMS_DB_FILE: path.join(tmp, 'wms.db') };

  console.log('  建表 + 初始化管理员账号…');
  execSync('npx prisma db push --skip-generate', { cwd: ROOT, env, stdio: 'pipe' });
  execSync('npx tsx prisma/seed.ts', { cwd: ROOT, env, stdio: 'pipe' });

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'wms.db'), targetFile);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 开始
console.log(`\n打包 v${VERSION}${GREEN ? '（绿色版 · 零安装）' : WITH_DEPS ? '（含依赖）' : '（不含依赖）'}\n`);

if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html'))) {
  console.error('dist/web 不存在，先跑 npm run build');
  process.exit(1);
}

// 托盘 exe 是提交进仓库的编译产物，而 release 流程不含 build:tray（重编需要 .NET csc，
// 不是每台机器都有）。源码改了忘了重编，发布包里就还是一个旧 exe —— 至少当场喊一声。
const trayCs = path.join(ROOT, 'scripts', 'WMS-Tray.cs');
const trayExe = path.join(ROOT, 'WMS-Tray.exe');
if (fs.existsSync(trayCs) && fs.existsSync(trayExe) && fs.statSync(trayCs).mtimeMs > fs.statSync(trayExe).mtimeMs) {
  console.warn('⚠️  scripts/WMS-Tray.cs 比 WMS-Tray.exe 新：发布包里的托盘是旧编译产物，请跑 npm run build:tray');
}

// 绿色版会删掉 @prisma/engines，运行时靠 node_modules/.prisma/client 里已生成的产物
// （含 query_engine-windows.dll.node）。没跑过 prisma generate 的机器上打包，
// 得到的是一个"双击即崩"的绿色包，而现场根本看不出原因。
if (GREEN && !fs.existsSync(path.join(ROOT, 'node_modules', '.prisma', 'client', 'index.js'))) {
  console.error('node_modules/.prisma/client 不存在：先跑 npx prisma generate 再打绿色包');
  process.exit(1);
}

fs.rmSync(STAGE, { recursive: true, force: true });
if (fs.existsSync(ZIP)) fs.rmSync(ZIP, { force: true });
fs.mkdirSync(STAGE, { recursive: true });

for (const item of INCLUDE) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) {
    console.warn(`  跳过（不存在）：${item}`);
    continue;
  }
  copyRecursive(src, path.join(STAGE, item));
}

// ---------------------------------------------------------------- 绿色版：Node 运行时 + 精简依赖 + 内置数据库
if (GREEN) {
  // 1. Node 运行时（直接用当前跑着的这个 node.exe，版本肯定对）
  const runtimeDir = path.join(STAGE, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(runtimeDir, 'node.exe'));
  console.log(`  已内置 Node ${process.version}`);

  // 2. 依赖
  console.log('  复制依赖（约 1 分钟）…');
  try {
    execFileSync(
      'robocopy',
      [path.join(ROOT, 'node_modules'), path.join(STAGE, 'node_modules'), '/E', '/MT:8', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP'],
      { stdio: 'ignore' },
    );
  } catch (err) {
    // robocopy 用 0~7 表示成功（1=有文件被复制），8 以上才是真失败
    if ((err.status ?? 99) > 7) throw err;
  }
  console.log('  精简依赖（删掉纯前端和开发用的包）…');
  for (const name of GREEN_PRUNE) {
    for (const target of [path.join(STAGE, 'node_modules', name)]) {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    }
  }
  // 手工裁剪清单最容易出的问题不是"多删"，而是"删不掉还没人知道"：
  // 依赖改名、装成传递依赖、或拼错一个字母，那一项就静默地留在包里，
  // 绿色包一点点变胖而没人察觉。所以裁剪后要回头核对每一项确实处理过了。
  const notFound = GREEN_PRUNE.filter((n) => !fs.existsSync(path.join(ROOT, 'node_modules', n)));
  if (notFound.length) {
    console.warn(`⚠️  GREEN_PRUNE 里这些包在本机 node_modules 找不到，等于没被裁剪：${notFound.join('、')}`);
    console.warn('   依赖改名或换包时请同步这份清单（它不会自动跟着 package.json 变）。');
  }
  for (const entry of fs.readdirSync(path.join(STAGE, 'node_modules'))) {
    if (entry.startsWith('rc-')) fs.rmSync(path.join(STAGE, 'node_modules', entry), { recursive: true, force: true });
  }

  // 3. 内置数据库（建好表 + 管理员账号，业务数据为空）
  buildDatabase(path.join(STAGE, 'data', 'wms.db'));
  fs.copyFileSync(path.join(STAGE, 'data', 'wms.db'), path.join(STAGE, 'data', 'wms-template.db'));

  // 4. 启动脚本统一用仓库里那份（内部会自动找 runtime\node.exe）。
  //    .bat 只保留 ASCII 三行，中文提示由 scripts/start-console.mjs 打 ——
  //    cmd.exe 读 .bat 用的是当前代码页，写中文会被拆错。

  fs.writeFileSync(
    path.join(STAGE, '重置数据.bat'),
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
      'echo 正在停止服务…',
      'curl -s -m 3 -X POST http://127.0.0.1/api/system/shutdown >nul 2>&1',
      'ping -n 6 127.0.0.1 >nul',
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
    path.join(STAGE, '更新数据库结构.bat'),
    [
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'echo 这一步把数据库结构补齐到当前程序版本（只加列，不修改也不删除任何数据）。',
      'echo 只在启动时看到"数据库结构落后于代码"的提示时才需要运行。',
      'echo.',
      'set /p ok=确定要继续吗？输入 y 回车：',
      'if /i not "%ok%"=="y" ( echo 已取消。& pause & exit /b 0 )',
      'echo 正在停止服务…',
      'curl -s -m 3 -X POST http://127.0.0.1/api/system/shutdown >nul 2>&1',
      'ping -n 6 127.0.0.1 >nul',
      'if exist "runtime\\node.exe" (',
      '  "runtime\\node.exe" node_modules\\tsx\\dist\\cli.mjs scripts\\sync-schema.mjs --yes',
      ') else (',
      '  node node_modules\\tsx\\dist\\cli.mjs scripts\\sync-schema.mjs --yes',
      ')',
      'echo.',
      'echo 完成后重新双击 WMS-Tray.exe 启动。',
      'pause',
      '',
    ].join('\r\n'),
    'utf8',
  );
}

// ---------------------------------------------------------------- 安装说明
const readme = GREEN
  ? `笔记本电脑仓库管理系统 v${VERSION} —— 绿色版（零安装）
${'='.repeat(46)}

这个版本**不用装任何东西**：Node 运行时、依赖、数据库都在包里。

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
  ✓ 开机自动启动          —— 勾上后开机自动出现托盘图标
  ────────────
  退出（停止服务）

  菜单项会随服务状态自动变灰/可点：在跑时"启动"变灰，停了时"停止/重启/备份"变灰。
  启停、备份完成都有气泡提示。这个 exe 是"窗口子系统"程序，Windows 不给它分配控制台，
  所以从机制上不会出现黑框。

【四、开机自动启动】
  在服务器右下角的托盘图标上右键 → 勾选「开机自动启动」，不需要管理员权限。
  网页「系统设置 → 系统状态」只显示当前是否已开启（改的是本机 Windows 启动项，
  属于本机运维操作，所以网页上不放开关）。

【五、备份】
  「系统设置」里默认已开启自动备份（每天一次，保留 30 份），备份在 backups\\ 目录。
  恢复：停服务 → 把备份文件复制成 data\\wms.db（删掉 data\\wms.db-wal 和 wms.db-shm）→ 启动。

【六、想恢复成刚装好的样子】
  双击 重置数据.bat（会把当前数据库另存为 data\\wms.db.bak，再套用模板）。

【七、这个包里有什么】
  runtime\\node.exe        这就是 Node 运行时（88MB），系统里不用装
  WMS-Tray.exe             唯一入口：双击启动，右键管理一切
  node_modules\\           运行依赖（已删掉前端构建用的包）
  dist\\web\\               已经构建好的网页
  data\\wms.db              数据库（已建好表和管理员账号）
  data\\wms-template.db     空库模板，重置时用
  src\\ prisma\\ scripts\\   源码和脚本（想改代码的话）

【八、注意】
  - 不要把这个文件夹放在网盘同步目录里（数据库文件被同步会损坏）
  - 不要在两个地方同时启动同一份数据（会锁库）
  - 想改端口：新建 .env 文件，写一行 PORT=8080（参考 .env.example）

版本：v${VERSION}
`
  : `笔记本电脑仓库管理系统  v${VERSION}
${'='.repeat(40)}

【一、准备】
  需要 Node.js 20.11 或更高版本（推荐 22 / 24）。
  检查：命令行执行 node -v
  没有的话去 https://nodejs.org 下载 LTS 版安装。

${WITH_DEPS ? '  本包已包含 node_modules，可以离线运行。\n' : '  本包不含 node_modules，第一次启动前需要联网装一次依赖。\n'}

【二、安装】
  把整个文件夹放到比如 D:\\WMS，然后在文件夹里打开命令行：

${WITH_DEPS ? '    npm run setup' : '    npm install\n    npm run build\n    npm run setup'}

  npm run setup 会建数据库、建管理员账号（admin / 123456）。

  如果复制的是 .env.example，先复制成 .env（默认配置就能用，不用改）。

【三、启动】
  双击 start.bat
  窗口里会显示访问地址，例如：
    本机访问   http://localhost
    局域网访问 http://192.168.x.x
  手机扫码头：https://192.168.x.x（首次提示证书不受信任，点「继续访问」）

  浏览器打开上面的地址即可，登录 admin / 123456，登录后马上改密码。

  不想看到黑窗口：双击 WMS-Tray.exe，右下角出现托盘图标，右键即可管理服务、备份、开机自启。
  日志在 logs\server.log。

【四、让局域网其它电脑/手机能访问】
  用管理员 PowerShell 运行：scripts\\open-firewall.ps1
  （会放行 80 和 443 端口）

【五、日常运维】
  - 开机自启：托盘图标右键 → 勾选「开机自动启动」（网页里只显示状态）
  - 自动备份：网页「系统设置」里默认已开启（每天一次，保留 30 份）
  - 备份文件在 backups\\ 目录，可以下载或复制到别的盘
  - 恢复：停服务 → 把备份文件复制成 data\\wms.db（删掉 wms.db-wal / wms.db-shm）→ 启动

【六、升级】
  1. 先备份（系统设置里点「立即备份」）
  2. 停掉服务，保留 data\\ 和 backups\\ 两个目录
  3. 用新版本的其它文件覆盖（别覆盖 data 和 backups）
  4. npm install（如果依赖有变化）→ npm run build
  5. **更新数据库结构**：npm run db:migrate
     - 第一次用迁移的老库先跑一次 npm run db:baseline（只补迁移历史，不动业务数据）
     - 绿色包没有命令行环境：双击「更新数据库结构.bat」（只加新列；改名/改类型会拒绝并说明原因）
     - 漏了这一步的典型症状：启动时提示"数据库结构落后于代码"，或第一次写入报 no such column
  6. 启动服务

【七、端口改了】
  改 .env 里的 PORT（默认 80）。改完记得防火墙也要放行对应端口。

版本：v${VERSION}
`;
fs.writeFileSync(path.join(STAGE, '安装说明.txt'), readme, 'utf8');

// 源码版/含依赖版：附 start.bat 供命令行启动（这类包本来就是给会用命令行的人）。
// 绿色版：只留 WMS-Tray.exe 一个入口，不放任何启动脚本 —— 一切交给托盘。
if (!GREEN) {
  fs.copyFileSync(path.join(ROOT, 'start.bat'), path.join(STAGE, 'start.bat'));
}

// ---------------------------------------------------------------- 压缩
console.log('  压缩中（绿色版比较慢，请稍等）…');
const stageSize = dirSize(STAGE);
// 不用 `Compress-Archive`：它把条目名写成**反斜杠**，而 zip 规范（APPNOTE 4.6）要求正斜杠。
// 资源管理器和 7-Zip 认反斜杠，换别的解压器（unzip、Python zipfile、Mac 归档工具）解出来
// 就是一堆乱码文件名 —— 现象是"这个包坏了"，而打包这台机器上验过一切正常，最难联想到原因。
// 这里直接走 .NET 的 ZipArchive，条目名自己拼（正斜杠）。
// 试过系统自带的 bsdtar：在这套 node_modules 上会段错误（0xC0000005），产物少了 300 个文件还看着像成功。
const stageFiles = fs.readdirSync(STAGE, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length;
const zipPs = [
  `$ErrorActionPreference='Stop'`,
  'Add-Type -AssemblyName System.IO.Compression; Add-Type -AssemblyName System.IO.Compression.FileSystem',
  `$root=(Resolve-Path -LiteralPath '${STAGE}').Path.TrimEnd('\\')`,
  // 条目要带顶层目录名：Compress-Archive 原来就是这么排的，解压出来是一个文件夹而不是散一地的文件
  `$pre=(Split-Path -Leaf $root)+'/'`,
  `$dst='${ZIP}'`,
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
  "    Write-Output \"entries=$n\"",
  '  } finally { $arc.Dispose() }',
  '} finally { $fs.Dispose() }',
].join('; ');
const zipOut = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', zipPs], {
  encoding: 'utf8',
});
// 条目数必须和目录里的文件数一致：漏文件不会报错，只会让人在实机上撞到"某个文件不存在"
const packed = Number((String(zipOut).match(/entries=(\d+)/) ?? [])[1] ?? -1);
if (packed !== stageFiles) {
  console.error(`✗ 压缩条目数 ${packed} ≠ 目录文件数 ${stageFiles}，这个包不能用`);
  process.exit(1);
}
console.log(`  ✓ ${packed} 个文件全部入包（条目名用正斜杠）`);

const zipSize = fs.statSync(ZIP).size;
console.log('');
console.log(`  目录   ${path.relative(ROOT, STAGE)}  （${mb(stageSize)}）`);
console.log(`  压缩包 ${path.relative(ROOT, ZIP)}  （${mb(zipSize)}）`);
console.log('');
console.log(`  含：${INCLUDE.join('、')}${WITH_DEPS ? '、node_modules' : ''}${GREEN ? '、runtime/node.exe、data/wms.db' : ''}`);
console.log(`  不含：data、backups、.env${WITH_DEPS ? '' : '、node_modules'}`);
console.log('');
