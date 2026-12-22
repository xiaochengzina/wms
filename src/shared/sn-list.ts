/**
 * 「一列序列号」的切分口径 —— 前端那一格与后端 `/history?sns=` 共用这一份。
 *
 * 为什么值得收成一份：界面那句「按 N 个序列号查」、界面上的超限提醒，和后端真正拿去过滤的
 * 集合必须是同一个 N。2026-12-22 前端那份把 `\s` 写丢成字面量 `s`（换行与空格不参与切分），
 * 于是粘 300 个号界面说「按 1 个」——查询结果却是对的（后端那份正则没坏），
 * 只剩一个骗人的数字，同时把"超过 500 请分批"那道提醒一起弄失效。
 * 这正是"同一概念两份实现"会漂出来的形状，所以收在一处，并由 `test:unit` 钉住换行这一格。
 */
export function snTokens(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；\s]+/);
  return [...new Set(parts.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
}
