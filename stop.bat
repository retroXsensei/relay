@echo off
rem Stops the Relay daemon. Running steps are aborted first.
setlocal
if not defined RELAY_PORT set RELAY_PORT=4321
curl.exe -s -f -o nul -m 30 -X POST -H "Content-Type: application/json" -d "{}" http://127.0.0.1:%RELAY_PORT%/api/system/shutdown
if errorlevel 1 (echo Relay is not running on port %RELAY_PORT%.) else (echo Relay stopped.)
