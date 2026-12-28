@echo off
setlocal
cd /d "%~dp0"

where py >nul 2>&1
if %errorlevel%==0 (
  set "PYTHON=py"
) else (
  set "PYTHON=python"
)

echo.
echo ==========================================
echo        PC FILE BRIDGE
echo ==========================================
echo.
echo Le code d'acces sera affiche dans cette fenetre.
echo Ne partagez ce code qu'avec les personnes autorisees.
echo.
%PYTHON% server.py --port 8000
if errorlevel 1 (
  echo.
  echo Le serveur n'a pas pu demarrer.
  echo Verifiez que Python 3 est installe et que le port 8000 est libre.
  pause
)
