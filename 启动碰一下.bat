@echo off
cd /d "%~dp0"
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set "PYEXE="
py -3 --version >nul 2>nul
if not errorlevel 1 set "PYEXE=py -3"
if not defined PYEXE (
  python --version >nul 2>nul
  if not errorlevel 1 set "PYEXE=python"
)
if not defined PYEXE (
  echo Python 3.9+ not found. Install it from https://www.python.org/downloads/ and try again.
  pause
  exit /b 1
)
echo Starting Peng Yi Xia at http://127.0.0.1:8791/ ...
echo Close this window to stop the server.
%PYEXE% server.py --open
pause
