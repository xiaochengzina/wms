/**
 * Code 128 编码器（零依赖，与 `code93.ts` 同一套"模块宽锁 203dpi 栅格"的渲染规则）。
 *
 * 为什么换码制：客户的激光枪**默认不开 Code 93**（很多廉价枪要在说明书里用设置条码打开），
 * 而 Code 128 几乎总是默认开启 —— 这是"扫不出来"的最常见原因，与打印质量无关。
 * 代价：Code 128 每字符 11 模块（Code 93 是 9），同样宽度下少放约 3 个字符。
 *
 * 码表来源：`jsbarcode/bin/barcodes/CODE128/constants.js` 的 `BARS`（107 项，
 * 最后一项是 13 模块的终止符）。本文件与它逐字符对拍过，见 `scripts/code128-verify.mjs`。
 *
 * 只用 Code Set B：我们的序列号在入库时已统一大写并剔除非 `[0-9A-Z]`
 * （`src/server/routes/inbound/quick.ts`、`src/shared/pastedRow.ts`），
 * 而 B 集覆盖 ASCII 32..126，够用且不需要 A/B/C 切换（切换每多一次换码符就再占 11 模块）。
 */

import { renderBarcodeSvg } from './barcode-svg';

/** 107 个符号的"条-空-条-空-条-空"宽度串；第 106 项是终止符（7 个元素，13 模块） */
const BARS = [
  '11011001100', '11001101100', '11001100110', '10010011000', '10010001100', '10001001100',
  '10011001000', '10011000100', '10001100100', '11001001000', '11001000100', '11000100100',
  '10110011100', '10011011100', '10011001110', '10111001100', '10011101100', '10011100110',
  '11001110010', '11001011100', '11001001110', '11011100100', '11001110100', '11101101110',
  '11101001100', '11100101100', '11100100110', '11101100100', '11100110100', '11100110010',
  '11011011000', '11011000110', '11000110110', '10100011000', '10001011000', '10001000110',
  '10110001000', '10001101000', '10001100010', '11010001000', '11000101000', '11000100010',
  '10110111000', '10110001110', '10001101110', '10111011000', '10111000110', '10001110110',
  '11101110110', '11010001110', '11000101110', '11011101000', '11011100010', '11011101110',
  '11101011000', '11101000110', '11100010110', '11101101000', '11101100010', '11100011010',
  '11101111010', '11001000010', '11110001010', '10100110000', '10100001100', '10010110000',
  '10010000110', '10000101100', '10000100110', '10110010000', '10110000100', '10011010000',
  '10011000010', '10000110100', '10000110010', '11000010010', '11001010000', '11110111010',
  '11000010100', '10001111010', '10100111100', '10010111100', '10010011110', '10111100100',
  '10011110100', '10011110010', '11110100100', '11110010100', '11110010010', '11011011110',
  '11011110110', '11110110110', '10101111000', '10100011110', '10001011110', '10111101000',
  '10111100010', '11110101000', '11110100010', '10111011110', '10111101110', '11101011110',
  '11110101110', '11010000100', '11010010000', '11010011100', '1100011101011',
];

export const START_B = 104;
export const STOP = 106;
export const MODULO = 103;

/** 与 code93 同规则：只接受 [0-9A-Z]（自动大写并剔除其余字符）；无有效字符返回空串 */
export function sanitize(text: string): string {
  return String(text ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

/** 字符 → Code B 值（ASCII 减 32） */
export function valueB(ch: string): number {
  return ch.charCodeAt(0) - 32;
}

/** 校验符：起始值 + Σ(位置×值)，位置从 1 开始，模 103 */
export function checksum(values: number[]): number {
  let sum = START_B;
  for (let i = 0; i < values.length; i++) sum += (i + 1) * (values[i] ?? 0);
  return sum % MODULO;
}

/** 符号序列（起始 + 数据 + 校验 + 终止） */
export function codes(text: string): number[] | null {
  const data = sanitize(text);
  if (!data) return null;
  const vals = [...data].map(valueB);
  return [START_B, ...vals, checksum(vals), STOP];
}

/**
 * 元素宽度数组（条/空交替，首元素为条）。
 * Code 128 每个符号是"条-空-条-空-条-空"，符号之间没有额外的间隔符 ——
 * 上一个符号的最后一个元素（空）与下一个符号的第一个元素（条）直接相接，
 * 所以拼接时**不能**再插空，否则整条码住。
 */
export function modules(text: string): number[] | null {
  const cs = codes(text);
  if (!cs) return null;
  const bits = cs.map((c) => BARS[c] ?? '').join('');
  if (!/^[01]+$/.test(bits)) return null;
  const out: number[] = [];
  let run = 1;
  for (let i = 1; i <= bits.length; i++) {
    if (i < bits.length && bits[i] === bits[i - 1]) run += 1;
    else {
      out.push(run);
      run = 1;
    }
  }
  // 首位必须是条（1）；不是的话说明表或拼接逻辑错了
  return bits[0] === '1' ? out : null;
}

/** 模块总数（用于算占宽） */
export function moduleCount(text: string): number {
  const m = modules(text);
  return m ? m.reduce((a, b) => a + b, 0) : 0;
}

/** 生成内联 SVG（渲染规则与 Code 93 共用 `barcode-svg.ts`） */
export function barcodeSvg(text: string, xMm: number, heightMm: number, opts?: { endQuietMm?: number }) {
  return renderBarcodeSvg(modules(text), sanitize(text), xMm, heightMm, opts);
}
