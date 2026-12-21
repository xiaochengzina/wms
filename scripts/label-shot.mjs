/**
 * 标签版式自检 + 高清截图（100×30mm 版式）。
 *
 * 先在设置页把纸面三项勾上，再走一次入库（粘贴一行 → 选库位 → 确认），
 * 然后把标签预览元素放大截图，并逐项核对：
 *   - 该有的 9 行都在（型号/CPU/显卡/配置/SN/价格/入库时间/入库人/备注）
 *   - 不该有的（库位）没有
 *   - 尺寸确实是 100×30mm
 *   - 一维码与二维码都落在纸短边那条 26mm 内容宽里
 *
 * 运行：node scripts/label-shot.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import { PRINT_STUB, loginToInbound } from './lib/label-flow.mjs';
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

// 截图即交付物，必须来自当前前端代码：自建临时实例 + 按需重建 dist/web
const inst = await checkTarget({ name: 'label-shot', web: true });
const BASE = inst.base;

// SN 6 位封顶：Code 93 那一格只放得下 6 个字符，超了标签会改印一行提示，「一维码画出来了」就必然红。
// 值在下面的循环里现算（重试时换一个）
let SN = '';
const MODEL = 'HP EliteBook 840 G11 版式截图';
const rowOf = (sn) => `2026-11-24\t${MODEL}\ti7-1365U\tRTX 4050\t16+512\t3800\t${sn}\t张三\t\t\t\t客户预留`;
let ROW; // 循环里现算

const browser = await launchBrowser();
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 3, // 放大截图，看清热敏纸上的细节
  locale: 'zh-CN',
});
await context.addInitScript(PRINT_STUB);

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await loginToInbound(page, BASE);

// 先勾开关再入库：预览卡上那张要带满 9 行
await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
await page.getByRole('tab', { name: /标签打印/ }).click();
for (const label of ['纸面印价格', '纸面印入库人', '纸面印备注']) {
  await page.getByRole('switch', { name: label }).click();
}
await page.locator('.ant-menu-item', { hasText: '收货入库' }).first().click();
await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });

// 结果卡 3 秒会自己收（2026-12-21 他要求的），标签预览就挂在那张卡上。
// 所以**等到预览出现就立刻量**，不再固定等 1 秒；万一量晚了（整批自检时机器忙，
// 卡片已经收掉），换个 SN 再走一遍 —— 这一步红在工装自己的节奏上最坑：
// 它拍的图是交付物，红一次就得重跑一次。
let label = null;
let info = null;
for (let attempt = 0; attempt < 2; attempt += 1) {
  // 6 位封顶：Code 93 那一格只放得下 6 个字符，超了标签会改印一行提示，
  // 这一步的"一维码画出来了"就必然红（`LS` + 3 位时间戳 + 1 位重试序号）
  SN = `LS${Date.now().toString().slice(-3)}${attempt}`; // `LS` + 3 位时间戳 + 1 位重试序号 = 6 位
  ROW = rowOf(SN);
  await page.locator('textarea').first().fill(ROW);
  await page.waitForTimeout(700);
  await page.getByText('A-01-01', { exact: true }).first().click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: '确认入库' }).click();
  label = page.locator('.label-preview').first();
  await label.waitFor({ timeout: 20_000 });
  info = await readLabel();
  if (info) break;
  console.log('  第一次量晚了（卡片已收掉），换个 SN 重来一次');
}

// 量 .page 的布局尺寸（offsetWidth/Height）而不是 boundingRect：
// 预览外面套的是 transform 缩放，rect 会连缩放比一起量进来
async function readLabel() {
  return page.evaluate(() => {
    const pg = document.querySelector('.label-preview .page');
    if (!pg) return null;
    const mm = (v) => +((v / 96) * 25.4).toFixed(1);
    const box = (el) => (el ? { w: mm(el.getBoundingClientRect().width), h: mm(el.getBoundingClientRect().height) } : null);
    const bar = pg.querySelector('.syms > div svg');
    const qr = pg.querySelector('.syms > svg');
    return {
      text: pg.innerText,
      widthMm: mm(pg.offsetWidth),
      heightMm: mm(pg.offsetHeight),
      contentWmm: mm(pg.querySelector('.portrait').clientWidth),
      barcode: box(bar),
      qr: box(qr),
    };
  });
}

if (!info) throw new Error('两次都没量到标签预览');
const text = info.text.replace(/\s+/g, ' ');
const expect = {
  型号: text.includes('HP EliteBook 840 G11'),
  CPU: text.includes('i7-1365U'),
  显卡: text.includes('RTX 4050'),
  配置: /16G\/512G/.test(text),
  SN: text.includes(SN),
  价格: text.includes('3,800'),
  入库时间: /2026-11-24/.test(text),
  入库人: text.includes('张三'),
  备注: text.includes('客户预留'),
};

console.log(`\n标签内容：${text}\n`);
const problems = [];
for (const [k, v] of Object.entries(expect)) {
  console.log(`  ${v ? '✓' : '✗'} ${k}`);
  if (!v) problems.push(`缺少${k}`);
}
const notHaveLocation = !text.includes('A-01-01');
console.log(`  ${notHaveLocation ? '✓' : '✗'} 不含库位（要求去掉）`);
if (!notHaveLocation) problems.push('仍然印了库位');

console.log('');
console.log(`  尺寸 ${info.widthMm}×${info.heightMm} mm（应为 100.0×30.0）`);
console.log(`  一维码 ${info.barcode?.w}×${info.barcode?.h}mm、二维码 ${info.qr?.w}×${info.qr?.h}mm，内容宽 ${info.contentWmm}mm`);
if (Math.abs(info.widthMm - 100) > 0.6) problems.push(`宽度 ${info.widthMm}mm 不对`);
if (Math.abs(info.heightMm - 30) > 0.6) problems.push(`高度 ${info.heightMm}mm 不对`);
if (!info.barcode) problems.push('短 SN 却没画出一维码');
if (!info.qr) problems.push('二维码没画出来');
if (info.barcode && info.barcode.h > info.contentWmm + 0.2) problems.push('一维码超出纸短边的内容宽');
if (info.qr && info.qr.w > info.contentWmm + 0.2) problems.push('二维码超出纸短边的内容宽');
if (errors.length) problems.push(`页面报错：${errors[0]}`);

await label.screenshot({ path: path.join(OUT, '24-label.png') });
await page.screenshot({ path: path.join(OUT, '25-label-page.png') });

await browser.close();
await inst.stop();

console.log(`\n截图：.artifacts/24-label.png（标签特写）、25-label-page.png`);
if (problems.length) {
  console.log('\n失败：');
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\n标签版式正确。');
}
