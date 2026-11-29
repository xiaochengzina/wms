/**
 * 待还清单共用的类型与两个小判据（从 `Loans.tsx` 切出来，字段与文案未改）。
 *
 * 依据同 Inbound / Users：跨文件要用的类型不能住在页面根文件里，否则状态层与组件
 * 只能反向 `from '../Loans'` 引它，而根文件正是这一刀要变薄的那个。
 */
import { OUTBOUND_TYPES } from '@shared/constants';
import type { Paged } from '../../types';

export type LoanKind = 'LOAN' | 'REPAIR';

export interface LoanRow {
  id: string;
  sn: string;
  status: string;
  kind: LoanKind;
  kindLabel: string;
  product?: { id: string; sku: string; name: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null;
  costCents?: number | null;
  orderNo?: string | null;
  borrowedAt?: string | null;
  dueDate?: string | null;
  overdue: boolean;
  overdueDays: number;
  daysLeft: number | null;
  dueSoon: boolean;
  customer?: string | null;
  customerPhone?: string | null;
  sourceWarehouse?: string | null;
  remark?: string | null;
}

export interface LoanSummary {
  total: number;
  loaned: number;
  repair: number;
  overdue: number;
  dueSoon: number;
  noDueDate: number;
}

export interface LoanResp extends Paged<LoanRow> {
  summary: LoanSummary;
}

export interface ReturnResp {
  orderId: string;
  orderNo: string;
  sn: string;
  inboundType: string;
  kind: LoanKind;
  backLabel: string;
  location: { id: string; code: string; name: string };
}

export interface Filters {
  q: string;
  /** '' = 全部；'1' = 只看逾期（后端 overdue=1） */
  overdue: string;
}

export const INITIAL: Filters = { q: '', overdue: '' };

/** 类型的中文标签取自出库类型字典（借出 / 送修） */
export const kindLabel = (r: LoanRow) => OUTBOUND_TYPES[r.kind]?.label ?? r.kindLabel;

/** 归还是叫「归还」还是「返库」，全站只按 kind 判断一次 */
export const backVerb = (kind: LoanKind) => (kind === 'REPAIR' ? '返库' : '归还');
