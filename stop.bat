@echo off
rem Cold-Chain Twin - stop edge, api, simulator and Vite started from this folder.
rem The Mosquitto Windows service is left running (other tools may use it).
echo.
echo  === Stopping Cold-Chain Twin ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop_windows.ps1"
echo.
ping -n 3 127.0.0.1 >nul
