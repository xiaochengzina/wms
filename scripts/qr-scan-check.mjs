/**
 * 端到端识别测试：用一段"12 个不同二维码轮流出现"的假摄像头视频，
 * 验证 相机 → 裁剪解码 → 回调 → 弹窗列表 这条链路真的能连续认出 12 个。
 *
 * 顺带覆盖"列表不只显示 6 个"这个回归点。
 *
 * 运行：node scripts/qr-scan-check.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget } from './lib/instance.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const OUT = path.resolve('.artifacts');
const VIDEO = path.join(OUT, 'qr-test.y4m');
if (!fs.existsSync(VIDEO)) {
  // 假摄像头视频是纯本地生成的（不联网、不开浏览器），缺了就现做一份。
  // 原来只是提示"先跑 make-qr-video.mjs"，而那条命令既没注册进 package.json、
  // 它用的 @zxing/library 也只是 @zxing/browser 的传递依赖 —— 新人照提示走会卡在半路。
  console.log('缺少测试视频，正在生成…');
  execFileSync(process.execPath, [path.join('scripts', 'make-qr-video.mjs')], { stdio: 'inherit' });
  if (!fs.existsSync(VIDEO)) {
    console.error('生成测试视频失败');
    process.exit(1);
  }
}

// 相机链路要 https（安全上下文），且被测的必须是当前前端代码 —— 自建临时实例并按需重建 dist/web
const inst = await checkTarget({ name: 'qr', web: true, https: true });
const EXPECTED = 12;

const browser = await launchBrowser({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${VIDEO}`,
  ],
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  ignoreHTTPSErrors: true,
  permissions: ['camera'],
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(inst.lanHttps ?? inst.httpsBase, { waitUntil: 'networkidle' });
await page.getByPlaceholder('用户名').fill('admin');
await page.getByPlaceholder('密码').fill('123456');
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });

// 出库页 → 相机扫码 → 切到二维码模式
await page.locator('.ant-layout-header button').first().click();
await page.waitForTimeout(400);
await page.locator('.ant-drawer .ant-menu-item', { hasText: '出库' }).first().click();
await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
await page.getByRole('button', { name: '相机扫码' }).first().click();
await page.waitForTimeout(800);
// 0.2.1 起没有码制切换（候选固定 QR+Code128+Code93）：这里只断言"界面上不该再有那三档"，
// 然后什么都不点直接等识别 —— 证明默认就是全码制通吃
const extraProblems = [];
const modeControls = await page.locator('.ant-modal .ant-radio-button-wrapper').count();
if (modeControls > 0) extraProblems.push(`相机扫码弹窗里还有 ${modeControls} 个码制档位可选（应当已经删干净）`);

console.log('\n等待识别（最多 40 秒）…');
let count;
let elapsed;
const t0 = Date.now();
while (Date.now() - t0 < 40_000) {
  count = await page.locator('.ant-modal .ant-tag').count();
  elapsed = Date.now() - t0;
  if (count >= EXPECTED) break;
  await page.waitForTimeout(500);
}

const tags = await page.locator('.ant-modal .ant-tag').allInnerTexts();
const codes = tags.map((t) => t.trim()).filter((t) => /^TST\d{4}$/.test(t));

console.log(`  用时 ${(elapsed / 1000).toFixed(1)} 秒，识别到 ${codes.length} 个：${codes.join(' ')}`);

// 出库页的扫码框应该也收到了这些 SN
const textarea = await page.locator('textarea').first().inputValue();
const inTextarea = codes.filter((c) => textarea.includes(c)).length;
console.log(`  扫码框里收到 ${inTextarea} 个`);

await page.screenshot({ path: path.join(OUT, '22-qr-scan.png') });

const problems = [...extraProblems];
if (!autoOn) problems.push('相机扫码弹窗默认不是「自动」档（默认值被改了？）');
if (codes.length < EXPECTED) problems.push(`只识别出 ${codes.length} 个，期望 ${EXPECTED} 个`);
if (inTextarea < EXPECTED) problems.push(`扫码框只填入了 ${inTextarea} 个`);
if (errors.length) problems.push(`页面报错：${errors[0]}`);

await browser.close();
await inst.stop();

if (problems.length) {
  console.log('\n失败：');
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\n通过：12 个二维码全部识别，弹窗列表完整显示，扫码框同步填入。');
}
