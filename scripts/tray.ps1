# 笔记本仓库管理系统 —— 托盘控制台
#
# 由 tray.vbs 以隐藏方式调起，用户看到的是任务栏右下角的一个图标。
# 右键图标可以：打开系统 / 查看日志 / 重启服务 / 停止服务 / 立即备份 / 开机自启 / 退出
#
# 说明：服务本身由 scripts/launch-hidden.mjs 拉起（它负责把输出写进 logs\server.log
# 并记录 data\server.pid），本脚本只负责菜单和状态显示，不做输出重定向
# —— PowerShell 里做重定向要处理管道缓冲，容易把服务卡死。

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$Root = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $Root 'logs'
$LogFile = Join-Path $Root 'server.log'
$BackupDir = Join-Path $Root 'backups'
New-Item -ItemType Directory -Force -Path $LogDir, $BackupDir | Out-Null

# ---------------------------------------------------------------- 环境
$NodeExe = Join-Path $Root 'runtime\node.exe'
if (-not (Test-Path $NodeExe)) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) {
    [System.Windows.Forms.MessageBox]::Show(
      "找不到 Node 运行时。`n`n请确认包里有 runtime\node.exe，或者系统里装了 Node.js。",
      '笔记本仓库管理系统', 'OK', 'Error') | Out-Null
    exit 1
  }
  $NodeExe = $cmd.Source
}

$Launcher = Join-Path $Root 'scripts\launch-hidden.mjs'
$Stopper = Join-Path $Root 'scripts\stop-server.mjs'
$BackupScript = Join-Path $Root 'scripts\backup.mjs'

$Port = 80
$envFile = Join-Path $Root '.env'
if (Test-Path $envFile) {
  $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
  if ($m) { $Port = [int]$m.Matches[0].Groups[1].Value }
}
$Url = if ($Port -eq 80) { 'http://localhost' } else { "http://localhost:$Port" }

# 单实例：已经有一个托盘在跑就不再开第二个
$mutex = New-Object System.Threading.Mutex($false, 'Local\WMS_Tray')
if (-not $mutex.WaitOne(0)) { exit 0 }

# ---------------------------------------------------------------- 工具函数
function Test-ServerListening {
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  return [bool]$c
}

function Start-Server {
  if (Test-ServerListening) { return }
  Start-Process -FilePath $NodeExe -ArgumentList @("`"$Launcher`"") -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
  # 等它起来（最多 15 秒）
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-ServerListening) { return }
  }
}

function Stop-Server {
  Start-Process -FilePath $NodeExe -ArgumentList @("`"$Stopper`"") -WorkingDirectory $Root -WindowStyle Hidden -Wait | Out-Null
  for ($i = 0; $i -lt 20; $i++) {
    if (-not (Test-ServerListening)) { return }
    Start-Sleep -Milliseconds 250
  }
  # 兜底：按端口结束
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { & taskkill.exe /PID $c.OwningProcess /T /F 2>$null | Out-Null }
}

function Restart-Server {
  Stop-Server
  Start-Sleep -Milliseconds 600
  Start-Server
}

function Invoke-Backup {
  $out = & $NodeExe "`"$BackupScript`"" 2>&1 | Out-String
  if ($LASTEXITCODE -eq 0) {
    $last = ($out -split "`n" | Where-Object { $_ -match '备份完成' } | Select-Object -Last 1)
    if (-not $last) { $last = '备份完成' }
    return @{ ok = $true; text = $last.Trim() }
  }
  return @{ ok = $false; text = ($out -split "`n" | Select-Object -First 3) -join ' ' }
}

# 开机自启：在「启动」文件夹放一个 bat，登录后拉起这个托盘
$StartupBat = Join-Path ([Environment]::GetFolderPath('Startup')) 'WMS-Tray.bat'
function Test-Autostart { return (Test-Path $StartupBat) }
function Set-Autostart([bool]$on) {
  if ($on) {
    $vbs = Join-Path $Root 'tray.vbs'
    # 这个 bat 只写 ASCII：cmd 解析中文路径会出错
    $content = "@echo off`r`nchcp 65001 >nul`r`nwscript.exe `"$vbs`"`r`n"
    [System.IO.File]::WriteAllText($StartupBat, $content, (New-Object System.Text.UTF8Encoding($false)))
  } elseif (Test-Path $StartupBat) {
    Remove-Item $StartupBat -Force
  }
}

# ---------------------------------------------------------------- 界面
$icon = [System.Drawing.SystemIcons]::Application

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add('打开系统（浏览器）')
$miLog = $menu.Items.Add('查看运行日志')
$miFolder = $menu.Items.Add('打开备份目录')
[void]$menu.Items.Add('-')
$miRestart = $menu.Items.Add('重启服务')
$miStop = $menu.Items.Add('停止服务')
$miBackup = $menu.Items.Add('立即备份数据')
[void]$menu.Items.Add('-')
$miAuto = New-Object System.Windows.Forms.ToolStripMenuItem('开机自动启动')
$miAuto.CheckOnClick = $true
$miAuto.Checked = Test-Autostart
[void]$menu.Items.Add($miAuto)
[void]$menu.Items.Add('-')
$miExit = $menu.Items.Add('退出（停止服务）')

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icon
$tray.Text = '笔记本仓库管理系统'
$tray.ContextMenuStrip = $menu
$tray.Visible = $true

function Update-TrayText {
  $state = if (Test-ServerListening) { '运行中' } else { '已停止' }
  $tray.Text = "笔记本仓库管理系统 - $state"
}

function Show-Tip([string]$text, [string]$title = '仓库管理系统', [string]$kind = 'Info') {
  $tray.ShowBalloonTip(3000, $title, $text, $kind)
}

# ---------------------------------------------------------------- 菜单事件
$miOpen.Add_Click({
  try { Start-Process $Url } catch { Show-Tip "打不开浏览器：$Url" '提示' 'Warning' }
})

$miLog.Add_Click({
  if (Test-Path $LogFile) { Start-Process notepad.exe -ArgumentList @("`"$LogFile`"") }
  else { Show-Tip '还没有日志文件（服务可能没启动过）' '提示' 'Info' }
})

$miFolder.Add_Click({
  Start-Process explorer.exe -ArgumentList @("`"$BackupDir`"")
})

$miRestart.Add_Click({
  Show-Tip '正在重启服务…' '仓库管理系统' 'Info'
  try { Restart-Server } catch { Show-Tip "重启失败：$($_.Exception.Message)" '错误' 'Error' }
  Update-TrayText
  if (Test-ServerListening) { Show-Tip '服务已重启' } else { Show-Tip '重启后没有起来，请查看日志' '注意' 'Warning' }
})

$miStop.Add_Click({
  try { Stop-Server } catch { Show-Tip "停止失败：$($_.Exception.Message)" '错误' 'Error' }
  Update-TrayText
  if (Test-ServerListening) { Show-Tip '服务还在运行，可能被别的程序占用' '注意' 'Warning' }
  else { Show-Tip '服务已停止。其它电脑将无法访问。' }
})

$miBackup.Add_Click({
  Show-Tip '正在备份，请稍候…' '仓库管理系统' 'Info'
  try {
    $r = Invoke-Backup
    if ($r.ok) { Show-Tip $r.text '备份完成' 'Info' }
    else { Show-Tip "备份失败：$($r.text)" '错误' 'Error' }
  } catch {
    Show-Tip "备份失败：$($_.Exception.Message)" '错误' 'Error'
  }
})

$miAuto.Add_Click({
  try {
    Set-Autostart $miAuto.Checked
    if ($miAuto.Checked) { Show-Tip '已设置：下次登录 Windows 自动启动（右下角会出现这个图标）' }
    else { Show-Tip '已取消开机自动启动' }
  } catch {
    $miAuto.Checked = -not $miAuto.Checked
    Show-Tip "设置失败：$($_.Exception.Message)" '错误' 'Error'
  }
})

$miExit.Add_Click({
  try { Stop-Server } catch {}
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$tray.Add_MouseDoubleClick({ Start-Process $Url })

# ---------------------------------------------------------------- 启动
Start-Server
Update-TrayText
if (Test-ServerListening) {
  Show-Tip "$Url`n右键图标可管理服务" '仓库管理系统已启动'
} else {
  Show-Tip '服务没有启动成功，请右键「查看运行日志」' '注意' 'Warning'
}

[System.Windows.Forms.Application]::Run()

# 退出时清理
$tray.Visible = $false
$tray.Dispose()
