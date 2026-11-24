/**
 * 标签版式自检 + 高清截图。
 *
 * 真的走一次入库（粘贴一行 → 选库位 → 确认），然后把标签预览元素放大截图，
 * 并逐项核对：
 *   - 该有的 8 项都在（入库时间/型号/CPU/显卡/内存固态/SN/入库人/价格）
 *   - 不该有的（库位）没有
 *   - 尺寸确实是 50×30mm
 *   - 条码宽度不超过内容宽度的 96%（不顶纸边）
 *
 * 运行：node scripts/label-shot.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) return n.address;
  }
  return null;
}
const BASE = `http://${lanIp() ?? '127.0.0.1'}`;

const SN = `LBL${Date.now().toString().slice(-8)}`;
const ROW = `2026-11-24\tHP EliteBook 840 G11\ti7-1365U\tRTX 4050\t16+512\t3800\t${SN}\t张三\t\t\t\t客户预留`;

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 3, // 放大截图，看清热敏纸上的细节
  locale: 'zh-CN',
});
await context.addInitScript(() => {
  window.print = () => {
    window.__printed = (window.__printed || 0) + 1;
  };
});

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).waitFor({ timeout: 15000 });

await page.locator('.ant-menu-item', { hasText: '入库' }).first().click();
await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: 10000 });

await page.locator('textarea').first().fill(ROW);
await page.waitForTimeout(700);
await page.getByText('A-01-01', { exact: true }).first().click();
await page.waitForTimeout(300);
await page.getByRole('button', { name: '确认入库' }).click();
await page.getByText(SN, { exact: false }).first().waitFor({ timeout: 15000 });
await page.waitForTimeout(1000);

const label = page.locator('.serial-label-preview').first();
await label.waitFor({ timeout: 10000 });

const info = await page.evaluate(() => {
  const el = document.querySelector('.serial-label-preview');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const svg = el.querySelector('svg');
  const svgRect = svg?.getBoundingClientRect();
  const style = getComputedStyle(el);
  const padPx = (parseFloat(style.paddingLeft) || 0) * 1; // 已受 box-sizing 影响，取内容宽度
  return {
    text: el.innerText,
    widthMm: (r.width / 96) * 25.4,
    heightMm: (r.height / 96) * 25.4,
    barcodeW: svgRect?.width ?? 0,
    barcodeH: svgRect?.height ?? 0,
    contentW: r.width - padPx * 2,
    padPx,
  };
});

const text = info.text.replace(/\s+/g, ' ');
const expect = {
  型号: text.includes('HP EliteBook 840 G11'),
  CPU: text.includes('i7-1365U'),
  显卡: text.includes('RTX 4050'),
  '内存/固态': /16G?\/512G?/.test(text),
  价格: text.includes('3,800'),
  入库时间: /2026-11-24/.test(text),
  入库人: text.includes('张三'),
  SN: text.includes(SN),
};

console.log(`\n标签内容：${text}\n`);
for (const [k, v] of Object.entries(expect)) console.log(`  ${v ? '✓' : '✗'} ${k}`);

const notHaveLocation = !text.includes('A-01-01');
console.log(`  ${notHaveLocation ? '✓' : '✗'} 不含库位（要求去掉）`);

console.log('');
console.log(`  尺寸 ${info.widthMm.toFixed(1)}×${info.heightMm.toFixed(1)} mm（应为 50.0×30.0）`);
console.log(
  `  条码 ${info.barcodeW.toFixed(0)}×${info.barcodeH.toFixed(0)} px，内容宽 ${info.contentW.toFixed(0)} px ` +
    `→ 占 ${((info.barcodeW / info.contentW) * 100).toFixed(0)}%（上限 96%）`,
);

const problems = [];
for (const [k, v] of Object.entries(expect)) if (!v) problems.push(`缺少${k}`);
if (!notHaveLocation) problems.push('仍然印了库位');
if (Math.abs(info.widthMm - 50) > 0.6) problems.push(`宽度 ${info.widthMm.toFixed(1)}mm 不对`);
if (Math.abs(info.heightMm - 30) > 0.6) problems.push(`高度 ${info.heightMm.toFixed(1)}mm 不对`);
if (info.barcodeW > info.contentW * 0.97) problems.push('条码超出安全宽度');
if (errors.length) problems.push(`页面报错：${errors[0]}`);

await label.screenshot({ path: path.join(OUT, '24-label.png') });

// 同时截一张放在页面里的整体效果
await page.screenshot({ path: path.join(OUT, '25-label-page.png') });

await browser.close();

console.log(`\n截图：.artifacts/24-label.png（标签特写）、25-label-page.png`);
if (problems.length) {
  console.log('\n失败：');
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\n标签版式正确。');
}
