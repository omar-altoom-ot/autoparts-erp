@echo off
cd /d "%~dp0"
set "ERP_DB=%~dp0data\live.sqlite"
node backup.mjs
pause
