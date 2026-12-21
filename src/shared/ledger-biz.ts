/**
 * 流水 `bizType` 的取值与中文名（从 `constants.ts` 搬出，逐字未改）。
 *
 * 搬的理由：`constants.ts` 加进 `outboundRequiredPermissions` 之后顶破 400 行软上限。
 * 按依赖切最干净的一刀就是这块 —— 它是"流水记账口径"，只有单据类型表、
 * 履历时间轴与造数脚本用得到，和角色/权限/限额那份互不依赖。
 * 中文名仍然读 `constants.ts` 的 INBOUND_TYPES / OUTBOUND_TYPES（那两份是单据类型的出处，
 * 不在这里重抄一遍）。
 */
import { INBOUND_TYPES, OUTBOUND_TYPES } from './constants.ts';

/** 这类状态要用哪种入库类型收回来 */
export const INBOUND_BIZ_TYPE = {
  PURCHASE: 'PURCHASE_IN',
  RETURN: 'RETURN_IN',
  LOAN_BACK: 'RETURN_IN_LOAN',
  REPAIR_BACK: 'REPAIR_IN',
  /**
   * 这不是"调拨入库单"的类型 —— 入库单据里没有 TRANSFER 这一种（见 INBOUND_TYPES 上方注释）。
   * 它是「调拨出库」那张单写进来的**第二条腿**（转入腿）的流水 bizType，
   * 由 confirmOutboundOrder 直接写，不经过任何入库单据。
   */
  TRANSFER: 'TRANSFER_IN',
  OTHER: 'ADJUST_IN',
} as const;

export const OUTBOUND_BIZ_TYPE = {
  SALE: 'SALE_OUT',
  LOAN: 'LOAN_OUT',
  REPAIR: 'REPAIR_OUT',
  SCRAP: 'SCRAP_OUT',
  TRANSFER: 'TRANSFER_OUT',
  OTHER: 'ADJUST_OUT',
} as const;

/**
 * 流水 `bizType` 的中文名 —— 「单据中心」的履历时间轴靠它把 `PURCHASE_IN` 翻成"采购入库"。
 *
 * 大部分由两张映射表反向推出来（单据类型的中文名已经在那儿了，不在这里重抄一遍），
 * 只有三处必须单独交代：撤销腿、以及调拨的两条腿（入库单里没有 TRANSFER 这个类型，
 * 名字只能由流水自己说）。
 *
 * 类型写成 `Record<BizTypeValue, string>` 是故意的：**新增流水类型却没配中文名 = 编译错误**，
 * 而不是界面上赫然显示一个 `SCRAP_OUT_X` 让人猜。
 */
type InboundBizValue = (typeof INBOUND_BIZ_TYPE)[keyof typeof INBOUND_BIZ_TYPE];
type OutboundBizValue = (typeof OUTBOUND_BIZ_TYPE)[keyof typeof OUTBOUND_BIZ_TYPE];
export type BizTypeValue = InboundBizValue | OutboundBizValue | 'REVERSE_IN' | 'REVERSE_OUT'
  /**
   * 机器换绑到另一个型号时的那一对腿。它们**不属于任何单据**（改档案不是一个业务单据），
   * 由 `services/stock/respec.ts` 直接写，bizNo 存的是变更批次号（= `SerialEdit.batch`）。
   * 只有这台机器当时**在库**才写：不在库的机器对这个型号的净贡献本来就是 0，
   * 硬补一对反而会把 A 条对账（流水重算 vs 余额）弄错。
   */
  | 'RESPEC_IN' | 'RESPEC_OUT';

export const BIZ_TYPE_LABELS: Record<BizTypeValue, string> = {
  ...Object.fromEntries(
    Object.entries(INBOUND_BIZ_TYPE).map(([k, v]) => [v, INBOUND_TYPES[k]?.label ?? (k === 'TRANSFER' ? '调拨转入' : k)]),
  ),
  ...Object.fromEntries(
    Object.entries(OUTBOUND_BIZ_TYPE).map(([k, v]) => [v, OUTBOUND_TYPES[k]?.label ?? (k === 'TRANSFER' ? '调拨转出' : k)]),
  ),
  // 撤销不是一种业务，是对某一笔的反向冲销；名字必须自己说清"撤销了什么"
  REVERSE_IN: '撤销入库',
  REVERSE_OUT: '撤销出库',
  // 改档案带出来的账：履历里这两条负责"台数为什么从旧型号挪到新型号"，
  // 「这台机器以前是什么配置」由 SerialEdit 那张表说（字段口径见 shared/serial-edit.ts）
  RESPEC_IN: '换绑型号（转入）',
  RESPEC_OUT: '换绑型号（转出）',
} as Record<BizTypeValue, string>;
