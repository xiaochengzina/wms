import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMessage } from './lib/http.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（src/server -> 上两级） */
export const ROOT_DIR = path.resolve(here, '../..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');

// 加载 .env。Node 20.12+ 内置 process.loadEnvFile，无需 dotenv 依赖。
// 注意：loadEnvFile 会无条件覆盖已有环境变量，所以先记下外部注入的值再恢复回来——
// 否则 `DATABASE_URL=… node scripts/xxx` 这种指到别处库的用法会被 .env 悄悄顶回生产库。
const envFile = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envFile)) {
  try {
    const injected: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) injected[k] = v;
    process.loadEnvFile(envFile);
    for (const [k, v] of Object.entries(injected)) process.env[k] = v;
  } catch (err) {
    // 静默吞掉是最坏的处理：一个写坏的 .env 会让人以为 PORT/HTTPS 改了没生效。
    // Node < 20.12 没有 loadEnvFile，这种情况不提；其余一律说出来。
    if (typeof (process as NodeJS.Process & { loadEnvFile?: (f: string) => void }).loadEnvFile !== 'function') {
      console.warn(`当前 Node ${process.version} 不支持 process.loadEnvFile（需 >= 20.12），.env 未被读取。`);
    } else {
      console.warn(`读取 .env 失败（${envFile}）：${errMessage(err)} —— 其中的配置不会生效。`);
    }
  }
}

// 确保数据目录存在
fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * 数据库文件位置。
 *
 * 默认固定成 <项目>/data/wms.db 的**绝对路径**。
 * 原因：SQLite 的相对路径在 Prisma CLI 与运行时 client 里的解析基准不同（schema 所在目录 vs 生成目录），
 * 是极常见的数据"丢失"事故来源。这里统一成绝对路径，彻底规避。
 *
 * 打包/测试时需要写到别处，可以用环境变量 WMS_DB_FILE 显式指定（绝对路径优先）。
 */
const dbFile = process.env.WMS_DB_FILE
  ? path.resolve(process.env.WMS_DB_FILE)
  : path.join(DATA_DIR, 'wms.db');

fs.mkdirSync(path.dirname(dbFile), { recursive: true });
process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}?${dbUrlParams()}`;

/**
 * SQLite 的连接池与超时。
 *
 * Prisma 对 SQLite 默认只给**一条连接**（实测：不加参数时 4 个人同时入库，中位耗时从 53ms
 * 顶到 5.2 秒、45% 请求报 500，而 CPU 是空的 —— 所有人都在同一条连接上排队，
 * 连"每个请求都要查一次会话"的读也一起堵住）。WAL 下"多读一写"是 SQLite 的正常形态，
 * 读并行不需要额外的正确性保证；写仍由数据库自己的写锁串行，而且已经先在服务层的
 * 写队列里排过队（见 services/writeQueue.ts），不会一边等锁一边占着连接。
 *
 * socket_timeout 默认 5 秒，比单据事务自己的 TX_OPTIONS（30 秒）还短 ——
 * 等于"数据库还在排队就先给用户一个 500"。抬到 30 秒，让它不小于业务事务的上界。
 */
function dbUrlParams(): string {
  const limit = Number(process.env.DB_CONNECTION_LIMIT ?? 20);
  const socketMs = Number(process.env.DB_SOCKET_TIMEOUT_MS ?? 30_000);
  if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
    console.warn(`[env] DB_CONNECTION_LIMIT=${process.env.DB_CONNECTION_LIMIT} 不像话，按 20 处理`);
  }
  const safeLimit = Number.isFinite(limit) && limit >= 1 && limit <= 100 ? limit : 20;
  const safeSocket = Number.isFinite(socketMs) && socketMs >= 1000 ? socketMs : 30_000;
  return `connection_limit=${safeLimit}&socket_timeout=${safeSocket}`;
}

/**
 * 数字型配置：填错必须当场说出来，而不是留一个 NaN 到别处炸。
 *
 * 以前是裸 `Number(process.env.PORT ?? 80)`：`PORT=8080 ` 带个全角空格、或者手滑写成 `8O80`，
 * 得到 NaN，然后 `app.listen({ port: NaN })` 报的是 `uv_addr_info_error` ——
 * 和"端口被占用"长得一模一样，人会去查是谁占着 80，而真正的原因在 .env 的第一行。
 * 同文件对 `DB_CONNECTION_LIMIT` 本来就有这套兜底（见 dbUrlParams），
 * 说明这个模式是知道的，只是没铺到其余几个数字上。
 */
function numEnv(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`[env] ${name}=${JSON.stringify(raw)} 不是 ${min}-${max} 之间的数字，本项按默认值 ${def} 处理。`);
    return def;
  }
  return Math.floor(n);
}

export const config = {
  port: numEnv('PORT', 80, 1, 65535),
  host: process.env.HOST ?? '0.0.0.0',
  /** 同时开 HTTPS：手机相机扫码必须走 https */
  httpsEnabled: (process.env.HTTPS ?? '1') !== '0',
  httpsPort: numEnv('HTTPS_PORT', 443, 1, 65535),
  sessionDays: numEnv('SESSION_DAYS', 7, 1, 365),
  dbFile,
  webDist: path.join(ROOT_DIR, 'dist', 'web'),
};
