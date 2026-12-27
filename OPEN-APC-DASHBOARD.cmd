@echo off
setlocal
cd /d "%~dp0"
node ".\dist\cli\client.js" open-dashboard
exit /b %ERRORLEVEL%
