/**
 * 脚本侧的"这个实例的端口 / PID 文件在哪"的唯一出处。
 *
 * 以前这三份逻辑各写各的（`launch-hidden.mjs`、`stop-server.mjs`、`restart-after.mjs` 各有一份
 * `readPort()`，PID 路径两处各拼一次），于是同一个概念有好几个可能不一致的答案：
 * 改端口要改三处、漏一处就出现"启动在 A 端口、停止去关 B 端口"。
 *
 * 两条不显然但必须有的规则：
 *   1. **`process.env.PORT` 优先于 `.env` 文件。** `env.ts` 读 `.env` 时已经把 PORT 写进了
 *      process.env，所以正常部署下两者相同；但临时实例的端口是运行时现挑的空闲端口、
 *      只存在于环境变量里。反过来写的后果是：自检里一次崩溃自愈，拉起的是**正式端口**的服务。
 *   2. **PID 文件跟着数据库走。** 自愈/后台启动会写 PID，而临时实例用 `WMS_DB_FILE` 指向
 *      `.artifacts/`；写死 `<项目>/data/server.pid` 的话，临时实例会把正式实例的 PID 顶掉，
 *      之后 `npm run stop` 就砍不到真正在跑的那个进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 服务实际监听的 HTTP 端口 */
export function readPort(root = ROOT) {
  const fromEnv = Number(process.env.PORT);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  try {
    const m = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (m) return Number(m[1]);
  } catch {
    /* 没有 .env 就用默认端口 */
  }
  return 80;
}

/**
 * 后台启动的日志文件。默认 `<项目>/logs/server.log`（运维只看这一个地方），
 * 但可以被 `WMS_LOG_FILE` 指走 —— 自检触发的自愈会真走一遍后台启动，
 * 不给它一个临时落点，正式那份 `logs/server.log` 里就会混进临时实例的输出。
 */
/**
 * 真库在磁盘上的位置。与服务侧 `src/server/env.ts` 同口径：**`WMS_DB_FILE` 优先**，
 * 否则 `<项目>/data/wms.db`。
 *
 * 为什么要有这一个函数：`PID` 与日志早就跟着库走了（见下面两个函数），
 * 但运维脚本里还有人写死 `path.join(ROOT, 'data', 'wms.db')` ——
 * 2026-12-21 审查 P1-28 就是这条：`db-maint.mjs` 的"重置数据"在库被指到别处时
 * 动的是默认位置那份，然后照样打印"已重置"。表现是"重置了但数据还在"，
 * 而它唯一的证据（那句成功提示）是假的。
 */
export function dbFile(root = ROOT) {
  return process.env.WMS_DB_FILE ? path.resolve(process.env.WMS_DB_FILE) : path.join(root, 'data', 'wms.db');
}

export function logFile(root = ROOT) {
  return process.env.WMS_LOG_FILE ?? path.join(root, 'logs', 'server.log');
}

/** 后台启动记录的 PID 文件位置（跟着库走，理由见文件头） */
export function pidFile() {
  if (process.env.WMS_PID_FILE) return path.resolve(process.env.WMS_PID_FILE);
  const db = process.env.WMS_DB_FILE;
  if (db) return path.join(path.dirname(path.resolve(db)), 'server.pid');
  return path.join(ROOT, 'data', 'server.pid');
}
