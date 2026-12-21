@echo off
rem Do it English: send every change to GitHub (https://github.com/doit-app-en/code).
rem Double-click this file, or run it after each update. Optional: push-github.cmd "what changed"
cd /d "%~dp0"
set "PATH=%PATH%;C:\Program Files\Git\cmd"
set "MSG=%~1"
if "%MSG%"=="" set "MSG=Update %DATE% %TIME:~0,5%"
git add -A
git diff --cached --quiet
if %ERRORLEVEL%==0 (
  echo Nothing new to send. Everything is already on GitHub.
) else (
  git commit -q -m "%MSG%" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
  git push origin main
)
pause
