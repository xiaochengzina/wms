/**
 * 界面自检：用系统 Edge 打开系统，走一遍「入库 → 大屏定位 → 出库」的真实操作，
 * 截图并收集控制台错误。测试产生的单据和型号最后会自动清理。
 *
 * 运行：node scripts/ui-check.mjs
 * 只截图不写数据：$env:UI_CHECK_READONLY="1" (PowerShell)
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import { specLine } from '../src/shared/spec.ts';
import { parsePastedRow } from '../src/shared/pastedRow.ts';
import { LIMITS } from '../src/shared/constants.ts';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupDbUrl } from './lib/db-url.mjs';

/**
 * 界面自检必须跑在**当前这份前端代码**上，否则"22 张截图无报错"这句话是空的：
 * 对着一个旧 dist 或旧进程截图，绿色只说明那个版本没问题。
 * 所以默认自建临时实例（含按需 vite build）+ 独立库 + 演示数据。
 */
const inst = await checkTarget({ name: 'ui', web: true });
const BASE = inst.base;
const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

const errors = [];
const shots = [];
/** 只截图不写数据（用于生成展示图） */
const READONLY = process.env.UI_CHECK_READONLY === '1';

const stamp = Date.now().toString(36).toUpperCase();
const SN_A = `UITEST${stamp}1`;
const SN_B = `UITEST${stamp}2`;
const MODEL = `UITEST 自检机 ${stamp}`;

/**
 * 界面表格的默认每页条数（与 `web/src` 用的 `PAGINATION.defaultPageSize` 同值）。
 * 自检拿接口对账时**必须用同一个窗口**：以前 `history-truth` 用 `pageSize=10` 去比界面 20 行的表格，
 * 记录少的时候两边凑巧一样，2026-11-29 调拨那一步多出一条记录就露馅了（界面 11 行 / 接口 10 行，
 * 少的那条恰好是页尾那张最早入库单）。这条实情早就登记在 CHANGELOG 里，但一直没修 —— 现在修。
 */
const UI_PAGE_SIZE = 20;


/** 界面显示的日期/金额与接口真值对账用的同一套格式化（与 web/src/api.ts 的 fmtDate 一致） */
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (v) => {
  const d = new Date(v);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const ymdhi = (v) => `${ymd(v)} ${pad2(new Date(v).getHours())}:${pad2(new Date(v).getMinutes())}`;
const yuanStr = (cents) =>
  `¥${(cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** 与真实 Excel 复制一致：制表符分隔 */
const rowOf = (sn) => `2026-11-22\t${MODEL}\ti7-0000U\t\t16+512\t5999\t${sn}\t自检\t\t\t\t自动化测试`;

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });
// 入库后会调起标签打印，无头模式下拦掉，否则会卡在打印对话框
await context.addInitScript(() => {
  window.print = () => {
    window.__printed = (window.__printed || 0) + 1;
  };
});
const page = await context.newPage();

/** 当前被打断的那条接口（正则匹配 URL）；null 表示没有计划内的失败。声明在监听器之前，避免 TDZ */
let plannedFail = null;

page.on('console', (msg) => {
  if (msg.type() === 'error') {
    // 计划内的 500 会让浏览器自己吐一句 "Failed to load resource"，和上面同源，一起放过
    if (plannedFail && /Failed to load resource/.test(msg.text())) return;
    errors.push(`[console] ${msg.text()}`);
  }
});
page.on('pageerror', (err) => errors.push(`[pageerror] ${err.message}`));
page.on('requestfailed', (req) => {
  if (req.url().includes('/api/')) errors.push(`[requestfailed] ${req.method()} ${req.url()} ${req.failure()?.errorText}`);
});
// 接口返回 4xx/5xx 时，浏览器控制台只留一句 "Failed to load resource"，不带 URL，
// 光看那句报错根本定位不到是哪个请求 —— 这里把方法、地址、状态码记全。
page.on('response', (res) => {
  const u = res.url();
  if (res.status() >= 400 && u.includes('/api/')) {
    // 下面 screen-detail-truth / locations-loaderror 两步会**故意**把某个接口打成 500，
    // 用来验"取数失败 ≠ 库位是空的"。没有这个开关的话自检会红在我自己造的故障上，
    // 真正要看的那条断言反而被淹掉。
    if (plannedFail && plannedFail.test(u)) return;
    errors.push(`[http ${res.status()}] ${res.request().method()} ${u}`);
  }
});

/** 真值一律从接口拿，不从界面拿（否则"界面显示 X"和"接口给 X"就成了互相印证的两句话） */
async function apiGet(p) {
  const r = await context.request.get(`${BASE}/api${p}`);
  if (!r.ok()) throw new Error(`接口 GET ${p} 返回 ${r.status()}`);
  return r.json();
}
async function apiSend(method, p, data) {
  const r = await context.request.fetch(`${BASE}/api${p}`, { method, data });
  if (!r.ok()) throw new Error(`接口 ${method} ${p} 返回 ${r.status()}：${(await r.text()).slice(0, 160)}`);
  return r.json().catch(() => ({}));
}
const apiPost = (p, data) => apiSend('POST', p, data);
const apiDel = (p) => apiSend('DELETE', p);

/** 轮询到条件成立（最多 ms）；用来等 react-query 的 retry 跑完，而不是猜一个固定 sleep */
async function until(fn, ms = 9000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) return v;
    await page.waitForTimeout(300);
  }
}

/**
 * 关掉还开着的弹窗/抽屉。
 *
 * 为什么单独一个函数：留着遮罩会把**后面每一步的点击都吃掉**，表现成"一条红 + 全线超时"，
 * 看不出根因在哪一步（本轮 stocktake 就是这样把 settings / history / users 一起拖红的）。
 * 只在失败路径上调用 —— 成功路径上很多步骤正是要靠那个弹窗继续往下点的。
 */
async function closeLeftoverOverlays() {
  for (let i = 0; i < 3; i++) {
    const open = await page
      .locator('.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open')
      .count();
    if (!open) return;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(250);
    const closeBtn = page.locator('.ant-modal-close, .ant-drawer-close').first();
    if (await closeBtn.count()) await closeBtn.click({ timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(250);
  }
}

/**
 * 只看**当前打开着**的弹窗正文。
 * Screen.tsx 的两个 Modal 都没有 destroyOnHidden，关掉后 DOM 还在（只是 wrap 被 display:none），
 * 用全局 getByText 会把上一个弹窗的文案算进来 —— 于是"这条文案不该出现"的断言必然假失败。
 */
function openModalText() {
  return page.evaluate(() =>
    [...document.querySelectorAll('.ant-modal-wrap')]
      .filter((w) => getComputedStyle(w).display !== 'none')
      .map((w) => (w.innerText || '').replace(/\s+/g, ' '))
      .join('\n'),
  );
}

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  shots.push(name);
  console.log(`  ✓ ${name}`);
}

/**
 * 只跑指定的几步：`UI_ONLY=machine,return-locate npm run test:ui`。
 * 加这个开关是为了**变异验证跑得起** —— 新加一条界面断言，必须能"把目标 bug 塞回去看它红不红"，
 * 而整份界面自检五分钟一轮，贵到没人会去变异，那条断言就永远是纸上的。
 * 注意：跳过的步骤不产生错误，所以 ONLY 模式下"绿"只代表"这几步绿"。
 */
const ONLY_STEPS = (process.env.UI_ONLY ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// 登录本身就是一个 step，跳过它后面每一步都是 401 —— 白跑一轮还全是假红
if (ONLY_STEPS.length && !ONLY_STEPS.includes('login')) ONLY_STEPS.push('login');

async function step(name, fn) {
  if (ONLY_STEPS.length && !ONLY_STEPS.includes(name)) return;
  try {
    await fn();
  } catch (err) {
    errors.push(`[step:${name}] ${err.message}`);
    console.log(`  ✗ ${name}: ${err.message.split('\n')[0]}`);
    try {
      await shot(`error-${name}`);
    } catch {}
  }
}

async function cancelByNo(kind, orderNo) {
  const r = await context.request.get(`${BASE}/api/${kind}?q=${encodeURIComponent(orderNo)}`);
  const d = await r.json();
  const o = (d.items ?? []).find((x) => x.orderNo === orderNo);
  if (!o) return false;
  const res = await context.request.post(`${BASE}/api/${kind}/${o.id}/cancel`);
  return res.ok();
}

/** 清掉历史自检残留（序列号与型号），保证脚本可重复运行 */
async function cleanupStale() {
  const r = await context.request.get(`${BASE}/api/stock/serials?q=UITEST&pageSize=200`);
  const d = await r.json().catch(() => ({ items: [] }));
  const orders = new Set((d.items ?? []).map((i) => i.inboundOrderNo).filter(Boolean));
  let n = 0;
  for (const no of orders) {
    if (await cancelByNo('inbound', no)) n += 1;
  }
  if (n) console.log(`  · 已清理历史测试单据 ${n} 张`);
}

console.log(`\n打开 ${BASE} …`);
await page.goto(BASE, { waitUntil: 'networkidle' });

// ---------------------------------------------------------------- 登录
await step('login', async () => {
  await page.getByPlaceholder('用户名').waitFor({ timeout: WAIT });
  await shot('01-login');
  await page.getByPlaceholder('用户名').fill('admin');
  await page.getByPlaceholder('密码').fill('123456');
  await page.getByRole('button', { name: /登\s*录/ }).click();
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(1200);
  await shot('02-screen');
  await cleanupStale();
});

// ---------------------------------------------------------------- 大屏定位
await step('screen-locate', async () => {
  const sn = await page.evaluate(async () => {
    const r = await fetch('/api/stock/serials?status=IN_STOCK&pageSize=1');
    const d = await r.json();
    return d.items?.[0]?.sn ?? '';
  });
  if (!sn) throw new Error('没有可用的在库序列号');
  await page.getByPlaceholder('输入序列号').fill(sn);
  await page.keyboard.press('Enter');
  await page.getByText('这台机器在库位').waitFor({ timeout: WAIT });
  await page.waitForTimeout(500);
  await shot('03-locate');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
});

// 大屏右侧那块「查看全部」是**界面上唯一通向机型页的入口之一**（台账里它一直算"谁都没点过"）。
// 断言点下去真的换页、并且到了的是那页该有的样子 —— 链接写错路由不会报错，只会把人带错地方。
await step('screen-links', async () => {
  const bad = [];
  await page.locator('.ant-layout-content').getByText('在库机型 TOP').first().waitFor({ timeout: WAIT }).catch(() => {
    bad.push('大屏右侧没有「在库机型 TOP」那块');
  });
  await page.locator('a', { hasText: '查看全部' }).first().click({ timeout: WAIT });
  await page.waitForTimeout(1200);
  const url = page.url();
  if (!/\/models/.test(url)) bad.push(`点「查看全部」之后 URL 是 ${url}，应当到 /models`);
  await page
    .getByText(/按「型号 \+ CPU \+ 显卡」统计/)
    .first()
    .waitFor({ timeout: WAIT })
    .catch(() => bad.push('到了 /models 却没有渲染出机型统计表'));
  await page.goBack({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  if (bad.length) errors.push(`[screen-links] ${bad.join(' ; ')}`);
  else console.log('     大屏「查看全部」→ 机型页 OK');
});

await step('screen-location', async () => {
  await page.getByText('库位分布').waitFor({ timeout: WAIT });
  await page.getByText('A-01-01', { exact: true }).first().click({ timeout: 8000 });
  await page.getByText('库位 A-01-01').waitFor({ timeout: 8000 });
  await page.waitForTimeout(600);
  await shot('04-location-detail');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
});

// ---------------------------------------------------------------- 大屏：每一块数字都跟接口逐个对
// 拆 Screen.tsx（把 TrendSpark / TrendCard / 热力块 / 机型列表 / 明细弹窗提出去）之前先把内容钉住。
// 上面 screen-locate / screen-location 只断言"弹窗出现了"，属于流程级：
// 拆分时把某个组件的 props 接错，表现是"那一块数不对 / 那一块空白"，流程断言照样全绿。
const checkScreenTruth = async () => {
  // 前面的入库/出库帮界面自己会重取，但还没等到落地；先按一次刷新让 DOM 跑到最新，
  // 再取接口真值，否则对不上是时序问题而不是渲染问题。
  await page.getByRole('button', { name: '刷新' }).click();
  await page.waitForTimeout(1500);
  const sc = await apiGet('/stock/screen');
  const ledger = await apiGet('/stock/ledger?pageSize=8');
  const t = sc.totals;

  const dom = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.ant-card')];
    const byText = (kw) => cards.find((c) => (c.textContent || '').includes(kw));
    const digits = (el) => parseInt((el?.textContent || '').replace(/[^\d]/g, ''), 10);
    const kpi = {};
    for (const kw of ['在库机器', '在库货值', '在库机型', '外借未还']) {
      kpi[kw] = digits(byText(kw)?.querySelector('div.wms-num'));
    }
    const tiles = [...document.querySelectorAll('[role="button"][aria-label^="库位 "]')].map((el) => {
      const m = (el.getAttribute('aria-label') || '').match(/^库位 (\S+) .*?(\d+)\s*台$/);
      return { code: m?.[1], qty: Number(m?.[2]) };
    });
    const modelCard = byText('在库机型 TOP');
    const models = [...(modelCard?.querySelectorAll('[role="button"]') ?? [])].map((el) => ({
      name: (el.querySelector('.ant-typography')?.textContent || '').trim(),
      qty: digits(el.querySelector('.wms-num')),
    }));
    const trend7 = [...cards]
      .filter((c) => /^近 7 日(入|出)库$/.test((c.querySelector('.ant-card-head-title')?.textContent || '').trim()))
      .map((c) => parseInt((c.querySelector('.ant-card-extra')?.textContent || '').match(/日合计\s*([\d,]+)\s*台/)?.[1]?.replace(/,/g, '') ?? -1, 10));
    const today = [...(byText('今日出入库')?.querySelectorAll('div.wms-num') ?? [])].map((el) => digits(el));
    const unassignedTag = [...document.querySelectorAll('.ant-tag')].some((x) => (x.textContent || '').includes('未归位'));
    const locCountText = (byText('库位分布')?.querySelector('.ant-card-head')?.textContent || '').match(/(\d+)\s*个库位/)?.[1];
    const recent = [...(byText('最近出入库')?.querySelectorAll('.ant-table-tbody .ant-table-row') ?? [])].map(
      (r) => (r.querySelectorAll('.wms-sn')[0]?.textContent || '').trim(),
    );
    return { kpi, tiles, models, trend7, today, unassignedTag, locCountText, recent };
  });

  const bad = [];
  // 四张 KPI 卡：标题里就有"在库机器/在库机型"，值必须是接口 totals 的那个数
  if (dom.kpi['在库机器'] !== t.qty) bad.push(`在库机器 界面 ${dom.kpi['在库机器']} / 接口 ${t.qty}`);
  if (Math.abs((dom.kpi['在库货值'] ?? -1) - Math.round(t.valueCents / 100)) > 1) {
    bad.push(`在库货值 界面 ${dom.kpi['在库货值']} / 接口 ${Math.round(t.valueCents / 100)}`);
  }
  if (dom.kpi['在库机型'] !== t.productKinds) bad.push(`在库机型 界面 ${dom.kpi['在库机型']} / 接口 ${t.productKinds}`);
  if (dom.kpi['外借未还'] !== t.loaned) bad.push(`外借未还 界面 ${dom.kpi['外借未还']} / 接口 ${t.loaned}`);
  if (dom.locCountText !== String(t.locationCount)) {
    bad.push(`库位分布标题的库位数 界面 ${dom.locCountText} / 接口 ${t.locationCount}`);
  }

  // 热力块：数量与每一块的台数都要等于接口（拆分最容易掉的就是"少渲染一个分组"）
  const truthTiles = Object.fromEntries(sc.locations.map((l) => [l.code, l.qty]));
  if (dom.tiles.length !== sc.locations.length) {
    bad.push(`热力块数量 界面 ${dom.tiles.length} / 接口 ${sc.locations.length}`);
  }
  for (const x of dom.tiles) {
    if (!x.code || Number.isNaN(x.qty)) bad.push(`热力块 aria-label 读不出台数：${JSON.stringify(x)}`);
    else if (truthTiles[x.code] === undefined) bad.push(`界面有热力块 ${x.code}，接口里没有`);
    else if (truthTiles[x.code] !== x.qty) bad.push(`${x.code} 热力块 ${x.qty} 台 / 接口 ${truthTiles[x.code]} 台`);
  }

  // 机型 TOP：条数 + 每一条的名字和台数
  if (dom.models.length !== sc.models.length) {
    bad.push(`机型 TOP 条数 界面 ${dom.models.length} / 接口 ${sc.models.length}`);
  }
  sc.models.forEach((m, i) => {
    const d = dom.models[i];
    if (!d) return;
    if (d.name !== m.name || d.qty !== m.qty) {
      bad.push(`机型 TOP 第 ${i + 1} 条 界面「${d.name} ${d.qty}」/ 接口「${m.name} ${m.qty}」`);
    }
  });

  // 近 7 日两张卡的合计 + 今日卡（今日卡最容易错成 7 日合计）
  const sumIn = sc.trend.reduce((s, d) => s + d.inQty, 0);
  const sumOut = sc.trend.reduce((s, d) => s + d.outQty, 0);
  if (dom.trend7[0] !== sumIn || dom.trend7[1] !== sumOut) {
    bad.push(`7 日合计 界面 ${dom.trend7.join('/')} / 接口 ${sumIn}/${sumOut}`);
  }
  const todayPoint = sc.trend[sc.trend.length - 1];
  if (dom.today.length !== 2) bad.push(`今日出入库卡没读到两个数字：${JSON.stringify(dom.today)}`);
  else if (dom.today[0] !== todayPoint.inQty || dom.today[1] !== todayPoint.outQty) {
    bad.push(`今日出入库 界面 ${dom.today.join('/')} / 接口 ${todayPoint.inQty}/${todayPoint.outQty}`);
  }
  // 两个数恰好等于 7 日合计时这条断言区分不出"今日"和"合计"，说出来别假装验过了
  const todayDistinguishable = todayPoint.inQty !== sumIn || todayPoint.outQty !== sumOut;

  // 未归位标记只在真有未归位机器时出现（条件写反 / 写死都会在这里红）
  if (dom.unassignedTag !== (t.unassigned > 0)) {
    bad.push(`未归位 Tag 显示=${dom.unassignedTag}，接口 unassigned=${t.unassigned}`);
  }

  // 最近出入库表格：行数与每一行的序列号都要等于 /stock/ledger 的前 8 条
  const wantRecent = (ledger.items ?? []).map((r) => r.serial?.sn ?? '—');
  if (dom.recent.join(',') !== wantRecent.join(',')) {
    bad.push(
      `最近出入库列表不一致：界面 ${dom.recent.length} 行 / 接口 ${wantRecent.length} 行；` +
        `首个不同处 #${wantRecent.findIndex((x, i) => x !== dom.recent[i])} ` +
        `界面 ${JSON.stringify(dom.recent.slice(0, 9))} / 接口 ${JSON.stringify(wantRecent.slice(0, 9))}`,
    );
  }

  if (bad.length) errors.push(`[screen-truth] ${bad.slice(0, 12).join(' ; ')}`);
  else {
    console.log(
      `     大屏对接口 OK：${dom.tiles.length} 个热力块 + ${dom.models.length} 条机型 + KPI/趋势/流水` +
        (todayDistinguishable ? '' : '（注意：今日数恰好等于 7 日合计，这一项本次区分度为 0）'),
    );
  }
  await shot('04b-screen-truth');
};

// ---------------------------------------------------------------- 大屏库位明细：空态 / 有货 / 取数失败三分支
const checkScreenDetail = async () => {
  const sc = await apiGet('/stock/screen');
  const wh0 = sc.warehouses[0];
  if (!wh0) throw new Error('接口没有仓库，这一条等于没测');
  const EMPTY_CODE = `ZE${stamp.slice(-4)}`;
  const tile = (code) => page.locator(`[role="button"][aria-label^="库位 ${code} "]`).first();
  const modalSns = () =>
    page.evaluate(() => {
      const w = [...document.querySelectorAll('.ant-modal-wrap')].find((x) => getComputedStyle(x).display !== 'none');
      return [...(w?.querySelectorAll('.ant-table-tbody .ant-table-row') ?? [])].map((r) =>
        (r.querySelector('.wms-sn')?.textContent || '').trim(),
      );
    });

  try {
    // 现建一个没有机器的库位：让"这个库位目前是空的"这句话**只**在真空时出现
    await apiPost(`/warehouses/${wh0.id}/locations`, { code: EMPTY_CODE, name: '自检空库位', capacity: null });
    await page.getByRole('button', { name: '刷新' }).click();
    await until(async () => (await tile(EMPTY_CODE).count()) > 0);
    if (!(await tile(EMPTY_CODE).count())) throw new Error(`新建的空库位 ${EMPTY_CODE} 没出现在热力块里`);
    await tile(EMPTY_CODE).click();
    await page.waitForTimeout(900);
    let txt = await openModalText();
    if (!txt.includes('这个库位目前是空的')) {
      errors.push(`[screen-detail] 空库位 ${EMPTY_CODE} 的明细里没有空态文案：${txt.slice(0, 90)}`);
    }
    if (txt.includes('没取到')) errors.push(`[screen-detail] 接口正常却报了"没取到"：${txt.slice(0, 90)}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // A-01-01 在上面 screen-location 那步已经点开过（缓存里有数据），这里换两个没点过的
    const full = sc.locations.filter((l) => l.qty > 0 && l.code !== 'A-01-01');
    if (full.length < 2) throw new Error(`有机器的库位只有 ${full.length} 个，无法同时验"有货"和"取数失败"两条分支`);

    const A = full[0];
    const apiA = await apiGet(`/stock/serials?locationId=${A.id}&pageSize=${Math.min(200, LIMITS.pageSizeMax)}`);
    if (apiA.total > apiA.items.length) {
      console.log(`     （${A.code} 有 ${apiA.total} 台，超过一屏 ${apiA.items.length} 台，这条只核对前一部分）`);
    }
    await tile(A.code).click();
    await until(async () => (await modalSns()).length > 0);
    txt = await openModalText();
    const shownA = (await modalSns()).sort();
    const wantA = apiA.items.map((i) => i.sn).sort();
    if (shownA.join(',') !== wantA.join(',')) {
      errors.push(
        `[screen-detail] ${A.code} 弹窗序列号集合 ≠ 接口：界面 ${shownA.length} 个 ${shownA.slice(0, 3).join('/')}；` +
          `接口 ${wantA.length} 个 ${wantA.slice(0, 3).join('/')}`,
      );
    }
    if (txt.includes('这个库位目前是空的')) {
      errors.push(`[screen-detail] ${A.code} 明明有 ${apiA.total} 台却显示"这个库位目前是空的"`);
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // 把 B 的明细接口打成 500：这一支必须走 LoadError，不能退回空态
    const B = full[1];
    plannedFail = new RegExp(`/api/stock/serials\\?locationId=${B.id}`);
    await page.route('**/api/stock/serials*', async (route) => {
      if (route.request().url().includes(`locationId=${B.id}`)) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: '自检故意注入的 500' }),
        });
      }
      return route.continue();
    });
    await tile(B.code).click();
    const gotErr = await until(async () => (await openModalText()).includes('没取到'), 14000);
    txt = await openModalText();
    if (!gotErr) {
      errors.push(`[screen-detail] ${B.code} 明细接口 500 之后没有出现"没取到"（失败被伪装成空态了？）：${txt.slice(0, 90)}`);
    }
    if (txt.includes('这个库位目前是空的')) {
      errors.push(`[screen-detail] ${B.code} 取数失败却宣称"这个库位目前是空的" —— 这正是本轮修掉的假空态`);
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    if (!errors.some((e) => e.startsWith('[screen-detail]'))) console.log(`     三分支 OK：空态 / ${A.code} 台数集合 / ${B.code} 失败可见`);
  } finally {
    await page.unroute('**/api/stock/serials*').catch(() => {});
    plannedFail = null;
    const locs = await apiGet(`/warehouses/${wh0.id}/locations`).catch(() => []);
    const hit = locs.find((l) => l.code === EMPTY_CODE);
    if (hit) await apiDel(`/warehouses/${wh0.id}/locations/${hit.id}`).catch(() => undefined);
    await page.getByRole('button', { name: '刷新' }).click().catch(() => {});
    await page.waitForTimeout(800);
  }
};

// ---------------------------------------------------------------- 入库
await step('inbound-form', async () => {


  await page.locator('.ant-menu-item', { hasText: '入库' }).first().click();
  await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(600);
  await shot('05-inbound');
});

// 客户退货入库弹窗：三个入口/提示都要在（少了任何一个，仓库就得手填或猜）
await step('return-modal', async () => {
  await page.getByRole('button', { name: /客户退货入库/ }).first().click();
  const modal = page.locator('.ant-modal', { hasText: '客户退货入库' }).last();
  await modal.waitFor({ timeout: WAIT });
  await page.waitForTimeout(500);

  // 一次 evaluate 量完：分开调用会把 actionability 等待串起来，一处卡住就拖满超时
  const m = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-modal')].find((x) =>
      (x.querySelector('.ant-modal-title')?.textContent || '').includes('客户退货入库'),
    );
    if (!card) return null;
    const box = (el) => {
      const r = el?.getBoundingClientRect();
      return r ? { w: +r.width.toFixed(1), h: +r.height.toFixed(1) } : null;
    };
    const cam = card.querySelector('button[aria-label="相机扫码（退货入库）"]');
    const sn = card.querySelector('.ant-input-affix-wrapper');
    // 量外层 `.ant-select`，不量内层 `.ant-select-content`：内层只有文字行高（22px），
    // 控件实际高度是外层含 padding 的 32px —— 拿内层比会造出一条"不齐"的假缺陷。
    const sel = card.querySelector('.ant-select');
    return {
      cam: box(cam),
      snH: sn ? +sn.getBoundingClientRect().height.toFixed(1) : null,
      selH: sel ? +sel.getBoundingClientRect().height.toFixed(1) : null,
      alert: (card.querySelector('.ant-alert')?.innerText || '').replace(/\s+/g, ' '),
    };
  });
  if (!m) {
    errors.push('[return-modal] 弹窗内容量不到');
  } else {
    if (!m.cam) errors.push('[return-modal] 序列号框没有相机扫码按钮');
    else if (m.cam.w < 28 || m.cam.h < 28) {
      errors.push(`[return-modal] 相机按钮点击区 ${m.cam.w}×${m.cam.h}，手机上不够按（要求 ≥28）`);
    }
    if (!m.alert.includes('配置已经变')) errors.push('[return-modal] 提示里没有"配置变了请走收货入库"的说明');
    if (!m.alert.includes('沿用')) errors.push('[return-modal] 提示里没说清留空会沿用旧值');
    // 量不到就是量不到，不能当成"通过"：这里原本写的是 `if (m.snH && m.selH && …)`，
    // 而 v6 的下拉类名是 `.ant-select-content` 不是 `.ant-select-selector`，
    // 于是 selH 恒为 null、这条对齐断言从写下起一次都没跑过（假绿）。
    if (!m.snH || !m.selH) {
      errors.push(`[return-modal] 量不到 SN 框或仓库下拉的高度（sn=${m.snH} sel=${m.selH}），对齐这条等于没测`);
    } else if (Math.abs(m.snH - m.selH) > 1) {
      errors.push(`[return-modal] SN 框 ${m.snH}px 与仓库下拉 ${m.selH}px 不齐`);
    }
  }
  await shot('05b-return-modal');

  // 填点东西 → 取消 → 重开，检查它是空的。
  // 位置很要紧：**必须在"填过再取消"之后**才读得到这条缺陷；
  // 放在第一次打开时检查，那时本来就还没填，断言就是装饰（Users 那一刀已经错过一次）。
  // 机制与 Users / LocationFormModal 同一个：`retForm` 是页面根上的外部 Form 实例，
  // `destroyOnHidden` 卸载了子树也不会清空它的 store。
  const snBox = modal.locator('.ant-input').first();
  await snBox.fill('REOPENPROBE');
  await modal.getByRole('button', { name: /取\s*消/ }).click({ timeout: 5000 });
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: /客户退货入库/ }).first().click();
  const again = page.locator('.ant-modal', { hasText: '客户退货入库' }).last();
  await again.waitFor({ timeout: WAIT });
  const left = await again.locator('.ant-input').first().inputValue().catch(() => null);
  if (left === null) errors.push('[return-modal] 重开后读不到序列号框，这条"残留"断言等于没测');
  else if (left.trim()) {
    errors.push(
      `[return-modal] 取消后重开，序列号框里还留着「${left}」—— 退货弹窗是一次性用途，每次打开都该是空的` +
        `（外部 Form 实例不会随弹窗卸载自己清空）`,
    );
  }

  // 一定要关干净：留着遮罩会把后面每一步的点击都吃掉（表现成全线超时，看不出根因在这）
  await page.locator('.ant-modal .ant-modal-close').last().click({ timeout: 5000 }).catch(() => {});
  await page
    .waitForSelector('.ant-modal-wrap:not([style*="display: none"])', { state: 'detached', timeout: 8000 })
    .catch(() => errors.push('[return-modal] 弹窗没能关闭 —— 后续步骤会被遮罩吃掉点击，别把它们的失败当成独立问题'));
  await page.waitForTimeout(300);
});

const inboundNos = [];
if (!READONLY) await step('return-locate', async () => {
  // 退货入库**不选库位**：应该放回这台机器出库时那一格，并把结果弹窗顶到眼前。
  // 以前留空直接变"未归位"——机器实际还在原架子上，账上却查不到格。
  const whs = await apiGet('/warehouses');
  const firstWh = (whs.items ?? whs)[0];
  const free = ((await apiGet('/stock/serials?status=IN_STOCK&pageSize=20'))?.items ?? []).filter(
    (s) => s.location?.code && s.warehouse?.id === firstWh?.id,
  );
  const withLoc = free[0];
  if (!withLoc) {
    errors.push('[return-locate] 找不到"在库且已归位"的机器，这条等于没测');
    return;
  }
  const plist = await apiGet('/partners');
  const cust = (plist.items ?? plist ?? []).find((p) => p.type === 'CUSTOMER');
  const out = await apiPost('/outbound', {
    type: 'SALE',
    warehouseId: firstWh.id,
    partnerId: cust?.id,
    confirm: true,
    lines: [{ productId: withLoc.productId, qty: 1, unitPriceCents: 0, snList: [withLoc.sn] }],
  });
  if (!out?.id) {
    errors.push(`[return-locate] 预先把机器出库失败：${JSON.stringify(out?.message ?? out).slice(0, 120)}`);
    return;
  }

  await page.locator('.ant-menu-item', { hasText: '收货入库' }).first().click();
  await page.getByRole('button', { name: /客户退货入库/ }).first().waitFor({ timeout: WAIT });
  await page.getByRole('button', { name: /客户退货入库/ }).first().click();
  const modal = page.locator('.ant-modal', { hasText: '客户退货入库' }).last();
  await modal.waitFor({ timeout: WAIT });
  await page.waitForTimeout(400);
  await modal.locator('.ant-input').first().fill(withLoc.sn);
  // 库位那一项**故意不选**：这条测的就是留空时放哪
  if (!modal.locator('.ant-form-item', { hasText: '放到哪个库位' }).innerText) {
    errors.push('[return-locate] 退货弹窗里没有"放到哪个库位"这一项');
  }
  await modal.getByRole('button', { name: /确认退货入库/ }).click();

  const locate = page.locator('.ant-modal', { hasText: '这台机器在库位' }).last();
  const popped = await locate.waitFor({ timeout: WAIT }).then(() => true, () => false);
  if (!popped) {
    errors.push(
      `[return-locate] 退货入库完成后没有弹出「这台机器在库位 …」那张结果窗 —— ` +
        `这条用例测的就是它（留空时应当沿用它原来那一格并当场显示）`,
    );
    return;
  }
  const shown = (await locate.innerText()).replace(/\s+/g, ' ');
  if (!shown.includes(withLoc.location.code)) {
    errors.push(`[return-locate] 弹窗没显示原来那一格 ${withLoc.location.code}：${shown.slice(0, 140)}`);
  }
  const row = ((await apiGet(`/stock/serials?sn=${encodeURIComponent(withLoc.sn)}`))?.items ?? [])[0];
  if (row?.location?.code !== withLoc.location.code) {
    errors.push(
      `[return-locate] 界面上弹的是 ${withLoc.location.code}，库里却记成 ${row?.location?.code ?? '未归位'} —— 弹窗不能只好看`,
    );
  }
  console.log(`     ${withLoc.sn} 退回后仍在 ${withLoc.location.code}（界面弹窗与库里一致）`);
  await shot('05c-return-locate');
  await locate.locator('.ant-modal-close').first().click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(400);
});

if (!READONLY) await step('inbound-submit', async () => {
  // 一次入一台：粘贴一行 → 选库位 → 确认，重复两次
  let confirmed = 0;
  for (const [i, sn] of [SN_A, SN_B].entries()) {
    await page.locator('textarea').first().fill(rowOf(sn));
    await page.waitForTimeout(500);

    if (i === 0) {
      await page.getByText('A-01-01', { exact: true }).first().click();
      await page.waitForTimeout(300);
      await shot('06-inbound-filled');
    }

    await page.getByRole('button', { name: '确认入库' }).click();
    await page.getByText(sn, { exact: false }).first().waitFor({ timeout: WAIT });
    await page.waitForTimeout(600);
    confirmed += 1;

    if (i === 0) await shot('07-inbound-success');

    const text = await page.locator('body').innerText();
    const m = text.match(/已入库 · 单据\s*(RK[\w-]+)/);
    if (m) inboundNos.push(m[1]);
  }
  console.log(`     入库单号 ${inboundNos.join('、')}`);

  // 入库自动打印：**入几台就该弹几次打印**。
  // 这里原来没有断言，而自动打印的 useEffect 依赖了一个每次渲染都新建的对象字面量 ——
  // 打印 → provider 的 queue 变 → 本页重渲染 → 依赖里的对象换了身份 → effect 再跑 →
  // 300ms 后又调一次打印，**弹窗就这样一直弹**。计数能直接把这种循环抓住。
  await page.waitForTimeout(1500);
  const printedAfterInbound = await page.evaluate(() => window.__printed ?? 0);
  if (printedAfterInbound !== confirmed) {
    errors.push(
      `[inbound-submit] 入库 ${confirmed} 台却调起打印 ${printedAfterInbound} 次 —— ` +
        `多于台数说明自动打印被重复触发（弹窗会一直弹），少于台数说明自动打印没接上`,
    );
  } else {
    console.log(`     自动打印 ${printedAfterInbound} 次，与入库台数一致`);
  }
});

// 只截图模式：用一行真实格式的数据演示解析效果，不提交

/**
 * 入库页两张"没人管"的卡 —— 拆 Inbound.tsx 之前的回归网。
 *
 * 这一页原来只有流程级断言（进页面、粘贴、点确认入库、量退货弹窗），而拆分要动走的恰恰是
 * 两块没有断言的东西：右侧的「Excel 行解析结果」卡和「待确认入库单」表。
 * 它们错了都不会让流程变红 —— 解析卡错一格只是"那一格说错话"，草稿表错一列只是"少一列"。
 * 另外草稿表那段"没取到 + 重试"的分支，代码注释里写着它以前是死代码（整张卡挂在
 * draftRows.length > 0 上），但**没有任何断言钉住它不会退回死代码**。这里补上。
 */
if (!READONLY) await step('inbound-parse-card', async () => {
  await page.locator('.ant-menu-item', { hasText: '入库' }).first().click();
  await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  const raw = rowOf(`UITEST${stamp}9`);
  await page.locator('textarea').first().fill(raw);
  await page.waitForTimeout(900);
  const p = parsePastedRow(raw);
  const bad = [];
  const card = await page.evaluate(() => {
    const c = [...document.querySelectorAll('.ant-card')].find((x) =>
      (x.querySelector('.ant-card-head-title')?.textContent || '').trim() === 'Excel 行解析结果',
    );
    if (!c) return null;
    // 每行就一个 Flex、两个子元素：左标签右值。用 innerText 正则会把外层 div 的
    // 整张卡文字当成"入库日期"那一格（实测就是这样假失败的）。
    const out = {};
    for (const row of [...(c.querySelector('.ant-card-body')?.firstElementChild?.children ?? [])]) {
      const [k, v] = [...row.children];
      if (!k || !v) continue;
      out[(k.innerText || '').trim()] = (v.innerText || '').replace(/\s+/g, ' ').trim();
    }
    return out;
  });
  if (!card) throw new Error('粘贴后没有出现「Excel 行解析结果」卡片，这一条等于没测');
  const wantDate = p.date ? new Date(p.date).toLocaleDateString('sv-SE') : '—';
  if (card['入库日期'] !== wantDate) bad.push(`解析卡「入库日期」= ${card['入库日期']}，共享解析器给的是 ${wantDate}`);
  if (card['型号'] !== (p.model || '—')) bad.push(`解析卡「型号」= ${card['型号']}，解析器给的是 ${p.model}`);
  const wantSpec = specLine(p) || '—';
  if (card['配置'] !== wantSpec) {
    bad.push(`解析卡「配置」= ${card['配置']}，specLine(解析结果) = ${wantSpec}（手拼就会把留空的显卡段整个省掉）`);
  }
  const wantCost = p.costYuan != null ? `¥${p.costYuan.toLocaleString('zh-CN')}` : '—';
  if (card['入库价'] !== wantCost) bad.push(`解析卡「入库价」= ${card['入库价']}，应为 ${wantCost}`);
  if (!card['序列号']?.includes(p.sn ?? 'ZZZ')) bad.push(`解析卡「序列号」= ${card['序列号']}，应含 ${p.sn}`);
  if (card['入库人'] !== (p.handler || '—')) bad.push(`解析卡「入库人」= ${card['入库人']}，应为 ${p.handler}`);

  // ②卡里同一行数据必须和解析卡说同一句话（代码注释里的"人才敢确认"就靠这个）
  const formVals = await page.evaluate(() => {
    const c = [...document.querySelectorAll('.ant-card')].find((x) =>
      (x.querySelector('.ant-card-head-title')?.textContent || '').includes('核对信息'),
    );
    if (!c) return null;
    const v = {};
    for (const item of c.querySelectorAll('.ant-form-item')) {
      const label = (item.querySelector('label')?.textContent || '').trim();
      const input = item.querySelector('input');
      if (label && input) v[label] = input.value;
    }
    return v;
  });
  if (!formVals) throw new Error('找不到②核对信息卡，两处一致性这一条测不了');
  if (formVals['型号'] !== p.model) bad.push(`②卡型号输入框 = ${formVals['型号']}，解析结果 = ${p.model}`);
  const specFromForm = specLine({ cpu: formVals['CPU'], gpu: formVals['显卡'], ram: formVals['内存'], disk: formVals['硬盘'] });
  if (specFromForm !== wantSpec) bad.push(`②卡字段拼出的配置「${specFromForm}」≠ 解析卡「${wantSpec}」，两处口径分叉`);

  await page.locator('textarea').first().fill('');
  if (bad.length) errors.push(`[inbound-parse-card] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     解析卡逐格对共享解析器 OK，且与②卡口径一致（${wantSpec}）`);
});

if (!READONLY) await step('inbound-drafts', async () => {
  const sc = await apiGet('/stock/screen');
  const wh = sc.warehouses[0];
  const loc = sc.locations.find((l) => l.warehouseId === wh.id);
  const prod = (await apiGet('/products?pageSize=1')).items[0];
  if (!wh || !loc || !prod) throw new Error('演示数据不够（仓库/库位/型号），草稿这一条等于没测');
  const draft = await apiPost('/inbound', {
    type: 'PURCHASE',
    warehouseId: wh.id,
    locationId: loc.id,
    lines: [{ productId: prod.id, qty: 2, unitCostCents: 123456, snList: [`UITEST${stamp}D1`, `UITEST${stamp}D2`] }],
  });
  if (draft?.status !== 'DRAFT') throw new Error(`建草稿失败：${JSON.stringify(draft).slice(0, 120)}`);

  const DRAFT_CARD = () =>
    page.evaluate((orderNo) => {
      const card = [...document.querySelectorAll('.ant-card')].find((c) =>
        (c.querySelector('.ant-card-head-title')?.textContent || '').includes('待确认入库单'),
      );
      if (!card) return null;
      const rows = [...card.querySelectorAll('.ant-table-tbody .ant-table-row')].map((r) =>
        [...r.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
      );
      return {
        rows,
        hit: rows.find((r) => r.some((c) => c.includes(orderNo))) ?? null,
        head: (card.innerText.match(/共\s*(\d+)\s*张草稿/) || [])[1],
        body: (card.innerText || '').replace(/\s+/g, ' '),
      };
    }, draft.orderNo);

  const bad = [];
  try {
    // 草稿卡挂在 (isError || rows.length>0) 上，卡还没出现时里面那个刷新按钮点不到 ——
    // 用重新进页面触发首屏取数，顺带也验了"刷新不是唯一入口"。
    // 写成 goto 而不是 reload：reload 依赖"上一步恰好停在入库页"，那样 UI_ONLY=inbound-drafts
    // 单跑会卡在入库页以外的地方（本轮就是这么撞上的），单步可跑才是可调试的自检
    await page.goto(`${BASE}/inbound`, { waitUntil: 'networkidle' });
    await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
    await until(async () => !!(await DRAFT_CARD()), 12000);
    const dom = await DRAFT_CARD();
    if (!dom) throw new Error('入库页右侧没有「待确认入库单」卡片');
    if (!dom.hit) bad.push(`草稿 ${draft.orderNo} 没出现在表里（界面 ${dom.rows.length} 行）`);
    else {
      const api = await apiGet(`/inbound/${draft.id}`);
      const cols = dom.hit;
      // 列：0 单号+类型（类型折在单号下面一行，因为这张卡所在的右栏只有 536px）
      //     1 业务日期 2 数量 3 金额 4 仓库 5 操作
      if (!cols[0].includes('采购入库')) bad.push(`单号格里没有「采购入库」这一行：${cols[0]}`);
      if (api.bizDate && cols[1] !== ymd(api.bizDate)) bad.push(`业务日期列 = ${cols[1]}，接口 ${ymd(api.bizDate)}`);
      if (cols[2] !== String(api.totalQty)) bad.push(`数量列 = ${cols[2]}，接口 ${api.totalQty}`);
      if (cols[3] !== yuanStr(api.totalAmountCents)) bad.push(`金额列 = ${cols[3]}，接口 ${yuanStr(api.totalAmountCents)}`);
      if (cols[4] !== (api.warehouse?.name ?? '—')) bad.push(`仓库列 = ${cols[4]}，接口 ${api.warehouse?.name}`);
      if (!/确认入库/.test(cols[5]) || !/作废/.test(cols[5])) bad.push(`操作列缺按钮：${cols[5]}`);
    }
    const truth = await apiGet('/inbound?status=DRAFT&page=1&pageSize=20');
    if (dom.head !== String(truth.total)) bad.push(`卡头「共 N 张草稿」界面 ${dom.head} / 接口 ${truth.total}`);

    // 「作废」这一列以前只断言了"按钮在"，从没断言"点下去是什么"（2026-11-29 弹窗对账抓到的）。
    // 这里点开确认框 → 看清文案与单号 → 点**取消** → 按接口回读必须还是 DRAFT。
    // 守的是两件不同的事：确认框得讲清"不能恢复"（这是红冲，不可逆），
    // 以及点的那一行的单号要和确认框里的对得上（同页有多张草稿时，串行=把别人的单子作废掉）。
    const draftRow = page
      .locator('.ant-card')
      .filter({ hasText: '待确认入库单' })
      .locator('tbody tr.ant-table-row')
      .filter({ hasText: draft.orderNo })
      .first();
    await draftRow.locator('a', { hasText: '作废' }).first().click({ timeout: WAIT });
    const ask = page.locator('.ant-modal-confirm').last();
    await ask.waitFor({ timeout: WAIT }).catch(() => bad.push('点「作废」之后没有弹出确认框'));
    const askText = (await ask.innerText().catch(() => '')).replace(/\s+/g, ' ');
    if (!askText.includes('作废后不能恢复')) bad.push(`作废确认框没讲清后果（红冲不可逆）：${askText.slice(0, 80)}`);
    if (!askText.includes(draft.orderNo)) bad.push(`作废确认框里没有本单单号，说明点的不是这一行：${askText.slice(0, 80)}`);
    await ask
      .getByRole('button', { name: /再\s*想\s*想/ })
      .click({ timeout: WAIT })
      .catch((e) => bad.push(`「再想想」点不动：${String(e.message).split('\n')[0]}`));
    await page.waitForTimeout(700);
    const kept = await apiGet(`/inbound/${draft.id}`);
    if (kept?.status !== 'DRAFT') bad.push(`取消之后单据状态变成了 ${kept?.status} —— 确认框点取消不该动库存`);

    // 取数失败必须说"没取到 + 重试"，不能退化成"没有待确认的草稿入库单"
    plannedFail = /\/api\/inbound\?status=DRAFT/;
    await page.route('**/api/inbound?status=DRAFT*', async (route) => {
      if (route.request().url().includes('status=DRAFT')) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: '自检故意注入的 500' }) });
      }
      return route.continue();
    });
    await page.reload({ waitUntil: 'networkidle' });
    const okFail = await until(async () => ((await DRAFT_CARD())?.body || '').includes('草稿列表没取到'), 16000);
    const failDom = await DRAFT_CARD();
    if (!okFail) bad.push(`草稿接口 500 后没有出现「草稿列表没取到」：${(failDom?.body || '').slice(0, 90)}`);
    if (failDom?.body?.includes('没有待确认的草稿入库单')) {
      bad.push('草稿接口 500 却宣称「没有待确认的草稿入库单」—— 这正是注释里说的那个死代码分支，不能退回去');
    }
    // 「重试」两个字会被 antd 在中间加间距，比之前先剥空白（同 warehouses-crud 那条）
    if (!/重试/.test((failDom?.body || '').replace(/\s/g, ''))) bad.push('草稿取数失败却没有「重试」入口');
  } finally {
    await page.unroute('**/api/inbound?status=DRAFT*').catch(() => {});
    plannedFail = null;
    await page.waitForTimeout(500);
  }

  // 「确认后从草稿表消失」这一段刻意不在界面里点：确认走的是 confirmDraft 这个 mutation，
  // 它留在页面根文件里、不是这次拆分的对象，而这条链路 e2e 已经打真请求验过
  // （草稿不产生库存 → confirm → 库存 +2 → 状态 CONFIRMED）。这里只守"拆走的那张表说了什么"。
  if (bad.length) errors.push(`[inbound-drafts] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     待确认入库单逐列对接口 OK、取数失败分支可见（${draft.orderNo}）`);
});

if (READONLY) await step('inbound-preview', async () => {
  await page
    .locator('textarea')
    .first()
    .fill('2026-11-22\tThinkPad X1 Carbon Gen 12\ti7-1365U\tRTX 4050\t32+1T\t8999\tPF4XK2M1A7\t张三\t\t\t\t客户预留');
  await page.waitForTimeout(700);
  await page.getByText('A-01-02', { exact: true }).first().click();
  await page.waitForTimeout(400);
  await shot('06-inbound-filled');
});

// ---------------------------------------------------------------- 出库
let outboundNo = '';
if (!READONLY) await step('outbound-submit', async () => {
  await page.locator('.ant-menu-item', { hasText: '出库' }).first().click();
  await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
  await page.waitForTimeout(500);

  const types = (await page.locator('.ant-radio-wrapper').allInnerTexts()).map((t) => t.trim());
  console.log(`     出库原因: ${types.join(' / ')}`);
  // 界面放开的六种：日常三种 + 调拨/报废/其它（后三种是盘亏、跨仓、退货差异的落地路径，
  // 以前只有接口没有入口，而盘点页和库位页的提示文字一直在让人走这些路径）
  for (const need of ['出库', '借出', '送修', '调拨', '报废', '其它']) {
    if (!types.some((t) => t.includes(need))) errors.push(`[outbound] 出库原因里缺少「${need}」`);
  }
  if (types.length !== 6) errors.push(`[outbound] 出库原因应为 6 项，实际 ${types.length}: ${types.join('/')}`);

  await page.locator('textarea').first().fill(`${SN_A}\n${SN_B}`);
  await page.getByText(SN_A).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('08-outbound-resolved');

  // v0.1.2 起「出库 / 借出 / 送修」都必须挂客户：没选客户时提交按钮就该是禁用的，
  // 这一步既是在满足前置条件，也是在守住这条规则。
  const submit = page.getByRole('button', { name: '确认出库' });
  if (await submit.isEnabled()) errors.push('[outbound] 未选客户时「确认出库」应当禁用');

  const custSel = page.locator('.ant-select', { has: page.getByText('选择客户') }).first();
  if (!(await custSel.count())) errors.push('[outbound] 找不到客户下拉，可能一个客户档案都没有');
  await custSel.click();
  const custOpt = page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    .first();
  await custOpt.waitFor({ timeout: 8000 });
  console.log(`     挂客户 ${await custOpt.innerText()}`);
  await custOpt.click();
  await page.waitForTimeout(500);
  if (!(await submit.isEnabled())) errors.push('[outbound] 选了客户之后「确认出库」仍不可点');

  await submit.click();
  // 新版规范：提交前 modal.confirm 二次确认
  await page.locator('.ant-modal-confirm .ant-btn-primary').click();
  await page.getByText(/完成，共 \d+ 台/).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(600);
  await shot('09-outbound-success');

  const text = await page.locator('body').innerText();
  const m = text.match(/单据号\s*(CK[\w-]+)/);
  if (m) outboundNo = m[1];
  console.log(`     出库单号 ${outboundNo}`);
});

/**
 * 调拨（TRANSFER_OUT）的界面动线（2026-11-29 补）。
 *
 * 上面那条 `outbound-submit` 走的是"日常出库 + 挂客户"，也就是说**调拨这条路径在界面层从来没走过**：
 * 它比日常出库多出两件事 —— 必须选目标仓库，以及**一张单要写完一出一进两条流水、时间相同**
 * （页面上那句说明就是这么承诺的）。这两件事做错都不会报错：
 * 前者做出的是"机器凭空换仓"，后者做出的是余额对了但流水对不上，两条都要靠对账才能发现。
 *
 * 判据全部绝对化：流水条数**恰好 +2**、两条的 `direction` 一进一出、`occurredAt` 完全相等、
 * 机器落在**我建的那个库位**上、目标仓台数 == 1、原仓 == 调拨前 - 1。
 */
if (!READONLY) await step('outbound-transfer', async () => {
  /**
   * 失败**当场记账**，不攒到最后：攒起来的话中途一次抛错就把已经抓到的红全吞了
   * （2026-11-29 第一轮就是这样，`没选目标仓库时竟然可点` 那条明明红了，日志里却只剩一个超时）。
   */
  const errStart = errors.length;
  const fail = (m) => errors.push(`[outbound-transfer] ${m}`);
  const WH_NAME = `UITEST 调入仓 ${stamp}`;

  // 目标仓与库位由本步自建：seed 只有一个仓，而 warehouses-crud 在本步之后才跑，不能依赖它
  const wh = await apiPost('/warehouses', { code: `TV${stamp.slice(-4)}`, name: WH_NAME });
  // 页面那份仓库候选来自 `/options` 的 react-query 缓存，本步新建的仓不在里面 ——
  // 不重新加载页面就会"下拉里找不到刚建的目标仓"（2026-11-29 第一轮就是这么红的）。
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(800);

  const before = await apiGet('/stock/serials?status=IN_STOCK&pageSize=1');
  const machine = (before.items ?? [])[0];
  if (!machine) throw new Error('没有在库机器，调拨自检无法进行');
  const fromLocation = machine.locationId;
  const ledgerBefore = (await apiGet('/stock/ledger?pageSize=1')).total;
  const screenBefore = await apiGet('/stock/screen');
  const fromWhId = (screenBefore.locations ?? []).find((l) => l.id === fromLocation)?.warehouseId ?? null;
  const fromQtyBefore = (screenBefore.warehouses ?? []).find((w) => w.id === fromWhId)?.qty ?? null;

  await page.locator('.ant-menu-item', { hasText: '出库' }).first().click();
  await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
  await page.locator('textarea').first().fill(machine.sn);
  await page.getByText(machine.sn).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await page.locator('.ant-radio-wrapper', { hasText: '调拨' }).click();
  await page.waitForTimeout(600);

  // ---- 门槛与说明：没选目标仓库时，提交按钮就该是禁用的（和"必须挂客户"同一类防线）
  const targetLabel = await page.getByText('目标仓库').count();
  if (!targetLabel) fail('选了「调拨」却没出现「目标仓库」—— 它现在还是必填吗？');
  const hint = await page.locator('body').innerText();
  if (!hint.includes('一出一进两条流水')) {
    fail('调拨那格没写"一出一进两条流水，时间相同"，界面不再解释这台机器去哪了');
  }
  const submit = page.getByRole('button', { name: '确认出库' });
  if (await submit.isEnabled()) fail('没选目标仓库时「确认出库」竟然可点（调拨的目标仓是必填）');

  // 点占位符文本本身点不动（`.ant-select-placeholder` 那个 div 不可点击，2026-11-29 实测超时）；
  // 用本文件里已经跑通的那种写法：按"含这段占位符文本的 .ant-select 容器"来点。
  const targetSel = page.locator('.ant-select', { has: page.getByText('调到哪个仓库') }).first();
  if (!(await targetSel.count())) fail('选了「调拨」却没找到「调到哪个仓库」这个下拉');
  else await targetSel.click();
  await page.waitForTimeout(500);
  const opt = page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    .filter({ hasText: WH_NAME })
    .first();
  if (!(await opt.count())) fail(`下拉里找不到刚建的目标仓「${WH_NAME}」`);
  else {
    await opt.click();
    await page.waitForTimeout(500);
    if (!(await submit.isEnabled())) fail('选了目标仓库之后「确认出库」仍不可点');
    else {
      await submit.click();
      await page.locator('.ant-modal-confirm .ant-btn-primary').click();
      await page.getByText(/调拨完成，共 1 台/).first().waitFor({ timeout: WAIT }).catch(() => {
        fail('提交调拨后没有出现「调拨完成，共 1 台」');
      });
      await page.waitForTimeout(1200);
    }
  }

  // ---- 四件事必须同时落下：机器状态、库位归属、两条流水、单据
  const now = await apiGet(`/stock/serials?sn=${machine.sn}&pageSize=5`);
  const m2 = (now.items ?? []).find((x) => x.sn === machine.sn);
  if (!m2) fail(`调拨之后查不到 ${machine.sn}`);
  else {
    if (m2.status !== 'IN_STOCK') fail(`调拨后机器状态应是「在库」，接口给的是 ${m2.status}`);
    // 调拨只到「仓」，不到「库位」：界面上根本没有库位字段，机器到目标仓后 locationId 是空的，
    // 要落到具体货架得再去库位页移位。我第一版凭想象断言"应落进我建的库位"，那是错的期待。
    if (m2.locationId === fromLocation) fail('调拨之后机器还挂在原库位，等于没搬');
    else if (m2.locationId !== null) fail(`调拨不该把机器塞进具体库位（界面没这个字段），接口却给了 ${m2.locationId}`);
  }
  const order = ((await apiGet('/outbound?pageSize=1')).items ?? [])[0] ?? null;
  if (!order) fail('/outbound 查不到刚提交的单');
  else {
    if (order.type !== 'TRANSFER') fail(`最新一张出库单类型是 ${order.type}，本步走的是调拨`);
    if (order.status !== 'CONFIRMED') fail(`调拨单 ${order.orderNo} 状态是 ${order.status}（应当直接 CONFIRMED，草稿不动库存）`);
    if (order.totalQty !== 1) fail(`调拨单合计 ${order.totalQty} 台，应当是 1`);
    const legs = (await apiGet(`/stock/ledger?q=${order.orderNo}&pageSize=20`)).items ?? [];
    const out = legs.filter((l) => l.direction === 'OUT');
    const inLeg = legs.filter((l) => l.direction === 'IN');
    if (legs.length !== 2 || out.length !== 1 || inLeg.length !== 1) {
      fail(`调拨 ${order.orderNo} 应有"一出一进"两条流水，实际 ${legs.length} 条（OUT ${out.length} / IN ${inLeg.length}）`);
    } else if (new Date(out[0].occurredAt).getTime() !== new Date(inLeg[0].occurredAt).getTime()) {
      fail(`调拨两腿时间不同：OUT ${out[0].occurredAt} / IN ${inLeg[0].occurredAt}（页面承诺"时间相同"）`);
    }
  }
  const ledgerAfter = (await apiGet('/stock/ledger?pageSize=1')).total;
  if (ledgerAfter !== ledgerBefore + 2) fail(`调拨应当只写两条流水：${ledgerBefore} → ${ledgerAfter}`);
  const screenAfter = await apiGet('/stock/screen');
  const targetQty = (screenAfter.warehouses ?? []).find((w) => w.id === wh.id)?.qty ?? 0;
  if (targetQty !== 1) fail(`目标仓「${WH_NAME}」台数应是 1，大屏给的是 ${targetQty}`);
  const fromQtyAfter = (screenAfter.warehouses ?? []).find((w) => w.id === fromWhId)?.qty ?? null;
  if (fromQtyBefore !== null && fromQtyAfter !== fromQtyBefore - 1) {
    fail(`原仓台数应从 ${fromQtyBefore} 变 ${fromQtyBefore - 1}，大屏给的是 ${fromQtyAfter}`);
  }

  if (errors.length === errStart) {
    console.log(`     调拨动线 OK（目标仓必填门槛 / 两腿同时间 ${order?.orderNo} / 机器离开原库位且不落在任何货架 / 两仓台数各加减 1）`);
  }
  await shot('09b-outbound-transfer');
});

// 只截图模式：拿两台真实在库机器演示出库识别效果，不提交
if (READONLY) await step('outbound-preview', async () => {
  const sns = await page.evaluate(async () => {
    const r = await fetch('/api/stock/serials?status=IN_STOCK&pageSize=3');
    const d = await r.json();
    return (d.items ?? []).map((i) => i.sn);
  });
  if (sns.length < 2) throw new Error('在库机器不足');
  await page.locator('.ant-menu-item', { hasText: '出库' }).first().click();
  await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
  await page.waitForTimeout(400);
  await page.locator('textarea').first().fill(sns.slice(0, 2).join('\n'));
  await page.getByText(sns[0]).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('08-outbound-resolved');
});

// ---------------------------------------------------------------- 大屏应已扣减
await step('screen-after', async () => {
  await page.locator('.ant-menu-item', { hasText: '库存大屏' }).first().click();
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(1200);
  await shot('10-screen-after');
});

// 内容逐块对接口 + 空态/失败分支两步放在这里而不是大屏刚打开时：
// 入库贴的行日期是 2026-11-22（不是今天）、出库是今天，于是「今日」和「7 日合计」
// 终于是两个不同的数 —— 在空大屏上跑，两者都是 0，"今日卡被错显成 7 日合计"这种错根本测不出来。
await step('screen-truth', checkScreenTruth);
await step('screen-detail-truth', checkScreenDetail);

// ---------------------------------------------------------------- 库位管理
await step('locations', async () => {
  await page.locator('.ant-menu-item', { hasText: '库位管理' }).first().click();
  await page.getByText('库位分布').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('11-locations');
});

await step('location-move', async () => {
  // 历次自检会把机器移走，动态找一个有在库机器的库位
  const locCode = await page.evaluate(async () => {
    const sc = await (await fetch('/api/stock/screen')).json();
    return (sc.locations ?? []).find((l) => l.qty > 0)?.code ?? '';
  });
  if (!locCode) throw new Error('没有有机器的库位');
  await page.getByText(locCode, { exact: true }).first().click();
  await page.waitForTimeout(500);
  await page.locator('.ant-table-row').first().locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: /移动 1 台/ }).click();
  await page.waitForTimeout(400);

  if (READONLY) {
    await shot('12-location-move');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    return;
  }

  await page.locator('.ant-modal-container .ant-select-content').click();
  await page.locator('.ant-select-item-option').first().click();
  await shot('12-location-move');
  await page.getByRole('button', { name: '确定移动' }).click();
  await page.getByText(/已把 1 台移到/).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('12b-location-moved');

  // 断言"界面真的刷新了"，而不是只截一张图。
  // 移位后卡片上的台数必须等于服务端真值 —— 这个查询的 staleTime 是 10 秒（web/src/main.tsx），
  // 所以现在看到的数字只可能来自 refreshStockViews() 触发的那次重取。
  // 历史上"漏一条 invalidate"的表现就是界面停在旧数字上、且不报错（refresh.ts 改成按
  // ['stock'] 前缀整体失效之后，破掉约定的方式是绕过 stockKey 写字面量数组）。
  const truth = await page.evaluate(async () => {
    const sc = await (await fetch('/api/stock/screen')).json();
    return Object.fromEntries((sc.locations ?? []).map((l) => [l.code, l.qty]));
  });
  const stale = [];
  for (const el of await page.locator('[role="button"][aria-label^="库位 "]').all()) {
    const label = (await el.getAttribute('aria-label')) ?? '';
    // aria-label 形如：库位 A-01-01 A区 1号架 1层，5 台
    const m = label.match(/^库位 (\S+) .*?(\d+)\s*台$/);
    const code = m?.[1];
    const shown = Number(m?.[2] ?? NaN);
    if (!code || Number.isNaN(shown)) {
      stale.push(`aria-label 读不出台数：${label}`);
      continue;
    }
    if (truth[code] === undefined) continue;
    if (truth[code] !== shown) stale.push(`${code} 界面 ${shown} 台 / 接口 ${truth[code]} 台`);
  }
  if (stale.length) errors.push(`[location-move] 移位后界面台数没跟上接口：${stale.slice(0, 4).join(' ; ')}`);
  else console.log(`     台数已刷新（${Object.keys(truth).length} 个库位逐个核对）`);
});

// 只截图模式：打开空库位的删除确认框（不提交）
// 注意：如果所有库位都有机器，"删除库位"按钮会被禁用（这是正确行为），
// 所以这里动态找一个空库位；找不到就只截一张图说明按钮是被禁用的。
if (READONLY) await step('location-delete', async () => {
  const screen = await page.evaluate(async () => {
    const r = await fetch('/api/stock/screen');
    return r.ok ? r.json() : null;
  });
  const emptyLoc = (screen?.locations ?? []).find((l) => l.qty === 0);

  if (!emptyLoc) {
    await shot('12c-location-delete');
    console.log('     （所有库位都有机器，删除按钮按设计禁用，跳过确认框）');
    return;
  }

  await page.getByText(emptyLoc.code, { exact: true }).first().click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /删除/ }).first().click();
  await page.waitForTimeout(700);
  await shot('12c-location-delete');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.getByText('A-01-01', { exact: true }).first().click();
  await page.waitForTimeout(300);
});

// 写模式：通过界面新建一个库位，再删掉，验证整条链路
const LOC_CODE = `T${stamp.slice(-4)}`;
if (!READONLY) await step('location-crud', async () => {
  const bad = [];
  // 自己导航过去：以前这一步依赖"上一步恰好停在库位管理"，`UI_ONLY=location-crud` 单跑会
  // 卡在找不到「新增库位」（和 `inbound-drafts` 那个 reload 是同一件事）
  await page.goto(`${BASE}/locations`, { waitUntil: 'networkidle' });
  await page.getByText('库位分布').first().waitFor({ timeout: WAIT });
  await page.getByRole('button', { name: '新增库位' }).click();
  await page.waitForTimeout(500);
  // 「库位容量」那两个分段按钮以前谁都没点过（台账：`分段|无限制` / `分段|指定数量`）。
  // 它决定"最多可放（台）"这一格出不出现，而限容是这一页最容易改错的地方（满位拦截、撤销归位都读它）。
  const capField = page.locator('.ant-modal-container').getByText('最多可放（台）');
  if (await capField.count()) bad.push('新增库位默认是「无限制」，却已经把"最多可放（台）"渲染出来了');
  await page.locator('.ant-modal-container .ant-radio-button-wrapper', { hasText: '指定数量' }).first().click();
  await page.waitForTimeout(400);
  if (!(await capField.count())) bad.push('点「指定数量」之后没有出现"最多可放（台）"这一格');
  await page.locator('.ant-modal-container .ant-radio-button-wrapper', { hasText: '无限制' }).first().click();
  await page.waitForTimeout(400);
  if (await capField.count()) bad.push('切回「无限制」之后"最多可放（台）"还在 —— 那会带着一个没人看见的容量提交');

  const inputs = page.locator('.ant-modal-container input');
  await inputs.nth(0).fill(LOC_CODE);
  await inputs.nth(1).fill('自检临时库位');
  await page.getByRole('button', { name: '创 建' }).click();
  await page.getByText(/库位 \S+ 已创建/).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);

  await page.getByText(LOC_CODE, { exact: true }).first().click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /删除/ }).first().click();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: '确定删除' }).click();
  await page.getByText(/已删除库位/).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(600);

  try {
    // ---- 跨记录回填不许串（与 Users 那一刀同一类缺陷，2026-11-29 一起扫出来的）
    // 形状：Modal 里的 Form 用的是组件根上的外部 `Form.useForm()` 实例，`key` + `initialValues`
    // 只在第一次挂载生效，store 不随子树重挂载重置 —— 于是"编辑甲 → 取消 → 编辑乙"时表单里还是甲，
    // 点保存就把甲的编码与容量写给乙（容量是拦入库的那道闸）。
    // 判据是"弹窗回填 == 我点的那一行自己的编码"，不是"两次弹窗值是否相同"——
    // 后者分不清"串了"和"根本没切换到人"。只读当前打开着的那个 wrap：上一个弹窗的
    // 离场动画期间 DOM 还在，读错对象会把测试假阳性说成缺陷。
    await page.locator('.ant-tabs-tab', { hasText: '仓库与库位档案' }).click();
    await page.waitForTimeout(600);
    await page.locator('.ant-table-row-expand-icon:not(.ant-table-row-expand-icon-expanded)').first().click();
    await page.waitForTimeout(900);
    const subRows = page.locator('.ant-table-expanded-row .ant-table-row');
    const locCount = await subRows.count();
    if (locCount < 2) {
      console.log(`     （展开的那个仓库只有 ${locCount} 个库位，跨记录回填这一条没法测）`);
    } else {
      const rowCode = async (i) => (await subRows.nth(i).locator('td').first().innerText()).replace(/\s+/g, ' ').trim();
      const editCode = async (i) => {
        await subRows.nth(i).locator('button', { hasText: /编\s*辑/ }).first().click();
        await page.waitForTimeout(600);
        const openWrap = '.ant-modal-wrap:not([style*="display: none"]) .ant-modal-container input';
        const v = (await page.locator(openWrap).nth(0).inputValue()).trim();
        await page.getByRole('button', { name: /取\s*消/ }).last().click();
        await page.waitForTimeout(500);
        return v;
      };
      for (const i of [0, 1]) {
        const want = await rowCode(i);
        const got = await editCode(i);
        if (!got) bad.push(`点「${want}」那一行的编辑，弹窗回填却是空的`);
        else if (!want.includes(got)) {
          bad.push(`点的是「${want}」那一行，弹窗却回填成「${got}」—— 外部 form 实例不随弹窗重挂载重置，key + initialValues 挡不住`);
        } else console.log(`     跨记录回填 OK（点「${want}」→ 弹窗「${got}」）`);
      }
      if (bad.length) errors.push(`[location-crud] ${bad.join(' ; ')}`);
    }
  } finally {
    // 中途抛错也要关掉弹窗：遮罩留着会把后面每一步的点击都吃掉，表现成"一条红 + 全线超时"
    await closeLeftoverOverlays();
    await page.locator('.ant-tabs-tab', { hasText: '库位总览' }).click().catch(() => {});
    await page.waitForTimeout(600);
  }
  await shot('11b-location-crud');
  console.log(`     库位 ${LOC_CODE} 已新建并删除`);
});

// ---------------------------------------------------------------- 库位页：台数 / 明细集合 / 失败可见
// 拆 Locations.tsx（两个 Tab + 4 个 Modal 提到 web/src/pages/locations/）之前的回归网。
// 上面 location-move 已经逐个核对过一次台数，但那是**移位之后**；这里补的是
// 卡片台数、明细表格的序列号集合、超容标记、以及取数失败时不许伪装成空态。
if (!READONLY) await step('locations-truth', async () => {
  const sc = await apiGet('/stock/screen');
  const wh0 = sc.warehouses[0];
  const expect = sc.locations.filter((l) => l.warehouseId === wh0.id);
  const tiles = await page.evaluate(() =>
    [...document.querySelectorAll('[role="button"][aria-label^="库位 "]')].map((el) => {
      const m = (el.getAttribute('aria-label') || '').match(/^库位 (\S+) .*?(\d+)\s*台$/);
      return { code: m?.[1], qty: Number(m?.[2]) };
    }),
  );
  const bad = [];
  if (tiles.length !== expect.length) {
    bad.push(`库位分布卡片只列当前仓库，界面 ${tiles.length} 块 / 接口 ${expect.length} 个（仓库 ${wh0.name}）`);
  }
  const truth = Object.fromEntries(expect.map((l) => [l.code, l.qty]));
  for (const x of tiles) {
    if (truth[x.code] === undefined) bad.push(`界面上有 ${x.code}，接口这个仓库里没有`);
    else if (truth[x.code] !== x.qty) bad.push(`${x.code} 卡片 ${x.qty} 台 / 接口 ${truth[x.code]} 台`);
  }
  const sumQty = expect.reduce((s, l) => s + l.qty, 0);
  const head = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
  if (!new RegExp(`${sumQty} 台在库`).test(head)) bad.push(`页头「共 N 个库位 · M 台在库」的 M 对不上接口合计 ${sumQty}`);

  // 明细表：选中一个有货库位，表里的序列号集合必须等于 /stock/serials?locationId= 的那一批
  const target = expect.find((l) => l.qty > 0);
  if (!target) throw new Error('当前仓库没有在库机器的库位，明细集合这一条等于没测');
  await page.locator(`[role="button"][aria-label^="库位 ${target.code} "]`).first().click();
  await until(
    async () =>
      (await page.evaluate(
        (c) =>
          [...document.querySelectorAll('.ant-card-head-title')].some((x) => (x.textContent || '').trim() === `库位 ${c}`),
        target.code,
      )),
  );
  await page.waitForTimeout(700);
  const apiT = await apiGet(`/stock/serials?locationId=${target.id}&pageSize=${Math.min(300, LIMITS.pageSizeMax)}`);
  const shownT = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-card')].find(
      (c) => (c.querySelector('.ant-card-head-title')?.textContent || '').trim().startsWith('库位 '),
    );
    return [...(card?.querySelectorAll('.ant-table-tbody .ant-table-row') ?? [])].map((r) =>
      (r.querySelector('.wms-sn')?.textContent || '').trim(),
    );
  });
  // 明细表逐列核对：型号 = product.name、配置 = specLine(product)、入库价 = costCents、备注 = remark。
  // 拆分时"两个 render 互换"或"配置列忘了把 product 传下去"不会改变行数，
  // 只让某一列说错话 —— 上一版这条断言就漏在这里（变异 E1 当时没被抓到）。
  const grid = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-card')].find(
      (c) => (c.querySelector('.ant-card-head-title')?.textContent || '').trim().startsWith('库位 '),
    );
    return [...(card?.querySelectorAll('.ant-table-tbody .ant-table-row') ?? [])].map((r) =>
      [...r.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
    );
  });
  const bySn = Object.fromEntries(apiT.items.map((i) => [i.sn, i]));
  for (const cols of grid) {
    const api = bySn[cols[1]];
    if (!api) continue;
    if (cols[2] !== (api.product?.name ?? '')) {
      bad.push(`${cols[1]} 型号列「${cols[2]}」≠ 接口「${api.product?.name}」`);
    }
    const spec = specLine(api.product);
    if (spec && cols[3] !== spec) bad.push(`${cols[1]} 配置列「${cols[3]}」≠ specLine「${spec}」`);
    if (Math.round(Number((cols[5] || '0').replace(/[^\d.]/g, '') || 0) * 100) !== api.costCents) {
      bad.push(`${cols[1]} 入库价列「${cols[5]}」≠ 接口 ${api.costCents} 分`);
    }
    if (api.remark && !cols[cols.length - 1].includes(api.remark)) {
      bad.push(`${cols[1]} 备注列「${cols[cols.length - 1]}」里没有接口的「${api.remark}」`);
    }
  }
  if (shownT.sort().join(',') !== apiT.items.map((i) => i.sn).sort().join(',')) {
    bad.push(
      `${target.code} 明细表序列号 ≠ 接口：界面 ${shownT.length} 行 ${shownT.slice(0, 3).join('/')}；` +
        `接口 ${apiT.items.length} 行 ${apiT.items.map((i) => i.sn).sort().slice(0, 3).join('/')}`,
    );
  }
  if (apiT.total > apiT.items.length) console.log(`     （${target.code} 共 ${apiT.total} 台，超过一屏，只核对前 ${apiT.items.length} 行）`);
  if (shownT.length && shownT.length !== target.qty) {
    bad.push(`${target.code} 卡片写 ${target.qty} 台，明细表却列了 ${shownT.length} 行`);
  }
  if (bad.length) errors.push(`[locations-truth] ${bad.slice(0, 10).join(' ; ')}`);
  else console.log(`     库位页对接口 OK（${tiles.length} 块 / ${target.code} 明细 ${shownT.length} 行逐号核对）`);
});

// 库位明细取数失败时必须走 LoadError，不能显示"这个库位是空的"
if (!READONLY) await step('locations-loaderror', async () => {
  const sc = await apiGet('/stock/screen');
  const wh0 = sc.warehouses[0];
  const full = sc.locations.filter((l) => l.warehouseId === wh0.id && l.qty > 0);
  const B = full[1] ?? full[0];
  if (!B) throw new Error('当前仓库没有在库机器的库位');
  const cardText = () =>
    page.evaluate(() => {
      const card = [...document.querySelectorAll('.ant-card')].find(
        (c) => (c.querySelector('.ant-card-head-title')?.textContent || '').trim().startsWith('库位 '),
      );
      return (card?.innerText || '').replace(/\s+/g, ' ');
    });
  try {
    plannedFail = new RegExp(`/api/stock/serials\\?locationId=${B.id}`);
    await page.route('**/api/stock/serials*', async (route) => {
      if (route.request().url().includes(`locationId=${B.id}`)) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: '自检故意注入的 500' }),
        });
      }
      return route.continue();
    });
    await page.locator(`[role="button"][aria-label^="库位 ${B.code} "]`).first().click();
    // 再点一次刷新：万一这个库位此前被点过、结果还在 staleTime 里缓存着，
    // 不打的话这条断言就会因为"根本没发请求"而假通过。
    await page.getByRole('button', { name: '刷新' }).click();
    const ok = await until(async () => (await cardText()).includes('没取到'), 14000);
    const txt = await cardText();
    if (!ok) errors.push(`[locations-loaderror] ${B.code} 明细接口 500 后没有出现"没取到"：${txt.slice(0, 90)}`);
    if (txt.includes('这个库位是空的')) {
      errors.push(`[locations-loaderror] ${B.code} 取数失败却显示"这个库位是空的"（失败被伪装成空）`);
    }
    if (!errors.some((e) => e.startsWith('[locations-loaderror]'))) console.log(`     ${B.code} 取数失败可见（LoadError 分支在）`);
  } finally {
    await page.unroute('**/api/stock/serials*').catch(() => {});
    plannedFail = null;
    await page.waitForTimeout(400);
  }
});

/**
 * 核对失败这条分支：两个页面都必须"说清这次没成功" + 给一条重试的路。
 *
 * 为什么值得单独一条：空表格单独出现时，会被读成"这批机器没建档"，于是有人去新建档案 ——
 * 这是这条断言存在的全部理由。而它以前**两页都没有**（`grep 核对失败 scripts/ui-check.mjs` 为空），
 * 出库页还只有一句 `error.message`、没有重试按钮（resolve 面板逐行对比时查出来的不等价）。
 *
 * 三条都真的会失败：注入 500 之后分别断言
 *   ① 提示里有"不代表这些机器不存在"这句话；
 *   ② 有「重试」按钮（antd 两字按钮中间会有空隙，所以按 `/重\s*试/` 匹配）；
 *   ③ 点它确实又发了一次 `/stock/resolve`（数请求次数，不看界面文字 —— 文字可以是上一次留下的）。
 */
if (!READONLY) await step('resolve-error', async () => {
  const bad = [];
  let calls = 0;
  const onRequest = (req) => {
    if (req.url().includes('/api/stock/resolve')) calls += 1;
  };
  page.on('request', onRequest);
  // 这批 500 是我自己造的：登记进 plannedFail，否则全局监听器会把它
  // 当成真实故障报几十条（第一次跑就是这样报了 32 条），而那会让人想去关掉断言。
  plannedFail = /\/api\/stock\/resolve/;
  await page.route('**/api/stock/resolve*', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ message: '自检故意注入的 500' }),
    }),
  );
  try {
    const checkPanel = async (where, scope) => {
      await page.getByText('序列号核对失败').first().waitFor({ timeout: WAIT });
      const box = page.locator(scope || 'body');
      const text = (await box.innerText()).replace(/\s+/g, '');
      if (!text.includes('不代表这些机器不存在')) bad.push(`${where}：失败提示没说"空表不代表机器不存在"`);
      const retry = box.getByRole('button', { name: /重\s*试/ }).first();
      if (!(await retry.count())) {
        bad.push(`${where}：失败提示里没有「重试」按钮`);
        return;
      }
      const before = calls;
      await retry.click();
      await page.waitForTimeout(1600);
      if (calls <= before) bad.push(`${where}：点「重试」没有重新发起核对（请求数仍是 ${calls}）`);
    };

    // ① 出库页（常驻面板）
    await page.locator('.ant-menu-item', { hasText: '出库' }).first().click();
    await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
    await page.locator('textarea').first().fill(`${SN_A}\n${SN_B}`);
    await checkPanel('出库页', '');

    // ② 库位页的「按序列号移位」弹窗
    await page.locator('.ant-menu-item', { hasText: '库位管理' }).first().click();
    await page.getByText('库位分布').first().waitFor({ timeout: WAIT });
    await page.getByRole('button', { name: '按序列号移位' }).click();
    await page.waitForTimeout(700);
    await page.locator('.ant-modal textarea').first().fill(`${SN_A}\n${SN_B}`);
    await checkPanel('库位移位弹窗', '.ant-modal');
  } finally {
    // 一定要撤掉拦截：留着它，后面每一步的核对请求都会收到这个假 500
    await page.unroute('**/api/stock/resolve*');
    page.off('request', onRequest);
    // 必须关弹窗：这一步开着「按序列号移位」就退出去，遮罩会把后面每一步的
    // 菜单点击全吃掉（第一次跑就是这样连环 16 条 30 秒超时）
    await closeLeftoverOverlays();
    plannedFail = null;
  }
  if (bad.length) errors.push(`[resolve-error] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log('     核对失败分支两页都齐：说了"空表不代表机器不存在"、有「重试」、点它确实重新发起核对');
});

// 按序列号移位弹窗：这一块的 props 最多（型号/配置/当前库位/状态四列 + 问题清单 + ok 按钮台数），
// 拆成 MoveBySnTab/Modal 时最容易接错，而它错了不会让任何流程断言变红。
if (!READONLY) await step('locations-snmove', async () => {
  const sc = await apiGet('/stock/screen');
  const wh0 = sc.warehouses[0];
  const one = (await apiGet(`/stock/serials?warehouseId=${wh0.id}&status=IN_STOCK&pageSize=1`)).items[0];
  if (!one) throw new Error('没有在库机器，按序列号移位这一条等于没测');
  const BOGUS = `NOPE${stamp.slice(-5)}`;
  await page.getByRole('button', { name: '按序列号移位' }).click();
  await page.waitForTimeout(500);
  await page.locator('.ant-modal textarea').first().fill(`${one.sn}\n${BOGUS}`);
  await until(async () => (await page.locator('.ant-modal .ant-table-tbody .ant-table-row').count()) >= 2, 12000);
  await page.waitForTimeout(500);

  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.ant-modal .ant-table-tbody .ant-table-row')].map((r) =>
      [...r.querySelectorAll('td')].map((td) => (td.innerText || '').trim()),
    ),
  );
  const bad = [];
  const real = rows.find((c) => c[0] === one.sn);
  if (!real) bad.push(`弹窗表格里没有 ${one.sn} 这一行`);
  else {
    if (real[1] !== (one.product?.name ?? '')) bad.push(`型号列「${real[1]}」≠ 接口「${one.product?.name}」`);
    const spec = specLine(one.product);
    if (spec && !real[2].includes(spec)) bad.push(`配置列「${real[2]}」不含接口 specLine「${spec}」`);
    if (one.location?.code && !real[3].includes(one.location.code)) bad.push(`当前库位列「${real[3]}」≠ 接口「${one.location.code}」`);
    if (!real[4].includes('在库')) bad.push(`状态列「${real[4]}」没写「在库」`);
  }
  const bogus = rows.find((c) => c[0] === BOGUS);
  if (!bogus) bad.push('查不到的序列号没有列成一行');
  else if (!bogus[4].includes('不存在')) bad.push(`查不到的那一行状态列是「${bogus[4]}」，应为「不存在」`);

  const alerts = await page.evaluate(() => {
    const m = [...document.querySelectorAll('.ant-modal')].find((x) =>
      (x.querySelector('.ant-modal-title')?.textContent || '').includes('按序列号移位'),
    );
    return [...(m?.querySelectorAll('.ant-alert') ?? [])].map((a) => (a.innerText || '').replace(/\s+/g, ' '));
  });
  const prob = alerts.find((t) => t.includes('不会被移动'));
  if (!prob) bad.push('没有出现「N 台不会被移动」的问题清单');
  else {
    if (!prob.includes('1 台')) bad.push(`问题清单标题应为「1 台不会被移动」：${prob.slice(0, 40)}`);
    if (!prob.includes(`${BOGUS}：系统里没有这台机器`)) bad.push(`问题清单没点名 ${BOGUS}：${prob.slice(0, 70)}`);
    if (prob.includes(one.sn)) bad.push(`在库的 ${one.sn} 被错列进「不会被移动」`);
  }
  if (!alerts.some((t) => t.includes(`一次最多 ${LIMITS.serialResolve} 个`) || t.includes(`一次最多 ${LIMITS.serialResolve} 个序列号`))) {
    const bodyTxt = await page.evaluate(() => {
      const m = [...document.querySelectorAll('.ant-modal')].find((x) =>
        (x.querySelector('.ant-modal-title')?.textContent || '').includes('按序列号移位'),
      );
      return (m?.innerText || '').replace(/\s+/g, ' ');
    });
    if (!bodyTxt.includes(`一次最多 ${LIMITS.serialResolve} 个`)) {
      bad.push(`弹窗里没有引用 LIMITS.serialResolve（${LIMITS.serialResolve}）的上限文案`);
    }
  }
  const okText = await page.evaluate(() => {
    const m = [...document.querySelectorAll('.ant-modal')].find((x) =>
      (x.querySelector('.ant-modal-title')?.textContent || '').includes('按序列号移位'),
    );
    return (m?.querySelector('.ant-modal-footer .ant-btn-primary')?.textContent || '').trim();
  });
  if (okText.replace(/\s/g, '') !== '移动1台') bad.push(`确定按钮文案是「${okText}」，应为「移动 1 台」`);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  if (bad.length) errors.push(`[locations-snmove] ${bad.slice(0, 5).join(' ; ')}`);
  else console.log(`     按序列号移位弹窗逐列核对 OK（${one.sn} 在库 / ${BOGUS} 不存在）`);
});

// 超容标记：造一个"限 1 台却放了 2 台"的库位，档案 Tab 的容量列必须标红说破
if (!READONLY) await step('locations-overcap', async () => {
  const sc = await apiGet('/stock/screen');
  const wh0 = sc.warehouses[0];
  const OVER = `ZC${stamp.slice(-4)}`;
  const FIT = `ZK${stamp.slice(-4)}`;
  const a = await apiPost(`/warehouses/${wh0.id}/locations`, { code: OVER, name: '自检超容库位', capacity: 5 });
  let b = null;
  const pool = await apiGet(`/stock/serials?warehouseId=${wh0.id}&status=IN_STOCK&pageSize=10`);
  const pick = pool.items ?? [];
  if (pick.length < 3) {
    await apiDel(`/warehouses/${wh0.id}/locations/${a.id}`).catch(() => undefined);
    throw new Error(`在库机器只有 ${pick.length} 台，凑不出超容场景`);
  }
  const origin = Object.fromEntries(pick.slice(0, 3).map((s) => [s.id, s.location?.id ?? null]));
  try {
    b = await apiPost(`/warehouses/${wh0.id}/locations`, { code: FIT, name: '自检限容未超', capacity: 5 });
    await apiPost('/stock/move-location', { serialIds: pick.slice(0, 2).map((s) => s.id), locationId: a.id });
    await apiPost('/stock/move-location', { serialIds: [pick[2].id], locationId: b.id });
    // 移库进去时后端按上限拦（限 5 装 2 台过得去），所以超容要**先塞满再改小上限**来造 ——
    // 这正是 capacity.ts 注释里的语义："已经在架上的不会被赶走，但再也塞不进新的"。
    await apiSend('PUT', `/warehouses/${wh0.id}/locations/${a.id}`, { capacity: 1 });
    // 移位是脚本直接调接口做的，react-query 不知情 —— 必须点界面自己的刷新按钮把缓存打掉，
    // 否则档案 Tab 的 qtyMap 还是旧台数，这条断言测的就是缓存而不是渲染条件。
    await page.getByRole('button', { name: '刷新' }).click();
    await until(async () => (await page.locator(`[aria-label^="库位 ${OVER} "]`).count()) > 0, 12000);

    await page.locator('.ant-tabs-tab', { hasText: '仓库与库位档案' }).click();
    await page.waitForTimeout(700);
    await page.locator('.ant-table-row-expand-icon').first().click();
    await until(async () => (await page.locator('.ant-table-expanded-row .ant-table-row', { hasText: OVER }).count()) > 0, 12000);

    const cells = await page.evaluate((codes) => {
      const out = {};
      for (const code of codes) {
        const row = [...document.querySelectorAll('.ant-table-expanded-row .ant-table-row')].find((r) =>
          (r.textContent || '').includes(code),
        );
        if (!row) {
          out[code] = null;
          continue;
        }
        // 按表头文字定位「容量」列的下标：上一版用 /台/ 去挑 td，结果先命中左边的
        // 「在库机器 = 2 台」，于是断言读的根本不是容量列（ZC 显示 2 台被判成没标红）。
        const table = row.closest('table');
        const idx = [...(table?.querySelectorAll('thead th') ?? [])].findIndex((th) =>
          (th.textContent || '').includes('容量'),
        );
        const cap = idx >= 0 ? row.querySelectorAll('td')[idx] : null;
        const el = cap?.querySelector('.wms-num');
        out[code] = {
          idx,
          text: (cap?.textContent || '').replace(/\s+/g, ' ').trim(),
          color: el ? getComputedStyle(el).color : null,
          danger: !!el && /danger/.test(el.className),
          delDisabled: [...row.querySelectorAll('button')].some((x) => (x.textContent || '').includes('删') && x.disabled),
        };
      }
      return out;
    }, [OVER, FIT]);

    const bad = [];
    const c1 = cells[OVER];
    if (!c1) bad.push(`档案表里找不到超容库位 ${OVER}`);
    else {
      if (c1.idx < 0) bad.push('档案表里找不到「容量」表头，这一条没测到东西');
      if (!/2\s*\/\s*1\s*台/.test(c1.text)) bad.push(`${OVER} 容量列是「${c1.text}」，应显示 2 / 1 台`);
      // 超员必须"看得见"：标红（danger class 或颜色与普通档不同）
      if (!c1.danger && c1.color === cells[FIT]?.color) {
        bad.push(`${OVER} 超容却没有标红（「${c1.text}」颜色 ${c1.color} 与未超容的 ${FIT} 相同）`);
      }
      if (c1.delDisabled !== true) bad.push(`${OVER} 上还有 2 台，删除按钮却可点（应先移走才让删）`);
    }
    const c2 = cells[FIT];
    if (!c2) bad.push(`档案表里找不到限容库位 ${FIT}`);
    else {
      if (!/1\s*\/\s*5\s*台/.test(c2.text)) bad.push(`${FIT} 容量列是「${c2.text}」，应显示 1 / 5 台`);
      if (c2.danger) bad.push(`${FIT} 没有超容却被标红`);
    }
    if (bad.length) errors.push(`[locations-overcap] ${bad.slice(0, 5).join(' ; ')}`);
    else console.log(`     超容标记 OK（${OVER} 2/1 标红且禁删，${FIT} 1/5 不标红）`);
    await shot('11c-locations-overcap');
  } finally {
    // 机器送回原库位、临时库位删掉：别把超容状态留给后面的步骤
    for (const [sid, lid] of Object.entries(origin)) {
      if (lid) await apiPost('/stock/move-location', { serialIds: [sid], locationId: lid }).catch(() => undefined);
    }
    for (const loc of [a, b]) {
      if (loc?.id) await apiDel(`/warehouses/${wh0.id}/locations/${loc.id}`).catch(() => undefined);
    }
    await page.locator('.ant-tabs-tab', { hasText: '库位总览' }).click().catch(() => {});
    await page.getByRole('button', { name: '刷新' }).click().catch(() => {});
    await page.waitForTimeout(800);
  }
});

// ---------------------------------------------------------------- 仓库档案这一支的回归网
// 拆 Locations.tsx 之前必须补的一条：上面 location-crud 只走**库位**弹窗，而
// 「新建仓库 / 编辑回填 / 停用」这一整支从来没有界面断言。
// 把 whModal 摘成独立组件后，最容易接错又最不会红的正是这三处：
//   · Form 的 `key` 接错 → 编辑 B 仓时表单里还是 A 仓的值（不报错，保存就把别的仓改了）；
//   · `open={!!whModal}` 接错 → 弹窗根本不出现，用户点「新建仓库」没反应；
//   · 停用后没刷新缓存 → 已停用的仓库还留在库位总览的下拉里，能往一个停用仓里建库位。
// 所以这里逐条断言，而不是只截一张图。
if (!READONLY) await step('warehouses-crud', async () => {
  const CODE = `TW${stamp.slice(-4)}`;
  const NAME = `UITEST 自检仓 ${stamp}`;
  const NAME2 = `UITEST 自检仓改名 ${stamp}`;
  const bad = [];
  const whRow = (text) =>
    page.evaluate((t) => {
      const row = [...document.querySelectorAll('.ant-table-tbody .ant-table-row')].find((r) =>
        (r.textContent || '').includes(t),
      );
      if (!row) return null;
      return {
        cells: [...row.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
        // antd 给"两个汉字且无图标"的按钮加了两字之间的间距，取文本时统一剥掉空白再比，
        // 否则「启 用」永远匹配不上「启用」。
        btns: [...row.querySelectorAll('button')].map((b) => (b.textContent || '').replace(/\s/g, '')),
      };
    }, text);
  const modalInputs = () =>
    page.locator('.ant-modal input').evaluateAll((els) => els.map((e) => e.value));
  const selectOptions = async () => {
    // antd v6 的可点击区是 `.ant-select-content`（`.ant-select-selector` 是 v5 的类名，
    // 在这里根本匹配不到，会一直等到 30 秒超时）。
    await page.locator('.ant-select-content').first().click();
    await page.waitForTimeout(500);
    const out = await page
      .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content')
      .evaluateAll((els) => els.map((e) => (e.textContent || '').trim()));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    return out;
  };

  try {
    await page.locator('.ant-tabs-tab', { hasText: '仓库与库位档案' }).click();
    await page.waitForTimeout(700);

    // ---- 新建
    await page.getByRole('button', { name: '新建仓库' }).click();
    await page.waitForTimeout(500);
    const blank = await modalInputs();
    if (blank.some((v) => v)) bad.push(`「新建仓库」弹窗不是空的，残留了上次的值：${JSON.stringify(blank)}`);
    await page.getByPlaceholder('WH-01').fill(CODE);
    await page.getByPlaceholder('中心仓').fill(NAME);
    // 负责人用 nth 而不是 getByPlaceholder('选填')：地址的 placeholder 也以「选填」开头，
    // Playwright 的字符串匹配是子串匹配，会同时命中两个输入框（严格模式下直接报错）。
    await page.getByPlaceholder('高新区天府二街').fill('天府二街 88 号');
    await page.locator('.ant-modal input').nth(3).fill('自检员');
    await page.locator('.ant-modal-footer button.ant-btn-primary').click();
    await page.getByText(`仓库 ${NAME} 已创建`).first().waitFor({ timeout: WAIT }).catch(() => {
      bad.push('新建仓库后没有出现「仓库 … 已创建」提示');
    });
    await page.waitForTimeout(900);
    const created = await whRow(CODE);
    if (!created) bad.push(`新建的仓库 ${CODE} 没出现在档案表里（列表没刷新或编码没保存）`);
    else {
      const joined = created.cells.join(' | ');
      if (!joined.includes(NAME)) bad.push(`档案行的名称不是「${NAME}」：${joined.slice(0, 90)}`);
      if (!joined.includes('自检员')) bad.push(`负责人没存进档案表（PUT/POST 的 body 漏了 manager）：${joined.slice(0, 90)}`);
      if (!joined.includes('天府二街')) bad.push(`地址没存进档案表（body 漏了 address）：${joined.slice(0, 90)}`);
    }

    // ---- 编辑回填：这一条专防 key / initialValues 接错
    const rowLoc = page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: CODE });
    const editBtns = await rowLoc.locator('button', { hasText: /编\s*辑/ }).all();
    if (!editBtns.length) bad.push(`${CODE} 那一行找不到「编辑」按钮`);
    else {
      await editBtns[0].click();
      await page.waitForTimeout(600);
      const filled = await modalInputs();
      if (filled[0] !== CODE || filled[1] !== NAME) {
        bad.push(`编辑弹窗回填错了：编码「${filled[0]}」名称「${filled[1]}」，应为 ${CODE} / ${NAME}`);
      }
      await page.getByPlaceholder('中心仓').fill(NAME2);
      await page.locator('.ant-modal-footer button.ant-btn-primary').click();
      await page.getByText(`仓库 ${NAME2} 已保存`).first().waitFor({ timeout: WAIT }).catch(() => {
        bad.push('改名保存后没有出现「仓库 … 已保存」提示');
      });
      await page.waitForTimeout(900);
      const renamed = await whRow(CODE);
      if (!renamed || !renamed.cells.join(' ').includes(NAME2)) {
        bad.push(`保存后档案行仍显示旧名：${(renamed?.cells ?? []).join(' ').slice(0, 90)}`);
      }
    }

    // ---- 停用 → 库位总览的下拉里不该再有它 → 启用
    await page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: CODE }).locator('button', { hasText: /停\s*用/ }).first().click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: '确定停用' }).click();
    await page.getByText(`已停用仓库 ${NAME2}`).first().waitFor({ timeout: WAIT }).catch(() => {
      bad.push('停用后没有出现「已停用仓库 …」提示');
    });
    await page.waitForTimeout(900);
    const off = await whRow(CODE);
    if (!off || !off.cells.join(' ').includes('停用')) bad.push(`停用后状态列没写成「停用」：${(off?.cells ?? []).join(' ').slice(0, 80)}`);
    if (off && !off.btns.some((b) => b.includes('启用'))) bad.push(`停用后操作列没换成「启用」，用户没法恢复：${off.btns.join('/')}`);

    await page.locator('.ant-tabs-tab', { hasText: '库位总览' }).click();
    await page.waitForTimeout(700);
    const optsOff = await selectOptions();
    if (optsOff.includes(NAME2)) bad.push(`仓库已停用，却还出现在库位总览的仓库下拉里`);
    if (!optsOff.length) bad.push('库位总览的仓库下拉一个选项都没有（拆分后 options 传丢了）');

    await page.locator('.ant-tabs-tab', { hasText: '仓库与库位档案' }).click();
    await page.waitForTimeout(600);
    await rowLoc.locator('button', { hasText: /启\s*用/ }).first().click();
    await page.getByText(`已启用仓库 ${NAME2}`).first().waitFor({ timeout: WAIT }).catch(() => {
      bad.push('重新启用后没有出现「已启用仓库 …」提示');
    });
    await page.waitForTimeout(800);
    await page.locator('.ant-tabs-tab', { hasText: '库位总览' }).click();
    await page.waitForTimeout(700);
    const optsOn = await selectOptions();
    if (!optsOn.includes(`${NAME2}（0 台）`) && !optsOn.some((t) => t.startsWith(NAME2))) {
      bad.push(`重新启用后仍不在下拉里：${optsOn.slice(0, 5).join(' / ')}`);
    }

    if (bad.length) errors.push(`[warehouses-crud] ${bad.slice(0, 6).join(' ; ')}`);
    else console.log(`     仓库档案全链 OK（新建 / 回填 ${CODE} / 改名 / 停用隐藏 / 启用恢复）`);
    await shot('11d-warehouses-crud');
  } finally {
    // 停用态留给后面的步骤会改变仓库下拉口径，恢复成启用再走
    await page.locator('.ant-tabs-tab', { hasText: '库位总览' }).click().catch(() => {});
    await page.getByRole('button', { name: '刷新' }).click().catch(() => {});
    await page.waitForTimeout(600);
  }
});

// ---------------------------------------------------------------- 库位查询
await step('query', async () => {
  await page.locator('.ant-menu-item', { hasText: '库位查询' }).first().click();
  await page.getByText('按型号、配置或序列号查机器放在哪个库位').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('15-query');

  // 按 CPU 缩小范围
  await page.locator('#cpu').fill('i7');
  await page.getByRole('button', { name: /查\s*询/ }).click();
  await page.waitForTimeout(1000);
  await shot('16-query-cpu');
});

// ---------------------------------------------------------------- 单据中心（一台机器的完整履历）
await step('machine', async () => {
  // 顶栏的补打入口应该已经不在了（搬到这一页来）
  const headerReprint = await page.locator('.ant-layout-header button[aria-label="补打标签"]').count();
  if (headerReprint > 0) errors.push('[machine] 顶栏仍挂着「补打标签」入口，但导航里已经搬走');

  await page.locator('.ant-menu-item', { hasText: '单据中心' }).first().click();
  await page.getByText('按序列号查一台机器的完整履历').waitFor({ timeout: WAIT });

  // 拿一台真在库的机器来查，而不是写死一个号（号可能被上一轮自检出库掉了）
  const sn = await page.evaluate(async () => {
    const r = await fetch('/api/stock/serials?status=IN_STOCK&pageSize=1');
    const d = await r.json();
    return d?.items?.[0]?.sn ?? '';
  });
  if (!sn) {
    errors.push('[machine] 没有在库机器，这一页等于没测');
    return;
  }
  await page.getByPlaceholder(/扫码枪扫一下/).fill(sn);
  await page.getByRole('button', { name: '查履历' }).click();
  await page.getByText(`机器档案 · ${sn}`).waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);

  const body = await page.locator('body').innerText();
  if (!/履历（共 \d+ 条）/.test(body)) errors.push('[machine] 没有渲染出履历时间轴');
  const evtCount = await page.locator('.ant-timeline-item').count();
  if (evtCount === 0) errors.push('[machine] 履历一条都没有（这台机器至少该有一条入库流水）');

  // 这次报的是"履历太粗"：入库那一条必须写清当时放进哪一格，
  // 光有仓库名等于没答 —— 一个仓库几十上百个库位。
  const firstIn = await page.evaluate(async (target) => {
    const d = await (await fetch('/api/stock/serial/' + encodeURIComponent(target), { headers: { Cookie: document.cookie } })).json();
    const row = (d.timeline ?? []).find((t) => t.direction === 'IN');
    return { bizNo: row?.bizNo, location: row?.location ?? null, partner: row?.partner ?? null };
  }, sn);
  if (firstIn.location) {
    const items = await page.locator('.ant-timeline-item').allInnerTexts();
    const line = items.find((t) => firstIn.bizNo && t.includes(firstIn.bizNo)) ?? '';
    if (!line.includes(firstIn.location)) {
      errors.push(`[machine] 接口给了库位 ${firstIn.location}，时间轴那行却没显示：${line.split('\n').join(' | ').slice(0, 90)}`);
    }
  }
  // 库位移动不在流水里，必须靠 moves 单独并进来；少了它"经历了什么"就缺一块
  const moved = await page.evaluate(async (target) => {
    const r = await fetch('/api/stock/serial/' + encodeURIComponent(target));
    const d = await r.json();
    return (d?.moves ?? []).length;
  }, sn);
  const moveItems = await page.locator('.ant-timeline-item', { hasText: '库位移动' }).count();
  if (moved > 0 && moveItems === 0) {
    errors.push(`[machine] 接口有 ${moved} 条库位移动，时间轴里却一条都没显示`);
  }
  // ---- 撤销过的机器：两条流水记在同一个记账时刻，界面必须排出确定的先后并说清为什么
  // （撤销腿的 occurredAt 故意沿用被冲那一笔，作废单在任何口径净额才都为零。
  //  没有"真实写入时刻"这一层，谁在上面全靠数据库碰巧怎么返回。）
  try {
    const oneRow = ((await apiGet(`/stock/serials?sn=${encodeURIComponent(sn)}`))?.items ?? [])[0];
    const custList = await apiGet('/partners');
    const cust = (custList.items ?? custList ?? []).find((p) => p.type === 'CUSTOMER');
    const oneOut = await apiPost('/outbound', {
      type: 'SALE',
      warehouseId: oneRow?.warehouse?.id,
      partnerId: cust?.id,
      confirm: true,
      lines: [{ productId: oneRow?.productId, qty: 1, unitPriceCents: 0, snList: [sn] }],
    });
    await new Promise((r) => setTimeout(r, 1200)); // 让两条流水的写入时刻真的差开（同一毫秒排不出先后）
    await apiPost(`/outbound/${oneOut.id}/cancel`, {});
    await page.getByRole('button', { name: '查履历' }).click();
    await page.waitForTimeout(900);
    // 必须点「刷新」而不是只看界面：这一页的 query 有 5 秒 staleTime，
    // 刚出库+撤销再点「查履历」拿到的是缓存里的旧履历（表现成"撤销那条根本不存在"）
    await page.getByRole('button', { name: /刷\s*新/ }).first().click();
    await page.waitForTimeout(1500);
    const items = await page.locator('.ant-timeline-item').allInnerTexts();
    const iRev = items.findIndex((t) => t.includes('撤销出库'));
    const iFwd = items.findIndex((t) => t.includes('出库') && !t.includes('撤销出库'));
    if (iRev < 0 || iFwd < 0) {
      errors.push(`[machine] 时间线里找不到「出库 / 撤销出库」这一对（${items.length} 条：${items.map((x) => x.split('\n')[0]).slice(0, 4).join(' | ')}）`);
    } else if (iRev > iFwd) {
      errors.push('[machine] 撤销那条排在被冲那一笔下面 —— 它明明发生得更晚（同一记账时刻没有按真实写入时刻定先后）');
    } else if (!items[iRev].includes('实际操作')) {
      errors.push(`[machine] 撤销那条没写出真实操作时刻，两条时间一样的记录看不出为什么这样排：${items[iRev].replace(/\s+/g, ' ').slice(0, 90)}`);
    }
  } catch (err) {
    errors.push(`[machine] 造"出库再撤销"这条记录失败，撤销排序等于没测：${String(err.message).slice(0, 140)}`);
  }

  if ((await page.getByRole('button', { name: /打印这张标签/ }).count()) === 0) {    errors.push('[machine] 档案卡里没有「打印这张标签」');
  }
  if ((await page.getByRole('button', { name: /补打标签/ }).count()) === 0) {
    errors.push('[machine] 批量补打入口不在这一页');
  }
  console.log(`     ${sn}：履历 ${evtCount} 条（其中库位移动 ${moveItems} 条）`);
  await shot('16b-machine');
});

// ---------------------------------------------------------------- 改这台机器的档案
/**
 * 「单据中心 → 修改这台机器」的真动作。
 *
 * 这一条要钉住的是三件"少一件就静默歪掉"的事：
 * ① **改之前的配置在履历里看得见** —— 用户提这个需求原话就是"我也要在履历中能查到之前的配置"；
 * ② 在库机器换绑必须补一出一进两条流水并同步余额，`/stock/verify` 全程是平的
 *    （只改档案不补腿 = 型号台数与流水不一致，而这在界面上看不出来）；
 * ③ 保存后必须说清"挂到已有型号"还是"新建了一份档案" —— 这套系统出过两次型号裂号，
 *    提示含糊等于把最常见的误操作藏起来。
 * 每一步都以「退回这次之前」收尾，所以库里的数不会因为这轮自检而漂移。
 */
await step('machine-edit', async () => {
  const drawer = page.locator('.ant-drawer-open');
  const field = (label) => drawer.locator('.ant-form-item').filter({ hasText: label }).locator('input, textarea').first();
  const toastAll = async () => (await page.locator('.ant-message-notice').allInnerTexts()).join(' | ').replace(/\s+/g, ' ');
  /**
   * 先把上一条提示摘掉再点。
   * antd 的 message 会在屏幕上留约三秒，而这条流程是"保存 → 退回 → 再保存 → 再退回"连着做，
   * 不清的话第二次的断言会读到第一次那句（实测：`已挂到型号` 那条被判成"提示说的是新建档案"，
   * 而界面当时显示的确实是上一次的红字 —— 一条会自己骗自己的判据）。
   */
  const clearToasts = () => page.evaluate(() => document.querySelectorAll('.ant-message-notice').forEach((n) => n.remove()));

  // 挑一台在库、型号名非空的机器：空型号名会被后端按"组合键第一槽"拒掉（接口回归里有那条），
  // 让它混进来只会把这一条变成假红
  const cands = ((await apiGet('/stock/serials?status=IN_STOCK&pageSize=60')).items ?? []);
  const row = cands.find((s) => (s.product?.name ?? '').trim());
  if (!row) {
    errors.push('[machine-edit] 没有在库且型号名非空的机器，这一条等于没测');
    return;
  }
  const sn = row.sn;
  // 另一个已存在的型号（用来验"挂到既有档案"那条分支：命中不到已有档案正是上一版的真错）
  const plist = ((await apiGet('/products?pageSize=200')).items ?? []);
  const other = plist.find((p) => p.id !== row.productId
    && (p.name ?? '').trim()
    && [p.name, p.cpu, p.gpu, p.ram, p.disk].join('|') !== [row.product.name, row.product.cpu, row.product.gpu, row.product.ram, row.product.disk].join('|'));
  if (!other) {
    errors.push('[machine-edit] 找不到第二个可换绑的型号档案，"挂到既有型号"那条分支等于没测');
    return;
  }

  await page.goto(`${BASE}/machine`, { waitUntil: 'load' });
  await page.getByText('按序列号查一台机器的完整履历').waitFor({ timeout: WAIT });
  await page.getByPlaceholder(/扫码枪扫一下/).fill(sn);
  await page.getByRole('button', { name: '查履历' }).click();
  await page.getByText(`机器档案 · ${sn}`).waitFor({ timeout: WAIT });

  const openBtn = page.getByRole('button', { name: '修改这台机器' });
  if ((await openBtn.count()) === 0) {
    errors.push('[machine-edit] 档案卡右上角没有「修改这台机器」（入口没了不会报错，只会让人以为这功能没做）');
    return;
  }
  await openBtn.click();
  await drawer.waitFor({ timeout: WAIT });

  const dt = (await drawer.innerText()).replace(/\s+/g, ' ');
  if (!dt.includes('这里改的是这一台')) {
    errors.push('[machine-edit] 抽屉没说明"改的是这一台、不是整个型号"（同型号其它机器会不会被带着变，是动手前最怕的事）');
  }
  // 指路不许指到一个不存在的入口：2026-12-01 这条文案写的是"请到「基础资料 → 型号」改"，
  // 而那一页从来没存在过（NAV 的「基础资料」里只有客户管理）。现在钉的是**说实话**的那半句。
  if (!dt.includes('没有型号档案页') || !dt.includes('API')) {
    errors.push(`[machine-edit] 抽屉没写明品牌/机型这类字段在本系统里**没有能改的地方**：${dt.slice(0, 150)}`);
  }
  // 打开就得看见当前值：空表单会被读成"这台机器没配置"
  for (const [label, want] of [['型号名', row.product.name], ['内存', row.product.ram ?? ''], ['硬盘', row.product.disk ?? '']]) {
    const got = await field(label).inputValue();
    if (got !== want) errors.push(`[machine-edit] 抽屉里「${label}」预填的是「${got}」，接口给的是「${want}」`);
  }
  if ((await drawer.locator('.ant-form-item').filter({ hasText: '序列号' }).count()) > 0) {
    errors.push('[machine-edit] 序列号变成了可编辑字段 —— 它是实物身份，全局唯一，改了等于换成另一台机器');
  }

  // 只改一项又不填原因：界面必须拦住（后端允许留空，"谁改的为什么改"是这一页要长期回答的）
  await field('内存').fill('UITEST-先试');
  await drawer.getByRole('button', { name: /保\s*存/ }).click();
  await page.waitForTimeout(700);
  if (!(await drawer.count())) errors.push('[machine-edit] 原因没填就保存，抽屉竟然关了');
  else if (!(await drawer.innerText()).includes('请写一句为什么改')) {
    errors.push('[machine-edit] 改动原因留空没有被拦住（履历里唯一能留下动机的地方）');
  }
  // 这张图是"改动预览"的证据：填了值之后，界面要当场说清会把什么改成什么
  await shot('16c1-machine-edit-form');

  // 取消不该留下任何痕迹
  await page.getByRole('button', { name: /取\s*消/ }).click();
  await until(async () => (await drawer.count()) === 0, 6_000);
  const untouched = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
  if (untouched.product?.name !== row.product.name || untouched.product?.ram !== (row.product.ram ?? '')) {
    errors.push('[machine-edit] 点了「取消」，档案却还是被改了');
  }

  /** 走一次"开抽屉 → 填 → 保存"，返回那句提示文本 */
  const runEdit = async (patch, wantInToast) => {
    const before = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
    await page.getByRole('button', { name: '修改这台机器' }).click();
    await drawer.waitFor({ timeout: WAIT });
    for (const [label, val] of Object.entries(patch)) await field(label).fill(val);
    await field('改动原因').fill('自检：改一下再退回');
    await clearToasts();
    await drawer.getByRole('button', { name: /保\s*存/ }).click();
    const s = await until(async () => {
      const x = await toastAll();
      return x.includes('已修改') ? x : '';
    }, 12_000);
    if (!s) errors.push(`[machine-edit] 保存之后没有"已修改"提示（当前提示：${(await toastAll()).slice(0, 120) || '一条都没有'}）`);
    else if (wantInToast && !s.includes(wantInToast)) {
      errors.push(`[machine-edit] 保存后的提示没说「${wantInToast}」：${s.slice(0, 150)}`);
    }
    await until(async () => (await drawer.count()) === 0, 8_000);
    return { before, toast: s };
  };

  /** 点履历里那批的「退回这次之前」，等界面与账都落回原样 */
  const undoBatch = async (batch, beforeText) => {
    await until(async () => (await page.locator('.ant-timeline-item').filter({ hasText: batch }).count()) > 0, 12_000);
    const item = page.locator('.ant-timeline-item').filter({ hasText: batch }).first();
    const txt = (await item.innerText().catch(() => '')).replace(/\s+/g, ' ');
    if (!txt.includes('修改档案')) errors.push(`[machine-edit] 批次 ${batch} 在履历里没被画成「修改档案」：${txt.slice(0, 90)}`);
    // 用户要的就是这一行：改之前是什么必须看得见，不然"改过"等于没记录
    if (!txt.includes(beforeText)) {
      errors.push(`[machine-edit] 履历里看不到改之前的值「${beforeText}」：${txt.slice(0, 120)}`);
    }
    await item.getByRole('button', { name: /退回这次之前/ }).click();
    const cf = page.locator('.ant-modal-wrap:not([style*="display: none"]) .ant-modal-confirm').last();
    await cf.waitFor({ timeout: WAIT });
    if (!(await cf.innerText()).includes('拒绝而不是直接覆盖')) {
      errors.push('[machine-edit] 退回的确认框没说清"之后又被人改过会拒绝"（这是防悄悄盖掉别人的修改）');
    }
    await clearToasts();
    await cf.getByRole('button', { name: /确认退回/ }).click();    const s = await until(async () => {
      const x = await toastAll();
      return x.includes('已退回') ? x : '';
    }, 12_000);
    if (!s) errors.push('[machine-edit] 点「确认退回」之后没有"已退回"提示');
  };

  // ① 换绑到一个系统里还没有的配置 → 必须说"新建了型号档案"，并且补两条流水
  const uid = `UITEST 换绑 ${Date.now() % 100000}`;
  const e1 = await runEdit(
    { 型号名: uid, 内存: 'UITEST-RAM', 硬盘: 'UITEST-DISK', 入库成本: '1234.56', 备注: 'UITEST 自检改的备注' },
    `新建了型号档案`,
  );
  const mid = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
  if (mid.product?.name !== uid || mid.product?.ram !== 'UITEST-RAM') {
    errors.push(`[machine-edit] 保存后接口读回来的还是 ${mid.product?.name} / ${mid.product?.ram}`);
  }
  if (mid.costCents !== 123456) errors.push(`[machine-edit] 入库成本改完是 ${mid.costCents} 分（应为 123456，元→分换算错了？）`);
  if (mid.location?.code !== e1.before.location?.code || mid.status !== e1.before.status) {
    errors.push('[machine-edit] 改档案把库位或状态也动了 —— 这个入口只管属性，位置走移位、状态走单据');
  }
  const legs = (mid.timeline ?? []).filter((l) => l.bizType === 'RESPEC_IN' || l.bizType === 'RESPEC_OUT');
  if (legs.length < 2) {
    errors.push('[machine-edit] 在库机器换绑没有补一出一进两条流水（余额是缓存，流水才是真相，缺腿就是账实不符）');
  } else if (legs[legs.length - 1].at !== legs[legs.length - 2].at) {
    errors.push('[machine-edit] 换绑的两腿记账时间不同（与调拨两腿同形的问题：重放时会计到两天去）');
  }
  const v1 = await apiGet('/stock/verify');
  if (!v1?.ok) errors.push(`[machine-edit] 换绑之后账实对不上：${JSON.stringify(v1?.issues ?? []).slice(0, 160)}`);
  // 两腿在履历里不各占一条（折进「修改档案」那一条），否则一次改动在时间线上出现三遍
  if ((await page.locator('.ant-timeline-item').filter({ hasText: '换绑型号' }).count()) > 0) {
    errors.push('[machine-edit] 换绑的两腿流水在履历里各画了一条（一次改动出现三遍，读的人不知道信哪条）');
  }
  const b1 = (mid.edits ?? []).slice(-1)[0]?.batch;
  if (!b1) errors.push('[machine-edit] 接口没带出这次的变更批次，履历里那条「修改档案」无从对照');
  await shot('16c-machine-edit');
  await undoBatch(b1, e1.before.product?.ram || '（空）');
  const back1 = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
  if (back1.product?.id !== e1.before.product?.id || back1.costCents !== e1.before.costCents || back1.remark !== e1.before.remark) {
    errors.push('[machine-edit] 退回之后没有回到改之前的值（型号/成本/备注至少有一项没还原）');
  }
  const v2 = await apiGet('/stock/verify');
  if (!v2?.ok) errors.push(`[machine-edit] 退回之后账实对不上：${JSON.stringify(v2?.issues ?? []).slice(0, 160)}`);
  const b1u = (back1.edits ?? []).slice(-1)[0]?.batch;
  const undoItem = (await page.locator('.ant-timeline-item').filter({ hasText: b1u }).first().innerText().catch(() => '')).replace(/\s+/g, ' ');
  if (!undoItem.includes('退回这次修改')) {
    errors.push(`[machine-edit] 退回那一批在履历里没被叫成「退回这次修改」：${undoItem.slice(0, 90)}`);
  }

  // ② 换绑到系统里**已有**的另一个型号 → 提示必须是"已挂到型号"，不能再新建一份。
  // 断言"看得见旧值"时取的是
  // **真的会变的那一项** —— 上一版在这里红过一次，红的是判据自己：
  // 挑到的目标型号恰好内存也是 8G，内存根本没进变更表，而判据在找"改之前的 8G"
  const SPEC2 = ['name', 'cpu', 'gpu', 'ram', 'disk'];
  const e2before = await apiGet(`/stock/serial/${sn}`);
  const changed2 = SPEC2.filter((k) => String(e2before.product?.[k] ?? '') !== String(other[k] ?? ''));
  if (!changed2.length) {
    errors.push('[machine-edit] 第二个型号与当前档案五项配置一模一样，"挂到既有型号"这条分支等于没测');
    return;
  }
  const e2 = await runEdit(
    { 型号名: other.name, CPU: other.cpu ?? '', 显卡: other.gpu ?? '', 内存: other.ram ?? '', 硬盘: other.disk ?? '' },
    `已挂到型号 ${other.sku}`,
  );
  const mid2 = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
  if (mid2.product?.id !== other.id) {
    errors.push(`[machine-edit] 换绑到既有型号 ${other.sku} 之后，这台机器挂的却是 ${mid2.product?.name}（组合键没匹配上，等于又建了一份）`);
  }
  const probe2 = changed2[0] === 'name' ? e2before.product?.name : e2before.product?.[changed2[0]] || '（空）';
  await undoBatch((mid2.edits ?? []).slice(-1)[0]?.batch, probe2);
  const back2 = await apiGet(`/stock/serial/${encodeURIComponent(sn)}`);
  if (back2.product?.id !== e2.before.product?.id) {
    errors.push('[machine-edit] 第二次退回之后没回到原来的型号档案');
  }
  const v3 = await apiGet('/stock/verify');
  if (!v3?.ok) errors.push(`[machine-edit] 收尾对账不平：${JSON.stringify(v3?.issues ?? []).slice(0, 160)}`);
  await shot('16d-machine-edit-undo');

  // 手机端：抽屉占满屏宽，八个字段一格一行 —— 这类"并排两格"的表单最容易在 390 上溢出，
  // 而 `test:mobile` 只看页面主体，浮层不在它的路径里
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '修改这台机器' }).click();
  await drawer.waitFor({ timeout: WAIT });
  // 抽屉是滑进来的：动画中途量 scrollWidth 会量到一个半宽的容器（判据假绿），
  // 截图也会拍到"页面 + 还没出现的抽屉"（实测：boundingBox 已经 390×844，
  // 而 wrapper 的 opacity 还没到 1，图里只有后面那页 —— 一张拍不到东西的截图等于没看）
  const settled = await until(async () => page.evaluate(() => {
    const w = document.querySelector('.ant-drawer-content-wrapper');
    const d = document.querySelector('.ant-drawer-body');
    if (!w || !d || getComputedStyle(w).opacity !== '1' || d.clientWidth < 300) return null;
    return { scroll: d.scrollWidth, client: d.clientWidth };
  }), 6_000);
  if (!settled) errors.push('[machine-edit] 手机端（390）抽屉一直没画出来（宽度或透明度没落定）');
  else if (settled.scroll > settled.client + 1) {
    errors.push(`[machine-edit] 手机端抽屉横向溢出 ${settled.scroll - settled.client}px（视口 390）`);
  }
  await shot('16e-machine-edit-mobile');
  await page.getByRole('button', { name: /取\s*消/ }).click();
  await until(async () => (await drawer.count()) === 0, 6_000);
  await page.setViewportSize({ width: 1600, height: 900 });

  console.log(`     ${sn}：换绑 UITEST → 退回 → 挂到既有 ${other.sku} → 退回，全程对账平`);
});

// ---------------------------------------------------------------- 在库机型统计
// 这一页以前完全没有自检覆盖，所以它的导出按钮漂成了"蓝色主按钮 + 只写导出"也没人发现。
await step('models', async () => {
  await page.locator('.ant-menu-item', { hasText: '在库机型' }).first().click();
  await page.getByText(/按「型号 \+ CPU \+ 显卡」统计/).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);

  const btn = page.getByRole('button', { name: /导出 Excel/ });
  if ((await btn.count()) === 0) errors.push('[models] 导出按钮不是「导出 Excel」，和其它页面不一致');
  else {
    const cls = await btn.first().getAttribute('class');
    // 其它三处都是默认（非主）样式；漂成 primary 就是这次发现的问题
    if (cls && /ant-btn-primary/.test(cls)) {
      errors.push(`[models] 导出按钮是主按钮样式（蓝色），其它页面是默认样式：${cls.slice(0, 80)}`);
    }
  }
  if ((await page.locator('button[aria-label="选择导出格式"]').count()) === 0) {
    errors.push('[models] 没有格式选择下拉（CSV 入口丢了）');
  }

  // 点开下拉确认菜单文案与其它页一致（文案抄三份就会各写各的）
  await page.locator('button[aria-label="选择导出格式"]').click();
  await page.waitForTimeout(500);
  const menuText = await page.locator('.ant-dropdown-menu').first().innerText().catch(() => '');
  if (!menuText.includes('导出 Excel（.xlsx，推荐）') || !menuText.includes('导出 CSV（给脚本或别的软件用）')) {
    errors.push(`[models] 导出菜单文案与其它页面不一致：${menuText.replace(/\n/g, ' | ').slice(0, 80)}`);
  }
  // 「数量排序」：文案与方向必须对得上。约定是**正序 = 多的在前（默认）**、倒序 = 少的在前，
  // 最怕的是文案换了、点下去方向反了，或者 README 还在说旧文案。
  const seg = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.ant-segmented-item')];
    return items.map((x) => ({
      label: (x.textContent || '').trim(),
      selected: /selected/.test(x.className),
    }));
  });
  const labels = seg.map((s) => s.label).join('/');
  if (labels !== '正序/倒序') errors.push(`[models] 数量排序文案不是「正序/倒序」，而是「${labels}」`);
  if (!seg.find((s) => s.label === '正序')?.selected) {
    errors.push('[models] 默认应是「正序」（多的在前），现在不是');
  }

  const firstQty = async () =>
    page.evaluate(() => {
      const cell = document.querySelector('.ant-table-tbody .ant-table-row .wms-num');
      return parseInt((cell?.textContent || '').replace(/\D/g, ''), 10);
    });
  const qtyDefault = await firstQty();
  await page.locator('.ant-segmented-item', { hasText: '倒序' }).click();
  await page.waitForTimeout(1500);
  const qtyReversed = await firstQty();
  if (!(qtyDefault > qtyReversed)) {
    errors.push(
      `[models] 切到「倒序」后首行台数没有变小（正序 ${qtyDefault} → 倒序 ${qtyReversed}），文案和方向对不上`,
    );
  } else {
    console.log(`     数量排序 OK（正序首行 ${qtyDefault} 台 → 倒序首行 ${qtyReversed} 台）`);
  }
  await page.locator('.ant-segmented-item', { hasText: '正序' }).click();
  await page.waitForTimeout(600);
  await page.keyboard.press('Escape');
  await shot('16c-models');
});

// ---------------------------------------------------------------- 待还清单
await step('loans', async () => {
  await page.locator('.ant-menu-item', { hasText: '待还清单' }).first().click();
  await page.getByText('借出和送修的机器都在这儿').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);

  // 这次新加的两个控件：关键词框里的相机、导出格式选择
  const cam = page.locator('button[aria-label="待还清单相机扫码"]');
  if ((await cam.count()) === 0) errors.push('[loans] 关键词框里没有相机扫码按钮');
  else {
    const box = await cam.boundingBox();
    if (!box || box.width < 28 || box.height < 28) {
      errors.push(`[loans] 相机按钮点击区 ${box ? `${Math.round(box.width)}×${Math.round(box.height)}` : '量不到'}，手机上不够按`);
    }
  }
  if ((await page.getByRole('button', { name: /导出 Excel/ }).count()) === 0) {
    errors.push('[loans] 没有「导出 Excel」按钮（只有 CSV 就是这次要修的问题）');
  }
  if ((await page.locator('button[aria-label="选择导出格式"]').count()) === 0) {
    errors.push('[loans] 导出没有格式选择，CSV 又变成唯一选项');
  }

  // 关键词框带 suffix 后不能被撑高（和同排控件对齐）
  const heights = await page.evaluate(() => {
    const form = document.querySelector('.ant-card form');
    const q = form?.querySelector('.ant-input-affix-wrapper');
    const sel = form?.querySelector('.ant-select');
    return {
      q: q ? +q.getBoundingClientRect().height.toFixed(1) : null,
      sel: sel ? +sel.getBoundingClientRect().height.toFixed(1) : null,
    };
  });
  // 同上：量不到就报错，别让这条断言悄悄变成"永远不跑"
  if (!heights.q || !heights.sel) {
    errors.push(`[loans] 量不到关键词框或下拉的高度（${heights.q} / ${heights.sel}），对齐这条等于没测`);
  } else if (Math.abs(heights.q - heights.sel) > 1) {
    errors.push(`[loans] 关键词框 ${heights.q}px 与旁边下拉 ${heights.sel}px 不齐`);
  }

  // 扫出来的号要真的能筛：填 SN 再查，列表只剩这台
  const sn = await page.evaluate(async () => {
    const d = await (await fetch('/api/loans?pageSize=1', { headers: { Cookie: document.cookie } })).json();
    return d?.items?.[0]?.sn ?? '';
  });
  if (sn) {
    await page.getByPlaceholder(/序列号 \/ 型号 \/ 客户/).fill(sn);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1200);
    const rows = await page.locator('.ant-table-tbody .ant-table-row').count();
    const text = await page.locator('.ant-table-tbody').innerText();
    if (rows !== 1 || !text.includes(sn)) {
      errors.push(`[loans] 按 SN「${sn}」筛选后应有 1 行且含该号，实际 ${rows} 行`);
    } else {
      console.log(`     关键词筛选 OK（${sn} → 1 行）`);
    }
  } else {
    console.log('     （当前没有在借机器，跳过关键词筛选）');
  }

  await shot('17-loans');
});

/**
 * 待还清单的**写动线**（2026-11-29 补）。
 *
 * 上面那条 `loans` 守的是筛选与控件形状（相机按钮、导出格式、输入框对齐），
 * 也就是说这一页**两个真正的写操作从来没在界面层测过**：「续借」和「归还」。
 * 归还尤其值得钉：它不是改一个字段，而是**自动生成并确认一张入库单** ——
 * 机器状态、库位、流水、单据四件事要同时落下，而界面上只剩一行提示。
 *
 * 判据全部走**绝对值**（吸取 `stocktake` 那一刀的教训：相对判据抓不到两边一起错）：
 *   · 续借弹窗默认日期 == 接口里的应还日 +30 天（应还日过期时用今天 +30）；
 *   · 我改成 2027-03-01 之后，接口 `dueDate` 必须就是它；
 *   · 归还之后：这台机器**从清单消失**、状态回 IN_STOCK、库位 == 我选的那一个、
 *     流水条数**恰好 +1**、界面提示里的入库单号在 `/inbound` 里确实是 CONFIRMED；
 *   · 列表那一行要真的消失（这条的靶子是"成功后没刷新"——数据没了却不报错的那一类）。
 */
if (!READONLY) await step('loans-flow', async () => {
  const bad = [];
  const NEW_DUE = '2027-03-01';

  await page.locator('.ant-menu-item', { hasText: '待还清单' }).first().click();
  await page.getByText('借出和送修的机器都在这儿').waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);

  const all = await apiGet('/loans?pageSize=50');
  const pick = (all.items ?? []).find((x) => x.kind === 'LOAN');
  if (!pick) {
    console.log('     （当前没有"借出中"的机器，loans-flow 没法测 —— 这不是通过）');
    return;
  }

  // 用关键词把这一台单独筛出来：后面"它从清单消失"才有唯一判据
  await page.getByPlaceholder(/序列号 \/ 型号 \/ 客户/).fill(pick.sn);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1000);
  if ((await page.locator('.ant-table-tbody .ant-table-row').count()) !== 1) {
    bad.push(`按 SN ${pick.sn} 筛完应有 1 行，实际 ${(await page.locator('.ant-table-tbody .ant-table-row').count())} 行`);
  }

  const row = page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: pick.sn }).first();
  /**
   * 只作用于**当前打开着**的那个弹窗。
   * 这一页有两个 Modal（归还 / 续借）且都没有 destroyOnHidden，关着的那个 DOM 还在，
   * 不加这层限定就会点到隐藏弹窗的按钮（2026-11-29 第一轮：日期框里按 Enter 已经把续借
   * 表单提交、弹窗关掉，再点 `.ant-modal-footer button.ant-btn-primary` 就是 30 秒超时）。
   */
  const VISIBLE = '.ant-modal-wrap:not([style*="display: none"])';
  const visibleOk = async (expect) => {
    const btn = page.locator(`${VISIBLE} .ant-modal-footer button.ant-btn-primary`).first();
    // 只在"真的要点下去"的时候核对身份：回车可能已经把表单提交、弹窗已经关了（下面调用方会跳过点击），
    // 那时按钮与标题都不存在，硬查会报一条假缺陷
    if (expect && (await btn.count()) > 0) {
      // **先证明"这颗就是我刚打开那个弹窗的主按钮"再点它**。按类名点是有代价的：
      // 页面上关着的弹窗 DOM 还在，`.first()` 完全可能拿到另一个弹窗的确定按钮 ——
      // 于是"点了确定"这件事发生在错误的对象上，而流程照样往下跑。
      const t = (await btn.innerText().catch(() => '')).replace(/\s+/g, '');
      if (expect.prefix && t && !t.startsWith(expect.prefix)) {
        bad.push(`要点的主按钮文案是「${t}」，不是以「${expect.prefix}」开头 —— 当前弹窗可能不是预期的那一个`);
      }
      if (expect.contains) {
        // 用**弹窗标题**认身份，而不是 `filter({ has: btn })` 去回溯包含关系 ——
        // 后者实测会把另一个（隐藏或残留的）wrap 当成容器，读到不含这台机器的文本（第一版就是这么红的）。
        const title = (await page.locator(`${VISIBLE} .ant-modal-title`).last().innerText().catch(() => '')).replace(/\s+/g, '');
        if (!title.includes(String(expect.contains).replace(/\s+/g, ''))) {
          bad.push(`当前打开的弹窗标题是「${title}」，不含「${expect.contains}」—— 要点确定的可能是另一台机器的弹窗`);
        }
      }
    }
    return btn;
  };

  /* ---------------- 1. 续借：默认 +30 天，改日期要真的落到接口上 ---------------- */

  await row.getByRole('button', { name: /续\s*借/ }).click();
  await page.waitForTimeout(600);
  const dueInput = page.locator(`${VISIBLE} input`).first();
  const shown = (await dueInput.inputValue()).trim();
  // 默认值口径：应还日还没过期就从应还日往后 30 天，已经过期就从**今天**往后 30 天
  const base = pick.dueDate && new Date(pick.dueDate) > new Date() ? new Date(pick.dueDate) : new Date();
  const plus30 = new Date(base.getTime() + 30 * 86_400_000);
  const want = `${plus30.getFullYear()}-${String(plus30.getMonth() + 1).padStart(2, '0')}-${String(plus30.getDate()).padStart(2, '0')}`;
  if (shown !== want) bad.push(`续借弹窗默认日期是「${shown}」，按口径应是「${want}」（原应还 ${pick.dueDate ?? '未设'}）`);
  else console.log(`     续借默认 +30 天 OK（${shown}）`);

  await dueInput.fill(NEW_DUE);
  await dueInput.press('Enter');
  await page.waitForTimeout(400);
  // Enter 可能已经把表单提交了（弹窗随之关掉）——那也算走通，不再点一次
  const okExtend = await visibleOk({ prefix: '确认', contains: pick.sn });
  if (await okExtend.count()) await okExtend.click();
  await page.getByText(`已把 ${pick.sn} 的应还日期改到`).first().waitFor({ timeout: WAIT }).catch(() => {
    bad.push('续借之后没有出现「已把 … 的应还日期改到 …」提示');
  });
  await page.waitForTimeout(900);
  const afterExtend = await apiGet(`/loans?q=${pick.sn}&pageSize=5`);
  const gotDue = (afterExtend.items ?? []).find((x) => x.sn === pick.sn)?.dueDate ?? '';
  if (!String(gotDue).startsWith(NEW_DUE)) bad.push(`续借说成功了，接口里的应还日却还是「${gotDue || '空'}」（应为 ${NEW_DUE}）`);

  /* ---------------- 2. 归还：一张入库单要真的落下 ---------------- */

  const ledgerBefore = (await apiGet('/stock/ledger?pageSize=1')).total;
  const screen = await apiGet('/stock/screen');
  await row.getByRole('button', { name: /归\s*还/ }).click();
  await page.waitForTimeout(700);
  await page.locator(`${VISIBLE} .ant-select-content`).click();
  await page.waitForTimeout(500);
  const option = page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:not(.ant-select-item-option-disabled)')
    .first();
  const optionText = (await option.innerText()).replace(/\s+/g, ' ').trim();
  // 选项文案长这样：「总仓 / A-01-01（现有 4 台）」—— 取斜杠后面那段才是库位编码
  const locCode = (optionText.match(/\/\s*([^（(\s]+)/) ?? [])[1] ?? optionText.split(' ').pop();
  const locId = (screen.locations ?? []).find((l) => l.code === locCode)?.id ?? null;
  if (!locId) bad.push(`归还弹窗里选的库位「${optionText}」在 /stock/screen 里找不到，后面的对账没法做`);
  await option.click();
  await page.waitForTimeout(300);
  await (await visibleOk({ prefix: '确认', contains: pick.sn })).click();

  const backToast = await until(async () => {
    const t = await page.evaluate(() =>
      [...document.querySelectorAll('.ant-message-notice')].map((n) => (n.innerText || '')).join(' | '),
    );
    return t.includes('入库单') ? t : null;
  }, 9000);
  if (!backToast) bad.push('点「确认归还」之后没有出现带入库单号的成功提示');
  else {
    const orderNo = (backToast.match(/RK[\w-]+/) ?? [])[0] ?? '';
    if (!orderNo) bad.push(`提示里没有入库单号：${backToast.slice(0, 120)}`);
    else {
      const io = await apiGet(`/inbound?q=${orderNo}&pageSize=5`);
      const order = (io.items ?? []).find((x) => x.orderNo === orderNo);
      if (!order) bad.push(`提示说生成了 ${orderNo}，/inbound 里却查不到这张单`);
      else if (order.status !== 'CONFIRMED') bad.push(`${orderNo} 状态是 ${order.status}，归还单应当直接 CONFIRMED（只有 CONFIRMED 才动库存）`);
      else if (order.totalQty !== 1) bad.push(`${orderNo} 合计 ${order.totalQty} 台，归还一台应当是 1`);
    }
  }

  const serialNow = await apiGet(`/stock/serials?sn=${pick.sn}&pageSize=5`);
  const machine = (serialNow.items ?? []).find((x) => x.sn === pick.sn);
  if (!machine) bad.push(`归还之后按 SN 查不到 ${pick.sn} 了`);
  else {
    if (machine.status !== 'IN_STOCK') bad.push(`归还后状态应是 IN_STOCK，接口给的是 ${machine.status}`);
    if (locId && machine.locationId !== locId) bad.push(`归还后库位应是「${locCode}」，接口给的是 ${machine.locationId}`);
  }
  const stillOut = (await apiGet(`/loans?q=${pick.sn}&pageSize=5`)).items ?? [];
  if (stillOut.some((x) => x.sn === pick.sn)) bad.push(`归还之后 ${pick.sn} 还挂在待还清单里`);

  // 流水必须**恰好多一条**：少一条 = 归还没记账；多一条 = 顺手写了两笔（更难查）
  const ledgerAfter = (await apiGet('/stock/ledger?pageSize=1')).total;
  if (ledgerAfter !== ledgerBefore + 1) {
    bad.push(`归还应当只写一条流水：${ledgerBefore} → ${ledgerAfter}`);
  }

  // 界面这一行要自己消失（靶子 = 成功后没刷新：数据其实变了，人却以为没生效）
  await page.waitForTimeout(1500);
  const rowGone = (await page.locator('.ant-table-tbody .ant-table-row').count()) === 0;
  if (!rowGone) bad.push(`归还成功、接口里也没了，界面上却还留着 ${pick.sn} 这一行（刷新漏了）`);

  if (bad.length) errors.push(`[loans-flow] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     借出续借与归还动线 OK（默认 +30 天 / 改期落库 / 自动生成并确认 ${locCode} 的入库单 / 状态与库位与流水都对上）`);
  await shot('17b-loans-flow');
});

// ---------------------------------------------------------------- 盘点
await step('stocktake', async () => {
  await page.locator('.ant-menu-item', { hasText: '盘点' }).first().click();
  await page.getByText('不改库存').waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);

  if (READONLY) {
    await shot('18-stocktake');
    return;
  }

  // 真建一张盘点单：挑一个当下**在库最多**的库位。
  // 原来写死 A-01-01 —— 本步之前的出入库与移库会让它变空，后端按规则拒绝
  // 「这个范围里没有在库机器，不需要盘点」，自检里就冒出一条只有状态码的 400。
  const stLoc = await page.evaluate(async () => {
    const sc = await (await fetch('/api/stock/screen')).json();
    const best = (sc.locations ?? []).filter((l) => l.qty > 0).sort((a, b) => b.qty - a.qty)[0];
    return best ? { id: best.id, code: best.code } : null;
  });
  if (!stLoc) throw new Error('库里没有在库机器，无法做盘点自检');

  await page.getByRole('button', { name: '新建盘点' }).click();
  await page.waitForTimeout(500);
  try {
    await page.locator('.ant-modal-container .ant-select-content').nth(0).click();
    await page.locator('.ant-select-item-option').first().click();
    await page.locator('.ant-modal-container .ant-select-content').nth(1).click();
    await page
      .locator('.ant-select-item-option')
      .filter({ hasText: stLoc.code })
      .first()
      .click({ timeout: 8000 });
  } catch (err) {
    // 下拉是虚拟列表，目标库位可能在窗口外；点不到要说清是哪一步、哪个库位，
    // 而不是留一个开着的遮罩让后面每一步都超时（本轮实测就是这样级联红成 6 条）
    errors.push(`[stocktake] 新建盘点弹窗里选不到库位 ${stLoc.code}：${err.message.split('\n')[0]}`);
    // 只在失败路径上收拾：成功时这个弹窗**还得开着**，下一步要点它里面的「开始盘点」
    await closeLeftoverOverlays();
    throw err;
  }
  await page.getByRole('button', { name: '开始盘点' }).click();
  await page.getByText('应盘', { exact: true }).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);

  // 扫一台进去
  const sn = await page.evaluate(async (locId) => {
    const d = await (await fetch(`/api/stock/serials?status=IN_STOCK&locationId=${locId}&pageSize=1`)).json();
    return d.items?.[0]?.sn ?? '';
  }, stLoc.id);
  if (sn) {
    await page.locator('.ant-drawer textarea').first().fill(sn);
    await page.getByRole('button', { name: /登\s*记/ }).click();
    await page.waitForTimeout(1200);
  }
  // ---- 盘盈那一格 + 「盘点不改库存」这句承诺
  /**
   * 扫一台**不在这个应盘范围里**的机器：它必须被记成「多出来」，而它的库位、状态、
   * 全库流水条数都不许变 —— 盘点只做比对，盘盈盘亏要另行开单（页面顶上那句话就是这么写的）。
   * 以前这一步只做到"扫一台进去、看到界面说已登记"，也就是说"登记会不会顺手改库存"
   * 这个最要紧的问题从来没被测过：接口回归测的是引擎，界面这一层的"登记 = 只记明细"没人钉。
   */
  const alien = await page.evaluate(async (locId) => {
    const d = await (await fetch(`/api/stock/serials?status=IN_STOCK&pageSize=50`)).json();
    return (d.items ?? []).find((s) => s.locationId !== locId) ?? null;
  }, stLoc.id);
  const ledgerBefore = alien
    ? (await apiGet('/stock/ledger?pageSize=1')).total
    : null;

  const alienErrStart = errors.length;
  if (alien) {
    await page.locator('.ant-drawer textarea').first().fill(alien.sn);
    await page.getByRole('button', { name: /登\s*记/ }).click();
    await page.waitForTimeout(1400);
    const toast = await page.evaluate(() =>
      [...document.querySelectorAll('.ant-message-notice')]
        .map((n) => (n.innerText || '').replace(/\s+/g, ' '))
        .join(' | '),
    );
    if (!toast.includes('多出来')) {
      errors.push(`[stocktake] 扫入范围外的机器 ${alien.sn}，界面没说它"多出来"：${toast.slice(0, 120)}`);
    }
    // 关键三问：它还在原库位吗、状态变了吗、多出流水了吗
    const afterSerial = await apiGet(`/stock/serials?sn=${alien.sn}&pageSize=5`);
    const kept = (afterSerial.items ?? []).find((s) => s.sn === alien.sn);
    if (!kept) errors.push(`[stocktake] 盘过之后按 SN 查不到 ${alien.sn} 了`);
    else if (kept.locationId !== alien.locationId || kept.status !== alien.status) {
      errors.push(
        `[stocktake] 盘点登记改了机器：${alien.locationId}/${alien.status} → ${kept.locationId}/${kept.status}（盘点不许动库存）`,
      );
    }
    const ledgerAfter = (await apiGet('/stock/ledger?pageSize=1')).total;
    if (ledgerBefore !== null && ledgerAfter !== ledgerBefore) {
      errors.push(`[stocktake] 盘点登记写了流水：${ledgerBefore} → ${ledgerAfter} 条（盘点只做比对）`);
    }
    if (errors.length === alienErrStart) {
      console.log(`     盘盈与「不改库存」OK（${alien.sn} 记为多出来，库位/状态/流水都没动）`);
    }
  } else {
    console.log('     （库里没有在别处的在库机器，盘盈这一条没法测）');
  }

  // ---- 界面上那几个差异数，必须等于按明细行重算出来的数
  const openList = await apiGet('/stocktakes?status=DRAFT&pageSize=50');
  const mine = (openList.items ?? []).find((x) => x.locationCode === stLoc.code) ?? (openList.items ?? [])[0];
  if (!mine) {
    errors.push('[stocktake] 列表里找不到刚建的那张进行中（DRAFT）盘点单，差异口径这条等于没测');
  } else {
    const detail = await apiGet(`/stocktakes/${mine.id}`);
    const items = detail.items ?? [];
    const exp = items.filter((i) => i.expected);
    const want = {
      scanned: items.filter((i) => i.scannedAt).length,
      scannedExpected: exp.filter((i) => i.scannedAt).length,
      missing: exp.filter((i) => !i.scannedAt).length,
      extra: items.filter((i) => !i.expected && i.scannedAt).length,
    };
    const bodyText = await page.locator('body').innerText();
    // 页签文案分别是「已盘到 <含多出来>」「未盘到 <应盘里没扫到的>」「多出来 <范围外的>」
    const errBefore = errors.length;
    for (const [label, v] of [['未盘到', want.missing], ['多出来', want.extra], ['已盘到', want.scanned]]) {
      // 筛选页签的文案是「未盘到 3」这种形式：界面显示的数与按明细重算的数必须是同一个
      if (!bodyText.includes(`${label} ${v}`)) {
        errors.push(`[stocktake] 界面没有「${label} ${v}」（按明细重算是这个数），差异口径不是同一份`);
      }
    }
    const apiStat = detail.stat ?? mine.stat ?? null;
    if (apiStat && (apiStat.missing !== want.missing || apiStat.extra !== want.extra)) {
      errors.push(
        `[stocktake] 服务端的 stat 与明细行对不上：接口 ${JSON.stringify({ missing: apiStat.missing, extra: apiStat.extra })} / 明细 ${JSON.stringify(want)}`,
      );
    }
    /**
     * **绝对口径**，不是上面那种"界面与明细一致"的相对判据。
     * 相对判据抓不到"把范围外的机器当成应盘"这种错 —— 明细和界面会一起错，照样一致（今天变异就是这么暴露的）。
     * 这一步的动作是已知的：登记了 1 台范围内的、1 台范围外的，所以这三个数没有第二种可能。
     */
    const alienItem = alien ? items.find((i) => i.sn === alien.sn) : null;
    if (alien && !alienItem) errors.push(`[stocktake] 范围外的机器 ${alien.sn} 根本没记进明细`);
    else if (alien && alienItem.expected !== false) {
      errors.push(`[stocktake] 范围外的机器 ${alien.sn} 被记成"应盘"（expected=${alienItem.expected}）—— 它必须是「多出来」`);
    }
    if (want.extra !== (alien ? 1 : 0)) {
      errors.push(`[stocktake] 「多出来」应是 ${alien ? 1 : 0} 台（本步只扫了 ${alien ? '一' : '零'}台范围外的），实际 ${want.extra}`);
    }
    if (sn && want.scannedExpected !== 1) {
      errors.push(`[stocktake] 应盘里被盘到的应是 1 台（本步只登记了一台范围内的），实际 ${want.scannedExpected}`);
    }
    if (errors.length === errBefore) {
      console.log(`     差异口径 OK（已盘到 ${want.scannedExpected} / 未盘到 ${want.missing} / 多出来 ${want.extra}）`);
    }
    // ---- 收尾：作废这张自检单（同时也是清理，并钉住作废后不再是进行中）
    // 「作废」在**列表那一行的操作列**里，而且它是 `Typography.Link`：渲染成**没有 href 的 `<a>`**，
    // 在无障碍树里既不是 button 也不是 link —— `getByRole('button')` 与 `getByRole('link')` 都找不到它
    // （2026-11-29 两轮都栽在这里，看起来像"收尾入口没了"，其实是选择器写错）。直接按 `<a>` + 文本找。
    // 先关掉还开着的抽屉：扫码抽屉的主按钮正好压在列表那一行的「作废」上，直接点会 30 秒超时，
    // 然后把后面十条步骤一起拖红（2026-11-29 实测就是这样：一条超时 → 11 个问题）。
    await closeLeftoverOverlays();
    await page.waitForTimeout(600);
    const cancelRow = page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: mine.code }).first();
    // `<a>` 的文本前面有图标留下的空白，整词正则 ^作废$ 匹配不上 —— 按子串找
    const cancelBtn = cancelRow.locator('a', { hasText: '作废' }).first();
    const cancelRowFound = await cancelRow.count();
    if (!(await cancelBtn.count())) {
      errors.push(
        `[stocktake] 找不到「作废」入口：列表里含单号 ${mine.code} 的行有 ${cancelRowFound} 个，那一行里没有 <a>作废</a>`,
      );
    } else {
      // 这一点失败只算这一条，别把后面的步骤一起带走
      try {
        await cancelBtn.click({ timeout: 8000 });
        await page.waitForTimeout(500);
        await page.locator('.ant-modal-confirm .ant-btn-primary').click({ timeout: 8000 });
        await page.getByText('盘点单已作废').first().waitFor({ timeout: WAIT }).catch(() => {
          errors.push('[stocktake] 作废之后没有出现「盘点单已作废」提示');
        });
        await page.waitForTimeout(1000);
      } catch (err) {
        errors.push(`[stocktake] 「作废」点不动：${err.message.split('\n')[0]}`);
        await closeLeftoverOverlays();
      }
    }
    const stillOpen = (await apiGet('/stocktakes?status=DRAFT&pageSize=50')).items ?? [];
    if (stillOpen.some((x) => x.id === mine.id)) {
      errors.push(`[stocktake] 作废之后 ${mine.code} 还在进行中（DRAFT）列表里`);
    } else {
      console.log(`     作废收尾 OK（${mine.code} 已不在进行中列表里）`);
    }
  }

  await shot('18-stocktake-detail');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await shot('18b-stocktake');
});

// ---------------------------------------------------------------- 系统设置
await step('upgrade-card', async () => {
  /**
   * 升级卡片只测"看得懂 + 门槛在"，**绝不点「执行升级」**：
   * 真换文件是 test:upgrade 在一台可以牺牲的临时安装目录里做的事（它会真的停服重启），
   * 在这里点一下就会把自检临时实例的程序文件换成别的版本，后面每条步骤都在测那个坏环境。
   */
  await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
  await page.getByText('自动备份').first().waitFor({ timeout: WAIT });

  // 现造两份包：一份应当通过、一份应当被拒。指纹与迁移列表都取自现场，
  // 免得这里写死一份"曾经匹配"的样本 —— 那种样本会在依赖变化后变成假失败。
  const st = await (await context.request.get(`${BASE}/api/system/upgrade/state`)).json();
  const { sha256Hex, tarCreate } = await import('../src/server/services/upgrade-tar.ts');
  const nextVersion = (() => {
    const [maj, min, pat] = String(st.version).split('.').map(Number);
    return `${maj}.${min}.${(Number.isFinite(pat) ? pat : 0) + 1}`;
  })();
  const mk = (version, over = {}) => {
    const data = Buffer.from('界面自检用的文件', 'utf8');
    const manifest = {
      kind: 'wms-upgrade',
      version,
      builtAt: new Date().toISOString(),
      platform: st.platform,
      node: { builtWith: st.nodeVersion, min: [22, 18] },
      depsFingerprint: st.depsFingerprint,
      migrations: st.appliedMigrations,
      files: [{ path: 'src/ui-check-fixture.txt', size: data.length, sha256: sha256Hex(data) }],
      ...over,
    };
    return tarCreate([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8'), mode: 0o644 },
      { name: 'src/ui-check-fixture.txt', data },
    ]);
  };
  const goodFile = path.join(OUT, 'ui-check-upgrade-good.tar');
  const badFile = path.join(OUT, 'ui-check-upgrade-bad.tar');
  fs.writeFileSync(goodFile, mk(nextVersion));
  fs.writeFileSync(badFile, mk(st.version)); // 同版本 → 预检必须拒

  const card = () =>
    page.evaluate(() => {
      const c = document.getElementById('wms-upgrade-card');
      if (!c) return null;
      const text = (c.innerText || '').replace(/\s+/g, ' ');
      const btn = (id) => document.getElementById(id);
      return {
        text,
        hasApply: !!btn('wms-upgrade-apply'),
        applyDisabled: btn('wms-upgrade-apply')?.disabled ?? null,
        rollbackDisabled: btn('wms-upgrade-rollback')?.disabled ?? null,
      };
    });

  // 1) 通过预检的包：结论要写清"可以升级 + 升到哪一版"
  // setInputFiles 之后要等一下：文件选择是 React 的 onChange，点太快会用**上一个包**去预检
  // （第一版就是这么假绿：等待条件写成"卡片里有版本号"，而卡片平时就写着「当前版本 v0.1.4」）
  await page.setInputFiles('#wms-upgrade-file', goodFile);
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: '检查升级包' }).click();
  // 等的是**结论本身**，不是"卡片里有版本号"—— 卡片平时就写着「当前版本 v0.1.4」，
  // 拿那种字符串当等待条件会立刻通过，然后断言在结论渲染之前就跑完（第一版就这样假绿过一次）
  await page.waitForFunction(
    () => /可以升级/.test(document.getElementById('wms-upgrade-card')?.innerText || ''),
    undefined,
    { timeout: WAIT },
  );
  const good = await card();
  if (!good) throw new Error('找不到 id=wms-upgrade-card 的升级卡片');
  if (!/可以升级/.test(good.text)) errors.push(`[upgrade-card] 合格的包没给出"可以升级"结论：${good.text.slice(0, 160)}`);
  if (!good.text.includes(nextVersion)) errors.push(`[upgrade-card] 结论里没写目标版本 v${nextVersion}`);
  if (!good.hasApply) errors.push('[upgrade-card] 预检通过后没有出现「执行升级」按钮');
  // 口令与密码没填 → 必须还是禁用的（门槛在界面上也要成立）
  if (good.applyDisabled !== true) errors.push('[upgrade-card] 没填密码/口令时「执行升级」就可点，门槛失效');

  // 2) 填上口令：按钮放开，但**不点**
  await page.fill('#wms-upgrade-password', '123456');
  await page.fill('#wms-upgrade-phrase', '升级系统');
  await page.waitForTimeout(300);
  const armed = await card();
  if (armed.applyDisabled !== false) errors.push('[upgrade-card] 密码+逐字口令都填了还不让点（预检是通过的包）');

  // 3) 同版本的包：必须被拒，且按钮不能因为上一次结论而留着放开
  await page.setInputFiles('#wms-upgrade-file', badFile);
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: '检查升级包' }).click();
  await page.waitForFunction(
    () => /不能用来升级/.test(document.getElementById('wms-upgrade-card')?.innerText || ''),
    undefined,
    { timeout: WAIT },
  );
  const bad = await card();
  if (!/不能用来升级/.test(bad.text)) errors.push(`[upgrade-card] 同版本的包没被判拒：${bad.text.slice(0, 200)}`);
  // 被拒之后"没有放开的按钮"和"按钮存在但是灰的"都算门槛在；只有"存在且可点"才是坏
  if (bad.hasApply && bad.applyDisabled !== true) errors.push('[upgrade-card] 预检被拒之后「执行升级」仍可点 —— 红字成了装饰');
  if (bad.hasApply === false && /可以升级/.test(bad.text)) errors.push('[upgrade-card] 结论说可以升级却没有执行按钮，界面自相矛盾');
  await shot('30-upgrade-card');

  // 4) 「回到上一版」：从没升过的机器上应该是灰的，而且要说清为什么
  if (bad.rollbackDisabled !== true) errors.push('[upgrade-card] 没升级过时「回到上一版」竟然是可点的');
  if (!/还没通过系统升级换过版本/.test(bad.text)) {
    errors.push(`[upgrade-card] 「回到上一版」不可用时没说明原因：${bad.text.slice(-160)}`);
  }

  // 5) 临时文件清掉（.artifacts 是自检的临时区，不留残留）
  fs.rmSync(goodFile, { force: true });
  fs.rmSync(badFile, { force: true });
});

await step('settings', async () => {
  await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
  await page.getByText('自动备份').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(1000);

  // 恢复卡片：这是全站唯一覆盖真实数据的按钮，"默认不能点"是它的安全属性，必须钉住
  const restore = await page.evaluate(() => {
    const c = [...document.querySelectorAll('.ant-card')].find((x) =>
      /^恢复数据/.test((x.querySelector('.ant-card-head-title')?.textContent || '').trim()),
    );
    if (!c) return { found: false };
    const btn = [...c.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '恢复数据');
    const alert = (c.querySelector('.ant-alert')?.innerText || '').replace(/\s+/g, ' ');
    return {
      found: true,
      exists: !!btn,
      disabled: btn ? btn.disabled : null,
      warnsStop: /停止/.test(alert),
      warnsRestart: /重启/.test(alert),
      warnsOverwrite: /覆盖/.test(alert),
    };
  });
  if (!restore.found) errors.push('[settings] 数据备份页里没有「恢复数据」卡片');
  else {
    if (!restore.exists) errors.push('[settings] 恢复卡片里没有「恢复数据」按钮');
    // 一个字段都没填时按钮必须是禁用的 —— 放开就是"手滑一下库就没了"
    if (restore.disabled !== true) errors.push('[settings] 恢复按钮在未填任何内容时就可点，门槛失效');
    if (!restore.warnsOverwrite) errors.push('[settings] 恢复卡片没有提示会覆盖当前数据');
    if (!restore.warnsStop) errors.push('[settings] 恢复卡片没有提示要停止作业');
    if (!restore.warnsRestart) errors.push('[settings] 恢复卡片没有提示服务会重启');
  }

  // 系统状态：三张卡合并成一张，且不再放"维护员操作说明"那种提示框
  await page.locator('.ant-tabs-tab', { hasText: '系统状态' }).click();
  await page.waitForTimeout(1200);
  const status = await page.evaluate(() => {
    const c = [...document.querySelectorAll('.ant-card')].find(
      (x) => (x.querySelector('.ant-card-head-title')?.textContent || '').trim() === '系统状态',
    );
    if (!c) return { found: false };
    const labels = [...c.querySelectorAll('.ant-descriptions-item-label')].map((x) => (x.textContent || '').trim());
    return {
      found: true,
      alerts: c.querySelectorAll('.ant-alert').length,
      labels,
      hasVerify: /对账|等待首次体检/.test(c.querySelector('.ant-card-head')?.innerText || ''),
    };
  });
  if (!status.found) {
    errors.push('[settings] 没有「系统状态」卡片');
  } else {
    if (status.alerts > 0) errors.push(`[settings] 系统状态卡片里还有 ${status.alerts} 个提示框（运维说明应放 README，不放界面）`);
    if (!status.hasVerify) errors.push('[settings] 系统状态标题右侧没有对账结果标签');
    for (const need of ['服务版本', '已运行', '开机自动启动', '局域网 HTTPS 地址', '服务器时间', '数据库']) {
      if (!status.labels.includes(need)) errors.push(`[settings] 系统状态卡片少了「${need}」这一项`);
    }
  }

  await shot('19-settings');
});

/**
 * 自动备份那张卡片（2026-11-29 补）。
 *
 * `settings` 步骤守的是恢复卡片门槛与系统状态字段，而这一张是全站唯一
 * "配置写进接口、界面再回填回来"的地方，四件事都值得钉，且都做**绝对**判据：
 *   1. **表单回填来自接口** —— 卡片上写着 `initialValues={{ enabled:false, intervalHours:24, keep:30 }}`，
 *      也就是说回填 effect 一旦漏掉，界面会**安静地显示这套默认值**，看着像配置没生效，
 *      而接口里其实是另一份。这是"表单显示的与实际保存的不是同一件事"最典型的形状。
 *   2. 保存之后接口回读必须等于我改的值，且界面再显示它（防止"存了不刷新"）。
 *   3. 改了备份频率，「下次备份」那句预告必须跟着变（它按 lastRunAt + intervalHours 算）。
 *   4. 立即备份 = 列表真多一条，且界面看得见（这条的靶子是"成功后没刷新"）。
 *      删掉它作为收尾，顺便钉住删除也真的少一条。
 */
if (!READONLY) await step('settings-backup', async () => {
  const fail = (m) => errors.push(`[settings-backup] ${m}`);
  const errStart = errors.length;

  await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
  // 这一页是分 Tab 的，而上一个步骤停在「系统状态」—— 不切回备份那一页，「自动备份」那张卡是隐藏的
  await page.locator('.ant-tabs-tab', { hasText: /备份/ }).first().click();
  await page.getByText('自动备份').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(1000);

  const settingsCard = () => page
    .locator('.ant-card')
    .filter({ has: page.locator('.ant-card-head-title', { hasText: '自动备份' }) })
    .first();

  // 备份**文件列表**不在「自动备份」那张卡里，而是另一张「备份文件」卡（第一版我拿自动备份卡的文本
  // 去找文件名，于是把"我选错了卡片"报成了"界面没刷新"—— 假阳性比漏测更糟，它会让人以为找到了 bug）。
  const filesCard = () => page
    .locator('.ant-card')
    .filter({ has: page.locator('.ant-card-head-title', { hasText: '备份文件' }) })
    .first();

  const readForm = async () => {
    const on = await settingsCard().locator('.ant-switch').first().getAttribute('aria-checked');
    const keepRaw = await settingsCard().locator('input[id$="keep"], .ant-input-number input').first().inputValue();
    const freq = (await settingsCard().locator('.ant-select-content').first().innerText().catch(() => '')).replace(/\s+/g, '');
    return { on: on === 'true', keep: Number(keepRaw), freqText: freq };
  };

  /* ---- 1&2. 改 keep = 7、频率换一档，保存后接口与界面必须一致 */
  // 设置没有单独的 GET 端点：它和备份清单同在一份响应里（`{ settings, dir, files }`）
  const before0 = (await apiGet('/system/backups')).settings;
  await settingsCard().locator('.ant-input-number input').first().fill('7');
  await settingsCard().locator('.ant-select-content').first().click();
  await page.waitForTimeout(400);
  const opts = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content');
  const optCount = await opts.count();
  if (optCount < 2) fail(`备份频率下拉只有 ${optCount} 个选项，换档这条没法测`);
  else {
    // 选一个与当前值不同的档位，并记住它显示的数字
    // 选项文案是「每小时 / 每 6 小时 / 每 12 小时 / 每天 / 每 3 天」—— 从文案反推小时数就等于
    // 再抄一份映射（而且"每 3 天"是 72 不是 3，抄必错）。所以判据换成两件事：
    // 接口的值**确实变了**，且界面显示的**就是我选的那一项文案**。
    const current = before0.intervalHours;
    const beforeText = (await settingsCard().locator('.ant-select-content').first().innerText())
      .replace(/\s+/g, '');
    let chosen = null;
    for (let i = 0; i < optCount; i += 1) {
      const t = (await opts.nth(i).innerText()).replace(/\s+/g, '');
      if (t && t !== beforeText) { chosen = { i, t }; break; }
    }
    if (!chosen) fail(`备份频率下拉里没有与当前「${beforeText}」不同的选项，换档这条没法测`);
    else {
      await opts.nth(chosen.i).click();
      await page.waitForTimeout(300);
      await settingsCard().getByRole('button', { name: /保存设置/ }).first().click();
      await page.getByText('备份设置已保存').first().waitFor({ timeout: WAIT }).catch(() => {
        fail('保存备份设置后没有出现「备份设置已保存…」提示');
      });
      await page.waitForTimeout(1000);
      const after = (await apiGet('/system/backups')).settings;
      if (after.keep !== 7) fail(`保留份数接口里是 ${after.keep}，我保存的是 7`);
      if (after.intervalHours === current) fail(`换了档位（${beforeText} → ${chosen.t}）但接口里的 intervalHours 还是 ${current}`);
      const form1 = await readForm();
      if (form1.keep !== 7) fail(`保存后界面回填的保留份数是「${form1.keep}」，应为 7（回填来自接口还是那份 initialValues？）`);
      if (form1.freqText !== chosen.t) fail(`保存后界面频率那格是「${form1.freqText}」，不是我选的「${chosen.t}」`);
      /**
       * 上面两条其实**测不到回填失效**：表单里是我自己刚填的值，回填 effect 就算整段删掉也照样绿。
       * 真正的判据要重载一次：重新挂载后表单的初值来自那份写死的
       * `initialValues={{ enabled:false, intervalHours:24, keep:30 }}`，
       * 只有"服务端设置回来后同步到表单"这个 effect 在跑，才会显示我保存的 7 与新档位。
       * 这也正是这张卡片最坏的那个故障：回填一漏，界面**安静地显示默认值**，
       * 看着像"配置没生效"，接口里却是另一份，而没有人报错。
       */
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('.ant-tabs-tab', { hasText: /备份/ }).first().click();
      await page.waitForTimeout(1500);
      const reloaded = await readForm();
      if (reloaded.keep !== 7) {
        fail(`重新打开系统设置后，保留份数显示「${reloaded.keep}」（接口存的是 7）—— 表单回填没跑，界面在显示那份写死的 initialValues`);
      }
      if (reloaded.freqText !== chosen.t) {
        fail(`重新打开后频率那格是「${reloaded.freqText}」，接口存的是我选的「${chosen.t}」`);
      }
      /* ---- 3. 「下次备份」预告要跟着新频率走（前提是自动备份开着且跑过一次的 lastRunAt，
       *         否则界面本来就不该有这句 —— 变异那一轮就是被我这条缺前提的判据撞出的假阳性） */
      const hintAfter = await settingsCard().innerText();
      if (before0.enabled && before0.lastRunAt && !/下次|下一次|每次/.test(hintAfter)) {
        fail('开了自动备份、也有 lastRunAt，卡片上却没有"下次备份"那句预告（它按 lastRunAt + intervalHours 算）');
      }
    }
  }

  /* ---- 4. 立即备份：列表真多一条，界面也看得见 */
  const listBefore = await apiGet('/system/backups');
  const totalBefore = (listBefore.files ?? listBefore.items ?? []).length;
  await settingsCard().getByRole('button', { name: /立即备份|马上备份|备份一次/ }).first().click();
  await page.waitForTimeout(2000);
  const listAfter = await apiGet('/system/backups');
  const filesAfter = listAfter.files ?? listAfter.items ?? [];
  if (filesAfter.length !== totalBefore + 1) {
    fail(`立即备份之后接口里的备份应有 ${totalBefore + 1} 份，实际 ${filesAfter.length} 份`);
  } else {
    // 文件名是 `wms-YYYYMMDD-HHMMSS.db`，字典序 == 时间序；接口返回的顺序不作承诺，
    // 所以按名字取最大者当"刚生成的那一份"（第一版我拿 filesAfter[0]，取到的可能是最旧的一份，
    // 而它早已不在界面这一页里 —— 于是把"我选错了文件"报成了"界面没刷新"）。
    const newestName = filesAfter.map((f) => f.name).sort().pop() ?? '';
    // 给界面一次刷新窗口（接口写完文件和 react-query 重新取数之间有几秒很正常）：
    // 判据是"最终看得见"，不是"我读的那一瞬间看得见"—— 后者会把"刷新慢一点"报成"没刷新"。
    const domHasIt = await until(async () => (await filesCard().innerText()).includes(newestName), 10000);
    if (newestName && !domHasIt) {
      fail(`接口里已经有 ${newestName}，界面备份列表 10 秒内却始终没显示它（成功后没刷新）`);
    } else if (newestName) {
      /* 收尾：删掉刚造的这一份，同时钉住"删除真的少一条" */
      const row = filesCard().locator('.ant-table-row').filter({ hasText: newestName }).first();
      if (await row.count()) {
        await row.getByRole('button', { name: /删\s*除/ }).first().click();
        await page.waitForTimeout(400);
        await page.locator('.ant-modal-confirm .ant-btn-primary').click().catch(() => {});
        await page.waitForTimeout(1500);
        const listEnd = await apiGet('/system/backups');
        const left = (listEnd.files ?? listEnd.items ?? []).length;
        if (left !== totalBefore) fail(`删掉刚造的那份之后应回到 ${totalBefore} 份，实际 ${left} 份`);
      } else {
        fail(`备份列表里找不到刚生成的 ${newestName}`);
      }
    }
  }

  if (errors.length === errStart) console.log('     自动备份卡片 OK（回填来自接口 / 改频率与保留份数落库并回显 / 下次备份预告跟着变 / 立即备份多一条且界面看得见）');
  await shot('19b-settings-backup');
});

// ---------------------------------------------------------------- 历史记录
await step('history', async () => {
  await page.locator('.ant-menu-item', { hasText: '出入库记录' }).first().click();
  await page.getByText('出入库记录').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('13-history');
  // 就地验导出（页面已经在出入库记录）：以前 models/loans 有断言，这一页没有，
  // 于是"导出没跟筛选"这类问题在这一页完全没人管。
  await checkExport('history', ['type', 'from']);
});

/**
 * 出入库记录页的回归网 —— 拆 History.tsx（FlowTab / MoveTab / OrderDrawer 提到
 * web/src/pages/history/）之前必须先有的一条。
 *
 * 这一页原来是整条自检里最薄的一环：只有一个"进页面 + 截图 + 量导出入口"的流程级步骤。
 * 流程级断言的盲区恰好是巨页拆分最容易踩的：两个 render 互换、某一列忘了把 row 传下去、
 * 筛选参数少拼一个 —— 行数不变、页面不报错，只有某一列开始说错话。
 * 所以下面按列逐个和接口真值对，而不是"看起来有数据"。
 */
const FLOW_CARD = () =>
  page.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-card')].find((c) =>
      (c.querySelector('.ant-card-head-title')?.textContent || '').trim().startsWith('出入库流水'),
    );
    if (!card) return null;
    const rows = [...card.querySelectorAll('.ant-table-tbody .ant-table-row')].map((r) =>
      [...r.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
    );
    const head = (document.body.innerText.match(/共\s*(\d+)\s*单/) || [])[1];
    return { rows, head };
  });

if (!READONLY) await step('history-truth', async () => {
  const api = await apiGet(`/history?page=1&pageSize=${UI_PAGE_SIZE}`);
  const dom = await FLOW_CARD();
  if (!dom) throw new Error('找不到「出入库流水」卡片，这一条等于没测');
  const bad = [];
  if (dom.rows.length !== api.items.length) {
    bad.push(`流水表行数 界面 ${dom.rows.length} / 接口 ${api.items.length}`);
  }
  if (dom.head !== String(api.total)) bad.push(`页头「共 N 单」界面 ${dom.head} / 接口 ${api.total}`);
  // 列顺序：0 业务日期 1 方向 2 状态 3 单号 4 类型 5 型号 6 配置 7 序列号 8 数量 9 金额
  //        10 仓库 11 操作人 12 入库人 13 备注 14 操作
  if (dom.rows.length && dom.rows[0].length < 14) {
    bad.push(`流水表只有 ${dom.rows[0].length} 列，少于预期的 14 列（列定义被拆丢了？）`);
  }
  // 界面显示的"操作时刻"必须从最近到最远（这才是这张表的排序键，2026-11-29 从业务日期改过来的）
  // 跨年要连年份一起比，但小字只有"月-日 时:分"（界面就这么设计的），所以这里比的是同一年内的顺序
  const shownTimes = [];
  for (const cols of dom.rows) {
    const r = api.items.find((x) => x.orderNo === cols[3]);
    if (!r) {
      bad.push(`界面有单号 ${cols[3]}，接口这一页里没有`);
      continue;
    }
    // 这一格是两行：主显业务日期，小字是这一笔做完的时刻（= 本表的排序键）。
    // 抓**结尾那个时间**而不是"录入/操作"这个词：上次把文案从"录入"改成"操作"，
    // 这条断言就整页读到 undefined —— 锚点应该是要核对的值本身，不是它前面的标签。
    if (!cols[0].startsWith(ymd(r.bizDate))) bad.push(`${r.orderNo} 业务日期列「${cols[0]}」不是以接口 ${ymd(r.bizDate)} 开头`);
    const shownEntry = (cols[0].match(/(\d{2}-\d{2}\s\d{2}:\d{2})\s*$/) || [])[1];
    const wantEntry = ymdhi(r.confirmedAt ?? r.createdAt).slice(5);
    if (shownEntry === undefined) bad.push(`${r.orderNo} 业务日期那一格里读不到"两位月-日 时:分"这个小字（文案改了？现在是「${cols[0]}」）`);
    else if (shownEntry !== wantEntry) bad.push(`${r.orderNo} 小字时刻「${shownEntry}」≠ 接口 ${wantEntry}`);
    shownTimes.push(Date.parse(`2026-${shownEntry.replace(' ', 'T')}`) || 0);
    const dirLabel = r.direction === 'IN' ? '入库' : '出库';
    if (cols[1] !== dirLabel) bad.push(`${r.orderNo} 方向列「${cols[1]}」≠ ${dirLabel}`);
    if (r.status === 'CANCELLED' && !cols[2].includes('作废')) bad.push(`${r.orderNo} 已作废却显示「${cols[2]}」`);
    if (cols[4] !== r.typeLabel) bad.push(`${r.orderNo} 类型列「${cols[4]}」≠ 接口「${r.typeLabel}」`);
    if (r.productNames && r.productNames.length) {
      if (!cols[5].startsWith(r.productNames[0])) bad.push(`${r.orderNo} 型号列「${cols[5]}」不含 ${r.productNames[0]}`);
      if (r.productNames.length > 1 && !cols[5].includes(`等 ${r.productNames.length} 种`)) {
        bad.push(`${r.orderNo} 型号列没写「等 ${r.productNames.length} 种」：${cols[5]}`);
      }
    } else if (cols[5] !== '—') bad.push(`${r.orderNo} 没有型号却显示「${cols[5]}」`);
    const spec = specLine(r.products && r.products[0]);
    if (spec && !cols[6].includes(spec)) bad.push(`${r.orderNo} 配置列「${cols[6]}」不含 specLine「${spec}」`);
    if (r.sns && r.sns.length) {
      if (!cols[7].includes(r.sns[0])) bad.push(`${r.orderNo} 序列号列「${cols[7]}」不含 ${r.sns[0]}`);
      if (r.sns.length > 1 && !cols[7].includes(`+${r.sns.length - 1}`)) bad.push(`${r.orderNo} 序列号列没写 +${r.sns.length - 1}`);
    }
    if (cols[8] !== `${r.totalQty} 台`) bad.push(`${r.orderNo} 数量列「${cols[8]}」≠ ${r.totalQty} 台`);
    if (cols[9] !== yuanStr(r.totalAmountCents)) bad.push(`${r.orderNo} 金额列「${cols[9]}」≠ ${yuanStr(r.totalAmountCents)}`);
    if (cols[11] !== r.operator) bad.push(`${r.orderNo} 操作人列「${cols[11]}」≠ 接口「${r.operator}」`);
    const wantHandler = r.handler || '—';
    if (cols[12] !== wantHandler) bad.push(`${r.orderNo} 入库人列「${cols[12]}」≠ 接口「${wantHandler}」`);
    if (r.remark && !cols[13].includes(r.remark)) bad.push(`${r.orderNo} 备注列「${cols[13]}」里没有「${r.remark}」`);
  }
  const outOfOrder = shownTimes.findIndex((t, i) => i > 0 && t > shownTimes[i - 1]);
  if (shownTimes.length > 2 && outOfOrder > 0) {
    bad.push(`第 ${outOfOrder + 1} 行的操作时刻比它上面那行还新（排序键不是"什么时候做的"？）`);
  }
  if (bad.length) errors.push(`[history-truth] ${bad.slice(0, 8).join(' ; ')}`);
  else console.log(`     出入库流水逐列对接口 OK（${dom.rows.length} 行 / 共 ${api.total} 单）`);
});

// 筛选必须真的进了查询：这一条防的是"筛选卡与取数参数被拆成两半，界面筛了、接口没筛"
if (!READONLY) await step('history-filter', async () => {
  const bad = [];
  const one = (await apiGet('/history?direction=OUT&page=1&pageSize=1')).items[0];
  if (!one) throw new Error('接口里没有出库单，筛选这一条等于没测');

  // v6 的下拉可点击区是 .ant-select-content（.ant-select-selector 是 v5 的，量不到也点不到）
  await page.locator('.ant-select-content').first().click();
  await page.waitForTimeout(500);
  await page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content', { hasText: '只看出库' })
    .first()
    .click();
  await page.waitForTimeout(1400);
  const domOut = await FLOW_CARD();
  const apiOut = await apiGet(`/history?direction=OUT&page=1&pageSize=${UI_PAGE_SIZE}`);
  const all = await apiGet('/history?page=1&pageSize=1');
  if (!domOut) throw new Error('筛选后找不到流水卡片');
  if (domOut.rows.length !== apiOut.items.length) {
    bad.push(`只看出库：界面 ${domOut.rows.length} 行 / 接口 ${apiOut.items.length} 行`);
  }
  for (const cols of domOut.rows) if (cols[1] !== '出库') bad.push(`方向筛选后界面仍有「${cols[1]}」`);
  if (apiOut.total >= all.total) bad.push(`direction=OUT 的接口 total(${apiOut.total}) 没收窄过全部(${all.total})，参数可能没送到后端`);

  // 关键字：按单号查应当只剩这一单
  await page.getByPlaceholder('单号 / SN / 型号').fill(one.orderNo);
  // 关键字必须回车：FlowTab 的 onValuesChange 写的是"改的不是 keyword 才自动提交"，
  // 因为逐字符发请求等于每敲一个字打一次库。少这一句，筛选根本没生效，断言就会假失败。
  await page.getByPlaceholder('单号 / SN / 型号').press('Enter');
  await page.waitForTimeout(1600);
  const domKw = await FLOW_CARD();
  if (!domKw) throw new Error('关键字筛选后找不到流水卡片');
  if (domKw.rows.length !== 1 || domKw.rows[0][3] !== one.orderNo) {
    bad.push(`按单号 ${one.orderNo} 筛选：界面得到 ${domKw.rows.length} 行 ${domKw.rows.map((c) => c[3]).join('/')}`);
  }
  await page.getByRole('button', { name: '重置' }).click();
  await page.waitForTimeout(1200);
  const domReset = await FLOW_CARD();
  if (domReset && domReset.rows.length < apiOut.items.length) {
    bad.push(`重置后行数没回来（${domReset.rows.length} < ${apiOut.items.length}），筛选状态没清干净`);
  }
  if (bad.length) errors.push(`[history-filter] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     筛选与重置对接口 OK（出库 ${apiOut.items.length} 行 / 按单号命中 1 行）`);
});

// 详情抽屉：拆成 history/OrderDrawer.tsx 后最容易接错的是"传进去的 row 与取数的 id 不是同一单"
if (!READONLY) await step('history-drawer', async () => {
  const api = await apiGet(`/history?page=1&pageSize=${UI_PAGE_SIZE}`);
  if (!api.items.length) throw new Error('流水里没有单据，抽屉这一条等于没测');
  const bad = [];
  const firstRowNo = (await FLOW_CARD())?.rows?.[0]?.[3];
  const row = api.items.find((x) => x.orderNo === firstRowNo);
  if (!row) throw new Error(`流水第一行 ${firstRowNo} 在接口结果里找不到，抽屉这一条测不了`);
  try {
    await page.getByRole('button', { name: '详情' }).first().click();
    await page.waitForTimeout(1400);
    const drawer = await page.evaluate(() => {
      // v6 的抽屉没有 .ant-drawer-content 这个类（那是 v5 的），量不到就会得到"抽屉没打开"的假结论
      const d = [...document.querySelectorAll('.ant-drawer')].pop();
      if (!d) return null;
      return {
        title: (d.querySelector('.ant-drawer-header')?.textContent || '').replace(/\s+/g, ' ').trim(),
        text: (d.innerText || '').replace(/\s+/g, ' '),
        rows: d.querySelectorAll('.ant-table-tbody .ant-table-row').length,
      };
    });
    if (!drawer) throw new Error('点「详情」没有打开抽屉');
    if (!drawer.title.includes(firstRowNo)) bad.push(`抽屉标题是「${drawer.title}」，点的却是 ${firstRowNo}`);
    // 详情接口按内部 id 取（不是单号）：抽屉自己也是这么发的，用单号打会 404 然后被当成"抽屉坏了"
    const detail = await apiGet(`/${row.direction === 'IN' ? 'inbound' : 'outbound'}/${row.id}`);
    if (detail?.orderNo !== firstRowNo) bad.push(`抽屉对应的单据是 ${detail?.orderNo}，点的却是 ${firstRowNo}（row 与 id 接错）`);
    for (const l of detail?.lines ?? []) {
      for (const sn of l.sns ?? []) if (!drawer.text.includes(sn)) bad.push(`明细里的 ${sn} 没出现在抽屉中`);
    }
    if ((detail?.lines?.length ?? 0) > 0 && drawer.rows <= detail.lines.length) {
      bad.push(`抽屉表格只有 ${drawer.rows} 行，明细有 ${detail.lines.length} 条却没展开成"每条几行"的结构`);
    }
    if (bad.length) errors.push(`[history-drawer] ${bad.slice(0, 6).join(' ; ')}`);
    else console.log(`     详情抽屉与接口一致（${firstRowNo} / ${detail?.lines?.length ?? 0} 条明细）`);
  } finally {
    // 一定要关掉：留着遮罩会把下一步（切 Tab）的点击全吃掉，表现成"另一条自己超时"
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
  }
});

// Tab 2 库位移动记录：from→to 是两列拼一列，拆文件时最容易被拆成两列或拼反
if (!READONLY) await step('history-moves', async () => {
  await page.locator('.ant-tabs-tab', { hasText: '库位移动记录' }).click();
  await page.waitForTimeout(1400);
  const api = await apiGet('/history/moves?page=1&pageSize=10');
  const dom = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-card')].find((c) =>
      (c.querySelector('.ant-card-head-title')?.textContent || '').trim().startsWith('库位移动流水'),
    );
    if (!card) return null;
    return {
      rows: [...card.querySelectorAll('.ant-table-tbody .ant-table-row')].map((r) =>
        [...r.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
      ),
      head: (document.body.innerText.match(/共\s*(\d+)\s*次/) || [])[1],
    };
  });
  if (!dom) throw new Error('找不到「库位移动流水」卡片，这一条等于没测');
  const bad = [];
  if (dom.rows.length !== api.items.length) bad.push(`移动记录行数 界面 ${dom.rows.length} / 接口 ${api.items.length}`);
  if (dom.head !== String(api.total)) bad.push(`「共 N 次」界面 ${dom.head} / 接口 ${api.total}`);
  dom.rows.forEach((cols, i) => {
    const r = api.items[i];
    if (!r) return;
    if (cols[0] !== ymdhi(r.at)) bad.push(`时间列「${cols[0]}」≠ ${ymdhi(r.at)}`);
    if (cols[1] !== r.operator) bad.push(`操作人列「${cols[1]}」≠ 接口「${r.operator}」`);
    const path = `${r.from} → ${r.to}`;
    if (cols[2] !== path) bad.push(`移动路径列「${cols[2]}」≠「${path}」（from/to 拼反或拆成两列？）`);
    if (cols[3] !== `${r.count} 台`) bad.push(`台数列「${cols[3]}」≠ ${r.count} 台`);
    if (r.sns && r.sns.length && !r.sns.slice(0, 3).every((sn) => cols[4].includes(sn))) {
      bad.push(`序列号列「${cols[4]}」没列出前 ${Math.min(3, r.sns.length)} 台`);
    }
    if (r.warehouse && cols[5] !== r.warehouse) bad.push(`仓库列「${cols[5]}」≠ 接口「${r.warehouse}」`);
  });
  if (bad.length) errors.push(`[history-moves] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     库位移动记录逐列对接口 OK（${dom.rows.length} 行 / 共 ${api.total} 次）`);
  await page.locator('.ant-tabs-tab', { hasText: '出入库记录' }).first().click();
  await page.waitForTimeout(700);
});

/**
 * 分页的三条真规则：界面行数 == 界面自己那次请求实际取回的条数、点下一页确实带 page+1 重新取数、
 * 换档位时 pageSize 变了而页码回到 1。
 *
 * 为什么单独做一条：这三条过去**零覆盖**。`共 N` 的断言这个文件里有四处，全是卡片头/页头
 * （草稿数、库位数、单据数、移动次数），没有一处碰过**表格页脚**，也没有一处点过分页控件。
 * 而它们正是 `web/src/ui/pagination.ts` 的 tablePagination() 收口的那部分行为 ——
 * 九份重复收成一份之后没有断言，等于允许下一个人再抄一份错的；而"错的"表现成
 * "换每页条数没反应"：不报错、不 500、数据还在，只是分页是假的。
 *
 * 三个刻意之处：
 *   1. **先造 24 台**。演示库只有 14 台在库、每页 20，任何档位都只有一页，翻页断言必然空转。
 *      （用「建草稿 + 确认」而不是 `/inbound/quick`：后者一次只处理一台。）
 *   2. **盯着界面自己发出的请求**（从 response URL 里取 page/pageSize），不是我另猜一组参数
 *      去调接口 —— 后者会把"界面到底带没带筛选条件"这件事糊过去。
 *   3. **档位数字从下拉文案里读**，不写死 20：写死就是 `PAGINATION.defaultPageSize` 的第二份。
 */
if (!READONLY) await step('pagination-size', async () => {
  const sc = await apiGet('/stock/screen');
  const wh = sc.warehouses?.[0];
  const loc = (sc.locations ?? []).find((l) => l.warehouseId === wh?.id);
  const prod = (await apiGet('/products?pageSize=1')).items?.[0];
  if (!wh || !loc || !prod) throw new Error('演示数据不够（仓库/库位/型号），这条造不出翻页要的数据');

  const N = 24;
  const sns = Array.from({ length: N }, (_, i) => `UITEST${stamp}Q${String(i + 1).padStart(2, '0')}`);
  const draft = await apiPost('/inbound', {
    type: 'PURCHASE',
    warehouseId: wh.id,
    locationId: loc.id,
    lines: [{ productId: prod.id, qty: N, unitCostCents: 699900, snList: sns }],
  });
  if (draft?.status !== 'DRAFT') throw new Error(`建 ${N} 台草稿失败：${JSON.stringify(draft).slice(0, 120)}`);
  await apiPost(`/inbound/${draft.id}/confirm`, {});

  // 界面对这张表的取数请求：page/pageSize 是界面自己发的，那才是被验的对象
  const seen = [];
  const onResponse = (res) => {
    if (!res.url().includes('/api/stock/serials?')) return;
    const u = new URL(res.url());
    seen.push({ page: Number(u.searchParams.get('page') ?? 1), pageSize: Number(u.searchParams.get('pageSize') ?? 0), res });
  };
  page.on('response', onResponse);
  try {
    await page.locator('.ant-menu-item', { hasText: '库位查询' }).first().click();
    await page.waitForTimeout(2000);

    const rowCount = () => page.locator('.ant-table-tbody .ant-table-row').count();
    const firstRow = () => page.locator('.ant-table-tbody .ant-table-row').first().innerText();
    const activePage = async () => (((await page.locator('.ant-pagination-item-active').innerText()) || '').trim());
    // 页脚合计从分页组件自己那格里读，不用整页正则 —— 页面上别处也有「N 台」的说法，
    // 用 body 正则匹配到哪一个全凭运气
    const footTotal = () =>
      page.evaluate(() => {
        const el = document.querySelector('.ant-pagination-total-text');
        return el ? Number(((el.textContent || '').match(/\d+/) || [])[0]) : null;
      });
    const currentSize = async () => {
      const t = await page.locator('.ant-pagination-options .ant-select').first().innerText();
      return Number((t.match(/\d+/) || [])[0]);
    };
    const latest = async () => {
      const last = seen[seen.length - 1];
      if (!last) throw new Error('界面一次都没请求 /stock/serials，这条等于没测');
      const body = await last.res.json().catch(() => null);
      if (!body?.items) throw new Error(`/stock/serials 返回读不到 items（HTTP ${last.res.status()}）`);
      return { ...last, body };
    };

    const size = await currentSize();
    if (!size) throw new Error('读不到当前每页条数（选择器文案里没有数字）');
    let req = await latest();
    if (req.body.total <= size) {
      throw new Error(`在库只有 ${req.body.total} 台、每页 ${size}，翻页条件不成立（造 ${N} 台没生效？）`);
    }

    const bad = [];
    if ((await footTotal()) !== req.body.total) bad.push(`表格页脚合计 ${await footTotal()} / 界面那次请求返回 total ${req.body.total}`);
    if ((await rowCount()) !== req.body.items.length) {
      bad.push(`第 1 页界面 ${await rowCount()} 行 / 该次请求（page=${req.page} pageSize=${req.pageSize}）给 ${req.body.items.length} 行`);
    }

    // ① 下一页
    const before = await firstRow();
    await page.locator('.ant-pagination-next').click();
    await page.waitForTimeout(2000);
    req = await latest();
    if ((await activePage()) !== '2') bad.push(`点下一页后页码高亮是「${await activePage()}」不是 2`);
    if (req.page !== 2) bad.push(`点下一页后界面请求带的是 page=${req.page}，应该 page=2`);
    if ((await firstRow()) === before) bad.push('点下一页后第一行没变 —— 页码改了但没按新页取数');

    // ② 换档位：pageSize 变、page 回 1
    await page.locator('.ant-pagination-options .ant-select').first().click();
    await page.waitForTimeout(900);
    const options = await page.evaluate(() =>
      [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].map(
        (e) => (e.textContent || '').trim(),
      ),
    );
    const pick = options.map((t) => ({ t, n: Number((t.match(/\d+/) || [])[0]) })).find((o) => o.n && o.n !== size);
    if (!pick) throw new Error(`每页条数下拉里找不到第二个档位：${options.join(' | ') || '(空)'}`);
    await page
      .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', { hasText: pick.t })
      .first()
      .click();
    await page.waitForTimeout(2200);
    req = await latest();
    if ((await activePage()) !== '1') bad.push(`换成 ${pick.t} 后页码停在「${await activePage()}」，应回到第 1 页`);
    if (req.pageSize !== pick.n) bad.push(`换档位后界面请求 pageSize=${req.pageSize}，应是被选中的 ${pick.n}`);
    if (req.page !== 1) bad.push(`换档位后界面请求 page=${req.page}，应回到 1`);
    if ((await rowCount()) !== req.body.items.length) {
      bad.push(`换档位后界面 ${await rowCount()} 行 / 该次请求给 ${req.body.items.length} 行`);
    }

    if (bad.length) errors.push(`[pagination-size] ${bad.slice(0, 6).join(' ; ')}`);
    else console.log(`     分页三条规则 OK（共 ${req.body.total} 台：${size}/页行数对上、翻页带 page=2、换 ${pick.n}/页时回到第 1 页）`);
  } finally {
    page.off('response', onResponse);
  }
});


/**
 * 导出一致性——四个导出入口以前只测了 models/loans 两处。
 *
 * 为什么值得每个入口都走一遍：`ExportButton` 是共用组件，但它带的参数、
 * 菜单文案、以及"导出是否跟随当前筛选"三件事都在各页面自己拼。
 * 历史上就出现过"界面筛选生效、导出把整表拉下来"的情况——
 * 导出文件的条数和屏幕上对不上，用户以为系统算错了。
 */
async function checkExport(pageName, filterProbe) {
  const btn = page.locator('button[aria-label="选择导出格式"]').first();
  if ((await btn.count()) === 0) {
    errors.push(`[${pageName}] 没有导出入口（ExportButton 没渲染或 aria-label 变了）`);
    return;
  }
  // 带超时 + catch：宁可报"这个入口点不到"也不要让整步 30 秒超时后只留下一句 locator.click
  const clicked = await btn
    .click({ timeout: 6000 })
    .then(() => true)
    .catch(() => false);
  if (!clicked) {
    errors.push(`[${pageName}] 导出按钮存在但点不动（可能被折叠区/遮罩挡住）`);
    return;
  }
  await page.waitForTimeout(500);
  const menu = await page.locator('.ant-dropdown-menu').first().innerText().catch(() => '');
  // 文案必须和 models 页一致：同一个动作在四个地方写四种说法，用户每次都要重新认
  if (!menu.includes('导出 Excel（.xlsx，推荐）') || !menu.includes('导出 CSV（给脚本或别的软件用）')) {
    errors.push(`[${pageName}] 导出菜单文案与其它入口不一致：${menu.replace(/\n/g, ' | ').slice(0, 90)}`);
  }
  // 不在这里 Escape：antd 关掉的 dropdown 节点仍留在 DOM 里（只是隐藏），
  // 之后 getByText(...).first() 会命中那个隐藏节点，点它必然"点不动"（实测如此）。
  // 菜单保持展开，直接读文案→点 CSV。
  if (filterProbe?.length) {
    // 这里**不再**等网络响应：导出是 `window.open`/浏览器下载触发的，
    // 同页的 waitForResponse 抓不到，硬等只会得到一个假失败。
    // "导出是否跟随筛选"已由接口回归覆盖（e2e：`按关键词筛选后导出条数同步收窄`、
    // `CSV 表头是 15 列`），UI 这层只验"CSV 这一项确实可点、点了确实调用处理器"。
    const csv = page.getByText('导出 CSV（给脚本或别的软件用）').first();
    if (!(await csv.count())) {
      errors.push(`[${pageName}] 菜单里没有 CSV 项`);
    } else {
      const clickable = await csv
        .click({ timeout: 6000 })
        .then(() => true)
        .catch(() => false);
      if (!clickable) errors.push(`[${pageName}] CSV 菜单项在但点不动`);
    }
    await page.waitForTimeout(600);
  }
}



// ---------------------------------------------------------------- 账号管理
await step('users', async () => {
  await page.locator('.ant-menu-item', { hasText: '账号管理' }).first().click();
  await page.getByRole('button', { name: '新增用户' }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await shot('14-users');
});

/**
 * 账号管理的**真动线**（2026-11-29 补）。
 *
 * 上面那条 `users` 只有五行：点菜单、等「新增用户」按钮出现、截图 —— 它连一个表单都没打开过。
 * 而这一页的按钮改的是**别人的登录会话**：停用 = 该账号全部会话立即下线（`routes/auth.ts` 的
 * `!!user?.active` 就是那条闸），重置密码 = 旧凭据当场作废。这种页面"重构后不报错、只是功能没了"
 * 是最坏的一类，所以切巨页之前必须先有一条**会失败**的断言钉住它。
 *
 * 钉的不只是"点了没报错"：
 *   · 前端校验（用户名不足 3 位）要真的拦下请求；
 *   · 编辑态**不给改用户名**（产品口径，靠 JSX 里那个 `!editing` 条件撑着）；
 *   · 本人那一行不出现「停用」、自己的角色下拉是 disabled —— 防的是管理员把自己关在门外；
 *   · 重置密码最后要**真的拿新密码登录一次、旧的登录失败**，而不是只看接口 200；
 *   · 筛选是纯前端的，所以断言看的是行数与「共 N 个账号」那句文案一起变。
 *   · 第 2 步与第 3 步的先后顺序是**故意的**（先编辑 admin、取消，再编辑测试账号）——
 *     钉的就是"上一个账号的值留在表单里"这一类。这条上线第一次跑就抓到真缺陷：
 *     `openEdit` 只靠 Form 的 `key` + `initialValues` 重置，而外部 `Form.useForm()` 的 store
 *     不随子树重挂载重置，于是把 admin 的姓名和角色回填给被测账号 —— 点保存就写错人。已修。
 * 账号没有 DELETE 接口（只有停用），所以收尾是把它停用 + 断言它登不进来，不是删掉。
 */
if (!READONLY) await step('users-crud', async () => {
  const USER = `uitest${stamp.toLowerCase()}`;
  const NAME = `自检账号 ${stamp}`;
  const NAME2 = `自检账号改名 ${stamp}`;
  const PWD1 = 'ui123456';
  const PWD2 = 'ui654321';
  const bad = [];

  const rowOf = (text) =>
    page.evaluate((t) => {
      const row = [...document.querySelectorAll('.ant-table-tbody .ant-table-row')].find((r) =>
        (r.textContent || '').includes(t),
      );
      if (!row) return null;
      return {
        cells: [...row.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()),
        // antd 给"两个汉字且无图标"的按钮加了两字之间的间距，取文本时统一剥掉空白再比
        btns: [...row.querySelectorAll('button')].map((b) => (b.textContent || '').replace(/\s/g, '')),
      };
    }, text);

  const listHead = () =>
    page.evaluate(() => {
      const h = [...document.querySelectorAll('.ant-card-head')].find((x) => (x.innerText || '').includes('账号列表'));
      return h ? (h.innerText || '').replace(/\s+/g, '') : '';
    });

  const apiUser = async () => {
    const all = await apiGet('/users');
    return all.find((u) => u.username === USER) ?? null;
  };

  /**
   * 只读**当前打开着**的那个弹窗里的输入框。
   * 必须限定"没被 display:none 收起的 wrap"：上一个弹窗的离场动画期间 DOM 还在，
   * 读错对象会把"自检自己的时序问题"报成产品的缺陷。
   */
  const openModalInputValues = async () =>
    page
      .locator('.ant-modal-wrap:not([style*="display: none"]) input')
      .evaluateAll((els) => els.map((e) => (e.value ?? '').trim()));

  /**
   * 独立于界面会话的一次登录。
   * 必须用 node 的 fetch，不能用 `context.request` —— 后者和页面共用 Cookie 罐，
   * 用它登录一次会把后面每一步的身份换成这个测试账号，表现成"别的面板忽然没权限"。
   */
  const loginAs = async (username, password) => {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    return r.status;
  };

  const saveModal = () => page.locator('.ant-modal-footer button.ant-btn-primary').click();

  try {
    await page.locator('.ant-menu-item', { hasText: '账号管理' }).first().click();
    await page.waitForTimeout(700);

    // ---- 1. 前端校验先拦一次：用户名 2 位不该发出 POST
    await page.getByRole('button', { name: '新增用户' }).click();
    await page.waitForTimeout(500);
    // 新建态必须是空的。注意：**这一次还没有"编辑过别人"这个前情，所以它单独存在时是装饰**，
    // 真正有咬合力的是第 3 步之后那一次（见 3b）。
    const blankAtCreate = await openModalInputValues();
    if (blankAtCreate.some((v) => v)) bad.push(`第一次打开「新增用户」就不是空的：${JSON.stringify(blankAtCreate)}`);
    await page.getByPlaceholder('用于登录，如 zhangsan').fill(USER.slice(0, 2));
    await page.getByPlaceholder('至少 6 位').fill(PWD1);
    await page.getByPlaceholder('真实姓名').fill(NAME);
    await saveModal();
    await page.waitForTimeout(600);
    if (!(await page.getByText('至少 3 位').count())) bad.push('用户名只有 2 位时没有出现「至少 3 位」，前端校验没拦住');
    await page.getByPlaceholder('用于登录，如 zhangsan').fill(USER);
    await saveModal();
    await page.getByText('已保存').first().waitFor({ timeout: WAIT }).catch(() => bad.push('新建账号后没有出现「已保存」提示'));
    await page.waitForTimeout(900);

    const created = await rowOf(USER);
    if (!created) bad.push(`新建的账号 ${USER} 没出现在列表里`);
    else {
      const joined = created.cells.join(' | ');
      if (!joined.includes(NAME)) bad.push(`姓名没存进列表：${joined.slice(0, 90)}`);
      // 默认角色是 WAREHOUSE（新建时的 initialValues），标签和"一句话权限说明"都得在
      if (!joined.includes('仓管员')) bad.push(`角色列没显示「仓管员」：${joined.slice(0, 90)}`);
      if (!joined.includes('出入库、库位移动、标签补打')) bad.push(`角色列下面那句权限说明丢了（ROLE_DESC 没共用）：${joined.slice(0, 90)}`);
      if (created.btns.indexOf('停用') < 0) bad.push(`别人那一行该有的「停用」按钮不在：${created.btns.join('/')}`);
    }

    // ---- 2. 本人保护：自己那一行不能停用，角色也不能自己改
    const selfRow = await rowOf('admin');
    if (!selfRow) bad.push('找不到本人（admin）那一行');
    else if (selfRow.btns.indexOf('停用') >= 0) bad.push('本人那一行出现了「停用」按钮 —— 管理员可以把自己关在门外');
    if (selfRow) {
      await page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: 'admin' }).locator('button', { hasText: /编\s*辑/ }).first().click();
      await page.waitForTimeout(600);
      if (!(await page.locator('.ant-modal .ant-select-disabled').count())) bad.push('改自己时角色下拉不是 disabled');
      if (!(await page.getByText('不能修改自己的角色').count())) bad.push('改自己时没有出现「不能修改自己的角色」这句说明');
      await closeLeftoverOverlays();
      await page.waitForTimeout(400);
    }

    // ---- 3. 编辑态不给改用户名，改名 + 改角色要落库
    const userRow = page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: USER });
    await userRow.locator('button', { hasText: /编\s*辑/ }).first().click();
    await page.waitForTimeout(600);
    if (await page.getByPlaceholder('用于登录，如 zhangsan').count()) bad.push('编辑态出现了用户名输入框（口径是不能改用户名）');
    const filledName = await page.getByPlaceholder('真实姓名').inputValue();
    if (filledName !== NAME) {
      // 带上弹窗正文：标题那句「编辑用户 · <用户名>」能分清"回填错值"和"根本没切到这个人"
      const head = ((await openModalText()) || '').slice(0, 60);
      bad.push(`编辑弹窗回填的姓名不对：看到「${filledName}」，应为「${NAME}」；弹窗=${head}`);
    }
    await page.getByPlaceholder('真实姓名').fill(NAME2);
    await page.locator('.ant-modal .ant-select-content').click();
    await page.waitForTimeout(400);
    await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content', { hasText: '只读用户' }).click();
    await page.waitForTimeout(400);
    // 选完角色，下面那句说明要跟着换（extra 用的是 Form.useWatch 的值）
    if (!(await page.getByText('只能查看，不能修改').count())) bad.push('选了「只读用户」之后下面那句说明没跟着变');
    await saveModal();
    await page.getByText('已保存').first().waitFor({ timeout: WAIT }).catch(() => bad.push('改名后没有出现「已保存」提示'));
    await page.waitForTimeout(900);
    const afterEdit = await apiUser();
    if (!afterEdit) bad.push('改完之后接口里查不到这个账号');
    else {
      if (afterEdit.displayName !== NAME2) bad.push(`姓名没落到库里：${afterEdit.displayName}`);
      if (afterEdit.role !== 'VIEWER') bad.push(`角色没落到库里：${afterEdit.role}`);
    }

    // ---- 3b. 刚编辑过别人，再打开「新增用户」必须是空的
    // 这条才是有咬合力的位置：`openCreate` 里那句显式清空一旦被删掉，store 还留着上一个账号的
    // 姓名与角色（`preserve` 默认开着，字段卸载不清值），直接点保存就把**别人的角色**写进一个全新账号。
    await page.getByRole('button', { name: '新增用户' }).click();
    await page.waitForTimeout(600);
    const staleAtCreate = await openModalInputValues();
    if (staleAtCreate.some((v) => v)) {
      bad.push(`编辑过「${NAME2}」之后再打开「新增用户」，表单里还留着值：${JSON.stringify(staleAtCreate)}`);
    } else console.log('     新建表单没继承上一个账号的值');
    // 角色那格不是 input（Select 的显示值在 `.ant-select-content` 上），只查 input 会漏掉它 ——
    // 而漏掉的恰好是最贵的那一格：把上一个账号的角色带进一个全新账号。
    const roleShown = await page
      .locator('.ant-modal-wrap:not([style*="display: none"]) .ant-select-content')
      .first()
      .innerText()
      .catch(() => '');
    if (!roleShown.includes('仓管员')) {
      bad.push(`编辑过别人之后打开「新增用户」，角色那格是「${roleShown}」，不是新建默认的「仓管员」`);
    }
    await page.getByRole('button', { name: /取\s*消/ }).click();
    await page.waitForTimeout(500);

    // ---- 4. 停用 → 会话下线文案 → 启用（都按接口为准，不看界面自己说什么）
    const row = page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: USER });
    await row.locator('button', { hasText: /停\s*用/ }).first().click();
    await page.waitForTimeout(500);
    const confirmText = (await openModalText()) || '';
    if (!confirmText.includes('会话立即下线')) bad.push(`停用确认框没说清后果（缺「会话立即下线」）：${confirmText.slice(0, 90)}`);
    await page.locator('.ant-modal-confirm .ant-btn-primary').click();
    await page.getByText('已停用，该账号的全部登录会话已失效').first().waitFor({ timeout: WAIT }).catch(() => bad.push('停用后没有出现「已停用…」提示'));
    await page.waitForTimeout(900);
    if ((await apiUser())?.active !== false) bad.push('界面上停用成功，接口里 active 却还是 true');

    await page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: USER }).locator('button', { hasText: /启\s*用/ }).first().click();
    await page.getByText('已启用，该账号可以重新登录').first().waitFor({ timeout: WAIT }).catch(() => bad.push('重新启用后没有出现「已启用…」提示'));
    await page.waitForTimeout(900);
    if ((await apiUser())?.active !== true) bad.push('重新启用后接口里 active 仍是 false');

    // ---- 5. 重置密码：先讲后果，再开弹窗，最后**真的换一次凭据**
    await page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: USER }).locator('button', { hasText: '重置密码' }).first().click();
    await page.waitForTimeout(500);
    const askText = (await openModalText()) || '';
    if (!askText.includes('重置') || !askText.includes('重新登录')) bad.push(`重置密码前那道确认框没讲清后果：${askText.slice(0, 90)}`);
    await page.locator('.ant-modal-confirm .ant-btn-primary').click();
    await page.waitForTimeout(600);
    await saveModal(); // 空提交：该被规则拦下
    await page.waitForTimeout(500);
    if (!(await page.getByText('请输入新密码').count())) bad.push('新密码留空时没有出现「请输入新密码」');
    await page.getByPlaceholder('至少 6 位').fill(PWD2);
    await saveModal();
    await page.getByText('密码已重置，该用户需要重新登录').first().waitFor({ timeout: WAIT }).catch(() => bad.push('重置后没有出现「密码已重置…」提示'));
    await page.waitForTimeout(900);
    if ((await loginAs(USER, PWD2)) !== 200) bad.push('重置后的新密码登不进去（重置到底改了没有效？）');
    if ((await loginAs(USER, PWD1)) < 400) bad.push('旧密码还能登录 —— 重置只改了个样子');

    // ---- 6. 筛选是纯前端的，所以行数和「共 N 个账号」要一起变
    await page.getByPlaceholder('用户名或姓名，如 zhangsan / 张三').fill(NAME2);
    await page.getByPlaceholder('用户名或姓名，如 zhangsan / 张三').press('Enter');
    await page.waitForTimeout(900);
    const onlyOne = await page.locator('.ant-table-tbody .ant-table-row').count();
    const head = await listHead();
    if (onlyOne !== 1) bad.push(`关键字筛完剩 ${onlyOne} 行，应为 1`);
    if (!head.includes(`共1个账号`)) bad.push(`标题那句没跟着筛选变（当前：${head.slice(0, 40)}）`);
    await page.getByPlaceholder('用户名或姓名，如 zhangsan / 张三').fill('');
    // 取 `.first()`：筛选卡那张「重置」在表格之前，而操作列里每行还有一个「重置密码」，
    // 两者都能被 /重\s*置/ 命中 —— 用 last() 会点到重置密码，那是另一件事（会留一个开着的弹窗）。
    await page.getByRole('button', { name: /重\s*置/ }).first().click();
    await page.waitForTimeout(900);
    if ((await rowOf(USER)) === null) bad.push('清空筛选之后这个账号该重新出现在列表里');

    // ---- 7. 收尾：没有 DELETE 接口，所以停用它，并断言它真的登不进来
    await page.locator('.ant-table-tbody .ant-table-row').filter({ hasText: USER }).locator('button', { hasText: /停\s*用/ }).first().click();
    await page.waitForTimeout(400);
    await page.locator('.ant-modal-confirm .ant-btn-primary').click();
    await page.waitForTimeout(900);
    if ((await loginAs(USER, PWD2)) < 400) bad.push('停用了却还能登录 —— 界面那句"全部会话失效"是空话');
    if ((await apiUser())?.active !== false) bad.push('收尾停用没落到库里');

    if (bad.length) errors.push(`[users-crud] ${bad.slice(0, 8).join(' ; ')}`);
    else console.log('     账号动线 OK（前端校验拦下 / 本人保护 / 编辑不改用户名 / 停用→启用 / 新密码真能登录 / 筛选跟着变 / 停用后登不进来）');
    await shot('14b-users-crud');
  } finally {
    await closeLeftoverOverlays();
  }
});

// ---------------------------------------------------------------- 型号 / CPU / 显卡的下拉候选
/**
 * 这两个页的候选值来自 /options 的 specs，筛选是**服务端**筛的，所以断言看的是
 * "界面自己发出的请求带了什么参数"以及"KPI 合计跟着筛选变了没"：
 * 只验下拉能不能打开，等于没验筛选。
 * 放在 pagination-size 之后：那一步也走库位查询页，不能被这里留下的筛选条件干扰。
 */
await step('spec-options', async () => {
  const opts = await apiGet('/options');
  const specs = opts?.specs;
  if (!specs?.models?.length || !specs?.cpus?.length) {
    throw new Error(`/options 没给候选值，这一条等于没测：${JSON.stringify(specs ?? null).slice(0, 90)}`);
  }
  const bad = [];
  const DROPDOWN = '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option';

  // ---- 库位查询：点开 → 有候选 → 选一条后界面发出的请求带上 model=
  const seenSerials = [];
  const onSerials = (res) => {
    if (!res.url().includes('/api/stock/serials?')) return;
    const u = new URL(res.url());
    seenSerials.push({ model: u.searchParams.get('model'), cpu: u.searchParams.get('cpu') });
  };
  page.on('response', onSerials);
  try {
    await page.locator('.ant-menu-item', { hasText: '库位查询' }).first().click();
    await page.getByText('按型号、配置或序列号查机器放在哪个库位').waitFor({ timeout: WAIT });
    await page.waitForTimeout(1200);

    await page.locator('#model').click();
    await page.waitForTimeout(900);
    const firstOpts = await page.locator(DROPDOWN).allInnerTexts();
    if (firstOpts.length === 0) bad.push(`型号下拉点开是空的（接口给了 ${specs.models.length} 个候选）`);
    else if (!specs.models.includes(firstOpts[0].trim())) bad.push(`下拉第一项「${firstOpts[0].trim()}」不在接口候选里`);

    if (firstOpts.length) {
      const picked = firstOpts[0].trim();
      await page.locator(DROPDOWN).first().click();
      await page.waitForTimeout(1200);
      if (!seenSerials.some((s) => s.model === picked)) {
        bad.push(`选了「${picked}」之后界面请求没带 model=（最近几次：${JSON.stringify(seenSerials.slice(-3))}）`);
      }
      const rowsAfter = await page.locator('.ant-table-tbody .ant-table-row').count();
      const apiAfter = await apiGet(`/stock/serials?model=${encodeURIComponent(picked)}&status=IN_STOCK&pageSize=20`);
      if (rowsAfter > 0 && (apiAfter.items ?? []).length === 0) bad.push(`界面筛出 ${rowsAfter} 行，接口说这个型号一台在库都没有`);
    }

    // 回车仍然要能查（改成 AutoComplete 后最容易悄悄丢掉的就是 onPressEnter）
    await page.getByRole('button', { name: /重\s*置/ }).click();
    await page.waitForTimeout(700);
    const typed = specs.models[0].slice(0, 4);
    seenSerials.length = 0;
    await page.locator('#model').fill(typed);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1200);
    if (!seenSerials.some((s) => s.model === typed)) {
      bad.push(`在型号框里输入后按回车没有发请求（输入「${typed}」，最近：${JSON.stringify(seenSerials.slice(-3))}）`);
    }

    // ---- 在库机型：三个初步筛选框都在，输入 CPU 前缀防抖后发给服务端，KPI 合计跟着变
    await page.locator('.ant-menu-item', { hasText: '在库机型' }).first().click();
    await page.getByText('配置明细').first().waitFor({ timeout: WAIT });
    await page.waitForTimeout(1200);
    for (const id of ['ms-model', 'ms-cpu', 'ms-gpu']) {
      if (!(await page.locator('#' + id).count())) bad.push(`在库机型页缺少初步筛选框 #${id}`);
    }
    const cpuSeed = specs.cpus[0];
    const seenStats = [];
    const onStats = (res) => {
      if (!res.url().includes('/api/stock/model-stats?')) return;
      seenStats.push(new URL(res.url()).searchParams.get('cpu'));
    };
    page.on('response', onStats);
    try {
      await page.locator('#ms-cpu').fill(cpuSeed);
      // 防抖 300ms + 一次往返，给到 3 秒：机器忙时也不该把"还没发出去"读成"没发出去"
      await page.waitForTimeout(3000);
      if (!seenStats.includes(cpuSeed)) {
        bad.push(`在库机型输入 CPU「${cpuSeed}」后没发出带 cpu= 的请求（抓到：${JSON.stringify(seenStats.slice(-4))}）`);
      }
      const filtered = await apiGet(`/stock/model-stats?cpu=${encodeURIComponent(cpuSeed)}`);
      // KPI 卡的数字不是 antd Statistic（是 StatCard 自己排的 div.wms-num），
      // 按卡片标题定位再取那格数字，别用 .ant-statistic-* 这种不存在的类名
      const kpi = await page.evaluate(() => {
        const card = [...document.querySelectorAll('.ant-card')].find((c) =>
          (c.querySelector('.ant-card-body > span, .ant-typography')?.textContent || '').trim() === '在库台数'
          || (c.textContent || '').trim().startsWith('在库台数'),
        );
        const cell = card?.querySelector('div.wms-num');
        return cell ? (cell.textContent || '').trim() : null;
      });
      if (kpi === null) throw new Error('在库机型页找不到「在库台数」KPI 卡（选择器失效，这一条等于没测）');
      const kpiNum = Number((kpi.match(/[\d,]+/g) ?? ['0'])[0].replace(/,/g, ''));
      if (kpiNum !== filtered.totalQty) {
        bad.push(`筛选后 KPI「在库台数」界面 ${kpiNum} / 接口 ${filtered.totalQty} —— 合计必须跟着筛选走`);
      }
      // 清空按钮出现并把条件清掉
      const clearBtn = page.getByRole('button', { name: '清空初步筛选' });
      if (!(await clearBtn.count())) bad.push('有初步筛选时没有出现「清空初步筛选」按钮');
      else {
        await clearBtn.click();
        await page.waitForTimeout(2500);
        const after = await page.locator('#ms-cpu').inputValue();
        if (after) bad.push(`点了清空，CPU 框里还留着「${after}」`);
      }
    } finally {
      page.off('response', onStats);
    }
  } finally {
    page.off('response', onSerials);
  }

  if (bad.length) errors.push(`[spec-options] ${bad.slice(0, 6).join(' ; ')}`);
  else console.log(`     型号/CPU/显卡候选来自接口、选中与回车都会发请求、KPI 合计跟着筛选变（候选 ${specs.models.length} 个型号）`);
});

// ---------------------------------------------------------------- 1080p 下表格不许出横向滚动条
/**
 * 判据量的是渲染结果，不是源码里列宽加总：条件增减的列（在库机型的内存/硬盘）、
 * 弹窗与半栏卡这些比 1639 更窄的容器，都自动算对。
 *
 * 1639 怎么来的：1920x1080 的浏览器视口 1903（Windows 经典滚动条占 17）
 * 减侧栏 216、内容区左右内边距 24x2。表宽 > 容器宽就是横向滚动条 ——
 * 操作员要拖着才能看到右边的列，1080p 是这台系统的主要目标分辨率。
 */
const FIT_PAGES = [
  ['/screen', '在库机器'],
  ['/inbound', '收货入库'],
  ['/query', '按型号、配置或序列号查机器放在哪个库位'],
  ['/machine', '按序列号查一台机器的完整履历'],
  ['/loans', '待还机器'],
  ['/stocktake', '不改库存'],
  ['/history', '出入库流水'],
  ['/models', '配置明细'],
  ['/customers', '出库、借出、送修都要挂客户'],
  ['/users', '账号列表'],
  ['/settings', '备份文件'],
];

await step('fit-1080p', async () => {
  await page.setViewportSize({ width: 1903, height: 1080 });
  const scan = () =>
    [...document.querySelectorAll('.ant-table-wrapper')].flatMap((w) => {
      const box = w.querySelector('.ant-table-content') || w.querySelector('.ant-table-body');
      const tb = w.querySelector('table');
      if (!box || !tb || box.clientWidth < 50) return [];
      const over = Math.round(tb.getBoundingClientRect().width - box.clientWidth);
      if (over <= 1) return [];
      const host = w.closest('.ant-modal') || w.closest('.ant-drawer');
      const name = host ? `「${(host.querySelector('.ant-modal-title,.ant-drawer-title')?.innerText || '').trim()}」` : '';
      const cols = [...tb.querySelectorAll('thead th')].map((x) => (x.innerText || '').split('\n')[0].trim()).filter(Boolean).join('/');
      return [{ over, text: `${name}${cols}` }];
    });
  const bad = [];
  let tables = 0;
  const eat = async (where, expect = false) => {
    await page.waitForTimeout(800);
    const n = await page.evaluate(() => document.querySelectorAll('.ant-table-wrapper').length);
    tables += n;
    // 交互没走到位就等于没量：宁可红在这里，也不要"扫了 12 张全绿"其实漏了那三张窄容器的表
    if (expect && n === 0) bad.push(`${where}：一张表都没量到（这一步没走到位）`);
    for (const t of await page.evaluate(scan)) bad.push(`${where}：表宽比容器多 ${t.over}px → ${t.text.slice(0, 64)}`);
  };
  const sns = ((await context.request.get(`${BASE}/api/stock/serials?status=IN_STOCK&pageSize=3`).then((r) => r.json()).catch(() => ({ items: [] }))).items ?? []).map((x) => x.sn);
  try {
    for (const [p, mark] of FIT_PAGES) {
      await page.goto(`${BASE}${p}`, { waitUntil: 'load' });
      await page.getByText(mark).first().waitFor({ timeout: WAIT }).catch(() => {});
      await eat(p);
    }
    // 操作之后才出现的表：出库识别结果、库位详情卡（半栏容器，比 1639 窄）、两个弹窗
    if (sns.length) {
      await page.goto(`${BASE}/outbound`, { waitUntil: 'load' });
      await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT }).catch(() => {});
      await page.locator('textarea').first().fill(sns.join('\n'));
      await eat('/outbound 识别结果', true);

      await page.goto(`${BASE}/locations`, { waitUntil: 'load' });
      await page.getByText('库位总览').first().waitFor({ timeout: WAIT }).catch(() => {});
      await page.locator('[class*=tile]').first().click().catch(() => {});
      await eat('/locations 库位详情卡', true);
      await page.getByText('按序列号移位').first().click().catch(() => {});
      await page.waitForTimeout(700);
      await page.locator('.ant-modal textarea').first().fill(sns.join('\n')).catch(() => {});
      await eat('/locations 按序列号移位弹窗', true);
      await closeLeftoverOverlays();

      await page.goto(`${BASE}/machine`, { waitUntil: 'load' });
      await page.getByText('按序列号查一台机器的完整履历').waitFor({ timeout: WAIT }).catch(() => {});
      await page.getByRole('button', { name: '补打标签' }).first().click().catch(() => {});
      await page.waitForTimeout(700);
      await page.locator('.ant-modal textarea').first().fill(sns.join('\n')).catch(() => {});
      await eat('/machine 补打标签弹窗', true);
      await closeLeftoverOverlays();
    }
  } finally {
    await closeLeftoverOverlays();
    await page.setViewportSize({ width: 1600, height: 900 });
  }
  if (bad.length) errors.push(...bad.map((s) => `[fit-1080p 表格横向滚动条] ${s}`));
  else console.log(`     1080p（视口 1903）逐页扫过 ${tables} 张表，全部通栏无横向滚动条`);
});

// ---------------------------------------------------------------- 清理
if (!READONLY) {
  console.log('\n清理测试数据…');
  if (outboundNo) console.log(`  撤销出库 ${outboundNo}: ${(await cancelByNo('outbound', outboundNo)) ? '成功' : '失败'}`);
  for (const no of inboundNos) {
    console.log(`  撤销入库 ${no}: ${(await cancelByNo('inbound', no)) ? '成功' : '失败'}`);
  }
}

await browser.close();

// 删掉自检创建、且没有库存的测试型号
if (!READONLY) {
  const { PrismaClient } = await import('@prisma/client');
  // 原来这里用无条件赋值把库位钉死在 <cwd>/data/wms.db：即便前面指定了临时实例，
  // 清理那几刀仍砍在默认库上。口径收进 scripts/lib/db-url.mjs。
  process.env.DATABASE_URL = cleanupDbUrl();
  const prisma = new PrismaClient();
  try {
    const stale = await prisma.product.findMany({
      where: { name: { startsWith: 'UITEST' } },
      include: { _count: { select: { serials: true } } },
    });
    let removed = 0;
    for (const p of stale) {
      if (p._count.serials > 0) continue;
      await prisma.stockLedger.deleteMany({ where: { productId: p.id } });
      await prisma.stockBalance.deleteMany({ where: { productId: p.id } });
      await prisma.outboundLine.deleteMany({ where: { productId: p.id } });
      await prisma.inboundLine.deleteMany({ where: { productId: p.id } });
      await prisma.product.delete({ where: { id: p.id } }).catch(() => undefined);
      removed += 1;
    }
    if (removed) console.log(`  已清理测试型号 ${removed} 个`);

    // 仓库没有删除接口（档案页只有停用），所以自检建的仓库只能从库里收掉，
    // 否则对着开发实例跑一次就多留一行。有库位或有机器的不动，避免砍到真数据。
    const whs = await prisma.warehouse.findMany({
      where: { name: { startsWith: 'UITEST' } },
      include: { _count: { select: { locations: true, serials: true } } },
    });
    let whRemoved = 0;
    for (const w of whs) {
      if (w._count.locations > 0 || w._count.serials > 0) continue;
      await prisma.warehouse.delete({ where: { id: w.id } }).catch(() => undefined);
      whRemoved += 1;
    }
    if (whRemoved) console.log(`  已清理测试仓库 ${whRemoved} 个`);
  } catch (e) {
    console.log('  清理测试型号失败：', e.message);
  } finally {
    await prisma.$disconnect();
  }
}

console.log(`\n截图 ${shots.length} 张 → ${OUT}`);
await inst.stop();
if (errors.length) {
  console.log(`\n发现 ${errors.length} 个问题：`);
  for (const e of errors) console.log(`  - ${e}`);
  process.exitCode = 1;
} else {
  console.log('\n未发现前端运行时错误。');
}
