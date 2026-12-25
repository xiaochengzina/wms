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
      /**
       * 点宽与当时量到的两段预算（`label-print/build.ts` 记在 `.syms` 上）。
       * label-check 用它按**规则**判该给几点，而不是写死"18 位 = 2 点"——
       * 写死的数字换一种纸、换一行文案就会假红。
       */
      dots: Number(barHost?.dataset.dots ?? 0),
      budgetMm: Number(pg.querySelector('.syms')?.dataset.budget ?? -1),
      textMm: Number(pg.querySelector('.syms')?.dataset.text ?? -1),
      narrowRounds: Number(pg.querySelector('.syms')?.dataset.narrow ?? 0),
      // 短边四段（内容宽 / 条带 / 间距 / 槽）：判"仅二维码那一档有没有独享整条短边"靠它
      cwMm: Number(pg.querySelector('.syms')?.dataset.cw ?? -1),
      slotMm: Number(pg.querySelector('.syms')?.dataset.slot ?? -1),
      /**
       * 黑条两端到盒子边的距离（毫米），从 SVG 自己的 rect 读 —— **不能拿盒子边长当黑条长度**：
       * 他 2026-12-25 在真机 PDF 上看到的"黑条比二维码短一截"，量盒子是量不出来的（盒子是贴边的，
       * 短的是里面的墨）。SVG 的用户单位就是毫米，`width` 属性即 `totalMm`。
       */
      barQuietMm: (() => {
        const svgEl = barHost?.querySelector('svg');
        const rects = svgEl ? [...svgEl.querySelectorAll('rect')] : [];
        if (!svgEl || !rects.length) return null;
        const total = parseFloat(svgEl.getAttribute('width') || '0');
        const first = rects[0];
        const last = rects[rects.length - 1];
        const start = parseFloat(first.getAttribute('x') || '0');
        const end = total - (parseFloat(last.getAttribute('x') || '0') + parseFloat(last.getAttribute('width') || '0'));
        return { start: +start.toFixed(3), end: +end.toFixed(3) };
      })(),
      /**
       * 画布坐标（**未变换**那套：X = 纸短边、Y = 纸长边）。条码带是绝对定位的，
       * 不占流式高度，所以"文字有没有压到条码身上"只能靠这两组矩形判，别用 rect
       * （容器整体转了 90°，rect 的两个轴会互换）。
       */
      barRect: barHost
        ? {
            top: mm(barHost.offsetTop),
            left: mm(barHost.offsetLeft),
            w: mm(barHost.offsetWidth),
            h: mm(barHost.offsetHeight),
          }
        : null,
      /**
       * 通宽的块（文字行 **与分隔线**）的画布矩形。分隔线也得进来：它不是 `.ln`、
       * 不在 fit 的行清单里，漏判的话"线穿过条码带"这种缺陷只有肉眼看得见
       * （2026-12-25 他拿真机打的 PDF 报的就是这条）。
       */
      lineRects: [...portrait.querySelectorAll('.ln, .divider')].map((e) => ({
        key: e.dataset.key || 'divider',
        top: mm(e.offsetTop),
        h: mm(e.offsetHeight),
        w: mm(e.scrollWidth),
        avail: e.dataset.availMm ?? (e.classList.contains('divider') ? parseFloat(e.style.width) || null : null),
      })),
      // 告警写在画布上（码组那一格在"两个码都没画成"时会被整个摘掉，挂那儿就丢消息）
      warn: portrait.dataset.warn ?? '',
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
