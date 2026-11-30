/**
 * 前端构建产物的时效检查 —— **服务的是不是当前代码构建出来的那一份网页**。
 *
 * 为什么需要它（2026-11-30 的实际事故）：界面自检会"按需重建 `dist/web`"（`scripts/lib/instance.mjs`
 * 里那条），但**正式实例是自己启动的**，它只负责把磁盘上的 `dist/web` 发出去。
 * 当天我在源码上做了一次变异测试、改完源码就还原了，却没有重新构建 ——
 * 于是还原后的源码在仓库里，**带变异的旧构建仍在这台机器上服务着**，而没有任何地方会说这件事
 * （接口全绿、`git status` 干净、自检也都过）。"看起来一切正常、实际发的是旧代码"
 * 正是这套系统最难查的那类错。
 *
 * **这里是唯一一份实现**：自检的按需重建（`instance.mjs` 的 `webIsStale()`）、启动路径
 * （`launch-hidden.mjs`）、启动横幅与 `/api/health` 都调它。以前这个判断在 `instance.mjs` 里
 * 另有一份，两份的源文件集合不一致就会各说各话（同一个概念两份实现 = 老坑）。
 *
 * 判据只做一件事：比较"会进构建的源文件"与"构建产物"的最后修改时间。
 * 源码不存在时（发布包只带 `dist/web`，不带 `web/`）**不算过期**也不报 —— 那不是异常，是发布形态。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../env.ts';

/** 会进入前端构建的位置：整个 `web/`、前端 import 的 shared、Vite 配置与依赖清单 */
const SOURCES = ['web', path.join('src', 'shared'), 'vite.config.ts', 'package.json'];
const BUILD_MARKERS = [path.join('dist', 'web', 'index.html'), path.join('dist', 'web', 'assets')];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

type Scan = { t: number; file: string };

function scanNewest(p: string, out: Scan): Scan {
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return out;
  }
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(p))) return out;
    for (const e of fs.readdirSync(p)) scanNewest(path.join(p, e), out);
  } else if (st.mtimeMs > out.t) {
    out.t = st.mtimeMs;
    out.file = p;
  }
  return out;
}

function newestSource(root: string): Scan {
  return SOURCES.reduce<Scan>((acc, rel) => scanNewest(path.join(root, rel), acc), { t: 0, file: '' });
}

function newestBuild(root: string): number {
  let t = 0;
  for (const rel of BUILD_MARKERS) {
    const found = scanNewest(path.join(root, rel), { t: 0, file: '' });
    if (found.t > t) t = found.t;
  }
  return t;
}

export type WebFreshness = {
  /** 有没有源码可比（发布包里没有） */
  hasSources: boolean;
  /** 有没有构建产物 */
  hasBuild: boolean;
  srcMtime: number;
  /** 最新的那个源文件（报"是谁比构建新"用） */
  srcFile: string;
  buildMtime: number;
  /** 产物比源码旧 = 现在发出去的不是当前代码 */
  stale: boolean;
};

export function webFreshness(root: string = ROOT_DIR): WebFreshness {
  const src = newestSource(root);
  const buildMtime = newestBuild(root);
  const hasSources = src.t > 0;
  const hasBuild = buildMtime > 0;
  return {
    hasSources,
    hasBuild,
    srcMtime: src.t,
    srcFile: src.file,
    buildMtime,
    // 没有源码（发布包形态）时无从比较，按"不过期"处理；有源码但没有产物，当然过期
    stale: hasSources && (!hasBuild || src.t > buildMtime),
  };
}

/** 给人看的一句话（启动横幅、健康检查、启动脚本共用，别三处各写一遍） */
export function describeFreshness(f: WebFreshness): string | null {
  if (!f.hasSources) return null;
  const ago = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
  if (!f.hasBuild) return 'dist/web 不存在：现在服务的界面不是由当前源码构建的';
  if (!f.stale) return null;
  return (
    `前端源码比构建产物新（${path.basename(f.srcFile)} ${ago(f.srcMtime)} > 构建 ${ago(f.buildMtime)}）`
    + '：现在服务的界面不是当前代码构建的，请重新构建 dist/web'
  );
}

/**
 * 带缓存的判断：`/api/health` 每 30 秒会被界面问一次，不该每次都遍历整个源码树。
 * 缓存 60 秒 —— 构建的频率远低于这个粒度，晚一分钟提示没有代价。
 */
let cache: { at: number; root: string; value: WebFreshness } | null = null;

export function webFreshnessCached(ttlMs = 60_000, root: string = ROOT_DIR): WebFreshness {
  const now = Date.now();
  if (!cache || now - cache.at > ttlMs || cache.root !== root) cache = { at: now, root, value: webFreshness(root) };
  return cache.value;
}

/** 测试用：换目录之后必须让缓存失效，否则会读到上一个目录的结论 */
export function resetFreshnessCache(): void {
  cache = null;
}
