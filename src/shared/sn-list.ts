import { readLabelCode } from './label-payload.ts';

/**
 * 「一列序列号」的切分口径 —— 前端那一格与后端 `/history?sns=` 共用这一份。
 *
 * 为什么值得收成一份：界面那句「按 N 个序列号查」、界面上的超限提醒，和后端真正拿去过滤的
 * 集合必须是同一个 N。2026-12-22 前端那份把 `\s` 写丢成字面量 `s`（换行与空格不参与切分），
 * 于是粘 300 个号界面说「按 1 个」——查询结果却是对的（后端那份正则没坏），
 * 只剩一个骗人的数字，同时把"超过 500 请分批"那道提醒一起弄失效。
 * 这正是"同一概念两份实现"会漂出来的形状，所以收在一处，并由 `test:unit` 钉住换行这一格。
 *
 * 顺带把**自家标签码**换成序列号：扫码枪扫一串标签粘进来时，那串密文长得就像序列号
 * （都是 `A-Z2-7`），不换的话会得到"一串查不到的号"—— 不会写坏数据，但人看不出自己扫对了没。
 * 换号走 `readLabelCode`，**只取 `S:` 那一段**（标签明文是 `S:号|P:价格`，价格不外流）。
 * 放在这一份里做而不是前端各补一次：后端 `/history?sns=` 与对接方直发走的是同一条路。
 */
export function snTokens(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；\s]+/);
  const list = parts
    .map((s) => String(s).trim().toUpperCase())
    .filter(Boolean)
    .map((t) => readLabelCode(t)?.sn?.toUpperCase() ?? t);
  return [...new Set(list.filter(Boolean))];
}
