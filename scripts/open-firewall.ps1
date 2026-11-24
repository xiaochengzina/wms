# 开放防火墙端口，让局域网内其它电脑能访问
# 用法：右键"使用 PowerShell 运行"（需要管理员权限）

$ErrorActionPreference = 'Stop'
$port = 8080
$name = "WMS 仓库管理系统 (TCP $port)"

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Host "需要管理员权限。请右键本文件选择「使用 PowerShell 运行」，或在管理员 PowerShell 中执行本脚本。" -ForegroundColor Yellow
  exit 1
}

$existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "防火墙规则已存在，无需重复添加：$name" -ForegroundColor Green
} else {
  New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Domain, Private | Out-Null
  Write-Host "已放行 TCP $port 端口（仅对专用网络和域网络生效）。" -ForegroundColor Green
}

Write-Host ""
Write-Host "本机所有 IPv4 地址：" -ForegroundColor Cyan
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' } |
  Select-Object IPAddress, InterfaceAlias | Format-Table -AutoSize
Write-Host "局域网内其它电脑请访问：http://<上面任一非 169.254 开头的地址>:8080"
