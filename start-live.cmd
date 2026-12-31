@echo off
cd /d "%~dp0"
if not exist "data\live.sqlite" (
  echo Run prepare-live.cmd first. Existing demo data will remain unchanged.
  pause
  exit /b 1
)
set "ERP_DB=%~dp0data\live.sqlite"
set "ERP_DEMO=0"
set "PORT=4318"
echo Company workspace: http://127.0.0.1:4318
node server.mjs
pause
