# CLAUDE.md – Cold-Chain Twin (UTHM FSKTM PSM, CI240111)

Final Year Project: **IoT-Enabled 3D Digital Twin and AI Predictive Maintenance System for Cold-Chain Warehouses**.
Student: Yogenthirran A/L Jagathesan · Supervisor: Dr. Noor Zuraidin bin Mohd Safar.
Treat this as degree-level work: code must be runnable, explainable in a viva, and match the thesis (see `docs/ARCHITECTURE.md`).

## System in one line
NodeMCU ESP8266 per rack (3 DS18B20 + 1 DHT22; rack A node also MQ-2 smoke, reed switch, 2×SG90 garage door, traffic-light LEDs) → MQTT `coldchain/telemetry` 1 Hz → Mosquitto :1883 →
`edge_service.py` (features → Isolation Forest + envelope → rules → SQLite + WebSocket :8765 + MQTT commands) →
browser 3D twin (Vite + Three.js). `api.py` (FastAPI :8000) serves REST + the built frontend.

## Layout
```
backend/
  coldchain/settings.py   ALL config (env / backend/.env overridable), thermal PROFILES, SENSORS layout, shelf size
  coldchain/physics.py    shelf thermal model – shared by train_model.py AND simulate_esp.py
  coldchain/features.py   FeatureExtractor – 9 features (FEATURE_NAMES) – shared by training AND live inference
  coldchain/ai.py         AnomalyEngine: hybrid score, vote hysteresis, health EMA, time-to-breach, diagnose(), explain() (contributions + sensor_weights)
  coldchain/twin_model.py GreyBoxTwin: online k_leak/k_door/k_cool ID, BaselineStore (data/twin_baseline.json), margin, RUL, Monte-Carlo forecast, what-if
  coldchain/db.py         SQLite schema (telemetry, events, commands), WAL, helpers
  train_model.py          -> models/isolation_forest.pkl + models/model_report.json
  evaluate_twin.py        -> models/twin_report.json (twin parameter / forecast / RUL accuracy vs physics)
  manage_users.py         CLI for dashboard accounts (users/sessions tables): add | list | passwd | disable | enable | unlock
  edge_service.py         asyncio daemon (aiomqtt + websockets): ingest, AI, rule engine, auto-actuation, DB flush
  api.py                  FastAPI: /api/health|config|history|stats|events|events/{id}/ack|commands|actuators|door|export.csv
  simulate_esp.py         virtual node (paho), scenarios + interactive stdin fault injection (incl. gate/jam/smoke)
firmware/coldchain_node/coldchain_node.ino   Arduino C++ (OneWire, DallasTemperature, DHT, PubSubClient, ArduinoJson 7, Servo)
frontend/
  index.html  login.html + src/login.js (sign-in page, 2nd Vite input)  src/main.js (wiring, tabs, roles, theme)  src/style.css (CSS-variable themes)  src/config.js (fallbacks)
  src/services/telemetry.js (WS store)  src/services/api.js (REST)
  src/twin/scene.js (renderer, OrbitControls, fly-to, view mode)  src/twin/shelf.js (ShelfTwin)  src/twin/enclosure.js (box, garage door + servos, Peltiers, MQ-2, LED module, NodeMCU)
  src/twin/warehouse.js (1:20 cold-room view, same footprint/data)  src/twin/heatmapMaterial.js (GLSL IDW)
  src/ui/panels.js (DOM renderers)  src/ui/charts.js (canvas charts, no chart lib)
config/mosquitto.conf · deploy/systemd/*.service · scripts/setup_pi.sh · scripts/dev_up.sh · docs/ARCHITECTURE.md
```

## Running locally (developer is on Windows, cmd.exe – not PowerShell)
Mosquitto runs as a Windows service (`sc query mosquitto`). Each backend window needs:
```cmd
cd backend
.venv\Scripts\activate
```
| Task | Command |
|---|---|
| **start everything (Windows)** | double-click `start.bat` (edge + api + browser) · `start.bat sim [scenario]` · `start.bat dev` · `stop.bat` |
| install deps | `python -m pip install -r requirements.txt` |
| train model (after any change to features/physics/profile) | `python train_model.py` |
| edge daemon | `python edge_service.py` |
| REST + built UI | `python api.py` → http://localhost:8000 |
| fake hardware | `python simulate_esp.py --scenario demo --speed 5` (scenarios: normal, demo, door, gasket_leak, compressor_fail, airflow_block, sensor_fault, door_stuck) |
| frontend dev (hot reload) | `cd frontend && npm install && npm run dev` → http://localhost:5173 (proxies /api to :8000) |
| frontend build (needed for :8000 and the Pi) | `cd frontend && npm run build` → `frontend/dist` |
| watch MQTT | `"C:\Program Files\mosquitto\mosquitto_sub.exe" -t "coldchain/#" -v` |

The AI needs 300 samples per shelf before scoring ("Calibrating baseline"); edge warm-starts from SQLite on restart.
To reset data: stop edge + api, delete `backend/data/coldchain.db*`.

## Contracts – do NOT break without updating every side
**MQTT telemetry** (firmware, simulate_esp.py, edge_service.py, train_model.py `--real` CSV loader):
```json
{"node_id":"esp32-01","shelf_id":"A","seq":1,"ts":1792512884000,
 "probes":{"rear_left":25.1,"rear_center":25.3,"rear_right":25.4},
 "dht":{"t":25.9,"rh":61.2},"door":0,"cooler":1,"smoke":142,
 "door_cmd":0,"door_angle":0,"door_fault":null,"rssi":-58}
```
- probe `-127` = DS18B20 disconnected, `85` = power-on value → invalid; `dht.t/rh = null` = DHT read failure.
- `coldchain/status/<node>` retained `{"state":"online|offline",...}` (LWT offline).
- `cooler` (optional, fw ≥ 2.5.0) = cooling-unit state; edge derives duty / cycles and the "cooling ineffective" and "overworked" equipment rules (`frame.equipment`).
- `smoke` (optional) = MQ-2 raw ADC 0-1023, `null` during 60 s pre-heat; rules SMOKE_WARN/SMOKE_CRIT (rule-based safety channel, NOT an AI feature).
- `door_cmd`/`door_angle`/`door_fault` (optional, servo door): fault `"jammed"` (cmd shut, reed open → critical) | `"stuck_shut"` (warning) | null.
  A node without a `door` key inherits the shared enclosure door. Status may carry `cooler_ctl` `thermostat|fixed|none` (`fixed` ⇒ duty rule skipped).
- `coldchain/command/<node>` `{"buzzer":0|1,"led":"green|amber|red|off","cooler":0|1,"door":"open|close","override":bool,"source":"auto|api:<role>"}` (`cooler` only from the API; `door` only via `POST /api/door`, any signed-in role);
  `override:true` from api latches manual mode on both edge and firmware until `override:false`.

**WebSocket messages** (edge → `frontend/src/services/telemetry.js`): `snapshot`, `telemetry` (with `ai` + `alarm` blocks), `event`, `status`.
If you add a field to the `ai` dict in `ai.py`, render it in `ui/panels.js`. `telemetry` frames also carry a `twin` block
(`GreyBoxTwin.health()` + `forecast` {minutes,p05,p50,p95,breach_prob,breach_eta_min}) rendered in panels.js (dock forecast + diagnostics) and the 3D horizon control.

**Sensor keys** `rear_left, rear_center, rear_right, front_dht` are shared by `settings.SENSORS`, `frontend/src/config.js`, firmware `PROBE_KEYS`, DB columns.

## AI rules of the road
- Feature order = `features.FEATURE_NAMES`; changing features/windows/physics/profile ⇒ **retrain**; `load_bundle()` refuses mismatched models.
- Score = `max(IsolationForest calibrated score, envelope score)`; anomaly if ≥ 0.5; event raised at ≥ PERSIST_K/PERSIST_N votes, cleared at ≤ CLEAR_K (hysteresis).
  Rationale (keep in thesis): IF alone cannot extrapolate beyond the training range – see `model_report.json` "if_only".
- Training uses ONLY synthetic normal data (+ optional real healthy CSV); faults are for evaluation only.
- `.pkl` is sklearn-version specific – always retrain on the target machine (the Pi does this in `setup_pi.sh`). Never commit `.pkl`.
- After changing AI, run `python train_model.py` and report FPR / precision / recall / F1 / per-fault recall.
- After changing `twin_model.py`, physics or TWIN_* settings, run `python evaluate_twin.py --seeds 10` and report parameter error, forecast MAE/coverage, healthy false-RUL % and margin per fault.
- The grey-box twin complements (never replaces) the Isolation Forest; the baseline file must be deleted (or `DELETE /api/twin/baseline`) after changing physics/profile.

## Frontend conventions
- Vanilla ES modules, no framework, no chart library (keep bundle small for the Pi). three.js imports: `three` and `three/addons/...`.
- Colours via CSS variables in `style.css`; dark is default; light overrides under `[data-theme="light"]`.
  The 3D scene reads `--scene-bg/--scene-grid/--scene-frame/--scene-glass` in `TwinScene.applyTheme()` – add new scene colours there too.
- Heatmap colour ramp exists in THREE places, keep in sync: GLSL `ramp()` and JS `RAMP` in `heatmapMaterial.js`, `.legend-bar` gradient in `style.css`.
- Asset register = `settings.EQUIPMENT_ASSETS` + `asset_register()` (sent as `assets`); add new equipment there, not in the frontend.
- Units in the 3D scene are centimetres; shelf origin = floor centre, +z = door/front. Rack 15 W × 30 D; sensor x/y/z + `mount` (deck|hang|brace|wall) come from `settings.SENSORS`. Shared styrofoam box, door and Peltier units live in `twin/enclosure.js`, sized by `settings.ENCLOSURE` (sent as `enclosure` in /api/config and the WS snapshot via `settings.layout_block()`).
  The optional "Wiring" layer (`W`, off by default) is a schematic of the buses – real cable routing is deliberately not modelled.
- The WebGL canvas is persistent; tabs only toggle `.overlay` panels – never recreate the renderer on tab change.
- localStorage access must stay wrapped in try/catch (`storage` helper in main.js).

## Python conventions
- Python 3.11+ (Pi OS Bookworm = 3.11, dev laptop = 3.13). Type hints, `from __future__ import annotations`.
- No blocking calls inside `edge_service.py` coroutines except fast sqlite/sklearn work; anything slow → `asyncio.to_thread`.
- Windows: `edge_service.main()` uses `SelectorEventLoop` (aiomqtt needs add_reader); keep that branch.
- New settings go in `coldchain/settings.py` with an env override and a line in `backend/.env.example`.
- DB schema changes: edit `db.SCHEMA` + `TELEMETRY_COLS`; existing DB must be deleted (no migrations in this project).

## Firmware conventions
- Target NodeMCU ESP8266, one node per rack (ESP32 still compiles via the `#else` pin map + ESP32Servo). Non-blocking loop: no `delay()` > a few ms.
- Racks listed in `PLANNED_SHELVES` (default `B`) are shown as "awaiting node", not offline, until their telemetry arrives.
- DS18B20 conversions async (`setWaitForConversion(false)`), DHT22 read every ≥ 2 s, publish 1 Hz, `mqtt.setBufferSize(512)`.
- Pins (NodeMCU): OneWire D1/GPIO5, DHT22 D2/GPIO4, MQ-2 A0, reed D0/GPIO16 (pull-down, HIGH = shut), servos D4/GPIO2 + D3/GPIO0 (right mirrored),
  LED red/yellow/green D5/D6/D7 (GPIO14/12/13), Peltier MOSFET D8/GPIO15 (planned – `COOLER_PIN -1` = Peltier always on, `cooler_ctl:"fixed"`).
- Sensor keys are stable IDs: rear_left = P1 (centre, under 1st-floor deck), rear_center = P2 (back), rear_right = P3 (front), front_dht = DHT22 on the left wall.
- The thermostat (26.5 / 24.5 °C, 30 s min switch time) runs on the node, not the edge – cooling must survive a gateway outage (active once COOLER_PIN ≥ 0).

## Before you say "done"
1. `python -c "import ast,sys; [ast.parse(open(f).read()) for f in sys.argv[1:]]" backend/*.py backend/coldchain/*.py`
2. Run broker + edge + api + `simulate_esp.py --scenario demo --speed 5`; confirm `MQTT connected`, telemetry online, no tracebacks.
3. `cd frontend && npm run build` passes; open :8000, check all three tabs and theme toggle, no console errors.
4. If AI touched: retrain and paste the metrics.
5. Update `README.md` / `docs/ARCHITECTURE.md` when behaviour, ports, topics or metrics change (they are thesis material).

## Don'ts
- Don't add cloud services, accounts or external CDNs – the system must run offline on the Pi/LAN.
- Don't rename topics, ports (1883 / 8765 / 8000) or JSON keys casually.
- Don't put secrets (Wi-Fi, MQTT passwords) in commits – firmware placeholders stay `YOUR_WIFI_SSID`.
- Don't replace the hybrid detector with a different algorithm silently – the proposal specifies Isolation Forest.
