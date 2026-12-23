@echo off
rem Runs the RSSI diagnostic from the broadcast folder so it can find node and
rem the installed serialport dependency, then keeps the window open so the
rem report can be read.
cd /d "%~dp0.."
node tools\rssi-log.mjs %*
echo.
echo The run has finished. Files are in broadcast\diagnostics.
pause
