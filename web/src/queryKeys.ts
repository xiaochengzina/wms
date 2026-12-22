/**
 * 库存类视图的 queryKey 前缀约定。
 *
 * 为什么要有这个文件：`refreshStockViews()` 原来维护一份 17 条的字符串清单，
 * 动过库存的写操作成功后逐条 invalidate。这个设计把"新页面会不会跟着刷新"
 * 变成了一个人记得住、但迟早会忘的细节 —— 历史上已经漏过三次（借出后待还清单不更新、
 * 刚入库的机器在库位查询查不到、移位后移动记录不动）。**漏掉不会报错**，
 * 只会让人以为数据丢了，所以这种错必须做成"想犯都犯不了"。
 *
 * 现在的约定只有一条：**凡是库存派生的视图，queryKey 一律用 `stockKey(...)` 起头**。
 * 于是刷新是 `invalidateQueries({ queryKey: [STOCK_ROOT] })` 一行，
 * 新页面只要按约定起名就自动被覆盖，不需要去任何清单里登记。
 * `scripts/querykey-check.mjs` 会在 `npm run check` 里拦住"库存派生视图写成字面量数组"的写法。
 *
 * 与库存无关的域（users / partners / system / health / label-reprint）保持自己的字面量前缀，
 * 它们不该在每次入库时被重拉。
 */
export const STOCK_ROOT = 'stock';

/**
 * queryKey 里允许出现的东西。故意放宽到 `unknown[]`（TanStack 的 QueryKey 就是这么定义的）：
 * 视图参数有对象（分页筛选）、有数组（一批 SN）、也有 null（还没选中库位时的 detail 查询），
 * 收窄成 string|number 只会逼人绕开约定去写字面量数组 —— 那正是这个文件要消灭的东西。
 */
export type QueryKeyPart = string | number | boolean | null | undefined | unknown[] | Record<string, unknown>;

/** 库存派生视图的 key：`stockKey('screen')` → `['stock', 'screen']` */
export function stockKey(...parts: QueryKeyPart[]): QueryKeyPart[] {
  return [STOCK_ROOT, ...parts];
}

/**
 * 已知会被 `refreshStockViews()` 一并刷新的视图名。
 * 这份清单**不是刷新逻辑**（刷新只认前缀），只是给自检脚本和读代码的人看的目录：
 * 加视图时顺手补一行，漏了也不会导致数据不刷新 —— 这是它和原来 STOCK_VIEWS 的本质区别。
 */
export const STOCK_VIEWS = [
  'screen',
  'screen-location-serials',
  'screen-recent',
  'query-serials',
  'machine',
  'loc-machines',
  'locations-move-by-sn',
  'warehouses',
  'warehouse-locations',
  'loans',
  'outbound',
  'inbound-drafts',
  'history',
  'history-order',
  'history-moves',
  'model-stats',
  'stocktakes',
  'stocktake',
  // 专项盘点建单前的命中预览（数的是在库机器，所以是库存派生视图，跟着一起刷）
  'stocktake-match-preview',
  'options',
  'sn-check',
  // 「数据表」：算的是此刻的库存，所以跟着 stock 前缀一起刷（0.2.2）
  'data-table',
  'data-table-views',
  // 连扫收回弹窗里逐台核对的那一批号
  'return-batch',
] as const;

export type StockView = (typeof STOCK_VIEWS)[number];
