/**
 * 相机扫码自检。
 *
 * 用 Chromium 的假摄像头（--use-fake-device-for-media-stream）验证：
 *   1. https 下能拿到摄像头流、轨道按应用请求的约束交付（≥1280 宽）、安全上下文成立
 *   2. http 下会给出"需要用 https"的明确提示，而不是白屏或静默失败
 *
 * 测不到的部分说清楚：**有效像素**。这个 Edge 构建的假摄像头虽然把轨道写成 1920×1080，
 * 实际只吐 2×2 的帧、drawImage 全黑，所以"条码能不能真的认出来"必须真机验
 * （qr-scan-check.mjs 用 --use-file-for-fake-video-capture 喂真视频文件，覆盖的是识别链路）。
 *
 * 运行：node scripts/camera-check.mjs
 */
import { launchBrowser, WAIT } from './lib/browser.mjs';
import { checkTarget, lanIp } from './lib/instance.mjs';
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve('.artifacts');
fs.mkdirSync(OUT, { recursive: true });

/**
 * 自建临时实例并同时开 HTTPS 端口（HTTPS_PORT 由 launcher 挑空闲端口，不会撞用户正在跑的 443）。
 * 「HTTPS 能出画面」和「HTTP 明确提示用 HTTPS」两个场景必须打同一个实例，
 * 否则第二个场景的失败分不清是代码问题还是环境问题。
 */
const inst = await checkTarget({ name: 'camera', web: true, https: true });
/** 局域网 IP：只有用它访问 http 才是"非安全上下文"（127.0.0.1 本身算安全） */
const LAN = lanIp();
if (!LAN) console.log('警告：没找到局域网 IP，HTTP 场景会跳过');

const problems = [];

const browser = await launchBrowser({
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
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });
  return { context, page, errors };
}

async function goOutbound(page) {
  await page.locator('.ant-layout-header button').first().click();
  await page.waitForTimeout(400);
  await page.locator('.ant-drawer .ant-menu-item', { hasText: '出库' }).first().click();
  await page.getByText('扫描要出库的机器').waitFor({ timeout: WAIT });
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: '相机扫码' }).first().click();
  await page.waitForTimeout(2500);
}

// ---------------------------------------------------------------- HTTPS：应能出画面
console.log(`\n[1] HTTPS 下打开相机（${inst.lanHttps ?? inst.httpsBase}）`);
{
  const { context, page, errors } = await openApp(inst.lanHttps ?? inst.httpsBase);
  await goOutbound(page);

  const state = await page.evaluate(() => {
    const v = document.querySelector('video');
    // 读轨道真实设置，而不是 video.videoWidth：
    // 当前 Edge 构建的 --use-fake-device-for-media-stream 只交付 2×2 的假帧
    // （轨道写的是 1920×1080，但 videoWidth 报 2×2、drawImage 取到全黑），
    // 所以"画面到底有多少有效像素"这件事在假摄像头上测不出来，只能真机验。
    // 这里能测的是：应用请求的高分辨率约束有没有被浏览器接受（约束写错会直接掉到 640×480）。
    const s = v?.srcObject?.getVideoTracks?.()[0]?.getSettings?.() ?? {};
    return {
      secure: window.isSecureContext,
      hasVideo: !!v,
      hasStream: !!v?.srcObject,
      trackW: s.width ?? 0,
      trackH: s.height ?? 0,
      width: v?.videoWidth ?? 0,
      readyState: v?.readyState ?? 0,
      alertText: document.querySelector('.ant-alert')?.textContent ?? '',
      hint: document.querySelector('.ant-modal-body')?.textContent?.slice(0, 80) ?? '',
    };
  });

  console.log(`  安全上下文: ${state.secure}`);
  console.log(`  摄像头轨道: ${state.trackW}×${state.trackH}（videoWidth=${state.width}，readyState=${state.readyState}）`);
  console.log(`  界面提示: ${state.hint}`);
  if (!state.secure) problems.push('https 下 isSecureContext 为 false');
  if (!state.hasVideo || !state.hasStream) problems.push('https 下没有拿到摄像头流');
  // 画质回归保护：约束里写的是 ideal 1920×1080，若被改成低值或写错成 exact 拿不到流，这里会掉
  if (state.trackW < 1280) problems.push(`摄像头轨道分辨率偏低：${state.trackW}×${state.trackH}（应 ≥1280）`);
  if (state.readyState < 2) problems.push(`视频流没有真正跑起来（readyState=${state.readyState}）`);
  if (state.alertText) problems.push(`https 下出现告警：${state.alertText.slice(0, 60)}`);

  await page.screenshot({ path: path.join(OUT, '20-camera-https.png') });
  if (errors.length) problems.push(`https 页面报错：${errors[0]}`);
  await context.close();
}

// ---------------------------------------------------------------- HTTP：应给出明确提示
console.log(`\n[2] HTTP 下应提示改用 https（${inst.lanHttp}）`);
if (LAN) {
  const { context, page, errors } = await openApp(inst.lanHttp, { grant: false });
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
await inst.stop();

console.log('');
if (problems.length) {
  console.log(`发现问题 ${problems.length} 个：`);
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('相机链路正常：https 下拿到高分辨率轨道，http 有明确提示。');
}
