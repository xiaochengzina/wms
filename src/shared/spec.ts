/**
 * 配置一行：`CPU · 显卡 · 内存/硬盘`，显卡留空显示「核显」。
 *
 * 前后端共用同一份拼法（表格列、导出 Excel、标签都要展示它）。
 * 之前各处手拼字符串，漏掉 gpu 这种错就是这么来的，所以只留这一个出处。
 *
 * 全站凡是要认机的表格都用这一列；两个例外按细分口径拆列展示：
 * 库位查询（要按 CPU/显卡/内存/硬盘分别筛）、在库机型统计（本身按配置维度分组）。
 */

export interface SpecFields {
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
}

export function specLine(p?: SpecFields | null): string {
  if (!p) return '';
  const head = [p.cpu, p.gpu || '核显'].filter(Boolean).join(' · ');
  const mem = [p.ram, p.disk].filter(Boolean).join('/');
  return [head, mem].filter(Boolean).join(' · ');
}
