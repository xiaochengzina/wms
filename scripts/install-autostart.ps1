﻿# 设置开机自启：调用服务自己的实现（src/server/services/autostart.ts），不在这里重复写一遍。
#
# 以前这个脚本自己往「启动」文件夹写 WMS-Laptop.bat，而服务和托盘用的是 WMS-Tray.bat：
# 两边各写各的文件名，结果 uninstall 找不到文件、报"无需操作"，自启却还生效。
# 现在只有一条实现路径 —— 文件名、内容、旧名迁移都由 autostart.ts 负责。
#
# 不需要管理员权限。用法：右键「使用 PowerShell 运行」

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  node --import tsx -e "import('./src/server/services/autostart.js').then(async (m) => { const s = await m.setAutostart(true); console.log('已设置开机自动启动'); console.log('  启动项：' + s.path); console.log('  ' + s.detail); }).catch((e) => { console.error('设置失败：' + (e && e.message ? e.message : e)); process.exit(1); });"
  if ($LASTEXITCODE -ne 0) { throw "设置开机自启失败（exit $LASTEXITCODE）" }
} finally {
  Pop-Location
}
