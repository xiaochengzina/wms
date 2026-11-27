/**
 * 手机端布局自检。
 * 用 iPhone 尺寸的视口逐页访问，检查：
 *   1. 有没有横向溢出（页面比屏幕宽 → 手机上会左右乱飘）
 *   2. 控制台有没有报错
 * 同时截图，方便肉眼确认。
 *
 * 运行：node scripts/mobile-check.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import fs from 'node:fs';
import path from 'node:path';

// 同 ui-check：逐页查横向溢出必须跑在当前前端代码上，所以自建临时实例并按需重建 dist/web
const inst = await checkTarget({ name: 'mobile', web: true });
const BASE = inst.base;
const OUT = path.resolve('.artifacts/mobile');
fs.mkdirSync(OUT, { recursive: true });

const errors = [];
const problems = [];
const shots = [];

const browser = await launchBrowser();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: 'zh-CN',
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
});
await context.addInitScript(() => {
  window.print = () => {
    window.__printed = (window.__printed || 0) + 1;
  };
});

const page = await context.newPage();
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`[console] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));

async function measure(name) {
  const m = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    body: document.body.scrollWidth,
  }));
  const over = m.doc - m.win;
  const label = over > 1 ? `✗ ${name} 横向溢出 ${over}px（页面 ${m.doc} / 屏幕 ${m.win}）` : `✓ ${name} 无横向溢出`;
  console.log(`  ${label}`);
  if (over > 1) problems.push(`${name}: 溢出 ${over}px`);
  return m;
}

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  shots.push(name);
}

/** 打开抽屉菜单并点某一项 */
async function nav(label) {
  // 以 .ant-drawer-open 判断开合，而不是盲等：抽屉关着时它仍留在 DOM 里。
  // 上一步失败会把抽屉留在打开状态，此时再点 header 反而把菜单关掉，
  // 于是后面每一步都超时 —— 一个选择器写错会级联成四个假失败。
  const open = page.locator('.ant-drawer-open');
  if (!(await open.count())) {
    await page.locator('.ant-layout-header button').first().click();
    await open.waitFor({ timeout: 8000 });
  }
  const item = page.locator('.ant-drawer .ant-menu-item', { hasText: label }).first();
  await item.waitFor({ timeout: 8000 });
  await item.click();
  await page.waitForTimeout(1000);
}

async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    errors.push(`[step:${name}] ${err.message.split('\n')[0]}`);
    console.log(`  ✗ ${name}: ${err.message.split('\n')[0]}`);
  }
}

console.log(`\n手机端自检 ${BASE}（390×844）\n`);
await page.goto(BASE, { waitUntil: 'networkidle' });

await step('login', async () => {
  await page.getByPlaceholder('用户名').waitFor({ timeout: WAIT });
  await measure('登录页');
  await shot('01-login');
  await page.getByPlaceholder('用户名').fill('admin');
  await page.getByPlaceholder('密码').fill('123456');
  await page.getByRole('button', { name: /登\s*录/ }).click();
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(1200);
});

await step('screen', async () => {
  await measure('库存大屏');
  await shot('02-screen');
});

await step('drawer', async () => {
  await page.locator('.ant-layout-header button').first().click();
  await page.waitForTimeout(600);
  await measure('抽屉菜单');
  await shot('03-drawer');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
});

await step('inbound', async () => {
  await nav('收货入库');
  await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(600);
  await measure('入库');
  await shot('04-inbound');
});

await step('outbound', async () => {
  await nav('发货出库');
  await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
  await page.waitForTimeout(500);
  const sns = await page.evaluate(async () => {
    const d = await (await fetch('/api/stock/serials?status=IN_STOCK&pageSize=2')).json();
    return (d.items ?? []).map((i) => i.sn);
  });
  if (sns.length) {
    await page.locator('textarea').first().fill(sns.join('\n'));
    await page.waitForTimeout(1200);
  }
  await measure('出库');
  await shot('05-outbound');
});

await step('query', async () => {
  await nav('库位查询');
  await page.waitForTimeout(800);
  await measure('库位查询');
  await shot('06-query');
});

await step('machine', async () => {
  await nav('单据中心');
  await page.getByText('按序列号查一台机器的完整履历').waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await measure('单据中心');
  await shot('06b-machine');
});

await step('loans', async () => {
  await nav('待还清单');
  await page.getByText('借出和送修的机器都在这儿').waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await measure('待还清单');
  await shot('07-loans');
});

await step('locations', async () => {
  await nav('库位管理');
  await page.getByText('库位分布').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await measure('库位管理');
  await shot('08-locations');
});

await step('stocktake', async () => {
  await nav('库存盘点');
  await page.getByText('盘盈盘亏').waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await measure('库存盘点');
  await shot('09-stocktake');
});

await step('history', async () => {
  await nav('出入库记录');
  await page.getByText('出入库记录').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await measure('出入库记录');
  await shot('10-history');
});

await step('models', async () => {
  await nav('在库机型');
  await page.getByText('在库机型统计').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await measure('在库机型');
  await shot('11-models');
});

await step('customers', async () => {
  await nav('客户管理');
  await page.getByRole('button', { name: '新增客户' }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await measure('客户管理');
  await shot('12-customers');
});

await step('users', async () => {
  await nav('账号管理');
  await page.getByRole('button', { name: '新增用户' }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await measure('账号管理');
  await shot('13-users');
});

await step('settings', async () => {
  await nav('系统设置');
  await page.getByText('改完立即生效').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await measure('系统设置');
  await shot('14-settings');
});

await browser.close();

console.log(`\n截图 ${shots.length} 张 → ${OUT}`);
if (problems.length) {
  console.log(`\n布局问题 ${problems.length} 个：`);
  for (const p of problems) console.log('  - ' + p);
}
if (errors.length) {
  console.log(`\n运行错误 ${errors.length} 个：`);
  for (const e of errors) console.log('  - ' + e);
}
if (!problems.length && !errors.length) console.log('\n手机端布局正常，无溢出、无报错。');
else process.exitCode = 1;
await inst.stop();
