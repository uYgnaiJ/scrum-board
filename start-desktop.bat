@echo off
setlocal
cd /d "%~dp0"
if not exist "server\data" mkdir "server\data"
set "SCRUM_CANVAS_DATA_DIR=%~dp0server\data"
if exist "src-tauri\target\release\scrum-canvas-desktop.exe" (
  start "" "src-tauri\target\release\scrum-canvas-desktop.exe"
  exit /b
)
call npm run desktop:dev
if errorlevel 1 pause
