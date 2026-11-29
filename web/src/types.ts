/** 与后端接口对应的类型定义 */

export interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
  lastLoginAt?: string | null;
}

/** 备份目录里的一个文件（服务端 listBackups 的投影） */
export interface BackupFile {
  name: string;
  size: number;
  mtime: string;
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

/**
 * 型号表本身的列，不含列表接口现算出来的 `stockQty` / `serialCount`。
 * 单据里嵌的 product 是 `include: { product: true }`，拿到的是这张表的列，
 * 不是列表接口那份带实时台数的投影 —— 以前这里直接写 `Product`，
 * 于是界面读 `line.product?.stockQty` 会一路 undefined 到兜底分支，而类型检查是绿的。
 */
export type ProductRecord = Omit<Product, 'stockQty' | 'serialCount'>;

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
  /** 容量上限；null = 无限制。只拦"进入"，不赶已在架上的机器 */
  capacity?: number | null;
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

/** 库存大屏的聚合数据 */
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

/**
 * GET /options —— 所有下拉框一次拿全。
 * 字段与后端投影严格对齐：partners 只有 4 个字段（不是完整 Partner），
 * 商品条数上限来自 `@shared/constants` 的 `LIMITS.optionsProducts`，
 * 超限时靠 productsTruncated 明示 —— 下拉静默缺项比报错更难查。
 */
export interface Options {
  /** `/options` 带的是仓库整行 + 启用中的库位子表，**不带** /warehouses 现算的两个计数 */
  warehouses: Omit<Warehouse, 'locationCount' | 'serialCount'>[];
  partners: { id: string; name: string; type: string; code: string }[];
  products: Pick<Product, 'id' | 'sku' | 'name' | 'brand' | 'model' | 'costCents' | 'priceCents'>[];
  productsTotal: number;
  productsTruncated: boolean;
  /**
   * 型号 / CPU / 显卡的下拉候选（去重后的字面值，**含停用型号** ——
   * 停用的型号在库里可能还有机器，按它查历史是正常操作）。
   * `truncated` 为真表示候选只覆盖前 `LIMITS.optionsProducts` 个型号，
   * 此时输入框仍允许自由输入，不能因为"下拉里没有"就断定系统里没这个值。
   */
  specs: { models: string[]; cpus: string[]; gpus: string[]; truncated: boolean };
}

/**
 * GET /stock/serial/:sn —— 一台机器的完整履历（「单据中心」的数据源）。
 *
 * `timeline` 来自流水（唯一真相），`moves` 来自 LocationMove 业务表：
 * 库位移动不是库存变动，所以它**不在流水里**，两块必须都展示才叫"经历了什么"。
 */
export interface UpgradeState {
  version: string;
  platform: 'win32' | 'linux';
  nodeVersion: string;
  depsFingerprint: string;
  appliedMigrations: string[];
  hasMigrationHistory: boolean;
  maxUploadBytes: number;
  /** 上一次升级/回退做到哪了；从没做过是 null */
  pending: UpgradePending | null;
  rollback: { canRollback: boolean; prevVersion: string | null; whyNot: string | null };
}

export interface UpgradePending {
  mode: 'upgrade' | 'rollback';
  phase: 'staged' | 'backed-up' | 'swapping' | 'migrating' | 'verifying' | 'done' | 'failed-rolled-back' | 'failed-needs-human';
  uploadId?: string;
  from: string;
  to: string;
  pendingMigrations: string[];
  createdAt: string;
  updatedAt: string;
  log: string[];
  error?: string;
  snapshot?: string;
}

export interface UpgradeInspect {
  ok: boolean;
  problems: string[];
  warnings: string[];
  summary: string;
  from: string;
  to: string;
  pendingMigrations: string[];
  extraMigrations: string[];
  files: number;
  bytes: number;
  manifest: { version: string; builtAt: string; platform: string; migrations: string[]; files: number; bytes: number; nodeMin: [number, number] };
  source: string;
}

export interface MachineRecord extends SerialItem {
  /**
   * 这台机器的型号投影：`/stock/serial/:sn` 只 select 认机要展示的 9 列，
   * 比 `/stock/serials` 与 `/stock/resolve` 少两个价格字段。
   * 这里显式收窄，而不是让它继承 SerialItem 那份"可能有价格"的形状。
   */
  product?: Pick<Product, 'id' | 'sku' | 'name' | 'brand' | 'model' | 'cpu' | 'gpu' | 'ram' | 'disk'>;
  handler?: string | null;
  timeline: {
    id: string;
    at: string;
    /**
     * 这一笔记进流水的真实时刻。撤销腿的 `at` 沿用被冲那一笔（作废单在任何口径净额才为零），
     * 只看 `at` 分不出谁先发生 —— 时间线必须靠这个字段排序、也才说得清为什么这么排。
     */
    recordedAt: string;
    direction: 'IN' | 'OUT';
    bizType: string;
    bizNo: string | null;
    warehouse: string;
    /** 这笔变动发生时的库位编码；当时没归位是 null */
    location?: string | null;
    locationName?: string | null;
    /** 有库位 ID 但库位已不存在 —— 和"当时没归位"是两件事，不能混着显示 */
    locationGone?: boolean;
    /** 这笔变动当时挂的型号：和现在不同就说明机器中途被改挂过，值得单独显示 */
    product?: string | null;
    productSku?: string | null;
    /** 这笔经手的客户/供应商（来自单据，不在流水上） */
    partner?: string | null;
    /** 供应商原始单号（采购入库） */
    refNo?: string | null;
    /** 借出类单据的应还日期 */
    dueDate?: string | null;
    operator: string;
    remark: string | null;
  }[];
  moves: { at: string; fromCode: string; toCode: string; operatorName: string; batch: string }[];
  holder: { orderNo: string; type: string; typeLabel: string; partner: string | null; dueDate?: string | null } | null;
}
