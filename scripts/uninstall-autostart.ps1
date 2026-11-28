# 取消开机自启：删掉 HKLM\...\Run\WMS-Tray，并一并清掉本系统写过的那种启动脚本
# （含旧版本遗留的 WMS-Laptop.bat —— 只删新名的话，界面显示"已关闭"而登录后仍被拉起来）。
#
# 以前这里自己拼文件名去删，而服务和托盘用的是另一个名字，
# 结果报"无需操作"、自启却还生效。现在文件名和删除逻辑只有 src/shared/autostart.ts 一份。
#
# 用法：右键「使用 PowerShell 运行」（需要授权时弹 UAC，不是必须管理员启动）

$ErrorActionPreference = 'Stop'
# 子进程（node）输出的是 UTF-8，PowerShell 5.1 默认按控制台代码页解，中文会变成乱码
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $nodeExe = Join-Path $root 'runtime\node.exe'
  if (-not (Test-Path $nodeExe)) { $nodeExe = 'node.exe' }
  $json = & $nodeExe (Join-Path $root 'scripts\autostart-cli.mjs') off | Out-String
  if ($LASTEXITCODE -ne 0) { throw "取消开机自启失败：$json" }
  $r = $json | ConvertFrom-Json
  if ($r.ok) {
    Write-Host '已取消开机自动启动'
    Write-Host ('  ' + $r.detail)
  } else {
    throw ('取消失败：' + $r.error)
  }
} finally {
  Pop-Location
}
