/**
 * 入参契约自检 —— 把 zod schema **真的接受哪些字段**，和 `docs/接口清单.md` 那一节写的对一次。
 *
 * 为什么需要这一层：端点级早已由 `test:docs` 钉住（92 个端点逐个对，多一个少一个都红），
 * 返回字段级由 `test:dto` 钉住。**剩下的是入参级**：后端给 schema 加一个必填字段而文档没写，
 * 表现是"照着文档调的人收到 400 却看不出少了什么"；文档写了一个 schema 里根本没有的参数，
 * 表现是"调用方以为能筛，实际被静默丢掉"。后者本仓库在端点级真撞过（`/stock/loans` 改名那次）。
 *
 * 三条判据（沿用 `test:dto` 定下的可信度规矩）：
 *
 * 1. **只查两侧都有证据的端点**：文档有 `### \`METHOD /path\`` 独立小节，且代码里那句
 *    `parse(SCHEMA, req.body|req.query)` 的 schema 能被本脚本展开。展开不了的打印数量，不假装通过。
 * 2. **一个端点至少判定成功一个字段**，否则整体红 —— 否则这条门禁会悄悄退化成比较空气。
 * 3. **文档写了、schema 里没有 → 直接失败，不豁免**；**schema 有、文档没写 → 可以进
 *    `PARAM_DOC_GAPS` 登记（带理由，只许变短）**。两个方向不对称是有意的：
 *    前者是文档在骗人，后者是文档还没写全（是欠账，不是谎言）。
 *
 * 必填性：文档那一节若有 `| 参数 | 必填 |` 表，逐行对 `.optional()` / `.nullable()` 的结果，
 * 不一致就失败。没建表的端点只查"字段名有没有出现"，不猜必填。
 *
 * 运行：node scripts/param-contract-check.mjs（已并入 npm run check）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const METHODS = ['get', 'post', 'put', 'delete', 'patch'];

/* ---------------------------------------------------------------- 1. 代码侧：端点 → handler 正文 */

/** 递归列出 src/server/routes 下所有 .ts（含子目录） */
function routeFiles(dir = 'src/server/routes', acc = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) routeFiles(rel, acc);
    else if (e.name.endsWith('.ts')) acc.push(rel);
  }
  return acc;
}

/** 全部 schema 声明：`const NAME = z.object({...})` 或 `= base.partial()` 之类 */
const schemaDefs = new Map();
const FILES = ['src/server/index.ts', ...routeFiles()];
for (const rel of FILES) {
  const src = read(rel);
  const re = /(?:export\s+)?const\s+(\w+)\s*=\s*(z\.[\s\S]{0,4000}?\);)/g;
  for (const m of src.matchAll(re)) {
    if (!schemaDefs.has(m[1])) schemaDefs.set(m[1], m[2]);
  }
}

/**
 * 把一段 zod 表达式展开成 { field: required }。
 * 支持 `z.object({...})` 与链式 `.extend/.omit/.pick/.partial/.required`；
 * 具名 schema 先查表。遇到不认识的写法返回 null（= 无证据，不算通过）。
 */
function expandFields(expr, depth = 0) {
  if (depth > 6) return null;
  const text = expr.trim();
  const ops = [];
  // 先剥链式调用（从左往右记录，稍后按顺序施加）
  const base = (() => {
    // 具名 schema：`orderSchema` / `locationSchema.partial()`
    const named = /^[A-Za-z_]\w*/.exec(text);
    if (named && !text.startsWith('z.')) {
      const i = named[0].length;
      ops.push(...chainOps(text.slice(i)));
      return { kind: 'named', name: named[0] };
    }
    const obj = matchZObject(text);
    if (!obj) return null;
    ops.push(...chainOps(obj.rest));
    return { kind: 'inline', body: obj.body };
  })();
  if (!base) return null;

  let fields = new Map();
  if (base.kind === 'named') {
    const def = schemaDefs.get(base.name);
    if (!def) return null;
    const inner = expandFields(def.endsWith(';') ? def : `${def};`, depth + 1);
    if (!inner) return null;
    fields = inner;
  } else {
    for (const [k, v] of topLevelFields(base.body)) fields.set(k, v);
  }

  for (const op of ops) {
    if (op.name === 'partial') for (const k of fields.keys()) fields.set(k, false);
    else if (op.name === 'required') for (const k of fields.keys()) fields.set(k, true);
    else if (op.name === 'omit') {
      let any = false;
      for (const [k] of topLevelFields(op.arg)) {
        if (fields.delete(k)) any = true;
      }
      if (!any) return null;
    } else if (op.name === 'pick') {
      const keep = new Set([...topLevelFields(op.arg)].map(([k]) => k));
      if (!keep.size) return null;
      for (const k of [...fields.keys()]) if (!keep.has(k)) fields.delete(k);
    } else if (op.name === 'extend') {
      for (const [k, v] of topLevelFields(op.arg)) fields.set(k, v);
    } else if (op.name === 'strict' || op.name === 'passthrough') {
      /* 不影响字段清单 */
    } else return null;
  }
  return fields;
}

/** 把 `name: z.string().optional()` 这类顶层字段挑出来，返回 [名, 是否必填]；注释行与不认识的写法跳过 */
function* topLevelFields(body) {
  let depth = 0;
  let line = '';
  const emit = (chunk) => {
    const f = fieldOf(chunk);
    return f;
  };
  for (const ch of body) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      const f = emit(line);
      if (f) yield f;
      line = '';
      continue;
    }
    line += ch;
  }
  const f = emit(line);
  if (f) yield f;
}

function fieldOf(chunk) {
  const m = /^\s*(?:\[([^\]]+)\]|(\w+))\s*:\s*(.+)$/s.exec(chunk.replace(/\/\*[\s\S]*?\*\//g, ''));
  if (!m) return null;
  const name = m[2] ?? m[1]?.replace(/^'|'$/g, '');
  if (!name) return null;
  const type = m[3];
  // .optional() / .nullish() / .default(...) 都算"可以不传"；.passthrough 之类不影响
  const optional = /\.optional\(|\.nullish\(|\.default\(/.test(type);
  return [name, !optional];
}

/** 找到 `z.object({` 配对的 `}`，返回内部正文与剩下的链式调用 */
function matchZObject(text) {
  const start = text.indexOf('z.object(');
  if (start < 0) return null;
  const i = text.indexOf('{', start);
  if (i < 0) return null;
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') {
      depth--;
      if (depth === 0) return { body: text.slice(i + 1, j), rest: text.slice(j + 1) };
    }
  }
  return null;
}

/** 解析 `.partial()` / `.omit({ a: true })` / `.extend({...})` 这一串 */
function chainOps(rest) {
  const ops = [];
  let i = 0;
  while (i < rest.length) {
    const m = /\.\s*(\w+)\s*\(/.exec(rest.slice(i));
    if (!m) break;
    const name = m[1];
    let j = i + m.index + m[0].length;
    let depth = 1;
    for (; j < rest.length && depth > 0; j++) {
      if ('([{'.includes(rest[j])) depth++;
      else if (')]}'.includes(rest[j])) depth--;
    }
    const inner = rest.slice(i + m.index + m[0].length, j - 1);
    ops.push({ name, arg: name === 'omit' || name === 'pick' || name === 'extend' ? braceInner(inner) : inner });
    i = j;
    if (name === 'object') break;
  }
  return ops;
}

function braceInner(s) {
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  return i >= 0 && j > i ? s.slice(i + 1, j) : s;
}

/** 每个注册点：方法、**带挂载前缀的文档路径**、handler 正文（到下一个注册点为止，够用且可解释） */
function endpointsFromCode() {
  const out = [];
  const index = read('src/server/index.ts');
  // 前缀只能从 index.ts 的挂载语句认（同 docs-drift 的做法）：
  // 只按文件认会把 stock.ts 的 /options 错标成 /stock/options
  const fnToFile = new Map();
  for (const m of index.matchAll(/import\s+(\w+)?\s*(?:,\s*\{([^}]+)\})?\s*from\s*'\.\/routes\/([\w-]+)\.(?:js|ts)'/g)) {
    if (m[1]) fnToFile.set(m[1], m[3]);
    for (const n of (m[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) fnToFile.set(n, m[3]);
  }
  const prefixByFile = new Map();
  for (const m of index.matchAll(/register\((\w+),\s*\{\s*prefix:\s*'([^']+)'\s*\}\)/g)) {
    const file = fnToFile.get(m[1]);
    if (file) prefixByFile.set(file, m[2].replace(/^\/api/, ''));
  }
  for (const rel of FILES) {
    const src = read(rel);
    // 子目录里的文件（routes/system/upgrade.ts）继承其顶层文件的挂载前缀
    const own = rel.replace(/^src\/server\/routes\//, '').replace(/\.ts$/, '');
    const prefix = prefixByFile.get(own) ?? prefixByFile.get(own.split('/')[0]) ?? '';
    const re = new RegExp(`app\\.(${METHODS.join('|')})\\(\\s*'([^']+)'`, 'g');
    const hits = [...src.matchAll(re)];
    hits.forEach((h, idx) => {
      const from = h.index;
      const to = idx + 1 < hits.length ? hits[idx + 1].index : src.length;
      out.push({
        file: rel,
        method: h[1].toUpperCase(),
        path: `${prefix}${h[2]}`.replace(/\/+$/, ''),
        body: src.slice(from, to),
      });
    });
  }
  return out;
}

/** handler 里的 `parse(EXPR, req.body|req.query)` */
function schemasUsed(handlerBody) {
  const re = /parse\(\s*([\s\S]{1,600}?)\s*,\s*req\.(body|query)\s*\)/g;
  const used = [];
  for (const m of handlerBody.matchAll(re)) used.push({ expr: m[1], where: m[2] });
  return used;
}

/* ---------------------------------------------------------------- 2. 文档侧：小节 → 字段 */

const DOC = read('docs/接口清单.md').split('\n');
const sections = new Map();
{
  let cur = null;
  for (const line of DOC) {
    const m = /^### `([A-Z]+) ([^`]+)`/.exec(line);
    if (m) {
      cur = { method: m[1], path: m[2], lines: [] };
      sections.set(`${m[1]} ${m[2]}`, cur);
      continue;
    }
    if (/^## /.test(line)) cur = null;
    if (cur) cur.lines.push(line);
  }
}

/**
 * 小节里"点过这个字段名"的两种写法都认：
 *  1) 反引号包起来的标识符（表格与正文都用这种）
 *  2) ```json 代码块里的对象键（不少小节只给了一个请求示例，没建表）
 * 只认第 1 种会把"文档其实写了、只是写在示例里"误报成没写 —— 那是门禁自己在造第二个真相。
 */
/**
 * 找到"文档里讲这个端点的那一段"。
 *  1) 有独立小节（`### \`POST /x\``）就用小节，**严判**：反引号点名 / 示例里的 JSON 键，
 *     并且如果那一节建了 `| 参数 | 必填 |` 表，逐行对必填性。
 *  2) 没独立小节的（多数 CRUD 走的是"一节一张表"的写法）退到**全文点名**：字段名只要在整份文档
 *     里以反引号或 JSON 键出现过就算提过。这条弱，但它正是"字段级的 docs-drift"：
 *     后端新加一个字段而文档从头到尾没提过 → 红。要升级成严判，就给那个端点建小节。
 */
const DOC_TEXT = DOC.join('\n');

function docBlockFor(method, p) {
  const sec = sections.get(`${method} ${p}`);
  if (sec) return { lines: sec.lines, strict: true };
  const needle = `\`${p}\``;
  const plain = `${method} ${p}`;
  let at = DOC.findIndex((l) => l.startsWith('|') && l.includes(needle));
  if (at < 0) at = DOC.findIndex((l) => l.includes(plain));
  if (at < 0) return null;
  return { lines: DOC.slice(at, Math.min(DOC.length, at + 14)), strict: false };
}

/** 文档是否"提到过"这个字段名 */
function mentionsField(block, field) {
  const where = block.strict ? block.lines.join('\n') : DOC_TEXT;
  if (new RegExp('`' + field + '`').test(where)) return true;
  if (new RegExp('"' + field + '"\\s*:').test(where)) return true;
  // 全文这一层是弱匹配：文档里写 `{ id, code, name, manager, active }` 这种散装字段清单时
  // 不会加反引号。放宽到整词匹配，代价是"提过但说错了必填性"抓不住 —— 那种要建小节严判。
  return !block.strict && new RegExp('\\b' + field + '\\b').test(where);
}


/** 小节里的 `| 参数 | 必填 |` 表：[名, 文档声称必填?] */
function docRequiredTable(sec) {
  const rows = [];
  const lines = sec.lines;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^\|\s*参数\s*\|\s*必填\s*\|/.test(lines[i])) continue;
    for (let j = i + 2; j < lines.length && /^\|/.test(lines[j]); j++) {
      const cells = lines[j].split('|').map((c) => c.trim());
      if (cells.length < 4) continue;
      const names = [...cells[1].matchAll(/`([A-Za-z_][A-Za-z0-9_]{1,40})`/g)].map((m) => m[1]);
      if (!names.length) continue;
      const req = cells[2].startsWith('是');
      for (const n of names) rows.push([n, req]);
    }
    break;
  }
  return rows.length ? rows : null;
}

/* ---------------------------------------------------------------- 3. 对账 */

/**
 * 已知欠账：schema 收了、文档那一节没提的字段。
 * **只许变短，且每条必须写理由**（看不见的白名单会被悄悄扩大 —— 同 SIZE_BASELINE 的规矩）。
 */
const PARAM_DOC_GAPS = {
  // 下面每条都是"这一节的文档确实没逐个点名"，不是"字段不该文档化"。
};

const fails = [];
const notes = [];
let checked = 0;
let judgedFields = 0;
const gapHits = new Set();

const code = endpointsFromCode();
let noSection = 0;
for (const ep of code) {
  // 文档路径带 `:id` 这种占位符，代码里同一个写法；挂载前缀（/api）在文档里省掉
  const key = `${ep.method} ${ep.path}`;
  const sec = sections.get(key);
  const used = schemasUsed(ep.body);
  if (!used.length) continue;
  const block = docBlockFor(ep.method, ep.path);
  if (!block) {
    noSection++;
    notes.push(`  · 无证据（文档里找不到讲 ${key} 的那一段）`);
    continue;
  }

  for (const u of used) {
    const fields = expandFields(u.expr);
    if (!fields || !fields.size) {
      notes.push(`  · 无证据（schema 展不开）：${key} 的 ${u.where} 表达式 \`${firstLine(u.expr)}\``);
      continue;
    }
    checked++;
    const table = sec ? docRequiredTable(sec) : null;
    let judgedHere = 0;

    for (const [f, req] of fields) {
      judgedHere++;
      judgedFields++;
      const gapKey = `${key} · ${f}`;
      if (!mentionsField(block, f)) {
        if (PARAM_DOC_GAPS[gapKey]) {
          gapHits.add(gapKey);
          continue;
        }
        fails.push(`${key}：schema 收了 \`${f}\`（${req ? '必填' : '可省'}），文档里从没点过这个名字`);
      }
    }
    if (table) {
      for (const [f, docReq] of table) {
        if (!fields.has(f)) {
          fails.push(`${key}：文档「参数 / 必填」表写了 \`${f}\`，schema 里没有这个字段（照文档传了也会被丢掉）`);
          continue;
        }
        judgedFields++;
        if (fields.get(f) !== docReq) {
          fails.push(
            `${key}：\`${f}\` 文档说${docReq ? '必填' : '可省'}，schema 是${fields.get(f) ? '必填' : '可省'}`,
          );
        }
      }
    }
    if (judgedHere === 0) fails.push(`${key}：这一节一个字段都没判定成功，等于没测`);
  }
}

function firstLine(s) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 48 ? `${t.slice(0, 48)}…` : t;
}

/**
 * 门禁自己不能是空转的。今天实测：22 个端点能用 `parse(...)` 定位到 schema 并展开、共 145 个字段。
 * 下限取 18（留一点余量，防止某个端点改了写法就整体红），**低于它就直接失败**并说明是扫描器瞎了 ——
 * 这条下限是被真 bug 逼出来的：第一版忘了挂 `/api` 前缀映射，判定数=0，
 * 却照样"✓ 通过"，正是 `test:dto` 当年写下的"比较空气"那一类。
 */
const MIN_CHECKED = 18;
if (checked < MIN_CHECKED) {
  fails.push(`只展开并判定成功 ${checked} 个端点的入参契约（下限 ${MIN_CHECKED}）—— 扫描器大概瞎了，这条门禁正在比较空气`);
}

for (const key of Object.keys(PARAM_DOC_GAPS)) {
  if (!gapHits.has(key)) notes.push(`  · 欠账登记 ${key} 已经不欠了，从 PARAM_DOC_GAPS 删掉`);
  if (!PARAM_DOC_GAPS[key] || PARAM_DOC_GAPS[key].length < 8) {
    fails.push(`PARAM_DOC_GAPS 的 ${key} 没有理由（或太短）—— 白名单必须说清为什么`);
  }
}

if (noSection) notes.push(`  · ${noSection} 个用 parse() 校入参的端点，文档里找不到对应那一段（上面的「无证据」）`);
if (notes.length) console.log(notes.join('\n'));
console.log(`入参契约自检：判定 ${checked} 个端点 / ${judgedFields} 个字段，登记欠账 ${gapHits.size} 条，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  console.log(`\n✗ 入参契约与文档不一致（${fails.length} 处）。`);
  console.log('  文档侧：docs/接口清单.md 对应小节把字段名用反引号点名；要登记欠账就在 PARAM_DOC_GAPS 加一行并写理由。');
  console.log('  代码侧：src/server/routes/** 的 parse(SCHEMA, req.body|query)。');
  process.exit(1);
}
console.log('✓ 已覆盖端点的入参契约与文档一致。');
