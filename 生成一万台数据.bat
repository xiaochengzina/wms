@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem ASCII only on purpose: cmd.exe reads .bat with the current codepage, so Chinese
rem typed here gets mangled on some machines. All Chinese output comes from the
rem Node script (scripts/make-demo-data.mjs), which writes UTF-8 regardless.
if exist "runtime\node.exe" (
  "runtime\node.exe" scripts\make-demo-data.mjs
) else (
  node scripts\make-demo-data.mjs
)
echo.
echo demo server exited
pause
