#!/usr/bin/env node
/**
 * 开机自启的命令行入口 —— 托盘和两个 .ps1 脚本都调这里，不再各自实现一遍。
 *
 * 为什么要一份 CLI 而不是让托盘自己写注册表：托盘（C#）和服务器（TS）各写一遍同一处，
 * 就是这个仓库已经吃过的那类错（`scripts/install-autostart.ps1` 头注释里记着：
 * 两边文件名不一致，卸载脚本报"无需操作"而自启其实还生效）。判断口径只允许有一份，
 * 而那份在 `src/shared/autostart.ts`。
 *
 * 输出恒为一行 JSON（托盘用 ExtractJson 取字段），退出码 0 = 成功。
 * 用法：node scripts/autostart-cli.mjs status|on|off
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const verb = (process.argv[2] || 'status').toLowerCase();

function emit(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exitCode = code;
}

if (process.platform !== 'win32') {
  emit({ ok: true, supported: false, enabled: false, mechanism: null, stale: false, detail: '当前系统不是 Windows，开机自启不适用（Linux 用 systemd）。' }, 0);
} else if (verb !== 'status' && verb !== 'on' && verb !== 'off') {
  emit({ ok: false, error: `不认识的动作「${verb}」，可用：status | on | off` }, 2);
} else {
  try {
    const m = await import(pathToFileURL(path.join(ROOT, 'src', 'server', 'services', 'autostart.ts')).href);
    const s =
      verb === 'status'
        ? await m.getAutostartStatus()
        : await m.setAutostart(verb === 'on');
    emit({
      ok: true,
      supported: s.supported,
      enabled: s.enabled,
      mechanism: s.mechanism,
      stale: s.stale,
      path: s.path,
      target: s.target,
      detail: s.detail,
    }, 0);
  } catch (err) {
    emit({ ok: false, error: String(err?.message ?? err).slice(0, 400) }, 1);
  }
}
