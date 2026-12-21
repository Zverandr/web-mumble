@echo off
setlocal EnableExtensions
cd /d "%~dp0"

set "BRIDGE=%~dp0gateway\MumbleBridge.exe"
set "PFX=%~dp0gateway\tls\radio.example.org.pfx"
set "PFXPASS=change-me"
set "APPURL=http://127.0.0.1:64739/index.html?autostart=1&channel=3_Repiter&broadcast=1&mute=1"
set "CHROME="

if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "CHROME=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined CHROME if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "CHROME=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if not exist "%BRIDGE%" (
  echo [ERROR] Bridge not found:
  echo %BRIDGE%
  pause
  exit /b 1
)

if /i "%~1"=="--check" (
  echo BRIDGE=%BRIDGE%
  echo PFX=%PFX%
  echo CHROME=%CHROME%
  echo APPURL="%APPURL%"
  echo check ok
  exit /b 0
)

if not exist "%PFX%" (
  echo [WARN] Certificate not found:
  echo %PFX%
  echo Starting bridge WITHOUT HTTPS. Radio on the site will not work.
  start "MumbleBridge" /min "%BRIDGE%" --lan --no-browser
) else (
  start "MumbleBridge" /min "%BRIDGE%" --lan --no-browser --tls-pfx "%PFX%" --tls-pass "%PFXPASS%"
)

timeout /t 3 /nobreak >nul

if not defined CHROME (
  echo.
  echo Chrome not found. Open this address manually:
  echo "%APPURL%"
  pause
  exit /b 0
)

start "" "%CHROME%" --user-data-dir="%~dp0gateway\chrome-profile" --no-first-run --no-default-browser-check --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows "%APPURL%"

echo.
echo Bridge started: http://127.0.0.1:64739/
echo Health check  : https://radio.example.org:64739/health
echo Site radio    : button "Efir" - R3 / 9 / 6
timeout /t 6 /nobreak >nul
