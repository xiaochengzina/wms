// 从 History.tsx 原样搬出（巨页拆分）：这一页的数据形状、筛选初值与下拉目录。
// 放一个文件里的理由：FlowTab / MoveTab / OrderDrawer 三块共用，抄两份就会漂。
import type { ReactNode } from 'react';
import { App as AntApp } from 'antd';
import type { Dayjs } from 'dayjs';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES } from '@shared/constants';


/** 后端导出接口的条数上限（超过只给最近的一部分） */
export const EXPORT_MAX = LIMITS.exportRows;

export type MsgApi = ReturnType<typeof AntApp.useApp>['message'];

/** 出入库记录行（/history 聚合入库单 + 出库单后的形状） */
export interface FlowRow {
  id: string;
  direction: 'IN' | 'OUT';
  orderNo: string;
  type: string;
  typeLabel: string;
  status: string;
  bizDate: string;
  confirmedAt?: string | null;
  createdAt: string;
  totalQty: number;
  totalAmountCents: number;
  warehouse: string;
  operator: string;
  partner: string;
  productNames: string[];
  products?: { name?: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null }[];
  sns: string[];
  /** 入库人：单据 extra.handler（Excel 第 8 列），与「操作人 = 系统账号」是两回事 */
  handler: string | null;
  remark: string;
}

/** 库位移动记录行（/history/moves）：后端读 LocationMove 业务表，按 batch 折叠成"一次操作" */
export interface MoveRow {
  id: string;
  at: string;
  operator: string;
  from: string;
  to: string;
  count: number;
  sns: string[];
  warehouse: string;
}

export interface FlowForm {
  direction: string;
  status: string;
  type: string;
  keyword: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

export interface MoveForm {
  keyword: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

export const INITIAL_FLOW: FlowForm = { direction: 'ALL', status: 'ALL', type: 'ALL', keyword: '', range: null };
export const INITIAL_MOVE: MoveForm = { keyword: '', range: null };

/** 状态筛选：后端支持 ALL / VALID（排除作废）/ CANCELLED（只看作废） */
export const STATUS_OPTIONS = [
  { value: 'ALL', label: '全部状态' },
  { value: 'VALID', label: '排除已作废' },
  { value: 'CANCELLED', label: '只看已作废' },
];

/**
 * 类型下拉：入库类型 + 出库类型。
 * value 带方向前缀（IN:/OUT:）—— TRANSFER 与 OTHER 在两张表里同名，
 * 裸值既会让 option key 重复，也会把另一个方向的单据一起筛进来。后端 /history 认这个前缀。
 */
export const TYPE_OPTIONS = [
  { value: 'ALL', label: '全部类型' },
  ...Object.entries(INBOUND_TYPES).map(([key, meta]) => ({ value: `IN:${key}`, label: `入库·${meta.label}` })),
  ...Object.entries(OUTBOUND_TYPES).map(([key, meta]) => ({ value: `OUT:${key}`, label: `出库·${meta.label}` })),
];

// ------------------------------------------------------------------ 单据详情抽屉

/** 详情就是一张四列表：单据信息占 6 行，每条明细再占 3 行 */
export type DocRow = {
  key: string;
  kind: 'kv' | 'section';
  k1?: ReactNode;
  v1?: ReactNode;
  k2?: ReactNode;
  v2?: ReactNode;
  text?: string;
};
