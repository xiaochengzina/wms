import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../env.js';
import { badRequest } from '../lib/http.js';

/**
 * 开机自动启动（仅 Windows）。
 *
 * 实现方式：在当前用户的「启动」文件夹里放一个 WMS-Laptop.bat。
 * 用户登录 Windows 时，系统会自动执行这个文件夹里的所有脚本。
 *
 * 为什么不用计划任务（schtasks / Register-ScheduledTask）：
 * 在普通用户权限下注册计划任务会被拒绝（Access is denied），
 * 而「启动」文件夹是当前用户自己的目录，不需要任何管理员权限，效果一样。
 *
 * 限制：必须有人登录 Windows 才会启动（不是开机即启，那需要 Windows 服务 + 管理员权限）。
 */

export const AUTOSTART_FILENAME = 'WMS-Laptop.bat';

function startupDir(): string {
  const appData = process.env.APPDATA;
  if (!appData) throw badRequest('找不到 APPDATA 环境变量，无法定位启动文件夹');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function startupFilePath(): string {
  return path.join(startupDir(), AUTOSTART_FILENAME);
}

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  taskName: string;
  detail: string;
  path?: string;
}

export async function getAutostartStatus(): Promise<AutostartStatus> {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      enabled: false,
      taskName: AUTOSTART_FILENAME,
      detail: '当前系统不是 Windows。Linux 上请用 systemd 配置开机启动。',
    };
  }

  const file = startupFilePath();
  const enabled = fs.existsSync(file);
  return {
    supported: true,
    enabled,
    taskName: AUTOSTART_FILENAME,
    path: file,
    detail: enabled
      ? `已设置：登录 Windows 后自动启动（托盘图标，左下角任务栏）`
      : '未设置：目前需要手动双击 tray.vbs 或 start.bat',
  };
}

export async function setAutostart(enable: boolean): Promise<AutostartStatus> {
  if (process.platform !== 'win32') {
    throw badRequest('开机自动启动目前只支持 Windows');
  }

  const file = startupFilePath();
  const startBat = path.join(ROOT_DIR, 'start.bat');
  // 优先用托盘（带图标，能右键停止/重启/备份），其次是纯后台启动器。
  // 文件名必须是纯英文：这个 .bat 的内容由 cmd 按当前代码页解析，中文路径会被拆错。
  const trayVbs = path.join(ROOT_DIR, 'tray.vbs');
  const hiddenVbs = path.join(ROOT_DIR, 'start-hidden.vbs');

  try {
    if (enable) {
      if (!fs.existsSync(startBat)) throw new Error(`找不到启动脚本：${startBat}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // 用 chcp 65001 保证路径里有中文时也不乱码；文件本身写成无 BOM 的 UTF-8
      const useTray = fs.existsSync(trayVbs);
      const useHidden = !useTray && fs.existsSync(hiddenVbs);
      const content = useTray
        ? [
            '@echo off',
            'chcp 65001 >nul',
            `cd /d "${ROOT_DIR}"`,
            `wscript.exe "${trayVbs}"`,
            '',
          ].join('\r\n')
        : useHidden
          ? [
              '@echo off',
              'chcp 65001 >nul',
              `cd /d "${ROOT_DIR}"`,
              `wscript.exe "${hiddenVbs}"`,
              '',
            ].join('\r\n')
          : [
              '@echo off',
              'chcp 65001 >nul',
              `cd /d "${ROOT_DIR}"`,
              `call "${startBat}"`,
              '',
            ].join('\r\n');
      fs.writeFileSync(file, content, { encoding: 'utf8' });
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch (err: any) {
    throw badRequest(`设置开机启动失败：${String(err?.message ?? err).slice(0, 300)}`);
  }

  return getAutostartStatus();
}
