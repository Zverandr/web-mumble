@echo off
chcp 65001 >nul
title Дивизион 63 · Mumble
cd /d "%~dp0"

if not exist "gateway\MumbleBridge.exe" (
  echo.
  echo Не найден gateway\MumbleBridge.exe
  echo Пересоберите мост по инструкции в README.md
  echo.
  pause
  exit /b 1
)

echo Запускаем мост и открываем приложение…
start "" "gateway\MumbleBridge.exe" --open
