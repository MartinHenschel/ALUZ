@echo off
cd /d "%~dp0"
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY where python >nul 2>nul && set "PY=python"
if not defined PY (
  echo.
  echo Python 3 nao foi encontrado. Instale o Python 3 em python.org e tente novamente.
  pause
  exit /b 1
)
%PY% app.py
if errorlevel 1 (
  echo.
  echo O aplicativo foi encerrado com erro. Leia a mensagem acima.
  echo Se ela falar em porta 8765 ocupada, o aplicativo ja esta aberto: use a janela do navegador.
  pause
)