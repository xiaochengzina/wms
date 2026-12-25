/**
 * 一维码 SVG 渲染（码制无关）。
 *
 * 从 `code93.ts` 里抽出来：Code 93 与 Code 128 的差别只在"元素宽度数组怎么算"，
 * 而"模块宽锁到 203dpi 栅格、静区按 ANSI max(10X, 25% 条高)、输出内联 SVG"这三件事必须完全一样。
 * 留两份实现的话，改一处忘另一处的表现是"某一种码制打出来忽宽忽窄，激光枪解不了"
 * —— 这类错在屏幕上看不出来，只有到打印机前才发现。
 */
import { LABEL } from '../label';

export interface BarcodeSvg {
  svg: string;
  text: string;
  totalMm: number;
  barsMm: number;
  quietMm: number;
  x: number;
  modules: number;
}

/**
 * @param elements 元素宽度（条/空交替，首元素必须是条），单位=模块
 * @param xMm 期望的模块宽，会自动锁到 `LABEL.dotMm`（0.125mm = 203dpi 一个点）的整数倍
 * @param heightMm 条高
 * @param opts.endQuietMm **末端**静区（默认与首端同量）。标签上条码的末端是贴着纸边那一头，
 *   而纸边本身有 2mm 安全边距是空白的 —— 再画一段静区只是把黑条往回顶，
 *   结果就是"黑条比二维码短一截、两条线对不齐"（他 2026-12-25 要求取消这一端）。
 *   首端静区保留：那一头挨着文字，是激光枪进枪的一侧。
 */
export function renderBarcodeSvg(
  elements: number[] | null,
  text: string,
  xMm: number,
  heightMm: number,
  opts?: { endQuietMm?: number },
): BarcodeSvg | null {
  if (!elements || !elements.length) return null;
  const x = Math.max(1, Math.round(xMm / LABEL.dotMm)) * LABEL.dotMm;
  const barsMm = elements.reduce((a, b) => a + b, 0) * x;
  const quiet = Math.max(10 * x, 0.25 * heightMm);
  const quietEnd = opts?.endQuietMm ?? quiet;
  const total = barsMm + quiet + quietEnd;
  let p = quiet;
  let rects = '';
  for (let i = 0; i < elements.length; i++) {
    const w = (elements[i] ?? 0) * x;
    if (i % 2 === 0) rects += `<rect x="${p.toFixed(3)}" y="0" width="${w.toFixed(3)}" height="${heightMm}"/>`;
    p += w;
  }
  return {
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total.toFixed(3)} ${heightMm}" ` +
      `width="${total.toFixed(3)}mm" height="${heightMm}mm" shape-rendering="crispEdges">${rects}</svg>`,
    text,
    totalMm: +total.toFixed(2),
    barsMm: +barsMm.toFixed(2),
    quietMm: +quiet.toFixed(2),
    x,
    modules: Math.round(barsMm / x),
  };
}
