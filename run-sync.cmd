@echo off
rem Runs the time entry -> Teambox sync and appends the output to sync.log.
rem The three secrets must be set as user environment variables (see setup steps).
cd /d "%~dp0"
echo ===== %DATE% %TIME% ===== >> sync.log
node sync.mjs >> sync.log 2>&1
