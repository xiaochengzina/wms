/**
 * DTO 契约自检 —— 把 `web/src/types.ts` 里手写的后端形状，和接口**真的返回的字段**对一次。
 *
 * 为什么需要这一层：`web/src/types.ts` 是 16 个手抄的 interface，和产生这些 JSON 的代码之间
 * 没有任何机械联系。后端改个字段名、少 select 一列，前端**不会红**——表现是那一列显示"—"，
 * 或者干脆走进 `?? 兜底` 分支，谁都不知道数据其实一直没来。本项目真撞过：
 * `ScreenData.models` 里声明了一个后端从不返回的 `brand`，界面取到 undefined 只能蒙过去
 * （见该文件里的注释）。
 *
 * 三条判据，缺一不可，都是第一版跑出来 36 条"问题"里复盘出来的：
 *
 * 1. **一个 interface 必须探它的全部生产者**，取并集再比。
 *    `Warehouse.locations` 被 `/warehouses` 判成"后端从不返回"，其实是 `/options` 才带子表；
 *    只探一个端点就会把这种"按端点分工的形状"全报成假缺陷。
 * 2. **父容器没被探到时不算违规，算无证据。**
 *    `moves.at`：那台机器恰好没有库位移动，`moves` 是空数组 —— 说"后端不返回这个字段"是瞎说。
 *    无证据的条目会打印数量，并且**每个 interface 至少要判定成功一条**，否则整体红
 *    （否则这条门禁就会悄悄退化成"比较空气"）。
 * 3. **只有"声明了、所有生产者都没给过"是硬失败。** 反过来"接口给了、前端没声明"不算错
 *    （Prisma 常返回整行，界面只挑几列是刻意的），只打印。
 *
 * 豁免必须带理由，理由为空或太短即失败 —— 看不见的白名单会被悄悄扩大。
 *
 * 运行：node scripts/dto-contract-check.mjs（已并入 npm run check）
 */
import ts from 'typescript';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTarget } from './lib/instance.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES_FILE = path.join(ROOT, 'web', 'src', 'types.ts');

/* ---------------------------------------------------------------- 静态侧：读 interface 声明 */

const program = ts.createProgram([TYPES_FILE], {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
});
const checker = program.getTypeChecker();
const sf = program.getSourceFile(TYPES_FILE);
if (!sf) throw new Error(`读不到 ${TYPES_FILE}`);

const declared = new Map();
for (const sym of checker.getExportsOfModule(checker.getSymbolAtLocation(sf))) {
  const decl = sym.declarations?.[0];
  if (!decl || !ts.isInterfaceDeclaration(decl)) continue;
  declared.set(sym.getName(), flattenType(checker.getTypeAtLocation(decl), 0));
}

function isPrimitive(t) {
  if (t.isUnionOrIntersection()) return t.types.every(isPrimitive);
  return !!(
    t.flags &
    (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral |
      ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Null | ts.TypeFlags.Undefined |
      ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void | ts.TypeFlags.Never | ts.TypeFlags.Enum)
  );
}

/** 拆掉 union（含 `| null`）与数组，拿到"对象那一层" */
function objectsOf(t, depth = 0) {
  if (depth > 6 || !t || isPrimitive(t)) return [];
  if (t.isUnionOrIntersection()) return t.types.flatMap((s) => objectsOf(s, depth + 1));
  const arr = checker.getIndexInfoOfType(t, ts.IndexKind.Number);
  if (arr) return objectsOf(arr.type, depth + 1);
  return t.getProperties().length ? [t] : [];
}

/**
 * 声明侧展平成 `{ keys, containers }`，与运行侧同一套路径写法：`a`、`a.b`，最多两层。
 * `containers` 记的是"这个路径下面还声明了子字段"，用来和运行侧真正探到的容器对齐。
 */
function flattenType(t, depth, container = '', keys = new Set(), containers = new Set()) {
  for (const cand of objectsOf(t)) {
    if (container) containers.add(container);
    for (const p of cand.getProperties()) {
      const name = p.getName();
      const full = container ? `${container}.${name}` : name;
      keys.add(full);
      if (depth >= 1) continue;
      const at = p.valueDeclaration ?? p.declarations?.[0] ?? sf;
      flattenType(checker.getTypeOfSymbolAtLocation(p, at), depth + 1, full, keys, containers);
    }
  }
  return { keys, containers };
}

/* ---------------------------------------------------------------- 运行侧：探接口真的返回什么 */

const inst = await checkTarget({ name: 'dto' });
const BASE = `${inst.base}/api`;
let cookie = '';

async function call(p, method = 'GET', body) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) cookie = kv;
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

const login = await call('/auth/login', 'POST', { username: 'admin', password: '123456' });
if (login.status !== 200) throw new Error(`登录失败（${login.status}），DTO 探针等于没跑`);

/** 先造一份备份文件，否则 /system/backups 的 files 恒空，BackupFile 这条就是空转 */
const madeBackup = await call('/system/backups/run', 'POST', {});
if (madeBackup.status !== 200) throw new Error(`探针需要先有一份备份，但 /system/backups/run 给了 ${madeBackup.status}`);

const screen = await call('/stock/screen');
if (screen.status !== 200) throw new Error(`/stock/screen 探针失败（${screen.status}）`);
const options = await call('/options');
if (options.status !== 200) throw new Error(`/options 探针失败（${options.status}）`);
const sc = screen.data;
const wh0 = sc?.warehouses?.[0];

async function firstOf(p) {
  const r = await call(p);
  return r.status === 200 ? r.data : null;
}
const serialsPage = await firstOf('/stock/serials?pageSize=8');
const serialSns = (serialsPage?.items ?? []).map((s) => s.sn).filter(Boolean);
if (!serialSns.length) throw new Error('演示数据里没有序列号，SerialItem / MachineRecord 两条探针会空转');
const inboundPage = await firstOf('/inbound?pageSize=3');
const outboundPage = await firstOf('/outbound?pageSize=3');
const productsPage = await firstOf('/products?pageSize=3');
const resolved = await call('/stock/resolve', 'POST', { sns: serialSns.slice(0, 5) });
if (resolved.status !== 200) throw new Error(`/stock/resolve 探针失败（${resolved.status}）`);

const inboundId = inboundPage?.items?.[0]?.id;
const outboundId = outboundPage?.items?.[0]?.id;
const productId = productsPage?.items?.[0]?.id;
if (!inboundId || !productId) throw new Error('演示数据里没有入库单或型号，Order / Product 两条探针会空转');

/** 探多台机器：单台的 moves / holder 是不是空，取决于那台机器走过什么，不能只挑一台 */
const machineProbes = serialSns.slice(0, 6).map((sn) => [`/stock/serial/${sn}`, (d) => d]);

/**
 * interface → 探针数组。`pick` 从响应里取出"这个形状的一个实例"。
 * 同一份 interface 的所有生产者都要列进来（判据 1）。
 */
const PROBES = {
  CurrentUser: [['/auth/me', (d) => d.user]],
  UpgradeState: [['/system/upgrade/state', (d) => d]],
  BackupFile: [['/system/backups', (d) => d.files?.[0]]],
  Product: [
    ['/products?pageSize=5', (d) => d.items?.[0]],
    [`/products/${productId}`, (d) => d],
    ['/options', (d) => d.products?.[0]],
  ],
  Partner: [
    ['/partners?pageSize=5', (d) => d.items?.[0]],
    ['/options', (d) => d.partners?.[0]],
  ],
  Warehouse: [
    ['/warehouses', (d) => d?.[0]],
    ['/options', (d) => d.warehouses?.[0]],
    ['/stock/screen', (d) => d.warehouses?.[0]],
  ],
  Location: [
    [`/warehouses/${wh0?.id}/locations`, (d) => d?.[0]],
    ['/options', (d) => d.warehouses?.[0]?.locations?.[0]],
  ],
  Order: [
    [`/inbound/${inboundId}`, (d) => d],
    ['/inbound?pageSize=3', (d) => d.items?.[0]],
    [`/outbound/${outboundId}`, (d) => d],
    ['/outbound?pageSize=3', (d) => d.items?.[0]],
  ],
  InboundLine: [
    [`/inbound/${inboundId}`, (d) => d.lines?.[0]],
    [`/outbound/${outboundId}`, (d) => d.lines?.[0]],
  ],
  SerialItem: [
    ['/stock/serials?pageSize=5', (d) => d.items?.[0]],
    ['/stock/resolve', (d) => d.items?.find((i) => i.found), { method: 'POST', body: { sns: serialSns.slice(0, 5) } }],
    ...machineProbes,
  ],
  LedgerRow: [['/stock/ledger?pageSize=5', (d) => d.items?.[0]]],
  TrendPoint: [['/stock/screen', (d) => d.trend?.[0]]],
  ScreenLocation: [['/stock/screen', (d) => d.locations?.[0]]],
  ScreenData: [['/stock/screen', (d) => d]],
  AuditRow: [['/audit?pageSize=5', (d) => d.items?.[0]]],
  Options: [['/options', (d) => d]],
  MachineRecord: machineProbes,
};

/** 这些 interface 探不到不是遗漏而是决定 —— 每条都要写理由，理由为空即失败。 */
const NOT_PROBED = {
  // 升级这一族里另外两个类型探不到，原因不一样，分开写清：
  UpgradePending: '只有真做过一次升级/回退才不是 null，临时实例里没有；它的字段由 test:upgrade 直接读 pending.json 核对',
  UpgradeInspect: '要先上传一份升级包才有响应；它的字段由接口回归那批断言逐条打到（problems/warnings/pendingMigrations 都被断言过）',
  Paged: '泛型包装层。探针取的是 items[0]，比 Paged 自己那四个键没有意义——它们由列表端点现场给出',
  // 2026-11-29 从 `timeline?: any[]` 换成具名类型时才需要登记：没有端点直接返回它，
  // 它是 `SerialItem.timeline` 的元素类型，字段仍然被 SerialItem 那条探针逐个核过
  MachineTimelineItem: '不是某个端点的响应体，而是 SerialItem.timeline 的元素类型，由 SerialItem 的探针覆盖',
  // 「修改这台机器」的响应体。探针要真改一次档案才拿得到，而这一层是只读对账（它对
  // WMS_URL 指向的正式实例也成立），为了看字段去写业务数据是反的。
  SerialEditResult: 'POST /stock/serial/:sn/edit 的响应体，探针不写业务数据所以探不到；它的字段由接口回归逐条打到（batch/changes/target.sku/target.created）',
  SerialUndoResult: 'POST /stock/serial/:sn/edit/:batch/undo 的响应体，同上；undone 与漂移 409 都由接口回归断言',
};

/**
 * 声明了、但所有生产者都真不给的字段（允许缺失），必须写清为什么。
 * 路径按 interface 内部写，如 `lines.unitPriceCents`。
 */
const ALLOW_MISSING = {};

/**
 * 运行侧展平：`keys` 是见过的字段路径，`containers` 是"确实递归进去看过子字段"的容器路径。
 * 后者是判据 2 的依据：容器是空数组或 null 时，它的子字段属于**无证据**，不是后端不给。
 */
function flattenValue(v, container = '', keys = new Set(), containers = new Set()) {
  if (Array.isArray(v)) {
    for (const item of v) flattenValue(item, container, keys, containers);
    return { keys, containers };
  }
  if (!v || typeof v !== 'object') return { keys, containers };
  if (container) containers.add(container);
  for (const [k, val] of Object.entries(v)) {
    const full = container ? `${container}.${k}` : k;
    keys.add(full);
    flattenValue(val, full, keys, containers);
  }
  return { keys, containers };
}

const problems = [];
const info = [];
let confirmedTotal = 0;
let judgedTotal = 0;
let unevidencedTotal = 0;

for (const [name, probes] of Object.entries(PROBES)) {
  const want = declared.get(name);
  if (!want) {
    problems.push(`${name}：PROBES 里有它，但 types.ts 里没有这个 interface（探针指向了不存在的类型）`);
    continue;
  }
  const got = new Set();
  const seenContainers = new Set(['']);
  let hits = 0;
  for (const [p, pick, init] of probes) {
    const r = init ? await call(p, init.method, init.body) : await call(p);
    const sample = r.status === 200 ? pick(r.data) : null;
    if (!sample || typeof sample !== 'object') {
      problems.push(`${name}：探针 ${p} 没拿到对象（HTTP ${r.status}）。比较空转就是假绿，宁可红`);
      continue;
    }
    hits++;
    const f = flattenValue(sample);
    for (const k of f.keys) got.add(k);
    for (const c of f.containers) seenContainers.add(c);
  }
  if (!hits) continue;

  const allow = ALLOW_MISSING[name] ?? {};
  let judged = 0;
  let unevidenced = 0;
  for (const k of want.keys) {
    if (got.has(k)) continue;
    const container = k.includes('.') ? k.slice(0, k.lastIndexOf('.')) : '';
    if (!want.containers.has(container) || !seenContainers.has(container)) {
      unevidenced++;
      continue;
    }
    judged++;
    if (!allow[k]) {
      problems.push(
        `${name}.${k}：types.ts 声明了它，但它所有生产端点都没给过一次。` +
          `界面读到的是 undefined，走的是兜底分支而不是报错。要么删声明，要么补字段，要么在 ALLOW_MISSING 写清理由`,
      );
    }
  }
  for (const k of want.keys) if (allow[k] && got.has(k)) problems.push(`${name}.${k} 在 ALLOW_MISSING 里豁免了，但接口其实给了 —— 删掉这条豁免`);

  // 空转守卫：探针拿到了对象却既没证实任何一条声明、也没判定任何一条缺失，
  // 说明 pick 取到的根本不是这个形状（比如端点改了包装），比较是在比空气。
  const confirmed = [...want.keys].filter((k) => got.has(k)).length;
  if (!confirmed && !judged) {
    problems.push(`${name}：探针拿到了对象，却没有一个声明字段被证实、也没有一条被判定 —— 这个比较等于没跑`);
  }
  confirmedTotal += confirmed;
  judgedTotal += judged;
  unevidencedTotal += unevidenced;
  console.log(`     ${name}：证实 ${confirmed} 条 / 判定缺失 ${judged} 条 / 无证据跳过 ${unevidenced} 条`);
  if (unevidenced) info.push(`${name}：${unevidenced} 个嵌套字段无证据（父容器是空数组或 null），已跳过而不是当成通过`);

  const extra = [...got].filter((k) => !want.keys.has(k) && !k.includes('.'));
  if (extra.length) info.push(`${name}：接口还返回了未声明的 ${extra.length} 个字段（界面没用到，不算错）：${extra.slice(0, 6).join('、')}`);
}

/* ---------------------------------------------------------------- 覆盖面：不许有没被比的 interface */

for (const name of declared.keys()) {
  if (PROBES[name]) continue;
  const reason = NOT_PROBED[name];
  if (!reason) problems.push(`${name}：types.ts 导出了它，却既没进 PROBES 也没进 NOT_PROBED —— 这条比较等于漏了一个类型`);
}
for (const [name, reason] of Object.entries(NOT_PROBED)) {
  if (PROBES[name]) problems.push(`${name} 同时在 NOT_PROBED 和 PROBES 里，去掉一个`);
  if (!reason || reason.trim().length < 8) problems.push(`NOT_PROBED.${name} 的理由太短或为空：豁免必须写清为什么`);
}
for (const [name, fields] of Object.entries(ALLOW_MISSING)) {
  if (!declared.has(name)) {
    problems.push(`ALLOW_MISSING.${name}：types.ts 里没有这个 interface，整段豁免该删`);
    continue;
  }
  for (const [k, reason] of Object.entries(fields)) {
    if (!declared.get(name).keys.has(k)) problems.push(`ALLOW_MISSING.${name}.${k}：types.ts 里没有这个字段，豁免条目该删`);
    if (!reason || reason.trim().length < 8) problems.push(`ALLOW_MISSING.${name}.${k} 的理由太短或为空`);
  }
}

await inst.stop();

for (const line of info) console.log(`  · ${line}`);
if (problems.length) {
  console.log(`\n✗ DTO 契约自检：${problems.length} 个问题`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log(
  `\n✓ DTO 契约自检通过（${Object.keys(PROBES).length} 个 interface：证实 ${confirmedTotal} 条声明字段确实被返回、` +
    `判定缺失 ${judgedTotal} 条、无证据跳过 ${unevidencedTotal} 条；` +
    `豁免 ${Object.values(ALLOW_MISSING).reduce((a, o) => a + Object.keys(o).length, 0)} 条均带理由）`,
);
