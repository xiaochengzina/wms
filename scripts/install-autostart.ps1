# 设置开机自启：把启动项写进 HKLM\...\Run\WMS-Tray，并清掉旧的启动脚本。
#
# 判断口径只有 src/shared/autostart.ts 一份，这个脚本只是它的命令行入口之一
# （托盘、网页、Setup.exe 都调同一份实现）。
# 以前这里自己往「启动」文件夹写 WMS-Laptop.bat，而服务和托盘用的是 WMS-Tray.bat：
# 两边各写各的文件名，结果 uninstall 找不到文件、报"无需操作"，自启却还生效。
#
# 不需要"以管理员身份运行"：写 HKLM 需要授权时，实现会弹一次 UAC 让你点「是」，
# 并以"再读一次注册表"确认结果，不看错误文本（错误文本是本地化的）。
# 用法：右键「使用 PowerShell 运行」

$ErrorActionPreference = 'Stop'
# 子进程（node）输出的是 UTF-8，PowerShell 5.1 默认按控制台代码页解，中文会变成乱码
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $nodeExe = Join-Path $root 'runtime\node.exe'
  if (-not (Test-Path $nodeExe)) { $nodeExe = 'node.exe' }
  $json = & $nodeExe (Join-Path $root 'scripts\autostart-cli.mjs') on | Out-String
  if ($LASTEXITCODE -ne 0) { throw "设置开机自启失败：$json" }
  $r = $json | ConvertFrom-Json
  if ($r.ok) {
    Write-Host '已设置开机自动启动'
    Write-Host ('  启动项：' + $r.path)
    Write-Host ('  指向：' + $r.target)
    Write-Host ('  ' + $r.detail)
  } else {
    throw ('设置失败：' + $r.error)
  }
} finally {
  Pop-Location
}

