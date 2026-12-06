@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [Install] Setup failed with exit code %EXIT_CODE%.
  pause
  exit /b %EXIT_CODE%
)
if "%~1"=="" (
  echo.
  pause
)
exit /b 0
