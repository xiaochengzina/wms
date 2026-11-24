# 开放防火墙端口，让局域网内其它电脑/手机能访问
# 用法：右键「使用 PowerShell 运行」（需要管理员权限）
#
# 放行两个端口：
#   80  —— 电脑正常访问用（http，无证书警告）
#   443 —— 手机相机扫码用（https，首次访问需点「继续访问」）

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Host "需要管理员权限。请右键本文件选择「使用 PowerShell 运行」，或在管理员 PowerShell 中执行本脚本。" -ForegroundColor Yellow
  exit 1
}

foreach ($port in @(80, 443)) {
  $name = "WMS 仓库管理系统 (TCP $port)"
  $existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Host "规则已存在，跳过：$name" -ForegroundColor Green
  } else {
    New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Domain, Private | Out-Null
    Write-Host "已放行 TCP $port" -ForegroundColor Green
  }
}

Write-Host ""
Write-Host "本机所有 IPv4 地址：" -ForegroundColor Cyan
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' } |
  Select-Object IPAddress, InterfaceAlias | Format-Table -AutoSize
Write-Host "电脑访问：  http://<上面任一非 169.254 开头的地址>"
Write-Host "手机扫码头：https://<同一地址>（首次会提示证书不受信任，点「继续访问」即可）"
