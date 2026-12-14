@echo off
setlocal
cd /d "%~dp0"
python -B serve.py --open
if errorlevel 1 pause
