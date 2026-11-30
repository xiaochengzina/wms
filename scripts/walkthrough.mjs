/**
 * 界面走查（笔 1）：身份矩阵 + 控件台账。
 *
 * 与 `ui-check.mjs` 的区别见 `lib/walk.mjs` 文件头 —— 这一条不是又一套回归网，
 * 它回答的是另一个问题：**「角色 × 页面 × 控件」这张表里，哪些格子我们从来没碰过？**
 * 跑完必须能打出一张未覆盖清单，并且这张清单**只许变短**（棘轮，同 SIZE_BASELINE / ANY_BASELINE）。
 *
 * 用法：
 *   node scripts/walkthrough.mjs              跑全部（自带临时实例；耗时只在 docs/工程门禁.md §一 记一份）
 *   node scripts/walkthrough.mjs --bless      重写 scripts/walk-untouched.json（未覆盖控件的键名基线）
 *   node scripts/walkthrough.mjs --quick      快档：跳过 `tier:'full'` 的流程、两条棘轮不比对（`test:browser` 用这档）
 *   WALK_ROLES=ADMIN,WAREHOUSE node scripts/walkthrough.mjs   只跑部分角色（调试用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { startWalk, readNav, pagesForRole, inventory, Ledger, runDialogs, makeToolkit, normKey } from './lib/walk.mjs';
import { FLOWS } from './walk-flows.mjs';
import { DIALOGS, WALK_ASK } from './walk-dialogs.mjs';
import { PERMISSION_CONTROLS } from './walk-perms.mjs';
import { WAIT } from './lib/browser.mjs';
import { ROLE_PERMISSIONS, hasPermission } from '../src/shared/constants.ts';
import { namesReferencedElsewhere, referencedElsewhere, isDialogPrimary } from './lib/other-checks.mjs';

/**
 * 每页"从没被操作过的控件"的**键名**基线 —— 存在 `scripts/walk-untouched.json`
 * （`{ "页面": ["种类|文本", …] }`，**只许变短，不许变长**）。
 *
 * 为什么从条数换成键名（2026-11-29）：只数条数的时候，"盖掉一个旧控件、冒出一个新控件"
 * 条数不变就能溜过去 —— 而这条门禁防的恰恰就是"新冒出来的入口没人碰过"。
 * 键名几百条塞进源码不可读，所以落在 JSON 里，`--bless` 直接重写这个文件。
 *
 * 键名先过 `normKey()`（`lib/walk.mjs`）：把"数字 + 量词"归一成 N。不归一的话基线会**随机漂移** ——
 * 临时实例的演示数据每次随机，同一格货架两次跑分别写着「A-01-01 …，4 台」和「…，5 台」，
 * 实测同一份代码连跑两次的键差集正好就是这几条。库位编码里的数字（A-01-02）不动，
 * 否则整片格子会塌成一个键。
 *
 * **两次登记过的扩容（不是放宽判据）**：
 * 笔 2 把每页的弹窗 / 抽屉 / 标签页都推开一次（`walk-dialogs.mjs`），于是弹窗里的控件第一次进台账 ——
 * 台账从 215 个控件 / 点过 3 个变成 291 个 / 点过 30 个，`/inbound` 27→37（退货弹窗那 10 个）、
 * `/users` 17→24、`/settings` 22→32、`/locations` 25→35。
 * 2026-11-29 弹窗对账（`test:conventions` 第 16 条）又抓到三个"从来没被点开过"的门：
 * 顶栏账号菜单里的「修改密码」「退出登录」、单据中心的补打标签。推开之后
 * `/machine` 3→6（弹窗里那四只控件第一次进台账）、`@header` 3→9（账号菜单触发体算"已点过"，
 * 留下菜单项「库存大屏」+ 改密表单与两个确认框的按钮）。`/screen` 数字没变：
 * 顶栏的弹窗按 `scope:'@header'` 记，不再挂到"当时停在哪个页面"上（见 `lib/walk.mjs`）。
 * **下一次再涨，就必须和这两次一样在这里写明为什么。**
 *
 * 2026-11-30 第三次扩容（+9，主要在 `/stocktake`）：抽屉第一次被打开并走完"结束 → 差异开单"，
 * 里面的扫码输入框、「登记」「相机扫码」「作废」、翻页与两颗差异开单按钮**第一次进台账**；
 * 其中「按盘亏开报废」「确认结束」已被点过，剩下的（另一颗「按盘亏开其它出库」、抽屉内翻页）
 * 是同一块面板上的兄弟控件 —— 记在这里，别让它们看起来像"系统里没人管的东西"。
 *
 * 2026-11-30 第四次是**改键名而不是涨条数**（所以条数看不出来）：`inventory()` 里下拉的身份
 * 从"占位符优先"改成"Form.Item 标签优先"。原因不是审美 —— 下拉被选中之后占位符节点会清空，
 * 同一个控件在**同一次运行里**先叫 `下拉|全部角色`、后叫 `下拉|角色`，于是第二条流程"找不到控件"、
 * 覆盖率还记错。改完 `/users` `/query` `/settings` `/stocktake` 等页的 `下拉|*` 键集体换名（旧键消失、
 * 新键出现，总数几乎不变），并因为新增七条流程把未覆盖从 228 降到 191。**这类"只改名不涨数"的变化
 * 正是当初从数条数换成比键名的理由**——如果还是数条数，这一笔就绿着过去了。
 *
 * 2026-11-30 第五次：**`(无名)` 是个会骗人的键**。分页器里那只「每页 N 条」四招身份全空
 * （antd 不给 aria-label、没有 Form.Item 标签、没有 placeholder 属性），于是它和同一页上
 * 任何一只没标签的下拉**共用一条键** —— 点开一只，另一只就被记成"已覆盖"。这是假绿，
 * 比漏报更糟（台账看起来是干净的）。现在按结构（`.ant-pagination` 之内）给它独立身份
 * `下拉|每页条数`，并由新流程真点过，所以这一族键从两条基线里直接消失。
 *
 * 2026-11-30 第六次：同一类问题的另一半 —— **没有静态标签的下拉，键名会随"选中了没有"变**。
 * `inventory()` 第四招收的是渲染出来的占位符文本，选中之后那层节点被清空，于是
 * `/inbound` 那只仓库下拉在同一轮里既是 `下拉|(无名)` 又是 `下拉|选择仓库`（第一次跑全档
 * 就红在"冒出一个没人碰过的控件"）。这不是基线该收的账，是身份定义本身不稳定：
 * 五处补了 `aria-label`（入库仓库 / 出库客户 / 库位分布的仓库 / 盘点状态 / 要恢复的备份文件），
 * 同时台账现在会**往组件内部找** `aria-label` 与 `label[for]` 关联 —— antd 把这两个都转到
 * 里面的 `input[role=combobox]`，只看外层 `.ant-select` 永远读不到。
 * `/models` 的型号 / CPU / 显卡 / 仓库本来就写了 `<label htmlFor>`（`FilterCard.tsx` 里
 * 有注释说明是为了读屏），台账以前看不见这层关联，所以那一页的键名也从占位符文本换成了标签名。
 * 约定记在 DESIGN.md：**没有 Form.Item 标签的下拉必须带 aria-label**。
 *
 */
const BASE_FILE = path.join('scripts', 'walk-untouched.json');

/**
 * 第二个基线：**仓管看得见、却从没被仓管点过**的控件（同一套键名棘轮，只许变短）。
 * 上一个基线问"有没有人碰过"，这一个问"从仓管那条动线走没走通" ——
 * 分角色之后光有"ADMIN 88 / WAREHOUSE 11"这种总数还是会被"盖掉一个冒出一个"糊过去，
 * 所以把它也钉成逐键比对的基线。
 */
const WH_FILE = path.join('scripts', 'walk-warehouse-untouched.json');

/**
 * 读基线。**读不到、或空得离谱就直接抛**，不能"没有基线就当没有新增"：
 * 那等于把这条棘轮变成一条永远绿的死检查（本仓库为这类事掉过六次）。
 */
function loadBase(file, minKeys, what) {
  if (!fs.existsSync(file)) {
    throw new Error(
      `找不到台账基线 ${file} —— 跑 node scripts/walkthrough.mjs --bless 生成。`
      + '没有基线时判据无从比较，本次不算通过（当成"没有新增"放行就是假绿）',
    );
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const total = Object.values(parsed).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0);
  if (total < minKeys) throw new Error(`${what}的基线只有 ${total} 条键名（少于 ${minKeys}）—— 空基线会让棘轮永远绿，本次不算通过`);
  return parsed;
}

/**
 * 棘轮的同一套动作跑两遍（键名逐条比对、只许变短、`--bless` 重写）。
 * 抽成一个函数而不是复制两份：**"同一个概念两份实现"正是本项目反复吃亏的那件事**。
 */
function syncBaseline({ file, byPage, what, minKeys, seenPages }) {
  const totalNow = [...byPage.values()].reduce((a, v) => a + v.length, 0);
  if (BLESS) {
    // 快档 bless 会把"这一档没跑的那批流程的控件"全写进基线 —— 棘轮当场变成一条宽松到没用的线，
    // 而且**下一次全档跑绿了也看不出基线被谁写坏的**
    if (QUICK) throw new Error('快档（--quick）不许 --bless：这一档本来就少跑一批流程，写出来的基线会把它们全登记成"欠账"');
    const dump = Object.fromEntries([...byPage.entries()].sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(file, JSON.stringify(dump, null, 1) + '\n');
    console.log(`\n--bless：已把 ${totalNow} 条${what}键名（${byPage.size} 个页面）写进 ${file}`);
    return;
  }
  if (FLOW_FILTER) {
    console.log(`\n· 只跑了部分流程（WALK_FLOW），本轮不比${what}棘轮`);
    return;
  }
  if (QUICK) {
    console.log(`\n· 本轮是快档（--quick），不比${what}棘轮 —— 少跑几条流程当然会让"没点过"变多，`
      + '那是档位的形状不是回归；要比对基线跑 npm run test:walk');
    return;
  }
  const base = loadBase(file, minKeys, what);
  let addedTotal = 0;
  let shrankTotal = 0;
  for (const [k, keys] of byPage) {
    const bs = base[k];
    if (!bs) {
      fail(`页面 ${k} 在 ${file} 的基线里没有条目（新增了页面？跑 --bless 之后在注释里写明为什么涨）`);
      continue;
    }
    const bset = new Set(bs);
    const nset = new Set(keys);
    const added = keys.filter((x) => !bset.has(x));
    const gone = bs.filter((x) => !nset.has(x));
    addedTotal += added.length;
    shrankTotal += gone.length;
    if (added.length) {
      fail(
        `${k} 冒出 ${added.length} 个${what}的控件（基线 ${bs.length} 条，本轮 ${keys.length} 条）：`
        + `${added.slice(0, 8).join(' 、')}${added.length > 8 ? ` …另有 ${added.length - 8} 个` : ''}。`
        + `补一条真动作 / 弹窗枚举，或确认确实不需要碰再 --bless 并写明理由`,
      );
    } else if (gone.length) {
      console.log(`  · ${k} ${what}少了 ${gone.length} 个（可以 --bless 收掉基线）`);
    }
  }
  // 基线里有、这一轮**整页一个控件都没扫到** → 页面被删了或进不去了，同样是信号。
  // 但"未覆盖清单里没有这一页"不算信号 —— 那一页被 100% 点遍时清单本来就是空的，
  // 拿它报"页面没了"等于**把修到满分报成故障**（2026-11-30 实测 `/screen` 就这么红过一次）
  for (const k of Object.keys(base)) {
    if (byPage.has(k)) continue;
    if (!seenPages || seenPages.has(k)) {
      console.log(`  · ${k} 的${what}已清零（这一页每个控件都被点过），基线里那 ${base[k].length} 条可以 --bless 收掉`);
      continue;
    }
    fail(`基线 ${file} 里有页面 ${k}（${base[k].length} 条），这一轮却在页面上一个控件都没登记到 —— 页面被删了？还是这个角色进不去 / 看不见它了？`);
  }
  if (!addedTotal && !shrankTotal) console.log(`  · ${what}与基线逐键一致（既不涨也不减）`);
}


/** 走查用的测试账号（每次跑现建，跑完随临时库一起消失；名字带随机后缀，外部实例上也不会撞车） */
const stamp = Date.now().toString(36).toUpperCase().slice(-5);
const ACCOUNTS = [
  { role: 'ADMIN', username: 'admin', password: '123456', displayName: '系统管理员' },
  { role: 'WAREHOUSE', username: `walk_wh_${stamp}`, password: 'walk123456', displayName: '走查仓管' },
  { role: 'SALES', username: `walk_sl_${stamp}`, password: 'walk123456', displayName: '走查销售' },
  { role: 'MANAGER', username: `walk_mg_${stamp}`, password: 'walk123456', displayName: '走查主管' },
  { role: 'VIEWER', username: `walk_vw_${stamp}`, password: 'walk123456', displayName: '走查只读' },
];

const want = (process.env.WALK_ROLES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const ROLES_TO_WALK = (want.length ? want : ['ADMIN', 'WAREHOUSE', 'SALES', 'MANAGER', 'VIEWER'])
  .map((r) => ACCOUNTS.find((a) => a.role === r))
  .filter(Boolean);

const BLESS = process.argv.includes('--bless');
/**
 * **档位**。`--quick` 是快档：身份矩阵 + 弹窗枚举 + **除了写明 `tier:'full'` 的那几条之外的每一条流程**，
 * 给 `npm run test:browser` 日常那一跑用；默认全档（`npm run verify` 与手工 `npm run test:walk`）。
 *
 * 为什么这样切：分段计时实测（2026-11-30 晚，`report.md` 的「分段耗时」那一节）——
 * 五轮身份矩阵 71 秒、弹窗枚举 71 秒、真动作流程 335 秒，而流程里「每一页筛选区」一条就占 147 秒。
 * 也就是说耗时几乎全在流程那一段，矩阵与弹窗是"每页扫一遍控件 + 权限收口"的地基，拆不得。
 *
 * **快档不比两条棘轮**（少跑几条流程当然会有一批控件没被点过，那是档位的形状，不是回归），
 * 并且会把这句话打在终端与报告里，免得有人拿一次快档运行当"台账门禁绿了"。
 * 全档仍然跑满 `walk-flows.mjs` 里的每一条流程并比对两条棘轮，`verify` 跑的就是全档 —— 覆盖面一点没少，
 * 只是从"每次界面自检"挪到"发版前"。
 */
const QUICK = process.argv.includes('--quick');
/**
 * 只跑某几条流程（调试用，和 `WALK_ROLES` 同一类开关）：按标签里的片段筛，
 * **逗号分隔可以一次点几条**（变异测试常常要同时看两条流程各自红在哪里）。
 * 开启时**跳过未覆盖棘轮**——少跑几条流程当然会有一批控件没被点过，
 * 这时候报"冒出 N 个从没被操作过的控件"是假故障；但报告里会把这一行显式打出来，
 * 免得有人拿一次筛过的运行当成门禁绿了。
 */
const FLOW_FILTER = (process.env.WALK_FLOW ?? '').trim();
/**
 * **档位规则**：默认每条流程都进快档，只有显式写 `tier:'full'` + `why` 的才挪到"只在发版前跑"。
 * 默认值这样定是有原因的 —— 新加一条流程如果默认不进日常那一跑，"加了门禁"和"跑到了门禁"
 * 就是两件事，而后者没人会去查。反过来要少跑一条必须留下理由。
 *
 * 这两条判定**放在起临时实例之前**：它们只读 `FLOWS` 这个数组，炸得越早越省 ——
 * 挪到流程段要等两分半钟的矩阵与弹窗跑完才报"你没写 why"，那等于没人会去修。
 */
const late = FLOWS.filter((f) => f.tier === 'full' && !String(f.why ?? '').trim());
if (late.length) {
  throw new Error(`这 ${late.length} 条流程标了 tier:'full'（只在发版前跑）却没写 why：`
    + `${late.map((f) => f.label.slice(0, 14)).join(' / ')} —— 不写理由的"为了让自检快一点而少跑一条"就是减覆盖面`);
}
const TIER_FLOWS = QUICK ? FLOWS.filter((f) => f.tier !== 'full') : FLOWS;
if (QUICK && TIER_FLOWS.length * 2 < FLOWS.length) {
  throw new Error(`快档只剩 ${TIER_FLOWS.length}/${FLOWS.length} 条流程（少于一半）—— 拆档不该把日常那一跑拆空，`
    + '要么是有人随手给流程贴了 tier，要么这一档已经名存实亡');
}
const nz = (v) => String(v ?? '').replace(/\s+/g, '');
const OUT = path.resolve('.artifacts', 'walkthrough');
fs.mkdirSync(OUT, { recursive: true });

const walk = await startWalk({ name: 'walk' });
const { inst, problems } = walk;
const ledger = new Ledger();
const fails = [];
const matrix = [];

/**
 * 分段与逐条流程计时。加它的原因很具体：`test:browser` 的大头在这一支，
 * 而"该拆哪一段"以前只能猜 —— 猜错过一次（以为弹窗与矩阵占多数，实测是流程那段占 70%：
 * 矩阵 71 秒 / 弹窗 71 秒 / 流程 335 秒）。档位就按这份数字切，不按感觉。
 * 数字进 `report.md` 的「分段耗时」一节，`docs/工程门禁.md` §一 从那里取，不再手抄。
 */
const phaseMarks = [];
const flowMarks = [];
let markAt = Date.now();
function markPhase(name) {
  phaseMarks.push([name, (Date.now() - markAt) / 1000]);
  markAt = Date.now();
}
/** 页内权限收口的判定次数（防止整段被静默跳过：一条都没判就等于没测） */
let permChecks = 0;
let permAbsentChecks = 0;

const cookieJar = new Map();

/** 走查全程用 read-only 视角：这一支只验"进得去 / 该挡的挡住了 / 控件都在不在"，不写业务数据 */
async function apiAs(account, method, p, body) {
  const r = await fetch(`${inst.base}/api${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookieJar.get(account.username) ? { Cookie: cookieJar.get(account.username) } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  for (const c of r.headers.getSetCookie?.() ?? []) {
    if (c.split(';')[0].startsWith('wms_sid=')) cookieJar.set(account.username, c.split(';')[0]);
  }
  return { status: r.status, data: await r.json().catch(() => null) };
}
function fail(msg) {
  fails.push(msg);
  console.log('  ✗ ' + msg);
}
/**
 * 直达某一页之后读"这一页到底渲染成什么样了"：有内容 / 明确 403 / 正文几乎是空的。
 * 单独抽出来是因为矩阵现在要**轮询**它（见主循环那段），一份判据两处写会漂。
 */
function readPageState(page) {
  return page.evaluate(() => {
    const text = (document.body.innerText || '').replace(/\s+/g, '');
    return {
      denied: text.includes('无访问权限'),
      hasContent: !!document.querySelector('.ant-table, .ant-card, .ant-form, canvas, .ant-statistic'),
      empty: text.length < 60,
    };
  });
}

async function main() {
  console.log(`\n界面走查（身份矩阵 + 控件台账）→ ${inst.base}\n`);

  // 非空断言：角色清单为空 = 这一趟什么都没跑，不能当通过
  if (ROLES_TO_WALK.length < 2) throw new Error(`WALK_ROLES 只剩 ${ROLES_TO_WALK.length} 个角色，走查等于没跑`);

  // 建测试账号（admin 建，走接口；建不出来就直接失败 —— 后面的身份矩阵全靠它们）
  await apiAs(ACCOUNTS[0], 'POST', '/auth/login', { username: 'admin', password: '123456' });
  for (const a of ROLES_TO_WALK.filter((x) => x.role !== 'ADMIN')) {
    const r = await apiAs(ACCOUNTS[0], 'POST', '/users', {
      username: a.username, password: a.password, displayName: a.displayName, role: a.role,
    });
    if (r.status !== 200) throw new Error(`建走查账号 ${a.username}（${a.role}）失败：${r.status} ${JSON.stringify(r.data)?.slice(0, 120)}`);
  }

  for (const acc of ROLES_TO_WALK) {
    const { page } = await walk.openAs(acc.username, acc.password);
    const expected = pagesForRole(acc.role).map((n) => n.key);
    const nav = readNav();

    // 1) 菜单可见集必须等于"这个角色该有的权限对应的页面集合"
    const shown = await page.$$eval('.ant-menu-item', (els) =>
      els.map((e) => (e.textContent || '').replace(/\s+/g, '').trim()).filter(Boolean),
    );
    const wantLabels = new Set(nav.filter((n) => expected.includes(n.key)).map((n) => n.label.replace(/\s+/g, '')));
    const extra = shown.filter((s) => !wantLabels.has(s));
    const missing = [...wantLabels].filter((l) => !shown.includes(l));
    if (extra.length) fail(`[${acc.role}] 菜单里出现了不该有的入口：${extra.join('、')}`);
    if (missing.length) fail(`[${acc.role}] 菜单少了该有的入口：${missing.join('、')}`);
    matrix.push({ role: acc.role, menu: shown.length, expect: wantLabels.size, pages: expected.length });
    console.log(`  ${acc.role}：菜单 ${shown.length} 项（按 shared 的角色权限应为 ${wantLabels.size}），可进页面 ${expected.length}/${nav.length}`);

    // 顶栏（全站共用）也进台账：主题 / 退出 / 全屏 这些没有一条回归网碰过就得有人记着
    const header = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.ant-layout-header button, .ant-layout-header a')];
      return els
        .filter((e) => e.getBoundingClientRect().width > 3)
        .map((e) => (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, '').trim())
        .filter(Boolean)
        .map((t) => ({ key: `按钮|${t.slice(0, 26)}`, kind: '按钮', label: t.slice(0, 26) }));
    });
    ledger.observe('@header', acc.role, header);

    // 2) 每个页面直达 URL：有权 → 真渲染出内容；无权 → 明确的 403，而不是空白或报错
    for (const n of nav) {
      const allowed = expected.includes(n.key);
      await page.goto(`${inst.base}${n.key}`, { waitUntil: 'domcontentloaded' });
      // **轮询到"这一页要么画出内容、要么明说无权限"**，而不是固定等 900 毫秒。
      // 五轮矩阵 × 13 页 = 65 次等待，光睡就 58 秒（分段计时实测整段 71 秒）；
      // 而固定等待这个形状在 `test:browser` 整批跑时已经假红过一次（负载下 1.5 秒不够）。
      // 轮询两头都赢：机器空时 400 毫秒就过，机器忙时最多等 6 秒再按老判据报。
      let state = await readPageState(page);
      const settledAt = Date.now() + 6_000;
      while (!state.denied && !(state.hasContent && !state.empty) && Date.now() < settledAt) {
        await page.waitForTimeout(250);
        state = await readPageState(page);
      }
      if (allowed && state.denied) {
        fail(`[${acc.role}] ${n.key}（${n.label}）有 ${n.perm} 权限却被挡在「无访问权限」—— 菜单与守卫用的是两套判断`);
      }
      if (allowed && !state.hasContent) {
        fail(`[${acc.role}] ${n.key}（${n.label}）本该有权限，却既没有 403 也没有任何内容（空白页？）`);
      }
      if (!allowed && !state.denied) {
        fail(`[${acc.role}] ${n.key}（${n.label}）需要 ${n.perm}，这个角色没有，却直接进得去（守卫漏了？）`);
      }
      if (state.empty && allowed) fail(`[${acc.role}] ${n.key} 正文几乎是空的（<60 字），页面可能根本没渲染`);

      if (allowed) {
        const items = await inventory(page);
        if (items.length === 0) fail(`[${acc.role}] ${n.key} 上一个可操作控件都没扫到 —— 台账在这页是瞎的，不算通过`);
        ledger.observe(n.key, acc.role, items);
        // 页内控件的权限收口（菜单与 403 之外的那一半矩阵）
        for (const ctl of PERMISSION_CONTROLS) {
          if (ctl.page !== n.key) continue;
          const want = hasPermission(acc.role, ctl.perm);
          const hit = items.find((i) => i.kind === ctl.kind && nz(i.label).includes(nz(ctl.label)));
          permChecks += 1;
          if (ctl.mode === 'absent') {
            permAbsentChecks += 1;
            if (want && !hit) {
              fail(`[${acc.role}] ${n.key} 上应有「${ctl.label}」（这个角色有 ${ctl.perm}），却没扫到 —— 收口条件写反了？`);
            }
            if (!want && hit) {
              fail(
                `[${acc.role}] ${n.key} 出现了「${ctl.label}」，但这个角色没有 ${ctl.perm} —— `
                + '页内按钮没按权限收口（点下去只会得到一个用户看不懂的 403）',
              );
            }
          } else {
            if (!hit) {
              fail(`[${acc.role}] ${n.key} 上找不到「${ctl.label}」，这条权限断言的标签或种类该更新了`);
              continue;
            }
            const disabled = await page
              .locator('button', { hasText: hit.label })
              .first()
              .isDisabled()
              .catch(() => undefined);
            if (want && disabled === true) fail(`[${acc.role}] ${n.key} 的「${ctl.label}」被禁用了，但这角色有 ${ctl.perm}`);
            if (!want && disabled === false) fail(`[${acc.role}] ${n.key} 的「${ctl.label}」可点，但这个角色没有 ${ctl.perm}`);
          }
        }
      }
    }
    markPhase(`身份矩阵 ${acc.role}`);
  }

  // 笔 2 之一：把每页的门窗推开看一眼。笔 1 的台账只扫"直达页面"时可见的控件，
  // 而缺陷最密的地方住在弹窗里（编辑串值、限容回填、日期默认值全都是），
  // 所以这里逐个打开 → 登记弹窗里的控件 → 一律取消关掉。
  try {
    const admin = ACCOUNTS[0];
    const { page } = await walk.openAs(admin.username, admin.password);
    await runDialogs({
      page, baseUrl: inst.base, ledger, role: "ADMIN",
      dialogs: DIALOGS, forbidden: WALK_ASK, fail, info: (m) => console.log(m),
    });
  } catch (err) {
    fail(`弹窗枚举段整体失败：${String(err.message).split('\n')[0]}`);
  }
  markPhase('弹窗枚举');

    // 两条真动作，证明这套 API 写得下流程（不是只能看不能动）。
  // 崩在这里也要往下走：身份矩阵与台账已经跑完，直接抛出去就等于把已经拿到的结论一起扔掉
    try {
    await flows();
  } catch (err) {
    fail(`流程段整体失败（前面的矩阵与台账仍然有效）：${String(err.message).split('\n')[0]}`);
  }
  markPhase('真动作流程');

  report();
}

/**
 * 跑 `walk-flows.mjs` 里的真动作。每个角色各用一个上下文（会话是 Cookie），
 * 一条流程炸了不影响其它条 —— 崩掉的流程会红在那里，而不是把整段带走。
 */
async function flows() {
  const byRole = new Map();
  const frags = FLOW_FILTER.split(',').map((x) => x.trim()).filter(Boolean);
  const picked = frags.length ? TIER_FLOWS.filter((f) => frags.some((x) => f.label.includes(x))) : TIER_FLOWS;
  if (FLOW_FILTER && picked.length === 0) {
    throw new Error(`WALK_FLOW="${FLOW_FILTER}" 一条流程都没匹配上（本档 ${TIER_FLOWS.length} 条：`
      + `${TIER_FLOWS.map((f) => f.label.slice(0, 14)).join(' / ')}）`);
  }
  if (FLOW_FILTER) console.log(`  ! WALK_FLOW 只跑 ${picked.length}/${TIER_FLOWS.length} 条流程，本轮的未覆盖棘轮跳过比对`);
  if (QUICK) {
    console.log(`  · 快档（--quick）：${picked.length}/${FLOWS.length} 条流程（只在发版前跑的：`
      + `${FLOWS.filter((f) => f.tier === 'full').map((f) => f.label.split('：')[0].slice(0, 12)).join('、')}）；两条棘轮本轮不比对`);
  }
  for (const f of picked) {
    const acc = ACCOUNTS.find((a) => a.role === f.role) ?? ACCOUNTS[0];
    if (!ROLES_TO_WALK.some((x) => x.role === acc.role)) continue;
    if (!byRole.has(acc.role)) {
      const { page } = await walk.openAs(acc.username, acc.password);
      // 接口侧要单独登录一次：浏览器上下文里的会话不在 node 这边的 Cookie 罐里，
      // 不登录就会把 401 读成"数据不存在"，于是工装自己的错被报成产品缺陷
      const lg = await apiAs(acc, 'POST', '/auth/login', { username: acc.username, password: acc.password });
      if (lg.status !== 200) {
        throw new Error(`走查账号 ${acc.username}（${acc.role}）接口登录失败：${lg.status} ${JSON.stringify(lg.data)?.slice(0, 100)}`);
      }
      byRole.set(
        acc.role,
        makeToolkit({
          page,
          role: acc.role,
          ledger,
          apiCall: async (u) => (await apiAs(acc, 'GET', u)).data,
          apiCallPost: async (u, body) => (await apiAs(acc, 'POST', u, body)).data,
          baseUrl: inst.base,
          fail,
          WAIT,
          planReject: walk.planReject,
        }),
      );
    }
    const t = byRole.get(acc.role);
    const t0 = Date.now();
    try {
      const note = await f.run(t);
      console.log(`  [${acc.role}] ${f.label.split('，')[0]} OK${note ? `（${note}）` : ''}`);
    } catch (err) {
      // Playwright 的超时信息**关键部分在第 2、3 行**（`locator.click: Timeout …`
      // 后面才是"waiting for locator(...)"与它实际解析到的元素）—— 只印第一行等于
      // 报了一个"点不动"却不说是哪个点不动，每次都得重跑一遍才知道（2026-11-30 就是这样）
      fail(`[${acc.role}] 流程「${f.label}」走不下去：${String(err.message).split('\n').slice(0, 3).join(' ⏎ ').slice(0, 1400)}`);
    } finally {
      flowMarks.push([`[${acc.role}] ${f.label.split('，')[0]}`, (Date.now() - t0) / 1000]);
    }
  }
}

function report() {
  // 报告里"未覆盖基线"那一列取自键名基线的条数（读同一个文件，不是第二处真相）
  const baseOf = fs.existsSync(BASE_FILE) ? JSON.parse(fs.readFileSync(BASE_FILE, 'utf8')) : {};
  const untouched = ledger.untouched();
  const stats = ledger.statsByPage();
  const seenTotal = [...stats.values()].reduce((a, b) => a + b.seen, 0);
  const touchedTotal = [...stats.values()].reduce((a, b) => a + b.touched, 0);
  // 按角色分列：光有"点过 N 个"回答不了下一个问题 —— **日常用这套系统的是仓管**，
  // 这 N 个里有几个其实只有 admin 摸得到？（以前这个区别根本看不见，台账只有一个总数。）
  const byRoleTouched = ledger.statsByRole();
  const roleLine = [...byRoleTouched.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(' / ');
  const adminOnly = ledger.singleRoleTouched('ADMIN');
  const adminOnlyList = adminOnly.map((v) => `${v.pageKey}::${normKey(v.key)}`);
  // 台账只记走查自己的操作，`ui-check` 那几支各记各的账 —— 不补这一句，"未覆盖 N 个"
  // 就会被读成"N 个东西没人测"，而其中一批其实天天被别人点着（导出、保存设置、筛选重置…）。
  const ext = namesReferencedElsewhere(new URL(import.meta.url).pathname);
  if (ext.names.size < 40) {
    console.log(`  ! 交叉引用只提取到 ${ext.names.size} 个名字（少于 40）—— 提取写法该修了，下面那句"别处引用过"不可信`);
  }
  const referenced = (key) => referencedElsewhere(key.slice(key.indexOf('|') + 1), ext.names);

  // 未覆盖分三类报：**有名字旁证的** / **本判据判不了的弹窗主按钮** / **剩下的才是真欠账**。
  // 混成一个数，就要么虚报覆盖面、要么虚报欠账。（放在这里而不是报告那一段：
  // 上一版写在 `report.md` 之后，前面的表格先引用了它 —— `const` 的暂时性死区当场炸。）
  const refTotal = untouched.filter(referenced).length;
  const refPct = ((refTotal / Math.max(1, untouched.length)) * 100).toFixed(0);
  const primaryTotal = untouched.filter((k) => !referenced(k) && isDialogPrimary(k)).length;
  const realGap = untouched.length - refTotal - primaryTotal;

  // 登记过"就该被拒"的请求如果没发生，说明断言放错了位置（或者那条分支根本走不到）——
  // 这比漏登记更隐蔽：流程显示 ✓，实际什么都没测
  if (walk.planned?.length) {
    fail(`登记了 ${walk.planned.length} 条"预期被拒"的请求但没有发生：`
      + walk.planned.map((x) => `${x.method} ${x.url}`).join('、'));
  }

  // 权限收口那段必须真的判过：一次没判 = 表格写错了页面或标签，静默通过比不测更糟
  // 期望次数 = 每条断言 ×「能进那一页的角色」数（进不去的角色走的是 403 分支，本来就不该判）
  const permExpected = PERMISSION_CONTROLS.reduce(
    (acc, ctl) => acc + ROLES_TO_WALK.filter((a) => pagesForRole(a.role).some((n) => n.key === ctl.page)).length,
    0,
  );
  if (permChecks < permExpected) {
    fail(`页内权限收口只判了 ${permChecks} 次，应为 ${permExpected} 次（${PERMISSION_CONTROLS.length} 条 × ${ROLES_TO_WALK.length} 个角色）—— `
      + '多半是某条断言的 page/kind/label 对不上界面了');
  }
  if (permAbsentChecks === 0) fail('权限收口里 `absent` 那几种一个都没判到（角色进不去那些页？还是标签全变了）');

  // 台账自己不能是空的：空台账 = 扫不到控件 = 这条门禁在骗人
  if (seenTotal < 60) {
    console.log('\n✗ 台账只登记到 ' + seenTotal + ' 个控件（少于 60），说明控件扫描没干活，本次不算通过');
    process.exitCode = 1;
  }

  // 判据是**键名集合**，不是条数：`+` 那一侧点名到控件，"盖掉一个旧的、冒出一个新的"
  // 这种条数不变的变化就藏不住了。基线缺页面同样要红（新增页面没登记 = 那一页没人管）。
  const byPage = ledger.untouchedByPage();

  // 「点过」必须说得出是谁点的。这一条不是格式问题：`touch()` 以前不带角色，
  // 于是"50 个控件点过"里有多少其实只有 admin 摸得到、仓管的动线到底走没走通，一律看不见。
  const unclaimed = ledger.unclaimed();
  if (unclaimed.length) {
    fail(`${unclaimed.length} 个控件记了"已操作"却不知道被谁点的：${unclaimed.slice(0, 6).join('、')}`
      + '（`ledger.touch()` 少了第三个参数，按角色分列的口径就废了）');
  }
  const seenPages = ledger.pagesSeen();
  if (seenPages.size < 10) throw new Error(`台账只登记到 ${seenPages.size} 个页面的控件（少于 10）—— 扫描没干活，"页面没了"那条判据会跟着失真`);
  syncBaseline({ file: BASE_FILE, byPage, what: '从没被操作过', minKeys: 60, seenPages });
  // 第二条棘轮：仓管**进得去的那些页面上、却没被仓管自己点过**的控件。它比总数更能说明问题 ——
  // "点过 103 个"里如果 72 个只有 admin 点过，那仓管日常那条线其实没验完
  const whPages = new Set(pagesForRole('WAREHOUSE').map((n) => n.key).concat('@header'));
  const byWh = ledger.untouchedInPages('WAREHOUSE', whPages);
  const whTotal = [...byWh.values()].reduce((a, v) => a + v.length, 0);
  fs.writeFileSync(path.join(OUT, 'warehouse-untouched.txt'), [...byWh.entries()].map(([k, v]) => `${k}::${v.join('\n')}`).join('\n') + '\n');
  if (!ROLES_TO_WALK.some((a) => a.role === 'WAREHOUSE')) {
    console.log('\n· 本轮没跑 WAREHOUSE 角色（WALK_ROLES 筛掉了），仓管动线棘轮跳过比对');
  } else {
    syncBaseline({ file: WH_FILE, byPage: byWh, what: '仓管看得见却没点过', minKeys: 10, seenPages });
  }
  fs.writeFileSync(path.join(OUT, 'untouched.txt'), untouched.join('\n') + '\n');
  // 「只有 ADMIN 点过」以前只在报告里露前 14 条，剩下那几十条要重跑一次才看得到 ——
  // 清这笔账时要逐条对着界面判断"仓管到底用不用得上"，所以整份落盘
  fs.writeFileSync(path.join(OUT, 'admin-only.txt'), adminOnlyList.join('\n') + '\n');
  fs.writeFileSync(
    path.join(OUT, 'report.md'),
    [
      '# 界面走查报告',
      '',
      `临时实例 ${inst.base}｜角色 ${ROLES_TO_WALK.map((a) => a.role).join('/')}｜`
      + `档位 ${QUICK ? '快档（--quick，不比棘轮）' : '全档'}｜`,
      `控件 ${seenTotal} 个（按「页面 × 控件」计，不分角色），本轮被实际点过 ${touchedTotal} 个，未覆盖 ${untouched.length} 个`,
      '',
      '## 身份矩阵',
      '',
      '| 角色 | 菜单项 | 应为 | 可进页面 | 总页面 |',
      '|---|---|---|---|---|',
      ...matrix.map((m) => `| ${m.role} | ${m.menu} | ${m.expect} | ${m.pages} | ${readNav().length} |`),
      '',
      '## 每页控件',
      '',
      '| 页面 | 看见 | 点到 | 未覆盖基线 | 其中别处引用过 |',
      '|---|---|---|---|---|',
      ...[...stats.entries()].map(
        ([k, v]) =>
          `| ${k} | ${v.seen} | ${v.touched} | ${(baseOf[k] ?? []).length || '—'} | `
          + `${(byPage.get(k) ?? []).filter(referenced).length}/${(byPage.get(k) ?? []).length} |`,
      ),
      '',
      '## 未覆盖清单',
      '',
      '完整键名见 `untouched.txt`（格式 `页面::种类|文本`。键**不分角色** —— 同一个按钮谁点过都算测过，是同一段代码；',
      '但每次操作都记了是谁点的，所以下面那节能单独看出"只有 admin 摸得到的入口"）。',
      '',
      `未覆盖分三类：别处引用过 ${refTotal} 个、弹窗主按钮 ${primaryTotal} 个（别处按类名点，本判据判不了）、`
      + `**谁都没碰过 ${realGap} 个**。"别处引用过"= 该控件的名字出现在 ${ext.files.join(' / ')} 的选择器里；台账只记走查自己点过的东西，`,
      '所以这个比例只用来防止把「未覆盖 N 个」读成「N 个没人测过」。**引用不等于点成功**，两边判据不同。',
      '',
      '## 按角色分列',
      '',
      `各角色点过的控件数（同一个控件谁点过都算，所以之和可以大于"点过"总数）：${roleLine || '一个都没记上'}。`,
      '',
      `只有 ADMIN 点过、其它角色从没碰的 ${adminOnly.length} 个：`
      + `${adminOnlyList.slice(0, 14).join('、')}${adminOnly.length > 14 ? ` …另有 ${adminOnly.length - 14} 个` : ''}。`,
      '',
      '这一列不是缺陷清单，是**下一步该补哪条动线的依据**：仓管天天要用、却只有管理员那条流程点过的入口，',
      '说明从他那条路径从来没验证过（菜单和 403 只证明"进不去"，不证明"进得去的人做得完这件事"）。',
      '',
      `**仓管动线棘轮**：仓管看得见、却从没被仓管自己点过的控件 **${whTotal} 个**，`
      + `逐键钉在 ${WH_FILE}（只许变短）。口径写在 \`untouchedInPages()\`：`,
      '仓管**进不去的页面**与**被权限收口掉的页面级按钮**都不算他的账（那是永远修不掉的一笔），'
      + '但**弹窗 / 抽屉里的控件一律算** —— 浮层只有打开后才存在，"这一轮是谁推开的"不代表谁能看见它，'
      + '所以按 roles 排除会把 admin 那几扇弹窗里的按钮从仓管账上抹掉。'
      + '结果是这个数只会**低估**仓管动线的覆盖、不会高估。',
      '',
      '## 分段耗时',
      '',
      `阶段：${phaseMarks.map(([n, s]) => `${n} ${s.toFixed(0)}s`).join(' ｜ ')}`
      + `（这些段之和 ${phaseMarks.reduce((a, [, s]) => a + s, 0).toFixed(0)}s；`
      + '起临时实例与构建前端另见日志开头）',
      '',
      `流程按耗时排序（前 8）：${[...flowMarks].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, s]) => `${n} ${s.toFixed(0)}s`).join('、')}`,
      '',
      '## 问题',
      '',
      ...(fails.length ? fails.map((f) => `- ${f}`) : ['- 无']),
      '',
      ...(problems.length ? ['## 运行期报错（console / pageerror / 4xx5xx）', '', ...problems.map((p) => `- ${p}`)] : []),
      '',
    ].join('\n'),
  );

  const all = fails.concat(problems);
  console.log(
    `\n台账：${seenTotal} 个控件被登记，${touchedTotal} 个被实际操作过（${((touchedTotal / Math.max(1, seenTotal)) * 100).toFixed(0)}%）` +
      `；未覆盖 ${untouched.length} 个：${refTotal} 个（${refPct}%）在别的界面自检里被引用过、`
      + `${primaryTotal} 个是弹窗主按钮（别处按类名点，本判据判不了）、剩下 ${realGap} 个谁都没碰过` +
      `（出处：${ext.files.join(' / ')}；"引用过"= 那支自检的选择器里出现这个名字，不等于点成功）` +
      `；清单 → .artifacts/walkthrough/untouched.txt`,
  );
  console.log(
    `按角色分列：${roleLine || '一个都没记上'}（同一个控件谁点过都算，之和可以大于"点过"总数）；`
      + `其中 ${adminOnly.length} 个只有 ADMIN 点过 —— 那是"仓管日常要用、我们从他那条动线从没走通过"的候选清单`,
  );
  console.log(
    `仓管动线：他**看得见**却从没被他自己点过的控件 ${whTotal} 个`
      + `（清单 → .artifacts/walkthrough/warehouse-untouched.txt；棘轮 → ${WH_FILE}，只许变短）`,
  );
  console.log(`角色权限档位对得上：${Object.keys(ROLE_PERMISSIONS).join('/')}（依据 shared/constants.ts）`);
  console.log(
    `分段耗时：${phaseMarks.map(([n, s]) => `${n} ${s.toFixed(0)}s`).join(' ｜ ')}`
    + `；最慢的五条流程 ${[...flowMarks].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, s]) => `${n} ${s.toFixed(0)}s`).join('、')}`,
  );
  if (all.length) {
    console.log(`\n发现 ${all.length} 个问题：`);
    for (const f of all.slice(0, 15)) console.log('  - ' + f);
    if (all.length > 15) console.log(`  … 另有 ${all.length - 15} 个，见 .artifacts/walkthrough/report.md`);
    process.exitCode = 1;
  } else if (!process.exitCode) {
    console.log('\n✓ 走查通过（身份矩阵一致，台账未覆盖条数没有变长）');
  }
  console.log('报告：.artifacts/walkthrough/report.md');
}

try {
  await main();
} finally {
  await walk.stop();
}
