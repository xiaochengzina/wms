/** 库存：序列号、流水、大屏聚合与趋势。 */

export interface SerialItem {
  id: string;
  sn: string;
  productId: string;
  product?: {
    id: string;
    sku: string;
    name: string;
    brand?: string | null;
    model?: string | null;
    cpu?: string | null;
    gpu?: string | null;
    ram?: string | null;
    disk?: string | null;
    costCents?: number | null;
    priceCents?: number | null;
  };
  status: string;
  warehouseId?: string | null;
  warehouse?: { id: string; name: string } | null;
  location?: { id: string; code: string; name: string } | null;
  costCents: number;
  inboundOrderNo?: string | null;
  /** 入库人：入库单自己的列 `InboundOrder.handler`（接口按 列 → extra → 备注前缀 三级归一后给出） */
  handler?: string | null;
  /** 备注：跟着机器走；历史上拼过「入库人：」前缀的老数据，读接口已剥掉 */
  remark?: string | null;
  inboundAt?: string | null;
  outboundOrderNo?: string | null;
  outboundAt?: string | null;
  updatedAt: string;
  /**
   * 这个 SN 的流水履历（`/stock/serial/:sn` 才带，列表接口没有）。
   * 以前这里是 `any[]`：后端少给一个字段，界面只是那一格空着，没人发现。
   */
  timeline?: MachineTimelineItem[];
  dueDate?: string | null;
  customer?: string | null;
  overdueDays?: number | null;
}

/** 机器履历里的一条流水（字段与 `GET /stock/serial/:sn` 的 `timeline` 项一致） */
export interface MachineTimelineItem {
  at: string;
  bizType: string;
  bizNo: string | null;
  direction?: string;
  warehouse?: string | null;
  location?: string | null;
  locationName?: string | null;
  /** 库位后来被删了：与"当时就没归位"是两件事，界面要分开显示 */
  locationGone?: boolean;
  operator?: string | null;
  partner?: string | null;
  refNo?: string | null;
  dueDate?: string | null;
  product?: string | null;
  remark?: string | null;
}

export interface LedgerRow {
  id: string;
  occurredAt: string;
  qty: number;
  direction: 'IN' | 'OUT';
  bizType: string;
  bizNo: string;
  product?: {
    id: string;
    sku: string;
    name: string;
    /** 配置字段可为空：大屏「最近出入库」按「CPU · 显卡 · 内存/硬盘」拼一行 */
    cpu?: string | null;
    gpu?: string | null;
    ram?: string | null;
    disk?: string | null;
  };
  warehouse?: { name: string } | null;
  serial?: { sn: string } | null;
  operator?: { displayName: string } | null;
  remark?: string | null;
}

/**
 * 注：/api/dashboard 与 /api/stock/summary 是"界面不用、接口保留"的端点，
 * 以前这里放着 DashboardData / BalanceRow 两份没人 import 的类型，
 * 看起来像有人在用，其实早就和后端返回脱节了 —— 删掉，需要接回来时按实际返回重写。
 */

/** 大屏折线图的一天：入库/出库净额与涉及单据数 */
export interface TrendPoint {
  /** 本机时区的 YYYY-MM-DD */
  day: string;
  inQty: number;
  outQty: number;
  inOrders: number;
  outOrders: number;
}

/**
 * `/stock/screen` 的库位投影：**带实时台数，但不含档案字段**（没有 active / capacity）。
 * 和 `Location`（库位档案）是两个形状，别混用 —— 把台数当档案传，编译不过；
 * 把档案当台数传，`qty` 直接是 undefined，界面显示"0 台"却不报错。
 */
export interface ScreenLocation {
  id: string;
  code: string;
  name: string;
  warehouseId: string;
  warehouseName: string;
  qty: number;
}

/** 库存大屏的聚合数据 */
export interface ScreenData {
  updatedAt: string;
  /**
   * 近 7 个自然日的出入库净额（按服务器本机时区切日，无数据的日期补 0，恒为 7 项）。
   * 口径：流水按 direction 汇总，撤销已用反向行冲销，所以这里是净额而非开单量。
   */
  trend: TrendPoint[];
  totals: {
    qty: number;
    valueCents: number;
    productKinds: number;
    loaned: number;
    locationCount: number;
    /** 在库但没有绑定库位的机器数量，大屏必须显式提示，否则会"看不见" */
    unassigned: number;
  };
  warehouses: { id: string; code: string; name: string; qty: number }[];
  locations: ScreenLocation[];
  products: { id: string; sku: string; name: string; brand?: string | null; qty: number }[];
  /**
   * 按「型号 + CPU + 显卡」细分的在库机型（大屏展示前 8 条）。
   * 字段与后端 computeModelStats 的投影一致：这里**没有 brand** ——
   * 曾经声明了后端从不返回的字段，界面取到 undefined 也只能靠兜底蒙过去。
   */
  models: {
    name: string;
    cpu: string;
    gpu: string;
    ram: string;
    disk: string;
    qty: number;
    costCents: number;
  }[];
  /** 细分后的配置总种类数 */
  modelsTotal: number;
}
