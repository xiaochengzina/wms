/**
 * 界面自检：用系统 Edge 打开系统，走一遍「入库 → 大屏定位 → 出库」的真实操作，
 * 截图并收集控制台错误。测试产生的单据和型号最后会自动清理。
 *
 * 运行：node scripts/ui-check.mjs
 * 只截图不写数据：$env:UI_CHECK_READONLY="1" (PowerShell)
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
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

page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`);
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
    errors.push(`[http ${res.status()}] ${res.request().method()} ${u}`);
  }
});

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  shots.push(name);
  console.log(`  ✓ ${name}`);
}

async function step(name, fn) {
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

await step('screen-location', async () => {
  await page.getByText('库位分布').waitFor({ timeout: WAIT });
  await page.getByText('A-01-01', { exact: true }).first().click({ timeout: 8000 });
  await page.getByText('库位 A-01-01').waitFor({ timeout: 8000 });
  await page.waitForTimeout(600);
  await shot('04-location-detail');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
});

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
    const sel = card.querySelector('.ant-select-selector');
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
    if (m.snH && m.selH && Math.abs(m.snH - m.selH) > 1) {
      errors.push(`[return-modal] SN 框 ${m.snH}px 与仓库下拉 ${m.selH}px 不齐`);
    }
  }
  await shot('05b-return-modal');

  // 一定要关干净：留着遮罩会把后面每一步的点击都吃掉（表现成全线超时，看不出根因在这）
  await page.locator('.ant-modal .ant-modal-close').last().click({ timeout: 5000 }).catch(() => {});
  await page
    .waitForSelector('.ant-modal-wrap:not([style*="display: none"])', { state: 'detached', timeout: 8000 })
    .catch(() => errors.push('[return-modal] 弹窗没能关闭 —— 后续步骤会被遮罩吃掉点击，别把它们的失败当成独立问题'));
  await page.waitForTimeout(300);
});

const inboundNos = [];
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
  await page.getByRole('button', { name: '新增库位' }).click();
  await page.waitForTimeout(500);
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
  await shot('11b-location-crud');
  console.log(`     库位 ${LOC_CODE} 已新建并删除`);
});

// ---------------------------------------------------------------- 库位查询
await step('query', async () => {
  await page.locator('.ant-menu-item', { hasText: '库位查询' }).first().click();
  await page.getByText('按型号、配置或序列号查机器放在哪个库位').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('15-query');

  // 按 CPU 缩小范围
  await page.getByPlaceholder('如 i7-1365U').fill('i7');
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
  if ((await page.getByRole('button', { name: /打印这张标签/ }).count()) === 0) {
    errors.push('[machine] 档案卡里没有「打印这张标签」');
  }
  if ((await page.getByRole('button', { name: /补打标签/ }).count()) === 0) {
    errors.push('[machine] 批量补打入口不在这一页');
  }
  console.log(`     ${sn}：履历 ${evtCount} 条（其中库位移动 ${moveItems} 条）`);
  await shot('16b-machine');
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
    const sel = form?.querySelector('.ant-select-selector');
    return {
      q: q ? +q.getBoundingClientRect().height.toFixed(1) : null,
      sel: sel ? +sel.getBoundingClientRect().height.toFixed(1) : null,
    };
  });
  if (heights.q && heights.sel && Math.abs(heights.q - heights.sel) > 1) {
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
  await page.locator('.ant-modal-container .ant-select-content').nth(0).click();
  await page.locator('.ant-select-item-option').first().click();
  await page.locator('.ant-modal-container .ant-select-content').nth(1).click();
  await page.locator('.ant-select-item-option').filter({ hasText: stLoc.code }).first().click();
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
  await shot('18-stocktake-detail');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await shot('18b-stocktake');
});

// ---------------------------------------------------------------- 系统设置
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

// ---------------------------------------------------------------- 历史记录
await step('history', async () => {
  await page.locator('.ant-menu-item', { hasText: '出入库记录' }).first().click();
  await page.getByText('出入库记录').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await shot('13-history');
});

// ---------------------------------------------------------------- 账号管理
await step('users', async () => {
  await page.locator('.ant-menu-item', { hasText: '账号管理' }).first().click();
  await page.getByRole('button', { name: '新增用户' }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await shot('14-users');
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
