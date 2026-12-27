@echo off
setlocal
cd /d "%~dp0"
node ".\dist\cli\client.js" end-all "STOP-APC.cmd operator shutdown" >nul 2>nul
node ".\dist\cli\client.js" shutdown
exit /b %ERRORLEVEL%
