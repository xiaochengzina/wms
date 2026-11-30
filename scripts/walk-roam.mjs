/**
 * 界面走查（笔 3）：**带种子的随机漫游** —— 撞我没想到的组合。
 *
 * 笔 1/笔 2 的表都是手写的：我能想到"退货入库该放回原库位"，却想不到
 * "先点导出、不关下拉、再点作废确认框的取消、然后翻页"。界面上的坑恰恰长在这种顺序里
 * （这一轮光是我自己撞见的就是"遮罩没关 → 后面全线超时"、"编辑弹窗串值"那一类）。
 *
 * 三条设计决定这套工装能不能留下来常用：
 *
 * 1. **种子必带、必印、必可复现**。随机自检最坏的坏处不是"偶尔红"，而是
 *    "红了没人能复现"，于是所有人学会的第一件事就是再跑一遍当它没红。
 *    这里不用 `Math.random()`，用自己播种的 mulberry32；种子同时打在输出与报告里。
 * 2. **先覆盖后随机**：没试过的控件先进队列，队列空了才真随机。纯随机会在同几个按钮上
 *    点十几遍，而"从没被点过的那个"才是出事的那个（顺带把笔 1 台账未覆盖那一堆吃下去）。
 * 3. **禁点名单 + 跳过的数量要打印出来**。悄悄缩小的动作池 = 悄悄降低的覆盖率。
 *    真正会毁数据的入口（恢复 / 升级 / 回到上一版 / 下载）从不点；
 *    删除 / 停用 / 作废**只开确认框然后取消** —— 它们的界面表现正是要看的东西。
 *
 * 用法：`npm run test:roam`（默认 90 步）
 *      `ROAM_STEPS=400 ROAM_SEED=123 npm run test:roam`
 */
import fs from 'node:fs';
import path from 'node:path';
import { startWalk, readNav, pagesForRole, inventory } from './lib/walk.mjs';

// 默认用**固定种子**：门禁必须是确定的 —— 随机门禁一旦"偶尔红"，大家学会的第一件事
// 就是再跑一遍当它没红（`integrity-fuzz` 那条随机红就是这么教坏人的）。
// 想要探索性的一轮，显式 `ROAM_SEED=random`（跑完报告里照样印出当时那个种子，能复现）。
const SEED = process.env.ROAM_SEED
  ? (process.env.ROAM_SEED === 'random' ? Date.now() % 1_000_000 : Number(process.env.ROAM_SEED))
  : 20261129;
const STEPS = Number(process.env.ROAM_STEPS ?? 90);
const ROLES = (process.env.ROAM_ROLES ?? 'ADMIN,WAREHOUSE').split(',').filter(Boolean);
const OUT = path.resolve('.artifacts', 'walkthrough');

/** 永不点（会毁数据 / 会起停进程 / 会下载大文件）。跳过的次数会打印，不静默 */
// 「修改密码」是这次加进来的：台账现在会扫到下拉里的菜单项（`菜单项` 这个种类），
// 漫游就会点到它 → 往两个密码框填怪值 → 点「确认修改」→ 后端如实回 400。
// 那是**正确行为**，但按分档判据会被记成"界面放行了后端拒绝的输入"—— 噪声一条。
// 改密的界面行为由 `walk-flows` 那条真流程守（填错原密码必须被拒），这里禁点。
const FORBIDDEN = ['恢复数据', '选择升级包', '检查升级包', '回到上一版', '下载', '退出', '登出', '修改密码'];

/** 无害填充值：真实的编码片段让"填了之后才有结果"那类控件往下走一步 */
const FILL_WORDS = ['A-01', 'i7', '16', 'HP', '0001', '测试'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];

const trace = [];
const problems = [];
let skippedDisabled = 0;
/**
 * "台账里有、页面上找不到"的次数。这两个数必须分开看：
 * 不可点（禁用 / 前置条件没满足）是产品的正常状态；**找不到**几乎一定是工装的定位口径
 * 与台账口径不同源 —— 混成一个数就会把工装自己的错读成"这一页没东西可点"。
 */
let skippedMissing = 0;
let overlaysOpened = 0;
let executed = 0;

function bad(msg) {
  problems.push(msg);
  console.log('  ✗ ' + msg);
}
function ok(msg) {
  console.log('  ✓ ' + msg);
}

const walk = await startWalk({ name: 'roam' });
const { inst } = walk;
fs.mkdirSync(OUT, { recursive: true });

const jar = new Map();
async function api(username, url, body) {
  const r = await fetch(`${inst.base}/api${url}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(jar.get(username) ? { Cookie: jar.get(username) } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  for (const c of r.headers.getSetCookie?.() ?? []) if (c.split(';')[0].startsWith('wms_sid=')) jar.set(username, c.split(';')[0]);
  return { status: r.status, data: await r.json().catch(() => null) };
}

async function main() {
  console.log(`\n界面随机漫游 → ${inst.base}｜种子 ${SEED}｜步数 ${STEPS}｜角色 ${ROLES.join('/')}`);
  console.log(`  （复现这一次：ROAM_SEED=${SEED} ROAM_STEPS=${STEPS} npm run test:roam）`);

  const nav = readNav();
  if (nav.length < 8) throw new Error(`导航只有 ${nav.length} 项，随机没东西可选`);
  if (STEPS < 20) throw new Error(`ROAM_STEPS=${STEPS} 太小，这种跑法测不出东西，别当跑过`);

  const adminLogin = await api('admin', '/auth/login', { username: 'admin', password: '123456' });
  if (adminLogin.status !== 200) throw new Error('admin 登录失败，随机漫游没法开始');
  const whName = `roamwh${String(SEED).slice(-4)}`;
  const created = await api('admin', '/users', { username: whName, password: 'roam123456', displayName: '漫游仓管', role: 'WAREHOUSE' });
  if (created.status !== 200) throw new Error(`建漫游账号失败：${created.status} ${JSON.stringify(created.data)?.slice(0, 120)}`);
  await api(whName, '/auth/login', { username: whName, password: 'roam123456' });

  // 对账基线：漫游只开确认框再取消，不该把账点乱
  const beforeIssues = fingerprint((await api('admin', '/stock/verify')).data);

  const sessions = [];
  for (const role of ROLES) {
    const acc = role === 'ADMIN' ? { username: 'admin', password: '123456' } : { username: whName, password: 'roam123456' };
    const s = await walk.openAs(acc.username, acc.password);
    s.role = role;
    s.pages = pagesForRole(role).map((n) => n.key);
    s.tried = new Set();
    s.forbidden = 0;
    sessions.push(s);
  }

  const visited = new Set();
  let step = 0;
  for (; step < STEPS; step++) {
    const s = sessions[step % sessions.length];
    const pageKey = pick(s.pages);
    await s.page.goto(`${inst.base}${pageKey}`, { waitUntil: 'domcontentloaded' });
    await s.page.waitForTimeout(700);
    visited.add(pageKey);

    const items = await inventory(s.page);
    const allowed = items.filter((i) => !FORBIDDEN.some((f) => (i.label ?? '').includes(f)));
    s.forbidden += items.length - allowed.length;
    const fresh = allowed.filter((i) => !s.tried.has(i.key));
    const target = fresh.length ? pick(fresh) : (allowed.length ? pick(allowed) : null);
    if (!target) {
      bad(`${pageKey} 上一个可登记的控件都没有（这一页没渲染？）`);
      continue;
    }
    s.tried.add(target.key);

    const note = `${String(step + 1).padStart(3, '0')} ${s.role} ${pageKey} ${target.kind}「${target.label}」`;
    // 监听器写的每一条都会带上这个标记 —— 跑完才发现的 console 错，没步号就等于没法复现
    s.tag.mark = note;
    try {
      const acted = await actOn(s.page, target);
      if (acted === 'disabled') {
        skippedDisabled += 1;
        trace.push(note + ' → 跳过（当前不可点：禁用或还没满足前置条件）');
      } else if (acted === 'missing') {
        skippedMissing += 1;
        trace.push(note + ' → 台账里有但页面上找不到（定位口径与台账不同源？还是这一步之间它真消失了）');
      } else {
        executed += 1;
        if (acted === 'dialog') overlaysOpened += 1;
        trace.push(note + (acted === 'dialog' ? ' → 开窗' : ''));
      }
      await settleChecks(s.page, pageKey, note);
      await closeOverlays(s.page);
    } catch (err) {
      bad(`${note} 操作炸了：${String(err.message).split('\n')[0]}`);
      trace.push(note + ' → 抛错');
      await s.page.screenshot({ path: path.join(OUT, `roam-step-${step + 1}.png`) }).catch(() => undefined);
    }
    s.tag.mark = s.role;
  }

  const triedTotal = sessions.reduce((a, s) => a + s.tried.size, 0);
  const forbiddenTotal = sessions.reduce((a, s) => a + s.forbidden, 0);
  ok(`执行 ${executed} 步（禁用 ${skippedDisabled} 个、台账里有但找不到 ${skippedMissing} 个），试过 ${triedTotal} 个不同控件，开过 ${overlaysOpened} 次窗，走过 ${visited.size} 个页面`);
  console.log(`  （按禁点名单跳过 ${forbiddenTotal} 次：${FORBIDDEN.join(' / ')}）`);

  if (executed < STEPS * 0.6) bad(`只真的执行了 ${executed} / ${STEPS} 步（六成都不到），这一轮不算跑完`);
  // 「找不到」比真执行的还多，说明台账与定位两套口径已经对不上 —— 这比漏测更糟：
  // 漫游看起来跑得很欢，实际只在一小撮控件上打转
  if (skippedMissing > executed) {
    bad(`${skippedMissing} 次「台账里有但找不到」多于执行的 ${executed} 步：定位口径与台账口径不同源，先修工装再信它的结论`);
  }
  if (triedTotal < 25) bad(`只试过 ${triedTotal} 个控件（少于 25），动作池可能一直是空的`);
  if (overlaysOpened < 3) bad(`整轮只开过 ${overlaysOpened} 次弹窗，弹窗类入口基本没撞到`);
  if (visited.size < 6) bad(`只走过 ${visited.size} 个页面（少于 6 个），随机没铺开`);

  const afterIssues = fingerprint((await api('admin', '/stock/verify')).data);
  const newIssues = afterIssues.filter((x) => !beforeIssues.includes(x));
  if (newIssues.length) bad(`随机漫游之后对账冒出新问题：${newIssues.slice(0, 4).join(' ; ')}`);
  else ok('漫游之后对账没有冒出新问题（界面点一通不会把账点乱）');

  // 运行期报错分三类判，别一律当 bug、也别一律放过：
  //  · 5xx / pageerror / console 错 = 真出问题
  //  · **读**请求的 4xx = 漫游故意填的怪值（把"A-01"当序列号去查）本来就该回 404，
  //    报成红只会教人忽略红字（这一条是实测撞出来的：单据中心查 A-01 → 404）
  //  · **写**请求的 4xx = 界面放行了后端拒绝的提交，属于真缺陷（"界面能点、后端说不"）
  const hard = [];
  const expected4 = [];
  for (const it of walk.issues) {
    if (it.kind !== 'http') hard.push(`[${it.kind}:${it.role}] ${it.text}`);
    else if (it.status >= 500) hard.push(`[http ${it.status}:${it.role}] ${it.method} ${it.url}`);
    else if (it.method === 'GET') expected4.push(`${it.status} ${it.url.split('/api/')[1]}`);
    else hard.push(`[写请求被拒 http ${it.status}:${it.role}] ${it.method} ${it.url} —— 界面不该放行`);
  }
  if (expected4.length) {
    console.log(`  · ${expected4.length} 次"查不到东西"的 4xx 属预期（漫游填的是 A-01 这类怪值）：${[...new Set(expected4)].slice(0, 4).join(' ; ')}`);
  }
  if (hard.length) bad(`运行期报错 ${hard.length} 条：\n      ${hard.slice(0, 8).join('\n      ')}`);

  fs.writeFileSync(path.join(OUT, 'roam-trace.txt'), trace.join('\n') + '\n');
  fs.writeFileSync(
    path.join(OUT, 'roam.md'),
    [
      '# 界面随机漫游报告',
      '',
      `种子 **${SEED}**｜计划 ${STEPS} 步｜真执行 ${executed}｜禁用 ${skippedDisabled}｜找不到 ${skippedMissing}｜不同控件 ${triedTotal}｜开过窗 ${overlaysOpened}｜走过 ${visited.size} 个页面`,
      '',
      `复现：\`ROAM_SEED=${SEED} ROAM_STEPS=${STEPS} npm run test:roam\``,
      '',
      '## 禁点名单（从没被点过，按名单跳过 ' + forbiddenTotal + ' 次）',
      '',
      FORBIDDEN.map((f) => `- ${f}`).join('\n'),
      '',
      '## 问题',
      '',
      ...(problems.length ? problems.map((p) => `- ${p}`) : ['- 无']),
      '',
      `（另有 ${expected4.length} 次读请求 4xx 判为预期：漫游往序列号框里填的是 \`A-01\` 这类怪值，查不到本来就该回 404。）`,
      '',
      '## 步序',
      '',
      '见 `roam-trace.txt`：每行「步号 角色 页面 种类「控件」→ 结果」。',
      '',
    ].join('\n'),
  );

  if (problems.length) {
    console.log(`\n发现 ${problems.length} 个问题：`);
    for (const p of problems.slice(0, 12)) console.log('  - ' + p.split('\n')[0]);
    if (problems.length > 12) console.log(`  … 另有 ${problems.length - 12} 个，见 roam.md`);
    console.log(`\n种子 ${SEED} —— 复现：ROAM_SEED=${SEED} ROAM_STEPS=${STEPS} npm run test:roam`);
    process.exitCode = 1;
  } else {
    console.log('\n✓ 随机漫游没抓到东西（这不代表没问题，只代表这个种子下没崩）');
  }
  console.log('报告：.artifacts/walkthrough/roam.md｜步序：roam-trace.txt');
}

/** 一个动作要么"真做了"、要么"当时不可点"，不能把"点不到"报成产品缺陷 */
async function actOn(page, it) {
  const wasDialogs = await page.locator('.ant-modal-wrap:visible, .ant-drawer-open').count();
  const loc = locatorFor(page, it); // 定位口径只有一处（见 locatorFor），动作口径在这里
  if (!loc) return 'missing';
  if ((await loc.count()) === 0) return 'missing';
  if (!(await loc.isVisible().catch(() => false))) return 'missing';
  if (['按钮', '链接', '可点格子', '标签页', '分段'].includes(it.kind) && !(await loc.isEnabled().catch(() => false))) {
    return 'disabled';
  }

  switch (it.kind) {
    case '文本框':
    case '输入框':
    case '搜索框': {
      if (it.kind === '输入框' && /日期/.test(it.label)) break; // 日期框要走面板选，留给笔 4
      await loc.fill(pick(FILL_WORDS));
      if (rand() < 0.5) await loc.press('Enter');
      break;
    }
    case '下拉':
      await loc.click({ timeout: 8_000 });
      await page.waitForTimeout(400);
      {
        const opt = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content').first();
        if ((await opt.count()) > 0) await opt.click({ timeout: 6_000 }).catch(() => page.keyboard.press('Escape'));
        else await page.keyboard.press('Escape');
      }
      break;
    default:
      // 复选框 / 单选 / 开关 / 按钮 / 链接 / 格子 / 标签页 / 分段：一律 click。
      // （复选框以前走 fill —— Playwright 对 checkbox 只有 check/uncheck，
      //   那条 fill 会一直等到 30 秒超时，看起来完全像"页面卡死"）
      await loc.click({ timeout: 8_000 });
  }
  await page.waitForTimeout(500);
  return (await page.locator('.ant-modal-wrap:visible, .ant-drawer-open').count()) > wasDialogs ? 'dialog' : 'done';
}

/**
 * 台账里的 label 是按 `aria-label → placeholder → 可见文本` 的优先级取的，
 * 所以定位**必须按同一套优先级**回去找 —— 否则会出现"台账说有这个控件、页面上点不到"，
 * 而报出来的话是"这一步之间它消失了"，把工装自己的错说成产品状态。
 * （第一版就是这样：可点格子的 label 来自 aria-label，我却用可见文本去 filter，55 个控件全被误判。）
 *
 * 一律加 `:visible`：`.first()` 取到的可能是隐藏副本（弹窗里没打开的那份）。
 */
function locatorFor(page, it) {
  const text = (it.label ?? '').replace(/\s+/g, ' ').trim();
  const short = text.slice(0, 10).replace(/["\\]/g, '');
  switch (it.kind) {
    case '标签页':
      return page.locator('.ant-tabs-tab:visible').filter({ hasText: short }).first();
    case '分段':
      return page.locator('.ant-radio-button-wrapper:visible').filter({ hasText: short }).first();
    case '开关':
      return page.locator('.ant-switch:visible').first();
    case '复选框':
      return page.locator('input[type=checkbox]:visible').first();
    case '单选':
      return page.locator('input[type=radio]:visible').first();
    case '下拉': {
      if (!short || short === '(无名)') return page.locator('.ant-select:visible').first();
      // 三种认法依次兜底：自己的可见文本、内部 `aria-label`、Form.Item / `label[for]` 的标签。
      // 台账的下拉身份**优先取静态标识**（aria-label / 标签）而不是文本 —— 占位符在选中之后会被清空，
      // 按文本命全会让同一个控件在漫游里"时隐时现"（`lib/walk.mjs` 的 `resolveSelect` 同一套两级兜底）。
      // 只按文本一种找法时，这些下拉在漫游里一律算 `missing`：**不报错，只是从来没被点过**
      const safe = short.replace(/["\\]/g, '');
      // （`short` 是截断过的，所以后两种用**包含**匹配而不是全等：全等会让长标签的下拉永远 missing）
      return page.locator('.ant-select:visible').filter({ hasText: short })
        .or(page.locator(`.ant-select:visible:has([aria-label*="${safe}"])`))
        .or(page.locator(`.ant-form-item:has(label:has-text("${safe}")) .ant-select:visible`))
        .first();
    }
    case '可点格子':
      return page.locator(`[aria-label*="${short}"]:visible`).first();
    case '链接':
      return page.locator('a:visible').filter({ hasText: short }).first();
    case '按钮':
      return page.locator('button:visible').filter({ hasText: short }).first();
    case '文本框':
      return page.locator('textarea:visible').first();
    case '输入框':
    case '搜索框': {
      if (!text || text === '(无名)') return page.locator('input:visible:not([type=hidden]):not([type=checkbox]):not([type=radio])').first();
      // 用属性选择器而不是 `getByPlaceholder().locator('visible=true')`：后者要 Playwright ≥1.44，
      // 而这个仓库的自检必须能在打包机上跑得一样
      const safe = text.replace(/["\\]/g, '');
      return page.locator(`input[placeholder*="${safe}"]:visible, textarea[placeholder*="${safe}"]:visible`).first();
    }
    default:
      return page.locator('button:visible').filter({ hasText: short }).first();
  }
}

/** 每一步之后查三件"不会报错但界面已经坏了"的事 */
async function settleChecks(page, pageKey, mark) {
  const st = await page.evaluate(() => ({
    blank: (document.body.innerText || '').replace(/\s+/g, '').length < 40,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 4,
    crashed: !!document.querySelector('.ant-result-500'),
  }));
  if (st.blank) bad(`${mark} 之后页面几乎空了（<40 字）`);
  if (st.overflow) bad(`${mark} 之后 1600 宽下出现横向溢出（${pageKey}）`);
  if (st.crashed) bad(`${mark} 之后页面渲染成了错误页`);
}

async function closeOverlays(page) {
  const cancel = page.locator('.ant-modal-wrap button, .ant-drawer-open button').filter({ hasText: /取\s*消|关\s*闭|返\s*回/ }).last();
  if ((await cancel.count()) > 0) {
    await cancel.click({ timeout: 6_000 }).catch(() => undefined);
    await page.waitForTimeout(350);
  }
  if ((await page.locator('.ant-modal-wrap:visible, .ant-drawer-open').count()) > 0) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(350);
  }
}

function fingerprint(v) {
  return ((v?.issues ?? []).map((i) => `${i.type}×${i.count ?? 1}`)).sort();
}

try {
  await main();
} finally {
  await walk.stop();
}
