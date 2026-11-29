/**
 * 库存盘点页共用的类型、状态字典与两个数字（从 `Stocktake.tsx` 原样搬出，一字未改）。
 *
 * 依据同前几刀：状态层、列表、抽屉三处都要用它们，住在页面根文件里就会造成反向依赖。
 */
import { LIMITS } from '@shared/constants';
import type { ApiError } from '../../api';

/* ------------------------------------------------------------------ 类型 */

export interface Stat {
  expected: number;
  scanned: number;
  scannedExpected: number;
  missing: number;
  extra: number;
}

export interface StocktakeRow {
  id: string;
  code: string;
  status: string;
  warehouseName: string;
  /** 详情接口返回整行，带 warehouseId —— 「按盘亏开单」要用它建出库单 */
  warehouseId?: string;
  locationCode: string | null;
  locationName: string | null;
  remark?: string | null;
  createdAt: string;
  finishedAt?: string | null;
  stat: Stat;
}

export interface StocktakeItem {
  id: string;
  sn: string;
  productName?: string | null;
  /** 明细行快照的商品 id，「按盘亏开单」按它分组 */
  productId?: string | null;
  /** 接口按 productId 现查挂上来的配置，盘点时用来确认"这台是不是那台" */
  product?: { name?: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null;
  expected: boolean;
  scannedAt?: string | null;
}

export interface StocktakeDetail extends StocktakeRow {
  items: StocktakeItem[];
}

export interface ScanResult {
  updated: number;
  added: number;
  stat: Stat;
}

export interface CreateValues {
  warehouseId: string;
  locationId?: string | null;
  remark?: string;
}

export type ItemFilter = 'all' | 'missing' | 'extra' | 'scanned';

/* ------------------------------------------------------------------ 常量 */

export type TakeStatusKey = 'DRAFT' | 'DONE' | 'CANCELLED';

export const TAKE_STATUS: Record<TakeStatusKey, { label: string; color: string }> = {
  DRAFT: { label: '进行中', color: 'processing' },
  DONE: { label: '已完成', color: 'success' },
  CANCELLED: { label: '已作废', color: 'default' },
};

/**
 * 接口回来的状态是 string，可能不在字典里（后端加了新状态而前端没跟上），
 * 所以这里显式返回"可能没有"，让渲染处保留 `?? st.status` 的兜底文案。
 * 不写成 `Record<string, …>` 是因为那样连 `TAKE_STATUS.DRAFT` 这种具名取值也变成可能没有。
 */
export const takeStatusMeta = (s: string): { label: string; color: string } | undefined =>
  Object.hasOwn(TAKE_STATUS, s) ? TAKE_STATUS[s as TakeStatusKey] : undefined;

export const STATUS_OPTIONS = [
  { value: 'ALL', label: '全部状态' },
  { value: 'DRAFT', label: TAKE_STATUS.DRAFT.label },
  { value: 'DONE', label: TAKE_STATUS.DONE.label },
  { value: 'CANCELLED', label: TAKE_STATUS.CANCELLED.label },
];

export const errText = (err: unknown) => (err as ApiError).message || '操作失败，请稍后重试';

/**
 * 一次可登记的扫码条数：与后端 `routes/stocktakes.ts` 同一个出处（`LIMITS.stocktakeScan`），
 * 超过就是 400。数字写在 shared 里，界面提示和后端校验不会各说各话。
 */
export const SCAN_LIMIT = LIMITS.stocktakeScan;
