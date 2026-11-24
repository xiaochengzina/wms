# 设置开机自启（登录 Windows 后自动启动仓库系统）
# 用法：右键"使用 PowerShell 运行"，或管理员 PowerShell 执行

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$taskName = 'WMS-Laptop'
$bat = Join-Path $root 'start.bat'

if (-not (Test-Path $bat)) {
  Write-Host "未找到 start.bat：$bat" -ForegroundColor Red
  exit 1
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "计划任务已存在，正在更新…" -ForegroundColor Yellow
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$bat`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Description '笔记本电脑仓库管理系统 - 登录后自动启动' | Out-Null

Write-Host "已设置开机自启：$taskName" -ForegroundColor Green
Write-Host "下次登录 Windows 时会自动打开服务窗口。"
Write-Host "如需取消，运行 scripts\uninstall-autostart.ps1"
