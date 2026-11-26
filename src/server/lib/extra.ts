/**
 * 安全读取单据的 `extra` JSON。
 *
 * 为什么需要它：`extra` 是字符串列，历史数据、脚本手工写过的行、甚至一次写坏的 JSON 都可能让它
 * 不是合法 JSON。以前 `GET /outbound/:id` 直接 `JSON.parse(order.extra)`，
 * 于是**一条脏数据就能让读接口 500**，界面上表现为"这张单点开就报错"。
 * 这里统一成：坏值当空对象，让调用方走自己"字段缺失"的分支 ——
 * 比如调拨拿不到 targetWarehouseId 时会报「必须指定目标仓库」，那是人能看懂、也能自己动手修的话。
 */
export function readExtra<T extends Record<string, unknown> = Record<string, unknown>>(extra?: string | null): Partial<T> {
  if (!extra) return {};
  try {
    const parsed = JSON.parse(extra);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

/** 写 extra：只接受纯对象，避免把 undefined 拼成字符串 "undefined" 存进库 */
export function writeExtra(fields: Record<string, unknown>): string | null {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  return Object.keys(clean).length ? JSON.stringify(clean) : null;
}
