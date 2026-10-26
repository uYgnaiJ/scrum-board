@echo off
setlocal
cd /d "%~dp0"
rem Desktop launches always use the remembered desktop workspace.
set "SCRUM_CANVAS_DATA_DIR="
set "SCRUM_CANVAS_DESKTOP_PROFILE="
if exist "src-tauri\target\release\scrum-canvas-desktop.exe" (
  start "" "src-tauri\target\release\scrum-canvas-desktop.exe"
  exit /b
)
call npm run desktop:dev
if errorlevel 1 pause
