@echo off
setlocal
cd /d "%~dp0"

where py >nul 2>&1
if %errorlevel% neq 0 (
  echo Python 3 est necessaire.
  echo Telechargement : https://www.python.org/downloads/
  pause
  exit /b 1
)

if not exist received mkdir received
if not exist received\.gitkeep type nul > received\.gitkeep

echo.
echo Installation terminee.
echo Double-cliquez ensuite sur start.bat pour lancer PC File Bridge.
echo.
pause
