/**
 * 与后端接口对应的类型定义。
 *
 * 按域拆成五个文件，这里只做再导出：界面仍然一律 `from '../types'`，
 * 而 DTO 契约自检（`scripts/dto-contract-check.mjs`）取的是**这个模块的导出**
 * （`checker.getExportsOfModule`），所以拆开不会少比一条 interface —— 拆完它照旧
 * 报"18 个 interface"，一个都没漏。
 *
 * 拆的原因不是风格：整份堆在一个文件里到了 432 行，超过 `test:conventions` 第 9 条的
 * 400 行软上限，而那条规则只给两条路——拆开，或者给"历史巨页"名单重新开一个口子。
 * 后者会把 2026-11-29 清空名单的那件事退回去。
 */
export * from './types/master';
export * from './types/stock';
export * from './types/orders';
export * from './types/machine';
export * from './types/system';
