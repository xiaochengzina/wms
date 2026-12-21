/**
 * Code 93 编码器（零依赖，仅支持 [0-9A-Z]）。
 *
 * 码表取自 BWIPP 实现（bwip-js 的 code93_encs），经程序校验：每项 6 元素、
 * 元素和恒为 9 模块、47 项无重复；输出再与 bwip 逐字符对拍。
 * 不实现移位压缩——本字符集下压缩收益小且易错。
 *
 * 为什么不用已经装了的 jsbarcode：它的模块宽是按像素给的，最后由 CSS 拉伸到毫米，
 * 拉伸后条宽不是 203dpi 栅格（0.125mm）的整数倍，热敏机打出来忽宽忽窄，激光枪会解码失败。
 * 这里从源头就把模块宽锁到栅格上。
 */

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 值 0..46 的 6 元素宽度串（条-空-条-空-条-空，单位=模块）。
 *  输入只允许 0..35（[0-9A-Z]），但校验符 C/K 的取值域是 0..46，
 *  所以表必须给满 47 项——少一项就会拼出 undefined 变成废码。 */
const PATTERNS = [
  '131112', '111213', '111312', '111411', '121113', '121212',
  '121311', '111114', '131211', '141111', '211113', '211212',
  '211311', '221112', '221211', '231111', '112113', '112212',
  '112311', '122112', '132111', '111123', '111222', '111321',
  '121122', '131121', '212112', '212211', '211122', '211221',
  '221121', '222111', '112122', '112221', '122121', '123111',
  '121131', '311112', '311211', '321111', '112131', '113121',
  '211131', '121221', '312111', '311121', '122211',
];
const START = '111141'; // 二进制 101011110
const STOP = '1111411'; // 起始图案 + 终止条
/** 203dpi 的物理栅格：模块宽必须是它的整数倍 */
export const DOT_MM = 0.125;

/** 只接受 [0-9A-Z]（自动转大写并剔除其余字符）；无有效字符返回空串 */
export function sanitize(text: string): string {
  return String(text ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

// 校验符 C：权重自右向左 1..20 循环；K：在「数据+C」上按 1..15 循环；均模 47
function checkWeighted(values: number[], cycle: number): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += (values[i] ?? 0) * (((values.length - 1 - i) % cycle) + 1);
  }
  return sum % 47;
}

/** text → 元素宽度数组（条/空交替，首元素为条）；非法输入返回 null */
export function modules(text: string): number[] | null {
  const data = sanitize(text);
  if (!data) return null;
  const vals = [...data].map((c) => CHARS.indexOf(c));
  const c1 = checkWeighted(vals, 20);
  const k1 = checkWeighted([...vals, c1], 15);
  const sym = (v: number) => PATTERNS[v] ?? '';
  return (START + vals.map(sym).join('') + sym(c1) + sym(k1) + STOP).split('').map(Number);
}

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
 * 生成内联 SVG。xMm 模块宽会自动锁到 0.125mm（203dpi 栅格）的整数倍；
 * heightMm 为条高；静区取 ANSI 的 max(10X, 25% 条高)，两侧都留。
 */
export function barcodeSvg(text: string, xMm: number, heightMm: number): BarcodeSvg | null {
  const els = modules(text);
  if (!els) return null;
  const x = Math.max(1, Math.round(xMm / DOT_MM)) * DOT_MM;
  const barsMm = els.reduce((a, b) => a + b, 0) * x;
  const quiet = Math.max(10 * x, 0.25 * heightMm);
  const total = barsMm + quiet * 2;
  let p = quiet;
  let rects = '';
  for (let i = 0; i < els.length; i++) {
    const w = (els[i] ?? 0) * x;
    if (i % 2 === 0) {
      rects += `<rect x="${p.toFixed(3)}" y="0" width="${w.toFixed(3)}" height="${heightMm}"/>`;
    }
    p += w;
  }
  return {
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total.toFixed(3)} ${heightMm}" ` +
      `width="${total.toFixed(3)}mm" height="${heightMm}mm" shape-rendering="crispEdges">${rects}</svg>`,
    text: sanitize(text),
    totalMm: +total.toFixed(2),
    barsMm: +barsMm.toFixed(2),
    quietMm: +quiet.toFixed(2),
    x,
    modules: Math.round(barsMm / x),
  };
}
