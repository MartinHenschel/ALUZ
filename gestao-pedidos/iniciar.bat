@echo off
cd /d "%~dp0"
python app.py
if errorlevel 1 (
  echo.
  echo Nao foi possivel iniciar. Instale o Python 3 e tente novamente.
  pause
)
