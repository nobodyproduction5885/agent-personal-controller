@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\start-windows.ps1" -Platform mock
exit /b %ERRORLEVEL%
