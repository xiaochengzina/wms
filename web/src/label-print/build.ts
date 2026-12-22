/**
 * 建一张标签：竖版 30×100 画布 → 行 → 分隔线 → 码组，排完交给 fit.ts 自适应。
 *
 * 这里只**建 DOM 并量纸**，不做缩放（缩放是 fitLabel 的事，调用方负责在它之后跑）。
 * mm 数全部来自 `web/src/label.ts` 的 LABEL：applyPaper 把它们写进 :root 的 CSS 变量，
 * label.css 里同名变量只是兜底，@page 也从这里生成 —— 换纸不需要改第二个地方。
 */
import qrcode from 'qrcode-generator';
import {
  barcodeBandMm,
  barcodeDotsFor,
  barcodeText,
  FONT_MONO,
  FONT_SANS,
  formatLabelTime,
  formatMoney,
  LABEL,
  labelTemplate,
  LINES,
  qrText,
  type LabelData,
  type LabelShow,
} from '../label';
import { barcodeSvg as barcodeSvg93 } from './code93';
import { barcodeSvg as barcodeSvg128 } from './code128';

/** 按当前档的码制取编码器（渲染规则两边共用 `barcode-svg.ts`，不会走样） */
function barcodeSvgOf(cfg: { symbology: 'code93' | 'code128'; moduleDots: number; heightMm: number }, text: string) {
  const xMm = cfg.moduleDots * LABEL.dotMm;
  return cfg.symbology === 'code128'
    ? barcodeSvg128(text, xMm, cfg.heightMm)
    : barcodeSvg93(text, xMm, cfg.heightMm);
}

let paperApplied: string | null = null;

/** 把 LABEL 的 mm 数落到 :root 与 @page（换版式要重写，所以守卫按档名而不是"跑过没有"） */
export function applyPaper(): void {
  const t = labelTemplate();
  if (paperApplied === t.id) return;
  const root = document.documentElement.style;
  root.setProperty('--sheetW', `${LABEL.widthMm}mm`);
  root.setProperty('--sheetH', `${LABEL.heightMm}mm`);
  root.setProperty('--labelPad', `${t.paddingMm}mm`);
  root.setProperty('--labelGap', `${LABEL.gapMm}mm`);

  let style = document.getElementById('wms-label-page');
  if (!style) {
    style = document.createElement('style');
    style.id = 'wms-label-page';
    document.head.appendChild(style);
  }
  style.textContent = `@page { size: ${LABEL.widthMm}mm ${LABEL.heightMm}mm; margin: ${LABEL.pageMarginMm}mm; }`;
  paperApplied = t.id;
}

/** 内容区宽（毫米）= 纸短边 − 2×内边距。码组与行的可用宽度都受它限制 */
function contentWidthMm(): number {
  return LABEL.heightMm - 2 * labelTemplate().paddingMm;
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
 * 生成 QR 的内联 SVG；返回 null 表示 v1..v25 都装不下。
 * 模块宽锁到 203dpi 栅格（0.125mm）的整数倍且不超槽宽 —— 和一维码同一个道理。
 */
export function qrSvg(text: string, ec: 'L' | 'M' | 'Q' | 'H', slotMm: number) {
  // 这个库的 ESM 版默认按「每字符取低字节」编码，中文会静默编成废码
  // （扫得出内容但不是原字符）。UTF-8 编码函数只在它的 CJS 版里有，
  // 所以自己接上 —— 与库内 CJS 那份等价，且浏览器端一定有 TextEncoder。
  qrcode.stringToBytes = (s: string) => Array.from(new TextEncoder().encode(s));
  let q: ReturnType<typeof qrcode> | null = null;
  for (let v = 1; v <= 25 && !q; v++) {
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
  const x = Math.max(1, Math.floor(slotMm / n / dot)) * dot;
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

function buildSymbols(data: LabelData, show: LabelShow, skipped: string[]): HTMLElement | DocumentFragment | null {
  if (!show.qr && !show.barcode) return null;
  const contentW = contentWidthMm();
  if (contentW <= 0) return null;
  const cfg = labelTemplate().barcode;
  /**
   * 一维码转 90° 时，短边方向先被它吃掉一条带（条高 + 上下静区），
   * 二维码只能用剩下的那段 —— 这就是"完整 SN 与 18mm 二维码能同张共存"的全部代价分配。
   *
   * **先定序列号与模块宽，再算条带**：静区 = max(10X, 25% 条高) 随模块宽变
   * （2 点时 2.5mm、1 点时 1.25mm），所以条带宽度也跟着变 —— 超长号降到 1 点后
   * 二维码反而能更大一点。顺序写反会得到"按 2 点留了 8.5mm、实际只用了 6mm"的空带。
   */
  const stacked = show.barcode && cfg.alongLongEdge;
  const barText = show.barcode ? barcodeText(data.sn) : '';
  const eff: typeof cfg = { ...cfg, moduleDots: barText ? barcodeDotsFor(cfg, barText.length) : cfg.moduleDots };
  const band = stacked ? barcodeBandMm(eff) + eff.gapToQrMm : 0;
  const slot = contentW - band;

  const g = document.createElement('div');
  g.className = 'syms';
  g.style.width = `${contentW.toFixed(2)}mm`;
  // 静区本身就是间隔，另留间距只是从二维码身上扣肉（见 label.ts 注意事项 3）
  if (stacked) {
    g.style.gap = `${eff.gapToQrMm}mm`;
    /**
     * **叠放靠的是画布横排**：画布整体转了 90°，所以画布的 X 轴 = 纸的短边、画布的 Y 轴 = 纸的长边。
     * `.syms` 默认是 column（沿画布 Y 排 = 纸面上左右并排），那正是第一版打错的样子
     * —— 一维码跑到二维码的左边而不是上面。改成 row 让两者沿纸短边相加；
     * 再用 `row-reverse` 是因为画布 +X 落在纸的**下方**，DOM 顺序 [一维码, 二维码] 直接排
     * 会得到"码在下、条在上"的反效果。
     * 交叉轴 `flex-start` = 画布顶 = 纸面靠左（贴着文字那一侧），不会把码甩到纸边外。
     */
    g.style.flexDirection = 'row-reverse';
    // 交叉轴（画布 Y = 纸的长边）**居中**：二维码落在一维码的正中间，
    // 而不是贴着某一头 —— 他 2026-12-22 画草图点名的就是这个（先要求起笔对齐，后改成居中）
    g.style.alignItems = 'center';
  }
  const warn: string[] = [];
  let tooLong = false;

  if (show.barcode) {
    const text = barText;
    if (!text) {
      skipped.push('条码');
    } else if (text.length > cfg.maxLen) {
      // 超过上限就放弃条码：再长必然顶出纸外或挤掉二维码。
      // 不静默跳过——在原位置放一行提示，它会走 fit 自动缩字号，绝不会印到纸外
      tooLong = true;
      warn.push(`SN「${text}」${text.length} 位 > ${cfg.maxLen}，未生成条码`);
    } else {
      const r = barcodeSvgOf(eff, text);
      if (r) {
        const box = document.createElement('div');
        if (eff.alongLongEdge) {
          // 容器按"转置后"的外形占位：宽 = 条高 + 静区，长 = 条码长度（沿画布高 = 纸长边）
          box.className = 'bar-rot';
          box.style.width = `${barcodeBandMm(eff)}mm`;
          box.style.height = `${r.totalMm.toFixed(2)}mm`;
        } else {
          box.style.height = `${eff.heightMm}mm`;
          box.style.width = `${r.totalMm.toFixed(2)}mm`;
        }
        box.innerHTML = r.svg;
        g.appendChild(box);
      } else {
        warn.push('条码生成失败（内容含不支持字符？）');
      }
    }
  }

  if (show.qr) {
    if (slot <= 0) warn.push('一维码把短边占满了，二维码没生成');
    else {
      const r = qrSvg(qrText(data.sn, data.priceYuan), LABEL.qr.ec, slot);
      if (!r) warn.push('二维码内容超出 v25 容量，已跳过二维码');
      else if (stacked) {
        // 叠放档包一层是为了让自检能稳定找到它（`.syms > svg` 在旧版档里既可能是二维码
        // 也可能是一维码的占位 div）；居中对齐由容器的 alignItems 负责，这里不再加 margin
        const wrap = document.createElement('div');
        wrap.className = 'qr-wrap';
        wrap.innerHTML = r.svg;
        g.appendChild(wrap);
      } else g.insertAdjacentHTML('beforeend', r.svg);
    }
  }

  if (!g.childNodes.length && !tooLong) return null;
  if (warn.length) g.dataset.warn = warn.join(' / ');
  if (!tooLong) return g;

  const frag = document.createDocumentFragment();
  const msg = document.createElement('div');
  msg.className = 'ln';
  msg.dataset.key = '条码';
  msg.dataset.full = BARCODE_TOO_LONG_MSG;
  msg.textContent = BARCODE_TOO_LONG_MSG;
  msg.style.fontFamily = FONT_SANS;
  msg.style.fontWeight = '700';
  // 基准给足，放不下交给 fit 逐级缩到 floor
  msg.dataset.base = '9';
  msg.dataset.max = '9';
  msg.dataset.wrap = '7';
  msg.dataset.floor = '5.5';
  frag.appendChild(msg);
  if (g.childNodes.length) frag.appendChild(g);
  return frag;
}

/** 建一张标签（未 fit）。空掉的行记在 dataset.skipped 上，给自检读 */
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

  const syms = buildSymbols(data, show, skipped);
  if (syms) portrait.appendChild(syms);

  page.appendChild(portrait);
  page.dataset.skipped = skipped.join('、');
  return page;
}
