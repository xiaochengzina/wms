/** 与后端接口对应的类型定义 */

export interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
  lastLoginAt?: string | null;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  brand?: string | null;
  model?: string | null;
  category?: string | null;
  cpu?: string | null;
  ram?: string | null;
  disk?: string | null;
  gpu?: string | null;
  screen?: string | null;
  color?: string | null;
  costCents: number;
  priceCents: number;
  minStock: number;
  remark?: string | null;
  active: boolean;
  stockQty?: number;
  serialCount?: number;
  createdAt: string;
}

export interface Partner {
  id: string;
  code: string;
  name: string;
  type: 'SUPPLIER' | 'CUSTOMER' | 'BOTH';
  contact?: string | null;
  phone?: string | null;
  address?: string | null;
  remark?: string | null;
  active: boolean;
}

export interface Location {
  id: string;
  warehouseId: string;
  code: string;
  name: string;
  active: boolean;
}

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  address?: string | null;
  manager?: string | null;
  active: boolean;
  locationCount?: number;
  serialCount?: number;
  locations?: Location[];
}

export interface InboundLine {
  id?: string;
  productId: string;
  qty: number;
  unitCostCents: number;
  unitPriceCents?: number;
  snList?: string | null;
  sns?: string[];
  remark?: string | null;
  product?: Product;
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
  /** 入库人：来自入库单 extra.handler，老数据回落到备注前缀解析（接口已归一） */
  handler?: string | null;
  inboundAt?: string | null;
  outboundOrderNo?: string | null;
  outboundAt?: string | null;
  updatedAt: string;
  timeline?: any[];
  dueDate?: string | null;
  customer?: string | null;
  overdueDays?: number | null;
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

export interface BalanceRow {
  id: string;
  qty: number;
  product: Product;
  warehouse: { id: string; code: string; name: string };
}

export interface DashboardData {
  totals: {
    products: number;
    inStockQty: number;
    inStockValueCents: number;
    todayInQty: number;
    todayOutQty: number;
    todayInOrders: number;
    todayOutOrders: number;
    loanedQty: number;
    overdueLoans: number;
  };
  statusCounts: { status: string; label: string; color: string; count: number }[];
  lowStock: { id: string; sku: string; name: string; brand?: string; minStock: number; stockQty: number }[];
  overdueLoans: { sn: string; product: string; dueDate: string; overdueDays: number; orderNo: string }[];
}

/** 大屏折线图的一天：入库/出库净额与涉及单据数 */
export interface TrendPoint {
  /** 本机时区的 YYYY-MM-DD */
  day: string;
  inQty: number;
  outQty: number;
  inOrders: number;
  outOrders: number;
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
  locations: {
    id: string;
    code: string;
    name: string;
    warehouseId: string;
    warehouseName: string;
    qty: number;
  }[];
  products: { id: string; sku: string; name: string; brand?: string | null; qty: number }[];
  /** 按「型号 + CPU + 显卡」细分的在库机型（大屏展示前 8 条） */
  models: {
    name: string;
    brand: string;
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

export interface AuditRow {
  id: string;
  at: string;
  username: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  detail?: string | null;
  ip?: string | null;
}

export interface Options {
  warehouses: Warehouse[];
  partners: Partner[];
  products: Pick<Product, 'id' | 'sku' | 'name' | 'brand' | 'model' | 'costCents' | 'priceCents'>[];
}
