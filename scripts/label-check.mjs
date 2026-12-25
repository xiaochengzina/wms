/**
 * 标签打印效果检查（出厂纸 `LABEL_SIZE_DEFAULT`，2026-12-25 起是 80×30mm）。
 *
 * 守住的几件事：
 *   - 一张标签只占一页（多页 = 同一张纸重复打印）
 *   - 纸面行集与设置页三项开关一致（默认只印 6 行，勾了才多）
 *   - 一维码的点宽按**当时量到的预算**现算（2 点优先，塞不进"文字之后"就让文字缩，缩到底仍
 *     不够才降 1 点）；超过 `barcode.maxLen`（30 位）走"提示行"而不是硬画一条扫不出来的码
 *     （2026-12-22 之前这条写的是"短 SN 出码、超 6 位退化"—— 那是横放档的几何上限，
 *     改成转置档后如果还用 6 位 SN 测，maxLen 被改回 6 也照样全绿）
 *   - 二维码恒在，且模块宽锁在 203dpi 栅格上
 *
 * 运行：node scripts/label-check.mjs
 */
import { launchBrowser } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import { cleanupDbUrl } from './lib/db-url.mjs';
import { PRINT_STUB, loginToInbound, inboundRow } from './lib/label-flow.mjs';
import fs from 'node:fs';
import { LABEL_SIZE_DEFAULT } from '../src/shared/label-size.ts';

/** 页面盒子比纸小 0.1mm（防 Chrome 分页），所以量到的是这个数 */
const PAGE_W = +(LABEL_SIZE_DEFAULT.widthMm - 0.1).toFixed(1);
const PAGE_H = +(LABEL_SIZE_DEFAULT.heightMm - 0.1).toFixed(1);
const MM_PX = (mm) => Math.round((mm * 96) / 25.4);
import path from 'node:path';

// 标签版式是渲染出来的结果，必须跑在当前前端代码上：自建临时实例 + 按需重建 dist/web
const inst = await checkTarget({ name: 'label', web: true });
const BASE = inst.base;
const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

const stamp = Date.now().toString(36).toUpperCase().slice(-4);
const SHORT_SN = `L${stamp}7KQ2Z`; // 10 位 = 万台库里真实 SN 的形状：默认档必须画得出一维码
const MID_SN = '425112C325B1020441'; // 18 位 = 他实际最长的真实序列号（2026-12-22 给的）：必须画得出一维码
const EDGE_SN = `L${stamp}7KQ2ZABCDEFGHIJ`; // 20 位 = 2 点（推荐密度）的边界
const DENSE_SN = `L${stamp}7KQ2ZABCDEFGHIJKLMNO`; // 25 位 → 降到 1 点，仍必须画得出
const MAX_SN = `L${stamp}7KQ2ZABCDEFGHIJKLMNOPQRST`; // 30 位 = maxLen 本身，1 点
const LONG_SN = `L${stamp}7KQ2ZABCDEFGHIJKLMNOPQRSTU`; // 31 位 > maxLen：该退化成提示行
// 长度是这几条断言的全部意义：改 stamp 位数或抄错字符串，测试会静默变成"两个都没越界"
if (
  MID_SN.length !== 18 || EDGE_SN.length !== 20 || DENSE_SN.length !== 25
  || MAX_SN.length !== 30 || LONG_SN.length !== 31
) {
  console.error(
    `✗ 自检自己的靶子错了：MID ${MID_SN.length}（应 18）、EDGE ${EDGE_SN.length}（应 20）、`
    + `DENSE ${DENSE_SN.length}（应 25）、MAX ${MAX_SN.length}（应 30）、LONG ${LONG_SN.length}（应 31）`,
  );
  process.exit(1);
}
const MODEL_A = `版式检查型号甲${stamp}`;
const MODEL_B = `版式检查型号乙${stamp}`;
const MODEL_D = `版式检查型号丁${stamp}`;
const MODEL_E = `版式检查型号戊${stamp}`;
// 换纸那一段必须用一个**没入库过**的号：复用 SHORT_SN 会被「序列号已存在」拦下，
// 「确认入库」按钮一直是禁用态 —— 红得像是换纸把界面弄坏了
const SIZE_SN = `S${stamp}ZKQ91`;
const row = (model, sn) =>
  `2026-11-22\t${model}\ti7-1365U\tRTX 4050\t16+512\t3800\t${sn}\t张三\t\t\t\t客户预留`;

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });
await context.addInitScript(PRINT_STUB);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await loginToInbound(page, BASE);

const problems = [];
const check = (ok, msg) => {
  console.log(`  ${ok ? '✓' : '✗'} ${msg}`);
  if (!ok) problems.push(msg);
};

// ---------------------------------------------------------------- ① 默认纸面
console.log('\n① 默认纸面（价格 / 入库人 关着，备注 0.2.1 起默认开）');
const a = await inboundRow(page, row(MODEL_A, SHORT_SN));
console.log(`  标签 ${a?.page.w}×${a?.page.h}mm，行：${a?.lines.map((l) => l.key).join('、')}`);
check(
  a?.page.w === PAGE_W && a?.page.h === PAGE_H,
  `纸张应为 ${LABEL_SIZE_DEFAULT.widthMm}×${LABEL_SIZE_DEFAULT.heightMm}mm（量得 ${a?.page.w}×${a?.page.h}）`,
);
check(
  ['model', 'cpu', 'gpu', 'memory', 'sn', 'date'].every((k) => a?.lines.some((l) => l.key === k)),
  '型号 / CPU / 显卡 / 配置 / SN / 入库时间 六行都要在',
);
check(['price', 'handler'].every((k) => (a?.skipped || '').includes(k)), '价格 / 入库人 默认关 → 不进版式');
check(!(a?.skipped || '').includes('remark'), '备注默认开（0.2.1 改的：掉漆/磕碰这类信息收货时必须看见）');
check(a?.lines.some((l) => l.key === 'remark'), '默认那张标签上就该带着备注行');
check(!!a?.barcode, `${SHORT_SN.length} 位 SN（${SHORT_SN}）应画出一维码`);
check(!!a?.qr, '二维码恒在');
check(!a?.lines.some((l) => l.cut), '内容不该被截断（fit 会先缩字号）');
check(!a?.warn, `无告警（实得「${a?.warn}」）`);

// ---------------------------------------------------------------- ② 勾上开关再补打
// 走真实界面（系统设置 → 纸面内容与入库习惯）。0.2.1 起这些开关**写服务器**且是异步的，
// 所以点完要等状态真的翻过去（`aria-checked`），否则补打时读到的还是旧值——
// 那会红成"设置没生效"，而实际是测试抢跑。
console.log('\n② 在设置页打开价格 / 入库人（备注默认已开）→ 单据中心补打');
await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
await page.getByRole('tab', { name: /标签打印/ }).click();
for (const label of ['纸面印价格', '纸面印入库人']) {
  await page.getByRole('switch', { name: label }).click();
}
for (const label of ['纸面印价格', '纸面印入库人', '纸面印备注']) {
  const sw = page.getByRole('switch', { name: label });
  const on = await sw.getAttribute('aria-checked');
  check(on === 'true', `设置页里「${label}」应当是开着的（实得 ${String(on)}）`);
}
await page.waitForTimeout(900);
await page.locator('.ant-menu-item', { hasText: '单据中心' }).first().click();
await page.getByPlaceholder('扫码枪扫一下，或输入 / 粘贴序列号').fill(SHORT_SN);
await page.getByRole('button', { name: '查履历' }).click();
const beforeReprint = await page.evaluate(() => window.__printed ?? 0);
await page.getByRole('button', { name: '打印这张标签' }).waitFor({ timeout: 45_000 });
await page.getByRole('button', { name: '打印这张标签' }).click();
await page.waitForFunction((n) => (window.__printed ?? 0) > n, beforeReprint, { timeout: 45_000 }).catch(() => {});
const b = await page.evaluate(() => window.__snap);
console.log(`  行：${b?.lines.map((l) => l.key).join('、')}`);
check(
  ['price', 'handler', 'remark'].every((k) => b?.lines.some((l) => l.key === k)),
  '勾上之后价格 / 入库人 / 备注 三行进版式',
);
check(b?.lines.some((l) => l.key === 'price' && l.text.includes('¥3,800')), '价格行用界面的金额口径（¥3,800）');
check(!b?.lines.some((l) => l.cut), `九行仍然放得下（${LABEL_SIZE_DEFAULT.widthMm}×${LABEL_SIZE_DEFAULT.heightMm} 纸）`);

// ---------------------------------------------------------------- ③ 长 SN：20 位仍画得出、21 位才退化
console.log('\n③ 点宽按当时量到的预算现算（判据见 checkDensity），只有超过 maxLen 的 31 位才退化成提示行');
// 上一步跳去了设置页与单据中心，回到入库页再走一次粘贴入库
await page.locator('.ant-menu-item', { hasText: '收货入库' }).first().click();
await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: 45_000 });
const mid = await inboundRow(page, row(MODEL_B, MID_SN));
console.log(`  ${MID_SN.length} 位：行 ${mid?.lines?.map((l) => l.key).join('、')}；一维码 ${mid?.barcode ? '画了' : '没画'}；warn ${mid?.warn || '(无)'}`);
check(!!mid?.barcode, `${MID_SN.length} 位 SN（他实际最长）应画得出一维码，实际没画`);
check(!mid?.lines?.some((l) => l.cut), `${MID_SN.length} 位时没有任何一行被截断（截断说明文字栈给条码让路让过头）`);
const edge = await inboundRow(page, row(MODEL_A, EDGE_SN));
check(!!edge?.barcode, `${EDGE_SN.length} 位（上限本身）应画得出一维码，实际没画`);
check(!(edge?.overflows ?? false), `${EDGE_SN.length} 位的内容顶出纸外了（长边预算算错）`);
console.log(`  20 位时最小字号 ${Math.min(...(edge?.lines ?? []).map((l) => parseFloat(l.pt) || 99)).toFixed(2)}pt（热敏纸下限约 5pt），条码长 ${Math.max(edge?.barBand?.w ?? 0, edge?.barBand?.h ?? 0)}mm`);
check(!edge?.lines?.some((l) => l.cut), `${EDGE_SN.length} 位时出现了被截断的行：${(edge?.lines ?? []).filter((l) => l.cut).map((l) => l.key).join('、')}`);
check(!mid?.lines?.some((l) => l.key === '条码'), '画出了一维码就不该再有"未生成条码"那一行');
check(!!mid?.qr, '18 位时二维码仍然在');
check(!(mid?.overflows ?? false), '18 位的内容不许顶出纸外（长边溢出说明预算算错）');
/**
 * 点宽的判据 = `label-print/build.ts` 那条规则的另一种写法，**不写死"几位该几点"**
 * （写死的数字换一种纸、换一行文案就假红）。规则：条码带钉在纸的远端，长度上限 =
 * 整条长边 − 至少留给通宽文字的那段（`budgetMm` 就是当时量到的这个上限）；
 * 2 点塞得进就给 2 点，否则 1 点，都不行就不许画。
 *
 * 用占宽验码制，不去读 SVG 结构：Code 128 的 n 位 = (11n+35) 模块，2 点 = ×0.25 + 首端静区 2.5mm、
 * 1 点 = ×0.125 + 首端静区 1.25mm（末端静区已取消）；Code 93 同位数只有 9n+46 模块，差得远，一验就露。
 */
const lenOf = (snap) => Math.max(snap?.barBand?.w ?? 0, snap?.barBand?.h ?? 0);
// 末端静区已取消（黑条要贴到纸边与二维码对齐），所以只加一份静区
const wantWidth = (n, dots) => +(((11 * n + 35) * dots * 0.125) + Math.max(10 * dots * 0.125, 0.875)).toFixed(2);
const checkDensity = (snap, len) => {
  const w2 = wantWidth(len, 2);
  const w1 = wantWidth(len, 1);
  const want = w2 <= snap.budgetMm ? 2 : w1 <= snap.budgetMm ? 1 : 0;
  check(
    snap.dots === want,
    `${len} 位在上限 ${snap.budgetMm}mm（文字 ${snap.textMm}mm）里应给 ${want} 点，实得 ${snap.dots} 点：2 点要 ${w2}mm、1 点要 ${w1}mm`,
  );
  check(!!snap.barcode === want > 0, `${len} 位：${want > 0 ? '必须画得出一维码' : '不该硬画一条扫不出来的码'}`);
  if (want) {
    check(
      Math.abs(lenOf(snap) - wantWidth(len, want)) <= 0.8,
      `${len} 位的条码长 ${lenOf(snap)}mm，${want} 点应为 ${wantWidth(len, want)}mm`,
    );
  }
  /**
   * 条码带钉在纸远端那一条，**与它相交的文字行必须已经让宽** —— 压上去就是印出一坨糊的。
   * 这条判据抓的是"让宽迭代没收敛 / 让宽算错了可用宽度"，屏幕上看不出来，只有量矩形才知道。
   */
  const rects = snap.lineRects ?? [];
  if (snap.barRect) {
    const hit = rects.filter((l) => l.top + l.h > snap.barRect.top && l.w > snap.barRect.left + 0.3);
    check(
      hit.length === 0,
      `${len} 位：${hit.length} 行文字压到条码带上（${hit.map((h) => `${h.key} 宽 ${h.w}mm > 带边 ${snap.barRect.left}mm`).join('、')}）`,
    );
    const over = rects.filter((l) => l.avail && l.w > Number(l.avail) + 0.3);
    check(over.length === 0, `${len} 位：让宽的行仍超出可用宽 ${over.map((o) => `${o.key} ${o.w}>${o.avail}`).join('、')}`);
  }
};
const dense = await inboundRow(page, row(MODEL_B, DENSE_SN));
const maxed = await inboundRow(page, row(MODEL_A, MAX_SN));
checkDensity(mid, MID_SN.length);
checkDensity(edge, EDGE_SN.length);
checkDensity(dense, DENSE_SN.length);
checkDensity(maxed, MAX_SN.length);
/**
 * 二维码尺寸分两档判，别并成一句（并成"全部恒定"会把下面那档合法的缩小报成缺陷）：
 * - **真实形状（≤25 位）必须恒定 20.5mm** —— 锁 `LABEL.qr.fixedVersion` = v6（41 模块 × 0.5mm），
 *   而且正好等于槽宽（短边 25.9 = 黑条 3.5 + 间距 1.9 + 槽 20.5）。
 *   这一条抓的是"有人把版本循环改回从 v1 起找最小"：那种退化每张都能扫出来、肉眼也看不出问题。
 * - 载荷大到锁的那一版装不下（>32 位的 SN）时**允许缩小**，但仍要落在 15~20.6mm：
 *   低于 15 是手机扫不动，高于槽宽是短边装不下。
 */
const qrOf = (snap) => snap?.qr?.w;
const qrReal = [a, mid, edge, dense].map(qrOf);
check(qrReal.every((v) => typeof v === 'number'), `四张都得有二维码，实得 ${qrReal.filter((v) => typeof v === 'number').length} 张有`);
/**
 * 黑条的**末端静区必须为 0**（贴到纸边、与二维码同一条线），首端静区必须还在
 * （那一头挨着文字，也是激光进枪的一侧）。他 2026-12-25 在真机 PDF 上看到的正是
 * "末端还留 2.5mm → 黑条比二维码短一截"，而量盒子边长量不出这件事（盒子是贴边的）。
 */
for (const [tag, snap] of [['10 位', a], ['18 位', mid], ['30 位', maxed]]) {
  const q = snap?.barQuietMm;
  check(!!q, `${tag}：读不到黑条两端的静区`);
  if (q) {
    check(q.end <= 0.01, `${tag}：黑条末端还留 ${q.end}mm 静区（应贴到纸边，与二维码对齐）`);
    check(q.start >= 1.2, `${tag}：黑条首端静区只剩 ${q.start}mm（文字那一头要留够）`);
  }
}
check(
  qrReal.every((v) => Math.abs(v - 20.5) <= 0.3),
  `≤25 位的二维码必须恒定 20.5mm（锁 v6 = 41 模块 × 0.5mm），实得 ${qrReal.join(' / ')}`,
);
const qrMax = qrOf(maxed);
check(
  typeof qrMax === 'number' && qrMax >= 15 && qrMax <= 20.6,
  `载荷超出锁的那一版时二维码可以缩小但仍要能用，实得 ${qrMax}mm（应在 15~20.6 之间）`,
);
check(!(maxed?.overflows ?? false), `${MAX_SN.length} 位的内容顶出纸外了`);
check(!maxed?.lines?.some((l) => l.cut), `${MAX_SN.length} 位时出现了被截断的行：${(maxed?.lines ?? []).filter((l) => l.cut).map((l) => l.key).join('、')}`);

const c = await inboundRow(page, row(MODEL_B, LONG_SN));
console.log(`  ${LONG_SN.length} 位：一维码 ${c?.barcode ? '画了' : '没画'}；warn ${c?.warn || '(无)'}`);
check(!c?.barcode, `超过上限的 ${LONG_SN.length} 位 SN 不该硬画一条扫不出来的码`);
check(!!c?.qr, '二维码仍然在');
check(
  !!c?.lines.some((l) => l.key === '条码' && l.text === 'SN长度超出无法生成'),
  '原位置要有「SN长度超出无法生成」这一行，不能静默少一块',
);
check(/未生成条码/.test(c?.warn ?? ''), '退化原因要留在 dataset 上（自检与排查都靠它）');

// ---------------------------------------------------------------- ④ 真实页数
// 队列印完就清空 #print-root，此刻它是空的；把刚才那张原样放回去再生成 PDF，
// 量到的才是"真会出纸的那一张"的页数（直接 pdf() 会得到一张空白页 = 假绿）。
await page.evaluate((html) => {
  const root = document.getElementById('print-root');
  if (root) root.innerHTML = html;
}, b.html);
await page.emulateMedia({ media: 'print' });
await page.setViewportSize({ width: MM_PX(LABEL_SIZE_DEFAULT.widthMm), height: MM_PX(LABEL_SIZE_DEFAULT.heightMm) }); // 出厂纸 @96dpi
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(OUT, '13-label-printed.png') });
const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
// MediaBox 是 PDF 自己的页面尺寸（pt，1pt = 1/72in），它才是"驱动里会看到多大的纸"
const media = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(pdf.toString('latin1'));
const ptToMm = (v) => +((Number(v) * 25.4) / 72).toFixed(1);
console.log(`\n④ 打印页数: ${pages}，PDF 纸张 ${media ? `${ptToMm(media[1])}×${ptToMm(media[2])}mm` : '(读不到)'}`);
check(pages === 1, `单张标签必须只占一页（实得 ${pages} 页）`);
check(
  media && Math.abs(ptToMm(media[1]) - LABEL_SIZE_DEFAULT.widthMm) < 0.6
    && Math.abs(ptToMm(media[2]) - LABEL_SIZE_DEFAULT.heightMm) < 0.6,
  `PDF 纸张应为 ${LABEL_SIZE_DEFAULT.widthMm}×${LABEL_SIZE_DEFAULT.heightMm}mm（实得 ${media ? `${ptToMm(media[1])}×${ptToMm(media[2])}` : '读不到'}）`,
);
await page.evaluate(() => {
  const root = document.getElementById('print-root');
  if (root) root.innerHTML = '';
});
await page.emulateMedia({ media: 'screen' });
await page.setViewportSize({ width: 1600, height: 900 });
await page.screenshot({ path: path.join(OUT, '12-label-preview.png') });

// ---------------------------------------------------------------- ⑤ 换纸张尺寸（设置页那两个数）
console.log('\n⑤ 标签纸尺寸可以在设置页改，改完版式要真的跟着走');
const setSize = async (w, h) => page.evaluate(async (v) => {
  const r = await fetch('/api/system/ui-settings', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ labelWidthMm: v.w, labelHeightMm: v.h }),
  });
  return { status: r.status, body: await r.text() };
}, { w, h });

// 长边 ≤ 短边：版式里"一维码沿长边排"这个前提不成立，服务端必须拒
const bad = await setSize(50, 60); // 长边小于短边：与默认值无关的一条规则
check(bad.status === 400 && /长边/.test(bad.body), `长边小于短边应被拒（实际 ${bad.status}：${bad.body.slice(0, 70)}）`);
// 越界（短边 8mm 装不下"条带 + 二维码"并排）
const tiny = await setSize(LABEL_SIZE_DEFAULT.widthMm, 8);
check(tiny.status === 400, `短边低于 15mm 应被拒（实际 ${tiny.status}）`);

const okSet = await setSize(80, 40);
check(okSet.status === 200, `改成 80×40 应成功（实际 ${okSet.status}：${okSet.body.slice(0, 70)}）`);
// 已经登录着，不能再走 loginToInbound（它等的是登录表单）。
// 刷新一次让应用重新 mount → `hydrateUiSettings` 会带着新尺寸回来，
// 这一步验的正是"改了设置之后，正在打印的那台机器不需要重登也能生效"。
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await page.goto(`${BASE}/inbound`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
const small = await inboundRow(page, row(MODEL_D, SIZE_SN));
console.log(`  换纸后标签 ${small?.page.w}×${small?.page.h}mm，行：${small?.lines.map((l) => l.key).join('、')}`);
// 量到的是 mm 的近似值（浏览器按 96dpi 换算），允许 ±0.5mm
check(Math.abs((small?.page.w ?? 0) - 79.9) < 0.6 && Math.abs((small?.page.h ?? 0) - 39.9) < 0.6,
  `纸张应跟着变成 80×40mm（量得 ${small?.page.w}×${small?.page.h}）`);
check(!!small?.barcode || !!small?.barText, '换纸后一维码这一格不能凭空消失（画不出也要有提示行）');
check(!!small?.qr, '换纸后二维码仍在（自适应只缩字号，不该把码挤掉）');
check(['model', 'cpu', 'gpu', 'memory', 'sn', 'date'].every((k) => small?.lines.some((l) => l.key === k)),
  '换纸后六行基本内容都还在');

// 复原：后面的清理与别的自检都按默认纸跑
await setSize(LABEL_SIZE_DEFAULT.widthMm, LABEL_SIZE_DEFAULT.heightMm);

/**
 * ⑥ 第二张模板：设置里关掉「纸面印条形码」→ 不画一维码，二维码独享整条短边。
 * 他 2026-12-25 要的就是这一档（"这个模板是没有条形码的，二维码独享内容区（30−2个安全间距）"）。
 */
console.log('\n⑥ 仅二维码那一档（关掉一维码开关）');
const setBarcode = async (on) => page.evaluate(async (v) => {
  const r = await fetch('/api/system/ui-settings', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ labelBarcode: v }),
  });
  return { status: r.status, body: await r.text() };
}, on);
const barOff = await setBarcode(false);
check(barOff.status === 200 && /"labelBarcode":false/.test(barOff.body),
  `关掉一维码应成功并回显（实际 ${barOff.status}：${barOff.body.slice(0, 70)}）`);
// 与换纸那一档同理：正在开的页面要重新 mount 才会重新 hydrate 设置
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await page.goto(`${BASE}/inbound`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
const QRONLY_SN = `R${stamp}ZKQ92`;
const qrOnly = await inboundRow(page, row(MODEL_E, QRONLY_SN));
console.log(`  仅二维码档：一维码 ${qrOnly?.barcode ? '画了' : '没画'}、二维码 ${qrOnly?.qr?.w}mm、`
  + `短边 内容${qrOnly?.cwMm}/槽${qrOnly?.slotMm}`);
check(!qrOnly?.barcode && !qrOnly?.barRect, '关掉开关后一维码这一格必须整个不存在（不是画一条短的）');
check(/条码/.test(qrOnly?.skipped ?? ''), '原因要记在 skipped 上（"用户关的"与"几何算不出来"是两回事）');
check(!!qrOnly?.qr, '二维码仍在');
// 内容宽 25.9 → v6 的 41 模块 × 0.625mm = 25.625（模块宽自动放大一档，正是"小了就扩大"）
check(
  (qrOnly?.qr?.w ?? 0) >= 25.4 && (qrOnly?.qr?.w ?? 0) <= 25.9,
  `二维码要独享整条短边（25.4~25.9mm），实得 ${qrOnly?.qr?.w}mm`,
);
check(qrOnly?.slotMm === undefined || Math.abs(qrOnly.slotMm - qrOnly.cwMm) < 0.05,
  `无条码时槽应等于内容宽（${qrOnly?.cwMm}），实得 ${qrOnly?.slotMm}`);
check(!(qrOnly?.overflows ?? false), '仅二维码档的内容顶出纸外了');
check(
  ['model', 'cpu', 'gpu', 'memory', 'sn', 'date'].every((k) => qrOnly?.lines.some((l) => l.key === k)),
  '仅二维码档的六行基本内容都还在',
);
// 复原：默认档（带一维码）才是发布出去的那张
await setBarcode(true);

check(errors.length === 0, `页面无脚本异常（实得 ${errors[0] ?? '无'}）`);
await browser.close();

// ---------------------------------------------------------------- 清理
const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: '123456' }),
});
const cookie = login.headers.getSetCookie().find((c) => c.startsWith('wms_sid='))?.split(';')[0];
for (const sn of [SHORT_SN, LONG_SN]) {
  const serials = await fetch(`${BASE}/api/stock/serials?q=${encodeURIComponent(sn)}`, { headers: { Cookie: cookie } }).then((r) => r.json());
  const hit = (serials.items ?? []).find((x) => x.sn === sn);
  const orderNo = hit?.inboundOrderNo;
  if (!orderNo) continue;
  const list = await fetch(`${BASE}/api/inbound?q=${encodeURIComponent(orderNo)}`, { headers: { Cookie: cookie } }).then((r) => r.json());
  const target = (list.items ?? []).find((o) => o.orderNo === orderNo);
  if (target) {
    await fetch(`${BASE}/api/inbound/${target.id}/cancel`, { method: 'POST', headers: { Cookie: cookie } });
    console.log(`  已撤销测试单据 ${orderNo}`);
  }
}

const { PrismaClient } = await import('@prisma/client');
// 同 ui-check：清理段跟着本次实跑的库走，不能钉死在默认库
process.env.DATABASE_URL = cleanupDbUrl();
const prisma = new PrismaClient();
for (const name of [MODEL_A, MODEL_B, MODEL_D, MODEL_E]) {
  const stale = await prisma.product.findMany({ where: { name: { startsWith: name } } });
  for (const p of stale) {
    const used = await prisma.serialItem.count({ where: { productId: p.id } });
    if (used > 0) continue;
    // 撤销单据后流水仍引用商品，必须一起清掉，否则外键报错
    await prisma.stockLedger.deleteMany({ where: { productId: p.id } });
    await prisma.stockBalance.deleteMany({ where: { productId: p.id } });
    await prisma.outboundLine.deleteMany({ where: { productId: p.id } });
    await prisma.inboundLine.deleteMany({ where: { productId: p.id } });
    await prisma.product.delete({ where: { id: p.id } });
  }
  console.log(`  已清理测试型号 ${stale.length} 个`);
}
await prisma.$disconnect();
await inst.stop();

console.log('');
if (problems.length) {
  for (const p of problems) console.log(`✗ ${p}`);
  process.exitCode = 1;
} else {
  console.log('✓ 标签版式与打印链路正确');
}
