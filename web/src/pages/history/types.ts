// 从 History.tsx 原样搬出（巨页拆分）：这一页的数据形状、筛选初值与下拉目录。
// 放一个文件里的理由：FlowTab / MoveTab / OrderDrawer 三块共用，抄两份就会漂。
import type { ReactNode } from 'react';
import { App as AntApp } from 'antd';
import type { Dayjs } from 'dayjs';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES } from '@shared/constants';
import { snTokens } from '@shared/sn-list';
import { SERIAL_EDIT_HISTORY } from '@shared/serial-edit';


/** 后端导出接口的条数上限（超过只给最近的一部分） */
export const EXPORT_MAX = LIMITS.exportRows;

export type MsgApi = ReturnType<typeof AntApp.useApp>['message'];

/**
 * 出入库记录行（/history 展开入库单 + 出库单后的形状）。
 *
 * **一行 = 一台机器**：同一张单拆出来的几行共用同一个 `confirmedAt`（界面上就是同一秒），
 * `snIndex`/`snCount` 是"这台在该单的第几台"。作废/撤销作用在 `orderId` 上（单据才是记账单位）。
 */
export interface FlowRow {
  /** 行键：单据 id + 序列号 */
  id: string;
  /** 单据 id：详情抽屉与整单作废用它 */
  orderId: string;
  /** `'IN' | 'OUT'` 是两张单据表；第三个值是「库内操作」（改档案，既不是进也不是出） */
  direction: 'IN' | 'OUT' | typeof SERIAL_EDIT_HISTORY.direction;
  orderNo: string;
  type: string;
  typeLabel: string;
  status: string;
  bizDate: string;
  confirmedAt?: string | null;
  createdAt: string;
  bookedAt?: string | null;
  /** 这条记录的机器；只填了台数还没落号的单是 null */
  sn: string | null;
  snIndex: number;
  snCount: number;
  qty: number;
  /**
   * 单台金额（分）；无序列号的那一行是整单合计。
   * null = 这一行不涉及金额（库内操作改档案不动钱），渲染处留空而不是显示 ¥0.00。
   */
  amountCents: number | null;
  product?: { name?: string; sku?: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null;
  warehouse: string;
  operator: string;
  partner: string;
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
  /** 批量序列号原文（粘贴的一列）；提交前用 `parseSns` 切成数组 */
  sns: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

export interface MoveForm {
  keyword: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

export const INITIAL_FLOW: FlowForm = { direction: 'ALL', status: 'ALL', type: 'ALL', keyword: '', sns: '', range: null };

/**
 * 批量序列号的分隔：逗号/分号/空白/换行都算（从 Excel 粘一列最常见）。
 * 口径在 `@shared/sn-list`，与后端 `/history?sns=` 共用一份 —— 这句「按 N 个序列号查」的 N
 * 和界面那句"超过 500 个请分批"都必须数出与后端同一个集合，各写一条正则就会漂。
 */
export function parseSns(text: string | undefined): string[] {
  return snTokens(text);
}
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
  // 库内操作不是单据，没有 IN:/OUT: 前缀可拼（`splitType` 认不出来就整串当类型值比对）
  { value: SERIAL_EDIT_HISTORY.type, label: `库内·${SERIAL_EDIT_HISTORY.typeLabel}` },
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
