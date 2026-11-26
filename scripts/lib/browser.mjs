/**
 * 自检脚本共用的浏览器启动：Edge 优先，装不到就退回 Chrome / Chromium。
 *
 * 原来 8 个脚本各自写死 `channel: 'msedge'`，等于要求每台跑自检的机器都装 Edge ——
 * 装的是 Chrome 的机器上，所有界面自检都会以一句难懂的 launch 失败告终。
 */
import { chromium } from 'playwright-core';

const CANDIDATES = [
  { channel: 'msedge' },
  { channel: 'chrome' },
  { channel: 'msedge-beta' },
  {}, // 交给 playwright 自带的 chromium（需要 install 过浏览器）
];

export async function launchBrowser(opts = {}) {
  let lastErr = null;
  for (const c of CANDIDATES) {
    try {
      return await chromium.launch({ headless: true, ...c, ...opts });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `启动浏览器失败：Edge / Chrome / 自带 chromium 都不可用。最后错误：${String(lastErr?.message ?? lastErr).split('\n')[0]}`,
  );
}
