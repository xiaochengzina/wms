@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 笔记本电脑仓库管理系统

echo ==========================================
echo   笔记本电脑仓库管理系统
echo ==========================================
echo.

if not exist "node_modules" (
  echo [首次运行] 正在安装依赖，请保持网络畅通...
  call npm install
  if errorlevel 1 goto :error
)

if not exist "dist\web\index.html" (
  echo [首次运行] 正在构建前端界面...
  call npm run build
  if errorlevel 1 goto :error
)

if not exist "data\wms.db" (
  echo [首次运行] 正在初始化数据库...
  call npx prisma generate
  call npx prisma db push
  call npx tsx prisma/seed.ts
)

echo.
echo 正在启动服务，启动后请勿关闭本窗口...
echo 局域网内其它电脑请用 http://本机IP 访问（端口 80）。
echo.
call npm start

:error
echo.
echo 启动失败，请把上面的错误信息发给技术人员。
pause
