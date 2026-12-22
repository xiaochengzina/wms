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
// 弹窗探测的实际覆盖量。最后一条断言靠它判定"这条检查到底有没有跑到东西"——
// 没有这个计数器，`checkDialogs` 一个弹窗都没开也会安静地返回 0、整条自检照样全绿。
let dialogsOpened = 0;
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
  if (m.type() !== 'error') return;
  // 带上是哪个地址：一条"500 了"而不说 500 的是什么的报错，等于把排查工作原样退回给人。
  // 本轮就撞上过——移动端自检报了一句 `[console] ... status of 500`，
  // 没有任何线索指向是哪个接口，只能自己加监听去复现。
  const loc = m.location?.() ?? {};
  const where = loc.url ? ` @${String(loc.url).replace(inst.base, '').slice(0, 90)}` : '';
  errors.push(`[console] ${m.text()}${where}`);
});
// 直接记非 2xx 的响应，比从 console 里猜可靠
page.on('response', (r) => {
  if (r.status() >= 500) errors.push(`[http ${r.status()}] ${r.url().replace(inst.base, '')}`);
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
  await checkDialogs("入库", ["新增入库单","客户退货入库"].map((x)=>new RegExp(x)));
  await checkTapTargets("入库");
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
  await checkDialogs("出库", ["新建出库单","确认出库"].map((x)=>new RegExp(x)));
  await checkTapTargets("出库");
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
  await checkDialogs("待还", ["新增借出"].map((x)=>new RegExp(x)));
  await checkTapTargets("待还");
});

await step('locations', async () => {
  await nav('库位管理');
  await page.getByText('库位分布').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  await measure('库位管理');
  await shot('08-locations');
  await checkDialogs("库位", ["新增库位","编辑"].map((x)=>new RegExp(x)));
  await checkTapTargets("库位");
});

await step('stocktake', async () => {
  await nav('库存盘点');
  await page.getByText('盘盈盘亏').waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await measure('库存盘点');
  await shot('09-stocktake');
  await checkDialogs("盘点", ["新建盘点单","开始盘点"].map((x)=>new RegExp(x)));
  await checkTapTargets("盘点");
});

await step('history', async () => {
  await nav('出入库记录');
  await page.getByText('出入库记录').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await measure('出入库记录');
  await shot('10-history');
});

await step('table', async () => {
  await nav('数据表');
  await page.getByText('按当前仓库真实数据自己拼一张表').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await measure('数据表');
  await shot('10b-table');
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
  await checkDialogs("客户", ["新增客户","新建单位"].map((x)=>new RegExp(x)));
  await checkTapTargets("客户");
});

await step('users', async () => {
  await nav('账号管理');
  await page.getByRole('button', { name: '新增用户' }).waitFor({ timeout: WAIT });
  await page.waitForTimeout(700);
  await measure('账号管理');
  await shot('13-users');
  await checkDialogs("账号", ["新增账号","新建用户"].map((x)=>new RegExp(x)));
  await checkTapTargets("账号");
});

await step('settings', async () => {
  await nav('系统设置');
  await page.getByText('改完立即生效').waitFor({ timeout: WAIT });
  await page.waitForTimeout(900);
  await measure('系统设置');
  await shot('14-settings');
  // 设置页没有弹窗入口：<Modal>/<Drawer> 一个都没有，唯一的 modal.confirm 是"删除某个备份文件"，
  // 需要先有备份文件才出现。原来这里传的是 /立即备份/ 和 /备份/，两条正则命中同一个按钮，
  // 于是把"立即备份"连点两次 —— 第二次是真实提交，撞上服务端"同一秒内已经备份过一次"的 409，
  // 自检红在浏览器控制台上，看起来像界面坏了。这条调用只产生副作用、开不到任何弹窗，删掉。
  await checkTapTargets("设置");
});

/**
 * 打开当前页面上能打开的**每一个弹窗/抽屉**，进去之后再量一次横向溢出。
 *
 * 为什么必须量弹窗里面：页面级的溢出检查只覆盖默认态，而系统里最宽的界面元素恰恰都在弹窗里
 * （`width={520/720/760}` 的新建/编辑框、里面的表格还带横向滚动）。
 * 它们以前只靠 antd 的 `max-width: calc(100vw - 32px)` 兜着，从没被量过——
 * 真溢出时表现为"弹窗里右边一列看不见"，而页面级检查全绿。
 *
 * 实现刻意不写死按钮文案：扫页面上的按钮逐个试点，出现 `.ant-modal` / `.ant-drawer`
 * 就算一个弹窗。写死文案的话，界面改个词这条检查就静默少测（本项目真发生过）。
 */
async function checkDialogs(pageName, openers = []) {
  let opened = 0;
  try {
    // 用显式入口名而不是"扫前 N 个按钮挨个点"。
    // 扫按钮那版连续两回都是 0 个弹窗：库位页前 30 个可见按钮里没有打开弹窗的那个，
    // 而点到"移动"类按钮又会把页面推进到下一步、反而量不到弹窗。
    // 显式名单会被界面改词弄失效——所以末尾有 dialogsOpened 的覆盖面断言兜着，
    // 一旦全都点不到就会红，不会安静地绿着。
    const clicked = new Set();
    for (const label of openers) {
      const btn = page.getByRole('button', { name: label }).first();
      if (!(await btn.count())) continue;
      // 两条正则命中同一个按钮时只点一次：这个函数的职责是"打开弹窗量溢出"，
      // 重复点同一个入口不是"多测一个弹窗"，而是把那个按钮的动作**再做一遍**
      // （对"立即备份""确认出库"这类写操作，就是重复提交）。
      const key = ((await btn.textContent()) || '').trim();
      if (clicked.has(key)) continue;
      clicked.add(key);
      await btn.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(600);
      const dlg = page.locator('.ant-modal-content, .ant-drawer-content, .ant-modal').first();
      if (!(await dlg.count())) continue;
      opened++;
      dialogsOpened++;
      const m = await dlg.evaluate((el) => ({
        wrap: el.scrollWidth - el.clientWidth,
        win: window.innerWidth,
        wide: el.scrollWidth,
      }));
      const bad = m.wrap > 1 || m.wide > m.win;
      console.log(`     ${bad ? '✗' : '✓'} ${pageName} 弹窗「${label}」内容宽 ${m.wide} / 屏 ${m.win}，容器溢出 ${m.wrap}px`);
      if (bad) problems.push(`${pageName} 弹窗「${label}」溢出（内容 ${m.wide} > 屏 ${m.win}）`);
      await shot(`${pageName}-dlg-${opened}`);
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(300);
      const closeBtn = page.locator('.ant-modal-close, .ant-drawer-close').first();
      if (await closeBtn.count()) await closeBtn.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(250);
    }
  } finally {
    for (let k = 0; k < 2; k++) {
      const leftover = await page.locator('.ant-modal-wrap:visible, .ant-drawer-open:visible').count();
      if (!leftover) break;
      await page.keyboard.press('Escape').catch(() => {});
      const close = page.locator('.ant-modal-close, .ant-drawer-close').first();
      if (await close.count()) await close.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    if (await page.locator('.ant-modal-wrap:visible, .ant-drawer-open:visible').count()) {
      await page.reload({ waitUntil: 'networkidle' }).catch(() => {});
      await page.waitForTimeout(500);
    }
  }
  return opened;
}

/**
 * 触控目标尺寸。390×844 是给手机用的，手指点不准的按钮等于没有。
 *
 * 阈值分两级，是有意的：
 *   · 硬失败 `< 24px`——这是连"最小可点"都达不到的尺寸（antd 的 small 控件高 24px，
 *     比这还小说明是被 padding 挤过）；
 *   · 只报告 `24 ~ 32px`——本项目大量用 `Button size="small"`（主题 `controlHeightSM` 就是 24），
 *     一次性把它们全改成 middle 属于界面改版，不该由布局自检来逼。
 *     把已知的设计选择伪装成 bug，只会让人学会忽略这条检查。
 */
async function checkTapTargets(pageName) {
  const stat = await page.evaluate(() => {
    // 只量**控件本身**，并去掉被别的控件包住的内部件。
    // 这里踩过三次：量装饰图标（svg/.anticon）会把不可点的 13×11 报成问题；
    // 用 cursor:pointer 又会把按钮内部的 span 全算一遍（一个按钮报出 35 个"热区"）。
    // 结论是别猜语义，直接列出控件标签 + 按 DOM 包含关系去重，最笨但最稳。
    const CTL = 'button, a[href], [role="button"], [role="combobox"], .ant-select, .ant-switch, .ant-input-number, .ant-radio-button-wrapper';
    // 勾选框 / 单选框**不进硬失败清单**：antd 的方框本体就是 16px，这是组件设计而不是本项目的 bug。
    // 把它算成违规的后果是"检查报一堆你不打算改的东西"，几次之后人就学会忽略这条检查了。
    const els = [...document.querySelectorAll(CTL)].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top < window.innerHeight;
    });
    const picked = els.filter((e) => !els.some((o) => o !== e && o.contains(e)));
    const tiny = [];
    let small = 0;
    for (const e of picked) {
      const r = e.getBoundingClientRect();
      const min = Math.min(r.width, r.height);
      if (min < 24) {
        const cls = (e.className || '').toString().split(' ').filter(Boolean).slice(0, 2).join('.');
        const name = `${e.tagName.toLowerCase()}${cls ? '.' + cls : ''}`.slice(0, 34);
        tiny.push(`${name} ${Math.round(r.width)}×${Math.round(r.height)}`);
      } else if (min < 32) small++;
    }
    return { total: picked.length, tiny, small };
  });
  if (stat.tiny.length) {
    problems.push(`${pageName}：${stat.tiny.length} 个控件小于 24px（${stat.tiny.slice(0, 3).join(' ; ')}）`);
  }
  console.log(`     ${stat.tiny.length ? '✗' : '✓'} ${pageName} 控件 ${stat.total} 个：<24px 的 ${stat.tiny.length} 个，24–32px 的 ${stat.small} 个（后者是 antd small 控件，属已知取舍）`);
}

// 覆盖面断言：弹窗检查必须真的开到过弹窗，否则它等于没跑（本项目栽过好几次"绿着的空检查"）
if (dialogsOpened < 4) {
  problems.push(`弹窗溢出检查只开到 ${dialogsOpened} 个弹窗（<4），说明入口选择器或页面结构变了，这条等于没测`);
}
console.log(`\n弹窗探测：共开到 ${dialogsOpened} 个弹窗/抽屉`);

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
