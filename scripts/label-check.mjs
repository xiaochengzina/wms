/**
 * 标签打印效果检查（100×30mm 版式）。
 *
 * 守住的几件事：
 *   - 一张标签只占一页（多页 = 同一张纸重复打印）
 *   - 纸面行集与设置页三项开关一致（默认只印 6 行，勾了才多）
 *   - 完整 SN（10 位，真实形状）出一维码；超过 12 位的 SN 走"提示行"而不是硬画一条扫不出来的码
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
import path from 'node:path';

// 标签版式是渲染出来的结果，必须跑在当前前端代码上：自建临时实例 + 按需重建 dist/web
const inst = await checkTarget({ name: 'label', web: true });
const BASE = inst.base;
const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

const stamp = Date.now().toString(36).toUpperCase().slice(-4);
const SHORT_SN = `L${stamp}7KQ2Z`; // 10 位 = 万台库里真实 SN 的形状：默认档必须画得出一维码
const MID_SN = `L${stamp}7KQ2ZABCDEFG`; // 17 位 = 叠放档 Code 128 的几何上限：必须画得出一维码
const LONG_SN = `L${stamp}7KQ2ZABCDEFGH`; // 18 位 > maxLen 17：该退化成提示行
// 长度是这两条断言的全部意义：改 stamp 位数或抄错字符串，测试会静默变成"两个都没越界"
if (MID_SN.length !== 17 || LONG_SN.length !== 18) {
  console.error(`✗ 自检自己的靶子错了：MID_SN ${MID_SN.length} 位（应 17）、LONG_SN ${LONG_SN.length} 位（应 18）`);
  process.exit(1);
}
const MODEL_A = `版式检查型号甲${stamp}`;
const MODEL_B = `版式检查型号乙${stamp}`;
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

// ---------------------------------------------------------------- ① 默认纸面（三项关）
console.log('\n① 默认纸面（价格 / 入库人 / 备注 都关着）');
const a = await inboundRow(page, row(MODEL_A, SHORT_SN));
console.log(`  标签 ${a?.page.w}×${a?.page.h}mm，行：${a?.lines.map((l) => l.key).join('、')}`);
check(a?.page.w === 99.9 && a?.page.h === 29.9, `纸张应为 100×30mm（量得 ${a?.page.w}×${a?.page.h}）`);
check(
  ['model', 'cpu', 'gpu', 'memory', 'sn', 'date'].every((k) => a?.lines.some((l) => l.key === k)),
  '型号 / CPU / 显卡 / 配置 / SN / 入库时间 六行都要在',
);
check(['price', 'handler', 'remark'].every((k) => (a?.skipped || '').includes(k)), '三项开关关着 → 三行都不进版式');
check(!!a?.barcode, `${SHORT_SN.length} 位 SN（${SHORT_SN}）应画出一维码`);
check(!!a?.qr, '二维码恒在');
check(!a?.lines.some((l) => l.cut), '内容不该被截断（fit 会先缩字号）');
check(!a?.warn, `无告警（实得「${a?.warn}」）`);

// ---------------------------------------------------------------- ② 勾上三项再补打
// 走真实界面（系统设置 → 标签打印），而不是直接写 localStorage：
// 偏好存在这台浏览器里，换页之后还得生效，这条也要一起验。
console.log('\n② 在设置页打开三项开关 → 单据中心补打');
await page.locator('.ant-menu-item', { hasText: '系统设置' }).first().click();
await page.getByRole('tab', { name: /标签打印/ }).click();
for (const label of ['纸面印价格', '纸面印入库人', '纸面印备注']) {
  await page.getByRole('switch', { name: label }).click();
}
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
check(!b?.lines.some((l) => l.cut), '九行仍然放得下（100×30 纸）');

// ---------------------------------------------------------------- ③ 长 SN：20 位仍画得出、21 位才退化
console.log('\n③ 17 位仍然画得出、18 位才退化（Code 128 的几何上限）');
// 上一步跳去了设置页与单据中心，回到入库页再走一次粘贴入库
await page.locator('.ant-menu-item', { hasText: '收货入库' }).first().click();
await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: 45_000 });
const mid = await inboundRow(page, row(MODEL_B, MID_SN));
console.log(`  ${MID_SN.length} 位：行 ${mid?.lines?.map((l) => l.key).join('、')}；一维码 ${mid?.barcode ? '画了' : '没画'}；warn ${mid?.warn || '(无)'}`);
check(!!mid?.barcode, `${MID_SN.length} 位 SN（几何上限内）应画得出一维码，实际没画`);
check(!mid?.lines?.some((l) => l.key === '条码'), '画出了一维码就不该再有"未生成条码"那一行');
check(!!mid?.qr, '17 位时二维码仍然在');
check(!(mid?.overflows ?? false), '17 位的内容不许顶出纸外（长边溢出说明预算算错）');
/**
 * 码制确实在用 Code 128 —— 用占宽验，不去读 SVG 结构：
 * 128B 是 11×位数 + 35 模块，93 是 9×位数 + 46；2 点模块宽 + 两端静区 2.5mm 下
 * 17 位分别是 60.5mm 与 54.75mm，差 5.75mm，足够区分。
 */
const want128 = +(((11 * MID_SN.length + 35) * 0.25) + 5).toFixed(2);
// 打印容器整体转了 90°，getBoundingClientRect 给的是轴对齐外接框 → 长度落在 w 还是 h
// 取决于旋转方向，所以取两者里大的那个
const barLen = Math.max(mid?.barBand?.w ?? 0, mid?.barBand?.h ?? 0);
check(
  barLen > 0 && Math.abs(barLen - want128) <= 0.6,
  `一维码长度 ${barLen}mm，Code 128 的 17 位应为 ${want128}mm（Code 93 会是 54.75mm）`,
);

const c = await inboundRow(page, row(MODEL_A, LONG_SN));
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
await page.setViewportSize({ width: 378, height: 113 }); // 100×30mm @96dpi
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(OUT, '13-label-printed.png') });
const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
// MediaBox 是 PDF 自己的页面尺寸（pt，1pt = 1/72in），它才是"驱动里会看到多大的纸"
const media = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(pdf.toString('latin1'));
const ptToMm = (v) => +((Number(v) * 25.4) / 72).toFixed(1);
console.log(`\n④ 打印页数: ${pages}，PDF 纸张 ${media ? `${ptToMm(media[1])}×${ptToMm(media[2])}mm` : '(读不到)'}`);
check(pages === 1, `单张标签必须只占一页（实得 ${pages} 页）`);
check(media && Math.abs(ptToMm(media[1]) - 100) < 0.6 && Math.abs(ptToMm(media[2]) - 30) < 0.6,
  `PDF 纸张应为 100×30mm（实得 ${media ? `${ptToMm(media[1])}×${ptToMm(media[2])}` : '读不到'}）`);
await page.evaluate(() => {
  const root = document.getElementById('print-root');
  if (root) root.innerHTML = '';
});
await page.emulateMedia({ media: 'screen' });
await page.setViewportSize({ width: 1600, height: 900 });
await page.screenshot({ path: path.join(OUT, '12-label-preview.png') });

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
for (const name of [MODEL_A, MODEL_B]) {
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
