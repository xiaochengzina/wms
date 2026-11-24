/**
 * 相机扫码自检。
 *
 * 用 Chromium 的假摄像头（--use-fake-device-for-media-stream）验证：
 *   1. https 下能开摄像头、视频流正常播放（说明安全上下文/权限/解码库都通了）
 *   2. http 下会给出"需要用 https"的明确提示，而不是白屏或静默失败
 *
 * 真实的条码识别要真机验，这里验的是"整条链路能不能起来"。
 *
 * 运行：node scripts/camera-check.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOST = process.env.WMS_HOST ?? '127.0.0.1';
const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

/** 局域网 IP：只有用它访问 http 才是"非安全上下文"（127.0.0.1 本身算安全） */
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}
const LAN = lanIp();
if (!LAN) console.log('警告：没找到局域网 IP，HTTP 场景会跳过');

const problems = [];

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

async function openApp(url, { ignoreHTTPSErrors = true, grant = true } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
    ignoreHTTPSErrors,
  });
  // 非安全上下文（http + 局域网 IP）下浏览器不允许授予摄像头权限，会直接抛错
  if (grant) await context.grantPermissions(['camera'], { origin: new URL(url).origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.getByPlaceholder('用户名').fill('admin');
  await page.getByPlaceholder('密码').fill('123456');
  await page.getByRole('button', { name: /登\s*录/ }).click();
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: 15000 });
  return { context, page, errors };
}

async function goOutbound(page) {
  await page.locator('.ant-layout-header button').first().click();
  await page.waitForTimeout(400);
  await page.locator('.ant-drawer .ant-menu-item', { hasText: '出库' }).first().click();
  await page.getByText('扫描要出库的机器').waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: '相机扫码' }).first().click();
  await page.waitForTimeout(2500);
}

// ---------------------------------------------------------------- HTTPS：应能出画面
console.log(`\n[1] HTTPS 下打开相机（https://${LAN ?? HOST}）`);
{
  const { context, page, errors } = await openApp(`https://${LAN ?? HOST}`);
  await goOutbound(page);

  const state = await page.evaluate(() => {
    const v = document.querySelector('video');
    return {
      secure: window.isSecureContext,
      hasVideo: !!v,
      width: v?.videoWidth ?? 0,
      height: v?.videoHeight ?? 0,
      readyState: v?.readyState ?? 0,
      alertText: document.querySelector('.ant-alert')?.textContent ?? '',
      hint: document.querySelector('.ant-modal-body')?.textContent?.slice(0, 80) ?? '',
    };
  });

  console.log(`  安全上下文: ${state.secure}`);
  console.log(`  视频流: ${state.width}×${state.height}（readyState=${state.readyState}）`);
  console.log(`  界面提示: ${state.hint}`);
  if (!state.secure) problems.push('https 下 isSecureContext 为 false');
  if (!state.hasVideo || state.width === 0) problems.push('https 下没有取到摄像头画面');
  // 画质回归保护：不请求高分辨率时浏览器只给 640×480，条码小了会扫不出
  if (state.width < 1280) problems.push(`摄像头分辨率偏低：${state.width}×${state.height}（应 ≥1280）`);
  if (state.alertText) problems.push(`https 下出现告警：${state.alertText.slice(0, 60)}`);

  await page.screenshot({ path: path.join(OUT, '20-camera-https.png') });
  if (errors.length) problems.push(`https 页面报错：${errors[0]}`);
  await context.close();
}

// ---------------------------------------------------------------- HTTP：应给出明确提示
console.log(`\n[2] HTTP 下应提示改用 https（http://${LAN}）`);
if (LAN) {
  const { context, page, errors } = await openApp(`http://${LAN}`, { grant: false });
  await goOutbound(page);
  await page.waitForTimeout(800);

  const state = await page.evaluate(() => ({
    secure: window.isSecureContext,
    alertText: document.querySelector('.ant-alert')?.textContent ?? '',
  }));

  console.log(`  安全上下文: ${state.secure}`);
  console.log(`  提示: ${state.alertText.slice(0, 80) || '(无)'}`);
  if (state.secure) problems.push('http 下竟然被认为是安全上下文');
  if (!state.alertText.includes('https')) problems.push('http 下没有给出改用 https 的提示');

  await page.screenshot({ path: path.join(OUT, '21-camera-http.png') });
  if (errors.length) problems.push(`http 页面报错：${errors[0]}`);
  await context.close();
}

await browser.close();

console.log('');
if (problems.length) {
  console.log(`发现问题 ${problems.length} 个：`);
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('相机链路正常：https 能出画面，http 有明确提示。');
}
