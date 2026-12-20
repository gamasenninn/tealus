@echo off
rem LH chat CLI (docs/18 5.4). Add this bin folder to PATH (or call this file from a one-line lh.cmd on PATH), then type: lh
rem Do not copy this file elsewhere: it finds agent-server from its own place.
rem Options are passed on (lh --debug 2).
rem Output files go to the folder you typed it in (LH_CWD). Runs inside agent-server so that .env is read.
setlocal
set "LH_CWD=%CD%"
rem The screen is for the conversation: logs go only to the lh log file, and node warnings are hidden.
set "AGENT_LOG_CONSOLE=off"
set "NODE_NO_WARNINGS=1"
pushd "%~dp0.." || exit /b 1
node --import ./src/lh/logAsLh.mts src/lh/run.mts chat %*
set "RC=%ERRORLEVEL%"
popd
exit /b %RC%
