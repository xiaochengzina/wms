/**
 * 升级执行器（**独立进程**，在服务退出之后干活）。
 *
 * 用法（由 `/api/system/upgrade/apply` 分离启动，不是给人手工跑的）：
 *   node scripts/upgrade-apply.mjs <旧进程PID>
 * 要做什么全部写在 `data/upgrade/pending.json` 里（升级还是回退、包在哪个 uploadId、
 * 要跑哪几条迁移）—— 状态只有一份，而且落在盘上：进程被杀在半路时，下一个活着的人
 * 至少知道做到哪了、失败该退回哪里。
 *
 * 为什么必须是个独立进程：换文件与跑迁移这件事**不能由被升级的那个进程自己做** ——
 * 它自己就是被换掉的文件之一，而 SQLite 不能在连接开着时换底层文件。
 * 托盘只负责显示状态、不会拉起外部退出的进程（这条论证在 `services/restore.ts` 里已经写过一次），
 * 所以这一段是必需环节。
 *
 * 四条顺序上的硬规矩，每条都对应一个具体的坏结局：
 *
 * 1. **先换文件，后取库快照，再跑迁移**。Prisma 客户端一旦被本进程加载，查询引擎 DLL 就锁住了，
 *    而 `.prisma/client` 正是这次要换掉的文件之一；快照又在迁移之前，于是"迁移跑砸要恢复的库"
 *    和"回到上一版要恢复的库"是同一份，只有一种状态要管。
 * 2. **换文件用"改名让位 + 写入新文件"**，不是覆盖：Windows 上改名比覆盖宽松，
 *    而且改名的产物正好就是回退要用的 `prev/`，一份动作两件事；同卷改名是原子的，不会留下半个文件。
 * 3. **换完文件之后才动态 import 新代码**（`upgrade-migrate.ts` / `db.ts`）。静态 import 会在这个
 *    模块加载时就把旧的那份读进内存，"库是新 schema、Client 是旧的"就是从这里来的。
 * 4. **任何一步失败都要把代码和库一起退回并把服务拉起来** —— 停在失败现场等于停服。
 *    连这些都做不到才写 `failed-needs-human`，并把要人工做的事逐条写进日志与 pending.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, readPort, pidFile, logFile } from './lib/paths.mjs';
import { waitForDown } from './lib/wait-down.mjs';
import { fingerprintOfRoot } from '../src/server/services/upgrade-package.ts';
import { readManifest, safeMemberName, tarParse } from '../src/server/services/upgrade-tar.ts';
import { diffAgainstManifest } from '../src/server/services/upgrade-package.ts';
import { planUpgrade, UPGRADE_MANIFEST_NAME } from '../src/shared/upgrade.ts';

const oldPid = Number(process.argv[2] || 0);

const dbFile = () => (process.env.WMS_DB_FILE ? path.resolve(process.env.WMS_DB_FILE) : path.join(ROOT, 'data', 'wms.db'));
const dataDir = () => path.dirname(dbFile());
const upgradeDir = () => path.join(dataDir(), 'upgrade');
const pendingFile = () => path.join(upgradeDir(), 'pending.json');
const stagingDir = () => path.join(upgradeDir(), 'staging');
const prevDir = () => path.join(upgradeDir(), 'prev');
/** 库快照留 3 份：一份太少（连着升三次就无从对照），多了没人去看而占着整库大小 */
const SNAP_KEEP = 3;

let logFd = null;
/** 日志同时进 `logs/server.log`（运维只看一个地方）与 stdout（自检要读） */
function say(msg) {
  const line = `[升级 ${new Date().toLocaleString('zh-CN')}] ${msg}\n`;
  try {
    if (logFd === null) logFd = fs.openSync(logFile(), 'a');
    fs.writeSync(logFd, line);
  } catch {
    /* 日志写不上也不能把升级流程吊死 */
  }
  process.stdout.write(line);
}

function savePending(p) {
  p.updatedAt = new Date().toISOString();
  fs.mkdirSync(upgradeDir(), { recursive: true });
  fs.writeFileSync(pendingFile(), JSON.stringify(p, null, 1) + '\n');
}

function setPhase(p, phase, note) {
  p.phase = phase;
  (p.log ??= []).push(`${phase}${note ? `：${note}` : ''}`);
  savePending(p);
  say(`阶段 ${phase}${note ? ` —— ${note}` : ''}`);
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid() {
  try {
    return Number(fs.readFileSync(pidFile(), 'utf8').trim());
  } catch {
    return 0;
  }
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const relJoin = (root, rel) => path.join(root, ...rel.split('/'));

/**
 * 换文件：每个新文件先把原位的老文件改名进 `prev/`，再从 staging 写入。
 *
 * 返回的 `{moved, created}` 就是回退的完整依据：`moved` 逐个改名回原位（新写入的那份让位），
 * `created` 直接删。不记成"整份目录备份"是因为那要复制 300MB，而这两条清单精确到每一个文件。
 */
function swapFiles(manifest) {
  const moved = [];
  const created = [];
  fs.rmSync(prevDir(), { recursive: true, force: true });
  fs.mkdirSync(prevDir(), { recursive: true });
  for (const f of manifest.files) {
    // 清单里的路径也要过一遍归档名的检查：`diffAgainstManifest` 已经保证"清单说的都在档里"，
    // 而档里的名字在 tarParse 时就被拦过 —— 但那是**间接**保护。这里直接写到安装目录，
    // 依据必须是这个路径本身合格，不是"它恰好等于某个合格的成员名"。
    const rel = safeMemberName(f.path);
    const target = relJoin(ROOT, rel);
    if (fs.existsSync(target)) {
      const back = relJoin(prevDir(), rel);
      fs.mkdirSync(path.dirname(back), { recursive: true });
      fs.renameSync(target, back);
      moved.push(rel);
    } else {
      created.push(rel);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(relJoin(stagingDir(), rel), target);
  }
  return { moved, created };
}

/** 照 swapFiles 的记录倒回去（升级失败的回退、和「回到上一版」都走这里） */
function restoreCode(rec) {
  for (const rel of rec.created ?? []) fs.rmSync(relJoin(ROOT, rel), { force: true });
  for (const rel of rec.moved ?? []) {
    const target = relJoin(ROOT, rel);
    const back = relJoin(prevDir(), rel);
    if (!fs.existsSync(back)) continue; // 老版本本来就没有这个文件
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    fs.renameSync(back, target);
  }
}

async function restoreDb(snapshotName) {
  const snap = path.join(upgradeDir(), snapshotName);
  if (!fs.existsSync(snap)) throw new Error(`库里快照 ${snapshotName} 不在了，不能自动退回数据库`);
  const live = dbFile();
  fs.copyFileSync(snap, live);
  // 旧库的 WAL/SHM 必须清掉，留着会让新库读到旧页 —— 这是恢复流程里同一条讲究。
  // 但删得掉是运气：别的进程（托盘之外还有人开着库）会把它占住，Windows 上 rmSync 直接 EPERM。
  // 所以删不动就改名让位（改名比删除宽松，这正是整套换文件办法的地基），
  // 绝不允许"清不掉就当没事"——那样退回去的库会立刻被半截旧 WAL 污染。
  for (const suffix of ['-wal', '-shm']) {
    const p = live + suffix;
    if (!fs.existsSync(p)) continue;
    try {
      fs.rmSync(p, { force: true });
    } catch {
      const aside = `${p}.stale-${Date.now()}`;
      fs.renameSync(p, aside);
      say(`注意：${path.basename(p)} 被别的进程占着删不掉，已改名让位为 ${path.basename(aside)}（那个进程读完旧页就会自己消失）`);
    }
  }
  say(`数据库已退回快照 ${snapshotName}`);
}

function launchServer() {
  return new Promise((resolve) => {
    let child;
    try {
      // 拉起那一步的输出**必须进 apply.log**。2026-12-01 在 Linux 机器上实测到这件事的价值：
      // 那台机器的 /tmp 是 987MB 的 tmpfs，被自检的临时目录填满之后服务起不来，
      // 而日志里只剩一句「起来了但 /api/health 报的版本是 无响应」—— 原因全在黑洞里，
      // 我最后是靠手工把 `launch-hidden` 拿到前台跑了一遍才看见真错。
      // 运维不在机器前时，apply.log 是唯一线索（这句话就是它自己的断言写的），所以这里接上。
      // 用 pipe 而不是把 fd 直接交给子进程：那样只能看到输出了什么，看不到**它退没退、退成几**，
      // 而"子进程还在慢慢构建"与"子进程一秒就死了"是两种完全不同的现场。
      child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'launch-hidden.mjs')], {
        cwd: ROOT,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const grab = (which) => (chunk) => {
        for (const line of String(chunk).split('\n')) {
          if (line.trim()) say(`拉起${which}｜${line.trim().slice(0, 200)}`);
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', grab('stdout'));
      child.stderr.on('data', grab('stderr'));
      child.on('exit', (code, sig) => say(`拉起退出｜code=${code} signal=${sig ?? '无'}`));
      child.unref();
    } catch (err) {
      resolve({ ok: false, error: err?.message ?? String(err) });
      return;
    }
    // 等 'spawn' 事件，而不是"调用没抛异常"就算成：services/relaunch.ts 里那条实测教训
    // （spawn 之后紧跟着退出，Windows 上子进程根本没被创建，日志照打、端口无人监听）
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    child.on('spawn', () => done({ ok: true, pid: child.pid }));
    child.on('error', (err) => done({ ok: false, error: err.message }));
    setTimeout(() => done({ ok: false, error: '没拿到 spawn 事件' }), 5000).unref();
  });
}

async function healthVersion() {
  try {
    const res = await fetch(`http://127.0.0.1:${readPort()}/api/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return (await res.json())?.version ?? null;
  } catch {
    return null;
  }
}

/** 起来之后还要确认"版本真的是期望那一版"：只数 HTTP 200 会把"旧代码起来了"也算成功 */
async function waitHealthy(expectVersion, timeoutMs = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await healthVersion();
    if (v && v === expectVersion) return { ok: true, version: v, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { ok: false, version: v, waitedMs: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, 700));
  }
}

async function stopServerIfRunning() {
  const pid = readPid();
  if (!alive(pid)) return;
  try {
    await fetch(`http://127.0.0.1:${readPort()}/api/system/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  } catch {
    /* 端点不通就直接砍 */
  }
  await new Promise((r) => setTimeout(r, 1500));
  if (alive(pid)) {
    try {
      process.kill(pid);
    } catch {
      /* 已经没了 */
    }
  }
  await waitForDown(pid, { timeoutMs: 15_000 });
}

/** 用 `VACUUM INTO` 出一份一致性快照（和自动备份同一个办法：不复制正在写的 WAL） */
async function snapshotDb(target) {
  const { prisma } = await import('../src/server/db.ts');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await prisma.$executeRawUnsafe(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  await prisma.$disconnect().catch(() => undefined);
}

/** 现场读迁移历史（表在不在 + 已登记哪几条），用于"再算一次结论" */
async function readLiveForPlan() {
  const { appliedMigrationNames, historyTableExists } = await import('../src/server/services/upgrade-migrate.ts');
  const { prisma } = await import('../src/server/db.ts');
  const hist = await historyTableExists();
  const names = hist ? await appliedMigrationNames() : [];
  await prisma.$disconnect().catch(() => undefined);
  return {
    version: readVersion(),
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    nodeVersion: process.version,
    depsFingerprint: fingerprintOfRoot(ROOT),
    appliedMigrations: names,
    hasMigrationHistory: hist,
  };
}

function pruneSnapshots() {
  try {
    const snaps = fs.readdirSync(upgradeDir()).filter((f) => /^pre-\d{14}\.db$/.test(f)).sort();
    for (const f of snaps.slice(0, Math.max(0, snaps.length - SNAP_KEEP))) fs.rmSync(path.join(upgradeDir(), f), { force: true });
  } catch {
    /* 清理失败不影响升级结果 */
  }
}

async function doUpgrade(p) {
  const tar = path.join(dataDir(), p.uploadId);
  if (!fs.existsSync(tar)) throw new Error(`找不到上传的升级包 ${p.uploadId}（超时被清理或服务重启过），请重新上传`);
  const buf = fs.readFileSync(tar);
  const manifest = readManifest(buf);
  const mismatched = diffAgainstManifest(manifest, tarParse(buf));
  if (mismatched.length) {
    throw new Error(`包内容与清单不符（${mismatched.length} 处，例如 ${mismatched[0].path}：${mismatched[0].why}）`);
  }
  setPhase(p, 'staged', `清单核对通过（${manifest.files.length} 个文件）`);

  // 从"点预检"到"点确认"之间，这台机器可能又升过 Node、又跑过迁移 —— 结论必须现算
  const live = await readLiveForPlan();
  const plan = planUpgrade(manifest, live);
  if (!plan.ok) throw new Error(`现场复核不通过：${plan.problems.join('；')}`);
  say(`复核通过：v${plan.from} → v${plan.to}，待跑迁移 ${plan.pendingMigrations.length} 条`);
  p.pendingMigrations = plan.pendingMigrations;
  p.to = manifest.version;

  fs.rmSync(stagingDir(), { recursive: true, force: true });
  fs.mkdirSync(stagingDir(), { recursive: true });
  for (const e of tarParse(buf)) {
    if (e.name === UPGRADE_MANIFEST_NAME) continue;
    const target = relJoin(stagingDir(), e.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data, e.mode !== null && process.platform !== 'win32' ? { mode: e.mode } : undefined);
  }

  setPhase(p, 'swapping', `换 ${manifest.files.length} 个文件（老文件改名进 prev/）`);
  p.swap = swapFiles(manifest);
  savePending(p); // 换完就落盘：这一步之后才有"可退"的根据

  const snap = `pre-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.db`;
  setPhase(p, 'backed-up', `库里快照 ${snap}`);
  await snapshotDb(path.join(upgradeDir(), snap));
  p.snapshot = snap;
  savePending(p);

  if (p.pendingMigrations.length) {
    setPhase(p, 'migrating', `${p.pendingMigrations.length} 条`);
    const { runPendingMigrations } = await import('../src/server/services/upgrade-migrate.ts');
    const done = await runPendingMigrations(path.join(ROOT, 'prisma', 'migrations'), p.pendingMigrations);
    for (const d of done) say(`迁移 ${d.name}：${d.statements} 条语句`);
    await releaseDb(); // 成功也要放：拉起的 new 进程要自己开连接，别让上一任还占着
  } else {
    setPhase(p, 'migrating', '本次没有结构变更');
  }
}

async function doRollback(p) {
  if (!p.swap) throw new Error('没有可退回的文件记录（这台机器从没通过本系统升过级）');
  setPhase(p, 'swapping', `回到 v${p.to}`);
  restoreCode(p.swap);
  if (p.snapshot) await restoreDb(p.snapshot);
}

/** 收尾：拉起服务 → 确认版本 → done。失败抛给 fail()，由它负责退回 */
async function launchAndVerify(p, note) {
  setPhase(p, 'verifying', '拉起服务');
  const up = await launchServer();
  if (!up.ok) throw new Error(`服务拉不起来：${up.error}`);
  const health = await waitHealthy(p.to);
  if (!health.ok) {
    throw new Error(`起来了但 /api/health 报的版本是 ${health.version ?? '无响应'}，期望 v${p.to}（等了 ${health.waitedMs}ms）`);
  }
  setPhase(p, 'done', `${note}（${health.waitedMs}ms 起来）`);
  if (p.uploadId) {
    for (const f of [path.join(dataDir(), p.uploadId), path.join(dataDir(), `${p.uploadId}.meta.json`)]) fs.rmSync(f, { force: true });
  }
  pruneSnapshots();
  say(`完成：${note}`);
}

/**
 * 失败退回。做完之后状态必须是"旧代码 + 旧库 + 服务在跑"；只有连这些都做不到时才是
 * `failed-needs-human`，那时日志与 pending.json 里要写清人工要做的每一步。
 */
/**
 * 放掉本进程可能开着的数据库连接。
 *
 * 为什么要有这一步：迁移失败时 `db.ts` 那个单例还连着库，而紧接着的退回要删/改名 `wms.db-wal` ——
 * Windows 上那会直接 EBUSY，症状看着像"有别人的进程在写库"，其实是**我们自己**占着。
 * 真到那一步，日志会指着"手工步骤：停服务"，把人往错的方向支出去。
 */
async function releaseDb() {
  try {
    const { prisma } = await import('../src/server/db.ts');
    await prisma.$disconnect();
  } catch {
    /* 这个进程从没碰过数据库，没什么可放的 */
  }
}

async function fail(p, err) {
  const msg = err?.stack ?? err?.message ?? String(err);
  await releaseDb();
  say(`失败：${msg}`);
  const extra = [];
  try {
    await stopServerIfRunning(); // 已经起来过的（verifying 失败）必须先停，否则正在写新库的进程挡着退回
    if (p.swap) {
      restoreCode(p.swap);
      say('代码已退回上一版');
    }
    if (p.snapshot) await restoreDb(p.snapshot);
  } catch (e) {
    extra.push(`退回本身失败：${e?.message ?? e}`);
  }

  if (!extra.length) {
    p.error = msg;
    setPhase(p, 'failed-rolled-back', '已退回升级前的代码与数据库');
    const up = await launchServer();
    if (!up.ok) extra.push(`退回后服务拉不起来：${up.error}`);
  }
  if (extra.length) {
    p.error = [msg, ...extra].join('\n');
    setPhase(p, 'failed-needs-human', extra.join('；'));
    say('需要人工处理：' + extra.join('；') + '\n  手工步骤：1) 用托盘停止服务 2) 把 data/upgrade/prev 里的文件放回原位 3) 如设了快照，复制成 data/wms.db 并删掉 -wal/-shm 4) 启动服务');
  }
}

async function main() {
  say(`执行器启动（PID ${process.pid}），等旧进程 ${oldPid || '—'} 退干净`);
  const down = await waitForDown(oldPid);
  if (down.ok) say(`旧进程已退出（等了 ${down.waitedMs}ms）`);
  else say(`等待超时（${down.reason}），照样往下走 —— 换文件不依赖端口是否空着`);

  if (!fs.existsSync(pendingFile())) throw new Error(`没有 ${pendingFile()}，不知道要做什么`);
  const p = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
  try {
    if (p.mode === 'rollback') await doRollback(p);
    else await doUpgrade(p);
    await launchAndVerify(p, p.mode === 'rollback' ? `已回到 v${p.to}` : `已升到 v${p.to}`);
  } catch (err) {
    await fail(p, err);
  }
}

main()
  .then(() => {
    say('执行器退出');
    process.exit(0);
  })
  .catch((err) => {
    say(`执行器未捕获异常：${err?.stack ?? err}`);
    process.exit(1);
  });
