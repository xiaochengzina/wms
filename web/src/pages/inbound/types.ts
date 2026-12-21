/**
 * 电脑入库页的类型（从 `Inbound.tsx` 切出来，字段未改）。
 *
 * 单独立一份是因为 `inbound/InboundPanels.tsx` 原来 `import type { QuickResult } from '../Inbound'`
 * —— 面板反向依赖页面根文件。搬家时页面根文件会变薄、类型跟着动就会断，
 * 所以把类型放在谁都能引的位置，依赖方向变成 页面 / 面板 / 状态层 → types。
 */
import type dayjs from 'dayjs';

/** POST /inbound/quick 的返回（costYuan / inboundAt / handler / remark 为前端补齐，仅用于打标签） */
export interface QuickResult {
  orderId?: string;
  orderNo: string;
  sn: string;
  model: string;
  product: { sku: string; name: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null };
  /** 未归位入库时为 null */
  location: { code: string; name: string } | null;
  createdProduct: boolean;
  costYuan?: number | null;
  inboundAt?: string;
  handler?: string | null;
  remark?: string | null;
}

/** POST /stock/resolve 的单条结果 */
export interface ResolveItem {
  sn: string;
  found: boolean;
  status?: string;
  location?: { code: string } | null;
}

/** ②核对信息 那张表单的值（与 POST /inbound/quick 的入参一一对应） */
export interface InboundForm {
  date?: dayjs.Dayjs | null;
  model: string;
  cpu?: string;
  gpu?: string;
  ram?: string;
  disk?: string;
  costYuan?: number | null;
  sn: string;
  handler?: string;
  remark?: string;
}
