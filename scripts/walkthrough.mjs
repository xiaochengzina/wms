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
import { startWalk, readNav, pagesForRole, inventory, Ledger } from './lib/walk.mjs';
import { WAIT } from './lib/browser.mjs';
import { ROLE_PERMISSIONS } from '../src/shared/constants.ts';

/**
 * 每页"从没被操作过的控件"条数基线（**只许变短，不许变长**）。
 * 完整键名清单每次跑都写进 `.artifacts/walkthrough/untouched.txt`（几百条塞进源码不可读）。
 *
 * 已知弱点，说清不装：只数条数的话，"盖掉一个旧控件、冒出一个新控件"能保持条数不变而溜过去。
 * 之所以先接受它 —— 笔 2 / 笔 3 会把真动作加进来，那时未覆盖条数会成段下降，
 * 而"新控件出现"这件事在 `test:ui` 的逐列对账与 `fit-1080p` 那几条里也会被撞到。
 */
const BASELINE = {
  '@header': 3,
  '/screen': 22,
  '/inbound': 27,
  '/outbound': 6,
  '/query': 15,
  '/machine': 5,
  '/loans': 17,
  '/locations': 25,
  '/stocktake': 3,
  '/history': 22,
  '/models': 13,
  '/customers': 15,
  '/users': 17,
  '/settings': 22,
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

  // 两条真动作，证明这套 API 写得下流程（不是只能看不能动）。
  // 崩在这里也要往下走：身份矩阵与台账已经跑完，直接抛出去就等于把已经拿到的结论一起扔掉
    try {
    await flows();
  } catch (err) {
    fail(`流程段整体失败（前面的矩阵与台账仍然有效）：${String(err.message).split('\n')[0]}`);
  }

  report();
}

/** 场景用的最小工具集：tap 会把这次操作记进台账（记不上就抛错，不然是"点了但没人记账"的假绿） */
function toolkit(acc, page) {
  return {
    acc,
    page,
    async tap(pageKey, label, kind = '按钮') {
      const items = await inventory(page);
      const flat = (v) => v.replace(/\s+/g, '');
      const hit = items.find((i) => i.kind === kind && flat(i.label) === flat(label));
      if (!hit) {
        throw new Error(
          `[${acc.role}] ${pageKey} 上扫不到${kind}「${label}」，这一条流程走不下去（界面文案改了？还是这条本该去别的页面？）` +
            `现有：${items.filter((i) => i.kind === kind).map((i) => i.label).slice(0, 12).join(' / ')}` +
            `｜当前 URL ${page.url()}｜正文 ${(await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 120)}`,
        );
      }
      // 弹窗 / 抽屉里的控件不在"直达页面"那一轮扫描里（那时弹窗还没打开），所以点之前先补登记，
      // 否则"真的点了"却因为台账里没有这个键而报错。
      // 已知盲点（笔 2 要补）：**没人打开的弹窗，它里面的控件根本不会进台账**。
      ledger.observe(pageKey, acc.role, [hit]);
      await page.locator(kind === '按钮' ? 'button' : 'a').filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      if (!ledger.touch(pageKey, hit.key)) {
        throw new Error(`[${acc.role}] 点了「${label}」却记不进台账（键 ${hit.key}）—— 扫描与记账两处写法不一致`);
      }
      return hit;
    },
  };
}

async function flows() {
  // 用仓管而不是 admin 跑这两条：日常用户是仓管，而整套界面自检以前只以 admin 身份进过这些页面
  const acc = ACCOUNTS.find((a) => a.role === "WAREHOUSE") ?? ACCOUNTS[0];
  const { page } = await walk.openAs(acc.username, acc.password);
  // 接口侧要单独登录一次：浏览器上下文里的会话不在 node 这边的 Cookie 罐里，
  // 不登录就会把 401 读成"数据不存在"，于是工装自己的错被报成产品缺陷
  const lg = await apiAs(acc, "POST", "/auth/login", { username: acc.username, password: acc.password });
  if (lg.status !== 200) throw new Error("走查账号 " + acc.username + " 接口登录失败：" + lg.status + " " + JSON.stringify(lg.data)?.slice(0, 100));
  const t = toolkit(acc, page);

  // 1) 收货入库：粘贴一行 → 选库位 → 确认入库，然后回接口核对这台机器真的在库
  await page.goto(inst.base + "/inbound", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  const sn = "WALK" + stamp + "A";
  await page.locator("textarea").first().fill(
    "2026-11-28	ThinkPad X1 Carbon Gen 12	i7-1365U	核显	16+512	3999	" + sn + "	走查仓管				",
  );
  await page.waitForTimeout(700);
  const locCell = page.getByText(/^A-01-0\d$/).first();
  try {
    await locCell.waitFor({ timeout: WAIT });
  } catch {
    throw new Error("[WAREHOUSE] 粘贴一行之后 45 秒内没出现库位入口（这一页的库位选择没了？）");
  }
  await locCell.click();
  await page.waitForTimeout(400);
  await t.tap("/inbound", "确认入库");
  await page.getByText(sn).first().waitFor({ timeout: WAIT });
  const row = (await apiAs(acc, "GET", "/stock/serials?sn=" + sn)).data?.items?.[0];
  if (row?.status !== "IN_STOCK") {
    fail("[WAREHOUSE] 仓管从界面入库这台机器之后，接口里它的状态是 " + row?.status + "（应为 IN_STOCK）");
  } else {
    console.log("  [WAREHOUSE] 入库一台 OK（" + sn + " → " + (row.location?.code ?? "未归位") + "）");
  }

  // 2) 盘点：建一张单并让详情抽屉开出来（同样以前只有 admin 走一遍）
  await page.goto(inst.base + "/stocktake", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  await t.tap("/stocktake", "新建盘点");
  const modal = page.locator(".ant-modal", { hasText: "新建盘点" }).last();
  await modal.waitFor({ timeout: WAIT });
  await modal.locator(".ant-select").first().click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").first().click();
  await page.waitForTimeout(300);
  await t.tap("/stocktake", "开始盘点");
  await page.waitForTimeout(2000);
  const list = (await apiAs(acc, "GET", "/stocktakes?pageSize=1")).data;
  if (!list?.total) {
    fail("[WAREHOUSE] 仓管建完盘点单，接口里一张都没有");
  } else {
    console.log("  [WAREHOUSE] 建盘点单 OK（共 " + list.total + " 张，最新一张应盘 " + (list.items?.[0]?.stat?.expected ?? "?") + " 台）");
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
