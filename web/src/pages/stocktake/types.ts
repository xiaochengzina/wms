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
  /** 专项盘点条件；普通盘点为 null */
  filter?: SpecFilter | null;
  remark?: string | null;
  createdAt: string;
  finishedAt?: string | null;
  stat: Stat;
}

/** 明细行「配置」列要拼的那几项（与接口 select 的字段一一对应） */
export interface SpecProduct {
  id: string;
  name?: string;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
}

export interface StocktakeItem {
  id: string;
  sn: string;
  productName?: string | null;
  /** 明细行快照的商品 id，「按盘亏开单」按它分组，「配置」列按它查 `products` */
  productId?: string | null;
  expected: boolean;
  scannedAt?: string | null;
}

/** 专项盘点的配置筛选（五项全空 = 普通盘点） */
export interface SpecFilter {
  model?: string | null;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
}

/** 专项筛选五项的中文名：抽屉标题与列表标签共用这一份，别各写一遍 */
export const SPEC_LABELS: Record<string, string> = {
  model: '机型',
  cpu: 'CPU',
  gpu: '显卡',
  ram: '内存',
  disk: '硬盘',
};

/** 一个库位上这批机器的台数（建单前预览与盘点中导航共用） */
export interface LocationHint {
  id: string;
  code: string;
  name: string;
  qty: number;
  /** 仅盘点中的导航有：其中已扫了几台 */
  scanned?: number;
}

/** `GET /stocktakes/match-preview` 的返回 */
export interface MatchPreview {
  qty: number;
  locationCount: number;
  locations: LocationHint[];
  /** 符合专项条件但没挂库位的机器（未归位） */
  unassigned: number;
}

export interface StocktakeDetail extends StocktakeRow {
  items: StocktakeItem[];
  /**
   * 明细里出现过的商品的配置表（**去重一份**，接口不再逐行挂 `product`）。
   * 明细行按 `productId` 查这张表 —— 整仓 6000 台时这决定详情响应是 0.9MB 还是 1.9MB（审查 P2-20）。
   */
  products?: SpecProduct[];
  /** 建单时存的专项条件；普通盘点为 null */
  filter?: SpecFilter | null;
  /** 进行中才有：按库位分组的「应盘 / 已扫」，没盘完的排前面 */
  locationHints?: { locations: LocationHint[]; unassigned: number; unknown?: number } | null;
}

export interface ScanResult {
  updated: number;
  added: number;
  /** 专项盘点里被拦下的机器：系统有这台，但不符合本次条件，未计入 */
  rejected?: { sn: string; label: string }[];
  stat: Stat;
}

export interface CreateValues {
  warehouseId: string;
  locationId?: string | null;
  remark?: string;
  /** 专项条件；全空就按普通盘点建单 */
  filter?: SpecFilter;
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
