@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0"

title Smart College Secretary

where node >nul 2>&1
if %ERRORLEVEL%==0 (
  node "%~dp0server.js"
  goto :end
)

where python >nul 2>&1
if %ERRORLEVEL%==0 (
  echo Starting local server with Python on http://localhost:8080 ...
  start "" "http://localhost:8080"
  python -m http.server 8080 --bind 127.0.0.1
  goto :end
)

echo Node.js and Python were not found; opening index.html directly...
start "" "%~dp0index.html"

:end
popd
if %ERRORLEVEL% NEQ 0 pause
