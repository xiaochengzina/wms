/** 单据：入库/出库共用的形状。 */

import type { Partner, ProductRecord } from './master';

export interface InboundLine {
  id?: string;
  productId: string;
  qty: number;
  unitCostCents: number;
  unitPriceCents?: number;
  /** 响应里是这台机器所在行的序列号清单（来自子表 InboundSerial/OutboundSerial） */
  sns?: string[];
  remark?: string | null;
  product?: ProductRecord;
}

export interface Order {
  id: string;
  orderNo: string;
  type: string;
  status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED';
  partnerId?: string | null;
  partner?: Partner | null;
  warehouseId: string;
  warehouse?: { id: string; name: string } | null;
  locationId?: string | null;
  bizDate: string;
  dueDate?: string | null;
  refNo?: string | null;
  remark?: string | null;
  /** 入库人：单据 extra.handler，老数据回落到备注前缀解析（接口已归一） */
  handler?: string | null;
  totalQty: number;
  totalAmountCents: number;
  confirmedAt?: string | null;
  operator?: { id: string; displayName: string } | null;
  lines: InboundLine[];
  lineCount?: number;
  targetWarehouseId?: string | null;
}
