/**
 * 入库人与备注的拆分约定。
 *
 * 历史上入库人被拼在备注开头（`入库人：张三；真备注`），同时单据的 `extra.handler`
 * 里也存了一份。新入库单只写 extra，不再污染备注；读接口用这里把两种写法统一成
 * 「入库人 + 干净备注」，所以存量 1600 多条老数据不用洗也能正确分列显示。
 */

const HANDLER_IN_REMARK = /^入库人：([^；;]+)[；;]?\s*/;

/** 从备注里剥掉「入库人：xxx」前缀；没有前缀就原样返回 */
export function handlerFromRemark(remark?: string | null): { handler: string | null; remark: string | null } {
  if (!remark) return { handler: null, remark: remark ?? null };
  const m = HANDLER_IN_REMARK.exec(remark);
  if (!m) return { handler: null, remark };
  return { handler: m[1].trim() || null, remark: remark.slice(m[0].length).trim() || null };
}

/** 单据上的入库人：优先 extra.handler（新写法），回落到备注前缀（老数据） */
export function orderHandler(order: { extra?: string | null; remark?: string | null }): string | null {
  let fromExtra: unknown;
  try {
    fromExtra = order.extra ? JSON.parse(order.extra)?.handler : undefined;
  } catch {
    fromExtra = undefined;
  }
  if (typeof fromExtra === 'string' && fromExtra.trim()) return fromExtra.trim();
  return handlerFromRemark(order.remark).handler;
}
