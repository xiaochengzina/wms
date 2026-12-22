/**
 * 标签版式自检 + 高清截图（100×30mm 版式）。
 *
 * 先在设置页把纸面三项勾上，再走一次入库（粘贴一行 → 选库位 → 确认），
 * 然后把标签预览元素放大截图，并逐项核对：
 *   - 该有的 9 行都在（型号/CPU/显卡/配置/SN/价格/入库时间/入库人/备注）
 *   - 不该有的（库位）没有
 *   - 尺寸确实是 100×30mm
 *   - 短边方向「一维码条带 + 二维码」相加不超过内容宽，长边方向总长不超出画布（超了会被裁）
 *   - 两档版式都走一遍：默认档 10 位必须画得出一维码；旧版档 10 位必须只给提示行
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

// SN 用 10 位（万台库里真实形状）：默认档必须画得出一维码，值在下面的循环里现算（重试时换一个）
let SN = '';
const MODEL = 'HP EliteBook 840 G11 版式截图';
const rowOf = (sn) => `2026-11-24\t${MODEL}\ti7-1365U\tRTX 4050\t16+512\t3800\t${sn}\t张三\t\t\t\t客户预留`;
let ROW; // 循环里现算

/**
 * 在页面里量标签。两条规矩：
 * - **用 offsetWidth/Height 而不是 boundingRect**：预览外面套着 transform 缩放，
 *   rect 会把缩放比一起量进来（上一版就是这么量出「一维码 30.5mm、二维码 15.1mm」的假数）。
 * - **`<svg>` 没有 offsetWidth**（它不是 HTMLElement），所以码的尺寸读它自己的
 *   `width="18.125mm"` 属性 —— 那本来就是按 203dpi 栅格算出来的物理尺寸。
 */
const MEASURE = () => {
  const pg = document.querySelector('.label-preview .page');
  if (!pg) return null;
  const mm = (v) => +((v / 96) * 25.4).toFixed(1);
  const svgMm = (el) => (el ? +parseFloat(el.getAttribute('width') || '0').toFixed(1) : null);
  const portrait = pg.querySelector('.portrait');
  const pad = parseFloat(getComputedStyle(portrait).paddingTop) || 0;
  const barBox = pg.querySelector('.syms .bar-rot');
  // 一维码永远装在 .syms 的第一个 div 里（转置档是 .bar-rot，旧版档是占位 div）；
  // 不这么限定就会在"旧版档没画一维码"时把二维码当成一维码量出 25.4mm 的假数
  const barWrap = pg.querySelector('.syms > div');
  const barSvg = barWrap ? barWrap.querySelector('svg') : null;
  // 叠放档的二维码外面套了一层（要让开一维码端头的静区），旧版档是直接挂子节点
  const qrSvg = pg.querySelector('.syms .qr-wrap > svg') || pg.querySelector('.syms > svg');
  // 短边方向吃掉多宽：转置档量 .bar-rot 的宽；旧版档量占位 div 的高（= 条高 + 静区那一段）
  const barBandMm = barBox ? mm(barBox.offsetWidth) : barWrap ? mm(barWrap.offsetHeight) : null;
  const barLenMm = barSvg ? svgMm(barSvg) : null;
  const qr = svgMm(qrSvg);
  return {
    text: pg.innerText,
    widthMm: mm(pg.offsetWidth),
    heightMm: mm(pg.offsetHeight),
    // 内容宽 = 画布宽 − 2×内边距（clientWidth 含内边距，不减就是把边距也算成可用）
    contentWmm: +(mm(portrait.clientWidth) - 2 * mm(pad)).toFixed(1),
    shortEdgeMm: barBandMm && qr ? +(barBandMm + qr).toFixed(2) : null,
    /**
     * 纸面方向：一维码必须在二维码**上方**。
     * 这一条是 2026-12-22 他实机打出来才发现跑偏的（码跑到了二维码左边）：
     * 画布整体转 90°，所以"叠放"要靠画布横排实现，光量尺寸量不出来。
     * 这里必须用 getBoundingClientRect（要的就是变换之后的纸面位置），别改成 offsetTop。
     */
    // 起笔对齐：二维码的起始边要贴着一维码**第一条黑条**的起始边（不是贴盒子边，
    // 盒子那一头有 2.5mm 静区是空白）。量纸面坐标（变换后的 rect），别量 offsetTop
    // 居中：一维码与二维码在纸长边方向的**中心**要重合（他 2026-12-22 画的草图）。
    // 量变换后的 rect；容器整体转了 90°，所以"长边方向"可能是 rect 的 x 也可能是 y，取大的一侧
    centerOffsetMm: (() => {
      const b = barBox?.getBoundingClientRect();
      const q = qrSvg?.getBoundingClientRect();
      if (!b || !q) return null;
      const alongLen = b.width >= b.height;
      const bc = alongLen ? b.left + b.width / 2 : b.top + b.height / 2;
      const qc = alongLen ? q.left + q.width / 2 : q.top + q.height / 2;
      return +((qc - bc) / (96 / 25.4)).toFixed(2);
    })(),
    barAboveQr: (() => {
      const b = barBox?.getBoundingClientRect();
      const q = qrSvg?.getBoundingClientRect();
      if (!b || !q) return null;
      return b.top + b.height / 2 < q.top + q.height / 2;
    })(),
    // 长边方向量"内容自然长度"，不能量 scrollHeight：内容比画布短时 scrollHeight 恒等于
    // clientHeight，"超没超"永远量不出来（fit.ts 的 contentBox 用的是首尾子元素偏移）
    ...(() => {
      const kids = [...portrait.children];
      const first = kids[0];
      const last = kids[kids.length - 1];
      const natural = first && last ? last.offsetTop + last.offsetHeight - first.offsetTop : 0;
      return {
        overflowsLong: natural > portrait.clientHeight - 2 * pad + 1.5,
        longUsedMm: mm(natural),
        longAvailMm: mm(portrait.clientHeight - 2 * pad),
      };
    })(),
    barcode: barSvg ? { w: barBandMm, h: barLenMm } : null,
    qr: qr == null ? null : { w: qr, h: qr },
    rotated: !!barBox,
  };
};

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
  // 10 位 = 万台库里真实 SN 的形状（联想/惠普都是 10）。
  // **别再退回 6 位**：默认档（完整 SN）就是为了让 10 位也画得出一维码，
  // 用 6 位 SN 测的话，`maxLen` 哪天被改回 6 也照样全绿（2026-12-22 那次就是这么漏的）。
  SN = `LS${Date.now().toString().slice(-5)}${attempt}HQ`; // 恰好 10 位：2 + 5 + 1 + 2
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
  return page.evaluate(MEASURE);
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
console.log(
  `  一维码 ${info.barcode?.w}×${info.barcode?.h}mm（宽=条带、高=长度沿长边）、二维码 ${info.qr?.w}×${info.qr?.h}mm · ` +
    `短边合计 ${info.shortEdgeMm}/${info.contentWmm}mm · 长边用 ${info.longUsedMm}/${info.longAvailMm}mm · 居中差 ${info.centerOffsetMm}mm· 条在码上方 ${String(info.barAboveQr)}`,
);
if (Math.abs(info.widthMm - 100) > 0.6) problems.push(`宽度 ${info.widthMm}mm 不对`);
if (Math.abs(info.heightMm - 30) > 0.6) problems.push(`高度 ${info.heightMm}mm 不对`);
if (!info.barcode) problems.push('10 位 SN 却没画出一维码（默认档的 maxLen 被改回去了？）');
if (!info.qr) problems.push('二维码没画出来');
if (info.shortEdgeMm != null && info.shortEdgeMm > info.contentWmm + 0.2) {
  problems.push(`短边合计 ${info.shortEdgeMm}mm 超出内容宽 ${info.contentWmm}mm（条带 + 二维码装不下）`);
}
if (info.overflowsLong) {
  problems.push(`长边内容 ${info.longUsedMm}mm 超出画布可用 ${info.longAvailMm}mm —— 会被 overflow:hidden 静默裁掉`);
}
if (info.qr && info.qr.w < 15) problems.push(`二维码只有 ${info.qr.w}mm（完整 SN 档应约 18mm，说明条带吃太多）`);
if (info.barAboveQr !== true) problems.push(`纸面上「一维码在二维码上面」没成立（量到 ${String(info.barAboveQr)}）—— 画布转了 90°，码组必须横排才是叠放`);
// 居中判据：两个码的中心差应在 0.6mm 内。容差不取 0 是因为量的是穿过预览 transform
// 缩放之后的 rect，亚毫米级是缩放取整噪声；判据真正抓的是"贴某一头"（偏差会是十几毫米）。
if (info.centerOffsetMm != null && Math.abs(info.centerOffsetMm) > 0.6) {
  problems.push(`二维码与一维码没在长边方向居中（中心差 ${info.centerOffsetMm}mm，应 ≤0.6mm）`);
}
if (!info.rotated) problems.push('默认档没走转置容器（一维码又横回短边上了？）');
if (info.barcode && info.barcode.h < 30) problems.push(`一维码长度只有 ${info.barcode.h}mm，10 位 Code 93 应约 36.75mm`);

// 第二档：切到"旧版（横放）"再走一次入库。这一趟证明两档都活着 ——
// 只测默认档的话，旧档哪天被改坏（比如横放那条分支删了）没人知道。
// **必须开新上下文**：版式是开机时从 localStorage 灌进 label.ts 的，
// 只改 localStorage 不重载的话，页面里跑的还是旧档（第一版就是这么假红/假绿各一半）。
const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 3, locale: 'zh-CN' });
await ctx2.addInitScript(PRINT_STUB);
await ctx2.addInitScript(() => localStorage.setItem('wms.label.template', 'classic'));
const page2 = await ctx2.newPage();
page2.on('pageerror', (e) => errors.push(`旧版档：${e.message}`));
await loginToInbound(page2, inst.base);
const SN2 = `LS${Date.now().toString().slice(-5)}CL`;
await page2.locator('textarea').first().fill(rowOf(SN2));
await page2.waitForTimeout(700);
await page2.getByText('A-01-01', { exact: true }).first().click();
await page2.waitForTimeout(300);
await page2.getByRole('button', { name: '确认入库' }).click();
const label2 = page2.locator('.label-preview').first();
await label2.waitFor({ timeout: 20_000 });
async function readLabel2() {
  return page2.evaluate(MEASURE);
}
const info2 = await readLabel2();
if (!info2) {
  problems.push('旧版档量不到标签预览');
} else {
  const t2 = info2.text.replace(/\s+/g, ' ');
  const hinted = t2.includes('SN长度超出无法生成');
  console.log(
    `  旧版档：一维码 ${info2.barcode && !hinted ? `${info2.barcode.w}×${info2.barcode.h}mm` : '没画（10 位 > 6）'} · ` +
      `二维码 ${info2.qr?.w}mm · 提示行 ${hinted ? '在' : '不在'} · 短边合计 ${info2.shortEdgeMm ?? '-'}mm`,
  );
  // 旧档的语义就是"横放只装得下 6 位"：10 位必须走提示行，且不许顶出纸外
  if (!hinted) problems.push('旧版档遇到 10 位 SN 却没有给出"未生成条码"的提示（横放的几何上限被改坏了？）');
  if (info2.barcode && !hinted) problems.push('旧版档把 10 位 SN 硬塞成一维码了（必然出废码）');
  if (info2.qr && info2.qr.w < 20) problems.push(`旧版档二维码只有 ${info2.qr.w}mm（横放档应把短边整段给二维码，约 25mm）`);
  if (info2.overflowsLong) problems.push(`旧版档长边超出 ${info2.longUsedMm}/${info2.longAvailMm}mm`);
  if (info2.rotated) problems.push('旧版档却走了转置容器（档名没生效？）');
  await label2.screenshot({ path: path.join(OUT, '26-label-classic.png') });
  await ctx2.close();
}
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
