import path from 'node:path';

/**
 * 自检脚本「清理测试数据」那一段该连哪个库。
 *
 * 原来三处各写一遍，其中两处还是无条件赋值：
 *   process.env.DATABASE_URL = `file:${cwd}/data/wms.db`
 * 于是"用临时副本跑自检"在清理阶段失效 —— 前面测得再干净，最后那几刀 deleteMany
 * 仍然砍在默认库上。e2e-api 用的是 ??=，行为又和另两个不一样。
 *
 * 统一优先级：显式 WMS_DB_FILE > 已注入的 DATABASE_URL > 默认 <cwd>/data/wms.db。
 * （WMS_DB_FILE 是服务侧 env.ts 认的那个变量，用它才能让临时实例和清理段指向同一份库。）
 */
export function cleanupDbUrl() {
  if (process.env.WMS_DB_FILE) {
    return `file:${path.resolve(process.env.WMS_DB_FILE).replace(/\\/g, '/')}`;
  }
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return `file:${path.resolve(process.cwd(), 'data', 'wms.db').replace(/\\/g, '/')}`;
}
