@echo off
setlocal
cd /d "%~dp0"
call npm run desktop:build
if errorlevel 1 (
  pause
  exit /b 1
)
echo Installer: src-tauri\target\release\bundle\nsis
pause
