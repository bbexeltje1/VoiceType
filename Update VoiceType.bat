@echo off
REM VoiceType updater. Double-click this file to install or update from GitHub.
REM It runs update.ps1 beside it, which finds your existing install and
REM replaces the files in place. Your microphone permissions and toolbar
REM pin survive, because the folder path never changes.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" %*
set "rc=%errorlevel%"
echo.
if not "%rc%"=="0" echo   Update failed with exit code %rc%.
echo   You can close this window.
pause
