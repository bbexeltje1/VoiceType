@echo off
REM VoiceType updater. Double-click this file to update from GitHub.
REM It runs git pull in this folder, which is the folder Chrome loaded.
REM Your microphone permissions and toolbar pin survive, because the
REM folder path never changes.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" %*
set "rc=%errorlevel%"
echo.
if not "%rc%"=="0" echo   Update failed with exit code %rc%.
echo   You can close this window.
pause
