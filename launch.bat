@echo off
rem Starts the Relay daemon if needed, then opens the app window.
cd /d "%~dp0"
if not exist "client\dist\index.html" (
  echo Building the interface, first run only...
  call npm run setup --silent && call npm run build --silent || goto :failed
)
node server\launch.mjs %* || goto :failed
exit /b 0
:failed
echo Relay could not start. See logs\daemon.log.
if not defined RELAY_HIDDEN pause
exit /b 1
