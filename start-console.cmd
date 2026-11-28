@echo off
cd /d "%~dp0"
node backend.mjs --managed
if errorlevel 1 pause
