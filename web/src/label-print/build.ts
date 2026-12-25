/**
 * 建一张标签：竖版 30×100 画布 → 文字行 → 码组，排完交给 fit.ts 自适应。
 *
 * 分两步是 2026-12-25 定的：
 * 1. `buildLabel` 只排文字，留一个空的 `.syms` 占位；
 * 2. `layoutCodes` 在**已经量过文字实际占掉多长**之后才生成码组 —— 一维码能伸多长
 *    取决于剩下的那段，而不是先划一条通长的带把文字压窄。
 *    调用顺序必须是 建 → 挂进文档 → fit → layoutCodes → 再 fit（量不到就不配码）。
 *
 * mm 数全部来自 `web/src/label.ts` 的 LABEL：applyPaper 把它们写进 :root 的 CSS 变量，
 * label.css 里同名变量只是兜底，@page 也从这里生成 —— 换纸不需要改第二个地方。
 */
import qrcode from 'qrcode-generator';
import {
  barcodeBandMm,
  barcodeText,
  FONT_MONO,
  FONT_SANS,
  formatLabelTime,
  formatMoney,
  LABEL,
  labelTemplate,
  LINES,
  qrText,
  type BarcodeCfg,
  type LabelData,
  type LabelShow,
} from '../label';
import { barcodeSvg as barcodeSvg93 } from './code93';
import { barcodeSvg as barcodeSvg128 } from './code128';
import { fitLabel, MIN_FIT_FACTOR } from './fit';

/**
 * 按当前档的码制取编码器（渲染规则两边共用 `barcode-svg.ts`，不会走样）。
 * 末端静区给 0：条码是钉在纸的远端那一条带里的，末端那一头本来就是 2mm 空白纸边，
 * 再留一段静区只会把黑条往回顶、和二维码对不齐（他 2026-12-25 要的"右静区取消"）。
 */
function barcodeSvgOf(cfg: { symbology: 'code93' | 'code128'; moduleDots: number; heightMm: number }, text: string) {
  const xMm = cfg.moduleDots * LABEL.dotMm;
  return cfg.symbology === 'code128'
    ? barcodeSvg128(text, xMm, cfg.heightMm, { endQuietMm: 0 })
    : barcodeSvg93(text, xMm, cfg.heightMm, { endQuietMm: 0 });
}

let paperApplied = false;

/** 把 LABEL 的 mm 数落到 :root 与 @page（幂等，建第一张标签前调用） */
export function applyPaper(): void {
  if (paperApplied) return;
  const t = labelTemplate();
  const root = document.documentElement.style;
  root.setProperty('--sheetW', `${LABEL.widthMm}mm`);
  root.setProperty('--sheetH', `${LABEL.heightMm}mm`);
  root.setProperty('--labelPad', `${t.paddingMm}mm`);
  root.setProperty('--labelGap', `${LABEL.gapMm}mm`);
  // 文字块与码组之间的固定间距 = 黑条与二维码那个数（同一件事，别在 CSS 里再写一份真值）
  root.setProperty('--symGap', `${labelTemplate().barcode.gapToQrMm}mm`);
  root.setProperty('--pageShrink', `${LABEL.pageShrinkMm}mm`);

  let style = document.getElementById('wms-label-page');
  if (!style) {
    style = document.createElement('style');
    style.id = 'wms-label-page';
    document.head.appendChild(style);
  }
  style.textContent = `@page { size: ${LABEL.widthMm}mm ${LABEL.heightMm}mm; margin: ${LABEL.pageMarginMm}mm; }`;
  paperApplied = true;
}

/** 一维码放不下的兜底文字（它自己会走 fit 逐级缩字号，绝不会印到纸外） */
export const BARCODE_TOO_LONG_MSG = 'SN长度超出无法生成';

function lineText(data: LabelData, show: LabelShow, key: string): string {
  switch (key) {
    case 'model':
      return show.model ? data.model || '' : '';
    case 'cpu':
      return show.cpu && data.cpu ? `CPU ${data.cpu}` : '';
    case 'gpu':
      return show.gpu ? `显卡 ${data.gpu?.trim() || '核显'}` : '';
    case 'memory':
      return show.memory ? [data.ram, data.disk].filter(Boolean).join('/') : '';
    case 'sn':
      return show.sn && data.sn ? `SN ${data.sn}` : '';
    case 'price':
      return data.priceYuan == null ? '' : `价格 ${formatMoney(data.priceYuan)}`;
    case 'date':
      return show.date ? formatLabelTime(data.inboundAt) : '';
    case 'handler':
      return data.handler ? `入库人 ${data.handler}` : '';
    case 'remark':
      return data.remark || '';
    default:
      return '';
  }
}

/**
 * 生成 QR 的内联 SVG；返回 null 表示从 `LABEL.qr.fixedVersion` 起一路到 v25 都装不下。
 * **版本是锁定的**（默认 v6 = 41 模块）：这样同一摞标签上的二维码物理尺寸恒定 20.5mm，
 * 不会因为 SN 长短在 15.4 / 16.5 / 18.1 之间跳（他 2026-12-25 要的"最大的固定尺寸"）。
 * 载荷大到锁的那一版装不下时自动往上找，模块宽跟着缩 —— 就是"大了就缩小"。
 * 模块宽锁到 203dpi 栅格（0.125mm）的整数倍且不超槽宽 —— 和一维码同一个道理。
 */
export function qrSvg(text: string, ec: 'L' | 'M' | 'Q' | 'H', slotMm: number) {
  // 这个库的 ESM 版默认按「每字符取低字节」编码，中文会静默编成废码
  // （扫得出内容但不是原字符）。UTF-8 编码函数只在它的 CJS 版里有，
  // 所以自己接上 —— 与库内 CJS 那份等价，且浏览器端一定有 TextEncoder。
  qrcode.stringToBytes = (s: string) => Array.from(new TextEncoder().encode(s));
  let q: ReturnType<typeof qrcode> | null = null;
  for (let v = LABEL.qr.fixedVersion; v <= 25 && !q; v++) {
    try {
      const t = qrcode(v as Parameters<typeof qrcode>[0], ec);
      t.addData(text);
      t.make();
      q = t;
    } catch {
      /* 容量不够，换更大版本 */
    }
  }
  if (!q) return null;
  const n = q.getModuleCount();
  const dot = LABEL.dotMm;
  // +1e-9：槽宽正好等于某个模块宽的整数倍时（20.5 / 41 / 0.125 = 4），浮点会给出
  // 3.9999999999999996，floor 之后就掉到 3 点 → 二维码从 20.5 缩成 15.375
  const x = Math.max(1, Math.floor((slotMm / n / dot) + 1e-9)) * dot;
  const size = +(n * x).toFixed(3);
  let rects = '';
  for (let y = 0; y < n; y++) {
    for (let cx = 0; cx < n; cx++) {
      if (!q.isDark(y, cx)) continue;
      rects += `<rect x="${(cx * x).toFixed(3)}" y="${(y * x).toFixed(3)}" width="${x.toFixed(3)}" height="${x.toFixed(3)}"/>`;
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" ` +
    `width="${size}mm" height="${size}mm" shape-rendering="crispEdges">${rects}</svg>`;
  return { svg, mm: size, modules: n };
}

/** 挑点宽：2 点优先（好扫），装不进 `capMm` 才降 1 点；连 1 点都不行返回 null */
function pickBar(cfg: BarcodeCfg, text: string, capMm: number) {
  for (const dots of [cfg.moduleDots, cfg.minModuleDots]) {
    if (!dots) continue;
    const r = barcodeSvgOf({ ...cfg, moduleDots: dots }, text);
    if (r && r.totalMm <= capMm) return { dots, totalMm: r.totalMm, svg: r.svg };
  }
  return null;
}

/** 按"转置后的外形"占位：宽 = 条高 + 上下留白，高 = 条码实际长度（沿纸长边） */
function barBox(cfg: BarcodeCfg, dots: number, totalMm: number, svg: string) {
  const eff = { ...cfg, moduleDots: dots };
  const box = document.createElement('div');
  box.className = 'bar-rot';
  box.dataset.dots = String(dots);
  box.style.width = `${barcodeBandMm(eff).toFixed(3)}mm`;
  box.style.height = `${totalMm.toFixed(2)}mm`;
  box.innerHTML = svg;
  return box;
}

/**
 * 与条码带在长边方向相交的元素**让宽**（他 2026-12-25 定的做法：先当没有条码排一遍，
 * 再把条码插进纸远端那一条带里，只挤真正被挤到的那几行，其余照旧通宽）。
 * 文字行走 `data-avail-mm`（`fit.ts` 里既改可用宽也改盒子宽度）；**分隔线不是文字、
 * 不在 fit 的行清单里，必须自己写宽度** —— 漏了它那条线会直直穿过条码带
 * （他 2026-12-25 拿真机打的 PDF 报的就是这个）。
 * 只加不减：让宽会把元素撑高、后面的往下推，而 fit 的"撑满"又会摊行距 ——
 * 来回改就可能震荡。单调新增既保证收敛，也保证最后一轮之后无论怎么摊行距都不会压上去。
 */
function narrowCrossedLines(portrait: HTMLElement, barTopPx: number, availMm: number): boolean {
  let added = false;
  for (const el of [...portrait.querySelectorAll<HTMLElement>('.ln, .divider')]) {
    if (el.offsetTop + el.offsetHeight <= barTopPx) continue;
    if (el.classList.contains('divider')) {
      const want = `${availMm.toFixed(3)}mm`;
      if (el.style.width !== want) {
        el.style.width = want;
        added = true;
      }
      continue;
    }
    if (el.dataset.availMm !== String(availMm)) {
      el.dataset.availMm = String(availMm);
      added = true;
    }
  }
  return added;
}

/** 待配码的标签：`buildLabel` 记下数据，`layoutCodes` 量过之后才用 */
const PENDING = new WeakMap<HTMLElement, { data: LabelData; show: LabelShow; skipped: string[] }>();

/** 建一张标签（未 fit、码组待配）。空掉的行记在 dataset.skipped 上，给自检读 */
export function buildLabel(data: LabelData, show: LabelShow): HTMLElement {
  applyPaper();
  const skipped: string[] = [];

  const page = document.createElement('div');
  page.className = 'page';
  const portrait = document.createElement('div');
  portrait.className = `portrait rot${LABEL.dir}`;

  for (const line of LINES) {
    if ('divider' in line) {
      const d = document.createElement('div');
      d.className = 'divider';
      portrait.appendChild(d);
      continue;
    }
    if (line.optional && !show[line.optional]) {
      skipped.push(line.key);
      continue;
    }
    const text = lineText(data, show, line.key);
    if (!text) {
      skipped.push(line.key);
      continue;
    }
    const el = document.createElement('div');
    el.className = 'ln';
    el.dataset.key = line.key;
    el.style.fontFamily = line.key === 'sn' ? FONT_MONO : FONT_SANS;
    el.style.fontWeight = line.bold ? '700' : '400';
    el.dataset.full = text;
    el.textContent = text;
    el.dataset.base = String(line.base);
    el.dataset.max = String(line.max);
    el.dataset.wrap = String(line.wrap);
    el.dataset.floor = String(line.floor);
    portrait.appendChild(el);
  }

  // 码组先占个空位：它的位置（文字之后）与"文字占了多长"都要等挂进文档、fit 过才知道
  const syms = document.createElement('div');
  syms.className = 'syms';
  portrait.appendChild(syms);

  page.appendChild(portrait);
  page.dataset.skipped = skipped.join('、');
  PENDING.set(page, { data, show, skipped });
  return page;
}

/**
 * 量过文字之后把码组装上。必须在 `buildLabel` 的节点已挂进文档、且 `fitLabel` 跑过之后调用。
 *
 * 版式（他 2026-12-25 定的三步，画面不留空角）：
 * 1. **先当没有条码**：文字通宽排、二维码跟在文字后面。短边槽 = 内容宽 25.9 − 条带 7.4
 *    = 18.6mm → 二维码 **恒定 18.5mm**（版本锁在 `LABEL.qr.fixedVersion`，两侧空白又与点宽无关，
 *    所以既不随 SN 长短跳、也不随点宽降）—— 这是"二维码不能被挤"那条硬约束的落点；
 * 2. 条码**插进纸远端那一条带**（绝对定位，黑条末端贴着纸边那侧、与二维码同一条线，
 *    末端静区取消），长度几乎可以给到整条长边：文字不是必须通宽，与带子相交的行会让宽下来
 *    跟它并排（他 2026-12-25："此时 100 的长度空间还没有用完，还可以继续挤占"）；
 * 3. **与这条带相交的那几行文字与那条分隔线**让宽到 18.6mm，其余行照旧通宽 —— 角落由条码
 *    自己填，所以既不留白、也不为了条码把整栏文字从头到尾压窄。
 */
export function layoutCodes(page: HTMLElement): void {
  const pending = PENDING.get(page);
  const portrait = page.querySelector<HTMLElement>('.portrait');
  const syms = page.querySelector<HTMLElement>('.syms');
  if (!pending || !portrait || !syms) return;
  const { data, show, skipped } = pending;
  const warn: string[] = [];
  const cfg = labelTemplate().barcode;
  const pxToMm = (v: number) => (v / 96) * 25.4;
  const mmToPx = (v: number) => (v * 96) / 25.4;
  /**
   * 内容框用 **毫米常量**算，不从像素反推：`LABEL − 2×内边距 − 页面盒子的收缩量`。
   *
   * 反推踩过两次：`clientWidth` 是整数（25.9mm 被抹成 25.65），computed 的 `width` 在
   * `border-box` 下是边框盒（113px = 29.93）而且 Chrome 已经把 29.9mm 取整成 113px，
   * 于是算出 25.898 —— 槽 20.498，`20.498 / 41 / 0.125 = 3.9996`，floor 之后二维码从
   * 0.5mm 掉到 0.375mm（20.5 → 15.375）。**二维码槽是"正好等于某个模块宽的整数倍"的设计，
   * 差 0.002mm 就跨档**，所以这里只能用精确的毫米数。
   * 位置类量（文字占到多长、条码顶到哪）仍然量像素 —— 那些不需要精确到 0.01mm。
   */
  const cs = getComputedStyle(portrait);
  const px = (v: string) => parseFloat(v) || 0;
  const padPx = px(cs.paddingTop);
  const shrink = LABEL.pageShrinkMm;
  const padMm = labelTemplate().paddingMm;
  const cw = LABEL.heightMm - shrink - 2 * padMm;
  const cl = LABEL.widthMm - shrink - 2 * padMm;
  const gap = LABEL.gapMm;

  // ① 文字排到哪儿了（`.syms` 的 offsetTop 减去画布内边距）
  const usedByLines = pxToMm(syms.offsetTop - padPx);
  /**
   * ② 二维码槽 = 短边 − 条带（条带两侧空白与点宽无关，所以这个数不随点宽变）。
   *
   * 条码的长度上限可以给到**整条长边**：文字不是必须通宽 —— 与带子相交的行会让宽到
   * 二维码那一栏、跟条码并排站着（他 2026-12-25 指出："此时 100 的长度空间还没有用完，
   * 还可以继续挤占"；上一版这里写死"至少留 25mm 通宽文字"，于是 22 位就白降到 1 点）。
   * 只有一种情况要往回扣：文字**让宽并缩到 fit 的下限之后**，「文字 + 二维码」仍塞不进长边，
   * 那超出的一段留给通宽文字 —— 否则 fit 只能截断行，**标签缺型号比条码降密度更糟**。
   * 让宽后的行高按"栏宽与行高成反比"估（折行粒度是粗的，这里只用来定一个上限）。
   */
  const slot = cw - (barcodeBandMm(cfg) + cfg.gapToQrMm);
  /**
   * 要留给文字的到底是多少：**它能缩到多小**，不是它现在是多高。
   * 让宽后的行高 ≈ 原高 × (内容宽 ÷ 槽)，再乘 fit 的下限 `MIN_FIT_FACTOR` 才是"文字最少要占多长"
   * —— 用未缩的高算会把上限算小（80×30 纸上因此 21 位就降 1 点，实际能保到 23 位）。
   */
  const overflow = Math.max(0, usedByLines * (cw / slot) * MIN_FIT_FACTOR + slot + gap - cl);
  const cap = cl - gap - overflow;
  syms.dataset.text = usedByLines.toFixed(1);
  syms.dataset.budget = cap.toFixed(1);
  // 排查用：短边这三段到底各分到多少（槽算错时，二维码会整档掉一级模块宽）
  syms.dataset.band = barcodeBandMm(cfg).toFixed(2);
  syms.dataset.gap = String(cfg.gapToQrMm);
  syms.dataset.cw = cw.toFixed(2);
  syms.dataset.slot = slot.toFixed(2);

  const barText = show.barcode ? barcodeText(data.sn) : '';
  let bar: { dots: number; totalMm: number; svg: string } | null = null;

  if (!show.barcode) {
    skipped.push('条码');
  } else if (!barText) {
    skipped.push('条码');
  } else if (barText.length > cfg.maxLen) {
    warn.push(`SN「${barText}」${barText.length} 位 > ${cfg.maxLen}，未生成条码`);
    portrait.insertBefore(tooLongLine(), syms);
  } else {
    bar = pickBar(cfg, barText, cap);
    if (!bar) warn.push(`SN ${barText.length} 位在 ${cap.toFixed(1)}mm 里连 1 点都放不下，未生成条码`);
    else syms.dataset.dots = String(bar.dots);
  }

  // ③ 二维码：有条码时用 ② 算好的槽（两侧空白与点宽无关，所以点宽降不降都是这个数）；
  //    没条码时整条短边都归它
  const qrSlot = bar ? slot : cw;
  // 记**实际用上的**槽（没条码时就是整条内容宽），自检判"仅二维码档有没有独享短边"靠它
  syms.dataset.slot = qrSlot.toFixed(2);
  if (show.qr) {
    if (qrSlot <= 0) warn.push('短边没有余量给二维码了，二维码没生成');
    else {
      const r = qrSvg(qrText(data.sn, data.priceYuan), LABEL.qr.ec, qrSlot);
      if (!r) warn.push('二维码内容超出 v25 容量，已跳过二维码');
      else {
        // 包一层 `.qr-wrap` 是给自检一个稳定锚点（`.syms > svg` 在只画一维码时会指错元素）
        const wrap = document.createElement('div');
        wrap.className = 'qr-wrap';
        wrap.dataset.mm = String(r.mm);
        wrap.innerHTML = r.svg;
        syms.appendChild(wrap);
      }
    }
  }

  // ④ 条码挂进带子里（绝对定位 → 不占流式高度，二维码与文字的位置都不因它而变），
  //    然后逐轮把与这条带相交的文字行让宽，直到不再新增（让宽只会往下推，单调收敛）
  if (bar) {
    syms.appendChild(barBox(cfg, bar.dots, bar.totalMm, bar.svg));
    const barTopPx = padPx + mmToPx(cl - bar.totalMm);
    // 先按最终模式（撑满摊行距）排一次，再判"哪些行压到带子上"：
    // 紧凑排版下不相交的行，摊开行距之后会掉进带子里（第一版实测漏了 4 行就是这么来的）
    fitLabel(page, true);
    let narrow = 0;
    for (let i = 0; i < 4 && narrowCrossedLines(portrait, barTopPx, slot); i++) {
      fitLabel(page, true);
      narrow++;
    }
    syms.dataset.narrow = String(narrow);
  }

  if (!syms.querySelector('.qr-wrap') && !syms.querySelector('.bar-rot')) syms.remove();
  if (warn.length) portrait.dataset.warn = warn.join(' / ');
  page.dataset.skipped = skipped.join('、');
}

/** 「SN长度超出无法生成」那一行（它自己会走 fit 逐级缩字号，绝不会印到纸外） */
function tooLongLine(): HTMLElement {
  const msg = document.createElement('div');
  msg.className = 'ln';
  msg.dataset.key = '条码';
  msg.dataset.full = BARCODE_TOO_LONG_MSG;
  msg.textContent = BARCODE_TOO_LONG_MSG;
  msg.style.fontFamily = FONT_SANS;
  msg.style.fontWeight = '700';
  msg.dataset.base = '9';
  msg.dataset.max = '9';
  msg.dataset.wrap = '7';
  msg.dataset.floor = '5.5';
  return msg;
}
