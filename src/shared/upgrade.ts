/**
 * 系统升级的纯判断逻辑 —— **这一份里不许出现任何 Node API**（fs/crypto/path）。
 *
 * 两个原因：
 *   1. 前端要 import 这里的确认口令常量与判定结果文案，带 Node API 就会把它拖进浏览器包。
 *   2. 升级最容易出事的是"该不该收下这个包"的判断，而它不需要真机器上的文件就能测遍所有分支
 *      （版本回退、平台不符、依赖变了、Node 太旧）。放在这里，`npm run test:unit` 就能全跑；
 *      放在带 IO 的服务里，就只能靠一次真的升级才能验到。
 */

/** 包里 manifest 的 kind 字段值；对不上就不是系统升级包 */
export const UPGRADE_KIND = 'wms-upgrade';

/** manifest 在归档里的固定位置（第一个条目） */
export const UPGRADE_MANIFEST_NAME = 'manifest.json';

/** 逐字确认口令，同「恢复数据」一个设计：手滑和脚本误触都挡在这里 */
export const UPGRADE_PHRASE = '升级系统';

/** 「回到上一版」的逐字口令：它同样会覆盖代码并换回数据库，闸门不能比升级低 */
export const ROLLBACK_PHRASE = '回到上一版';

/** `data/upgrade/pending.json` 的阶段 */
export type UpgradePhase =
  | 'staged'
  | 'backed-up'
  | 'swapping'
  | 'migrating'
  | 'verifying'
  | 'done'
  | 'failed-rolled-back'
  | 'failed-needs-human';

/**
 * `data/upgrade/pending.json` 的内容 —— 升级器与界面之间唯一的那份状态。
 *
 * 为什么要落盘而不是只在内存里：升级这件事横跨"服务退出 → 换文件 → 跑迁移 → 重新拉起"，
 * 中间任何一步崩了，活着的那个进程都得知道"上一次做到哪、失败时该退回哪里"。
 * 界面重启后也要靠它把结果讲出来（尤其是服务已经换成新版、而浏览器还停在旧页面那一刻）。
 */
export interface UpgradePending {
  mode: 'upgrade' | 'rollback';
  phase: UpgradePhase;
  /** 升级包上传后的临时文件名；回退模式没有 */
  uploadId?: string;
  from: string;
  to: string;
  /** apply 阶段要执行的迁移（inspect 时算出来的，升级器执行前会再算一次） */
  pendingMigrations: string[];
  createdAt: string;
  updatedAt: string;
  /** 人话的步骤记录，界面直接显示；出问题时这是唯一线索 */
  log: string[];
  error?: string;
  /** 动手前的库快照（`data/upgrade/` 下的文件名），失败回退与「回到上一版」都用它 */
  snapshot?: string;
  /** 上一版文件所在目录（`data/upgrade/prev/`） */
  prevDir?: string;
  /**
   * 换过哪些文件 —— 这是"可退"的唯一根据，比整目录备份精确。
   * `moved` 换出来时在 prev/ 里有原件，`created` 换出来前根本不存在（退回就是删掉）。
   */
  swap?: { moved: string[]; created: string[] };
}

export interface UpgradeManifestFile {
  /** 相对安装根目录，正斜杠 */
  path: string;
  size: number;
  sha256: string;
}

export interface UpgradeManifest {
  kind: typeof UPGRADE_KIND;
  version: string;
  builtAt: string;
  platform: 'win32' | 'linux';
  node: {
    /** 打包那台机器的 Node 版本，只是记录 */
    builtWith: string;
    /** 运行要求的下限，来自 package.json 的 engines.node */
    min: [number, number];
  };
  /** 运行时依赖集合的指纹；和现场算出来的不一致就必须换整包 */
  depsFingerprint: string;
  /** 包里带的迁移目录名（升序） */
  migrations: string[];
  files: UpgradeManifestFile[];
}

/** 现场实例的实际情况，由服务端采集 */
export interface LiveInstall {
  version: string;
  platform: 'win32' | 'linux';
  nodeVersion: string;
  depsFingerprint: string;
  /** 数据库里已登记的迁移名（升序） */
  appliedMigrations: string[];
  /**
   * 库里到底有没有 `_prisma_migrations` 这张表。
   * 早期用 `db push` 建的库没有 —— 这时"迁移列表为空"分不清是"这版不改结构"还是"根本没历史"，
   * 而只有后者会出事，所以要单独问一句，不能靠 appliedMigrations 长度为 0 猜。
   */
  hasMigrationHistory: boolean;
}

/**
 * `x.y.z` 的比较。只有本项目真用得到的三段语义（预发布号一律按 0 处理，不猜）。
 * 解析不出来的版本一律当 0.0.0 —— 宁可拒绝升级，也不要把一个看不懂的字符串排进顺序里。
 */
export function parseVersion(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec((v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function cmpVersion(a: string, b: string): -1 | 0 | 1 {
  const [A, B] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) {
    if (A[i]! < B[i]!) return -1;
    if (A[i]! > B[i]!) return 1;
  }
  return 0;
}

/** Node 版本是否满足 `[major, minor]` 下限 */
export function nodeSatisfied(nodeVersion: string, min: [number, number]): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec((nodeVersion ?? '').trim());
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > min[0] || (major === min[0] && minor >= min[1]);
}

/**
 * 把 `package.json` 的 `engines.node`（形如 `>=22.18`）读成 `[major, minor]`。
 *
 * 读不出来时报错而不是给个 `[0,0]`：这个下限是"薄包不带 runtime 能不能跑"的唯一依据，
 * 静默当成 0 会让一个需要新 Node 的版本升到旧 Node 机器上，而现场表现是服务起不来。
 */
export function parseNodeMin(spec: string | undefined): [number, number] {
  const m = /(\d+)\.(\d+)/.exec((spec ?? '').trim());
  if (!m) throw new Error(`engines.node 看不懂（要形如 ">=22.18"，实际是 "${spec ?? ''}"）`);
  return [Number(m[1]), Number(m[2])];
}

export interface UpgradePlan {
  /** 有没有拦住（有问题就不许 apply） */
  ok: boolean;
  /** 必须人工解决的事，每条都要能直接照着做 */
  problems: string[];
  /** 不拦事但必须让用户知道的事 */
  warnings: string[];
  from: string;
  to: string;
  /** 包里有、库里还没登记的迁移 —— apply 阶段要执行的 */
  pendingMigrations: string[];
  /** 库里有、包里已经没有的迁移（回退/分叉才会出现） */
  extraMigrations: string[];
  files: number;
  bytes: number;
}

/**
 * 把"这个包能不能升到这台机器上"算成一个可读结论。
 *
 * 顺序是有意的：先说和这个包本身有关的问题（不是升级包、清单坏了），
 * 再说和这台机器有关的问题（平台、Node、依赖），最后才是版本方向与迁移。
 * 每条 problem 都带着下一步动作，不是"校验失败"这种要人去猜的话。
 */
export function planUpgrade(manifest: UpgradeManifest, live: LiveInstall): UpgradePlan {
  const problems: string[] = [];
  const warnings: string[] = [];
  const to = manifest?.version ?? '';
  const files = manifest?.files ?? [];

  if (manifest?.kind !== UPGRADE_KIND) {
    problems.push('这个包不是系统升级包（清单里没有 kind="wms-upgrade"），升级包请以 wms-<版本>-upgrade- 开头');
  } else if (!to) {
    problems.push('升级包里的 manifest.json 没有版本号，无法判断升到哪一版');
  } else if (files.length === 0) {
    problems.push('升级包的文件清单是空的，这个包不能用');
  }

  const platformLabel = manifest?.platform === 'linux' ? 'Linux 服务器' : manifest?.platform === 'win32' ? 'Windows' : '未知平台';
  if (manifest?.platform && manifest.platform !== live.platform) {
    problems.push(
      `这个包是给「${platformLabel}」的，而本机是${live.platform === 'win32' ? ' Windows' : ' Linux 服务器'} —— 请用对应平台的升级包`,
    );
  }

  if (manifest?.platform === 'win32' && !nodeSatisfied(live.nodeVersion, manifest.node?.min ?? [0, 0])) {
    problems.push(
      `升级包不带 Node 运行时，而这一版要求 Node ≥ ${(manifest.node?.min ?? [0, 0]).join('.')}，本机是 ${live.nodeVersion} —— ` +
        'Windows 绿色版请直接换新版本绿色包（它带 runtime\\node.exe）',
    );
  } else if (manifest?.platform !== 'win32' && !nodeSatisfied(live.nodeVersion, manifest.node?.min ?? [0, 0])) {
    problems.push(
      `这一版要求 Node ≥ ${(manifest.node?.min ?? [0, 0]).join('.')}，本机是 ${live.nodeVersion} —— 请先升级 Node 再升级系统`,
    );
  }

  if (manifest?.depsFingerprint && manifest.depsFingerprint !== live.depsFingerprint) {
    problems.push(
      `运行依赖和这一版需要的不一样（比如 Prisma、Fastify 换了版本），薄升级包不带 node_modules —— ` +
        `请改用整包 wms-${to}-${manifest?.platform === 'linux' ? 'linux.tar.gz' : 'green.zip'} 按常规步骤升级`,
    );
  }

  const dir = to && live.version ? cmpVersion(to, live.version) : 0;
  if (dir === 0 && to) {
    problems.push(`包里就是当前版本（v${live.version}）。想重修这套文件请用整包；想回到上一版用「回到上一版」按钮`);
  } else if (dir < 0) {
    problems.push(`包里是 v${to}，比当前运行的 v${live.version} 低 —— 升级不做回退，回退请用「回到上一版」（只回到上一次升级前留的那一版）`);
  }

  const applied = new Set(live.appliedMigrations);
  const pending = (manifest?.migrations ?? []).filter((m) => !applied.has(m));
  const extra = live.appliedMigrations.filter((m) => !(manifest?.migrations ?? []).includes(m));
  if (pending.length) {
    warnings.push(
      `执行 ${pending.length} 条数据库迁移（${pending.join('、')}）。迁移在停服之后跑，跑砸了会连数据库一起退回现在这份`,
    );
  }
  if (extra.length) {
    warnings.push(
      `数据库里登记了包里没有的迁移（${extra.join('、')}）—— 通常是这台机器曾经升过更靠后的版本。` +
        '不影响本次升级，但请确认不是版本分叉',
    );
  }
  if (!live.hasMigrationHistory) {
    // 没有历史 = 早期 db push 建的老库。分不清"这版不改结构"和"根本没历史"，所以两种都要说话：
    // 包里有迁移时**必须拒绝**（当作已应用就一条都不跑，起来是 P2022 全线 500；
    // 当作全没应用就会让 init 在已有表的库上重跑撞 table already exists），
    // 包里没迁移时升得动，但要提醒他下一次带迁移的包会在这里被拦。
    if ((manifest?.migrations?.length ?? 0) > 0) {
      problems.push(
        '这台机器的数据库没有迁移历史（早期用 db push 建库的老库），无法安全判断该执行哪些迁移。' +
          '请先在开发机的仓库里对这份库跑一次 npm run db:baseline，或用整包按《安装说明》升级',
      );
    } else {
      warnings.push('这台机器的数据库没有迁移历史（早期用 db push 建库）。本次包里没有新迁移，可以升；' +
        '但下一次带迁移的包会先要求你跑 npm run db:baseline');
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    from: live.version,
    to,
    pendingMigrations: pending,
    extraMigrations: extra,
    files: files.length,
    bytes: files.reduce((s, f) => s + (f.size ?? 0), 0),
  };
}

/** 给人看的一行摘要，界面与审计共用一份措辞 */
export function planSummary(p: UpgradePlan): string {
  const bits = [`当前 v${p.from} → 目标 v${p.to}`, `${p.files} 个文件`];
  if (p.bytes) bits.push(`${(p.bytes / 1024 / 1024).toFixed(1)}MB`);
  if (p.pendingMigrations.length) bits.push(`新增 ${p.pendingMigrations.length} 条迁移`);
  return bits.join('，');
}
