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
import { OUTBOUND_TYPES, RETURN_INBOUND_STATUS, SERIAL_STATUS, hasPermission, LIMITS, PAGINATION, outboundRequiredPermissions, yuanToCents } from '../src/shared/constants.ts';
import { BIZ_TYPE_LABELS } from '../src/shared/ledger-biz.ts';
import { RESPEC_LEG_BIZ_TYPES, SERIAL_EDIT_FIELDS, SERIAL_EDIT_LABELS, SERIAL_SPEC_FIELDS, serialEditFieldKind } from '../src/shared/serial-edit.ts';
import { heatColor, heatRange, HEAT_LEGEND, parseSn } from '../web/src/utils.ts';
import { encryptLabelPayload, labelPayloadText, readLabelCode, snFromScan, unwrapScan } from '../src/shared/label-payload.ts';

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

test('expectedArtifacts：本仓库每一条迁移里，一个中间表名都不该出现', () => {
  // 这条就是今天发现的 bug 的回归网：`db:baseline` 在本机正式库上把 4 张 RedefineTables
  // 的中间表当成"应该存在的表"，于是判"不是干净前缀"而拒绝 —— 预检给的那句补救是跑不通的。
  // 标题与下面都不写"几条"：迁移只增不减，写死的数字每次发版都会漂成假话（审查 P2-34 同一类）。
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
// （这一片原来是「薄升级包」那一族单元测试：版本比较、Node 下限、planUpgrade 的六种拒绝分支、
//   tar 读写与越界与校验和、清单核对、依赖指纹、薄包文件集合。2026-12-01 随功能一起删除。
//   两条经验留在这儿别丢：
//   ① `tar：头部被改过一个字节也要发现（校验和）` —— "清单会不会说谎"这类判据的形状；
//   ② `依赖指纹：按运行时闭包算` —— 别把人工维护的清单当成事实来源。
//   要恢复这些测试请先恢复功能；把它们改成"测一个不存在的东西"来凑条数，比删掉更糟。）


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
import { dateRange, endOfDay, startOfDay, toDate } from '../src/server/lib/http.ts';
import { buildHistorySheet } from '../src/server/routes/history/sheets.ts';
import { exportColumnsOf, HISTORY_COLUMN_KEYS, HISTORY_EXPORT_COLUMNS, parseHiddenColumns } from '../src/shared/history-columns.ts';
import { decodeRegValue, psArgv } from '../src/server/services/autostart.ts';
import { snTokens } from '../src/shared/sn-list.ts';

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

// ---------------------------------------------------------------- 标签二维码载荷
test('标签二维码：与桌面皮肤的 obf.js 逐字节对得上（旧标签解得开）', () => {
  // 这三条是"答案向量"，不是自洽检查。密钥或 SALT 一改，已贴出去的标签就永久解不开，
  // 而那种改动在代码里只有一行、看不出任何危险 —— 只有钉住密文才能当场拦住。
  assert.equal(encryptLabelPayload('S:AB123|P:8999'), 'EWRGYOQVOGS6NT3GNR34N7I');
  assert.equal(encryptLabelPayload('S:2MMWHQQUMU|P:'), 'EWRB6NLJCTPMXTQJDENYHFHF');
  assert.equal(encryptLabelPayload('S:|P:'), 'EWRFCKA6');
});

test('标签二维码：密文、明文、非标签码三种输入都得到该得的结果', () => {
  const sn = 'PF-3_X.1';
  assert.deepEqual(readLabelCode(encryptLabelPayload(labelPayloadText(sn, '3800.5'))), { sn, price: '3800.5' });
  // 设置里关掉加密时纸上就是明文，解码页与扫码入口要照样认
  assert.deepEqual(readLabelCode(labelPayloadText(sn, '')), { sn, price: '' });
  // 机器原厂码、随手输入的一串字：不能猜成标签码，也不能抛
  assert.equal(readLabelCode('随便一句话'), null);
  assert.equal(readLabelCode('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'), null);
  assert.equal(readLabelCode(''), null);
});

test('扫标签码：前端还原成序列号，后端入库那条不许跟着还原', () => {
  // 标签上的二维码是混淆串（见 src/shared/label-payload.ts）。界面上扫它必须等于扫序列号，
  // 否则换了码制就是"扫码枪扫自家标签扫不出机器"；但后端 parseSnList 服务入库写路径，
  // 在那里还原等于把一串密文建成一台永远找不回来的机器。两份刻意分叉，谁顺手统一谁错。
  assert.deepEqual(parseSn('EWRGYOQVOGS6NT3GNR34N7I ABC123'), ['AB123', 'ABC123']);
  assert.deepEqual(parseSn('S:AB123|P:8999'), ['AB123']);
  const server = fs.readFileSync(path.join(process.cwd(), 'src/server/services/stock/shared.ts'), 'utf8');
  assert.ok(!server.includes('readLabelCode'), '后端 parseSnList 出现了标签码还原 —— 入库会把密文建成机器');
});

test('扫码取号：一维码、标签码、别家二维码三种各走各路', () => {
  // 三条扫码通道（相机 / 扫码枪 / 粘贴框）共用这一个判据，所以它必须在这里钉住，
  // 而不是靠九分钟的浏览器跑去找
  assert.equal(snFromScan('EWRGYOQVOGS6NT3GNR34N7I'), 'AB123', '自家标签的混淆码要还原成序列号');
  assert.equal(snFromScan('S:AB123|P:8999'), 'AB123', '关掉加密后的明文标签码同样认');
  assert.equal(snFromScan(' pf-3_x.1 '), 'PF-3_X.1', '机器原厂一维码：trim + 大写后原样');
  assert.equal(snFromScan('http://192.168.1.5/machine/AB123'), null, '别家的 URL 码不猜，交回界面说清楚');
  assert.equal(snFromScan('联想拯救者'), null, '中文关键字不是序列号');
  assert.equal(snFromScan('ab1'), 'AB1', '短序列号照样放过：字符集才是判据，长度不是（设门槛会把真号判成取不出）');
});

test('关键字框只换标签码，别的内容原样放过', () => {
  // 库位查询 / 待还清单的框同时能搜型号与客户名，按"不像序列号"拦下就搜不了 ThinkPad X1 了
  assert.equal(unwrapScan('EWRGYOQVOGS6NT3GNR34N7I'), 'AB123');
  assert.equal(unwrapScan('ThinkPad X1'), 'ThinkPad X1');
  assert.equal(unwrapScan('  '), '', '只有空白就当没内容（顺手 trim，别把空格带进查询串）');
});

test('历史导出的列清单：表头、列宽、每一行三者必须同长同序', () => {
  // 导出是一张位置表：表头 17 个、列宽 17 个、每行 17 个值。
  // 加"隐藏列"之前这三份是并列写死的数组，删一处忘一处就是"表头 16 个、数据 17 个"
  // 那种错位的表 —— 它不报错，只是每一列都往左挪一格，而人拿它去对账。
  const row = {
    bizDate: '2026-12-21T02:00:00.000Z',
    confirmedAt: '2026-12-21T09:22:22.000Z',
    createdAt: '2026-12-21T09:22:22.000Z',
    direction: 'IN', orderNo: 'RK1', typeLabel: '采购入库', status: 'CONFIRMED',
    product: { name: '型号甲', cpu: 'i7', gpu: null, ram: '16G', disk: '512G' },
    sn: 'SN1', snIndex: 1, snCount: 3, amountCents: 123456, warehouse: '总仓',
    operator: '张三', partner: '某客户', handler: '李四', remark: '备注',
  };
  const full = buildHistorySheet([row]);
  assert.equal(full.header.length, HISTORY_EXPORT_COLUMNS.length, '默认导出全部列');
  assert.equal(full.widths.length, full.header.length, '列宽数与表头数一致');
  assert.equal(full.rows[0].length, full.header.length, '第一行的值数与表头数一致');
  assert.ok(full.header.includes('同单序次') && full.header.includes('该单台数'));

  // 藏掉「同单」→ 导出里它对应的那**两**列一起走（界面上是一个 `1/6`，导出拆成两列）
  const noSame = buildHistorySheet([row], ['sameOrder']);
  assert.ok(!noSame.header.includes('同单序次') && !noSame.header.includes('该单台数'), '同单的两列没一起走');
  assert.equal(noSame.header.length, full.header.length - 2);
  assert.equal(noSame.rows[0].length, noSame.header.length);

  // 0.2.1 起「业务日期」「往来单位」**也有隐藏入口**了（以前这两列藏不到，
  // 那句"藏掉的列导出里也不许出现"在它们身上是漏的 —— 他 2026-12-22 实测提的）。
  // 所以判据反过来：藏别的键不许误删这两列，藏这两列必须真的删掉。
  for (const key of HISTORY_COLUMN_KEYS) {
    const one = buildHistorySheet([row], [key]);
    assert.equal(one.header.length, one.widths.length, key + '：列宽与表头错位');
    assert.equal(one.rows[0].length, one.header.length, key + '：数据与表头错位');
    const 该保留 = !['bizDate', 'partner'].includes(key);
    assert.equal(one.header.includes('业务日期'), 该保留 || key !== 'bizDate', key + '：业务日期该走没走');
    assert.equal(one.header.includes('往来单位'), 该保留 || key !== 'partner', key + '：往来单位该走没走');
    if (该保留) {
      assert.ok(one.header.includes('业务日期') && one.header.includes('往来单位'), key + '：误删了导出专属列');
    }
  }
  assert.equal(exportColumnsOf([]).length, HISTORY_EXPORT_COLUMNS.length);
});

test('隐藏列参数：未知列名与被锁定的列都要明确拒绝', () => {
  // 静默忽略的后果是"我明明藏了它，导出还在"，一句查不出根因的话
  assert.deepEqual(parseHiddenColumns(undefined).keys, [], '不传 = 全显示');
  assert.deepEqual(parseHiddenColumns('status,orderNo').keys, ['status', 'orderNo']);
  assert.deepEqual(parseHiddenColumns('status,status').keys, ['status'], '重复键不影响');
  const bad = parseHiddenColumns('status,nosuch');
  assert.equal(bad.ok, false);
  assert.match(bad.message, /未知的列/);
  const locked = parseHiddenColumns('time');
  assert.equal(locked.ok, false);
  assert.match(locked.message, /不能隐藏/);
  // 只在导出里有的两列同样要能藏（2026-12-22 他实测提的漏口：勾选面板派生自界面列，
  // 于是「业务日期」「往来单位」根本没有隐藏的入口）
  assert.deepEqual(parseHiddenColumns('bizDate,partner').keys, ['bizDate', 'partner']);
});

test('导出列清单：每一列的 key 都必须有隐藏入口，不许再出现"藏不掉的列"', () => {
  // 这条是上面那个漏口的**结构性**防线：以后再加"只在导出里有的列"，
  // 忘了给它进 HISTORY_EXPORT_ONLY_COLUMNS 就会当场红，而不是等用户发现。
  for (const c of HISTORY_EXPORT_COLUMNS) {
    if (!c.key) continue;
    assert.ok(HISTORY_COLUMN_KEYS.includes(c.key), `导出列「${c.header}」的键 ${c.key} 不在可隐藏清单里`);
  }
  const cols = exportColumnsOf(['bizDate', 'partner']);
  assert.equal(cols.length, HISTORY_EXPORT_COLUMNS.length - 2, '藏两列应当正好少两列表头');
  assert.ok(!cols.some((c) => c.header === '业务日期' || c.header === '往来单位'));
  // 锚列不许跟着一起走
  assert.ok(cols.some((c) => c.header === '操作时间') && cols.some((c) => c.header === '序列号'));
});

test('日期入参只给日时按本地日历天，两端口径必须一致', () => {
  // P0-4 的根：裸 `new Date('2026-12-21')` 是 UTC 零点（UTC+8 = 本地 08:00），
  // 而 `bookingTimeOf` 判"是不是今天"用本地分量 —— 两边不一致，
  // 于是"今天"的筛选静默漏掉 00:00–08:00。这条不依赖时区偏移大小都成立。
  const d = toDate('2026-12-21', '日期');
  assert.equal(d.getFullYear(), 2026, d.toISOString());
  assert.equal(d.getMonth(), 11);
  assert.equal(d.getDate(), 21);
  assert.equal(d.getHours(), 0, '只给日期时必须落在本地零点，不是 UTC 零点');
  assert.equal(d.getMinutes(), 0);

  // 斜杠与横杠必须同一个天（引擎默认行为不同：'2026-12-21' 是 UTC，'2026/12/21' 是本地）
  assert.equal(toDate('2026/12/21', '日期').getTime(), toDate('2026-12-21', '日期').getTime(),
    '同一格里的两种写法归到不同天');

  // 明确给了时刻的不要动它
  assert.equal(toDate('2026-12-21T13:45:00', '日期').getHours(), 13);

  const a = startOfDay('2026-12-21');
  const b = endOfDay('2026-12-21');
  assert.equal(b.getTime() - a.getTime(), 86_400_000 - 1, '一天必须是 24 小时减 1 毫秒');
  assert.equal(b.getHours(), 23);
  assert.equal(b.getDate(), 21, '截止日不能滚到第二天');

  const r = dateRange('2026-12-21', '2026-12-21');
  assert.equal(r.gte.getTime(), a.getTime());
  assert.equal(r.lte.getTime(), b.getTime());
  assert.equal(dateRange(null, null), undefined, '两端都没给就不该产生过滤条件');

  let threw = '';
  try {
    toDate('abc', '起始日期');
  } catch (err) {
    threw = err.message;
  }
  assert.match(threw, /不是合法日期/, '坏日期必须 400 而不是滚到 Invalid Date');
});

test('出库权限门槛：界面与服务端读同一份 minPermission', () => {
  // 审查 P1-32：盘亏「按盘亏开报废」以前只判 outbound:write，
  // 而服务端对 SCRAP 还要 stock:adjust —— 两边各写一份就必然分叉，
  // 症状是销售看到一颗点了必然 403 的不可逆按钮。
  assert.deepEqual(outboundRequiredPermissions('SCRAP'), ['outbound:write', 'stock:adjust']);
  assert.deepEqual(outboundRequiredPermissions('TRANSFER'), ['outbound:write', 'stock:adjust']);
  assert.deepEqual(outboundRequiredPermissions('SALE'), ['outbound:write']);
  assert.deepEqual(outboundRequiredPermissions('OTHER'), ['outbound:write']);
  assert.deepEqual(outboundRequiredPermissions('NO_SUCH_TYPE'), ['outbound:write'], '未知类型不该放宽门槛');
  // 销售确实开不了报废（这条把"角色表改了但界面没跟上"挡住）
  assert.equal(hasPermission('SALES', 'stock:adjust'), false);
  assert.equal(hasPermission('WAREHOUSE', 'stock:adjust'), true);
});

test('只读角色的边界：能看业务数据，看不到账号表与审计日志', () => {
  // 审查 P2-17。`READ_ONLY` 以前是"所有 :read"，于是 `user:read` / `audit:read`
  // 一起漏给只读账号 —— 那两份是"关于使用者本身"的数据（谁能登录、谁在何时从哪个 IP
  // 做过什么、谁登录失败过），不是库存和单据。
  assert.equal(hasPermission('VIEWER', 'stock:read'), true, '库存必须还能看');
  assert.equal(hasPermission('VIEWER', 'inbound:read'), true);
  assert.equal(hasPermission('VIEWER', 'outbound:read'), true);
  assert.equal(hasPermission('VIEWER', 'warehouse:read'), true);
  assert.equal(hasPermission('VIEWER', 'user:read'), false);
  assert.equal(hasPermission('VIEWER', 'audit:read'), false);
  // 只读角色仍然没有任何写权限
  for (const p of ['user:write', 'inbound:write', 'outbound:write', 'stock:adjust', 'setting:write', 'order:cancel']) {
    assert.equal(hasPermission('VIEWER', p), false, `只读角色不该有 ${p}`);
  }
  // 管理员仍然两样都能看（收窄没有波及 ADMIN）
  assert.equal(hasPermission('ADMIN', 'user:read'), true);
  assert.equal(hasPermission('ADMIN', 'audit:read'), true);
});

test('每个出库类型都必须自己声明机器出库后的状态', () => {
  // 审查 P2-30。`outbound.ts` 以前写的是 `meta.serialStatus ?? 'SOLD'`：
  // 以后新加一个出库类型忘了配，机器就静默变成"已售"，而 已售 意味着有客户收下了它。
  // 现在缺配置就地报错，这条测试负责让"忘了配"在提交时就被抓住。
  const TRANSFER_LIKE = ['TRANSFER']; // 调拨不改状态，只换仓库
  for (const [key, meta] of Object.entries(OUTBOUND_TYPES)) {
    if (TRANSFER_LIKE.includes(key)) {
      assert.equal(meta.serialStatus, undefined, `${key} 不该声明 serialStatus（它只换仓库）`);
      continue;
    }
    assert.ok(typeof meta.serialStatus === 'string' && meta.serialStatus.length > 0, `${key} 缺 serialStatus`);
    assert.ok(SERIAL_STATUS[meta.serialStatus], `${key} 的 serialStatus=${meta.serialStatus} 不在 SERIAL_STATUS 里`);
  }
  // 其它出库（含按盘亏开单）明确是 SOLD，而 SOLD 的机器能被「退货入库」收回来
  // —— 这正是"盘亏后来又找到了"那条路的出口（`RETURN_INBOUND_STATUS.RETURN`）
  assert.equal(OUTBOUND_TYPES.OTHER.serialStatus, 'SOLD');
  assert.ok((RETURN_INBOUND_STATUS.RETURN ?? []).includes('SOLD'),
    'SOLD 必须还能走退货入库，否则盘亏找到的机器收不回来');
});

test('批量序列号只有一份切分实现，且必须认换行', () => {
  // 2026-12-22：前端那份把 `\s` 写丢成字面量 `s`（在编辑器里看不见，类型也照样对），
  // 于是粘 300 个号界面说「按 1 个序列号查」——查询结果却是对的（后端那份没坏），
  // 只剩一个骗人的数字，顺带把"超过 500 请分批"那道提醒一起弄失效。
  // 由 test:walk 的「批量序列号」流程第一次跑到界面层时撞出来。
  assert.deepEqual(snTokens('a1\nb2, c3；d4；e5'), ['A1', 'B2', 'C3', 'D4', 'E5']);
  assert.deepEqual(snTokens([' a1 ', 'A1', '', 'b2']), ['A1', 'B2']);
  assert.deepEqual(snTokens(''), []);
  assert.deepEqual(snTokens(undefined), []);
  // 自家标签码（`S:号|P:价格` 的密文）要换成序列号，且**价格不许留下**
  const cipher = encryptLabelPayload(labelPayloadText('PF5CA5KR8X', '3800'));
  assert.deepEqual(snTokens(`${cipher}\nPF5CA5KR8X`), ['PF5CA5KR8X']);
  assert.deepEqual(snTokens(`s:abc123|p:9999`), ['ABC123']);
  assert.ok(!snTokens(cipher).some((x) => x.includes('9') && x.includes('|')), '标签码里不该带出价格');
  // 认不出的串原样保留（不能把"扫到厂商二维码"静默变成一个号）
  assert.deepEqual(snTokens('https://x.example/a'), ['HTTPS://X.EXAMPLE/A']);
  // 光钉行为不够（两份实现可以各自都对）——再钉"只剩一份"：
  // 这两个文件里谁再自己写一条切分正则，这条就地红。
  for (const f of ['web/src/pages/history/types.ts', 'src/server/routes/history/query.ts']) {
    assert.ok(!fs.readFileSync(f, 'utf8').includes('.split('), `${f} 里又出现了一份自己的切分实现`);
  }
});
