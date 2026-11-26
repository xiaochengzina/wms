import type { QueryClient } from '@tanstack/react-query';

/**
 * 动过库存之后必须一起刷新的视图。
 *
 * 原来每个页面各写各的 invalidateQueries，已经漏过三次：借出后「待还清单」看不到那条、
 * 刚入库的机器在「库位查询」里查不到、移位后「库位移动记录」不更新。
 * 漏掉的那一条不会报错，只会让人以为数据丢了 —— 所以把清单收在一处，加页面时只改这里。
 *
 * 不含 'system'/'users'/'health' 这类与库存无关的域，避免每次入库都去重拉审计和备份列表。
 */
const STOCK_VIEWS = [
  'screen',
  'screen-location-serials',
  'screen-recent',
  'query-serials',
  'loc-machines',
  'locations-move-by-sn',
  'warehouses',
  'warehouse-locations',
  'loans',
  'outbound',
  'inbound-drafts',
  'history',
  'history-moves',
  'model-stats',
  'stocktakes',
  'options',
  'sn-check',
];

export function refreshStockViews(qc: QueryClient): void {
  for (const key of STOCK_VIEWS) qc.invalidateQueries({ queryKey: [key] });
}
