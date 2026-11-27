import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../env.ts';
import { badRequest } from '../lib/http.ts';

/**
 * 开机自动启动（仅 Windows）。
 *
 * 实现方式：在当前用户的「启动」文件夹里放一个 WMS-Tray.bat。
 * 用户登录 Windows 时，系统会自动执行这个文件夹里的所有脚本。
 *
 * 为什么不用计划任务（schtasks / Register-ScheduledTask）：
 * 在普通用户权限下注册计划任务会被拒绝（Access is denied），
 * 而「启动」文件夹是当前用户自己的目录，不需要任何管理员权限，效果一样。
 *
 * 兼容性说明（很重要）：
 *   - 旧版本的文件名是 WMS-Laptop.bat，且指向 tray.vbs / start-hidden.vbs。
 *   - 现在文件名统一成 WMS-Tray.bat（和托盘程序里那个「开机自动启动」用的是同一个文件，
 *     所以网页上和托盘里的开关是同一个，不会出现两处各开一个的情况）。
 *   - 服务启动时会调用 syncAutostart()：迁移旧文件、并在启动方式变化时自动改写内容，
 *     这样删掉旧脚本、换新启动器都不会让已经开过自启的电脑失效。
 */

export const AUTOSTART_FILENAME = 'WMS-Tray.bat';
/** 旧版本用的文件名，启动时自动迁移 */
const LEGACY_FILENAME = 'WMS-Laptop.bat';

function startupDir(): string {
  const appData = process.env.APPDATA;
  if (!appData) throw badRequest('找不到 APPDATA 环境变量，无法定位启动文件夹');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function startupFilePath(): string {
  return path.join(startupDir(), AUTOSTART_FILENAME);
}

/**
 * 启动项内容。
 *
 * 优先用编译好的托盘 exe（窗口子系统，绝对不会闪黑框），
 * 其次是纯后台启动器 vbs，最后退回 start.bat。
 *
 * 注意：文件名必须是纯英文 —— 这个 .bat 的内容由 cmd 按当前代码页解析，中文路径会被拆错。
 */
function buildAutostartContent(): string {
  const head = ['@echo off', 'chcp 65001 >nul', `cd /d "${ROOT_DIR}"`];

  const trayExe = path.join(ROOT_DIR, 'WMS-Tray.exe');

  // 优先托盘 exe（绿色包/正式部署都有）；源码环境没编译 exe 时退回 start.bat。
  const body = fs.existsSync(trayExe)
    ? [`start "" "${trayExe}"`]
    : [`call "${path.join(ROOT_DIR, 'start.bat')}"`];

  return [...head, ...body, ''].join('\r\n');
}

/** 从启动项内容里认出它引用的启动器路径（start "" "x.exe" / wscript "x.vbs" / call "x.bat"） */
function referencedLauncher(content: string): string | null {
  const m = content.match(/"([^"]+\.(?:exe|vbs|bat))"/i);
  return m ? (m[1] ?? null) : null;
}

/**
 * 启动时同步开机启动项：
 *   1. 把旧文件名 WMS-Laptop.bat 迁移成 WMS-Tray.bat（保留用户"已开启"的状态）
 *   2. **只在启动项已经失效时才修正** —— 即它引用的启动器文件不存在了
 *      （换了 exe、删了旧脚本、整个目录被移动过）。
 *
 * 为什么第 2 步这么保守：同一台机器上可能还跑着另一个副本（比如把绿色版解压到别处试一下），
 * 那个副本不应该把正式安装的启动项"抢"过去。只有内容确实坏了才接管。
 *
 * 幂等，没开启自启时什么都不做。
 */
export function syncAutostart(): void {
  if (process.platform !== 'win32') return;

  try {
    const file = startupFilePath();
    const legacy = path.join(startupDir(), LEGACY_FILENAME);

    if (fs.existsSync(legacy)) {
      if (!fs.existsSync(file)) {
        fs.renameSync(legacy, file);
        console.log('[autostart] 已把旧的 WMS-Laptop.bat 迁移为 WMS-Tray.bat');
      } else {
        fs.unlinkSync(legacy);
        console.log('[autostart] 已清理重复的旧启动项 WMS-Laptop.bat');
      }
    }

    if (!fs.existsSync(file)) return;

    const current = fs.readFileSync(file, 'utf8');
    const target = referencedLauncher(current);

    // 指向的启动器文件还在 → 这是（本副本或别的副本的）有效启动项，不要动它
    if (target && fs.existsSync(target)) return;

    const desired = buildAutostartContent();
    if (current !== desired) {
      fs.writeFileSync(file, desired, { encoding: 'utf8' });
      console.log(`[autostart] 启动项指向的启动器已不存在（${target ?? '未识别'}），已修正为当前启动方式`);
    }
  } catch (err: any) {
    console.warn('[autostart] 同步开机启动项失败：', err?.message ?? err);
  }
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
      detail: '当前系统不是 Windows，这个开关不适用。Linux 请用 systemd 配置常驻（Linux 发布包里带了 wms.service）。',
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
      ? '已设置：登录 Windows 后自动启动（右下角托盘图标，不会有窗口）'
      : '未设置：目前需要手动双击 WMS-Tray.exe 或 start.bat',
  };
}

export async function setAutostart(enable: boolean): Promise<AutostartStatus> {
  if (process.platform !== 'win32') {
    throw badRequest('开机自动启动目前只支持 Windows');
  }

  const file = startupFilePath();
  const legacy = path.join(startupDir(), LEGACY_FILENAME);

  try {
    if (enable) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buildAutostartContent(), { encoding: 'utf8' });
    } else {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      // 旧文件名也一起清：两个都在的话，只删新的那次登录仍会被老脚本拉起来，
      // 而界面已经显示"未开启"了 —— 这种"关不掉"的自启比开不了更糟。
      if (fs.existsSync(legacy)) fs.unlinkSync(legacy);
    }
  } catch (err: any) {
    throw badRequest(`设置开机启动失败：${String(err?.message ?? err).slice(0, 300)}`);
  }

  return getAutostartStatus();
}
