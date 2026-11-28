/**
 * 升级包的**内容策略**：哪些文件进薄包、运行时依赖指纹、清单怎么生成、内容与清单是否一致。
 *
 * 分工：归档格式在 `upgrade-tar.ts`，"这个包能不能升到这台机器"在 `src/shared/upgrade.ts`
 * （纯函数，`npm run test:unit` 直接测）。这里只管"包里应该有什么"和"现场有什么"。
 *
 * 不许 import `db.ts` / `env.ts`：`scripts/package.mjs` 出包时要用同一份代码算文件集合与指纹，
 * 两份实现一旦分开，"打包时算的指纹"和"现场核对的指纹"就不是一个东西了 ——
 * 而那种错的表现是"依赖明明没变却要求换整包"或反过来（薄包升上去起不来）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { UPGRADE_KIND, UPGRADE_MANIFEST_NAME, type UpgradeManifest, type UpgradeManifestFile } from '../../shared/upgrade.ts';
import { sha256File, sha256Hex, tarCreate, type TarEntry } from './upgrade-tar.ts';

export type UpgradePlatform = 'win32' | 'linux';

// ---------------------------------------------------------------- 运行时依赖指纹

/**
 * 这台机器的**运行时依赖闭包**：`dependencies` 里每一个包，加上它们的传递依赖，按 Node 的
 * 解析规则（从引用方往上找 `node_modules`）取实际生效的版本。
 *
 * 要回答的问题是："薄包不带的那些文件（`node_modules`），在这一台机器上是不是和打包时一样？"
 * 所以既不能用 semver 范围 + lockfile 整份哈希，也不能扫 `node_modules` 第一层：
 *   - 范围（`^6.19.3`）在 `6.19.3 → 6.19.5` 时不变，而**装出来的东西变了**；
 *   - lockfile 整份哈希、或第一层目录清单，都会被 devDependencies（typescript、vite、antd）牵动。
 *     开发机上是 `npm install` 全量安装，发布包是精简过的运行时集合 —— 用整个目录算，
 *     开发机（包括自检的临时实例）**永远**算不出和包一致的指纹，薄升级在开发机上就一直被拒，
 *     于是这条闸在唯一能天天跑它的地方只能测到"拒绝"那一半。
 *   - 传递依赖要算进来，因为它们才是真会被 `import` 到的文件。
 * `optionalDependencies` 不算：那些按平台装得出不一样，而运行时缺了也能跑，
 * 把它们算进去等于每次跨平台比对都必然判成"依赖变了"。
 * 同名包在多处嵌套时只记第一个解析到的版本：本项目那 7 个运行时依赖是扁平安装，
 * 真出现嵌套重名就说明这台机器的安装树和打包时不一样，那时要求整包也不算错。
 */
export function runtimeDeps(rootDir: string): string[] {
  let roots: string[];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    roots = Object.keys(pkg.dependencies ?? {});
  } catch {
    return [];
  }
  const found = new Map<string, string>();
  /** 队列元素：要解析的包名 + 从哪个目录开始往上找（根依赖从 node_modules 的父级开始） */
  const queue: { name: string; fromDir: string }[] = roots.map((name) => ({ name, fromDir: rootDir }));
  const resolve = (name: string, fromDir: string): string | null => {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
      const cand = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
    }
  };
  for (const item of queue) {
    if (found.has(item.name)) continue;
    const dir = resolve(item.name, item.fromDir);
    if (!dir) {
      // 解析不到也记进指纹（版本位留 MISSING）：宁可判成"依赖变了"要整包，也不要"以为一样"
      found.set(item.name, 'MISSING');
      continue;
    }
    let version = 'NOVERSION';
    let deps: string[] = [];
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        version?: string;
        dependencies?: Record<string, string>;
      };
      if (pkg.version) version = pkg.version;
      deps = Object.keys(pkg.dependencies ?? {});
    } catch {
      /* 读不到就算 NOVERSION，同样会改变指纹 */
    }
    found.set(item.name, version);
    for (const d of deps) queue.push({ name: d, fromDir: dir });
  }
  return [...found].map(([name, version]) => `${name}@${version}`).sort();
}

/**
 * 依赖集合 → 指纹。内部先排序，所以调用方给什么顺序都算出同一个值 ——
 * 少排一次就可能出现"依赖没变却判成变了"，而那种误判会让人以为薄包机制坏了、回去用整包。
 */
export const depsFingerprint = (entries: string[]): string => sha256Hex(Buffer.from([...entries].sort().join('\n'), 'utf8'));

/**
 * 一台安装（仓库开发机、绿色包目录、Linux 目录都行）的依赖指纹。
 *
 * 打包机与现场**必须共用这一个函数**：两边算法一旦分叉，"指纹相等"就不再意味着
 * "薄包没带的那些文件真的一样"，而这条路坏掉的表现是薄包升完服务起不来。
 */
export const fingerprintOfRoot = (rootDir: string): string => depsFingerprint(runtimeDeps(rootDir));

// ---------------------------------------------------------------- 薄升级包的文件集合

/**
 * 薄包**不带**的顶层目录。
 *
 * - `data/`：业务数据库，永远不许被升级覆盖（覆盖了就是事故，不是升级）。
 * - `node_modules/`：231MB 里的大头，靠依赖指纹判断能不能不带；例外见下面的 allowlist。
 * - `runtime/`：内置的 node.exe（89MB）。它变了意味着要换 Node —— 那种事该走整包重装，
 *   而且升级器自己就是被这个 exe 跑起来的，换不掉自己。
 * - `backups/`、`logs/`、`.artifacts/`、`release/`：现场产生的东西。
 */
export const UPGRADE_SKIP_TOP = ['data', 'node_modules', 'runtime', 'backups', 'logs', '.artifacts', 'release', '.git', '.env'];

/**
 * 唯一带进薄包的 node_modules 内容：`.prisma/client` 里**生成**的那部分。
 *
 * 改了 `schema.prisma` 的那一版必须带上新生成的 Client，否则"库是新 schema、
 * Client 是旧 schema"，每个接口 500 —— AGENTS.md 底线里那条 2026-11-26 的事故。
 * 而生成物里的引擎二进制（`query_engine-*.dll.node` / `libquery_engine-*.so.node`）
 * 只有 Prisma 版本变了才需要换，那种情况依赖指纹已经把薄包拒了。
 */
const NODE_MODULES_ALLOW = 'node_modules/.prisma/client/';

/** Prisma 引擎二进制与 generate 被打断留下的半成品，都不进薄包 */
export const isEngineBinary = (name: string): boolean =>
  /_engine-.*\.(dll|so)\.node$/.test(name) || /\.tmp\d+$/.test(name) || name === 'query_engine_bg.wasm';

function modeFor(rel: string, platform: UpgradePlatform): number | undefined {
  if (platform !== 'linux') return undefined;
  return rel.endsWith('.sh') ? 0o755 : 0o644;
}

export interface UpgradeFileEntry extends UpgradeManifestFile {
  /** 安装目录下的绝对路径（打包时用） */
  abs: string;
  mode: number | undefined;
}

function walk(dir: string, relBase: string, push: (rel: string, abs: string) => void): void {
  for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, d.name);
    const rel = `${relBase}${d.name}`;
    if (d.isDirectory()) walk(abs, `${rel}/`, push);
    else if (d.isFile()) push(rel, abs);
  }
}

/** 收集薄升级包该带的文件（相对路径以正斜杠计），并按路径排序 —— 排序让两次打包的 manifest 可比 */
export function collectUpgradeFiles(stageDir: string, platform: UpgradePlatform): UpgradeFileEntry[] {
  const root = path.resolve(stageDir);
  const out: UpgradeFileEntry[] = [];
  walk(root, '', (rel, abs) => {
    const top = rel.split('/')[0]!;
    if (UPGRADE_SKIP_TOP.includes(top)) {
      // node_modules 只有 allowlist 那一小截能进来
      if (!(top === 'node_modules' && rel.startsWith(NODE_MODULES_ALLOW) && !isEngineBinary(path.basename(rel)))) return;
    }
    const name = path.basename(rel);
    if (rel === UPGRADE_MANIFEST_NAME) return;
    if (platform === 'linux' && /\.(exe|bat|cmd|ps1|cs)$/i.test(name)) return;
    const st = fs.statSync(abs);
    out.push({ path: rel, size: st.size, sha256: sha256File(abs), abs, mode: modeFor(rel, platform) });
  });
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** `prisma/migrations/<时间戳>_<名字>/migration.sql` 的目录名，升序 */
export function listMigrations(prismaDir: string): string[] {
  const dir = path.join(prismaDir, 'migrations');
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'migration.sql')))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export interface BuildUpgradePackageInput {
  stageDir: string;
  platform: UpgradePlatform;
  version: string;
  migrations: string[];
  nodeMin: [number, number];
  builtWith: string;
}

export interface BuiltUpgradePackage {
  manifest: UpgradeManifest;
  tar: Buffer;
  files: UpgradeFileEntry[];
}

/** 生成清单与归档。manifest 放第一个成员：接收侧只看头部就能判断要不要继续。 */
export function buildUpgradePackage(input: BuildUpgradePackageInput): BuiltUpgradePackage {
  const files = collectUpgradeFiles(input.stageDir, input.platform);
  if (!files.length) throw new Error(`升级包是空的：${input.stageDir}`);
  const manifest: UpgradeManifest = {
    kind: UPGRADE_KIND,
    version: input.version,
    builtAt: new Date().toISOString(),
    platform: input.platform,
    node: { builtWith: input.builtWith, min: input.nodeMin },
    depsFingerprint: fingerprintOfRoot(input.stageDir),
    migrations: input.migrations,
    files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
  };
  const payload = Buffer.from(JSON.stringify(manifest, null, 1) + '\n', 'utf8');
  const tar = tarCreate([
    { name: UPGRADE_MANIFEST_NAME, data: payload, mode: 0o644 },
    ...files.map((f) => ({ name: f.path, data: fs.readFileSync(f.abs), mode: f.mode })),
  ]);
  return { manifest, tar, files };
}

/**
 * 逐文件核对归档内容与清单。返回不一致的条目（空数组就是全对）。
 *
 * 为什么单独一步：上传是一趟网络传输，写盘也可能被截断。哈希清单只在**接收侧**核对才有意义，
 * 而 apply 之前必须核对 —— 否则半截文件替换进安装目录，服务起来是 500，
 * 现场看到的现象和"包坏了"毫无关系。
 */
export function diffAgainstManifest(manifest: UpgradeManifest, entries: TarEntry[]): { path: string; why: string }[] {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const bad: { path: string; why: string }[] = [];
  for (const f of manifest.files) {
    const e = byName.get(f.path);
    if (!e) {
      bad.push({ path: f.path, why: '包里没有这个文件' });
      continue;
    }
    if (e.size !== f.size) {
      bad.push({ path: f.path, why: `大小不符（清单 ${f.size}，实际 ${e.size}）` });
      continue;
    }
    if (sha256Hex(e.data) !== f.sha256) bad.push({ path: f.path, why: '内容哈希与清单不符' });
  }
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const e of entries) if (e.name !== UPGRADE_MANIFEST_NAME && !listed.has(e.name)) bad.push({ path: e.name, why: '清单里没有这个文件' });
  return bad;
}
