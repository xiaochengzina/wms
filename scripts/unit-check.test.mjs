/**
 * 纯函数单元测试 —— 用 Node 自带的 test runner，**零依赖**。
 *
 * 为什么单独一层：项目原有的自检全是黑盒端到端（起临时实例 + 打真 HTTP）。
 * 那些"非零即一"的边界——空显卡算不算核显、`I7-1365U` 和 `i7-1365U` 是不是同一个型号、
 * 备注前缀到底剥没剥干净——只能靠端到端撞运气，一旦漏撞就是**静默的错误数据**：
 * 配置串少一段导致台账对不上、specKey 算歪导致同一配置裂成两个型号。
 * 这些函数没有 IO（升级包那几组只写临时目录），秒级就能跑完，没有理由只活在注释里。
 *
 * 运行：npm run test:unit（已并入 npm run check）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { specLine } from '../src/shared/spec.ts';
import { specKeyOf } from '../src/server/lib/sku.ts';
import { handlerFromRemark, orderHandler } from '../src/shared/remark.ts';
import { yuanToCents, hasPermission, LIMITS, PAGINATION, BIZ_TYPE_LABELS } from '../src/shared/constants.ts';
import { RESPEC_LEG_BIZ_TYPES, SERIAL_EDIT_FIELDS, SERIAL_EDIT_LABELS, SERIAL_SPEC_FIELDS, serialEditFieldKind } from '../src/shared/serial-edit.ts';
import { heatColor, heatRange, HEAT_LEGEND } from '../web/src/utils.ts';

// ---------------------------------------------------------------- 配置一行
test('specLine：显卡留空必须显示「核显」，不能整段省略', () => {
  // 这是这条规矩存在的全部理由：手拼会写成 `i7 · 16G/512G`，
  // 于是"无独显"和"忘了填显卡"在台账上长得一样
  assert.equal(specLine({ cpu: 'i7-1365U', gpu: null, ram: '16G', disk: '512G' }), 'i7-1365U · 核显 · 16G/512G');
  assert.equal(specLine({ cpu: 'i7-1365U', gpu: '', ram: '16G', disk: '512G' }), 'i7-1365U · 核显 · 16G/512G');
});

test('specLine：CPU 缺失时不会冒出多余的分隔符', () => {
  assert.equal(specLine({ cpu: null, gpu: 'RTX4060', ram: '16G', disk: '1T' }), 'RTX4060 · 16G/1T');
  assert.equal(specLine({ cpu: null, gpu: null, ram: null, disk: null }), '核显');
  assert.equal(specLine(null), '');
  assert.equal(specLine(), '');
});

test('specLine：内存或硬盘缺一半时不出现悬空的斜杠', () => {
  assert.equal(specLine({ cpu: 'M3', gpu: '核显', ram: '16G', disk: null }), 'M3 · 核显 · 16G');
  assert.equal(specLine({ cpu: 'M3', gpu: '核显', ram: null, disk: '512G' }), 'M3 · 核显 · 512G');
});

// ---------------------------------------------------------------- specKey
test('specKeyOf：大小写与多余空白不算两个型号', () => {
  const a = specKeyOf({ model: 'ThinkPad X1', cpu: 'i7-1365U', gpu: null, ram: '16G', disk: '512G' });
  const b = specKeyOf({ model: '  thinkpad  x1 ', cpu: ' I7-1365U ', gpu: '  ', ram: '16G', disk: '512G' });
  assert.equal(a, b, '同一配置的写法差异必须归一，否则并发入库会裂号');
});

test('specKeyOf：空显卡 ≠ 有显卡（留空显卡=核显，是另一个配置）', () => {
  const noGpu = specKeyOf({ model: 'X1', cpu: 'i7', gpu: null, ram: '16G', disk: '512G' });
  const withGpu = specKeyOf({ model: 'X1', cpu: 'i7', gpu: 'RTX4060', ram: '16G', disk: '512G' });
  assert.notEqual(noGpu, withGpu);
});

test('specKeyOf：型号相同但任一配置项不同就是不同键', () => {
  const base = specKeyOf({ model: 'X1', cpu: 'i5', gpu: null, ram: '16G', disk: '512G' });
  assert.notEqual(base, specKeyOf({ model: 'X1', cpu: 'i7', gpu: null, ram: '16G', disk: '512G' }));
  assert.notEqual(base, specKeyOf({ model: 'X1', cpu: 'i5', gpu: null, ram: '32G', disk: '512G' }));
  assert.notEqual(base, specKeyOf({ model: 'X1', cpu: 'i5', gpu: null, ram: '16G', disk: '1T' }));
});

// ---------------------------------------------------------------- 入库人
test('handlerFromRemark：全角和半角分号都要剥干净', () => {
  assert.deepEqual(handlerFromRemark('入库人：张三；今天到货'), { handler: '张三', remark: '今天到货' });
  assert.deepEqual(handlerFromRemark('入库人：李四;补充说明'), { handler: '李四', remark: '补充说明' });
});

test('handlerFromRemark：没有前缀时原样返回，不许误吞正文', () => {
  assert.deepEqual(handlerFromRemark('今天到货 5 台'), { handler: null, remark: '今天到货 5 台' });
  assert.deepEqual(handlerFromRemark(null), { handler: null, remark: null });
  assert.deepEqual(handlerFromRemark(''), { handler: null, remark: null });
});

test('handlerFromRemark：只有前缀没有正文时，备注归 null 而不是空串', () => {
  const r = handlerFromRemark('入库人：张三；');
  assert.equal(r.handler, '张三');
  assert.equal(r.remark, null, '空串和 null 在界面上是两种状态，必须统一成 null');
});

test('orderHandler：三级取法的优先级（列 > extra > 备注前缀）', () => {
  assert.equal(orderHandler({ handler: '列里的人', extra: '{"handler":"JSON 里的人"}', remark: '入库人：备注里的人' }), '列里的人');
  assert.equal(orderHandler({ handler: null, extra: '{"handler":"JSON 里的人"}', remark: '入库人：备注里的人' }), 'JSON 里的人');
  assert.equal(orderHandler({ handler: null, extra: null, remark: '入库人：备注里的人' }), '备注里的人');
});

test('orderHandler：extra 是坏 JSON 时不能抛，要退到备注', () => {
  // 这一条对应本轮修过的实际故障：`JSON.parse` 没包 try 的地方，脏 extra 会让读接口 500
  assert.equal(orderHandler({ handler: null, extra: '{坏掉的 JSON', remark: '入库人：王五；正常备注' }), '王五');
  assert.equal(orderHandler({ handler: '   ', extra: '{"handler":"  "}', remark: '入库人：赵六' }), '赵六', '只有空白的字段不算有值');
});

// ---------------------------------------------------------------- 金额
test('yuanToCents：元→分四舍五入到整数分', () => {
  assert.equal(yuanToCents('1234.56'), 123456);
  assert.equal(yuanToCents(1234.567), 123457);
  assert.equal(yuanToCents('0'), 0);
});

test('yuanToCents：脏输入归零而不是产出 NaN', () => {
  // NaN 进了 Int 列就是一次 500 或者更糟——静默写坏一条成本记录
  assert.equal(yuanToCents('abc'), 0);
  assert.equal(yuanToCents(null), 0);
  assert.equal(yuanToCents(undefined), 0);
  assert.equal(yuanToCents(Number.NaN), 0);
  assert.equal(yuanToCents('1e999'), 0);
});

// ---------------------------------------------------------------- 权限
test('hasPermission：未知角色一律拒绝，不能默认放行', () => {
  assert.equal(hasPermission('NOPE', 'stock:read'), false);
  assert.equal(hasPermission(undefined, 'stock:read'), false);
  assert.equal(hasPermission(null, 'stock:read'), false);
});

test('hasPermission：本轮拆出来的两档真的分开了', () => {
  // 销售能开单、能确认，但不能撤销已确认单，也不能报废/调拨
  assert.equal(hasPermission('SALES', 'outbound:write'), true);
  assert.equal(hasPermission('SALES', 'order:cancel'), false);
  assert.equal(hasPermission('SALES', 'stock:adjust'), false);
  // 仓管可以撤销（TA 才是发现扫错码的人）
  assert.equal(hasPermission('WAREHOUSE', 'order:cancel'), true);
  // 主管除用户管理外全有
  assert.equal(hasPermission('MANAGER', 'order:cancel'), true);
  assert.equal(hasPermission('MANAGER', 'user:write'), false);
  assert.equal(hasPermission('ADMIN', 'user:write'), true);
});

// ---------------------------------------------------------------- 限额唯一出处
test('LIMITS 与 PAGINATION 之间不能互相矛盾', () => {
  // 界面给的 pageSize 选项若超过后端上界，就是"界面放行、后端 400"那个经典形状
  for (const n of PAGINATION.pageSizes) {
    assert.ok(n <= LIMITS.pageSizeMax, `PAGINATION.pageSizes 里的 ${n} 超过了 LIMITS.pageSizeMax`);
  }
  assert.ok(LIMITS.serialResolve >= Math.max(...PAGINATION.pageSizes));
});

// ---------------------------------------------------------------- 库位热度色阶
// 巨页拆分时把 heatColor 从 `HEAT_LEVELS[i]` 改成逐档具名返回（为了让
// noUncheckedIndexedAccess 认它返回颜色而不是 undefined）。改法看着等价，
// 但"档位边界"正是最容易在等价改写里挪一位的东西 —— 而色阶错了不报错，
// 只是"颜色越深机器越多"这条编码悄悄失效。所以把旧公式钉在这里。
test('heatColor：档位边界固定（六档具名色，边界由 floor(ratio*5) 决定）', () => {
  // 巨页拆分时把 `HEAT_LEVELS[i]` 改成逐档具名返回。改法看着等价，但"档位边界"正是
  // 最容易在等价改写里挪一位的东西，而色阶错了不报错，只是"颜色越深机器越多"失效。
  // 边界写死在这里：min..max 五等分，第 0 档给 0 台以外的下界留空。
  const r = { min: 1, max: 11 }; // ratio = (qty-1)/10，五等分后每档跨 2 台
  const tiers = [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5]; // qty = 1..11 应落的档位
  tiers.forEach((tier, i) => {
    const qty = i + 1;
    const c = heatColor(qty, r);
    assert.ok(c, `qty=${qty} 取到 undefined（色阶在渲染路径上，undefined 就是白屏）`);
    assert.equal(c.bg, HEAT_LEGEND[tier - 1].bg, `qty=${qty} 应落 L${tier}`);
  });
  assert.equal(heatColor(0, r).bg, '#f5faff', '0 台必须是空档色');
});

test('heatColor：任何输入都不许返回 undefined（旧公式在 qty 落到 min 之外时会取下标 -19）', () => {
  // 三个调用点都用"同一批库位自己算的 range"，所以现实中不会越界；
  // 但越界的旧行为是返回 undefined，而调用处直接 `st.bg` —— 那是白屏，不是报错。
  const cases = [[1, { min: 5, max: 6 }], [100, { min: 1, max: 2 }], [-3, { min: 0, max: 0 }], [7, { min: 7, max: 7 }]];
  for (const [qty, range] of cases) {
    const c = heatColor(qty, range);
    assert.ok(c && typeof c.bg === 'string' && c.bg.startsWith('#'), `qty=${qty} range=${JSON.stringify(range)} 取到 ${JSON.stringify(c)}`);
  }
});

test('heatRange：0 台不参与归一，否则一个空库位就把整批压到最浅', () => {
  assert.deepEqual(heatRange([0, 3, 7]), { min: 3, max: 7 });
  assert.deepEqual(heatRange([]), { min: 0, max: 0 });
  assert.deepEqual(heatRange([0, 0]), { min: 0, max: 0 });
});

// ---------------------------------------------------------------- 迁移产物抽取（db:baseline 的判据）
const ARTIFACTS = await import('../src/shared/migration-artifacts.ts');

test('expectedArtifacts：RedefineTables 的中间表名不算产物（这正是 db:baseline 拒绝真库的原因）', () => {
  const sql = [
    'CREATE TABLE "new_Product" ("id" TEXT NOT NULL PRIMARY KEY, "specKey" TEXT);',
    'INSERT INTO "new_Product" ("id","specKey") SELECT "id","specKey" FROM "Product";',
    'DROP TABLE "Product";',
    'ALTER TABLE "new_Product" RENAME TO "Product";',
    'CREATE UNIQUE INDEX "Product_specKey_key" ON "Product"("specKey");',
  ].join('\n');
  const a = ARTIFACTS.expectedArtifacts(sql);
  assert.deepEqual(a.tables, ['Product'], '要的是改名后的 Product，不是 new_Product');
  assert.deepEqual(a.indexes, ['Product_specKey_key']);
  assert.equal(a.tables.includes('new_Product'), false);
});

test('expectedArtifacts：改名之后再加的列，要挂在最终表名上', () => {
  const sql = 'CREATE TABLE "new_Order" ("id" TEXT);\nALTER TABLE "new_Order" RENAME TO "Order";\nALTER TABLE "Order" ADD COLUMN "bookedAt" DATETIME;\n';
  const a = ARTIFACTS.expectedArtifacts(sql);
  assert.deepEqual(a.tables, ['Order']);
  assert.deepEqual(a.columns, [{ table: 'Order', column: 'bookedAt' }]);
  // 老写法会把这条记成 Order.bookedAt 与 new_Order.bookedAt 两条 —— 前者查得到、后者永远查不到，
  // 于是"这条迁移跑过了"的判定变成永远为否
  assert.equal(a.columns.filter((c) => c.table === 'new_Order').length, 0);
});

test('expectedArtifacts：本仓库真实的 9 条迁移里，一个中间表名都不该出现', () => {
  // 这条就是今天发现的 bug 的回归网：`db:baseline` 在本机正式库上把 4 张 RedefineTables
  // 的中间表当成"应该存在的表"，于是判"不是干净前缀"而拒绝 —— 预检给的那句补救是跑不通的。
  const dir = path.join(process.cwd(), 'prisma', 'migrations');
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.ok(names.length >= 9, `迁移目录只有 ${names.length} 个，环境不对`);
  for (const n of names) {
    const sql = fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8');
    const a = ARTIFACTS.expectedArtifacts(sql);
    const bad = [...a.tables, ...a.columns.map((c) => c.table)].filter((t) => /^new_/.test(t));
    assert.deepEqual(bad, [], `${n} 抽出了中间表名：${bad.join('、')}`);
  }
});

// 这一组基本是纯函数（只有 tar/依赖指纹那几项要临时目录）。放在端到端里跑不出这些分支：
// 要凑齐"依赖变了 / 平台搞错 / 拿旧包升新库"得真准备四个包，而那四种情况恰恰是
// **只有装了系统的现场才会撞上**的 —— 在那里它们的表现都是"升级完起不来"，看不出和判断逻辑有关。
const UP = await import('../src/shared/upgrade.ts');
const PKG = await import('../src/server/services/upgrade-package.ts');
const TAR = await import('../src/server/services/upgrade-tar.ts');

const liveWin = {
  version: '0.1.4',
  platform: 'win32',
  nodeVersion: 'v24.22.1',
  depsFingerprint: 'a'.repeat(64),
  appliedMigrations: ['20261126000000_init', '20261128120000_spec_key_not_null'],
  hasMigrationHistory: true,
};
const manifestOf = (over = {}) => ({
  kind: UP.UPGRADE_KIND,
  version: '0.1.5',
  builtAt: new Date('2026-11-28T00:00:00Z').toISOString(),
  platform: 'win32',
  node: { builtWith: 'v24.22.1', min: [22, 18] },
  depsFingerprint: 'a'.repeat(64),
  migrations: [...liveWin.appliedMigrations, '20261201000000_new_thing'],
  files: [
    { path: 'src/server/index.ts', size: 10, sha256: 'b'.repeat(64) },
    { path: 'dist/web/index.html', size: 20, sha256: 'c'.repeat(64) },
  ],
  ...over,
});

test('cmpVersion：0.1.10 比 0.1.9 新（按数字比，不是按字符串）', () => {
  assert.equal(UP.cmpVersion('0.1.10', '0.1.9'), 1);
  assert.equal(UP.cmpVersion('0.2.0', '0.10.0'), -1);
  assert.equal(UP.cmpVersion('0.1.4', '0.1.4'), 0);
  assert.equal(UP.cmpVersion('v1.0.0', '1.0.1'), -1);
  // 看不懂的版本号当 0.0.0：宁可判成"包版本更低"拒绝掉，也不要排进顺序里猜
  assert.deepEqual(UP.parseVersion(''), [0, 0, 0]);
  assert.deepEqual(UP.parseVersion('next'), [0, 0, 0]);
});

test('nodeSatisfied / parseNodeMin：下限是 major.minor', () => {
  assert.equal(UP.nodeSatisfied('v22.18.0', [22, 18]), true);
  assert.equal(UP.nodeSatisfied('v22.17.9', [22, 18]), false);
  assert.equal(UP.nodeSatisfied('v24.22.1', [22, 18]), true);
  assert.equal(UP.nodeSatisfied('v20.19.5', [22, 18]), false, 'Debian apt 给的 Node 正是这个版本');
  assert.equal(UP.nodeSatisfied('', [22, 18]), false);
  assert.deepEqual(UP.parseNodeMin('>=22.18'), [22, 18]);
  assert.throws(() => UP.parseNodeMin(undefined), /engines\.node/, '读不出来必须报错，不能当成 [0,0]');
});

test('planUpgrade：正常情况放行，并把待执行的迁移列出来', () => {
  const p = UP.planUpgrade(manifestOf(), liveWin);
  assert.equal(p.ok, true, p.problems.join('；'));
  assert.deepEqual(p.pendingMigrations, ['20261201000000_new_thing']);
  assert.equal(p.extraMigrations.length, 0);
  assert.equal(p.files, 2);
  assert.match(UP.planSummary(p), /当前 v0\.1\.4 → 目标 v0\.1\.5/);
  assert.match(p.warnings.join(' '), /1 条数据库迁移/);
});

test('planUpgrade：同版本与降级都拦（回退走「回到上一版」，不是重新上传旧包）', () => {
  assert.equal(UP.planUpgrade(manifestOf({ version: '0.1.4' }), liveWin).ok, false);
  const down = UP.planUpgrade(manifestOf({ version: '0.1.3' }), liveWin);
  assert.equal(down.ok, false);
  assert.match(down.problems.join(' '), /比当前运行的 v0\.1\.4 低/);
});

test('planUpgrade：平台不符要拦下（Windows 机器收到 Linux 包）', () => {
  const p = UP.planUpgrade(manifestOf({ platform: 'linux' }), liveWin);
  assert.equal(p.ok, false);
  assert.match(p.problems.join(' '), /Linux 服务器/);
  assert.match(p.problems.join(' '), /本机是 Windows/);
});

test('planUpgrade：依赖指纹不符 → 明确要求换整包，并说出该用哪个文件名', () => {
  const p = UP.planUpgrade(manifestOf({ depsFingerprint: 'f'.repeat(64) }), liveWin);
  assert.equal(p.ok, false);
  assert.match(p.problems.join(' '), /wms-0\.1\.5-green\.zip/);
  const onLinux = UP.planUpgrade(
    manifestOf({ platform: 'linux', depsFingerprint: 'f'.repeat(64) }),
    { ...liveWin, platform: 'linux' },
  );
  assert.match(onLinux.problems.join(' '), /wms-0\.1\.5-linux\.tar\.gz/);
});

test('planUpgrade：Node 低于下限时，Windows 那条要说"用带 runtime 的绿色包"', () => {
  const p = UP.planUpgrade(manifestOf(), { ...liveWin, nodeVersion: 'v20.19.5' });
  assert.equal(p.ok, false);
  assert.match(p.problems.join(' '), /runtime/);
  const onLinux = UP.planUpgrade(manifestOf({ platform: 'linux' }), { ...liveWin, platform: 'linux', nodeVersion: 'v20.19.5' });
  assert.match(onLinux.problems.join(' '), /先升级 Node/);
});

test('planUpgrade：老库没有迁移历史时既不能"当作全部已应用"，也不能"当作全没应用"', () => {
  // db push 建出来的老库就是这个样子：_prisma_migrations 这张表都不在。
  // 按"待执行 = 包里全部"，init 会在已有表的库上重跑并炸；按"已应用"，新迁移一条都不跑，
  // 起来就是 P2022 全线 500。两条都不许发生，所以直接拒绝升级并说出补救命令。
  const p = UP.planUpgrade(manifestOf(), { ...liveWin, hasMigrationHistory: false });
  assert.equal(p.ok, false);
  assert.match(p.problems.join(' '), /db:baseline/);
  assert.deepEqual(p.pendingMigrations, ['20261201000000_new_thing'], '拒绝归拒绝，摘要里还是要把会跑哪些列出来');
});

test('planUpgrade：没有迁移历史但这次不改结构 → 放行并预告下一次', () => {
  // 只看 appliedMigrations 是否为空分不出这两种情况，所以判据必须是"表在不在"
  const p = UP.planUpgrade(manifestOf({ migrations: [] }), { ...liveWin, hasMigrationHistory: false, appliedMigrations: [] });
  assert.equal(p.ok, true, p.problems.join('；'));
  assert.match(p.warnings.join(' '), /下一次带迁移的包/);
});

test('planUpgrade：库里有包里没有的迁移 → 不拦事但必须出声', () => {
  const p = UP.planUpgrade(manifestOf({ migrations: ['20261126000000_init'] }), liveWin);
  assert.equal(p.ok, true, p.problems.join('；'));
  assert.deepEqual(p.extraMigrations, ['20261128120000_spec_key_not_null']);
  assert.match(p.warnings.join(' '), /包里没有的迁移/);
});

test('planUpgrade：不是升级包 / 空清单 / 没版本 都拦', () => {
  assert.equal(UP.planUpgrade(manifestOf({ kind: '别的' }), liveWin).ok, false);
  assert.equal(UP.planUpgrade(manifestOf({ files: [] }), liveWin).ok, false);
  assert.equal(UP.planUpgrade(manifestOf({ version: '' }), liveWin).ok, false);
});

// ---------------------------------------------------------------- 升级包：tar 格式
test('tar：写进去什么就读回来什么（含空文件、中文名、超长路径、跨块长度）', () => {
  const long = `src/server/services/${'deep/'.repeat(16)}upgrader-handler.ts`; // >100，走 prefix 拆分
  assert.ok(long.length > 100, '这条要真的测到 prefix 分支');
  const entries = [
    { name: 'manifest.json', data: Buffer.from('{"kind":"wms-upgrade"}', 'utf8') },
    { name: '安装说明.txt', data: Buffer.from('中文内容\n第二行', 'utf8') },
    { name: 'empty.md', data: Buffer.alloc(0) },
    { name: long, data: Buffer.from('x'.repeat(513), 'utf8') }, // 512+1，测 padding
    { name: 'start.sh', data: Buffer.from('#!/bin/sh\n', 'utf8'), mode: 0o755 },
  ];
  const back = TAR.tarParse(TAR.tarCreate(entries));
  assert.deepEqual(back.map((e) => e.name), entries.map((e) => e.name));
  assert.deepEqual(back.map((e) => e.data.toString('utf8')), entries.map((e) => e.data.toString('utf8')));
  assert.equal(back[2].size, 0);
  assert.equal(back[4].mode, 0o755, 'Linux 解包后要保住可执行位');
});

test('tar：越界与绝对路径在写入侧就被拒绝', () => {
  for (const name of ['../evil.txt', '/etc/passwd', 'a/../../b', 'C:\\Windows\\x', '']) {
    assert.throws(() => TAR.tarCreate([{ name, data: Buffer.from('x') }]), /成员名/, `${name} 必须被拒`);
  }
});

test('tar：头部被改过一个字节也要发现（校验和）', () => {
  const buf = TAR.tarCreate([{ name: 'a.txt', data: Buffer.from('hello', 'utf8') }]);
  buf[10] = buf[10] ^ 0x20; // 名字字段里翻一位
  assert.throws(() => TAR.tarParse(buf), /校验和不符/);
});

test('tar：解包不接受逃逸出安装目录的成员（手工伪造的归档）', () => {
  // 写入侧的检查挡不住"别人做的包"，解包这一侧必须自己再挡一次 —— 输入来自上传，是不可信边界
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-tar-'));
  try {
    assert.throws(() => TAR.tarExtract(forgedTar('../../../outside.txt'), dir), /越界|之外/);
    assert.throws(() => TAR.tarExtract(forgedTar('/etc/passwd'), dir), /越界|绝对路径/);
    assert.equal(fs.existsSync(path.resolve(dir, '..', '..', 'outside.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 手工造一个单成员归档（只用来喂解包侧的安全分支） */
function forgedTar(name, body = 'x') {
  const data = Buffer.from(body, 'utf8');
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'latin1');
  h.write('0000644\0', 100, 8, 'latin1');
  h.write(tarOctal(1, 12), 124, 12, 'latin1');
  h.write('        ', 148, 8, 'latin1');
  h.write('0', 156, 1, 'latin1');
  h.write('ustar\0', 257, 6, 'latin1');
  h.write('00', 263, 2, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
  return Buffer.concat([h, data, Buffer.alloc(512 - data.length), Buffer.alloc(1024)]);
}

const tarOctal = (v, len) => v.toString(8).padStart(len - 1, '0') + '\0';

test('manifest 必须是第一项，且 kind / version / files 缺一不可', () => {
  const good = TAR.tarCreate([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ kind: UP.UPGRADE_KIND, version: '0.1.5', files: [] }), 'utf8') },
    { name: 'a.txt', data: Buffer.from('x') },
  ]);
  assert.equal(TAR.readManifest(good).version, '0.1.5');
  assert.throws(() => TAR.readManifest(TAR.tarCreate([{ name: 'a.txt', data: Buffer.from('x') }])), /第一项/);
  assert.throws(
    () => TAR.readManifest(TAR.tarCreate([{ name: 'manifest.json', data: Buffer.from('{"kind":"别的"}') }])),
    /不是系统升级包/,
  );
});

test('逐文件核对：缺文件 / 大小不符 / 哈希不符 / 清单外多东西，四类都要报出来', () => {
  const files = { 'a.txt': 'aaa', 'b.txt': 'bbb' };
  const manifest = {
    files: Object.entries(files).map(([p, s]) => ({ path: p, size: Buffer.byteLength(s), sha256: TAR.sha256Hex(Buffer.from(s)) })),
  };
  const entriesOf = (map) => Object.entries(map).map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8') }));
  const check = (map) => JSON.stringify(PKG.diffAgainstManifest(manifest, TAR.tarParse(TAR.tarCreate(entriesOf(map)))));
  assert.equal(PKG.diffAgainstManifest(manifest, TAR.tarParse(TAR.tarCreate(entriesOf(files)))).length, 0);
  assert.match(check({ 'a.txt': 'aaa' }), /包里没有这个文件/);
  assert.match(check({ 'a.txt': 'aa', 'b.txt': 'bbb' }), /大小不符/);
  assert.match(check({ 'a.txt': 'XXX', 'b.txt': 'bbb' }), /哈希/);
  assert.match(check({ ...files, 'extra.txt': 'y' }), /清单里没有/);
});

// ---------------------------------------------------------------- 升级包：依赖指纹
test('依赖指纹：按运行时闭包算 —— 多装的开发依赖不算"依赖变了"，传递依赖算', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-deps-'));
  const pkgDir = (name, version, deps = {}) => {
    const d = path.join(dir, 'node_modules', ...name.split('/'));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version, dependencies: deps }));
  };
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'wms', dependencies: { fastify: '^5.12.8', '@fastify/cookie': '^11.0.2' } }),
    );
    pkgDir('fastify', '5.12.8', { avvio: '^8.4.0' });
    pkgDir('avvio', '8.4.0');
    pkgDir('@fastify/cookie', '11.0.2');
    pkgDir('typescript', '5.9.0'); // 开发依赖：装了它也不该影响指纹

    assert.deepEqual(PKG.runtimeDeps(dir), ['@fastify/cookie@11.0.2', 'avvio@8.4.0', 'fastify@5.12.8']);
    const fp = PKG.fingerprintOfRoot(dir);
    assert.match(fp, /^[0-9a-f]{64}$/);

    // 现场多装一个运行时用不到的包 → 指纹不变。用"node_modules 第一层目录清单"就会变，
    // 那等于开发机（全量 npm install）永远算不出和发布包一致的指纹，薄升级在开发机上一直被拒
    pkgDir('playwright-core', '1.50.0');
    assert.equal(PKG.fingerprintOfRoot(dir), fp);

    // 传递依赖动一位 → 指纹必须变：那些文件薄包不带，变了就得换整包
    pkgDir('avvio', '8.4.1');
    assert.notEqual(PKG.fingerprintOfRoot(dir), fp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('依赖指纹：解析不到、读不到版本、连 package.json 都没有 —— 都给出确定的坏值', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-deps2-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { ghost: '^1.0.0', broken: '^1.0.0', novers: '^1.0.0' } }));
    fs.mkdirSync(path.join(dir, 'node_modules', 'broken'), { recursive: true }); // 目录在，但没有 package.json
    fs.mkdirSync(path.join(dir, 'node_modules', 'novers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'novers', 'package.json'), JSON.stringify({ name: 'novers' })); // 有清单没版本
    assert.deepEqual(PKG.runtimeDeps(dir), ['broken@MISSING', 'ghost@MISSING', 'novers@NOVERSION']);
    // MISSING/NOVERSION 留在集合里：宁可判成"依赖变了"要求整包，也不要"以为一样"就升上去
    assert.deepEqual(PKG.runtimeDeps(path.join(dir, '没有这个目录')), []);
    assert.equal(PKG.depsFingerprint(PKG.runtimeDeps(dir)), PKG.depsFingerprint([...PKG.runtimeDeps(dir)].reverse()));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('引擎二进制与 generate 半成品永远不进薄包；Client 生成物要进', () => {
  for (const n of [
    'query_engine-windows.dll.node',
    'libquery_engine-debian-openssl-3.0.x.so.node',
    'query_engine-windows.dll.node.tmp123',
    'query_engine_bg.wasm',
  ]) {
    assert.equal(PKG.isEngineBinary(n), true, `${n} 必须判为不带`);
  }
  for (const n of ['index.js', 'index.d.ts', 'schema.prisma', 'edge.js']) {
    assert.equal(PKG.isEngineBinary(n), false, `${n} 是客户端生成物，必须跟着包走`);
  }
});

test('薄包文件集合：不带 data / runtime / node_modules，但带 .prisma/client 生成物；Linux 包不带 exe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-stage-'));
  try {
    const put = (rel, text = 'x') => {
      const f = path.join(dir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    };
    for (const rel of [
      'src/server/index.ts',
      'dist/web/index.html',
      'data/wms.db',
      'runtime/node.exe',
      '.env',
      'WMS-Tray.exe',
      'start.sh',
      'node_modules/fastify/index.js',
      'node_modules/.prisma/client/index.js',
      'node_modules/.prisma/client/schema.prisma',
      'node_modules/.prisma/client/query_engine-windows.dll.node',
      'prisma/migrations/20261126000000_init/migration.sql',
      'prisma/migrations/20261201000000_new_thing/migration.sql',
      'prisma/migrations/migration_lock.toml',
    ]) put(rel);

    const win = PKG.collectUpgradeFiles(dir, 'win32').map((f) => f.path);
    const has = (p) => win.includes(p);
    assert.ok(has('src/server/index.ts'));
    assert.ok(has('node_modules/.prisma/client/index.js'), '新生成的 Client 必须带上（漏了就是"库新 Client 旧"）');
    assert.ok(!has('node_modules/.prisma/client/query_engine-windows.dll.node'), '引擎二进制不带');
    assert.ok(!win.some((p) => p.startsWith('data/')), '绝不带数据库');
    assert.ok(!win.some((p) => p.startsWith('runtime/')), '绝不带 Node 运行时');
    assert.ok(!has('.env'), '绝不覆盖现场配置');
    assert.ok(!has('node_modules/fastify/index.js'), '依赖不带，靠指纹判断能不能这样升');
    assert.ok(has('WMS-Tray.exe'));
    assert.ok(!has('manifest.json'), '清单自己不写进自己的文件列表');
    assert.deepEqual(PKG.listMigrations(path.join(dir, 'prisma')), ['20261126000000_init', '20261201000000_new_thing']);

    const linux = PKG.collectUpgradeFiles(dir, 'linux').map((f) => f.path);
    assert.ok(!linux.includes('WMS-Tray.exe'), 'Linux 包里不放 Windows 入口');
    assert.ok(linux.includes('start.sh'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 开机自启的判断口径
// 这一组测的是"两个落点怎么收敛成一处"，以及"启动项存在但已失效"这类在真机上不好复现的现场。
// 真实注册表那一段只能靠命令构造（下面最后三条）+ 本机手工往返（见 CHANGELOG），
// 因为让自检去弹 UAC 就等于把门禁变成"此刻有没有人在点是"。
import {
  MANAGED_BAT_NAMES,
  batOwnedByThisInstall,
  decideAutostartAtBoot,
  decideAutostartToggle,
  elevateArgs,
  parseBatLauncher,
  psQuote,
  psReadKeyScript,
  psWriteKeyScript,
  quoteLauncher,
  runKeyDisplayPath,
  runKeyPsPath,
  unquoteLauncher,
  underDir,
} from '../src/shared/autostart.ts';
import { decodeRegValue, psArgv } from '../src/server/services/autostart.ts';

const LAUNCHER = 'D:\\WMS\\WMS-Tray.exe';
/** 现场默认值：什么都没开。逐个覆盖想要的部分，读起来才像"这台机器现在是什么样" */
const obs = (over = {}) => ({
  runKey: null,
  batPresent: false,
  batLauncher: null,
  legacyDup: false,
  runKeyTargetExists: false,
  batTargetExists: false,
  launcher: LAUNCHER,
  ...over,
});
const KEY_OK = { runKey: LAUNCHER, runKeyTargetExists: true };
const BAT_OK = { batPresent: true, batLauncher: LAUNCHER, batTargetExists: true };

test('开机自启：注册表已生效时，开机自愈只清旧脚本、绝不试图写注册表', () => {
  const d = decideAutostartAtBoot(obs({ ...KEY_OK, ...BAT_OK }));
  assert.equal(d.mechanism, 'runkey');
  assert.equal(d.enabled, true);
  assert.equal(d.writeKey, null, '写 HKLM 要管理员授权 —— 放在开机路径上等于每次开机赌一次 UAC 弹窗');
  assert.ok(d.deleteBat, '两份自启会在登录时把托盘拉起两次，第二个撞端口后弹"已经在运行了"');
});

test('开机自启：只有注册表启动项且指向的文件在（装好之后的正常状态）→ 已开启', () => {
  // 这一格是矩阵里最常出现的一格，第一版实现把它漏在兜底分支里，
  // 现象就是"自启明明开着，界面说未开启"—— 由 CLI 在本机真跑一次才暴露（见 CHANGELOG）。
  const d = decideAutostartAtBoot(obs({ ...KEY_OK }));
  assert.equal(d.enabled, true);
  assert.equal(d.mechanism, 'runkey');
  assert.equal(d.stale, false);
  assert.equal(d.writeKey, null);
  assert.equal(d.deleteBat, null);
});

test('开机自启：只剩旧启动脚本且它还有效 → 照实报"旧的登录脚本方式"，不算失效也不静默改写', () => {
  const d = decideAutostartAtBoot(obs({ ...BAT_OK }));
  assert.equal(d.mechanism, 'startup-bat');
  assert.equal(d.enabled, true);
  assert.equal(d.stale, false);
  assert.equal(d.deleteBat, null, '它还在起作用，删了就是把唯一一个能用的自启砍掉');
});

test('开机自启：新旧两个脚本文件同时在 → 只清多余那份旧名，留下的那份照旧生效', () => {
  // 这是旧实现里唯一还在起作用的一条自愈（"已清理重复的旧启动项"），不能因为换成注册表就丢掉：
  // 两份都会在登录时被执行，同一个会话里第二个托盘只会弹一句"已经在运行了"。
  const d = decideAutostartAtBoot(obs({ ...BAT_OK, legacyDup: true }));
  assert.equal(d.deleteLegacyDup, true);
  assert.equal(d.deleteBat, null, '生效的那一份不是重复品，不能顺手删掉');
  assert.equal(d.enabled, true);
  // 而"键已接管"那一格里 deleteBat 已经会把两个名字一起清，重复品跟着一起走
  const both = decideAutostartAtBoot(obs({ ...KEY_OK, ...BAT_OK, legacyDup: true }));
  assert.ok(both.deleteBat);
  assert.equal(both.deleteLegacyDup, true);
  // 指向别处副本的脚本不是我们的，但它旁边那份旧名仍然是重复品 —— 清旧名，不动那一份
  const foreign = decideAutostartAtBoot(obs({
    ...KEY_OK,
    batPresent: true,
    batLauncher: 'D:\\WMS-试用\\WMS-Tray.exe',
    batTargetExists: true,
    legacyDup: true,
  }));
  assert.equal(foreign.deleteBat, null);
  assert.equal(foreign.deleteLegacyDup, true);
});

test('开机自启：旧脚本引用的启动器已经不存在 → 判成没开，并把脚本清掉', () => {
  const d = decideAutostartAtBoot(obs({ batPresent: true, batLauncher: 'D:\\Old\\WMS-Tray.exe', batTargetExists: false }));
  assert.equal(d.enabled, false, '脚本在但跑不起来，报"已开启"就是界面在骗人');
  assert.ok(d.deleteBat);
});

test('开机自启：注册表指向的文件没了、但旧脚本还能用 → 报失效并保留脚本', () => {
  const d = decideAutostartAtBoot(obs({ runKey: 'D:\\WMS\\WMS-Tray.exe', runKeyTargetExists: false, ...BAT_OK }));
  assert.equal(d.stale, true);
  assert.equal(d.mechanism, 'startup-bat');
  assert.equal(d.enabled, true, '现在真正起作用的是脚本；把它删掉就变成"两个都不启动"');
  assert.equal(d.deleteBat, null);
  assert.match(d.note, /install-autostart\.ps1|Setup/);
});

test('开机自启：注册表指向的文件没了且没有脚本 → 未开启，而不是绿色"已开启"', () => {
  const d = decideAutostartAtBoot(obs({ runKey: LAUNCHER, runKeyTargetExists: false }));
  assert.equal(d.enabled, false);
  assert.equal(d.stale, true);
  assert.equal(d.mechanism, 'runkey');
});

test('开机自启：开一次自启 → 写注册表 + 清掉归本系统管的旧脚本', () => {
  const d = decideAutostartToggle(obs({ ...BAT_OK }), true);
  assert.equal(d.writeKey, 'add');
  assert.ok(d.deleteBat);
  assert.equal(d.mechanism, 'runkey');
});

test('开机自启：关一次自启 → 连旧版本那个文件名一起清（关不掉的自启比开不了更糟）', () => {
  assert.deepEqual([...MANAGED_BAT_NAMES], ['WMS-Tray.bat', 'WMS-Laptop.bat']);
  const d = decideAutostartToggle(obs({ batPresent: true, batLauncher: LAUNCHER, batTargetExists: true }), false);
  assert.equal(d.writeKey, 'remove');
  assert.ok(d.deleteBat);
  assert.equal(d.enabled, false);
});

test('开机自启：脚本指向别处的副本时不抢 —— 一台机器上试跑第二个安装是常见动作', () => {
  const foreign = obs({ ...KEY_OK, batPresent: true, batLauncher: 'D:\\WMS-试用\\WMS-Tray.exe', batTargetExists: true });
  assert.equal(batOwnedByThisInstall(foreign), false);
  assert.equal(decideAutostartAtBoot(foreign).deleteBat, null);
  const d = decideAutostartToggle(obs({ batPresent: true, batLauncher: 'D:\\WMS-试用\\WMS-Tray.exe', batTargetExists: true }), false);
  assert.equal(d.enabled, true, '那份自启还在，界面不能报"已关闭"');
  assert.match(d.note, /不属于这套安装/);
});

test('开机自启：脚本内容认不出路径时不装懂（既不删也不说它是坏的）', () => {
  const o = obs({ batPresent: true, batLauncher: null });
  assert.equal(batOwnedByThisInstall(o), false);
  assert.equal(decideAutostartAtBoot(o).deleteBat, null);
  assert.equal(parseBatLauncher('@echo off\r\nstart "" "D:\\WMS\\WMS-Tray.exe"\r\n'), 'D:\\WMS\\WMS-Tray.exe');
  assert.equal(parseBatLauncher('@echo off\r\npowershell -c "exit"'), null);
});

test('开机自启：Run 键的值必须带引号，且能原样读回来', () => {
  const spaced = 'D:\\Program Files\\WMS\\WMS-Tray.exe';
  assert.equal(quoteLauncher(spaced), `"${spaced}"`);
  assert.equal(unquoteLauncher(quoteLauncher(spaced)), spaced);
  assert.equal(unquoteLauncher(spaced), spaced, '老数据里可能没有引号，不能因此判成"指向另一个文件"');
  assert.equal(underDir('D:\\WMS\\sub\\x.exe', 'D:\\wms'), true, 'Windows 路径不分大小写');
  assert.equal(underDir('D:\\WMS2\\x.exe', 'D:\\WMS'), false, '前缀像但不是同一个目录 —— 判错就会误删别的副本');
});

test('开机自启：注册表定位串只有一份来源（两种写法必须指同一个键）', () => {
  const regForm = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run';
  assert.equal(runKeyDisplayPath(), `${regForm}\\WMS-Tray`);
  // 提供器写法只多一个冒号：HKLM:\SOFTWARE\… —— 由 reg 写法推导，所以不存在"改一处忘另一处"
  assert.equal(runKeyPsPath().replace(':\\', '\\'), regForm, '两种写法不是同一个键，就是"读的是另一个地方的启动项"');
});

test('开机自启：PowerShell 引号规则写错，含空格/单引号的安装目录就会拆成两个参数', () => {
  assert.equal(psQuote("D:\\O'Brien\\WMS"), "'D:\\O''Brien\\WMS'");
  const script = psWriteKeyScript(quoteLauncher("D:\\Program Files\\WMS\\WMS-Tray.exe"));
  assert.match(script, /-Value '"D:\\Program Files\\WMS\\WMS-Tray\.exe"'/);
  assert.match(script, /-LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run'/);
});

test('开机自启：提权参数全程走 base64，正文不进 argv（中文路径与引号都不会被代码页拆错）', () => {
  const inner = psArgv(psWriteKeyScript(quoteLauncher('D:\\中文目录\\WMS-Tray.exe')));
  assert.equal(inner[0], '-NoProfile');
  assert.equal(inner[inner.length - 2], '-EncodedCommand');
  assert.match(inner[inner.length - 1], /^[A-Za-z0-9+/=]+$/, '提权那条路上脚本正文必须是纯 ASCII 的 base64');
  assert.equal(Buffer.from(inner[inner.length - 1], 'base64').toString('utf16le'), psWriteKeyScript(quoteLauncher('D:\\中文目录\\WMS-Tray.exe')));
  const outer = elevateArgs(inner);
  assert.match(outer[outer.length - 1], /-Verb RunAs/);
  assert.ok(outer[outer.length - 1].includes(`'${inner[inner.length - 1]}'`));
});

test('开机自启：读回来的值按 base64 解码 —— 换成直接打印的话，中文安装目录会被判成"启动项失效"', () => {
  // PowerShell 往管道写东西用的是控制台代码页（中文系统 cp936），Node 按 UTF-8 解就是乱码；
  // 乱码 → existsSync 假 → stale=true，而界面只会说"指向的文件不在了"，谁也想不到是编码。
  assert.match(psReadKeyScript(), /ToBase64String/);
  const cn = 'D:\\仓库系统\\WMS-Tray.exe';
  const stdout = Buffer.from(quoteLauncher(cn), 'utf8').toString('base64') + '\r\n';
  assert.equal(decodeRegValue(stdout), cn);
  assert.equal(decodeRegValue('ABSENT\r\n'), null);
  assert.equal(decodeRegValue('无法将术语识别为 cmdlet'), null, '报错文本不能当路径用');
});


test('走查工装能真读到导航表（ADMIN 看到全部页，只读角色少几页）', async () => {
  // 2026-11-30 把 `readNav` 挪进 `lib/nav.mjs` 时撞上：`export { readNav } from './nav.mjs'`
  // 只是**转出**，不会在本模块生成本地绑定，于是 `pagesForRole` 里那句调用是 ReferenceError。
  // `tsc` 不管（.mjs），`npm run check` 也不跑走查 —— 这个错会一路潜伏到 `test:browser` 才炸。
  // 所以把"能不能真的调用到"钉进单测：import 写歪、NAV 解析改坏，都在这里当场红。
  const { readNav, pagesForRole } = await import('./lib/walk.mjs');
  const nav = readNav();
  assert.ok(nav.length >= 8, `NAV 只解析出 ${nav.length} 项，解析八成失败了（不是"系统只有这么点页面"）`);
  assert.ok(nav.every((n) => n.key.startsWith('/') && n.label && n.perm), '导航项必须齐 key / label / perm');
  assert.equal(pagesForRole('ADMIN').length, nav.length, 'ADMIN 应当看到全部页面');
  assert.ok(pagesForRole('VIEWER').length < nav.length, '只读角色不该看到全部页面');
});

test('交叉引用提取：只认静态标识，两字泛称不许把整片格子算成"测过了"', async () => {
  // 这条判据回答的是"未覆盖 N 个里有多少别处点在测"，**方向性错误很要命**：
  // 误报"测过了"会直接缩小欠账清单，而漏报只是多提醒一句。所以判据刻意保守（全等或长段包含）。
  const { namesReferencedElsewhere, referencedElsewhere } = await import('./lib/other-checks.mjs');
  const { names, files } = namesReferencedElsewhere(new URL('./walkthrough.mjs', import.meta.url).pathname);
  assert.ok(files.includes('ui-check.mjs'), 'ui-check 会启动浏览器，必须算进"别处"');
  assert.ok(!files.includes('walkthrough.mjs'), '走查自己不能算别处');
  assert.ok(names.size >= 40, `只提取到 ${names.size} 个名字（少于 40）—— 提取写法该修了`);
  assert.ok(names.has('刷新'), `ui-check 里明明点了「刷新」，名字库里却没有：${[...names].slice(0, 5)}`);
  assert.ok(referencedElsewhere('导出 Excel', names), '「导出 Excel」应算被别处引用');
  // 两种取法缺一不可（2026-11-30 各漏过一次）：
  // `locator('a', { hasText: '查看全部' })` 里单字符 `'a'` 会让引号配对错位，只有"取中文片段"能拿到它；
  // `getByRole('button', { name: /查\s*询/ })` 反过来只有"取字面量"能归一出 `查询`。
  assert.ok(names.has('查看全部'), '「查看全部」必须进名字库（按引号配对的旧写法就是漏了它）');
  assert.ok(referencedElsewhere('查询', names), '「查询」应算被别处引用（正则字面量那条取法）');
  assert.ok(
    !referencedElsewhere('库位 A-01-02 A区 1号架 2层，2 台', new Set(['库位'])),
    '两字泛称不能把某一块具体的格子算成"测过了"（方向性错误）',
  );
  assert.ok(referencedElsewhere('刷新', new Set(['刷新'])), '完全相等必须算');
});

test('构建时效：源码比产物新就是过期，发布包没源码不下结论', async () => {
  // 这条判据管的是"服务着的网页是不是当前代码构建的"（2026-11-30 曾出现过
  // 源码已还原、dist/web 还带着变异版本在服务，而所有自检都绿）。
  const { webFreshness, webFreshnessCached, describeFreshness, resetFreshnessCache } = await import('../src/server/lib/web-fresh.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-fresh-'));
  const t0 = Date.now();
  const day = 86_400_000;
  const put = (rel, at) => writeAt(root, rel, at);
  try {
    put('web/src/App.tsx', t0 - 2 * day);
    put('dist/web/index.html', t0 - day);
    let f = webFreshness(root);
    assert.equal(f.stale, false, '产物比源码新，不该报过期');
    assert.equal(describeFreshness(f), null);

    put('web/src/pages/X.tsx', t0);
    f = webFreshness(root);
    assert.equal(f.stale, true, '源码后来被改过，必须报过期');
    assert.match(String(f.srcFile), /X\.tsx$/, '要能指出是哪个文件比构建新');
    assert.match(String(describeFreshness(f)), /不是当前代码构建的/);

    put('vite.config.ts', t0 + day);
    f = webFreshness(root);
    assert.equal(f.stale, true, '改 Vite 配置不重新构建也是过期（这正是两份实现会分歧的地方）');

    // 只有构建产物、没有源码：发布包形态，不下结论
    const pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-pkg-'));
    try {
      writeAt(pkgRoot, 'dist/web/index.html', t0);
      f = webFreshness(pkgRoot);
      assert.equal(f.hasSources, false, '发布包里没有 web/ 源码');
      assert.equal(f.stale, false, '无从比较时不能报过期，否则每台客户机都会红');
      assert.equal(describeFreshness(f), null);

      // 缓存必须按目录区分，否则换目录会读到上一个结论
      resetFreshnessCache();
      assert.equal(webFreshnessCached(60_000, root).hasSources, true);
      assert.equal(webFreshnessCached(60_000, pkgRoot).hasSources, false, '缓存不能跨目录复用');
    } finally {
      fs.rmSync(pkgRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** 在指定目录写一个文件并把修改时间设成给定值（时效判据的测试全靠控制 mtime） */
function writeAt(root, rel, at) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
  fs.utimesSync(p, new Date(at), new Date(at));
  return p;
}

// ---------------------------------------------------------------- 走查台账的角色算术
// 台账分角色之后，"仓管动线"那条棘轮的判据全靠这几个函数。它们不碰浏览器，
// 所以能在这一层钉死 —— 而**上一版就是在这里没钉**：判据按"谁扫到了控件"算范围，
// 于是把一条流程从仓管改回 admin 跑，那批控件整批掉出统计，棘轮反而变小
// （等于把退化奖成进步）。这是拿 9 分钟的浏览器跑发现不了的错，三条断言就够。
test('走查台账：角色归属与仓管动线集合的算法', async () => {
  const { Ledger, normKey } = await import('./lib/walk.mjs');
  const l = new Ledger();
  // 「登记」是**抽屉里**的按钮（浮层）；「刷新」是页面级、仓管那一轮自己也扫到过
  const btn = [{ kind: '按钮', label: '登记', key: '按钮|登记', inOverlay: true }];
  const other = [{ kind: '按钮', label: '刷新', key: '按钮|刷新' }];

  // 键要归一："移动 2 台" 与 "移动 5 台" 是同一个控件
  assert.equal(normKey('按钮|移动 2 台'), '按钮|移动 N 台');
  assert.equal(normKey('可点格子|库位 A-01-02 A区，4 台'), '可点格子|库位 A-01-02 A区，N 台', '库位编码里的数字不能被归一掉');
  // 页码格：`页 1` / `页 2` / `页 398` 是同一个组件的不同页码，**出现几个取决于数据多大**，
  // 不归一就会让键名基线随演示库规模漂（实测造完 21 张单据后凭空多出一条 `可点格子|页 2`）
  assert.equal(normKey('可点格子|页 12'), '可点格子|页 N', '页码要归一，否则棘轮跟着数据漂');
  assert.equal(normKey('可点格子|向后 5 页'), '可点格子|向后 N 页', '折叠箭头那两种写法同样归一');

  l.observe('/stocktake', 'ADMIN', btn);
  l.observe('/stocktake', 'WAREHOUSE', other);
  l.touch('/stocktake', '按钮|登记', 'ADMIN');

  const pages = new Set(['/stocktake']);
  const wh = l.untouchedInPages('WAREHOUSE', pages);
  assert.equal([...wh.get('/stocktake')].length, 2, '仓管没点过的两个都要算进去（**不管是谁扫到的**）');
  assert.ok([...wh.get('/stocktake')].includes('按钮|登记'), 'admin 扫到并点过的控件，仓管没点过 → 必须仍然计入仓管那条账');
  assert.deepEqual(l.statsByRole().get('ADMIN'), 1);
  assert.equal(l.statsByRole().has('WAREHOUSE'), false, '仓管一次都没点过 → 不该凭空出现');

  // 页面级 vs 浮层：权限收口掉的按钮，仓管**永远**点不到，不能记成他的欠账
  const l2 = new Ledger();
  l2.observe('/customers', 'ADMIN', [{ kind: '按钮', label: '新增客户', key: '按钮|新增客户' }]);
  l2.observe('/customers', 'ADMIN', [{ kind: '按钮', label: '创建客户', key: '按钮|创建客户', inOverlay: true }]);
  const wh2 = l2.untouchedInPages('WAREHOUSE', new Set(['/customers']));
  assert.deepEqual([...wh2.get('/customers')], ['按钮|创建客户'],
    '页面级但仓管那一轮没扫到 = 被权限收口（不计）；浮层里的按钮看不见是因为没打开（要计）');
  // 可达性也要算：进不去的页面整页不在账上
  assert.equal(l2.untouchedInPages('WAREHOUSE', new Set(['/users'])).size, 0, '角色进不去的页面不该出现在这条账里');

  // "点过"必须有人认领
  l.touch('/stocktake', '按钮|刷新');
  assert.deepEqual(l.unclaimed(), ['/stocktake::按钮|刷新'], '记了已操作却没带角色 → 必须被点名');
  l.touch('/stocktake', '按钮|刷新', 'WAREHOUSE');
  assert.equal(l.unclaimed().length, 0);
  assert.deepEqual([...l.singleRoleTouched('ADMIN')].map((v) => v.key), ['按钮|登记']);

  // **修到满分不能被报成故障**（2026-11-30 实测：新流程把 `/screen` 每一格都点开之后，
  // 棘轮反而报"基线里有这一页、这一轮却没登记到任何未覆盖控件 —— 页面被删了？"）：
  // "未覆盖清单里没有这一页"有两种原因（页面真没了 / 这一页全点遍了），必须用 `pagesSeen()` 分开
  const l4 = new Ledger();
  l4.observe('/screen', 'WAREHOUSE', [{ kind: '可点格子', label: '库位 A-01-01', key: '可点格子|库位 A-01-01' }]);
  l4.touch('/screen', '可点格子|库位 A-01-01', 'WAREHOUSE');
  assert.equal(l4.untouched().length, 0, '整页都点过 → 未覆盖清单为空');
  assert.equal(l4.untouchedByPage().has('/screen'), false, '为空意味着这一页不出现在未覆盖分组里');
  assert.ok(l4.pagesSeen().has('/screen'), '但 pagesSeen 仍然认得这一页 —— 棘轮那句"页面没了"必须按它判');
});

test('改机器档案：可改字段清单与 specKey 口径必须是同一套', () => {
  const spec = SERIAL_EDIT_FIELDS.filter((f) => f.kind === 'spec').map((f) => f.key).sort();
  // 允许改的 spec 字段和参与组合键的字段如果不一致，就会出现"表单让改、后端改了个没用的东西"：
  // 不进 specKey 的字段改了不会换绑（型号档案是共享的，不能为这一台去改），
  // 用户点了保存看到的是"成功"，而配置一点没动。
  assert.deepEqual(spec, [...SERIAL_SPEC_FIELDS].sort(), 'SERIAL_EDIT_FIELDS 里 kind:spec 那几项必须等于 SERIAL_SPEC_FIELDS');
  // 第一槽是**型号名**而不是 `model` 列 —— 写反过一次：那一列没有写入口，照它算组合键
  // 永远命中不到已有档案，换绑就变成了"新建一条空型号名的重复档案"（真机测出来的，见 §审查发现）
  assert.deepEqual([...SERIAL_SPEC_FIELDS].sort(), ['cpu', 'disk', 'gpu', 'name', 'ram'],
    '可换绑的五项 = 型号名 + CPU + 显卡 + 内存 + 硬盘（底线 5 的那个组合）');
  // 每个 key 都得有中文名（履历与提示都靠它，缺一个界面上就是一个光秃秃的英文字段名）
  for (const f of SERIAL_EDIT_FIELDS) {
    assert.equal(SERIAL_EDIT_LABELS[f.key], f.label, `${f.key} 的中文名要从字段清单派生，不能在界面重抄`);
  }
  // 型号档案专属、但不进组合键的那几项必须标成 profile（这个入口拒收，界面显示成只读）
  const profile = SERIAL_EDIT_FIELDS.filter((f) => f.kind === 'profile').map((f) => f.key).sort();
  assert.deepEqual(profile, ['brand', 'color', 'model', 'screen'],
    'profile 类只能有这四项：SN / 状态 / 仓库 / 库位不在清单里（各有自己的单据，不许在这里开第二个入口）');
  assert.equal(serialEditFieldKind('ram'), 'spec');
  assert.equal(serialEditFieldKind('remark'), 'serial');
  // 新流水类型必须两个方向都在（只有一腿就是凭空多/少一台，A 条对账立刻红）
  assert.equal(BIZ_TYPE_LABELS.RESPEC_IN, '换绑型号（转入）');
  assert.equal(BIZ_TYPE_LABELS.RESPEC_OUT, '换绑型号（转出）');
});

test('改机器档案：履历里"折哪几种流水腿"必须与流水类型清单同源', () => {
  // 折叠口径有两个消费者（界面的时间线、走查那条"界面条数不得少于接口条数"的判据），
  // 各抄一份的话，将来加第三种腿就会一边折、一边不折 —— 表现是走查报"界面少画了一条"，
  // 而界面是对的（本仓库写过两次"两侧口径不一致"，这次是提前买保险）
  const fromLabels = Object.keys(BIZ_TYPE_LABELS).filter((k) => k.startsWith('RESPEC_')).sort();
  assert.deepEqual([...RESPEC_LEG_BIZ_TYPES].sort(), fromLabels,
    'BIZ_TYPE_LABELS 里 RESPEC_ 开头的流水类型，必须与"折进修改档案那条"的清单完全一致');
  for (const k of RESPEC_LEG_BIZ_TYPES) {
    assert.ok(String(BIZ_TYPE_LABELS[k] ?? '').includes('换绑'), `${k} 要有中文名，否则履历会显示一串英文`);
  }
});
