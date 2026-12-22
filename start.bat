@echo off
cd /d "%~dp0"
node server.js
if errorlevel 1 (
    echo.
    echo Bot stopped with an error. Check .env and logs\bot.log.
    pause
)
