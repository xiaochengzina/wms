/**
 * 发货出库页共用的类型与两个数字（从 `Outbound.tsx` 切出来，未改）。
 *
 * 依据同前几刀：跨文件用的东西不能住在页面根文件里，否则状态层与三张卡只能反向 `from '../Outbound'`。
 */
import { LIMITS, OUTBOUND_TYPE_KEYS } from '@shared/constants';

/**
 * 出库原因：卖出/借出/送修是日常三种，另外三种补齐系统里已经存在但界面进不去的路径 ——
 * 调拨（库位页的跨仓提示就指向这里）、报废（盘亏的落地方式）、其它出库。
 * 借出、送修都算「外借未还」，走对应入库类型归还。
 * 文案全部取自共享常量 OUTBOUND_TYPES，后端加字段前端自动跟上。
 */
// 清单与规则都取自 shared：以前这里手抄了三份（类型清单 / 必须挂客户的三种 / 必须选目标仓库的），
// 注释还写着"与后端 validateRefs 一致"——那种一致靠人记得改两处。现在后端和界面读同一个 requiresPartner。
export const TYPE_KEYS = OUTBOUND_TYPE_KEYS;

/**
 * 后端 /stock/resolve 一次最多核对多少个：数字来自 `LIMITS.serialResolve`，
 * 与后端 zod 校验同一个出处（超了先拦住，别发注定失败的请求）。
 * 真正的预检/去抖/失败可见都在 `useSnResolve` 里，这里只留文案要用的常量。
 */
export const MAX_RESOLVE = LIMITS.serialResolve;

/**
 * 按「商品 + 这台机器的入库成本」分组后的出库明细行。
 *
 * 分组键里**必须带成本**：同一型号的两台机器可能 4100 / 5900 两种进价，
 * 只按商品分组的话这一组只能取一个单价，第二台就被按第一台的钱记出去了
 * （引擎侧同一个形状 2026-12-22 刚修过一次，见 CHANGELOG 第二十一笔）。
 */
export interface SnGroup {
  productId: string;
  name: string;
  priceCents: number;
  sns: string[];
}

export interface DoneResult {
  orderNo: string;
  label: string;
  count: number;
}
