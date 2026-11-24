/**
 * 扫码速度基准（在真实浏览器里跑）。
 *
 * 对比三种配置每帧的耗时：
 *   A 旧做法：1920×1080 全画面 + 试遍所有码制（1D+2D）
 *   B 全画面缩到 960 + 只跑一维码解码器
 *   C 中心裁切后缩到 960 + 只跑一维码解码器（当前实现）
 *
 * 运行：node scripts/scan-bench.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) return n.address;
  }
  return null;
}
const LAN = lanIp();

const assets = path.join('dist', 'web', 'assets');
const chunk = fs.readdirSync(assets).find((f) => /^esm-.*\.js$/.test(f));
if (!chunk) {
  console.error('没找到 zxing 分包，先 npm run build');
  process.exit(1);
}
console.log(`zxing 分包：/assets/${chunk}\n`);

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 800, height: 600 } });
const page = await context.newPage();
await page.goto(`https://${LAN ?? '127.0.0.1'}`, { waitUntil: 'networkidle' });

const r = await page.evaluate(async (chunkUrl) => {
  const mod = await import(chunkUrl);
  const { BrowserMultiFormatReader, BrowserMultiFormatOneDReader } = mod;

  // 一张"像真实画面"的图：渐变 + 几块色块，没有可识别的码
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, '#8a8a8a');
    g.addColorStop(1, '#d8d8d8');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#b0b0b0';
    ctx.fillRect(w * 0.15, h * 0.2, w * 0.3, h * 0.5);
    ctx.fillStyle = '#6e6e6e';
    ctx.fillRect(w * 0.55, h * 0.35, w * 0.3, h * 0.5);
    return c;
  }

  /** 把源画布的中心 crop 比例画到目标画布 */
  function cropTo(src, dstW, cropRatio) {
    const c = document.createElement('canvas');
    c.width = dstW;
    c.height = Math.round((dstW * src.height) / src.width / (cropRatio === 1 ? 1 : 1)) || 0;
    const sw = src.width * cropRatio;
    const sh = src.height * cropRatio;
    c.height = Math.round((dstW * sh) / sw);
    const ctx = c.getContext('2d');
    ctx.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, 0, 0, c.width, c.height);
    return c;
  }

  function bench(reader, canvas, rounds) {
    try {
      reader.decodeFromCanvas(canvas);
    } catch {}
    const t0 = performance.now();
    for (let i = 0; i < rounds; i++) {
      try {
        reader.decodeFromCanvas(canvas);
      } catch {}
    }
    return (performance.now() - t0) / rounds;
  }

  const src = makeCanvas(1920, 1080);
  const full1080 = cropTo(src, 1920, 1);
  const full960 = cropTo(src, 960, 1);
  const crop960 = cropTo(src, 960, 0.7);

  const multi = new BrowserMultiFormatReader();
  const oneD = new BrowserMultiFormatOneDReader();

  return {
    sizes: { full1080: `${full1080.width}×${full1080.height}`, full960: `${full960.width}×${full960.height}`, crop960: `${crop960.width}×${crop960.height}` },
    a: bench(multi, full1080, 3),
    b: bench(oneD, full960, 3),
    c: bench(oneD, crop960, 3),
    d: bench(multi, full960, 3),
  };
}, `/assets/${chunk}`);

await browser.close();

const f = (n) => n.toFixed(1).padStart(7);
console.log(`尺寸： 旧 ${r.sizes.full1080} ｜ 全画面960 ${r.sizes.full960} ｜ 中心裁切960 ${r.sizes.crop960}\n`);
console.log(`  A 旧：1080p 全画面 + 全码制        ${f(r.a)} ms/帧`);
console.log(`  B 960 全画面 + 一维解码器         ${f(r.b)} ms/帧   （${(r.a / r.b).toFixed(1)}×）`);
console.log(`  C 960 中心裁切 + 一维解码器       ${f(r.c)} ms/帧   （${(r.a / r.c).toFixed(1)}×）`);
console.log(`  对照：960 全画面 + 全码制         ${f(r.d)} ms/帧   （码制限制贡献 ${(r.d / r.b).toFixed(1)}×）`);
console.log('');

const oldTotal = r.a + 120;
const newTotal = r.c + 70;
console.log(`扫描节奏：旧 ≈ ${(1000 / oldTotal).toFixed(2)} 次/秒  →  新 ≈ ${(1000 / newTotal).toFixed(1)} 次/秒`);
console.log(`（旧版每帧要同步等 ${r.a.toFixed(0)}ms 解码完，期间预览是卡住的）`);

if (r.a / r.c < 2) {
  console.log('\n⚠️ 提速不足 2 倍');
  process.exitCode = 1;
}
