/**
 * 库存引擎的对外入口 —— 实现按业务动作切在 ./stock/ 下：
 * shared（公共口径与助手）/ inbound / inbound-cancel / outbound / outbound-cancel / verify。
 * 调用方仍然 import 这个文件，签名和事务边界一个都没动。
 *
 * 两件必须保住的事，别在后续改动里丢掉：
 *   1. 每个导出函数自己开 writeTx（配置在 stock/shared.ts 的 TX_OPTIONS），片与片之间不共享事务边界。
 *   2. confirmInboundOrder / cancelInboundOrder / confirmOutboundOrder 的第三个参数 executor 是
 *      "嵌进调用方事务"的口子（粘贴入库单、归还单确认就走这条路），签名不能收窄。
 *
 * bumpBalance 和对账哨兵分在两个文件里，判据必须同口径 —— 见 stock/verify.ts 顶部。
 */
export {
  TX_OPTIONS, parseSnList, docStatusMap, statusLabel, LEDGER_EXCLUDE_CANCELLED, LEDGER_NON_BUSINESS_BIZ_TYPES,
} from './stock/shared.ts';
export { confirmInboundOrder } from './stock/inbound.ts';
export { cancelInboundOrder } from './stock/inbound-cancel.ts';
export { confirmOutboundOrder } from './stock/outbound.ts';
export { cancelOutboundOrder } from './stock/outbound-cancel.ts';
export { verifyBalances } from './stock/verify.ts';
