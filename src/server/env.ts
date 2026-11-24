import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（src/server -> 上两级） */
export const ROOT_DIR = path.resolve(here, '../..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');

// 加载 .env。Node 20.12+ 内置 process.loadEnvFile，无需 dotenv 依赖。
const envFile = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // 忽略：环境变量可能已由外部注入
  }
}

// 确保数据目录存在
fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * 把 DATABASE_URL 固定成绝对路径。
 * 原因：SQLite 的相对路径在 Prisma CLI 与运行时 client 里的解析基准不同（schema 所在目录 vs 生成目录），
 * 是极常见的数据"丢失"事故来源。这里统一成绝对路径，彻底规避。
 */
const dbFile = path.join(DATA_DIR, 'wms.db');
if (!process.env.DATABASE_URL || process.env.DATABASE_URL.startsWith('file:')) {
  process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;
}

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
