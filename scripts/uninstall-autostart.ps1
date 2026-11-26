# 取消开机自启：调用服务自己的实现，删的是它当初写的那个文件（含旧版本遗留的 WMS-Laptop.bat）。
#
# 以前这里自己拼文件名去删，而服务和托盘用的是另一个名字，
# 结果报"无需操作"、自启却还生效。现在文件名和删除逻辑只有 autostart.ts 一份。
#
# 用法：右键「使用 PowerShell 运行」

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  node --import tsx -e "import('./src/server/services/autostart.js').then(async (m) => { const s = await m.setAutostart(false); console.log('已取消开机自动启动'); console.log('  ' + s.detail); }).catch((e) => { console.error('取消失败：' + (e && e.message ? e.message : e)); process.exit(1); });"
  if ($LASTEXITCODE -ne 0) { throw "取消开机自启失败（exit $LASTEXITCODE）" }
} finally {
  Pop-Location
}
