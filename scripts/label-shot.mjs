/**
 * 标签版式自检 + 高清截图（出厂纸 `LABEL_SIZE_DEFAULT`，2026-12-25 起 80×30mm）。
 *
 * 先在设置页把纸面三项勾上，再走一次入库（粘贴一行 → 选库位 → 确认），
 * 然后把标签预览元素放大截图，并逐项核对：
 *   - 该有的 9 行都在（型号/CPU/显卡/配置/SN/价格/入库时间/入库人/备注）
 *   - 不该有的（库位）没有
 *   - 尺寸确实是出厂纸尺寸（减去那 0.1mm 的打印盒子收缩）
 *   - 短边方向「一维码条带 + 二维码」相加不超过内容宽，长边方向总长不超出画布（超了会被裁）
 *
 * 运行：node scripts/label-shot.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import { PRINT_STUB, loginToInbound } from './lib/label-flow.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { LABEL_SIZE_DEFAULT } from '../src/shared/label-size.ts';

/** 打印盒子比纸小 0.1mm（防 Chrome 分页），量到的就是它 */
const PAGE_W = +(LABEL_SIZE_DEFAULT.widthMm - 0.1).toFixed(1);
const PAGE_H = +(LABEL_SIZE_DEFAULT.heightMm - 0.1).toFixed(1);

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
  // 一维码装在 .bar-rot 容器里；不限定就会在「没画一维码」时把二维码当成一维码量
  const barSvg = barBox ? barBox.querySelector('svg') : null;
  // 二维码外面套一层 .qr-wrap（自检需要一个稳定锚点，见 build.ts 注释）
  const qrSvg = pg.querySelector('.syms .qr-wrap > svg');
  // 短边方向吃掉多宽 = .bar-rot 容器的宽（**就是条高**：黑条贴内容边，另一侧的间距单独算）
  const barBandMm = barBox ? mm(barBox.offsetWidth) : null;
  const symsEl = pg.querySelector('.syms');
  const barLenMm = barSvg ? svgMm(barSvg) : null;
  const qr = svgMm(qrSvg);
  return {
    // build.ts 挂出来的短边四段（内容宽 / 条带 / 间距 / 槽），用来判「短边有没有白留」
    slotMm: symsEl?.dataset.slot ?? null,
    cwMm: symsEl?.dataset.cw ?? null,
    gapMm: symsEl?.dataset.gap ?? null,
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
    // 尾对齐（2026-12-25 三步版式）：条码钉在纸的远端、二维码被"撑满"摊到同一头，
    // 两者尾巴齐平 = 角落由条码自己填掉，画面不留白。
    // 量变换后的 rect；容器整体转了 90°，所以"长边方向"可能是 rect 的 x 也可能是 y，取大的一侧
    endOffsetMm: (() => {
      const b = barBox?.getBoundingClientRect();
      const q = qrSvg?.getBoundingClientRect();
      if (!b || !q) return null;
      const alongLen = b.width >= b.height;
      return +(((alongLen ? q.right : q.bottom) - (alongLen ? b.right : b.bottom)) / (96 / 25.4)).toFixed(2);
    })(),
    // 只作记录：起笔差 = 条码比二维码长出来的那段（他要的"不对齐"就体现在这里）
    startOffsetMm: (() => {
      const b = barBox?.getBoundingClientRect();
      const q = qrSvg?.getBoundingClientRect();
      if (!b || !q) return null;
      const alongLen = b.width >= b.height;
      return +(((alongLen ? q.left : q.top) - (alongLen ? b.left : b.top)) / (96 / 25.4)).toFixed(2);
    })(),
    /**
     * 文字与**分隔线**都不许压到条码带上（带子是绝对定位插进来的，只有与它相交的元素让宽）。
     * 量**未变换**的画布坐标：X = 纸短边、Y = 纸长边，`offsetTop/offsetLeft` 才是排版用的那套。
     */
    textOnBar: (() => {
      if (!barBox) return [];
      return [...pg.querySelectorAll('.ln, .divider')]
        .filter((e) => e.offsetTop + e.offsetHeight > barBox.offsetTop + 0.75 && pad + e.scrollWidth > barBox.offsetLeft + 0.75)
        .map((e) => e.dataset.key || (e.classList.contains('divider') ? '分隔线' : e.textContent.slice(0, 8)));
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
const early = [];
// 0.2.1 起「纸面印备注」默认就是开的 —— 再点一次等于关掉它，
// 症状是"截图里没有备注行"，看着像版式坏了。所以只点还关着的那两项，并断言第三项本来就开着。
for (const label of ['纸面印价格', '纸面印入库人']) {
  await page.getByRole('switch', { name: label }).click();
}
for (const label of ['纸面印价格', '纸面印入库人', '纸面印备注']) {
  const on = await page.getByRole('switch', { name: label }).getAttribute('aria-checked');
  if (on !== 'true') early.push(`设置页「${label}」没开着（实得 ${String(on)}）`);
}
await page.waitForTimeout(900);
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
const problems = [...early];
for (const [k, v] of Object.entries(expect)) {
  console.log(`  ${v ? '✓' : '✗'} ${k}`);
  if (!v) problems.push(`缺少${k}`);
}
const notHaveLocation = !text.includes('A-01-01');
console.log(`  ${notHaveLocation ? '✓' : '✗'} 不含库位（要求去掉）`);
if (!notHaveLocation) problems.push('仍然印了库位');

console.log('');
console.log(`  尺寸 ${info.widthMm}×${info.heightMm} mm（应为 ${PAGE_W}×${PAGE_H}）`);
console.log(
  `  一维码 ${info.barcode?.w}×${info.barcode?.h}mm（宽=条带、高=长度沿长边）、二维码 ${info.qr?.w}×${info.qr?.h}mm · ` +
    `短边四段 内容${info.cwMm} = 黑条${info.barcode?.w} + 间距${info.gapMm} + 槽${info.slotMm}（二维码占 ${info.qr?.w}）· ` +
    `长边用 ${info.longUsedMm}/${info.longAvailMm}mm · 尾差 ${info.endOffsetMm}mm（起笔差 ${info.startOffsetMm}mm）· 压码行 ${info.textOnBar?.length ?? 0} · 条在码上方 ${String(info.barAboveQr)}`,
);
if (Math.abs(info.widthMm - PAGE_W) > 0.6) problems.push(`宽度 ${info.widthMm}mm 不对（应为 ${PAGE_W}）`);
if (Math.abs(info.heightMm - PAGE_H) > 0.6) problems.push(`高度 ${info.heightMm}mm 不对（应为 ${PAGE_H}）`);
if (!info.barcode) problems.push('10 位 SN 却没画出一维码（默认档的 maxLen 被改回去了？）');
if (!info.qr) problems.push('二维码没画出来');
if (info.shortEdgeMm != null && info.shortEdgeMm > info.contentWmm + 0.2) {
  problems.push(`短边合计 ${info.shortEdgeMm}mm 超出内容宽 ${info.contentWmm}mm（条带 + 二维码装不下）`);
}
if (info.overflowsLong) {
  problems.push(`长边内容 ${info.longUsedMm}mm 超出画布可用 ${info.longAvailMm}mm —— 会被 overflow:hidden 静默裁掉`);
}
if (info.qr && info.qr.w < 15) problems.push(`二维码只有 ${info.qr.w}mm（锁 v6 应 20.5mm，说明条带吃太多）`);
/**
 * **二维码必须正好填满它的槽**（他 2026-12-25："两个码都正好有一边贴在内容区边上，
 * 空间就不浪费了"）。差得多只有两种可能：短边白留，或者模块宽掉了一档 ——
 * 后者这一版实测踩过：槽被算成 20.498 时 `20.498/41/0.125 = 3.9996`，floor 之后
 * 模块宽从 0.5 掉到 0.375，二维码从 20.5 缩成 15.375。
 */
if (info.qr && info.slotMm != null) {
  const slack = +(Number(info.slotMm) - info.qr.w).toFixed(3);
  if (slack > 0.6) problems.push(`二维码只占 ${info.qr.w}mm 但槽有 ${info.slotMm}mm（白留 ${slack}mm，多半是模块宽掉了一档）`);
  if (slack < -0.05) problems.push(`二维码 ${info.qr.w}mm 超出槽 ${info.slotMm}mm（短边被超分）`);
}
if (info.barAboveQr !== true) problems.push(`纸面上「一维码在二维码上面」没成立（量到 ${String(info.barAboveQr)}）—— 画布转了 90°，码组必须横排才是叠放`);
// 尾对齐判据：有余量时两个码都要贴着纸的远端（差 >0.6mm = 角落又空出来了）。
// 内容本来就排满（没余量）时不要求 —— 那时二维码本来就该紧跟文字。
const slackMm = +(info.longAvailMm - info.longUsedMm).toFixed(1);
if (info.endOffsetMm != null && slackMm > 1 && Math.abs(info.endOffsetMm) > 0.6) {
  problems.push(`还有 ${slackMm}mm 余量却没贴着纸的远端对齐（两码尾边差 ${info.endOffsetMm}mm）—— 角落又空了`);
}
if (info.textOnBar?.length) problems.push(`文字压到条码带上了：${info.textOnBar.join('、')}`);
if (!info.rotated) problems.push('默认档没走转置容器（一维码又横回短边上了？）');
if (info.barcode && info.barcode.h < 30) problems.push(`一维码长度只有 ${info.barcode.h}mm，10 位 Code 93 应约 36.75mm`);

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
