/** 基础资料：型号档案、往来单位、仓库与库位，以及下拉候选 `/options`。 */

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
