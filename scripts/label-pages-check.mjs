/**
 * 检查打印时到底会出几页。
 * 用 Chromium 生成 PDF 并数页数 —— 页数 > 1 就说明标签会在每一页重复打印。
 *
 * 运行：node scripts/label-pages-check.mjs
 */
import { chromium } from 'playwright-core';

const BASE = process.env.WMS_URL ?? 'http://127.0.0.1:8080';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });
await context.addInitScript(() => {
  window.print = () => {
    window.__printed = (window.__printed || 0) + 1;
  };
});

const page = await context.newPage();
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).waitFor({ timeout: 15000 });

// 进库位管理，点第一台机器的补打按钮
await page.locator('.ant-menu-item', { hasText: '库位管理' }).first().click();
await page.getByText('库位分布').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(1200);

await page.locator('.ant-table-row').first().locator('button:has(.anticon-printer)').click();
await page.waitForTimeout(800);

const printed = await page.evaluate(() => window.__printed ?? 0);
console.log(`window.print 调用次数: ${printed}`);

// 按打印媒体生成 PDF（preferCSSPageSize 让 @page 的 50×30mm 生效）
await page.emulateMedia({ media: 'print' });
const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });

const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
const labelCount = (pdf.toString('latin1').match(/\/Subtype\s*\/Form/g) ?? []).length;

console.log(`打印页数: ${pages}`);
console.log(`PDF 大小: ${(pdf.length / 1024).toFixed(1)} KB`);

await browser.close();

if (pages <= 1) {
  console.log('\n✓ 只打一页，正常');
} else {
  console.log(`\n✗ 会打出 ${pages} 页 —— 标签被重复打印了 ${pages} 次`);
  process.exitCode = 1;
}
