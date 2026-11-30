/**
 * Prisma Client 是否与 `prisma/schema.prisma` 同步 —— **按内容判，不按时间判**。
 *
 * 为什么需要：2026-11-26 真实事故 —— 删了几个列、`migrate deploy` 成功，
 * 但 `prisma generate` 没跑（`migrate deploy` 不会重新生成 Client），
 * 于是每个接口都返回 `P2022: The column main.Product.extra does not exist` —— **整套系统 500**，
 * 而当时的模糊测试只报"覆盖：出库 0 次"。
 *
 * 生成产物里带着 schema 的一份副本（`node_modules/.prisma/client/schema.prisma`），
 * Prisma 会重排空白与注释位置，所以不能直接比哈希；把两边都归一成
 * "去掉注释、压缩空白、排序的非空行集合"之后比较 —— 这样：
 *  - 与 mtime 无关：**发布包里文件时间是打包时刻**，按时间判会在客户机器上乱报；
 *  - 与"忘了 generate"这件事直接对应，不会漏也不会误报。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../env.ts';

const REPO_SCHEMA = path.join('prisma', 'schema.prisma');
const CLIENT_SCHEMA = path.join('node_modules', '.prisma', 'client', 'schema.prisma');

/** 去掉注释、压缩空白、丢空行、排序 —— 只留"结构说了什么" */
function normalize(text: string): string[] {
  return text
    .split('\n')
    .map((l) => (l.split('//')[0] ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .sort();
}

export type ClientFreshness = {
  /** 两边都在（发布包剪掉 node_modules 里别的东西时仍在；全新克隆可能还没 generate） */
  hasBoth: boolean;
  /** 需要同步的两侧是否一致；`hasBoth` 为 false 时是 null（不下结论） */
  fresh: boolean | null;
  /** 前几条差异（结构行，不含注释） */
  diff: string[];
};

export function clientSchemaFreshness(root: string = ROOT_DIR): ClientFreshness {
  const repoPath = path.join(root, REPO_SCHEMA);
  const clientPath = path.join(root, CLIENT_SCHEMA);
  if (!fs.existsSync(repoPath) || !fs.existsSync(clientPath)) {
    return { hasBoth: false, fresh: null, diff: [] };
  }
  const a = normalize(fs.readFileSync(repoPath, 'utf8'));
  const b = normalize(fs.readFileSync(clientPath, 'utf8'));
  if (JSON.stringify(a) === JSON.stringify(b)) return { hasBoth: true, fresh: true, diff: [] };
  const setB = new Set(b);
  const setA = new Set(a);
  return {
    hasBoth: true,
    fresh: false,
    diff: [
      ...a.filter((x) => !setB.has(x)).slice(0, 4).map((x) => `只在 schema.prisma 里：${x}`),
      ...b.filter((x) => !setA.has(x)).slice(0, 4).map((x) => `只在生成的 Client 里：${x}`),
    ],
  };
}

/** 给人看的一句话（启动自检与打包共用） */
export function describeClientFreshness(f: ClientFreshness): string | null {
  if (!f.hasBoth) return null;
  if (f.fresh) return null;
  return (
    'Prisma Client 落后于 prisma/schema.prisma（生成的副本与仓库里的结构不一致）：'
    + `跑 npm run db:migrate（含 prisma generate）。差异示例：${f.diff.join(' ; ') || '（只是行序变化）'}`
  );
}
