# 取消开机自启
$taskName = 'WMS-Laptop'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Host "已取消开机自启：$taskName" -ForegroundColor Green
} else {
  Write-Host "没有找到开机自启任务，无需操作。" -ForegroundColor Yellow
}
