/**
 * 界面走查（笔 1）：身份矩阵 + 控件台账。
 *
 * 与 `ui-check.mjs` 的区别见 `lib/walk.mjs` 文件头 —— 这一条不是又一套回归网，
 * 它回答的是另一个问题：**「角色 × 页面 × 控件」这张表里，哪些格子我们从来没碰过？**
 * 跑完必须能打出一张未覆盖清单，并且这张清单**只许变短**（棘轮，同 SIZE_BASELINE / ANY_BASELINE）。
 *
 * 用法：
 *   node scripts/walkthrough.mjs              跑全部（约 2 分钟，自带临时实例）
 *   node scripts/walkthrough.mjs --bless      把当前每页未覆盖条数打出来，贴回 BASELINE
 *   WALK_ROLES=ADMIN,WAREHOUSE node scripts/walkthrough.mjs   只跑部分角色（调试用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { startWalk, readNav, pagesForRole, inventory, Ledger, runDialogs, makeToolkit } from './lib/walk.mjs';
import { FLOWS } from './walk-flows.mjs';
import { DIALOGS, WALK_ASK } from './walk-dialogs.mjs';
import { WAIT } from './lib/browser.mjs';
import { ROLE_PERMISSIONS } from '../src/shared/constants.ts';

/**
 * 每页"从没被操作过的控件"条数基线（**只许变短，不许变长**）。
 * 完整键名清单每次跑都写进 `.artifacts/walkthrough/untouched.txt`（几百条塞进源码不可读）。
 *
 * 已知弱点，说清不装：只数条数的话，"盖掉一个旧控件、冒出一个新控件"能保持条数不变而溜过去。
 * 之所以先接受它 —— 笔 2 / 笔 3 会把真动作加进来，那时未覆盖条数会成段下降，
 * 而"新控件出现"这件事在 `test:ui` 的逐列对账与 `fit-1080p` 那几条里也会被撞到。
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
 * **下一次再涨，就必须和这两次一样写明为什么。**
 */
const BASELINE = {
  '@header': 9,
  '/screen': 21,
  '/inbound': 36,
  '/outbound': 5,
  '/query': 11,
  '/machine': 6,
  '/loans': 19,
  '/locations': 34,
  '/stocktake': 8,
  '/history': 21,
  '/models': 11,
  '/customers': 19,
  '/users': 22,
  '/settings': 31,
};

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
const OUT = path.resolve('.artifacts', 'walkthrough');
fs.mkdirSync(OUT, { recursive: true });

const walk = await startWalk({ name: 'walk' });
const { inst, problems } = walk;
const ledger = new Ledger();
const fails = [];
const matrix = [];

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
      await page.waitForTimeout(900);
      const state = await page.evaluate(() => {
        const text = (document.body.innerText || '').replace(/\s+/g, '');
        return {
          denied: text.includes('无访问权限'),
          hasContent: !!document.querySelector('.ant-table, .ant-card, .ant-form, canvas, .ant-statistic'),
          empty: text.length < 60,
          controls: document.querySelectorAll('button, a, input, textarea, .ant-select, .ant-tabs-tab, .ant-switch').length,
        };
      });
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
      }
    }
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

    // 两条真动作，证明这套 API 写得下流程（不是只能看不能动）。
  // 崩在这里也要往下走：身份矩阵与台账已经跑完，直接抛出去就等于把已经拿到的结论一起扔掉
    try {
    await flows();
  } catch (err) {
    fail(`流程段整体失败（前面的矩阵与台账仍然有效）：${String(err.message).split('\n')[0]}`);
  }

  report();
}

/**
 * 跑 `walk-flows.mjs` 里的真动作。每个角色各用一个上下文（会话是 Cookie），
 * 一条流程炸了不影响其它条 —— 崩掉的流程会红在那里，而不是把整段带走。
 */
async function flows() {
  const byRole = new Map();
  for (const f of FLOWS) {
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
          baseUrl: inst.base,
          fail,
          WAIT,
        }),
      );
    }
    const t = byRole.get(acc.role);
    try {
      const note = await f.run(t);
      console.log(`  [${acc.role}] ${f.label.split('，')[0]} OK${note ? `（${note}）` : ''}`);
    } catch (err) {
      fail(`[${acc.role}] 流程「${f.label}」走不下去：${String(err.message).split('\n')[0]}`);
    }
  }
}

function report() {
  const untouched = ledger.untouched();
  const stats = ledger.statsByPage();
  const seenTotal = [...stats.values()].reduce((a, b) => a + b.seen, 0);
  const touchedTotal = [...stats.values()].reduce((a, b) => a + b.touched, 0);

  // 台账自己不能是空的：空台账 = 扫不到控件 = 这条门禁在骗人
  if (seenTotal < 60) {
    console.log('\n✗ 台账只登记到 ' + seenTotal + ' 个控件（少于 60），说明控件扫描没干活，本次不算通过');
    process.exitCode = 1;
  }

  if (BLESS) {
    console.log('\n--bless：把下面这段贴回 BASELINE（只许在此之后往下调）');
    console.log(
      [...stats.entries()].map(([k, v]) => `  '${k}': ${v.seen - v.touched},`).join('\n'),
    );
  } else {
    for (const [k, v] of stats) {
      const now = v.seen - v.touched;
      const base = BASELINE[k];
      if (base === undefined) fail(`页面 ${k} 没有基线条目（新增了页面？请 --bless 之后贴回来）`);
      else if (now > base) {
        fail(
          `${k} 未覆盖控件从 ${base} 涨到 ${now} —— 新冒出来的入口没人碰过。` +
            `要看是哪几个：.artifacts/walkthrough/untouched.txt；确实不需要碰就在 BASELINE 写明理由`,
        );
      } else if (now < base) {
        console.log(`  · ${k} 未覆盖 ${base} → ${now}（可以顺手把 BASELINE 调低）`);
      }
    }
  }

  fs.writeFileSync(path.join(OUT, 'untouched.txt'), untouched.join('\n') + '\n');
  fs.writeFileSync(
    path.join(OUT, 'report.md'),
    [
      '# 界面走查报告',
      '',
      `临时实例 ${inst.base}｜角色 ${ROLES_TO_WALK.map((a) => a.role).join('/')}｜`,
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
      '| 页面 | 看见 | 点到 | 未覆盖基线 |',
      '|---|---|---|---|',
      ...[...stats.entries()].map(([k, v]) => `| ${k} | ${v.seen} | ${v.touched} | ${BASELINE[k] ?? '—'} |`),
      '',
      '## 未覆盖清单',
      '',
      '完整键名见 `untouched.txt`（格式 `页面::种类|文本`；台账不分角色，同一个按钮谁点过都算测过）。',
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
      `；未覆盖清单 → .artifacts/walkthrough/untouched.txt`,
  );
  console.log(`角色权限档位对得上：${Object.keys(ROLE_PERMISSIONS).join('/')}（依据 shared/constants.ts）`);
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
