@echo off
setlocal
cd /d "%~dp0"
start "Agent Personal Controller" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ".\powershell\AgentPersonalController.Tray.ps1"
exit /b 0
