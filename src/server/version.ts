import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './env.js';

/**
 * 应用版本号，唯一来源是 package.json 的 version 字段。
 * 运行时读文件，避免打包/热重载时 JSON import 的各种坑。
 */
function readVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version?.trim() || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const APP_VERSION = readVersion();
