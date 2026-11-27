/**
 * 检查打印时到底会出几页。
 * 用 Chromium 生成 PDF 并数页数 —— 页数 > 1 就说明标签会在每一页重复打印。
 *
 * 运行：node scripts/label-pages-check.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';

// 打印页数由当前前端代码决定：自建临时实例 + 按需重建 dist/web
const inst = await checkTarget({ name: 'label-pages', web: true });
const BASE = inst.base;

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });
/**
 * 拦截 window.print：既数调用次数，又能"让第一次打印卡住"。
 *
 * 为什么要能卡住：打印引擎是 `setTimeout(() => { window.print(); setQueue(rest) }, 250)`
 * （见 web/src/labelPrint.tsx），一张印完就换下一张。如果 print 正常返回，等脚本再调
 * page.pdf() 时队列早空了，PDF 里是一张标签都没有的空白页 —— "1 页"就成了假绿。
 * 让 print 抛错，引擎就不往下走（setQueue 执行不到），当前这张标签留在 DOM 里，
 * 这时生成的 PDF 才是"真正会出纸的那一张"。
 */
await context.addInitScript(() => {
  window.__printed = 0;
  window.__freezeOnPrint = false;
  window.print = () => {
    window.__printed += 1;
    if (window.__freezeOnPrint) throw new Error('check: 冻结打印队列以便测量页数');
  };
});

const page = await context.newPage();
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });

// 进库位管理 → 选一个**有机器**的库位 → 全选 → 点「补打标签」
//
// 原来这里写的是"点第一行表格里的打印机图标"，但界面上每行的补打图标早就收成
// 「勾选 + 批量按钮」了（见 Locations.tsx 的 printSelected），选择器指向的是一个不存在的按钮。
// 这条自检不在 npm run check 里，所以坏了很久没人发现 —— 环境自包含之后第一次跑就抓出来了。
await page.locator('.ant-menu-item', { hasText: '库位管理' }).first().click();
await page.getByText('库位分布').first().waitFor({ timeout: WAIT });
await page.waitForTimeout(1200);

const cards = await page.locator('[role="button"][aria-label^="库位 "]').all();
let clicked = false;
for (const el of cards) {
  const label = await el.getAttribute('aria-label');
  if (label && !/，0 台$/.test(label)) {
    await el.click();
    clicked = true;
    console.log(`  选中库位：${label}`);
    break;
  }
}
if (!clicked) {
  console.error('没有任何一个库位上有机器，无法测补打页数');
  await browser.close();
  await inst.stop();
  process.exit(1);
}
await page.waitForTimeout(800);

// 表头的全选框 = 勾上当前页所有机器。
// 全选框和行必须从**同一张表**里取：这页有 4 张表格，原来用页面级的
// `.ant-checkbox-checked` 数行数，数进来别的表的勾选，于是"6 台 vs 5 张"假失败。
const detailTable = page.locator('.ant-table').filter({ has: page.locator('th .ant-checkbox-input') }).last();
await detailTable.locator('th .ant-checkbox-input').first().check();
await page.waitForTimeout(400);
const rows = await detailTable.locator('tbody tr.ant-table-row').count();

// 顶栏还有一个同名的「补打标签」入口（LabelReprintButton），只按名字匹配会撞车。
// 库位明细这里的是批量按钮，带张数，用张数把它区分开 —— 顺带验证"勾选数确实传到了按钮"。
const printBtn = page.getByRole('button', { name: /补打标签\s+\d+\s+张/ });
await printBtn.waitFor({ timeout: WAIT });
const btnText = (await printBtn.textContent()) ?? '';
const btnCount = Number(btnText.match(/(\d+)\s*张/)?.[1] ?? 0);
console.log(`  勾选 ${rows} 台，按钮显示「${btnText.trim()}」`);
if (btnCount !== rows) {
  console.error(`勾选 ${rows} 台却显示 ${btnCount} 张 —— 选择数量和打印数量对不上`);
  await browser.close();
  await inst.stop();
  process.exit(1);
}
if (await printBtn.isDisabled()) {
  console.error('勾选后「补打标签」仍然是禁用态 —— 选择状态没传到按钮');
  await browser.close();
  await inst.stop();
  process.exit(1);
}
await printBtn.click();
await page.waitForTimeout(1200);

// 打印引擎是「一张一次 window.print，串行出纸」（web/src/labelPrint.tsx 的队列，每张间隔 250ms），
// 所以正确期望是 print 次数 == 勾选台数，而不是恒等于 1。
// 这里要守住的回归是另一件事：单张标签的打印 CSS 会不会把同一张纸打重复（页数 > 1）。
await page.waitForFunction(
  (want) => (window.__printed ?? 0) >= want,
  btnCount,
  { timeout: Math.max(8000, btnCount * 600) },
).catch(() => {});
const printed = await page.evaluate(() => window.__printed ?? 0);
console.log(`window.print 调用次数: ${printed}（勾选 ${btnCount} 台 → 期望 ${btnCount} 次串行出纸）`);

// ---------------------------------------------------------------- 阶段 B：单张标签的真实页数
// 让 print 抛错冻结队列，把"正在打印的那一张"留在 #print-root 里，这时生成的 PDF 才是真会出纸的那张。
await page.evaluate(() => {
  window.__freezeOnPrint = true;
});
const printedBefore = printed;
await printBtn.click();
await page.waitForFunction((n) => (window.__printed ?? 0) > n, printedBefore, { timeout: WAIT }).catch(() => {});
await page.waitForTimeout(300);

const labelHtml = await page.evaluate(() => (document.querySelector('#print-root')?.textContent ?? '').trim());

// 按打印媒体生成 PDF（preferCSSPageSize 让 @page 的 50×30mm 生效）
await page.emulateMedia({ media: 'print' });
const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });

const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
const labelCount = (pdf.toString('latin1').match(/\/Subtype\s*\/Form/g) ?? []).length;

console.log(`打印页数: ${pages}（PDF 内嵌标签表单 ${labelCount} 个）`);
console.log(`PDF 大小: ${(pdf.length / 1024).toFixed(1)} KB`);
console.log(`测量时 #print-root 内容: ${labelHtml.slice(0, 60) || '(空)'}`);

await browser.close();
await inst.stop();

const problems = [];
if (printed === 0) problems.push('没有调用 window.print —— 补打动作没发生，页数判定无意义');
else if (printed !== btnCount) problems.push(`print 调用 ${printed} 次、勾选 ${btnCount} 台，串行出纸没走完整批`);
// 这一条是防"假绿"的：#print-root 空着的话 PDF 必然是 1 页空白，页数判定就成了自欺欺人
if (!labelHtml) problems.push('生成 PDF 时 #print-root 是空的 —— 页数不是真实标签的页数');
if (pages > 1) problems.push(`单张标签打出 ${pages} 页 —— 会被重复打印`);

if (problems.length) {
  console.log('');
  for (const p of problems) console.log(`✗ ${p}`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ ${btnCount} 张逐张串行出纸、每张只占一页，正常`);
}
