@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo Не найден компилятор C# .NET Framework 4.x
  exit /b 1
)
"%CSC%" /nologo /target:exe /out:MumbleBridge.exe MumbleBridge.cs
if errorlevel 1 exit /b 1
echo Готово: %~dp0MumbleBridge.exe
