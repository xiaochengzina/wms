/**
 * 标签打印效果检查。
 * 用浏览器的 print 媒体模拟，把视口设成 50×30mm 对应的像素，
 * 截图即为"真正打出来"的样子（不用接打印机）。
 *
 * 运行：node scripts/label-check.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupDbUrl } from './lib/db-url.mjs';

// 标签版式是渲染出来的结果，必须跑在当前前端代码上：自建临时实例 + 按需重建 dist/web
const inst = await checkTarget({ name: 'label', web: true });
const BASE = inst.base;
const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

const stamp = Date.now().toString(36).toUpperCase().slice(-4);
// 用真实长度的 SN（联想/戴尔的机器一般是 8~12 位）验证条码密度
const SN = `PF${stamp}${Math.random().toString(36).toUpperCase().slice(2, 6)}`;
const MODEL = `ThinkPad X1 Carbon Gen 12 标签测试`;

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });

// 拦截 window.print，否则无头浏览器会卡在打印对话框
await context.addInitScript(() => {
  window.print = () => {
    window.__printed = (window.__printed || 0) + 1;
  };
});

const page = await context.newPage();
page.on('pageerror', (e) => console.log('  ! 页面异常:', e.message));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });

await page.locator('.ant-menu-item', { hasText: '入库' }).first().click();
await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });

const row = `2026-11-22\t${MODEL}\ti7-1365U\t\t32+1T\t8999\t${SN}\t张三\t\t\t\t标签测试`;
await page.locator('textarea').first().fill(row);
await page.waitForTimeout(500);
await page.getByText('A-01-01', { exact: true }).first().click();
await page.getByRole('button', { name: '确认入库' }).click();
await page.getByText(/已入库 · 单据/).first().waitFor({ timeout: WAIT });
await page.waitForTimeout(900);

const printed = await page.evaluate(() => window.__printed ?? 0);
console.log(`  window.print 被调用 ${printed} 次（自动打印）`);

await page.screenshot({ path: path.join(OUT, '12-label-preview.png') });

// 关键一步：模拟打印媒体，视口设成 50mm × 30mm（96dpi 下 1mm = 3.7795px）
const MM = 3.7795275591;
await page.emulateMedia({ media: 'print' });
await page.setViewportSize({ width: Math.round(50 * MM), height: Math.round(30 * MM) });
await page.waitForTimeout(500);
await page.screenshot({ path: path.join(OUT, '13-label-printed.png') });

// 数一下实际会打出几页（必须是 1 页，否则就是重复打印）
const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
console.log('  打印页数:', pages);
if (pages !== 1) {
  console.log('  ✗ 页数不为 1，标签会被重复打印');
  process.exitCode = 1;
}

// 量一下实际尺寸与可见元素
const metrics = await page.evaluate(() => {
  // 打印用的标签在 #print-root 里；页面上那张预览此时是 display:none，不要量它
  const el = document.querySelector('#print-root .serial-label') ?? document.querySelector('.serial-label');
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  return {
    found: true,
    width: Math.round((r.width / 3.7795275591) * 10) / 10,
    height: Math.round((r.height / 3.7795275591) * 10) / 10,
    left: Math.round(r.left),
    top: Math.round(r.top),
    inPrintRoot: !!document.querySelector('#print-root .serial-label'),
    barcode: !!el.querySelector('svg'),
  };
});
console.log('  标签尺寸:', `${metrics.width}mm × ${metrics.height}mm`);
console.log('  位置:', `left=${metrics.left}px top=${metrics.top}px`);
console.log('  在打印容器内:', metrics.inPrintRoot);
console.log('  条码已生成:', metrics.barcode);

await browser.close();

// 清理测试数据
const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: '123456' }),
});
const cookie = login.headers.getSetCookie().find((c) => c.startsWith('wms_sid='))?.split(';')[0];
const serials = await fetch(`${BASE}/api/stock/serials?q=${encodeURIComponent(SN)}`, { headers: { Cookie: cookie } }).then((r) => r.json());
const orderNo = serials.items?.[0]?.inboundOrderNo;
if (orderNo) {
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
const stale = await prisma.product.findMany({ where: { name: { startsWith: MODEL } } });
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
await prisma.$disconnect();
await inst.stop();
