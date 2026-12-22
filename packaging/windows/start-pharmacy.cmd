@echo off
rem Pharmacy POC portable launcher (no admin, no internet required).
rem Runs the bundled Node runtime; business data is kept outside the app folder.
setlocal
cd /d "%~dp0"
if not defined PHARMACY_DATA_DIR set "PHARMACY_DATA_DIR=%LOCALAPPDATA%\PharmacyPOC\data"
if not exist "%PHARMACY_DATA_DIR%" mkdir "%PHARMACY_DATA_DIR%"
"%~dp0node.exe" "%~dp0launcher.mjs" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo Pharmacy POC exited with code %EXITCODE%. See the messages above.
  echo If the app is already running, close its window first and try again.
  pause
)
endlocal & exit /b %EXITCODE%
