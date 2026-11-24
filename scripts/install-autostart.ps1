# 设置开机自启：在当前用户的「启动」文件夹里放一个批处理，登录 Windows 后自动运行本系统
# 不需要管理员权限。用法：右键「使用 PowerShell 运行」

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$startBat = Join-Path $root 'start.bat'

if (-not (Test-Path $startBat)) {
  Write-Host "未找到 start.bat：$startBat" -ForegroundColor Red
  exit 1
}

$startup = [Environment]::GetFolderPath('Startup')
$target = Join-Path $startup 'WMS-Laptop.bat'

$content = @"
@echo off
chcp 65001 >nul
cd /d "$root"
call "$startBat"

"@

# 必须写成无 BOM 的 UTF-8：带 BOM 的 bat 第一行会被当成乱码命令
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($target, $content, $utf8NoBom)

Write-Host "已设置开机自动启动" -ForegroundColor Green
Write-Host "  启动项：$target"
Write-Host "  启动脚本：$startBat"
Write-Host ""
Write-Host "登录 Windows 后会自动打开服务窗口。"
Write-Host "如需取消，运行 scripts\uninstall-autostart.ps1"
