#!/usr/bin/env node
/**
 * 安装程序真机自检：真装一次 → 真覆盖安装一次 → 真卸载一次。
 *
 * 为什么必须真跑（而不是读 .iss 的注释自我安慰）：`Excludes: "data\*"`、
 * `onlyifdoesntexist`、`IsUninstallSilent` 那三支笔都是**语义约定**，
 * ISCC 编译通过只证明语法没错。而它们的断言对象是"现场数据还在不在" ——
 * 打错一个字符的后果是覆盖安装把客户的库换成空库，且整个过程一声不响。
 * 这条脚本装到一个临时目录里，先放哨兵文件，再走完三步，逐项比对哨兵。
 *
 * 它不进 `npm run check`：要管理员授权（弹一次 UAC）、会往本机写东西、单跑约两分钟。
 * 也不进 `npm run verify` —— `verify` 跑在出包**之前**，那时还没有 `Setup.exe` 可装。
 * 所以它是发版动作自己的第 4 步（`release` 之后、打 tag 之前），只能人点着跑。
 *
 * 用法：node scripts/installer-check.mjs [setup.exe 路径]
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 同 package.mjs：临时目录打包时这一支要跟着走，否则它去 release/ 找上一版留下的旧 exe
const RELEASE = process.env.WMS_RELEASE_DIR ? path.resolve(process.env.WMS_RELEASE_DIR) : path.join(ROOT, 'release');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
// 第一个不是开关的参数才是 setup.exe 路径（上一版直接把 argv[2] 当路径，
// 于是 `--with-tasks` 被当成文件名，报的是"找不到安装程序"—— 一句把人往错方向带）
const positional = process.argv.slice(2).find((a) => !a.startsWith('--'));
const SETUP = positional ? path.resolve(positional) : path.join(RELEASE, `wms-${VERSION}-setup.exe`);
// 开关与路径解析必须写在同一处、且在第一次使用之前。上一版把 WITH_TASKS 声明留在下面，
// 而开场白就读它 → ESM 顶层 TDZ，脚本一启动就 ReferenceError。`test:installer` 不在 check / verify 里，
// 于是这个状态从 2026-11-29 一直红到真发版那天才被跑出来。
const WITH_TASKS = process.argv.includes('--with-tasks');

let failed = 0;
const ok = (name, cond, extra = '') => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
  if (!cond) failed++;
};

if (!fs.existsSync(SETUP)) {
  console.error(`✗ 找不到安装程序：${SETUP}\n  先跑 npm run release（或 node scripts/package.mjs --win）`);
  process.exit(1);
}
// 比对基准是**镜像目录**（安装程序真正吃的那份：整包去掉 data/backups/logs），
// 再手工加回那两个库文件 —— 拿整包做基准会把"刻意排除 data"也算成缺失
// staging 目录名跟着 target 一起从 green 改成 win（镜像目录 = staging 名 + -installer）
const MIRROR = path.join(RELEASE, `wms-${VERSION}-win-installer`);
const expectFiles = fs.existsSync(MIRROR) ? listFiles(MIRROR).length + 2 : 0;

const workDir = path.join(ROOT, '.artifacts', `installer-${Date.now()}`);
const APP = path.join(workDir, 'WMS');
const SENTINEL = path.join(APP, 'data', 'sentinel.txt');
fs.mkdirSync(workDir, { recursive: true });

console.log(`\n安装程序真机自检（v${VERSION}）${WITH_TASKS ? ' — 带任务模式' : ''}\n  装到临时目录：${APP}`);
console.log(WITH_TASKS
  ? '  本次会**真的**勾上「开机自动启动」与「允许局域网访问」\n'
  : '  排除的任务：自启 / 防火墙（这两条都会改这台机器的全局状态）\n');

/**
 * 跑一次需要提权的进程。
 *
 * 两种"非 0"要分清楚，不然报错会指错方向：
 *   - PS 那边直接抛（拿不到 ExitCode，这里记成 -99）= **授权窗口被取消或没人点**，
 *     安装程序根本没跑起来，现场看起来像"包坏了"而其实是没人点「是」。
 *   - 安装程序自己的退出码：Inno 的编号是有意义的（2=用户取消了安装，5=管理员权限不足…）。
 * 一次调用最多等 12 分钟：授权窗口挂在屏幕上等人点是常态，掐早了会误报成失败。
 */
function runElevated(file, args) {
  // 空参数数组不能传给 -ArgumentList（PowerShell 的参数校验会直接拒绝："不能为 Null 或空"），
  // 上一版带界面卸载就是这么没跑起来的 —— 而报的错看着像安装包坏了
  const argList = args.length ? ` -ArgumentList @(${args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')})` : '';
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `$p = $null`,
    `$p = Start-Process -FilePath '${file.replace(/'/g, "''")}'${argList} -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    // 必须写成 Write-Output：裸的 `WRITE-DONE:$($p.ExitCode)` 会被 PowerShell 当成一条命令名，
    // 报 CommandNotFoundException —— 上一版就是这么把一次成功的安装读成"没跑起来"的
    `Write-Output ('WRITE-DONE:' + $(if ($null -ne $p) { $p.ExitCode } else { '-98' }))`,
  ].join('; ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 12 * 60_000 });
  const m = String(r.stdout || '').match(/WRITE-DONE:(-?\d+)/);
  const code = m ? Number(m[1]) : -99;
  return { code, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

/** 把"非 0"翻译成人话：授权被取消、PS 自己出错、安装程序自己的错误码，是三件不同的事 */
function whyFailed(r) {
  const err = String(r.stderr || '');
  if (r.code === -99) {
    if (/取消|cancel/i.test(err)) return '授权窗口被点了「否」/取消 —— 安装程序根本没跑起来，不是包坏了';
    return `提权那一步没跑成（PowerShell 报错，不是安装程序）。它说：${err.replace(/\s+/g, ' ').slice(0, 220)}`;
  }
  if (r.code === -98) return 'Start-Process 没给出进程对象（授权过了但进程没建起来）';
  const hint = { 2: '用户在安装向导里点了取消', 5: '管理员权限不足', 6: '初始化失败', 8: '文件被占用，需要重启' }[r.code];
  return `安装程序退出码 ${r.code}${hint ? `（${hint}）` : ''}`;
}

// 默认模式刻意排除 autostart/firewall（那两条会改本机全局状态，日常自检不该动）。
// desktopicon 那一档已随向导一起删掉（2026-12-01）：/MERGETASKS 里点名一个不存在的任务，
// Inno 的表现是静默忽略 —— 留着只会让下一个人以为"桌面图标还会被排除"。
// 带 `--with-tasks` 时会**真的勾上 autostart + firewall** 装一次，用来验装机向导那两条路径
// 到底生不生效 —— 它必须跑完就把改动的东西撤干净，见下面的回滚段。
const NO_TASKS = WITH_TASKS ? [] : ['/MERGETASKS=!autostart,!firewall'];
if (WITH_TASKS) {
  console.log('  ⚠️ --with-tasks：这次会真写 HKLM 启动项、真加两条防火墙规则');
  console.log('     跑完这一段会逐项撤销并复核；中途失败也要手工检查这三样：');
  console.log('       HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run 的 WMS-Tray 值');
  console.log("       防火墙规则 'WMS 仓库管理系统 (TCP 80)' / '(TCP 443)'");
}
// /NOCLOSEAPPLICATIONS 现在是**保险**而不是必需：.iss 已经不用 AppMutex 了
// （Inno 的 mutex 检测发生在 PrepareToInstall 之前，会先让用户关掉托盘而服务不会被停 ——
//  那个顺序正好落回"服务占着查询引擎 DLL"的坑，详见 wms.iss 里 [Setup] 那段注释）。
// 留着它是因为这条自检绝不该结束本机任何一个进程：真因由 [Code] 里那段"按路径精确匹配"负责。
const COMMON = ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS', ...NO_TASKS];
/** 每一步单独一个日志，且写在临时目录**外面**：失败时整个 workDir 会被清掉，
 *  日志跟着一起没就等于什么都没查到（放 .artifacts\installer-logs\，每次覆盖） */
const LOG_DIR = path.join(ROOT, '.artifacts', 'installer-logs');
fs.rmSync(LOG_DIR, { recursive: true, force: true }); // 必须先清：否则失败时 dumpLog 会把**上一轮**的日志当成本轮的打出来（2026-11-29 实际误导过一次）
fs.mkdirSync(LOG_DIR, { recursive: true });
const logFor = (tag) => path.join(LOG_DIR, `${tag}.log`);

try {
  // ------------------------------------------------------------ 1) 首装
  console.log('【1】第一次安装');
  const t1 = Date.now();
  const first = runElevated(SETUP, [...COMMON, `/LOG=${logFor('install')}`, `/DIR=${APP}`]);
  ok('安装程序退出码为 0', first.code === 0, whyFailed(first));
  if (first.code !== 0) dumpLog('install');
  if (!fs.existsSync(path.join(APP, 'WMS-Tray.exe'))) {
    // 第一步没成，后面两步（覆盖安装、卸载）断言的是不存在的东西 ——
    // 继续跑只会得到一串红加一句 ENOENT，把真正的因由埋掉
    throw new Error('第一次安装没有产出可检查的目录，后面两步跳过');
  }
  ok(`首装耗时 ${((Date.now() - t1) / 1000).toFixed(0)} 秒`, fs.existsSync(path.join(APP, 'WMS-Tray.exe')));
  ok('托盘在', fs.existsSync(path.join(APP, 'WMS-Tray.exe')));
  ok('内置 Node 在', fs.existsSync(path.join(APP, 'runtime', 'node.exe')));
  ok('自启 CLI 在（托盘与 Setup 都调它）', fs.existsSync(path.join(APP, 'scripts', 'autostart-cli.mjs')));
  ok('停止脚本在（覆盖安装前要先优雅停服）', fs.existsSync(path.join(APP, 'scripts', 'stop-server.mjs')));
  ok('防火墙脚本在（Setup 复用它而不是另写 netsh）', fs.existsSync(path.join(APP, 'scripts', 'open-firewall.ps1')));
  ok('库带迁移历史', (() => {
    const db = path.join(APP, 'data', 'wms.db');
    return fs.existsSync(db) && fs.readFileSync(db).includes('_prisma_migrations');
  })());
  if (expectFiles) {
    const installed = listFiles(APP).filter((f) => !/^unins000\.(exe|dat)$/.test(f));
    const staged = new Set(listFiles(MIRROR));
    const got = installed.length;
    ok(`文件数与暂存目录一致（应 ${expectFiles}，实 ${got}）`, got === expectFiles, got !== expectFiles ? `差 ${got - expectFiles} 个` : '');
    if (got !== expectFiles) {
      // 光报"差 843 个"没用，得说清差的是谁 —— 模式一眼就能看出来（同一顶层目录 / 同一扩展名 / 路径特别长）
      const set = new Set(installed);
      const missing = [...staged].filter((f) => !set.has(f));
      const extra = installed.filter((f) => !staged.has(f));
      const hist = {};
      for (const m of missing) {
        const k = m.includes('/') ? m.split('/').slice(0, m.startsWith('node_modules/') ? 2 : 1).join('/') : '(根目录)';
        hist[k] = (hist[k] || 0) + 1;
      }
      const longest = missing.map((m) => m.length).sort((a, b) => b - a)[0] || 0;
      console.log(`    缺 ${missing.length} 个、多 ${extra.length} 个`);
      console.log('    缺的按顶层目录：', Object.entries(hist).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}=${v}`).join('  '));
      console.log('    缺的路径长度最大值：', longest, '  样本：', missing.slice(0, 6).join(' | '));
    }
  } else {
    console.log('  · 镜像目录不在，跳过文件数比对（正常发版流程里 setup.exe 就是用它编的）');
  }

  if (WITH_TASKS) {
    console.log('\n【1b】装机向导的勾选框到底生不生效（默认模式跳过的就是这一段）');
    const run = (s) => String(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', s], { encoding: 'utf8' }).stdout || '').trim();
    // 读启动项刻意**不用我们自己的实现**：同一份代码读写，bug 会一起错，测出来的是"我猜的和代码算的一样"
    const b64 = (run(
      `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Item -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run').GetValue('WMS-Tray','')))`,
    ).match(/[A-Za-z0-9+/=]{8,}/) ?? [''])[0];
    const val = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
    ok('勾了「开机自动启动」→ HKLM 里真有 WMS-Tray，且指向本次装的这一份', val === `"${APP}\\WMS-Tray.exe"`, JSON.stringify(val));
    const fw = run("(@(Get-NetFirewallRule -DisplayName 'WMS 仓库管理系统 (TCP 80)','WMS 仓库管理系统 (TCP 443)' -ErrorAction SilentlyContinue).Count)");
    ok('勾了「允许局域网访问」→ 两条防火墙规则真的加上了（复用的是 open-firewall.ps1）', Number(fw) >= 2, `命中 ${fw} 条`);
    const acl = run(`(icacls ${JSON.stringify(APP + '\\data')}) -join ' '`);
    ok('data 目录真给了 Users 修改权限（[Dirs] 的 users-modify，防"装完能打开、一入库就 500"）', /(UI|Users)[^)]*\(?M\)?/i.test(acl), acl.slice(0, 150) || '（icacls 没输出）');
  }

  // ------------------------------------------------------------ 2) 放哨兵，再覆盖安装
  console.log('\n【2】覆盖安装（关键：现场数据一个字都不能动）');
  fs.writeFileSync(SENTINEL, '现场数据的替身：这一步之后它必须还在');
  // 覆盖安装前，.iss 会先跑 scripts\stop-server.mjs 优雅停服。这个临时目录里没有 PID 文件，
  // 那个脚本就会退到"按端口找监听"—— 而默认端口 80 上跑的正是本机那个**正在服务的实例**。
  // 所以这里先给临时目录钉一个没人用的端口：自检不该碰用户的进程，这条没有商量余地。
  const port = await freePort();
  fs.writeFileSync(path.join(APP, '.env'), `PORT=${port}\n`, 'utf8');
  console.log(`  临时目录的端口钉成 ${port}（避免停止脚本按 80 兜底砍到本机正在跑的实例）`);
  const dbPath = path.join(APP, 'data', 'wms.db');
  const dbBefore = fs.readFileSync(dbPath);
  // 库改成"明显不是模板"的内容：覆盖安装若把它换掉，这里立刻看得出来
  fs.writeFileSync(dbPath, Buffer.concat([dbBefore, Buffer.from('SENTINEL-DB-BYTES')]));
  const dbLen = fs.statSync(dbPath).size;

  const second = runElevated(SETUP, [...COMMON, `/LOG=${logFor('upgrade')}`, `/DIR=${APP}`]);
  ok('覆盖安装退出码为 0', second.code === 0, whyFailed(second));
  if (second.code !== 0) dumpLog('upgrade');
  ok('哨兵文件还在（镜像排除 data 真的生效）', fs.existsSync(SENTINEL));
  ok(
    '库里那份数据没被换成模板（onlyifdoesntexist 真的生效）',
    fs.statSync(dbPath).size === dbLen && fs.readFileSync(dbPath).includes('SENTINEL-DB-BYTES'),
    `大小 ${fs.statSync(dbPath).size} / 期望 ${dbLen}`,
  );

  // ------------------------------------------------------------ 3) 卸载
  console.log(WITH_TASKS
    ? '\n【3】带界面的卸载 —— 请在弹出的确认框里点「是」（连数据一起删）：这次验的是确认框那条分支'
    : '\n【3】静默卸载（默认必须保留数据）');
  const unins = path.join(APP, 'unins000.exe');
  ok('卸载器在 {app} 根上（不在暂存目录、也不在 data\\）', fs.existsSync(unins));
  const third = runElevated(unins, WITH_TASKS ? [] : ['/SILENT', '/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', `/LOG=${logFor('uninstall')}`]);
  ok('卸载退出码为 0', third.code === 0, whyFailed(third));
  if (third.code !== 0 && !WITH_TASKS) dumpLog('uninstall');
  ok('程序文件被删掉了', !fs.existsSync(path.join(APP, 'WMS-Tray.exe')));
  if (WITH_TASKS) {
    ok('点了「是」之后 data\\ 真被删（确认框那条分支不只是写着好看）', !fs.existsSync(path.join(APP, 'data')), fs.existsSync(path.join(APP, 'data')) ? 'data 还在' : '已删净');
  } else {
    ok('data\\sentinel.txt 保留下来', fs.existsSync(SENTINEL));
    ok('数据库也保留下来', fs.existsSync(dbPath));
  }

  // ------------------------------------------------------------ 4) 撤销这次改的全局状态
  // 卸载器**不会**替我们撤销 [Run] 做的事：HKLM 启动项与防火墙规则都得自己清。
  // 清完再读一次确认，而不是相信"命令跑了"。
  if (WITH_TASKS) {
    console.log('\n【4】撤销本次改动的全局状态（启动项 + 防火墙规则）');
    const cleanup = [
      `Remove-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'WMS-Tray' -ErrorAction SilentlyContinue`,
      `Remove-NetFirewallRule -DisplayName 'WMS 仓库管理系统 (TCP 80)','WMS 仓库管理系统 (TCP 443)' -ErrorAction SilentlyContinue`,
      `$v = (Get-Item -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run').GetValue('WMS-Tray','')`,
      `if ($v -eq '' -and @(Get-NetFirewallRule -DisplayName 'WMS 仓库管理系统 (TCP 80)','WMS 仓库管理系统 (TCP 443)').Count -eq 0) { exit 0 } else { exit 9 }`,
    ].join('; ');
    const c = runElevated('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cleanup]);
    // 提权进程的 stdout 拿不到（Start-Process 没接管道），判据只能走**退出码**：
    // 撤销在子进程里做完，它自己读回来、干净就 exit 0，否则 exit 9。
    // 上一版是"跑完再解析子进程打印的 CLEAN-*"，于是永远读不到，把成功的撤销报成失败。
    ok('撤销完成：HKLM 没有 WMS-Tray、两条防火墙规则都没了（提权进程自查后 exit 0）', c.code === 0, `退出码 ${c.code}（9 = 撤销后仍读到残留，-99 = 授权没点或 PS 报错）`);
    // 非提权也能读这个键，再独立确认一次，免得只信子进程自己的话
    const now = String(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-Item 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run').GetValue('WMS-Tray','')"], { encoding: 'utf8' }).stdout || '').trim();
    ok('本机侧独立复核：启动项确实没有 WMS-Tray', now === '', JSON.stringify(now));
  }
} catch (err) {
  console.error('\n✗ ' + String(err?.message ?? err));
  failed++;
} finally {
  // 临时目录是这次自检自己造的，删掉不心疼；删之前先确认哨兵真的还在（上面已经断言过）
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
    console.log(`\n清理临时目录 ${path.relative(ROOT, workDir)} ${fs.existsSync(workDir) ? '（没删干净，手工看一眼）' : '完成'}`);
  } catch (err) {
    console.warn('  清理临时目录失败：', err?.message ?? err);
  }
}

console.log(failed ? `\n✗ 安装程序自检：${failed} 项不通过` : '\n✓ 安装程序自检通过（装 / 覆盖不动数据 / 卸载保留数据）');
process.exit(failed ? 1 : 0);

/** Inno 的退出码只说"错了"；日志才说错在哪一步。打尾部是因为失败通常出现在最后 */
function dumpLog(tag) {
  const f = logFor(tag);
  if (!fs.existsSync(f)) {
    console.log(`    （没有 ${path.basename(f)} —— 安装程序连日志都没开起来，多半是没跑）`);
    return;
  }
  // 不去处理日志首行的 BOM：Inno 写的日志带 UTF-8 BOM，Node 按 utf8 读出来只剩一个不可见字符，
  // 只影响第一行的显示，不影响判断（判断看的是退出码与文件是否存在）
  const tail = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-14);
  console.log('    Inno 日志尾部：');
  for (const l of tail) console.log('      ' + l);
}

/** 列出目录里所有文件的相对路径（正斜杠），用来和暂存目录逐文件比 —— 只比数量的话，"少 800 个 node_modules 文件"和"少 800 个 dist 文件"看起来一模一样 */
function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out;
}

/** 现挑一个没人用的端口（判断口径与 scripts/lib/instance.mjs 那条自检一致：listen 0 让系统给） */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
