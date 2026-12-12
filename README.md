# Cold-Chain Twin v2.6

**Development of an IoT-Enabled 3D Digital Twin and AI Predictive Maintenance System for Cold-Chain Warehouses**
UTHM · FSKTM · PSM — Yogenthirran A/L Jagathesan (CI240111) · Supervisor: Dr. Noor Zuraidin bin Mohd Safar

NodeMCU ESP8266 sensor/actuator node per rack → MQTT → Raspberry Pi edge AI (Isolation Forest + grey-box twin) → WebSocket → Three.js 3D digital twin.
Each rack has 3 × DS18B20 (P1 centre under the 1st-floor deck, P2 back, P3 front) + 1 × DHT22 (left inner wall). The shared box adds an MQ-2 smoke sensor under the lid, a reed switch and a garage-style door lifted to 90° by two SG90 servos, a traffic-light status LED and a Peltier cooler on the rear wall. Rack A's node is built; rack B is shown as *awaiting node* until its second board publishes.

```
coldchain-twin/
├── backend/                     Module A – Edge AI & backend (Raspberry Pi)
│   ├── coldchain/               shared package
│   │   ├── settings.py          all config (env-overridable), thermal profiles, sensor layout
│   │   ├── physics.py           shelf thermal model (used by training AND simulator)
│   │   ├── features.py          9-feature rolling extractor incl. dT/dt
│   │   ├── ai.py                Isolation Forest + envelope, health, time-to-breach, diagnosis, feature attribution
│   │   ├── twin_model.py        grey-box thermal twin: online parameter ID, cooling margin, RUL, forecast, what-if
│   │   └── db.py                SQLite schema (WAL) + helpers
│   ├── train_model.py           -> models/isolation_forest.pkl + model_report.json
│   ├── evaluate_twin.py         -> models/twin_report.json (twin parameter / forecast / RUL accuracy)
│   ├── edge_service.py          MQTT ingest · AI · rules · SQLite · WebSocket :8765 · auto-actuation
│   ├── api.py                   FastAPI :8000 – /api/* + serves frontend/dist
│   ├── simulate_esp.py          virtual node (scenarios, interactive fault injection)
│   ├── requirements.txt
│   └── .env.example
├── firmware/                    Module B – node firmware (NodeMCU ESP8266; ESP32 also compiles)
│   ├── coldchain_node/coldchain_node.ino
│   └── README.md                BOM, wiring, probe mapping, door tuning
├── frontend/                    Module C – 3D digital twin (Vite + Three.js, vanilla JS)
│   ├── index.html
│   ├── src/main.js · style.css · config.js
│   ├── src/twin/   scene.js · shelf.js · heatmapMaterial.js (GLSL IDW)
│   ├── src/services/ telemetry.js (WebSocket) · api.js (REST)
│   └── src/ui/     panels.js · charts.js
├── config/mosquitto.conf
├── deploy/systemd/coldchain-edge.service · coldchain-api.service
├── scripts/setup_pi.sh · dev_up.sh
└── docs/ARCHITECTURE.md         5D-DT mapping, diagrams, MQTT contract, AI design, DB schema
```

---

## 1. Quick start on a laptop (no hardware)

Requirements: Python 3.11+, Node 18+, Mosquitto (`sudo apt install mosquitto` / `brew install mosquitto` / Windows installer).

```bash
# backend
cd backend
python -m venv .venv && source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python train_model.py                                    # ~30 s, prints precision/recall/F1
python manage_users.py add admin01 --role admin          # first dashboard login (prompts for password)

# terminal 1: broker          terminal 2: edge         terminal 3: api        terminal 4: virtual node
mosquitto -v                  python edge_service.py   python api.py          python simulate_esp.py --scenario demo

# frontend (terminal 5)
cd frontend
npm install
npm run dev                                              # open http://localhost:5173
```

**Windows one-click:** double-click `start.bat` in the project folder (or run it in cmd). It checks Mosquitto, trains the model and builds the frontend if they are missing, opens the edge and API in their own windows and opens http://localhost:8000. `start.bat sim` adds the virtual node (scenario `demo`; `start.bat sim smoke` for another one – keep the real ESP8266 off), `start.bat dev` adds the Vite dev server. `stop.bat` closes everything again (the Mosquitto service is left running).

Or on Linux/macOS: `bash scripts/dev_up.sh demo` starts broker + edge + API + simulator together.

The edge needs 300 samples (5 min) of history before the AI starts scoring ("Calibrating baseline"). After a restart it warm-starts from SQLite, so this only happens on a fresh database. Use `python simulate_esp.py --speed 5` to fill it faster.

### Simulator scenarios

| Command | What you'll see in the twin |
|---|---|
| `--scenario demo` | scripted ~48 min tour: door open on A → gasket leak on B → hotspot on A → probe fault on B → compressor failure on A |
| `--scenario door --shelf A --door-seconds 120` | door lifts open in 3D, door warning after 60 s, critical after 120 s, status light red |
| `--scenario smoke --shelf A` | MQ-2 reading ramps past 300 (warning, yellow light) and 350 (critical, red light), haze under the lid in 3D |
| `--scenario door_jam --shelf A` | door forced open while the servos hold it shut → *Door jammed* critical event, door drawn half-open in red |
| `--scenario gasket_leak --shelf B` | slow upward drift, warm front sensor → *Gasket micro-leak drift* |
| `--scenario airflow_block --shelf A` | P3 (rear-right) hotspot in the IDW heatmap → *Inspect air inlet* |
| `--scenario compressor_fail` | steady rise, time-to-breach countdown, threshold alarms |
| `--scenario sensor_fault` | P1 shows FAULT / −127 °C, excluded from the heatmap |

While it runs you can type `door A 45`, `fault B gasket_leak`, `clear B`, `drop A` (simulate an offline shelf), `gate open|close`, `jam`, `unjam`, `smoke on|off`, `status`.
To mimic the real prototype (one node, rack B not built yet): `python simulate_esp.py --shelves A --node-id esp8266-01 --scenario demo --speed 5`.

---

## 2. Deploy on the Raspberry Pi 3

1. Flash **Raspberry Pi OS Lite 64-bit (Bookworm)**, enable SSH, join the same Wi-Fi as the node. Give the Pi a fixed IP address (a DHCP reservation on the router).
2. On your laptop: `cd frontend && npm install && npm run build`, then copy the whole project (including `frontend/dist`) to the Pi:
   `scp -r coldchain-twin pi@<pi_ip>:~/`
3. On the Pi: `cd ~/coldchain-twin && bash scripts/setup_pi.sh`
   This installs Mosquitto, creates the venv, **trains the model on the Pi** (the pickle must match the Pi's scikit-learn build), and enables both systemd services.
4. Open `http://<pi_ip>:8000` from any device on the LAN.

Useful commands:

```bash
journalctl -u coldchain-edge -f            # live edge log (events, commands)
mosquitto_sub -t 'coldchain/#' -v          # raw MQTT traffic
sqlite3 backend/data/coldchain.db "select count(*) from telemetry"
curl http://localhost:8000/api/health | python3 -m json.tool
```

Then flash the NodeMCU (see `firmware/README.md`) with `MQTT_HOST` set to the Pi's IP. Put your Wi-Fi name/password in the sketch locally only – never commit them.

---

## 3. Ports & endpoints

| Port | Service | Notes |
|---|---|---|
| 1883 | Mosquitto MQTT | `coldchain/telemetry`, `coldchain/status/+`, `coldchain/command/+` |
| 8765 | `edge_service.py` WebSocket | snapshot, telemetry, event, status messages |
| 8000 | `api.py` FastAPI | dashboard + REST, interactive docs at `/docs` |
| 5173 | Vite dev server | development only, proxies `/api` to :8000 |

All endpoints except `/api/health` and `/api/auth/login` need a signed-in session (HttpOnly cookie `cct_session`).

| Endpoint | Purpose |
|---|---|
| `POST /api/auth/login` | sign in (`{"username":"admin01","password":"…"}`), sets the session cookie |
| `POST /api/auth/logout` · `GET /api/auth/me` | end session · current user + role |
| `GET /api/health` | service + DB status, latest row per shelf, model metrics |
| `GET /api/config` | profile, colour scale, sensor layout, full model report |
| `GET /api/history?shelf=A&minutes=60&bucket=10` | down-sampled series |
| `GET /api/stats?hours=24` | KPIs incl. Mean Kinetic Temperature, % in spec |
| `GET /api/events?severity=critical&unacked=true` | audit / alarm log |
| `POST /api/events/{id}/ack` | acknowledge – `acked_by` is the signed-in username |
| `POST /api/door` | open / close the servo door, **any signed-in user** (`{"node_id":"esp8266-01","action":"open\|close"}`); logged as an actuator event |
| `POST /api/actuators` | manual override, **engineer/admin only** (`{"node_id":"esp8266-01","led":"red","cooler":0,"override":true}`; `cooler` forces the cooling unit for fault demos, `{"override":false}` returns everything to auto) |
| `GET /api/export.csv?hours=24` | raw telemetry for reports / retraining |
| `POST /api/twin/whatif` | run the grey-box twin forward: `{"shelf":"A","scenario":"cooler_fail\|door_open\|gasket_leak\|room_hot","magnitude":5,"minutes":60}` → baseline vs scenario p05/p50/p95, breach probability, ETA (409 until ~10 min of data) |
| `DELETE /api/twin/baseline?shelf=A` | **admin** – forget the locked healthy twin baseline so it is re-learnt |

---

## 4. Configuration

All settings live in `backend/coldchain/settings.py` and can be overridden in `backend/.env`:
`MQTT_HOST`, `PROFILE` (`prototype` 24–32 °C | `coldroom` 2–10 °C), `SHELVES=A,B`, `DOOR_ALARM_SECONDS`, `AUTO_ACTUATE`, `RETENTION_DAYS`, `PERSIST_K`/`PERSIST_N` (anomaly vote), `HEALTH_ALPHA`, `PLANNED_SHELVES=B` (racks whose node is not built yet), `SMOKE_WARN=300` / `SMOKE_CRIT=350` (MQ-2 raw ADC), `NODE_ID`, sensor positions (`P1_Y`, `DHT_X`, …), …

Changing `PROFILE` changes the colour scale, thresholds and simulator, so **re-run `train_model.py`** afterwards.

Frontend: if the Pi is not the machine running `npm run dev`, create `frontend/.env.local` with `VITE_API_TARGET=http://<pi_ip>:8000` and `VITE_WS_URL=ws://<pi_ip>:8765`.

---

## 5. Dashboard guide

* **Operations Viewport** – persistent 3D twin with OrbitControls, IDW thermal slice + floor projection, floating sensor pins (click to focus), garage door lifted by its servos (red when jammed), MQ-2 with smoke haze, traffic-light module mirroring the alarm level, NodeMCU board, alarm-glowing frames. An optional **Wiring** layer (button or `W`, off by default) draws a schematic of the OneWire / DHT / servo / LED / MQ-2 buses – the real cable routing is deliberately not modelled. Camera presets on the left, sensor search at the top right, colour legend on the right.
* **AI Diagnostics** – per-shelf health gauge, anomaly score (hybrid and IF-only), drift dT/dt, time-to-breach, diagnosis + advice. Also a **grey-box twin** block (cooling margin, capacity, heat-leak factor, cooler RUL, identified k_leak/k_cool, fit R², 30-min breach probability; admin *Re-learn*), **Why this score** (feature contributions in %), the live 9-feature vector against the learnt normal envelope, a **What-if simulator** (cooler fails / door left open / seal leak / hotter room → baseline vs scenario with p05–p95 band) and model precision/recall/F1.
* **Forecast in 3D** – the *Now · +10 · +20 · +30 min* control (bottom of the viewport) paints the twin's predicted thermal field. During an anomaly the sensors that explain the score pulse with an amber ring.
* **Audit / History** – KPIs (MKT, % in spec, % anomalous), temperature history with warn/critical lines, filterable event log with acknowledgement, CSV export.
* **Sidebar** – system hierarchy (Warehouse → Edge → Rack → Shelf → sensors), device liveness, AI device-health rating. Collapse with `«` or `[`.
* **Dock** – real-time telemetry bars, RH chart, predictive maintenance score chart, digital-twin forecast chart (measured + p50 with p05–p95 band), alerts ("Driven by", forecast breach, cooling margin, smoke, door fault), door Open/Close buttons (any user), smoke reading, status-light override (Engineer/Admin role).
* Theme toggle (☀/☾ or `T`) switches the DOM and the WebGL scene together. Shortcuts: `1/2/3` tabs, `L` labels, `W` wiring, `R` reset camera, `/` search.

---

## 6. Testing checklist (for the thesis evaluation chapter)

1. **Pipeline latency** – compare the `ts` stamp on the node (NTP) with the edge receive time in `/api/export.csv`.
2. **Detection performance** – `python train_model.py` prints FPR / precision / recall / F1 per fault class; `models/model_report.json` keeps them.
3. **Live fault injection** – run each simulator scenario and record time-to-detect from the event log.
3b. **Digital-twin accuracy** – `python evaluate_twin.py --seeds 10` prints parameter-identification error, forecast MAE vs persistence, band coverage, healthy false-RUL rate and cooling margin per fault (`models/twin_report.json`, summarised in `docs/ARCHITECTURE.md` §5.6).
4. **Hardware-in-the-loop** – hold a probe (hotspot), open the door (door alarm, door animation), unplug a probe (FAULT, −127 °C), stop the Pi broker (node local fallback: blinking status light), hold the door shut while pressing *Open* (stuck-shut) or lift it while shut (jammed), release a short puff of gas from an unlit butane lighter near the MQ-2 after its 60 s pre-heat (smoke alarm).
5. **Resource usage on the Pi 3** – `htop`: edge ≈ 150–170 MB RSS (numpy + scikit-learn), API ≈ 55 MB; CPU < 10 % at 2 msg/s.
