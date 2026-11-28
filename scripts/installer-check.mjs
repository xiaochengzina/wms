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
 * 放法与 `test:upgrade` 同一类 —— 只进 `npm run verify`（发版前那条）。
 *
 * 用法：node scripts/installer-check.mjs [setup.exe 路径]
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE = path.join(ROOT, 'release');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const SETUP = process.argv[2] ? path.resolve(process.argv[2]) : path.join(RELEASE, `wms-${VERSION}-setup.exe`);

let failed = 0;
const ok = (name, cond, extra = '') => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
  if (!cond) failed++;
};

if (!fs.existsSync(SETUP)) {
  console.error(`✗ 找不到安装程序：${SETUP}\n  先跑 npm run release（或 node scripts/package.mjs --green）`);
  process.exit(1);
}
// 比对基准是**镜像目录**（安装程序真正吃的那份：整包去掉 data/backups/logs），
// 再手工加回那两个库文件 —— 拿整包做基准会把"刻意排除 data"也算成缺失
const MIRROR = path.join(RELEASE, `wms-${VERSION}-green-installer`);
const expectFiles = fs.existsSync(MIRROR) ? listFiles(MIRROR).length + 2 : 0;

const workDir = path.join(ROOT, '.artifacts', `installer-${Date.now()}`);
const APP = path.join(workDir, 'WMS');
const SENTINEL = path.join(APP, 'data', 'sentinel.txt');
fs.mkdirSync(workDir, { recursive: true });

console.log(`\n安装程序真机自检（v${VERSION}）\n  装到临时目录：${APP}\n  排除的任务：自启 / 防火墙 / 桌面图标（那三条都会改这台机器的全局状态）\n`);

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
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `$p = $null`,
    `$p = Start-Process -FilePath '${file.replace(/'/g, "''")}' -ArgumentList @(${args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')}) -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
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

const NO_TASKS = ['/MERGETASKS=!autostart,!firewall,!desktopicon'];
// /NOCLOSEAPPLICATIONS 现在是**保险**而不是必需：.iss 已经不用 AppMutex 了
// （Inno 的 mutex 检测发生在 PrepareToInstall 之前，会先让用户关掉托盘而服务不会被停 ——
//  那个顺序正好落回"服务占着查询引擎 DLL"的坑，详见 wms.iss 里 [Setup] 那段注释）。
// 留着它是因为这条自检绝不该结束本机任何一个进程：真因由 [Code] 里那段"按路径精确匹配"负责。
const COMMON = ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS', ...NO_TASKS];
/** 每一步单独一个日志，且写在临时目录**外面**：失败时整个 workDir 会被清掉，
 *  日志跟着一起没就等于什么都没查到（放 .artifacts\installer-logs\，每次覆盖） */
const LOG_DIR = path.join(ROOT, '.artifacts', 'installer-logs');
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

  // ------------------------------------------------------------ 3) 静默卸载
  console.log('\n【3】静默卸载（默认必须保留数据）');
  const unins = path.join(APP, 'unins000.exe');
  ok('卸载器在 {app} 根上（不在暂存目录、也不在 data\\）', fs.existsSync(unins));
  const third = runElevated(unins, ['/SILENT', '/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', `/LOG=${logFor('uninstall')}`]);
  ok('卸载退出码为 0', third.code === 0, whyFailed(third));
  if (third.code !== 0) dumpLog('uninstall');
  ok('程序文件被删掉了', !fs.existsSync(path.join(APP, 'WMS-Tray.exe')));
  ok('data\\sentinel.txt 保留下来', fs.existsSync(SENTINEL));
  ok('数据库也保留下来', fs.existsSync(dbPath));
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
