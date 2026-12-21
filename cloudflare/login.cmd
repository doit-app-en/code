@echo off
set "PATH=E:\do-it-tools\node;%PATH%"
set "WRANGLER_SEND_METRICS=false"
cd /d "%~dp0"
call "E:\do-it-tools\wrangler\node_modules\.bin\wrangler.cmd" login
