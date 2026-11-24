# 取消开机自启：删掉「启动」文件夹里的批处理
# 用法：右键「使用 PowerShell 运行」

$startup = [Environment]::GetFolderPath('Startup')
$target = Join-Path $startup 'WMS-Laptop.bat'

if (Test-Path $target) {
  Remove-Item $target -Force
  Write-Host "已取消开机自启（删除了 $target）" -ForegroundColor Green
} else {
  Write-Host "没有找到开机自启项，无需操作。" -ForegroundColor Yellow
}
