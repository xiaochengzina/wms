import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  } catch (err: any) {
    // 静默吞掉是最坏的处理：一个写坏的 .env 会让人以为 PORT/HTTPS 改了没生效。
    // Node < 20.12 没有 loadEnvFile，这种情况不提；其余一律说出来。
    if (typeof (process as any).loadEnvFile !== 'function') {
      console.warn(`当前 Node ${process.version} 不支持 process.loadEnvFile（需 >= 20.12），.env 未被读取。`);
    } else {
      console.warn(`读取 .env 失败（${envFile}）：${err?.message ?? err} —— 其中的配置不会生效。`);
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
process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;

export const config = {
  port: Number(process.env.PORT ?? 80),
  host: process.env.HOST ?? '0.0.0.0',
  /** 同时开 HTTPS：手机相机扫码必须走 https */
  httpsEnabled: (process.env.HTTPS ?? '1') !== '0',
  httpsPort: Number(process.env.HTTPS_PORT ?? 443),
  sessionDays: Number(process.env.SESSION_DAYS ?? 7),
  dbFile,
  isProd: process.env.NODE_ENV === 'production',
  webDist: path.join(ROOT_DIR, 'dist', 'web'),
};
