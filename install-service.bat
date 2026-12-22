@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-service.ps1"
if errorlevel 1 (
    echo.
    echo Service installation failed.
    pause
    exit /b 1
)
echo.
pause
