@echo off
cd /d "%~dp0"
node server/backend.mjs --managed
if errorlevel 1 pause
