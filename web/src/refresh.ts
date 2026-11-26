import type { QueryClient } from '@tanstack/react-query';
import { STOCK_ROOT } from './queryKeys';

/**
 * 动过库存的写操作成功之后调这一个函数。
 *
 * 它只按前缀失效（见 `web/src/queryKeys.ts` 的约定）：所有库存派生视图的 queryKey
 * 都以 `stockKey(...)` 起头，所以第一条数据回来后整个域一起重取。
 *
 * 原来这里维护一份 17 条的字符串清单，逐条 invalidate —— 那个设计把"新页面会不会跟着刷新"
 * 变成了一个人会忘的细节，而且漏掉不报错，只让人以为数据丢了（历史上真漏过三次）。
 * 现在加页面**不需要在这里登记任何东西**：只要 queryKey 用 `stockKey()` 起头就自动覆盖。
 *
 * 不含 users / partners / system / health 这些与库存无关的域，避免每次入库都去重拉审计和备份列表。
 */
export function refreshStockViews(qc: QueryClient): void {
  qc.invalidateQueries({ queryKey: [STOCK_ROOT] });
}
