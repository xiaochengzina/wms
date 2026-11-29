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
 * 1. **只查两侧都有证据的端点**：文档有 `### \`METHOD /path\`` 独立小节（或至少在文档里被提到过），
 *    且代码里的入参来源能抽出来 —— 请求体走 `parse(SCHEMA, req.body)`，
 *    查询参数走 `listQuery(req)` 之后**实际读了哪几个键**（GET 侧没有 zod，键的读取处就是契约）。
 *    抽不出来的打印成「无证据」，不假装通过。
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

/**
 * 每个注册点：方法、**挂载前缀算过的文档路径**、handler 正文。
 *
 * 按"路由函数"而不是按文件认前缀：`routes/stock.ts` 一个文件导出两个函数
 * （`stockRoutes` 挂 `/api/stock`、`optionRoutes` 挂 `/api`），只按文件认会把 `/options`
 * 错标成 `/stock/options`，还会让 `/serials` 这类端点丢掉 `/stock` 前缀 —— 文档里就找不到那一段了。
 * 这个坑 `docs-drift` 早就踩过并写进了注释，我这里是第二次踩。
 */
function endpointsFromCode() {
  const out = [];
  const index = read('src/server/index.ts');
  const fnToFile = new Map();
  for (const m of index.matchAll(/import\s+(\w+)?\s*(?:,\s*\{([^}]+)\})?\s*from\s*'\.\/routes\/([\w-]+)\.(?:js|ts)'/g)) {
    if (m[1]) fnToFile.set(m[1], m[3]);
    for (const n of (m[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) fnToFile.set(n, m[3]);
  }

  const regRe = new RegExp(`app\\.(${METHODS.join('|')})\\(\\s*'([^']+)'`, 'g');
  for (const m of index.matchAll(/register\((\w+),\s*\{\s*prefix:\s*'([^']+)'\s*\}\)/g)) {
    const file = fnToFile.get(m[1]);
    if (!file) continue;
    const rel = `src/server/routes/${file}.ts`;
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    const prefix = m[2].replace(/^\/api/, '');
    const src = read(rel);
    const at = src.search(new RegExp(`(export\\s+default\\s+)?(async\\s+)?function\\s+${m[1]}\\b`));
    if (at < 0) continue;
    const rest = src.slice(at + 1);
    const nextDef = rest.search(/\nexport\s+(default\s+)?(async\s+)?function\s+\w+/);
    const fnBody = nextDef < 0 ? rest : rest.slice(0, nextDef);
    const hits = [...fnBody.matchAll(regRe)];
    hits.forEach((h, idx) => {
      const to = idx + 1 < hits.length ? hits[idx + 1].index : fnBody.length;
      out.push({
        file: rel,
        method: h[1].toUpperCase(),
        path: `${prefix}${h[2]}`.replace(/\/+$/, ''),
        body: fnBody.slice(h.index, to),
      });
    });
  }

  // index.ts 里直接注册的两个顶层端点（路径写的是全 /api/...，文档里省掉 /api）
  const topHits = [...index.matchAll(regRe)];
  topHits.forEach((h, idx) => {
    if (!h[2].startsWith('/api/')) return;
    const to = idx + 1 < topHits.length ? topHits[idx + 1].index : index.length;
    out.push({
      file: 'src/server/index.ts',
      method: h[1].toUpperCase(),
      path: h[2].replace(/^\/api/, '').replace(/\/+$/, ''),
      body: index.slice(h.index, to),
    });
  });
  return out;
}

/** handler 里的 `parse(EXPR, req.body|req.query|袋子变量)` */
function schemasUsed(handlerBody) {
  const re = /parse\(\s*([\s\S]{1,600}?)\s*,\s*(req\.body|req\.query|\w+)\s*\)/g;
  const used = [];
  for (const m of handlerBody.matchAll(re)) used.push({ expr: m[1], where: m[2] === 'req.body' ? 'body' : m[2] });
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
  // 一个端点在文档里可能被提到**好几次**（§八 的表格行、§九 的字段清单、某节的正文）。
  // 只取第一次出现的那个位置当"讲它的那一段"会误判：`POST /users` 的字段写在后面一节里，
  // 于是必填字段明明登记过却报"没点名"。所以把所有提到的位置都算进来。
  const needle = `\`${p}\``;
  const plain = `${method} ${p}`;
  const at = [];
  DOC.forEach((l, i) => {
    if ((l.startsWith('|') && l.includes(needle)) || l.includes(plain) || (l.includes(needle) && l.includes('`' + method + ' '))) at.push(i);
  });
  if (!at.length) return null;
  const out = [];
  const seen = new Set();
  for (const start0 of at) {
    let s0 = start0;
    while (s0 > 0 && !/^## /.test(DOC[s0])) s0--;
    let e0 = start0 + 1;
    while (e0 < DOC.length && !/^## /.test(DOC[e0])) e0++;
    // 以"提及它的那一行"为中心开窗，而不是从节首数 240 行：
    // 从节首数会漏掉长节里靠后的字段清单（`POST /users` 那行在节首之后 257 行，就被截掉过）
    const from = Math.max(s0, start0 - 80);
    const to = Math.min(e0, start0 + 120);
    for (let i = from; i < to; i++) {
      if (seen.has(i)) continue;
      seen.add(i);
      out.push(DOC[i]);
    }
  }
  return { lines: out, strict: false };
}

/** 文档是否"提到过"这个字段名 */
function mentionsField(block, field) {
  const where = block.strict ? block.lines.join('\n') : DOC_TEXT;
  // 三种写法都认：反引号点名（可带可选标记 `warehouseId?`）、示例里的 JSON 键、正文里的 `参数=值`
  if (new RegExp('`' + field + '\\??`').test(where)) return true;
  if (new RegExp('"' + field + '"\\s*:').test(where)) return true;
  if (new RegExp('`?' + field + '\\??`?\\s*=').test(where)) return true;
  // 全文这一层是弱匹配：文档里写 `{ id, code, name, manager, active }` 这种散装字段清单时
  // 不会加反引号。放宽到整词匹配，代价是"提过但说错了必填性"抓不住 —— 那种要建小节严判。
  return !block.strict && new RegExp('\\b' + field + '\\b').test(where);
}


/* ---------------------------------------------------------------- 2.5 查询参数这一侧 */

/**
 * GET 的查询参数**没有 zod**：`listQuery(req)` 把整包 `req.query` 原样返回成
 * `Record<string, string>`（只统一"重复了"和"不是字符串"两种），所以"这个端点收哪些筛选参数"
 * 的真相只存在于 handler 读了袋子里的哪几个键。
 *
 * 于是这里反向抽：**读了哪些 `q.xxx`，那些就是它支持的筛选参数**。
 * 两种常见写法都跟：解构 `const { status } = listQuery(req)`，以及把整包递给单层 helper
 * （`buildListWhere(q)` —— 字段其实读在 helper 里，不跟就会把每个筛选项都误报成"文档写了代码不读"）。
 * helper 里再调 helper 就不追了（追进去要建调用图），那种端点会打印成「无证据」。
 */
// 这些助手只搬运/标准化参数，不决定"这个端点收哪些筛选"；
// 真正的字段来源已经由 listQuery 的读取处与 parse(SCHEMA, 袋子) 覆盖
const HTTP_HELPERS = new Set(["parse", "paged", "pageParams", "listQuery", "toDate", "badRequest", "notFound", "conflict", "Number", "String"]);

/**
 * 函数表扫整个 `src/server`，不只 routes。
 * 这不是宽泛：只扫 routes 时 `pageParams(q)`（定义在 `lib/http.ts`）会被判成"追不进去"，
 * 而每个列表端点都调它 —— 于是 6 个最该管的端点（`/inbound` `/outbound` `/partners`
 * `/products` `/stocktakes` `/audit`）全部退化成无证据。第一版就是这么漏的，"下限"抓到过一次，
 * 但这次是**静默漏**（判定数仍然达标），所以这里把范围放开而不是靠数字兜。
 * 同名函数取先出现的那个（够用：本仓库 helper 不重名；真重名了读到的字段只会多不会少）。
 */
const fnFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel);
    else if (e.name.endsWith('.ts')) fnFiles.push(rel);
  }
})('src/server');

const fnBodies = new Map();
for (const rel of fnFiles) {
  const src = read(rel);
  for (const m of src.matchAll(/(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)\s*(?::[^{]{0,160})?\{([\s\S]{0,12000}?)\n\}/g)) {
    if (!fnBodies.has(m[1])) fnBodies.set(m[1], { params: m[2], body: m[3], file: rel });
  }
}

function queryFieldsFor(handlerBody) {
  const fields = new Set();
  const bags = new Set();
  const misses = [];
  let unresolved = false;

  for (const m of handlerBody.matchAll(/(?:const|let)\s+(\w+)\s*=\s*listQuery\(\s*req\s*\)/g)) bags.add(m[1]);
  for (const m of handlerBody.matchAll(/listQuery\(\s*req\s*\)\s*\.(\w+)/g)) fields.add(m[1]);
  for (const b of bags) {
    for (const m of handlerBody.matchAll(new RegExp(`\\b${b}\\s*\\.\\s*(\\w+)`, 'g'))) fields.add(m[1]);
    for (const m of handlerBody.matchAll(new RegExp(`(?:const|let)\\s*\\{([^}]+)\\}\\s*=\\s*${b}\\b`, 'g'))) {
      for (const n of m[1].split(',')) {
        const name = n.split(':').pop().trim();
        if (name) fields.add(name);
      }
    }
    // 整包递给 helper：字段读在 helper 里面，只追一层
    for (const m of handlerBody.matchAll(new RegExp(`\\b(\\w+)\\(\\s*(?:[^()]*,\\s*)?${b}\\s*[,)]`, 'g'))) {
      if (HTTP_HELPERS.has(m[1])) continue;   // 这些是取数助手，不读筛选字段
      const fn = fnBodies.get(m[1]);
      if (!fn) {
        unresolved = true;
        misses.push(m[1]);
        continue;
      }
      const argName = (() => {
        const ps = fn.params.split(',').map((p) => p.trim().split(/[:?\s=]/)[0]).filter(Boolean);
        // 找出调用处对应的那个形参名：按位置对齐，取 handler 里该实参所在的序号
        const before = m[0].slice(0, m[0].indexOf(b)).split(',').length - 1;
        return ps[ps.length === 1 ? 0 : before] ?? ps[0];
      })();
      if (!argName) {
        unresolved = true;
        continue;
      }
      followBag(fn, argName, fields, misses, 1);
    }
  }
  return { fields, bags, unresolved, misses };
}

/**
 * 跟着"整包递给 helper"这条链读字段，最深 3 层。
 * 为什么要两层以上：`GET /history/moves` 的 handler 只调 `queryMoveBatches(q)`，
 * 而字段真正读在 `queryMoveBatches` 里再调的 `buildMoveFilter(q)` —— 只追一层就会把
 * 这个端点判成"没抽到字段"。**追不到的（misses）必须报出来，不许静默当"没有入参"。**
 */
function followBag(fn, argName, fields, misses, depth) {
  for (const r of fn.body.matchAll(new RegExp(`\\b${argName}\\s*\\.\\s*(\\w+)`, 'g'))) fields.add(r[1]);
  if (depth >= 3) return;
  for (const m of fn.body.matchAll(new RegExp(`\\b(\\w+)\\(\\s*(?:[^()]*,\\s*)?${argName}\\s*[,)]`, 'g'))) {
    if (HTTP_HELPERS.has(m[1])) continue;
    const sub = fnBodies.get(m[1]);
    if (!sub) {
      misses.push(m[1]);
      continue;
    }
    const ps = sub.params
      .split(',')
      .map((p) => p.trim().split(/[:?\s=]/)[0])
      .filter(Boolean);
    const pos = m[0].slice(0, m[0].indexOf(argName)).split(',').length - 1;
    const na = ps.length === 1 ? ps[0] : (ps[pos] ?? ps[0]);
    if (na) followBag(sub, na, fields, misses, depth + 1);
  }
}

/** `| 参数 | 说明 |` 这种没有必填列的表也认（只用于反向判据，不比必填性） */
function docParamRows(sec) {
  const rows = [];
  const lines = sec?.lines ?? [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^\|\s*参数\s*\|/.test(lines[i])) continue;
    const hasRequired = /\|\s*必填\s*\|/.test(lines[i]);
    const cells = (row) => row.split('|').map((c) => c.trim());
    const reqCol = hasRequired ? 2 : -1;
    for (let j = i + 2; j < lines.length && /^\|/.test(lines[j]); j++) {
      const c = cells(lines[j]);
      if (c.length < 3) continue;
      const names = [...c[1].matchAll(/`([A-Za-z_][A-Za-z0-9_]{1,40})`/g)].map((m) => m[1]);
      for (const n of names) rows.push({ name: n, required: reqCol > 0 ? c[reqCol]?.startsWith('是') : null });
    }
    break;
  }
  return rows;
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
/** 分页两参数由 `pageParams` 统一取，几乎每个列表端点都收，不算"这个端点特有的筛选" */
const ALWAYS_ACCEPTED = new Set(['page', 'pageSize']);

let noSection = 0;
for (const ep of code) {
  // 文档路径带 `:id` 这种占位符，代码里同一个写法；挂载前缀（/api）在文档里省掉
  const key = `${ep.method} ${ep.path}`;
  const sec = sections.get(key);
  /**
   * 注册行可能把 handler 交给**具名函数**（`app.get('/serials', {...}, serialsHandler)`，
   * 函数住在 `routes/stock/query.ts`）。这时切片里一个字段都看不见 —— 第一版就是这样把
   * `/stock/serials`、`/ledger` 这些主力端点**静默漏掉**的（它没进判定，也没报无证据）。
   * 所以先把具名 handler 的正文接上来。
   */
  let handlerBody = ep.body;
  const firstStmt = ep.body.slice(0, ep.body.indexOf(';') + 1 || ep.body.length);
  const named = /\(\s*'[^']+'(?:\s*,\s*\{[^{}]*\})?\s*,\s*(\w+)\s*\)\s*;?\s*$/.exec(firstStmt.trim());
  if (named) {
    const fn = fnBodies.get(named[1]);
    if (fn) handlerBody = `${ep.body}\n${fn.body}`;
    else notes.push(`  · 无证据（${key} 的 handler \`${named[1]}\` 找不到定义）`);
  }

  const used = schemasUsed(handlerBody);
  const q = queryFieldsFor(handlerBody);

  const bodyMaps = [];
  for (const u of used) {
    const fields = expandFields(u.expr);
    if (!fields || !fields.size) {
      notes.push(`  · 无证据（schema 展不开）：${key} 的 ${u.where} 表达式 \`${firstLine(u.expr)}\``);
      continue;
    }
    // `parse(SCHEMA, req.body)` 是请求体；`parse(SCHEMA, q)`（q = listQuery(req)）是查询参数，
    // 这类端点其实也有 zod 契约（/history 就是），不分开判就会把查询字段当成"文档没写的 body 字段"
    if (u.where === 'body') bodyMaps.push(fields);
    else if (u.where === 'query' || q.bags.has(u.where)) for (const f of fields.keys()) q.fields.add(f);
    else notes.push(`  · 无证据（${key} 的 parse 目标 \`${u.where}\` 既不是请求体也不是查询袋子）`);
  }


  if (!bodyMaps.length && !q.fields.size) {
    // 有袋子却一个字段都没抽出来 = 抽取器没看见，不是"这个端点没有入参"。
    // 让它静默退出判定就等于把漏测藏进通过里 —— 必须报出来。
    if (q.bags.size) notes.push(`  · 无证据（${key} 取了 listQuery 的袋子，但一个筛选字段都没抽出来）`);
    continue;
  }

  const block = docBlockFor(ep.method, ep.path);
  if (!block) {
    noSection++;
    notes.push(`  · 无证据（文档里找不到讲 ${key} 的那一段）`);
    continue;
  }
  checked++;
  // 弱层加严一档：**必填字段必须在讲这个端点的那一段里点名**，不是"全文随便哪儿出现过"。
  // 为什么不建 13 张小表：必填性只有在"真有必填参数"的地方会咬人，
  // 而那 13 处的字段名本来就该出现在它自己的行/段里 —— 缺了就是文档没写清。
  if (!block.strict) {
    const required = [...new Set(bodyMaps.flatMap((m) => [...m].filter(([, r]) => r).map(([k]) => k)))];
    for (const f of required) {
      judgedFields++;
      const inBlock = mentionsField({ ...block, strict: true }, f);
      if (!inBlock) {
        if (PARAM_DOC_GAPS[`${key} · ${f}(必填)`]) gapHits.add(`${key} · ${f}(必填)`);
        else fails.push(`${key}：\`${f}\` 是必填参数，但讲这个端点的那一段里没点名它（全文别处出现过不算）`);
      }
    }
  }
  if (q.unresolved) notes.push(`  · ${key} 的查询参数传进了追不进去的函数：${[...new Set(q.misses)].join(", ")}`);

  const accepted = new Set([...q.fields]);
  for (const m of bodyMaps) for (const f of m.keys()) accepted.add(f);

  let judgedHere = 0;
  const complain = (f, req, from) => {
    judgedHere++;
    judgedFields++;
    const gapKey = `${key} · ${f}`;
    if (mentionsField(block, f)) return;
    if (PARAM_DOC_GAPS[gapKey]) {
      gapHits.add(gapKey);
      return;
    }
    fails.push(`${key}：${from} \`${f}\`（${req === null ? '未知必填性' : req ? '必填' : '可省'}），文档里从没点过这个名字`);
  };
  for (const m of bodyMaps) for (const [f, req] of m) complain(f, req, 'schema 收了');
  for (const f of q.fields) complain(f, null, 'handler 读了查询参数');

  // 反向：文档那张表里写了的参数，代码必须真的读它 —— 否则调用方以为能筛，实际被静默丢掉
  for (const r of docParamRows(sec)) {
    if (ALWAYS_ACCEPTED.has(r.name)) continue;
    if (!accepted.has(r.name)) {
      fails.push(`${key}：文档的参数表写了 \`${r.name}\`，但代码既没在 schema 里收它、也没读它（照文档传了不会有任何效果）`);
      continue;
    }
    judgedFields++;
    if (r.required === null) continue;
    const inBody = bodyMaps.some((m) => m.has(r.name));
    if (inBody) {
      const req = bodyMaps.find((m) => m.has(r.name)).get(r.name);
      if (req !== r.required) {
        fails.push(`${key}：\`${r.name}\` 文档说${r.required ? '必填' : '可省'}，schema 是${req ? '必填' : '可省'}`);
      }
    } else if (r.required) {
      fails.push(`${key}：\`${r.name}\` 是查询参数，代码里读它但没设默认/校验 —— 文档却写「必填」，请确认哪边对`);
    }
  }
  if (judgedHere === 0) fails.push(`${key}：这一段一个字段都没判定成功，等于没测`);
}

function firstLine(s) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 48 ? `${t.slice(0, 48)}…` : t;
}

/**
 * 门禁自己不能是空转的。今天实测：**42 个端点 / 251 个字段**（22 个走 `parse()` 的请求体 +
 * 20 个走 `listQuery` 的查询参数）。下限取 36，**低于它就直接失败**并说明是扫描器瞎了 ——
 * 这条下限不是设想出来的，是被三次真 bug 逼出来的：
 *   1) 第一版忘了挂挂载前缀 → 判定数 0，脚本却照样"✓ 通过"；
 *   2) 只按文件认前缀，`stock.ts` 两个函数撞在一起 → `/serials`、`/ledger` 这些主力端点**静默漏掉**；
 *   3) `app.get('/serials', {...}, serialsHandler)` 的 handler 是住在子文件里的具名函数，
 *      切片看不见任何字段 → 同样静默漏。
 * 2、3 两次连"无证据"都没报，所以这里除了下限，还把"有袋子却抽不到字段"强制打印出来。
 */
const MIN_CHECKED = 36;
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
