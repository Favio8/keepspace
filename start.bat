@echo off
setlocal
chcp 65001 >nul 2>&1
title KeepSpace - Local 3D Spatial Memory Album
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
if errorlevel 1 (
    echo.
    echo [KeepSpace] Startup exited with an error. Press any key to close...
    pause >nul
)
endlocal
