@echo off
rem Per-user setup for the verified offline Pharmacy POC package.
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo Installation failed. Keep the error message and contact the pilot coordinator.
  if not defined CI pause
)
endlocal & exit /b %EXITCODE%
