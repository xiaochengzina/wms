/**
 * 重新生成 README 里那批界面截图（docs/images/*.png）。
 *
 * 为什么要脚本化（和 `label-shot.mjs` 同一个理由）：这批图以前是手工截的，
 * 于是 11-26 截的那一轮一直用到 12-01 的界面重构之后 —— 菜单、表格、按钮全变了，
 * 而 README 还挂着旧画面。**文档里的图错了比没有更糟**：读者照着图找按钮找不到，
 * 只会认为产品坏了，或者干脆不信这份文档。
 *
 * 跑法：`npm run docs:shot`（自带临时实例 + 演示数据 + 按需重建 dist/web，
 * 不需要事先启服务，也不会碰仓库里那份正式库）
 *
 * 截完之后仍然要**逐张看图**（AGENTS 第七节那条硬规定）：确认里面只有演示数据
 * （客户名 / 序列号前缀来自 `prisma/seed.ts` 与 `scripts/make-demo-data.mjs`）、
 * 没有本机主机名或真实内网 IP、页面不是空表或错误页。脚本能保证"截到了"，
 * 保证不了"截对的是这一屏"。
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import { readNav } from './lib/nav.mjs';

const OUT = path.resolve('docs/images');
/**
 * 桌面按**目标分辨率 1920×1080** 截（这台系统的主要目标分辨率，见 `fit-1080p` 那条判据）。
 *
 * 以前是 1600×900：内容区只有 1319px，而最宽的那张表（出入库记录 1572px）在 1600 下
 * 必然出横向滚动条 —— 于是 README 的配图里"操作人 / 入库人 / 备注"三列是**看不见的**，
 * 图片把页面说成了坏的。1903 是 `fit-1080p` 用的视口（1920 减 Windows 经典滚动条 17），
 * 截图与判据用同一个数，图里才反映判据保证的那个状态。
 */
const DESKTOP = { width: 1920, height: 1080 };
/** 手机上那一张按 2 倍设备像素截，和旧图一致（390×844 → 780×1688） */
const MOBILE = { width: 390, height: 844 };

/** 文件名 → 路由（文件名沿用 README 里已有的引用，改名字会连带改正文） */
const PAGES = [
  ['screen', '/screen'],
  ['inbound', '/inbound'],
  ['outbound', '/outbound', prepOutbound],
  ['query', '/query'],
  ['machine', '/machine', prepMachine],
  ['loans', '/loans'],
  ['locations', '/locations'],
  ['stocktake', '/stocktake', prepStocktake],
  ['history', '/history'],
  ['data-table', '/table'],
  ['model-stats', '/models'],
  ['customers', '/customers'],
  ['users', '/users'],
  ['settings', '/settings'],
];

/**
 * 取几台在库机器的序列号。
 * 空状态的截图诚实但没用：读者要看的是"扫了之后长什么样"，
 * 而"等待扫描…"那张在旧文档里已经躺了半年没人发现它没画内容。
 */
async function inStockSns(page, n) {
  return page.evaluate(async (count) => {
    const d = await (await fetch(`/api/stock/serials?status=IN_STOCK&pageSize=${count}`)).json();
    return (d.items ?? []).map((i) => i.sn);
  }, n);
}

async function prepOutbound(page) {
  const sns = await inStockSns(page, 2);
  if (sns.length < 2) throw new Error('演示库里没有在库机器，出库那张截不出"扫了两台"的样子');
  // 这个框是"粘一行算一台"，不需要按回车（`useSnResolve` 自己防抖解析）
  await page.getByPlaceholder('把光标放在这里').fill(sns.join('\n'));
  await page.waitForTimeout(1500);
  return sns;
}

async function prepMachine(page) {
  const [sn] = await inStockSns(page, 1);
  if (!sn) throw new Error('演示库里没有在库机器，单据中心那张查不出东西');
  // 顶部那个查询框（`Machine.tsx:141`）。注意别拿走查里那句「逐台扫码，或粘贴多个序列号」——
  // 那是「补打标签」弹窗里的另一个框，主页面没有它，等下去就是 30 秒超时
  await page.getByPlaceholder('扫码枪扫一下').fill(sn);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1800);
  return [sn];
}

/**
 * 盘点：真建一张**整仓**盘点单（只选仓库、库位留空），然后回到列表拍。
 * 建单不写库存流水（页面顶上就写着"盘点只做应盘与实盘的比对"），所以这一步没有副作用。
 */
async function prepStocktake(page) {
  await page.getByRole('button', { name: '新建盘点' }).click();
  const firstSelect = page.locator('.ant-modal-container .ant-select-content').first();
  await firstSelect.waitFor({ timeout: WAIT });
  await firstSelect.click();
  await page.locator('.ant-select-item-option').first().click();
  await page.getByRole('button', { name: '开始盘点' }).click();
  await page.getByText('应盘', { exact: true }).first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(800);
  // 建完会打开详情抽屉，而 README 这张要的是列表：Esc 关掉它
  await page.keyboard.press('Escape');
  await page.waitForTimeout(900);
}

/**
 * 备份目录钉成一个**不带时间戳**的固定路径，并且**每次跑之前清空**。
 *
 * 「系统设置 → 数据备份」把 `备份目录：<路径>` 和备份文件列表都印在界面上：
 * 默认那个临时目录带一串随机数字（`docs-shot-1796119276597`），放进 README 就像产品坏了；
 * 而钉成固定路径之后，**每次重跑都会在里面留一份版本变化备份** —— 我第二次跑就看到
 * "备份文件（4）"，那是我自己跑了四次的堆叠，不是产品的样子。所以要一起清掉。
 * 也不指到仓库 `backups/`：那边有保留份数，会把人现有的备份顶掉。
 */
const SHOT_BACKUP_DIR = path.resolve('.artifacts', 'docs-shot-backups');
fs.rmSync(SHOT_BACKUP_DIR, { recursive: true, force: true });

const inst = await checkTarget({
  name: 'docs-shot',
  web: true,
  backupDir: SHOT_BACKUP_DIR,
});
const BASE = inst.base;
fs.mkdirSync(OUT, { recursive: true });

const browser = await launchBrowser();
const problems = [];
/** 每一屏的文字都留着：出图之后还要拿它核"画面上有没有不该出现的东西"（见文件末尾） */
const CAPTURED = [];

/**
 * 等"这一屏真的画完了"再拍。
 *
 * 不能只 `networkidle`：antd 的卡片/表格是**先挂上 DOM 再淡入**的，
 * 几何已经量得到、画面却还是空的（这条在自检里咬过几次）。所以内容判据 +
 * 一段固定沉降 + 再查一次内容，三者都要过。
 *
 * 还要等**提示条自己消失**：上一版把「登录成功」那颗绿色 toast 一起截进去了，
 * 图看着像界面坏了。toast 不在 DOM 上才算画完。
 */
async function settle(page, label) {
  await page.waitForLoadState('networkidle');
  await page.locator('.ant-layout-content, .ant-app').first().waitFor({ timeout: WAIT });
  await page.waitForTimeout(1400);
  await page
    .locator('.ant-message-notice, .ant-notification-notice')
    .first()
    .waitFor({ state: 'detached', timeout: 8000 })
    .catch(() => {});
  const text = await page.evaluate(() => document.body.innerText);
  if (text.length < 120) problems.push(`${label}：内容太少（${text.length} 字），像是空页或没画完`);
  for (const bad of ['出错了', '页面不存在', '加载失败', 'Something went wrong']) {
    if (text.includes(bad)) problems.push(`${label}：画面上有「${bad}」`);
  }
  if (/登录成功/.test(text)) problems.push(`${label}：toast 还在画面上`);
  CAPTURED.push({ label, text });
  return text;
}

const context = await browser.newContext({ viewport: DESKTOP, deviceScaleFactor: 1, locale: 'zh-CN' });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').waitFor({ timeout: WAIT });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).first().waitFor({ timeout: WAIT });

// ---------------------------------------------------------------- 手机端（先拍，趁还没有多入库那一台）
// 顺序不是随便排的：标签那一步会**真入库一台**，手机端的数字就会和桌面那批对不上
// （上一版正是这样：桌面 12 台入库、手机端 13 台）。
{
  const mctx = await browser.newContext({
    viewport: MOBILE,
    deviceScaleFactor: 2,
    locale: 'zh-CN',
    isMobile: true,
    hasTouch: true,
  });
  const mp = await mctx.newPage();
  mp.on('pageerror', (e) => pageErrors.push(e.message));
  await mp.goto(BASE, { waitUntil: 'networkidle' });
  if (await mp.getByPlaceholder('用户名').count()) {
    await mp.getByPlaceholder('用户名').fill('admin');
    await mp.getByPlaceholder('密码').fill('123456');
    await mp.getByRole('button', { name: /登\s*录/ }).click();
  }
  await settle(mp, 'mobile');
  await mp.screenshot({ path: path.join(OUT, 'mobile.png') });
  console.log('  ✓ mobile.png    手机端首屏');
  await mctx.close();
}

for (const [name, route, prep] of PAGES) {
  await page.goto(`${BASE}${route}`, { waitUntil: 'load' });
  if (prep) {
    try {
      await prep(page);
    } catch (err) {
      // 造状态失败也要把这一屏截下来：否则一张空图混在 13 张里看不出来，
      // 而整轮重跑要两分钟 —— 问题要说清楚，但不要连着吞掉后面的截图
      problems.push(`${name}：造状态失败（${String(err?.message ?? err).split('\n')[0]}），这张可能是空状态`);
    }
  }
  const text = await settle(page, name);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const rows = await page.locator('.ant-table-row').count();
  console.log(`  ✓ ${name.padEnd(12)} ${route.padEnd(11)} 表格行 ${String(rows).padStart(3)}  文本 ${text.length} 字`);
}

// ---------------------------------------------------------------- 标签（元素特写，不是整页）
// 标签预览只在"确认入库成功"那一刻出现（`pages/inbound/InboundPanels.tsx`），
// 所以这里真走一次入库：粘一行 → 点库位热力块 → 确认 → 截 `.label-preview`。
// 库位**不是下拉**：那是「③ 选择库位」里一块块的热力格子（`aria-label="库位 A-01-01 …"`），
// 写成 `.ant-select-item-option` 会点不到，然后卡在"标签等不到"上白跑 45 秒。
{
  // SN 必须 ≤6 位：100×30 纸的一维码方向落在短边，超过 6 位那一格会改印一行提示，
  // 配图就成了"标签上没有条码"的样子（README 这张图是给人看版式的）
  //
  // 结果卡 3 秒会自己收（2026-12-21 他要求的），而标签预览就挂在那张卡上 ——
  // 所以等到元素出现就拍，只留 400ms 给动画落定；万一还是被收掉了（机器忙、渲染慢），
  // 换个 SN 再走一遍，而不是把"没截到图"记成产品问题。
  let sn = '';
  let label = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    sn = `DOC${Date.now().toString().slice(-3)}${attempt}`;
    const row = `2026-12-01\tHP EliteBook 840 G11\ti7-1365U\tRTX 4050\t16+512\t3800\t${sn}\t张三\t\t\t\t客户预留`;
    await page.goto(`${BASE}/inbound`, { waitUntil: 'load' });
    await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
    await page.locator('textarea').first().fill(row);
    await page.waitForTimeout(900);
    await page.locator('[aria-label^="库位 "]').first().click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: '确认入库' }).click();
    label = page.locator('.label-preview').first();
    await label.waitFor({ timeout: WAIT });
    await page.waitForTimeout(400);
    if (await label.isVisible().catch(() => false)) break;
  }
  try {
    const text = (await label.innerText()).replace(/\s+/g, ' ');
    await label.screenshot({ path: path.join(OUT, 'label.png') });
    const syms = await label.evaluate((el) => ({
      bar: !!el.querySelector('.syms > div svg'),
      // 两种形状都认：叠放居中那一版把二维码包进了 `.qr-wrap`（`label-print/build.ts`），
      // 只写 `.syms > svg` 就会把**画对了的标签**报成"没有二维码"（本轮实测红在这里）
      qr: !!el.querySelector('.qr-wrap svg, .syms > svg'),
    }));
    console.log(`  ✓ label.png     标签内容「${text}」一维码=${syms.bar} 二维码=${syms.qr}`);
    if (!text.includes(sn)) problems.push('label：标签上没有刚入库的那个序列号');
    if (!syms.bar) problems.push('label：配图里没有一维码（SN 超长了？换成 6 位以内）');
    if (!syms.qr) problems.push('label：配图里没有二维码');
  } catch (err) {
    // 这一步失败不该把后面那张手机端截图一起带走：一次跑完才看得出全部问题
    problems.push(`label：没截到标签（${String(err?.message ?? err).split('\n')[0]}）`);
  }
}

/**
 * 画面上不许出现"能认出这台机器或这个人"的东西。
 *
 * AGENTS 第七节要求重新截屏后逐张核实内容 —— 这里先把**能机械核的那一半**核掉（公网地址、
 * 个人目录、计算机名），核不了的那一半（某个客户名是不是真实存在的公司）仍然要人看图，
 * 所以每一屏的文字都导出来，看图时对着这份文字核，而不是凭印象。
 * 演示数据里的名字与电话来自 `prisma/seed.ts` 那份固定名单（深圳云图 / 广州锐创 + 0755-6666xxxx），
 * 不是真客户 —— 这条判断每年都要重新做一次，所以留在这里而不是只写在文档里。
 */
{
  const IPS = /(?<![\d.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])/g;
  const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  const leaks = [];
  for (const c of CAPTURED) {
    for (const m of c.text.matchAll(IPS)) {
      if (!PRIVATE.test(m[0])) leaks.push(`${c.label}：画面上有公网地址 ${m[0]}`);
    }
    if (/C:\\Users\\/i.test(c.text)) leaks.push(`${c.label}：画面上有个人目录（C:\\Users\\…）`);
    if (/DESKTOP-[A-Z0-9]{5,}/.test(c.text)) leaks.push(`${c.label}：画面上有本机计算机名`);
  }
  problems.push(...leaks);
  const dump = path.resolve('.artifacts', 'docs-shot-text.txt');
  fs.writeFileSync(dump, CAPTURED.map((c) => `===== ${c.label} =====\n${c.text}\n`).join('\n'), 'utf8');
  console.log(`\n  每屏文字已导出供逐张核对：${dump}（${CAPTURED.length} 屏）`);
  console.log(leaks.length ? `  ✗ 可疑内容 ${leaks.length} 处：${leaks.join('；')}` : '  ✓ 没有公网地址 / 个人目录 / 计算机名');
}

if (pageErrors.length) problems.push(`页面 JS 报错：${pageErrors[0]}`);

await browser.close();
// 临时实例由 checkTarget 挂在 process 'exit' 钩子上回收，这里只要把结果说清楚
if (problems.length) {
  console.error('\n✗ 截图有问题：');
  for (const p of problems) console.error(`  · ${p}`);
  process.exit(1);
}
const sizes = fs.readdirSync(OUT).filter((f) => f.endsWith('.png'));
// 少了哪几页**从 NAV 算**，不写死名单：加一个页面而忘了截图，这里就会说出来
const shotRoutes = new Set(PAGES.map(([, r]) => r));
const missing = readNav().filter((n) => !shotRoutes.has(n.key)).map((n) => `${n.label} ${n.key}`);
console.log(`\n✓ 已重写 ${OUT}（${sizes.length} 张图）`);
console.log(missing.length
  ? `  没有截图的导航页（${missing.length}）：${missing.join('、')}`
  : '  NAV 里每个页面都有截图');
process.exit(0);
