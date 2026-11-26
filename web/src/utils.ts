/** 前端通用小工具 */

/**
 * 解析序列号文本：支持扫码枪逐行扫入、Excel 粘贴、逗号/空格/分号分隔。
 * 统一转大写并去重，与后端 parseSnList 保持完全一致的规则。
 */
export function parseSn(text: unknown): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(text).split(/[\s,;，；、\t]+/)) {
    const sn = raw.trim().toUpperCase();
    if (!sn || seen.has(sn)) continue;
    seen.add(sn);
    out.push(sn);
  }
  return out;
}

/**
 * 库位热度色阶：antd 官方蓝 1→6 级，越深机器越多。
 * 大屏、入库选库位、库位管理三处共用同一份，保证同一个数字在任何页面都是同一个颜色。
 */
const HEAT_LEVELS = [
  { bg: '#f5faff', border: '#e6f0fa', text: '#8298b8' },
  { bg: '#e6f4ff', border: '#bae0ff', text: '#0958d9' },
  { bg: '#bae0ff', border: '#91caff', text: '#0958d9' },
  { bg: '#91caff', border: '#69b1ff', text: '#002c8c' },
  { bg: '#69b1ff', border: '#4096ff', text: '#001a52' },
  { bg: '#1677ff', border: '#0958d9', text: '#ffffff' },
];

/** 一批库位台数的热度区间；0 台是空档，不参与归一，否则一个空库位就把整批压到最浅 */
export function heatRange(qtys: number[]): { min: number; max: number } {
  const pos = qtys.filter((q) => q > 0);
  if (!pos.length) return { min: 0, max: 0 };
  return { min: Math.min(...pos), max: Math.max(...pos) };
}

/**
 * 相对归一取色：按这一批库位的 min–max 把台数摊到 1~5 档。
 *
 * 原来用绝对阈值（≤2 / ≤5 / ≤10 / ≤20），是演示数据时代的产物：仓库实际有 1600 台、
 * 每个库位 120~150 台时全部落进最后一档，"颜色越深机器越多"这条编码等于没编码。
 * max === min（比如只有一个库位）时取中间档，避免整批同色又突然跳深。
 */
export function heatColor(qty: number, range: { min: number; max: number }) {
  if (qty <= 0) return HEAT_LEVELS[0];
  const { min, max } = range;
  if (max <= min) return HEAT_LEVELS[3];
  const ratio = (qty - min) / (max - min);
  return HEAT_LEVELS[1 + Math.min(4, Math.floor(ratio * 5))];
}

/** 色阶图例用的 5 档实色（不含 0 台空档） */
export const HEAT_LEGEND = HEAT_LEVELS.slice(1);
