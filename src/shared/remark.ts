/**
 * 入库人与备注的拆分约定。
 *
 * 历史上入库人被拼在备注开头（`入库人：张三；真备注`），后来改存 `extra.handler`，
 * 现在存自己的列 `InboundOrder.handler`。新入库单只写列，不再污染备注、也不再塞 JSON；
 * 读接口用这里把三种写法统一成「入库人 + 干净备注」，所以存量老数据不用洗也能正确分列显示。
 */

const HANDLER_IN_REMARK = /^入库人：([^；;]+)[；;]?\s*/;

/** 从备注里剥掉「入库人：xxx」前缀；没有前缀就原样返回 */
export function handlerFromRemark(remark?: string | null): { handler: string | null; remark: string | null } {
  // 空串与 null 在这里必须归一：同一种"没有备注"如果有两种写法，
  // 界面上就会出现一格是空白、一格显示「—」，而导出 Excel 里又是一回事。
  if (!remark) return { handler: null, remark: null };
  const m = HANDLER_IN_REMARK.exec(remark);
  if (!m) return { handler: null, remark };
  return { handler: m[1]?.trim() || null, remark: remark.slice(m[0].length).trim() || null };
}

/**
 * 单据上的入库人。三级取法，顺序就是历史顺序：
 *   1. `order.handler` —— 现在的权威列（迁移 20261127180000_extra_to_columns 起写入这里）
 *   2. `extra.handler` —— 上一代的写法
 *   3. 备注前缀「入库人：xxx」—— 更早的写法
 *
 * 保留 2、3 两级是为了**没跑过迁移的库**（以及绿色包里被剪掉迁移路径的老部署）还能显示，
 * 不是因为三条写入路径都合法 —— 新代码只写第 1 条。
 */
export function orderHandler(order: { handler?: string | null; extra?: string | null; remark?: string | null }): string | null {
  if (typeof order.handler === 'string' && order.handler.trim()) return order.handler.trim();
  let fromExtra: unknown;
  try {
    fromExtra = order.extra ? JSON.parse(order.extra)?.handler : undefined;
  } catch {
    fromExtra = undefined;
  }
  if (typeof fromExtra === 'string' && fromExtra.trim()) return fromExtra.trim();
  return handlerFromRemark(order.remark).handler;
}
