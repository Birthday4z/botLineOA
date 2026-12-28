@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\update.ps1"
if errorlevel 1 (
    echo.
    echo Update failed. Please check the messages above.
    pause
    exit /b 1
)
echo.
pause
