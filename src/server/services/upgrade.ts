/**
 * 系统升级的**预检**（`inspect`）：把上传的薄升级包读一遍，说清"会发生什么"，但什么都不改。
 *
 * 这条路上刻意不做任何写：不建 staging 目录、不动安装文件、不碰数据库。
 * 理由不是洁癖 —— 预检的用途就是让人在点"确认"之前看到全部后果；如果它自己会留下半个
 * 暂存目录，那"看一眼"就变成了一个有副作用的操作，出错时也没人说得清现在是什么状态。
 * （唯一落盘的是上传本体，那份由 `restore.ts` 的上传通道统一管理，超时自动清。）
 *
 * 判断口径全部在 `src/shared/upgrade.ts`（纯函数）里，这里只做 IO 与采集：
 * 那样"依赖变了 / 平台搞错 / 拿旧包升新库"这些分支能被 `npm run test:unit` 测遍，
 * 而不是等到真升一次才撞见。
 */
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.ts';
import { ROOT_DIR } from '../env.ts';
import { badRequest } from '../lib/http.ts';
import { APP_VERSION } from '../version.ts';
import type { LiveInstall, UpgradeManifest, UpgradePlan } from '../../shared/upgrade.ts';
import { planUpgrade } from '../../shared/upgrade.ts';
import { diffAgainstManifest, fingerprintOfRoot } from './upgrade-package.ts';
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
 * 迁移历史两次查询而不是 `try { SELECT ... } catch { [] }`：
 * 表不存在（早期 db push 建的老库）和查询本身出错（库被锁、连接断）是两件事，
 * 前者要转成一句人话的拒绝，后者必须照实抛出去 —— 混在一起就是把系统故障伪装成"这台机器没历史"。
 */
export async function readLiveInstall(): Promise<LiveInstall> {
  const table = await prisma.$queryRaw<{ cnt: number | bigint }[]>`
    SELECT count(*) AS cnt FROM sqlite_master WHERE type='table' AND name='_prisma_migrations'`;
  const hasMigrationHistory = Number(table[0]?.cnt ?? 0) > 0;
  const appliedMigrations = hasMigrationHistory
    ? (await prisma.$queryRaw<{ name: string }[]>`SELECT name FROM _prisma_migrations ORDER BY name`).map((r) => r.name)
    : [];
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
