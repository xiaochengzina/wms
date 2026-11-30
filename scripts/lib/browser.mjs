/**
 * 自检脚本共用的浏览器启动：Edge 优先，装不到就退回 Chrome / Chromium。
 *
 * 原来 8 个脚本各自写死 `channel: 'msedge'`，等于要求每台跑自检的机器都装 Edge ——
 * 装的是 Chrome 的机器上，所有界面自检都会以一句难懂的 launch 失败告终。
 */
import { chromium } from 'playwright-core';

/**
 * 界面自检里所有"等某个元素出现"的超时，只定义这一次。
 *
 * 原来是 7 个脚本散落着 50 处 `timeout: 15000`。固定 15 秒在机器空闲时够用，
 * 但 `npm run test:browser` 连着跑好几支界面自检（每支自建临时实例：建库、灌演示数据、杀软在扫新建的
 * .db 文件），页面首屏就会顶到窗口边缘 —— 表现出来的是**一条红 + 后面全部级联红**
 * （一步点击超时会把抽屉留在打开状态，后续每步都点不动），很难看出根因只是慢。
 * 放宽到 45 秒：真坏了照样红，机器忙时不再假红。
 */
export const WAIT = 45_000;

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
