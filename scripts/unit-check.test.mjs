/**
 * 纯函数单元测试 —— 用 Node 自带的 test runner，**零依赖**。
 *
 * 为什么单独一层：项目原有的自检全是黑盒端到端（起临时实例 + 打真 HTTP）。
 * 那些"非零即一"的边界——空显卡算不算核显、`I7-1365U` 和 `i7-1365U` 是不是同一个型号、
 * 备注前缀到底剥没剥干净——只能靠端到端撞运气，一旦漏撞就是**静默的错误数据**：
 * 配置串少一段导致台账对不上、specKey 算歪导致同一配置裂成两个型号。
 * 这些函数没有 IO，秒级就能跑完，没有理由只活在注释里。
 *
 * 运行：npm run test:unit（已并入 npm run check）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { specLine } from '../src/shared/spec.ts';
import { specKeyOf } from '../src/server/lib/sku.ts';
import { handlerFromRemark, orderHandler } from '../src/shared/remark.ts';
import { yuanToCents, hasPermission, LIMITS, PAGINATION } from '../src/shared/constants.ts';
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
