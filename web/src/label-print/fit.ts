/**
 * 标签的自适应排版：量宽度的探针 + 「撑满 / 缩小 / 截断」三段搜索。
 *
 * 唯一的外部依赖是「标签已经建好并挂在带布局的树里」，所以调用方必须先把
 * `.page` 放进文档（离屏容器也算，见 print.css 的 #print-root），再调 fitLabel。
 *
 * 注意：标签内容整体旋转了 90°，元素自己的 getBoundingClientRect 拿到的是
 * 「旋转后」的外接框（宽 = 行高），拿它当可用宽度会完全测错。所以这里用一个
 * 不在旋转容器里的探针按同样的字体量文字真实宽度，再和画布可用宽度比较——
 * 两者都在未变换的坐标系里，比值可靠。
 */

export interface FitLine {
  key: string;
  base: number;
  size: number;
  empty?: boolean;
  wrapped?: boolean;
  cut?: boolean;
}

export interface FitResult {
  lines: FitLine[];
  factor: number;
  spread: boolean;
  overflow: boolean;
}

const probe = document.createElement('div');
probe.style.cssText =
  'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;' + 'font-kerning:none;';
document.body.appendChild(probe);

/** 可用宽度的像素值：画布内容框宽度（扣掉左右内边距），尺寸只在 label.css 里定义 */
function availPx(portrait: HTMLElement): number {
  const cs = getComputedStyle(portrait);
  return portrait.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
}

/** 行间距基准 = --label-gap，JS 里不再抄一份毫米数 */
let gapCache = 0;
function gapBaseMm(): number {
  if (!gapCache) {
    gapCache = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--labelGap')) || 0;
  }
  return gapCache;
}

/** 文字块与码组之间的固定间距 = --symGap（由 applyPaper 从 `barcode.gapToQrMm` 写进来） */
let symGapCache = 0;
function symGapMm(): number {
  if (!symGapCache) {
    symGapCache =
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--symGap')) || gapBaseMm();
  }
  return symGapCache;
}

/** 用探针量一段文字在当前字号下的单行宽度 */
export function textPx(text: string, family: string, weight: string, sizePt: number): number {
  probe.style.width = '';
  probe.style.whiteSpace = 'nowrap';
  probe.style.font = `${weight} ${sizePt}pt ${family}`;
  probe.textContent = text;
  return probe.getBoundingClientRect().width;
}

/**
 * 内容自然高度与可用长度（= 画布高 − 上下内边距 = 纸长边减边距；80×30 纸上约 75.9mm）。
 * 不能用 scrollHeight：内容比盒子短时 scrollHeight 恒等于 clientHeight，
 * 量不出「还剩多少空白」，撑满就永远不会触发。这里用首尾子元素的偏移来算。
 */
export function contentBox(portrait: HTMLElement): { natural: number; avail: number } {
  const kids = [...portrait.children] as HTMLElement[];
  const avail = portrait.clientHeight;
  if (!kids.length) return { natural: 0, avail };
  const first = kids[0];
  const last = kids[kids.length - 1];
  if (!first || !last) return { natural: 0, avail };
  const padTop = first.offsetTop;
  return { natural: last.offsetTop + last.offsetHeight - padTop, avail: avail - 2 * padTop };
}

function overflows(portrait: HTMLElement): boolean {
  const box = contentBox(portrait);
  return box.natural > box.avail + 0.6;
}

/** 当前被迫折行的行数（撑满时用它当「不能再大了」的信号） */
function countWrapped(lines: HTMLElement[]): number {
  return lines.filter((el) => el.style.whiteSpace === 'normal').length;
}

/** 逐行：缩字号 / 换行。factor 是整体缩放系数 */
function applyWidthFit(lines: HTMLElement[], avail: number, factor: number): FitLine[] {
  const report: FitLine[] = [];
  for (const el of lines) {
    const family = el.style.fontFamily;
    const weight = el.style.fontWeight;
    const max = Number(el.dataset.max);
    const raw = Number(el.dataset.base) * factor;
    const base = Math.min(raw, max);
    const wrap = Number(el.dataset.wrap) * factor;
    const full = el.dataset.full || '';
    const key = el.dataset.key || '';
    // 让宽行：条码带压在纸远端那一条，只有与它相交的行才改用一个更窄的可用宽
    // （`label-print/build.ts` 的 `narrowCrossedLines` 标的）。
    // **必须同时把盒子宽度也收窄**：只按窄宽度算字号的话，一旦这行折行，
    // 文字照样会排满 26mm 的盒子、压到条码身上（第一版实测就是这样重叠的）。
    const a = lineAvailPx(el, avail);
    el.style.width = el.dataset.availMm ? `${Number(el.dataset.availMm).toFixed(3)}mm` : '';

    if (!full) {
      el.textContent = '';
      report.push({ key, base, size: base, empty: true });
      continue;
    }

    if (el.dataset.cut) {
      // 已截断过的行：保持原样，不再重新展开
      const cutSize = Number(el.dataset.cutsize);
      el.textContent = el.dataset.cut;
      el.style.whiteSpace = 'nowrap';
      el.style.fontSize = `${cutSize.toFixed(2)}pt`;
      report.push({ key, base, size: cutSize, cut: true });
      continue;
    }

    el.textContent = full;
    el.style.whiteSpace = 'nowrap';
    // 宽度与字号近似成正比：一步算出需要的字号，再留 1% 余量，
    // 避免几十次试探（批量打印几十行时会明显卡）
    let size = base;
    const w = textPx(full, family, weight, size);
    if (w > a + 0.3) size = Math.max(wrap, ((size * a) / w) * 0.99);
    let wrapped = false;
    if (textPx(full, family, weight, size) > a + 0.3) {
      wrapped = true;
      el.style.whiteSpace = 'normal'; // 换行，高度由流式布局自然撑开
    }
    el.style.fontSize = `${size.toFixed(2)}pt`;
    report.push({ key, base, size, wrapped });
  }
  return report;
}

/** 这一行的可用宽度（像素）：标了 `data-avail-mm` 的行让给条码带，其余用整栏宽 */
function lineAvailPx(el: HTMLElement, fallback: number): number {
  const mm = Number(el.dataset.availMm);
  return mm > 0 ? (mm * 96) / 25.4 : fallback;
}

/** 把一行截成「单行 + 省略号」，是当前字号下能放下的最长前缀 */
function cutLine(el: HTMLElement, avail: number): void {
  const family = el.style.fontFamily;
  const weight = el.style.fontWeight;
  const size = parseFloat(el.style.fontSize) || Number(el.dataset.floor);
  const full = el.dataset.full || '';
  let lo = 0;
  let hi = full.length;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (textPx(`${full.slice(0, mid)}…`, family, weight, size) <= avail) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  el.dataset.cut = `${full.slice(0, best)}…`;
  el.dataset.cutsize = String(size);
  el.textContent = el.dataset.cut;
  el.style.whiteSpace = 'nowrap';
}

/**
 * 自适应排版，两个方向都要照顾到：
 *
 *   撑满：字号与行间距一起乘 s，内容少时把 s 往上二分搜索，约束是「任何一行都不许
 *         折行、整体不许超出」——空白优先摊进行间距；
 *   不超出：内容多时把 s 往下二分搜索到刚好放得下；缩到 55% 仍放不下，
 *         就从当前最高的一行开始截断加省略号。
 *
 * 预览和打印走的是同一套计算（都在未缩放的树里量），所以「所见即所打」，不用等帧。
 */
/**
 * 缩到这儿仍放不下就停止缩字号、改为截断加省略号。
 *
 * `build.ts` 也算它：条码能伸多长，取决于"文字最多能缩到多小"——不问这个数就会把
 * 上限算小（80×30 纸上因此 21 位就白降 1 点，他 2026-12-25 问"直接缩小字号不就行了"）。
 */
export const MIN_FIT_FACTOR = 0.55;

export function fitLabel(page: HTMLElement, fill = true): FitResult {
  const lane = page.querySelector<HTMLElement>('.portrait')!;
  const lines = [...page.querySelectorAll<HTMLElement>('.ln')];
  const avail = availPx(lane);
  let factor = 1;
  let report: FitLine[] = [];

  const apply = (f: number) => {
    report = applyWidthFit(lines, avail, f);
    const g = gapBaseMm() * Math.min(f, 1.35);
    lane.style.gap = `${g.toFixed(3)}mm`;
    lane.style.justifyContent = 'flex-start';
    /**
     * **每一次重排都要写**：文字块与码组之间恒为 `--symGap`。
     * 放在 `apply` 里而不是只放在"撑满"那一步，是因为不撑满的标签同样要有这个间距 ——
     * 80×30 纸 + 仅二维码档时文字几乎占满长边，撑满分支不触发，上一版就把间距漏回了行距
     * （他 2026-12-25 说"好像间距修复没有生效"）。
     */
    const s = lane.querySelector<HTMLElement>('.syms');
    if (s) s.style.marginTop = `${(symGapMm() - g).toFixed(3)}mm`;
  };

  apply(1);

  if (fill && countWrapped(lines) === 0 && !overflows(lane)) {
    // 放大：只接受「不折行、也不超出」的系数，二分找最大可用值。
    // 宁可字号停在 1.2 倍、把剩下的空白摊进行间距，也不要为了撑大而把
    // 「CPU R7-7840」这种词拆成两行——那才是真的难看。
    let lo = 1;
    let hi = 2.4;
    for (let i = 0; i < 10 && hi - lo > 0.02; i++) {
      const mid = (lo + hi) / 2;
      apply(mid);
      if (countWrapped(lines) === 0 && !overflows(lane)) lo = mid;
      else hi = mid;
    }
    factor = lo;
  }

  apply(factor);

  if (overflows(lane)) {
    let lo = MIN_FIT_FACTOR;
    let hi = factor;
    for (let i = 0; i < 10 && hi - lo > 0.02; i++) {
      const mid = (lo + hi) / 2;
      apply(mid);
      if (!overflows(lane)) lo = mid;
      else hi = mid;
    }
    factor = lo;
    apply(factor);
  }

  // 还是超出 → 逐行截断兜底
  let guard = 0;
  while (overflows(lane) && guard++ < 12) {
    const victim = lines
      .filter((el) => el.dataset.full && !el.dataset.cut)
      .sort((a, b) => b.offsetHeight - a.offsetHeight)[0];
    if (!victim) break;
    cutLine(victim, lineAvailPx(victim, avail));
    apply(factor);
  }

  const box = contentBox(lane);
  const mmOf = (px: number) => +((px * 25.4) / 96).toFixed(3);
  /**
   * 撑满：剩余空白**只摊在行与行之间**。最后一个间隔已经由 `apply` 钉成 `--symGap`，
   * 这里只是把行距放大到"最后一行正好贴在那段固定间距外面"。
   *
   * 原来这里是一句 `space-between`，最后一个间隔跟着一起摊 —— 两档模板的码大小不同、
   * 剩余空白不同，"文字→二维码"的距离就跟着变（实测带条码 3.97mm、仅二维码 3.17mm，
   * 他 2026-12-25 指出这个不一致）。
   */
  const syms = lane.querySelector<HTMLElement>('.syms');
  const rowGaps = syms ? lane.children.length - 2 : 0;
  const intrinsicMm = syms
    ? mmOf([...lane.children].reduce((a, e) => a + (e as HTMLElement).offsetHeight, 0))
    : 0;
  const wantMm = symGapMm();
  const baseGapMm = gapBaseMm() * Math.min(factor, 1.35);
  const fillMm = rowGaps > 0 ? (mmOf(box.avail) - intrinsicMm - wantMm) / rowGaps : 0;
  const spread = fill && !!syms && rowGaps > 0 && fillMm > baseGapMm;
  if (spread && syms) {
    const g = +fillMm.toFixed(3);
    lane.style.gap = `${g}mm`;
    syms.style.marginTop = `${(wantMm - g).toFixed(3)}mm`;
  }

  return { lines: report, factor, spread, overflow: box.natural > box.avail + 0.6 };
}
