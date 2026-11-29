/**
 * 导航表读取（`AppShell.tsx` 里的 `export const NAV = [...] as const`）—— 单独一个文件是有原因的：
 * `lib/walk.mjs` 里还带着 `launchBrowser`，而 `scripts/conventions-check.mjs` 这类纯静态判据
 * 只想问一句"这个系统到底有哪几页"，不该因此把 playwright 拉进来（pre-commit 里多一次冷加载）。
 *
 * 为什么不 import 那个文件、也不手抄一份清单：`AppShell.tsx` 里有 JSX，Node 的原生类型剥离不处理 JSX；
 * 而手抄一份"哪些页面存在"正是这整套代码最忌的**第二处真相** —— `docs/工程门禁.md` 第 18 条
 * 拿它去对账手机端覆盖了哪些页，抄一份就等于判据自己会漂。
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '../..');

/**
 * 从 `AppShell.tsx` 里读出导航表（页面 → 需要哪个权限 → 分组）。
 *
 * **解析结果为空必须抛**，不能返回空数组往下跑：空表会让"菜单权限矩阵"与
 * "手机端逐页覆盖"变成两条永远绿的死检查（这个仓库为这类事掉过六次）。
 */
export function readNav() {
  const src = fs.readFileSync(path.join(APP, 'web', 'src', 'ui', 'AppShell.tsx'), 'utf8');
  const start = src.indexOf('export const NAV');
  const end = src.indexOf('] as const', start);
  if (start < 0 || end < 0) throw new Error('AppShell.tsx 里找不到 `export const NAV = [...] as const`，导航表换了写法，走查台账需要先更新读法');
  const out = [];
  for (const line of src.slice(start, end).split('\n')) {
    const m = line.match(/key:\s*'([^']+)'.*?label:\s*'([^']+)'.*?perm:\s*'([^']+)'/);
    if (m) out.push({ key: m[1], label: m[2], perm: m[3] });
  }
  if (out.length < 8) {
    throw new Error(`从 AppShell.tsx 只解析出 ${out.length} 个导航项（少于 8 个说明解析失败，不是"系统只有这么点页面"）`);
  }
  return out;
}
