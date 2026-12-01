/**
 * "包里的文本点名了 `scripts/` 下哪几个文件" —— 打包收口与出包核对**共用**的读法。
 *
 * 单独成一份的理由是本仓库一再犯过的错：同一件事在 `package.mjs` 和 `package-check.mjs`
 * 各写一遍，改一处忘另一处，于是"收口按一套口径、核对按另一套口径"，两边各自都绿。
 * 2026-12-01 发布包从"整份 scripts/ + 全部文档"收成只带运行时用得上的东西，正是靠这套读法，
 * 所以它必须只有一份。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 递归列目录里的文件，返回相对 dir 的 POSIX 风格路径（目录不存在返回空表） */
export function listFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}

/**
 * 剥掉块注释与整行 // 注释。
 *
 * 这一步是**必须**的而不是可选：`src` 里有几十处"见 `scripts/docs-drift-check.mjs`"
 * "以前这个判断在 `scripts/lib/instance.mjs` 里另有一份"这类说明性注释，
 * 照着原文扫引用而不剥注释，会把整套门禁自检原样拖进客户拿到的包。
 * 行尾追加的注释仍可能漏剥（宁可多留一个文件，也不要留下一个指向不存在文件的脚本）。
 */
export function stripJsComments(raw) {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)\s*\/\/[^\n]*/g, '$1');
}

/** 一段文本点名了 `scripts/` 下哪几个文件（两种写法都要认） */
export function scriptRefs(raw) {
  const hits = new Set();
  for (const m of raw.matchAll(/scripts[/\\]+([A-Za-z0-9_.-]+\.(?:mjs|ts|ps1))/g)) hits.add(m[1]);
  // `path.join(ROOT, 'scripts', 'restart-after.mjs')` 这种拼法没有斜杠可认
  //（`src/server/services/relaunch.ts` 就是这么在运行时 spawn 它的）
  for (const m of raw.matchAll(/['"]scripts['"]\s*,\s*['"]([A-Za-z0-9_.-]+\.(?:mjs|ts|ps1))['"]/g)) hits.add(m[1]);
  return [...hits];
}

/**
 * 文本里"跑 `npm run xxx`"那类指路，顺着 `package.json` 的 scripts 翻成真实文件名。
 *
 * **只翻一层、不递归**：`db:migrate` 展开是 `npm run prisma -- migrate deploy`，而 Prisma CLI
 * 本来就被打包的精简清单裁掉了（《安装说明》第六节明写着"别去别处找 npx prisma"），
 * 递归下去会把一整串开发期脚本请进包里。
 */
export function npmRunRefs(raw, npmScripts) {
  const hits = new Set();
  for (const m of raw.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g)) {
    const cmd = npmScripts[m[1]];
    if (cmd) for (const f of scriptRefs(cmd)) hits.add(f);
  }
  return [...hits];
}

/** 一个脚本自己 import 的、同在 `scripts/` 下的相对文件（`./lib/paths.mjs` 这一类） */
export function relativeScriptDeps(raw) {
  const out = [];
  for (const m of stripJsComments(raw).matchAll(/(?:from|import)\s*\(?\s*['"](\.\/[^'"]+)['"]/g)) {
    out.push(path.posix.normalize(path.posix.join('scripts', m[1])).replace(/^scripts\//, ''));
  }
  return out;
}
