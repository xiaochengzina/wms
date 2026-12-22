/**
 * 「数据表」页面的本地形状与几个小工具。
 *
 * 单列出来是因为**列的渲染口径**（金额、天数、容量）在表格里、悬浮说明里、
 * 以及"另存为"时生成的名字里都要用一遍；写第二处就会漂。
 * 维度/度量的**目录本身**不在这儿 —— 那份只住 `src/shared/data-table.ts`。
 */
import { DATA_BLANK_CELL, type TableDef } from '@shared/data-table';

export type { TableDef };

export interface DataGridColumn {
  key: string;
  label: string;
  kind: 'dim' | 'count' | 'money' | 'days' | 'seats';
}

export interface DataTableResp {
  columns: DataGridColumn[];
  rows: Record<string, string | number | null>[];
  /** 分组数（不是台数） */
  total: number;
  truncated: boolean;
  /** 这一屏盖到多少台 */
  serialTotal: number;
  /** 生效的状态口径（默认只在库） */
  statuses: string[];
}

export interface SavedView {
  id: string;
  name: string;
  def: TableDef | null;
  shared: boolean;
  ownerName: string;
  builtin?: boolean;
}

/** 界面初始那张表：按型号分组、台数 + 成本金额（最常被问的两个数） */
export const INITIAL_DEF: TableDef = { dims: ['product.name'], measures: ['count', 'costCents'] };

/**
 * 一格怎么显示。
 * `seats`（容量 / 还能放几台）没设上限时是 null → 显示「不限」而不是 0，
 * 0 会被读成"这个架子放满了"。
 */
export function cellText(col: DataGridColumn, v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return col.kind === 'seats' ? '不限' : '';
  if (col.kind === 'money') return `¥${(Number(v) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (col.kind === 'days') return `${v} 天`;
  if (col.kind === 'seats') return String(v);
  if (col.kind === 'count') return Number(v).toLocaleString('zh-CN');
  return String(v);
}

/** 空值那几档（未指定 / 未归位）在表里要显眼一点，但不值得为它专门上色 */
export function isBlankDim(v: string | number | null | undefined): boolean {
  return v === DATA_BLANK_CELL;
}

/** 两张表定义是否同一张（用于"当前界面与已存视图一致时把更新按钮点亮"） */
export function defEquals(a: TableDef | null, b: TableDef | null): boolean {
  if (!a || !b) return false;
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

/** 只留写进去有意义的键：`undefined` 与 `false` 的开关不算差异，否则存过的视图永远对不上 */
function normalize(d: TableDef): TableDef {
  const f = d.filters ?? {};
  return {
    dims: d.dims,
    measures: d.measures,
    ...(d.splitStatus ? { splitStatus: true } : {}),
    ...(Object.keys(f).length ? { filters: f } : {}),
    ...(d.sort ? { sort: d.sort } : {}),
  };
}
