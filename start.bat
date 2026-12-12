@echo off
rem ==========================================================================
rem  Cold-Chain Twin - one-click start on Windows (double-click or run in cmd)
rem
rem    start.bat                 broker check + edge + api, opens the dashboard
rem                              (use this with the real ESP8266 node)
rem    start.bat sim             + virtual node, scenario "demo" (hardware OFF!)
rem    start.bat sim smoke       + virtual node with another scenario
rem    start.bat dev             + Vite hot-reload frontend on :5173
rem    start.bat nobrowser       don't open the browser
rem  Options can be combined, e.g.  start.bat sim door_jam dev
rem  Each service runs in its own window (errors stay visible). stop.bat closes them.
rem ==========================================================================
setlocal
cd /d "%~dp0"
set "ROOT=%cd%"
set "VPY=.venv\Scripts\python.exe"
if not defined API_PORT set "API_PORT=8000"
if not defined WS_PORT set "WS_PORT=8765"
if not defined MQTT_PORT set "MQTT_PORT=1883"

set "SIM=0"
set "DEV=0"
set "BROWSER=1"
set "SCEN=demo"
:args
if "%~1"=="" goto argsdone
if /i "%~1"=="sim" (
  set "SIM=1"
) else if /i "%~1"=="dev" (
  set "DEV=1"
) else if /i "%~1"=="nobrowser" (
  set "BROWSER=0"
) else (
  set "SIM=1"
  set "SCEN=%~1"
)
shift
goto args
:argsdone

echo.
echo  === Cold-Chain Twin ===

rem ---- 1. Python venv -------------------------------------------------------
if not exist "backend\%VPY%" (
  echo  [x] backend\.venv not found. Create it once:
  echo        cd backend
  echo        python -m venv .venv
  echo        .venv\Scripts\python -m pip install -r requirements.txt
  goto fail
)

rem ---- 2. already running? -------------------------------------------------
call :listening %WS_PORT%
if not errorlevel 1 (
  echo  [!] Something is already listening on port %WS_PORT% - the backend seems to be running.
  echo      Run stop.bat first, then start.bat again.
  goto fail
)

rem ---- 3. MQTT broker --------------------------------------------------------
call :listening %MQTT_PORT%
if errorlevel 1 (
  echo  [..] Mosquitto is not running - trying the Windows service...
  net start mosquitto >nul 2>&1
  call :wait_port %MQTT_PORT% 5
)
call :listening %MQTT_PORT%
if errorlevel 1 (
  if exist "C:\Program Files\mosquitto\mosquitto.exe" (
    echo  [..] Service could not be started ^(needs administrator^) - starting mosquitto.exe in its own window
    > "%TEMP%\cct_mosquitto.conf" echo listener %MQTT_PORT% 0.0.0.0
    >> "%TEMP%\cct_mosquitto.conf" echo allow_anonymous true
    start "CCT broker" "C:\Program Files\mosquitto\mosquitto.exe" -v -c "%TEMP%\cct_mosquitto.conf"
    call :wait_port %MQTT_PORT% 5
  )
)
call :listening %MQTT_PORT%
if errorlevel 1 (
  echo  [x] No MQTT broker on port %MQTT_PORT%. Install Mosquitto or run as administrator: net start mosquitto
  goto fail
)
echo  [ok] MQTT broker on port %MQTT_PORT%

rem ---- 4. AI model (first run only) ----------------------------------------
if not exist "backend\models\isolation_forest.pkl" (
  echo  [..] No trained model yet - running train_model.py ^(about a minute^)
  pushd backend
  "%VPY%" train_model.py
  if errorlevel 1 ( popd & echo  [x] Training failed - see the output above. & goto fail )
  popd
)
echo  [ok] AI model present

rem ---- 5. built frontend (needed for :%API_PORT%) ----------------------------
if not exist "frontend\dist\index.html" (
  where npm >nul 2>&1
  if errorlevel 1 (
    echo  [!] frontend\dist missing and npm not found - the dashboard on :%API_PORT% will be empty.
  ) else (
    echo  [..] Building the frontend ^(first run only^)
    pushd frontend
    if not exist node_modules call npm install
    call npm run build
    popd
  )
)

rem ---- 6. services, each in its own window ---------------------------------
echo  [..] Starting edge service  (MQTT ingest, AI, WebSocket :%WS_PORT%)
start "CCT edge" /D "%ROOT%\backend" cmd /k %VPY% edge_service.py
echo  [..] Starting API           (REST + dashboard :%API_PORT%)
start "CCT api" /D "%ROOT%\backend" cmd /k %VPY% api.py

call :wait_port %WS_PORT% 20
if errorlevel 1 echo  [!] Edge has not opened port %WS_PORT% yet - check the "CCT edge" window.

if "%SIM%"=="1" (
  echo  [..] Starting virtual node  ^(scenario %SCEN%, speed 5^) - keep the real ESP8266 switched off
  start "CCT sim" /D "%ROOT%\backend" cmd /k %VPY% simulate_esp.py --scenario %SCEN% --speed 5
)
set "URL=http://localhost:%API_PORT%"
if "%DEV%"=="1" (
  echo  [..] Starting Vite dev server ^(:5173^)
  start "CCT vite" /D "%ROOT%\frontend" cmd /k npm run dev
  set "URL=http://localhost:5173"
)

call :wait_port %API_PORT% 20
if errorlevel 1 (
  echo  [!] API has not opened port %API_PORT% yet - check the "CCT api" window.
) else (
  echo  [ok] Backend running
)
if "%DEV%"=="1" call :wait_port 5173 20
if "%BROWSER%"=="1" start "" "%URL%"

echo.
echo  Dashboard : %URL%   (other devices on the LAN: http://^<this PC's IP^>:%API_PORT%)
echo  Stop all  : stop.bat
echo.
call :sleep 6
exit /b 0

:fail
echo.
pause
exit /b 1

rem ---- helpers ---------------------------------------------------------------
:listening
rem errorlevel 0 if something is LISTENING on port %1
netstat -ano -p tcp | findstr /R /C:":%1 .*LISTENING" >nul
exit /b %errorlevel%

:wait_port
rem wait up to %2 seconds for port %1 to listen
set /a "_n=%2"
:wait_loop
call :listening %1
if not errorlevel 1 exit /b 0
set /a "_n-=1"
if %_n% LEQ 0 exit /b 1
call :sleep 1
goto wait_loop

:sleep
rem ping waits ~1 s between echoes (works even when stdin is redirected, unlike timeout)
set /a "_p=%1+1"
ping -n %_p% 127.0.0.1 >nul
exit /b 0
