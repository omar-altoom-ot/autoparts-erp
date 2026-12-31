@echo off
cd /d "%~dp0"
echo AutoParts ERP - http://127.0.0.1:4317
echo Keep this window open while using the app. Press Ctrl+C to stop.
node server.mjs
pause
