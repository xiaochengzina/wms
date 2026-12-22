/**
 * 标签类自检共用的几步界面动作（登录 → 进入库页 → 粘一行入库 → 设纸面开关）。
 *
 * 为什么单独立一份：`label-check` / `label-shot` / `label-pages-check` 三支都要走
 * 同一条入库动线，原来各写各的。改版式那次动了预览容器的类名与"默认印哪几行"，
 * 三份就要同步三次 —— 漏一份的结果是"有一支一直在按旧版式断言"，而它照样绿。
 */
import { WAIT } from './browser.mjs';

/**
 * 拦 window.print，并在**打印那一刻**量一次标签。
 *
 * 必须在 print 里量：打印引擎是"渲染 → window.print() → 换下一张"（web/src/labelPrint.tsx），
 * 等脚本再 evaluate 时队列已经空了、#print-root 里啥都没有，量到的是 0×0 —— 假绿。
 */
export const PRINT_STUB = () => {
  const mm = (v) => +(v / 3.7795275591).toFixed(1);
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: mm(r.width), h: mm(r.height) };
  };
  window.__printed = 0;
  window.__snap = null;
  window.print = () => {
    window.__printed += 1;
    const pg = document.querySelector('#print-root .page');
    if (!pg) {
      window.__snap = null;
      return;
    }
    const portrait = pg.querySelector('.portrait');
    const pad = parseFloat(getComputedStyle(portrait).paddingTop) || 0;
    // 一维码：叠放档装在 .bar-rot，旧版档装在裸 div；二维码：叠放档多一层 .qr-wrap
    const barHost = pg.querySelector('.syms .bar-rot') || pg.querySelector('.syms > div:not(.qr-wrap)');
    const qrEl = pg.querySelector('.syms .qr-wrap svg') || pg.querySelector('.syms > svg');
    // 内容自然长度（fit.ts 的 contentBox 同一算法）：量 scrollHeight 不行 ——
    // 内容比画布短时它恒等于 clientHeight，"顶出纸外"就永远量不出来
    const kids = [...portrait.children];
    const natural = kids.length
      ? kids[kids.length - 1].offsetTop + kids[kids.length - 1].offsetHeight - kids[0].offsetTop
      : 0;
    window.__snap = {
      skipped: pg.dataset.skipped ?? '',
      page: box(pg),
      lines: [...pg.querySelectorAll('.ln')].map((e) => ({
        key: e.dataset.key,
        text: e.textContent,
        pt: e.style.fontSize,
        cut: !!e.dataset.cut,
      })),
      barcode: box(barHost?.querySelector('svg')),
      barBand: box(barHost),
      qr: box(qrEl),
      warn: pg.querySelector('.syms')?.dataset.warn ?? '',
      // 长边方向：内容总长 vs 画布可用长（超了会被 overflow:hidden 静默裁掉）
      overflows: natural > portrait.clientHeight - 2 * pad + 1.5,
      longUsedMm: mm(natural),
      longAvailMm: mm(portrait.clientHeight - 2 * pad),
      html: pg.outerHTML,
    };
  };
};

/**
 * 打开/关掉纸面三项开关。
 *
 * 0.2.1 起这些值存在**服务器**上（`POST /api/system/ui-settings`，全局一份），
 * 不再是 localStorage —— 所以这里必须走接口，写 localStorage 会静默无效，
 * 而"勾了没反应"正好是这套开关最不该有的样子。
 * 走接口还顺带验了一遍：写权限、值回读、前端缓存跟着变。
 */
export async function setLabelPrefs(page, on = true) {
  await page.evaluate(
    async (v) => {
      const r = await fetch('/api/system/ui-settings', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labelPrice: v, labelHandler: v, labelRemark: v }),
      });
      if (r.status !== 200) throw new Error(`设置界面偏好失败 ${r.status} ${(await r.text()).slice(0, 120)}`);
    },
    on,
  );
  // 前端缓存要跟着刷新（hydrate 由页面自己触发；这里重新拉一次最省事）
  await page.reload({ waitUntil: 'networkidle' });
}

export async function loginToInbound(page, BASE) {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.getByPlaceholder('用户名').fill('admin');
  await page.getByPlaceholder('密码').fill('123456');
  await page.getByRole('button', { name: /登\s*录/ }).click();
  await page.getByText('在库机器', { exact: true }).waitFor({ timeout: WAIT });
  await page.locator('.ant-menu-item', { hasText: '入库' }).first().click();
  await page.getByText('粘贴 Excel 里的一整行').first().waitFor({ timeout: WAIT });
}

/** 粘一行 → 选库位 → 确认入库 → 等自动打印，返回打印那一刻量下的标签 */
export async function inboundRow(page, row, { location = 'A-01-01' } = {}) {
  const before = await page.evaluate(() => window.__printed ?? 0);
  await page.locator('textarea').first().fill(row);
  await page.waitForTimeout(500);
  await page.getByText(location, { exact: true }).first().click();
  await page.getByRole('button', { name: '确认入库' }).click();
  await page.getByText(/已入库 · 单据/).first().waitFor({ timeout: WAIT });
  await page.waitForFunction((n) => (window.__printed ?? 0) > n, before, { timeout: WAIT });
  return page.evaluate(() => window.__snap);
}
