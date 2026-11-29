/**
 * 升级链路的真机自检（`npm run test:upgrade`，发版前跑）。
 *
 * 为什么必须单独一层：这一条路上全是"只在另一台机器上才坏"的形状 —— 改名让位、
 * 换完文件才动态 import 新 Client、迁移跑砸要连库一起退、服务被换掉后由谁来拉起。
 * 端到端接口回归只能打到"预检说什么"，**执行**这一段没有第二个办法可以验：
 * 它要求一个真的安装目录、真的停服、真的换文件、真的重启。
 *
 * 三步都在这一个临时安装目录里做（不碰仓库、不碰正式库）：
 *   A. 升级成功：换文件 + 跑一条真迁移 + 重启后版本对得上 + 数据还在 + prev/ 有东西
 *   B. 回到上一版：代码与库**一起**退回去（新列必须跟着消失，否则就是"库新 Client 旧"的镜像）
 *   C. 故意让迁移失败：必须自动退回代码与库、把旧版本重新拉起来、状态写清楚
 *
 * 用法：node scripts/upgrade-check.mjs
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { ROOT } from './lib/paths.mjs';
import { buildUpgradePackage, listMigrations, runtimeDeps } from '../src/server/services/upgrade-package.ts';
import { parseNodeMin } from '../src/shared/upgrade.ts';

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? ` —— ${extra}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const repoPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/** 装进临时安装目录的顶层条目（与发布包的 SHARED_INCLUDE 同一套，去掉发布包才需要的东西） */
const INSTALL_ITEMS = ['src', 'web', 'prisma', 'scripts', 'dist', 'package.json', 'tsconfig.json', 'tsconfig.server.json', 'tsconfig.web.json', 'vite.config.ts', '.env.example'];

/**
 * link=false 时**必须真复制**：升级包的 staging 与安装目录之间如果用硬链，
 * 那么"改包里的 package.json / 加一个 marker 文件"会顺着同一个 inode 改到安装目录本身 ——
 * 于是包还没换进去，安装目录就已经是新版本了。第一版就是这样，症状是
 * "health 报 9.9.9 而 pending 说失败、prev/ 空的"，看着像升级器的错，其实是测试自己作弊。
 */
function linkOrCopy(src, dest, link = true) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!link) {
    fs.copyFileSync(src, dest);
    return;
  }
  try {
    fs.linkSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest); // 跨卷或没权限：慢一点但结果一样
  }
}

/**
 * 相对路径必须以**调用方给的那个根**为基准，不是当前递归到的目录 ——
 * 第一版写成 `path.relative(dir, ...)`，于是 `prisma/migrations/X/migration.sql`
 * 被复制成 `prisma/migrations/migration.sql`：`migrate deploy` 找不到任何迁移目录却**照样退出 0**，
 * 搭出来的临时库既没有表也没有迁移历史，症状要到后面几十秒才浮出来。
 */
function walkFiles(dir, cb, base = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, cb, base);
    else if (e.isFile()) cb(p, path.relative(base, p));
  }
}

/** 运行时依赖闭包里那些顶层包：硬链进临时目录（不复制 231MB，也不许改动仓库里的那份） */
/**
 * 给"造包用的暂存目录"准备依赖：指向安装目录那一份就行（近零成本）。
 * 第一版每次造包都硬链一遍依赖（107 个包、几千个文件，跑三次），实测把整条自检拖到 10 分钟。
 * 暂存目录里的依赖**只被读**（算依赖指纹、列出 `.prisma/client` 的文件），不会写进去，
 * 所以可以是junction；安装目录那份必须是真硬链，因为升级会往里面换文件。
 */
function junctionNodeModules(srcNm, destNm) {
  try {
    fs.symlinkSync(srcNm, destNm, 'junction');
  } catch {
    linkNodeModules(destNm); // 造不出 junction 的环境退回硬链，只是慢一点
  }
}

function linkNodeModules(destNm) {
  const names = [...new Set(runtimeDeps(ROOT).map((e) => e.split('@')[0]))].filter((n) => !n.startsWith('@'));
  const scoped = [...new Set(runtimeDeps(ROOT).map((e) => e.split('/').slice(0, 2).join('/')).filter((s) => s.startsWith('@')))];
  fs.mkdirSync(destNm, { recursive: true });
  for (const list of [names, scoped]) {
    for (const full of list) {
      const src = path.join(ROOT, 'node_modules', ...full.split('/'));
      if (!fs.existsSync(src)) continue;
      walkFiles(src, (file, rel) => linkOrCopy(file, path.join(destNm, full, ...rel.split(path.sep))));
    }
  }
}

function copyInstall(srcRoot, dest, link = true) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of INSTALL_ITEMS) {
    const s = path.join(srcRoot, item);
    if (!fs.existsSync(s)) continue;
    if (fs.statSync(s).isDirectory()) {
      walkFiles(s, (file, rel) => linkOrCopy(file, path.join(dest, item, rel), link));
    } else {
      linkOrCopy(s, path.join(dest, item), link);
    }
  }
}

// ---------------------------------------------------------------- 起一个临时安装目录
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-upgrade-'));
const INSTALL = path.join(tmpRoot, 'install');
const PKG_DIR = path.join(tmpRoot, 'package'); // 升级包的 staging
const dbFile = path.join(INSTALL, 'data', 'wms.db');

function portFree(p) {
  return new Promise((resolve) => {
    const s = net.connect(p, '127.0.0.1');
    s.on('connect', () => {
      s.destroy();
      resolve(false);
    });
    s.on('error', () => resolve(true));
    setTimeout(() => {
      s.destroy();
      resolve(true);
    }, 800);
  });
}
async function pickPort() {
  for (const p of [8123, 8124, 8125, 8126, 8127, 8128]) if (await portFree(p)) return p;
  throw new Error('8123~8128 都被占着，换端口跑本脚本');
}
const port = await pickPort();

const env = {
  ...process.env,
  WMS_DB_FILE: dbFile,
  DATABASE_URL: `file:${dbFile.replace(/\\/g, '/')}`,
  PORT: String(port),
  WMS_HTTPS: '0',
  WMS_NO_RELAUNCH: '1', // 自检实例绝不自动拉起：否则它去拉一个正式端口的孤儿进程
  WMS_PID_FILE: path.join(tmpRoot, 'server.pid'),
  WMS_LOG_FILE: path.join(tmpRoot, 'server.log'),
};

const run = (args, cwd = INSTALL) => execFileSync(process.execPath, args, { cwd, env, stdio: 'pipe' }).toString();

const t0 = Date.now();
/** 分段计时：这条自检慢过一次（10 分钟），下次再慢要第一眼就知道慢在哪一段 */
const lap = (label) => console.log(`  ⏱ ${label}：${((Date.now() - t0) / 1000).toFixed(1)}s`);

console.log('\n升级自检：搭一个临时安装目录（不碰仓库、不碰正式库）');
fs.mkdirSync(path.join(INSTALL, 'data'), { recursive: true });
copyInstall(ROOT, INSTALL);
linkNodeModules(path.join(INSTALL, 'node_modules'));

// 造包用的暂存目录：代码每次重铺，依赖用 junction 指向安装目录那一份（见 junctionNodeModules 的说明）
fs.mkdirSync(PKG_DIR, { recursive: true });
junctionNodeModules(path.join(INSTALL, 'node_modules'), path.join(PKG_DIR, 'node_modules'));

// 建库走 migrate deploy —— 和绿色包内置库同一套，于是这台机器**有**迁移历史，
// 测的才是"有历史的库怎么升级"这一半（自检临时实例用 db push 建库，没有历史）。
const prismaCli = path.join(INSTALL, 'node_modules', 'prisma', 'build', 'index.js');
if (!fs.existsSync(prismaCli)) {
  // 精简安装里没有 Prisma CLI（发布包会剪掉它）：这里借用仓库的那份，参数指向临时库
  console.log('  · 临时安装目录没有 Prisma CLI，借用仓库 node_modules 里的那份建库');
}
const cli = fs.existsSync(prismaCli) ? prismaCli : path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
run([cli, 'migrate', 'deploy']);
// 不信任"退出码 0"：迁移目录没复制全时 migrate deploy 也照样成功（只是无事可做）
check('临时安装目录里能看到仓库那份迁移目录',
  listMigrations(path.join(INSTALL, 'prisma')).length === listMigrations(path.join(ROOT, 'prisma')).length,
  `${listMigrations(path.join(INSTALL, 'prisma')).length} / ${listMigrations(path.join(ROOT, 'prisma')).length}`);
run([path.join(INSTALL, 'prisma', 'seed.ts')]);
lap('环境搭好（复制代码 + 硬链依赖 + 建库 + seed）');

let server = null;
async function startServer() {
  server = spawn(process.execPath, [path.join(INSTALL, 'src', 'server', 'boot.mjs')], {
    cwd: INSTALL,
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  for (let i = 0; i < 90; i++) {
    const h = await health();
    if (h) return h;
    await sleep(500);
  }
  throw new Error('临时实例 45 秒没起来');
}
async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
let cookie = '';
async function api(p, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${port}/api${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, res };
}
async function uploadTar(buf) {
  const res = await fetch(`http://127.0.0.1:${port}/api/system/upgrade/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-tar', 'X-File-Name': encodeURIComponent('upgrade.tar'), ...(cookie ? { Cookie: cookie } : {}) },
    body: buf,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** 造一个升级包：从当前安装目录复制一份代码，改版本 / 加迁移 / 改文件内容 */
function makePackage({ version, migrationSql, marker, migName = MIG_NAME }) {
  // 只重铺代码。node_modules 那层 junction 一直留着：**不去 rm 它，也不 rm 整个 PKG_DIR** ——
  // "递归删一个 junction"在 Windows 上的行为不该拿来赌（删错就是把安装目录的依赖删了）。
  for (const item of INSTALL_ITEMS) fs.rmSync(path.join(PKG_DIR, item), { recursive: true, force: true });
  copyInstall(INSTALL, PKG_DIR, false); // 见 linkOrCopy：包与安装目录之间绝不能共享 inode
  const pkgPath = path.join(PKG_DIR, 'package.json');
  const p = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  p.version = version;
  fs.writeFileSync(pkgPath, JSON.stringify(p, null, 2) + '\n');
  if (migrationSql) {
    const dir = path.join(PKG_DIR, 'prisma', 'migrations', migName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'migration.sql'), migrationSql);
  }
  if (marker) fs.writeFileSync(path.join(PKG_DIR, 'src', 'server', 'e2e-upgrade-marker.txt'), marker);
  const built = buildUpgradePackage({
    stageDir: PKG_DIR,
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    version,
    migrations: listMigrations(path.join(PKG_DIR, 'prisma')),
    nodeMin: parseNodeMin(repoPkg.engines?.node),
    builtWith: process.version,
  });
  return { buf: built.tar, manifest: built.manifest };
}

const MIG_NAME = '20990101000000_e2e_upgrade';
const MIG_BAD = '20990102000000_e2e_bad';
const q = new PrismaClient({ datasources: { db: { url: `file:${dbFile.replace(/\\/g, '/')}` } } });
/** 读一个可能不存在的小文件（自检里"没这个文件"本身就是要报告的事实，不该抛穿整个流程） */
function readIf(f) {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
}

/** 升级器写终态比"服务重新起来"晚一点点，所以要等而不是读一次 */
async function waitPhase(want, timeoutMs = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const p = readPending();
    if (p && want.includes(p.phase)) return p;
    if (Date.now() - t0 > timeoutMs) return p;
    await sleep(300);
  }
}

const readPending = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(INSTALL, 'data', 'upgrade', 'pending.json'), 'utf8'));
  } catch {
    return null;
  }
};

/** 失败时不删临时目录：升级链路一半在盘上，删了就只剩一句"没起来" */
let keepSite = false;
try {
  const first = await startServer();
  lap('服务起来');
  check('临时安装目录起来了', first?.version === repoPkg.version, JSON.stringify(first));
  const login = await api('/auth/login', 'POST', { username: 'admin', password: '123456' });
  cookie = String(login.res.headers.getSetCookie?.()[0] ?? login.res.headers.get('set-cookie') ?? '').split(';')[0];
  check('能登录（seed 过的管理员账号）并拿到会话 Cookie', login.status === 200 && cookie.includes('='), `${login.status} / ${cookie.slice(0, 24)}`);
  // 哨兵：seed 出来的管理员账号 id。升级与回退之后它都必须在，而且不能换人 ——
  // 数据活着是唯一"不许失败"的事，其它断言都可以重来。
  const sentinel = (await q.$queryRawUnsafe(`SELECT id FROM "User" WHERE username='admin'`))[0]?.id;
  check('库里有 seed 出来的管理员（临时安装目录真的建好并灌过数据）', !!sentinel, '没有 admin');

  const state0 = await api('/system/upgrade/state');
  check('这台机器有迁移历史（migrate deploy 建的库）', state0.data?.hasMigrationHistory === true, JSON.stringify(state0.data?.appliedMigrations));
  check('还没升级过 → 不能回退', state0.data?.rollback?.canRollback === false, JSON.stringify(state0.data?.rollback));

  // ------------------------------------------------------------ A 升级成功
  console.log('\nA 升级成功');
  const V2 = '9.9.9';
  const a = makePackage({
    version: V2,
    migrationSql: '-- 自检用：只加一列\nALTER TABLE "Product" ADD COLUMN "e2eTag" TEXT;\n',
    marker: '新版代码',
  });
  const upA = await uploadTar(a.buf);
  check('A 上传成功', upA.status === 200 && !!upA.data?.uploadId, JSON.stringify(upA.data));
  const insA = await api('/system/upgrade/inspect', 'POST', { uploadId: upA.data.uploadId });
  check('A 预检通过并预告那条新迁移', insA.data?.ok === true && insA.data.pendingMigrations.length === 1, JSON.stringify(insA.data?.problems));

  // 没预检过的包不许动手
  const upSkip = await uploadTar(a.buf);
  const skip = await api('/system/upgrade/apply', 'POST', { uploadId: upSkip.data.uploadId, password: '123456', phrase: '升级系统' });
  check('没预检过的包不许动手（先看过再动手是流程，不是按钮状态）', skip.status === 400 && /检查升级包/.test(String(skip.data?.message)), JSON.stringify(skip.data));

  // 预检过但结论是"不能用"的包也不许动手
  const badState = await uploadTar(a.buf);
  const badIns = await api('/system/upgrade/inspect', 'POST', { uploadId: badState.data.uploadId });
  check('A 的第二个副本也预检通过', badIns.data?.ok === true, JSON.stringify(badIns.data?.problems));
  const wrongPhrase = await api('/system/upgrade/apply', 'POST', { uploadId: badState.data.uploadId, password: '123456', phrase: '我确认' });
  check('口令不对 → 400 且没动手', wrongPhrase.status === 400 && /升级系统/.test(String(wrongPhrase.data?.message)), JSON.stringify(wrongPhrase.data));
  const wrongPass = await api('/system/upgrade/apply', 'POST', { uploadId: badState.data.uploadId, password: 'wrong', phrase: '升级系统' });
  check('密码不对 → 401 且没动手', wrongPass.status === 401, JSON.stringify(wrongPass.data));

  // 动手之前放掉**测试自己**占着的库连接：真实部署里没有第二个进程开着库，
  // 测试要是占着，升级器清不掉 -wal 就是它自己的错，不是被测代码的错（第一版就是这样）
  await q.$disconnect();
  const apply = await api('/system/upgrade/apply', 'POST', { uploadId: upA.data.uploadId, password: '123456', phrase: '升级系统' });
  check('下令升级被接受', apply.status === 200 && apply.data?.to === V2, JSON.stringify(apply.data));

  let h = null;
  for (let i = 0; i < 120; i++) {
    h = await health();
    if (h?.version === V2) break;
    await sleep(500);
  }
  check('服务自己回来了并且报的是新版本', h?.version === V2, JSON.stringify(h));
  // 服务一监听，测试的 waitHealthy 就返回了，而 done 那行是升级器在那之后才落盘的 ——
  // 读一次就断言，稳定读到的是 verifying（那是测试的竞态，不是被测代码的问题）
  const pendA = await waitPhase(['done', 'failed-rolled-back', 'failed-needs-human']);
  check('pending 记的是 done', pendA?.phase === 'done', JSON.stringify(pendA?.phase));
  check('pending 留下了可退的根据（moved/created + 快照名）',
    Array.isArray(pendA?.swap?.moved) && pendA.swap.moved.length > 0 && !!pendA?.snapshot,
    JSON.stringify({ moved: pendA?.swap?.moved?.length, snap: pendA?.snapshot }));
  check('换下来的老文件在 prev/ 里', fs.existsSync(path.join(INSTALL, 'data', 'upgrade', 'prev', 'package.json')), 'prev/ 没有 package.json');
  check('新代码真的落到位', readIf(path.join(INSTALL, 'src', 'server', 'e2e-upgrade-marker.txt')) === '新版代码', 'marker 文件没写进来');
  const cols = await q.$queryRawUnsafe(`SELECT name FROM pragma_table_info('Product')`);
  check('迁移真的执行了新列', cols.some((c) => c.name === 'e2eTag'), JSON.stringify(cols.map((c) => c.name)));
  const hist = await q.$queryRawUnsafe(`SELECT migration_name FROM "_prisma_migrations" ORDER BY migration_name`);
  check('迁移也登记进了历史（否则下次 db:migrate 会重跑撞车）',
    hist.some((x) => String(x.migration_name).includes('e2e_upgrade')),
    JSON.stringify(hist.map((x) => x.migration_name)));
  const sentinel2 = (await q.$queryRawUnsafe(`SELECT id FROM "User" WHERE username='admin'`))[0]?.id;
  check('业务数据还在（哨兵账号 id 一个字节都没变）', sentinel2 === sentinel, `${sentinel} → ${sentinel2}`);
  check('上传的包用完就删掉（不在 data/ 里留 7MB 垃圾）', !fs.existsSync(path.join(INSTALL, 'data', upA.data.uploadId)), upA.data.uploadId);

  // ------------------------------------------------------------ B 回到上一版
  lap('A 跑完（升级 + 迁移 + 重启 + 断言）');
  console.log('\nB 回到上一版');
  const stateB = await api('/system/upgrade/state');
  check('升级过一次之后可以回退，且指向上一版号', stateB.data?.rollback?.canRollback === true && stateB.data.rollback.prevVersion === repoPkg.version, JSON.stringify(stateB.data?.rollback));
  const rbWrong = await api('/system/upgrade/rollback', 'POST', { password: '123456', phrase: '升级系统' });
  check('回退要用自己的口令（不认「升级系统」）', rbWrong.status === 400 && /回到上一版/.test(String(rbWrong.data?.message)), JSON.stringify(rbWrong.data));
  await q.$disconnect();
  const rb = await api('/system/upgrade/rollback', 'POST', { password: '123456', phrase: '回到上一版' });
  check('下令回退被接受', rb.status === 200 && rb.data?.to === repoPkg.version, JSON.stringify(rb.data));
  let h2 = null;
  for (let i = 0; i < 120; i++) {
    h2 = await health();
    if (h2?.version === repoPkg.version) break;
    await sleep(500);
  }
  check('回到上一版后服务起来了', h2?.version === repoPkg.version, JSON.stringify(h2));
  const cols2 = await q.$queryRawUnsafe(`SELECT name FROM pragma_table_info('Product')`);
  check('数据库也一起退回了（新列跟着消失）', !cols2.some((c) => c.name === 'e2eTag'), '列还在 —— 只退代码不退库就是"库新 Client 旧"');
  check('marker 文件随回退被删掉', !fs.existsSync(path.join(INSTALL, 'src', 'server', 'e2e-upgrade-marker.txt')), '还在');
  const stateC = await api('/system/upgrade/state');
  check('退过一次之后不能连续退（prev/ 已经空了）', stateC.data?.rollback?.canRollback === false, JSON.stringify(stateC.data?.rollback));

  // ------------------------------------------------------------ C 迁移跑砸
  console.log('\nC 迁移故意失败');
  const V3 = '9.9.10';
  const c1 = makePackage({ version: V3, migName: MIG_BAD, migrationSql: 'PRAGMA foreign_keys=ON;\n这条不是 SQL，必然报错;\n', marker: '坏版本' });
  const upC = await uploadTar(c1.buf);
  const insC = await api('/system/upgrade/inspect', 'POST', { uploadId: upC.data.uploadId });
  check('C 预检通过（问题要到执行才暴露）', insC.data?.ok === true, JSON.stringify(insC.data?.problems));
  check('C 的坏迁移确实被列为待执行（不然下面测的是空气）',
    (insC.data?.pendingMigrations ?? []).includes(MIG_BAD), JSON.stringify(insC.data?.pendingMigrations));
  await q.$disconnect();
  const applyC = await api('/system/upgrade/apply', 'POST', { uploadId: upC.data.uploadId, password: '123456', phrase: '升级系统' });
  check('C 下令被接受', applyC.status === 200, JSON.stringify(applyC.data));
  const pendC = await waitPhase(['failed-rolled-back', 'failed-needs-human', 'done'], 120_000);
  check('失败后自动退回（不是 failed-needs-human）', pendC?.phase === 'failed-rolled-back', JSON.stringify(pendC?.phase));
  check('错误原因写进了状态里', /迁移|SQL|语句/.test(String(pendC?.error)), String(pendC?.error).slice(0, 160));
  let h3 = null;
  for (let i = 0; i < 120; i++) {
    h3 = await health();
    if (h3?.version === repoPkg.version) break;
    await sleep(500);
  }
  check('退回后旧版本的服务活着', h3?.version === repoPkg.version, JSON.stringify(h3));
  check('坏版本的代码没留在安装目录里', !fs.existsSync(path.join(INSTALL, 'src', 'server', 'e2e-upgrade-marker.txt')), 'marker 还在 —— 代码没退干净');
  check('升级器的日志留住了（现场不在机器前时，这是唯一线索）', !!readIf(path.join(INSTALL, 'data', 'upgrade', 'apply.log')), '没有 apply.log');
  const hist3 = await q.$queryRawUnsafe(`SELECT migration_name FROM "_prisma_migrations" ORDER BY migration_name`);
  check('失败的迁移没被登记成已完成', !hist3.some((x) => String(x.migration_name).includes('9910')), JSON.stringify(hist3.map((x) => x.migration_name)));
  const log = fs.existsSync(env.WMS_LOG_FILE) ? fs.readFileSync(env.WMS_LOG_FILE, 'utf8') : '';
  check('升级器的每一步都写进了同一份日志（运维只看一个地方）', /\[升级 .*阶段 migrating/.test(log), '日志里找不到升级器的阶段行');
} finally {
  await q.$disconnect().catch(() => undefined);
  try {
    await fetch(`http://127.0.0.1:${port}/api/system/shutdown`, { method: 'POST', signal: AbortSignal.timeout(4000) });
  } catch {
    /* 已经停了 */
  }
  await sleep(1200);
  if (server?.pid) {
    try {
      process.kill(server.pid);
    } catch {
      /* 已经没了 */
    }
  }
  // 升级会**另起一个进程**把服务拉回来（launch-hidden 写的 PID 在 WMS_PID_FILE 里），
  // 那个进程不是 `server`，按 server.pid 杀不到 —— 所以这里按 WMS_PID_FILE 再补一刀并删掉它。
  // （这句旁边原来写的是"不管它，每次跑完就留一个孤儿服务占着临时库和端口"——那是下面的补杀
  //   逻辑加进来**之前**的结论，留着会让下一个人以为这是个已知洞；2026-11-29 就被它带偏过一次。）
  try {
    const restarted = Number(fs.readFileSync(env.WMS_PID_FILE, 'utf8').trim());
    if (restarted) process.kill(restarted);
    fs.rmSync(env.WMS_PID_FILE, { force: true });
  } catch {
    /* 没起来过，或已经退了 */
  }
  if (fail) {
    for (const f of [path.join(INSTALL, 'data', 'upgrade', 'apply.log'), env.WMS_LOG_FILE]) {
      const tail = (readIf(f) ?? '（没有这个文件）').split(/\r?\n/).slice(-40).join('\n');
      console.log(`———— ${path.basename(f)} 尾巴 ————\n${tail}`);
    }
    // 现场留着比再跑一次有用。不能 rename 到仓库所在盘（跨卷 rename 直接 EXDEV，
    // 而这条路径本身是错误处理里的错误 —— 那等于把失败原因换成一个无关的崩溃）
    console.log(`（有失败项 —— 临时目录留在 ${tmpRoot}，可以自己进去看 data/upgrade/apply.log）`);
    keepSite = true;
  }
  if (!keepSite) fs.rmSync(tmpRoot, { recursive: true, force: true });
}

lap('全部跑完');
console.log(`\n升级自检：通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('注意：临时目录已删除；如需复现，手工跑本脚本并在 finally 之前打断点。');
}
process.exit(fail ? 1 : 0);
