/**
 * 系统升级的服务端一侧：预检（只读）+ 下令（写状态并分离启动升级器）+ 状态读取。
 *
 * 分工要看得很清楚：
 *   - **判断口径**在 `src/shared/upgrade.ts`（纯函数，`npm run test:unit` 测遍所有拒绝分支）。
 *   - **归档格式**在 `upgrade-tar.ts`，**内容策略与依赖指纹**在 `upgrade-package.ts`，
 *     **没有 Prisma CLI 时怎么跑迁移**在 `upgrade-migrate.ts`。
 *   - **真正动手的进程**是 `scripts/upgrade-apply.mjs`：本文件不换任何文件、不跑任何迁移。
 *
 * 预检这条路上刻意不做任何写：不建 staging、不动安装文件、不碰数据库。理由不是洁癖 ——
 * 预检的用途就是让人在点"确认"之前看到全部后果；它自己若会留下半个暂存目录，"看一眼"
 * 就变成了有副作用的操作，出错时没人说得清现在是什么状态。
 * （唯一落盘的是上传本体，那份由 `restore.ts` 的上传通道统一管理，超时自动清。）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from '../env.ts';
import { badRequest } from '../lib/http.ts';
import { APP_VERSION } from '../version.ts';
import type { LiveInstall, UpgradeManifest, UpgradePending, UpgradePlan } from '../../shared/upgrade.ts';
import { planUpgrade } from '../../shared/upgrade.ts';
import { diffAgainstManifest, fingerprintOfRoot } from './upgrade-package.ts';
import { appliedMigrationNames, historyTableExists } from './upgrade-migrate.ts';
import { readManifest, tarParse } from './upgrade-tar.ts';
import { resolveUpload } from './restore.ts';

/**
 * 升级包体积上限。薄包实测 7.2MB，这里给到 64MB 已经宽松三倍；
 * 单独一个上限（不复用备份的 200MB）是因为它决定"上传时按声明长度直接拒"的那道闸有多大，
 * 一个 7MB 的东西不该允许人往上塞 200MB。
 * 可以按环境变量压小（自检要验"超限被拒"这条路径，总不能真写 64MB 进磁盘）。
 */
export const MAX_UPGRADE_BYTES = (() => {
  const fallback = 64 * 1024 * 1024;
  const raw = process.env.WMS_MAX_UPGRADE_BYTES;
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1024) {
    console.warn(`[升级] WMS_MAX_UPGRADE_BYTES=${raw} 不像话，按 ${(fallback / 1048576).toFixed(0)}MB 处理`);
    return fallback;
  }
  return Math.floor(n);
})();

/**
 * 采集"这台机器现在的样子"。
 *
 * 迁移历史是两次查询而不是 `try { SELECT ... } catch { [] }`：
 * 表不存在（早期 db push 建的老库）和查询本身出错（库被锁、连接断）是两件事，
 * 前者要转成一句人话的拒绝，后者必须照实抛出去 —— 混在一起就是把系统故障伪装成"这台机器没历史"。
 * 问"库有没有历史"这一个问题的实现全仓库只有 `upgrade-migrate.ts` 里那一份：
 * 服务端与升级器各自表达一遍，就会出现"预检说有历史、执行时说没历史"这种自相矛盾的现场。
 */
export async function readLiveInstall(): Promise<LiveInstall> {
  const hasMigrationHistory = await historyTableExists();
  const appliedMigrations = hasMigrationHistory ? await appliedMigrationNames() : [];
  return {
    version: APP_VERSION,
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    nodeVersion: process.version,
    depsFingerprint: fingerprintOfRoot(ROOT_DIR),
    appliedMigrations,
    hasMigrationHistory,
  };
}

export interface InspectResult {
  plan: UpgradePlan;
  /** 清单里声明的目标版本与打包时间，界面要原样给用户看 */
  manifest: Pick<UpgradeManifest, 'version' | 'builtAt' | 'platform' | 'migrations'> & { files: number; bytes: number; nodeMin: [number, number] };
  source: string;
}

/**
 * 读清单 → 逐文件核对内容 → 结合现场算结论。
 *
 * 内容核对放在判断之前：清单说有什么、包里就得真有什么，否则后面的"会执行哪几条迁移"
 * 是拿一份可能对不上号的 SQL 在猜。哈希不符是**包坏了**（传输截断、拷贝漏文件），
 * 和"这个包不适用于本机"是两类话，所以分开说。
 */
export async function inspectUpgrade(uploadId: string): Promise<InspectResult> {
  const found = resolveUpload(uploadId, 'upgrade', '升级包');
  if (found.size === 0) throw badRequest('上传的升级包是空的');
  if (found.size > MAX_UPGRADE_BYTES) {
    throw badRequest(`升级包有 ${(found.size / 1048576).toFixed(1)}MB，超过 ${(MAX_UPGRADE_BYTES / 1048576).toFixed(0)}MB 上限`);
  }

  const buf = fs.readFileSync(found.file);
  let manifest: UpgradeManifest;
  let entries: ReturnType<typeof tarParse>;
  try {
    manifest = readManifest(buf);
    entries = tarParse(buf);
  } catch (err) {
    // 读不出来一律是"这个包本身有问题"，不是服务器故障：说清是哪一句，并让人重新出包
    throw badRequest((err as Error).message);
  }

  const mismatched = diffAgainstManifest(manifest, entries);
  const live = await readLiveInstall();
  const plan = planUpgrade(manifest, live);
  if (mismatched.length) {
    plan.problems.unshift(
      `包内容与清单对不上（${mismatched.length} 处，例如 ${mismatched[0]!.path}：${mismatched[0]!.why}）—— ` +
        '这个包不要用，请重新出一个',
    );
    plan.ok = false;
  }

  return {
    plan,
    manifest: {
      version: manifest.version,
      builtAt: manifest.builtAt,
      platform: manifest.platform,
      migrations: manifest.migrations,
      files: manifest.files.length,
      bytes: manifest.files.reduce((s, f) => s + f.size, 0),
      nodeMin: manifest.node.min,
    },
    source: uploadLabel(found.file),
  };
}

/** 上传时记录的原始文件名（sidecar 里那份）。名字只用于展示与审计，绝不参与路径拼接。 */
function uploadLabel(file: string): string {
  try {
    const meta = JSON.parse(fs.readFileSync(`${file}.meta.json`, 'utf8')) as { name?: string };
    return meta.name || path.basename(file);
  } catch {
    return path.basename(file);
  }
}

// ---------------------------------------------------------------- 下令与状态（apply / rollback）

/**
 * 升级状态目录。**跟着库走**而不是写死 `<项目>/data/`：
 * 自检的临时实例用 `WMS_DB_FILE` 把库指到别处，写死就把临时状态落进正式目录，
 * 反过来还可能让正式实例读到一份"上一个临时实例留下的 pending"而误报升级结果。
 * 升级器那边（`scripts/upgrade-apply.mjs`）是同一条推导，两边必须一致。
 */
export function upgradeDir(): string {
  return path.join(path.dirname(dbFileOf()), 'upgrade');
}

function dbFileOf(): string {
  return process.env.WMS_DB_FILE ? path.resolve(process.env.WMS_DB_FILE) : path.join(ROOT_DIR, 'data', 'wms.db');
}

const pendingFile = () => path.join(upgradeDir(), 'pending.json');

/** 最近一次升级/回退的状态；没做过是 null。界面用它显示进度与重启后的结果。 */
export function readPending(): UpgradePending | null {
  try {
    return JSON.parse(fs.readFileSync(pendingFile(), 'utf8')) as UpgradePending;
  } catch {
    return null;
  }
}

function savePending(p: UpgradePending): void {
  fs.mkdirSync(upgradeDir(), { recursive: true });
  p.updatedAt = new Date().toISOString();
  fs.writeFileSync(pendingFile(), JSON.stringify(p, null, 1) + '\n');
}

/** `prev/` 里还有没有东西 —— 「回到上一版」的全部本钱就是这一份 */
function hasPrev(): boolean {
  try {
    const walk = (d: string): boolean =>
      fs.readdirSync(d, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : true));
    return walk(path.join(upgradeDir(), 'prev'));
  } catch {
    return false;
  }
}

/**
 * "这个包刚预检过吗"的台账。
 *
 * 为什么要这道闸：`/apply` 照着清单往安装目录写文件，而清单里最要命的几项（依赖指纹、
 * 迁移列表、平台）都是 `inspect` 算出来的。没有这道闸，界面上一个手滑、或一段脚本跳过
 * 预检直接 apply，就把"看一眼"从流程里删掉了 —— 而看一眼正是整套设计的理由。
 *
 * 放在内存里而不是库里：它是**同一次操作序列**的凭据，不是业务事实（底线 6：业务事实
 * 不寄存在审计日志里，同理也不该寄存在临时台账里 —— 要长期看到的东西得有自己的表）。
 * 服务重启后需要重新预检一次，这个代价可以接受，而且顺便保证现场是重启后的新现场。
 * 有上限、有过期：这是一张会一直往里塞的表，不设界就是内存泄漏（防爆破计数器那种雷）。
 */
const INSPECT_TTL_MS = 10 * 60_000;
const INSPECT_MAX = 50;
const inspected = new Map<string, { at: number; to: string; ok: boolean; pendingMigrations: string[] }>();

/** 预检结论必须被记住一次，`/apply` 才认这个包；见上面那段 */
export function noteInspected(uploadId: string, plan: UpgradePlan): void {
  const cutoff = Date.now() - INSPECT_TTL_MS;
  for (const [k, v] of inspected) if (v.at < cutoff) inspected.delete(k);
  while (inspected.size >= INSPECT_MAX) {
    const oldest = [...inspected.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!oldest) break;
    inspected.delete(oldest[0]);
  }
  inspected.set(uploadId, { at: Date.now(), to: plan.to, ok: plan.ok, pendingMigrations: plan.pendingMigrations });
}

export interface RollbackState {
  canRollback: boolean;
  /** 能退回去的版本；不能退时是 null */
  prevVersion: string | null;
  /** 不能退的时候，直接说清为什么 —— 界面不需要再编一套理由 */
  whyNot: string | null;
}

/** 界面显示「回到上一版」按钮、以及 `/rollback` 的门口，都用这一个判断 */
export function rollbackState(): RollbackState {
  const p = readPending();
  if (!p) return { canRollback: false, prevVersion: null, whyNot: '这台机器还没通过系统升级换过版本' };
  if (p.mode === 'rollback' && p.phase === 'done') {
    // 实机验收抓到的措辞问题：退过一次之后，pending 是回退记录，说"还没升过级"是错的 ——
    // 真实情况是"升过也已经退过，而 prev/ 已经被这次回退用光"。
    return { canRollback: false, prevVersion: null, whyNot: `已经退回 v${p.to} 一次，不能连续退两次（更早的版本请手工换整包）` };
  }
  if (p.mode !== 'upgrade' || p.phase !== 'done') {
    return { canRollback: false, prevVersion: null, whyNot: '上一次升级没能完成，没有可退的现场' };
  }
  if (!hasPrev()) {
    return { canRollback: false, prevVersion: null, whyNot: '上一版的文件已经不在了（被手工覆盖过）' };
  }
  if (!p.snapshot || !fs.existsSync(path.join(upgradeDir(), p.snapshot))) {
    return { canRollback: false, prevVersion: null, whyNot: '升级前的数据库快照不在了，退回会让结构与代码对不上' };
  }
  return { canRollback: true, prevVersion: p.from, whyNot: null };
}

/**
 * 写下"要动手"的状态并分离启动升级器。**本进程随后必须退出** ——
 * 换文件不能让还开着数据库连接的进程挡着，而 SQLite 的 WAL 也不能被两个进程轮流持有。
 *
 * 返回的 Promise 落定 = 升级器进程真的被创建起来（等 `spawn` 事件，见 `relaunch.ts` 里那条
 * 实测教训：`spawn` 之后紧跟 `process.exit`，Windows 上子进程根本没被创建，
 * 日志照打、端口却再也没有人监听）。调用方必须在它落定之后再退出，
 * 否则"点了确认，服务停了，没人干活" —— 那种现场只能人工启动，整套功能的意义就没了。
 */
export async function startUpdater(): Promise<{ ok: boolean; error?: string }> {
  const script = path.join(ROOT_DIR, 'scripts', 'upgrade-apply.mjs');
  if (!fs.existsSync(script)) return { ok: false, error: `缺少升级器脚本 ${script}` };
  // 升级器的 stdout/stderr 一律接到 `data/upgrade/apply.log`。
  // 用 stdio: 'ignore' 的话，"在第一行 say() 之前就崩了"这种情况磁盘上不留任何痕迹 ——
  // 而那时服务已经退了、界面也停了，唯一能看到现场的人不在机器前面。实测就是这么找到的坏因。
  let fd: number | null = null;
  try {
    fs.mkdirSync(upgradeDir(), { recursive: true });
    fd = fs.openSync(path.join(upgradeDir(), 'apply.log'), 'a');
    fs.writeSync(fd, `\n===== ${new Date().toISOString()} 由服务启动 =====\n`);
  } catch {
    /* 开不了日志文件也别挡住升级：退回 stdout 忽略即可 */
  }
  let child;
  try {
    child = spawn(process.execPath, [script, String(process.pid)], {
      cwd: ROOT_DIR,
      detached: true,
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: { ok: boolean; error?: string }) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    child.on('spawn', () => done({ ok: true }));
    child.on('error', (err: Error) => done({ ok: false, error: err.message }));
    setTimeout(() => done({ ok: false, error: '升级器没给出 spawn 事件' }), 3000).unref();
  });
}

/** 升级下令：必须刚预检过**同一个包**，而且那次预检的结论是通过 */
export function prepareUpgradeApply(uploadId: string): UpgradePending {
  const found = resolveUpload(uploadId, 'upgrade', '升级包');
  const rec = inspected.get(uploadId);
  if (!rec) throw badRequest('请先点「检查升级包」看过结论，再执行升级 —— 本次操作未执行');
  if (!rec.ok) throw badRequest('上一次预检的结论是"这个包不能用"，请先解决预检列出的问题（本次操作未执行）');
  if (rec.to === APP_VERSION) throw badRequest(`包里就是当前版本 v${APP_VERSION}，请重新预检（本次操作未执行）`);

  const p: UpgradePending = {
    mode: 'upgrade',
    phase: 'staged',
    uploadId: path.basename(found.file),
    from: APP_VERSION,
    to: rec.to,
    pendingMigrations: rec.pendingMigrations,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    log: [`下令升级 v${APP_VERSION} → v${rec.to}`],
  };
  savePending(p);
  inspected.delete(uploadId); // 一张凭据只兑现一次：失败后要再动手，得重新预检一遍现场
  return p;
}

/** 回退下令：照最近一次成功的升级，把文件与库一起退回去 */
export function prepareRollback(): UpgradePending {
  const state = rollbackState();
  if (!state.canRollback) throw badRequest(`${state.whyNot ?? ''} —— 本次操作未执行`);
  const last = readPending()!;
  const p: UpgradePending = {
    mode: 'rollback',
    phase: 'staged',
    from: APP_VERSION,
    to: state.prevVersion!,
    pendingMigrations: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    log: [`下令回到 v${state.prevVersion}`],
    swap: last.swap,
    snapshot: last.snapshot,
  };
  savePending(p);
  return p;
}
