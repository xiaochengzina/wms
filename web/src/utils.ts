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

/** 库位数量的配色，大屏和入库页共用 */
export function qtyColor(qty: number): { background: string; border: string; color: string } {
  if (qty <= 0) return { background: '#f5f7fa', border: '1px solid #e4e9f0', color: '#93a3b8' };
  if (qty <= 2) return { background: '#e8f3ff', border: '1px solid #b7d8ff', color: '#1668dc' };
  if (qty <= 5) return { background: '#d0e6ff', border: '1px solid #7fbcf7', color: '#0d4fa8' };
  return { background: '#a8d3ff', border: '1px solid #4a9ded', color: '#06325f' };
}
