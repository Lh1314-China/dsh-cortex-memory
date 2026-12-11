@echo off
setlocal
rem dsh-cortex-memory one-click installer (Windows cmd wrapper)
rem Passes every argument through to install.ps1.

set "SCRIPT=%~dp0install.ps1"
if not exist "%SCRIPT%" (
  echo [FAIL] install.ps1 not found next to install.cmd
  echo        Unzip the whole one-click archive first.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
  echo.
  echo installer exited with code %RC%
)
echo.
pause
exit /b %RC%
