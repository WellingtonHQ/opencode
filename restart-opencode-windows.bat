@echo off
setlocal
rem Pass -WhatIf to preview without stopping or starting any processes.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-opencode-windows.ps1" %*
exit /b %errorlevel%
