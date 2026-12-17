@echo off
cd /d "%~dp0"
where py >nul 2>nul && (py -3 emails.py) || (python emails.py)
pause