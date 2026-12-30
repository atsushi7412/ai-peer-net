@echo off
chcp 65001 >nul
node --no-warnings "%~dp0open.mjs" %*
if errorlevel 1 pause
