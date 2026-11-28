# System Architecture – Cold-Chain 3D Digital Twin & AI Predictive Maintenance

UTHM FSKTM PSM · CI240111 · Yogenthirran A/L Jagathesan · Supervisor: Dr. Noor Zuraidin bin Mohd Safar

---

## 1. Five-dimensional digital twin mapping (Objective 1)

The architecture follows the five-dimension digital twin model (Tao et al., 2019):
**DT = {PE, VE, Ss, DD, CN}**

| Dimension | What it means | Implementation in this project |
|---|---|---|
| **PE** – Physical Entity | The real asset | 2 scaled 3D-printed boltless racks (15 W × 30 D × 17 H cm, two decks, open top) side by side in one EPS styrofoam enclosure (≈ 37 × 54 × 28 cm inner), long side towards a motorised sliding door; Peltier #1 (TEC1-12706) on the rear wall, Peltier #2 planned; per rack 3 × DS18B20 + 1 × DHT22 on the upper deck; one MC-38 reed on the door, buzzer and status LED |
| **VE** – Virtual Entity | Geometric + behavioural model | Three.js twin built 1:1 in cm (`frontend/src/twin/shelf.js`), GLSL IDW thermal field, animated door, plus the physics model `backend/coldchain/physics.py` (lumped thermal RC + thermostat) |
| **Ss** – Services | Functions the twin provides | Edge AI (Isolation Forest + envelope), rule engine & alarms, auto-actuation, REST API (history, KPIs, MKT, CSV export, acknowledgement, manual override) |
| **DD** – Twin Data | Data that flows and is stored | MQTT JSON telemetry, 9-feature vectors, anomaly scores, health index, SQLite `telemetry` / `events` / `commands` tables, model report |
| **CN** – Connections | Links between the above | Wi-Fi + MQTT (PE→edge, edge→PE commands), WebSocket (edge→VE live), HTTP/REST (VE↔Ss) |

---

## 2. Deployment view

```mermaid
flowchart LR
  subgraph PE["Physical layer – testbed"]
    direction TB
    A["Shelf A<br/>3× DS18B20 + DHT22"]
    B["Shelf B<br/>3× DS18B20 + DHT22"]
    D["MC-38 door reed"]
    ESP["ESP32 DevKit<br/>firmware_esp32.ino"]
    ACT["Buzzer + R/G LED"]
    A -- OneWire GPIO4 --> ESP
    B -- OneWire GPIO4 --> ESP
    A -- DHT GPIO16 --> ESP
    B -- DHT GPIO17 --> ESP
    D -- GPIO18 --> ESP
    ESP --> ACT
  end

  subgraph EDGE["Edge gateway – Raspberry Pi 3B (1 GB)"]
    direction TB
    MQ[("Mosquitto<br/>:1883")]
    ES["edge_service.py<br/>asyncio daemon"]
    DB[("SQLite WAL<br/>coldchain.db")]
    API["api.py<br/>FastAPI :8000"]
    ML["isolation_forest.pkl"]
    MQ <--> ES
    ML --> ES
    ES --> DB
    DB --> API
    API -- publish override --> MQ
  end

  subgraph VE["Client – any browser on the LAN"]
    UI["3D Digital Twin dashboard<br/>Vite + Three.js"]
  end

  ESP -- "coldchain/telemetry 1 Hz" --> MQ
  MQ -- "coldchain/command/&lt;node&gt;" --> ESP
  ES -- "WebSocket :8765 (live)" --> UI
  API -- "HTTP :8000 (static + REST)" --> UI
```

**Why two processes on the Pi?** `edge_service.py` is the real-time critical path (ingest → AI → alarm → actuate). `api.py` only reads history and serves files, so a slow history query or a browser reload can never delay an alarm. Both share SQLite in WAL mode (one writer, many readers).

---

## 3. Real-time data pipeline (per 1 Hz sample, per shelf)

```mermaid
sequenceDiagram
  autonumber
  participant ESP as ESP32
  participant MQ as Mosquitto
  participant ES as edge_service.py
  participant AI as AnomalyEngine
  participant DB as SQLite
  participant UI as Browser twin

  ESP->>MQ: PUBLISH coldchain/telemetry {shelf A}
  MQ->>ES: deliver
  ES->>ES: validate (-127 / 85 °C / NaN → probe fault)
  ES->>AI: FeatureExtractor.push() → 9-D vector
  AI->>AI: IF score ⊕ envelope score → vote(12/20) → health EMA → diagnosis
  ES->>ES: rule engine (warn/crit temp, door timer, offline)
  ES-->>UI: WebSocket "telemetry" frame (+ "event" if raised)
  ES-->>MQ: coldchain/command/esp32-01 {buzzer, led} (on level change)
  ES->>DB: buffered rows, flushed every 5 s
```

End-to-end latency on the Pi 3 is dominated by the 1 s publish period; processing per sample is ≈ 5–15 ms.

---

## 4. MQTT contract

| Topic | Direction | QoS | Retained | Payload |
|---|---|---|---|---|
| `coldchain/telemetry` | node → edge | 0 | no | see below, one message per shelf per second |
| `coldchain/status/<node_id>` | node → edge | 1 | **yes** | `{"state":"online","ip":"…","fw":"2.4.0"}` · LWT `{"state":"offline"}` |
| `coldchain/command/<node_id>` | edge/API → node | 1 | no | `{"buzzer":0|1,"led":"green|amber|red|off","cooler":0|1,"override":bool,"source":"auto|api:<role>"}` – `cooler` only from the API (forces the cooling unit; `override:false` returns it to the thermostat) |

```json
{
  "node_id": "esp32-01", "shelf_id": "A", "seq": 1532, "ts": 1792512884000,
  "probes": { "rear_left": 25.12, "rear_center": 25.31, "rear_right": 25.44 },
  "dht": { "t": 25.9, "rh": 61.2 },
  "door": 0, "cooler": 1, "rssi": -58, "uptime": 1532
}
```

* `-127` in a probe = DS18B20 disconnected; `null` in `dht` = DHT22 read failure. The edge excludes these from the IDW field and raises a `probe_fault` event.
* Manual override from the API latches (`override:true`) until `override:false` is sent; the edge stops auto-commanding that node meanwhile.
* If the broker is unreachable for 30 s the ESP32 enters **local fallback**: amber LED, buzzer on local over-temperature or door held open > 120 s.

---

`cooler` (firmware ≥ 2.5.0, simulator) is the state of the cooling unit serving the shelf: 1 = Peltier powered. It is optional – older nodes omit it and the equipment layer stays idle.

### 4.1 Equipment layer (cooling-unit duty cycle)

The node runs the thermostat locally (hysteresis 26.5 / 24.5 °C on the mean of all valid probes, 30 s minimum ON/OFF time to limit thermal cycling of the Peltier), so cooling continues when Wi-Fi or the gateway is down – the same split as a real cold room, where the refrigeration controller is independent of the monitoring system. The edge only observes the reported state:

| Quantity | Definition |
|---|---|
| Duty cycle | share of samples with `cooler = 1` in the last `DUTY_WINDOW_S` (default 3600 s) |
| Cycles / h | 0 → 1 transitions in the window, normalised to one hour |
| ON for | seconds since the cooler last switched on |

Two rule-based equipment conditions feed the alarm level and the event log (type `equipment`):

* **Cooling ineffective** – cooler ON for ≥ `COOLING_CHECK_S` (300 s) while the 300 s temperature slope is still > `COOLING_RISE_RATE` (0.02 °C/min). Signature of a dead Peltier, a stopped heatsink fan or a large leak: the controller is asking for cold that does not arrive.
* **Overworked** – duty ≥ `DUTY_WARN_PCT` (90 %) over a ≥ 90 % full window. Signature of a gasket leak, a door left open or a degraded unit: the room is still in range but only because the cooler never rests.

These rules complement (not replace) the Isolation Forest: the AI scores the thermal behaviour, the equipment layer explains it in terms of the asset. Duty is stored per sample (`telemetry.cooler`) and summarised as `pct_cooler_on` in `/api/stats`. The engineer/admin **Cooler off / Cooler on** buttons send `cooler` with `override:true` for live fault demonstrations; **Return to AI auto** releases it.

## 5. Edge AI design (Objective 3)

### 5.1 Features (rolling windows, 1 Hz)
| # | Feature | Window | Physical meaning |
|---|---|---|---|
| 1 | `t_mean` | now | mean of valid rear probes |
| 2 | `t_spread` | now | max − min of probes → localised hotspot / blocked air inlet |
| 3 | `dtdt_short` | 60 s | OLS slope, °C/min → fast transients (door, pull-down) |
| 4 | `dtdt_long` | 300 s | OLS slope → slow drift (gasket leak, cooling loss) |
| 5 | `front_delta` | now | DHT22 front − rear mean → infiltration at the door |
| 6 | `rh` | now | humidity ingress |
| 7 | `door_ratio` | 60 s | fraction of time door open |
| 8 | `noise` | 60 s | σ of residuals around linear trend → probe signal fault |
| 9 | `cycle_amp` | 300 s | max − min of `t_mean` → refrigeration on/off swing; collapses when the compressor can't reach cut-out |

### 5.2 Training data (`train_model.py`)
Generated by the same physics model the simulator uses (no train/serve skew):
* **Normal:** thermostat cycling between set-points (refrigeration transients), slow room-temperature drift, random legitimate door openings (4–25 s, ~5/h).
* **Faults (evaluation only):** gasket micro-leak drift, compressor failure, air-inlet blockage hotspot, DS18B20 probe fault, door left open.
* Optional `--real file.csv` blends logged healthy telemetry from your own testbed (export it from `/api/export.csv`).

### 5.3 Hybrid scoring
Isolation Forest (150 trees, 256 samples, contamination 0.3 %) cannot extrapolate – a point far outside the training range lands in the same leaf as the most extreme normal point. We therefore combine:

```
score = max( IF_score , envelope_score )
IF_score       : -score_samples(x) calibrated so median normal → 0, decision boundary → 0.5, median fault → 1
envelope_score : max over features of distance outside the 0.1–99.9 % normal band / band width (0.15 → 0.5)
```
A sample is anomalous when score ≥ 0.5. An **anomaly event** needs ≥ 12 of the last 20 votes and clears at ≤ 4 (hysteresis).
**Health index** = EMA(1 − 0.9·score) × 100 %. **Time-to-breach** = (T_crit − T_mean) / dT/dt₃₀₀ₛ when drifting upward.

Reference metrics from the synthetic benchmark (see `backend/models/model_report.json` after training):

| Metric | IF only | Hybrid (deployed) |
|---|---|---|
| False-positive rate (per sample) | 0.35 % | 0.39 % |
| Recall – gasket leak | 3.6 % | 92.8 % |
| Recall – compressor failure | 0.6 % | 96.1 % |
| Recall – airflow hotspot | 1.2 % | 100 % |
| Recall – probe fault | 3.1 % | 98.4 % |
| Recall – door left open | 100 % | 100 % |
| Precision / F1 (all faults) | – | 99.4 % / 0.985 |

After the 12-of-20 vote, a 12-hour normal soak produced ≈ 0.17 false anomaly episodes per shelf per hour.

This comparison is a good discussion point for Chapter 4/5 of the thesis.

### 5.4 Explainability
`diagnose()` names the root cause using the feature that leaves the envelope furthest (`top_feature`) and physics rules (e.g. high `front_delta` + upward drift → *gasket micro-leak*, high `t_spread` → *inspect air inlet*). When the hypothesis becomes more specific during an episode the edge logs a *Diagnosis refined* event.

**Feature attribution (`AnomalyEngine.explain`, score ≥ 0.25).** A two-sided baseline-substitution attribution, i.e. the first and last orderings of a Shapley value, with the mean normal feature vector `x̄` as the reference:

```
drop_i = s(x) − s(x with x_i := x̄_i)          "remove one"
rise_i = s(x̄ with x̄_i := x_i) − s(x̄)          "add one"
φ_i    = (drop_i + rise_i) / 2 ,  contribution_i = 100 · φ_i / Σφ
```

The "add one" term keeps the explanation informative when several features are extreme and the score saturates at 1.0 (removing any one of them then changes nothing). It costs one batched model call of 19 rows. Contributions are sent as `ai.contributions` and mapped onto the physical sensors that feed each feature (`ai.sensor_weights`, 0–1): `t_spread` → the outlying probe, `front_delta/rh/door_ratio` → DHT22, `noise` → invalid probes, all others shared by the valid probes. The 3D twin pulses and rings every sensor with weight ≥ 0.3, and the dock shows "Driven by: …".

### 5.5 Grey-box physical twin (`coldchain/twin_model.py`)
The Isolation Forest answers *is this abnormal?*. The grey-box twin answers *what is physically wrong, how bad is it and what happens next?* For each shelf it identifies a first-order lumped heat balance online:

```
dT/dt = k_leak·(T_room − T) + k_door·(T_room − T)·door + k_cool·(T_evap − T)·u
```

* `T` is the mean valid probe temperature, `door` the reed state, `u` the cooler state reported by the node (`cooler`), and `T_room`, `T_evap` the profile constants.
* **Estimation:** 10 s steps, a moving window of 3600 s, weighted least squares with exponential forgetting (half-life 600 s) and a ridge prior of `TWIN_PRIOR_ROWS` pseudo-rows toward the baseline or nominal coefficients. The prior keeps parameters that are not excited (e.g. `k_door` with the door shut) at their last good value. Refit every 30 samples; the output covariance gives a σ for every coefficient.
* **Healthy baseline:** the first anomaly-free, ≥ 90 %-full window with R² ≥ `TWIN_BASELINE_R2` and an excited cooler is locked to `data/twin_baseline.json` (event *Digital twin baseline locked*). Admins can re-learn it with `DELETE /api/twin/baseline`.
* **Health indicators:** *cooling margin* = (k_cool/k_leak) / (baseline ratio) is the primary metric. It stays identifiable even when the cooler runs 100 % of the time. *Capacity* (k_cool vs baseline, indicative) and *heat-leak factor* (k_leak vs baseline) separate "cooler weak" from "box leaking". Margin < `TWIN_MARGIN_WARN` (60 %) raises an equipment warning.
* **Remaining useful life (two-stage prognostics):** a margin point every minute over a 6 h window. RUL is only extrapolated once margin < `TWIN_RUL_START_PCT` (75 %, degradation onset) **and** the downward slope is significant (t ≤ −3): `RUL = (margin − TWIN_FAIL_PCT) / −slope`. Margin ≤ 50 % reports `0 h` (failed). RUL < 24 h raises an event.
* **Forecast with uncertainty:** 40 Monte-Carlo paths over 30 min. Each path samples the coefficients from their covariance, adds residual noise, includes the node thermostat (26.5/24.5 °C hysteresis) and removes the recent bias. Output: p05/p50/p95 per minute, breach probability for `T ≥ crit` and median ETA. Breach probability ≥ `TWIN_BREACH_WARN` raises a forecast anomaly event.
* **What-if (`POST /api/twin/whatif`):** the same simulator, run from the shelf's current state, comparing *as is* with `cooler_fail`, `door_open` (minutes), `gasket_leak` (× heat leak) or `room_hot` (+°C).

The forecast also drives the 3D view: the *Now / +10 / +20 / +30 min* control shifts every sensor by the predicted change in the p50 mean and re-renders the IDW heatmap, so the user sees the future thermal field (pins are marked with the horizon).

### 5.6 Twin evaluation (`python evaluate_twin.py --seeds 10` → `models/twin_report.json`)
Against the physics model, where the true coefficients and future temperatures are known:

| Metric | Result |
|---|---|
| Parameter identification \|error\| (healthy) | k_leak 13.1 %, k_door 16.4 %, k_cool 10.0 % |
| Forecast MAE (p50) | +15 min 0.54 °C, +30 min 0.49 °C (persistence: 0.83 / 0.58 °C) |
| p05–p95 band coverage | 92.1 % (n = 120) |
| RUL given on healthy shelves (false prognosis) | 0 % |

| Fault (40 min after onset) | Cooling margin | Below 60 % warning | RUL given |
|---|---|---|---|
| compressor_fail | 14.0 % | 100 % | 100 % |
| gasket_leak | 26.1 % (heat leak ×2.05) | 100 % | 100 % |
| airflow_block | 69.5 % | 20 % | 80 % |
| sensor_fault | 97.3 % | 0 % | 0 % |

The twin flags thermal-capacity faults (compressor, gasket) and correctly ignores a sensor fault. Airflow blockage is mainly spatial, so the Isolation Forest (`t_spread`) carries that detection. This complementarity justifies the hybrid design.

**Limitations (for the thesis):** `T_room` and `T_evap` are assumed constants from the profile; separating leak from capacity is indicative only, because both enter the balance with similar regressors when the cooler is always on; one lumped node per shelf cannot see spatial gradients; and the results come from the physics model and must be re-validated on the prototype.

---

## 6. Frontend architecture

```
frontend/src
├── main.js               app wiring, tabs, roles, theme, shortcuts
├── config.js             fallback layout/scale (live values come from the edge)
├── style.css             CSS-variable theme (dark/light) + responsive grid
├── services/
│   ├── telemetry.js      WebSocket client (auto-reconnect, ping) + in-memory store
│   └── api.js            REST client
├── twin/
│   ├── scene.js          renderer, camera, OrbitControls, lights, grid, fly-to, theme sync
│   ├── shelf.js          ShelfTwin: rack (slotted uprights, braced end frames, 2 decks), sensors, pins, labels, alarm glow
│   ├── enclosure.js      Enclosure: styrofoam box, motorised sliding door + reed, Peltier units (installed / upcoming, live RUNNING/IDLE)
│   ├── warehouse.js      WarehouseView: the full-scale cold room the prototype represents (1:20), same footprint and data
│   └── heatmapMaterial.js  GLSL IDW shader + JS colour ramp
└── ui/
    ├── panels.js         sidebar tree, device list, dock, AI diagnostics, audit table
    └── charts.js         dependency-free canvas line charts
```

* **IDW shader:** per-fragment `T(x) = Σ wᵢTᵢ / Σ wᵢ`, `wᵢ = 1/dᵢᵖ` (p = 2, adjustable in Settings). Faulted probes are excluded via `uValid`. 0.5 °C isotherms, 2.5 cm grid, pulse rings and a desaturated *stale* look when a shelf goes offline.
* **Persistent viewport:** the WebGL canvas is created once; tabs only toggle overlay panels, so camera state and GPU resources survive navigation.
* **Enclosure, rack layout & sensor placement:** both racks stand side by side (2 cm air gap) in one shared styrofoam box, long side towards the front wall, which carries a motorised sliding acrylic door (TT gear motor + rack strip) with the MC-38 reed – one reed for both shelves (`PIN_DOOR = {18, 18}`), so the twin opens the door when either shelf reports `door = 1`. Peltier #1 is mounted high on the rear wall in line with rack A and blows along the racks towards the door, like a cold-room unit cooler; never above the door, where infiltrating humid air would hit the cold sink. A second Peltier in line with rack B is shown as *upcoming* (`PELTIER2_STATUS=planned`) and turns into a full unit when set to `installed`. Per rack, all sensors sit 2.5 cm above the upper deck on plastic standoffs:

  | Sensor | Rack-local (x, z) cm | Role |
  |---|---|---|
  | P1 `rear_left` | (−4.5, −11) rear-left corner | supply-air end, nearest the cooler; with P3 detects left/right imbalance (`airflow_block`) |
  | P2 `rear_center` | (0, 0) deck centre | product core; with P1/P3 and the DHT22 gives the rear→front gradient |
  | P3 `rear_right` | (+4.5, −11) rear-right corner | as P1, opposite corner |
  | DHT22 `front_dht` | (0, +12.5) front edge, vents to the door | door infiltration and humidity (`door`, `gasket_leak`) |

  Rationale (temperature-mapping practice: cover the extremes, not only the middle): the upper deck of an open-top rack is the most exposed load level; corners near the cooler and the door end bound the two gradients that matter in a single-cooler box (cold end → door end, left → right); the centre probe gives the product core; standoffs keep probes in free air rather than reading the deck's thermal mass. The keys keep their `rear_*` names because they are part of the MQTT/DB contract; their physical meaning is defined by `settings.SENSORS`. The IDW slice is drawn at sensor height. Positions and enclosure size only drive the twin – no retraining is needed when they change.
* **Two view modes, one twin:** the viewport toggles (button or `V`) between **Prototype** (1:1 geometry of the physical box – the true digital twin) and **Warehouse** (a 1:20 scaled representation of the cold room the prototype stands for). Both are built on the same footprint, so the live IDW heatmap, sensor pins, camera presets, door state, cooler state and alarms are shared; only the models change and the WebGL renderer is never recreated. Mapping: EPS box → sandwich-panel cold room (7.4 × 10.8 × 5.6 m); printed rack → selective pallet racking with palletised goods; Peltier cold side → unit cooler with fans; Peltier hot side → condensing unit and compressor joined by refrigerant lines; sliding door + MC-38 → high-speed roll-up dock door with door contact; DS18B20/DHT22 → bracket-mounted loggers. The view is labelled *scaled representation* – it illustrates applicability, it is not a twin of a specific warehouse.
* **Asset information panel:** every component is an asset in `settings.EQUIPMENT_ASSETS` plus one entry per sensor (`asset_register()`, sent as `assets` in /api/config and the WS snapshot): model, specification, location, real-world equivalent, installation and calibration records (left empty until recorded on the prototype) and a live block (reading, cooler state/duty, door, node RSSI/firmware, beacon). Assets open from the 3D labels, the sensor pins or the sidebar **Equipment** group.
* **Theme sync:** toggling sets `data-theme` on `<html>`; `TwinScene.applyTheme()` re-reads `--scene-bg`, `--scene-grid`, `--scene-frame`, `--scene-glass` so canvas and DOM always match.
* **Authentication & roles:** `/login.html` posts to `POST /api/auth/login`; passwords are stored as PBKDF2-HMAC-SHA256 (240 000 iterations, random 16-byte salt, stdlib only). A successful login creates a random 256-bit session token, stored only as its SHA-256 hash in `sessions`, and returned as an HttpOnly `SameSite=Strict` cookie (12 h, `SESSION_HOURS`). Five wrong passwords lock the account for 5 min. Roles are taken from the account, not chosen in the UI: Warehouse Operator (monitor + acknowledge), Maintenance Engineer and System Admin (actuator override – enforced server-side with 403). Accounts are managed with `backend/manage_users.py`. Limitation: the edge WebSocket (:8765) is read-only and not authenticated, so it should stay on the trusted LAN.

---

## 7. Database schema (SQLite, WAL)

| Table | Key columns | Notes |
|---|---|---|
| `telemetry` | ts, node_id, shelf_id, 3 probes, t_front, rh, door, t_mean, t_spread, dtdt, dtdt_long, anomaly_score, is_anomaly, health, label, cooler | 2 rows/s; batched every 5 s to limit SD-card wear; 30-day retention ≈ 5 M rows ≈ 600 MB |
| `events` | ts, shelf_id, type, severity, message, value, acked, acked_by, acked_ts | audit trail; acknowledged events purged after retention |
| `commands` | ts, node_id, payload, source | every actuator command (auto, or `api:<role>:<username>` for manual) |
| `users` | username (unique, case-insensitive), full_name, password_hash, role, active, failed_logins, locked_until, last_login_ts | dashboard accounts; created via `manage_users.py` |
| `sessions` | token_hash, user_id, created_ts, expires_ts, ip, user_agent | login sessions; expired rows purged on each login |

KPIs exposed by `/api/stats`: min/avg/max, **Mean Kinetic Temperature** (USP ⟨1079⟩, ΔH/R = 10 000 K), % in spec, % door open, % anomalous, minimum health.

---

## 8. Recommended tech-stack adjustments (vs. the original proposal)

| Area | Proposal | Recommendation | Reason |
|---|---|---|---|
| MCU | ESP32 **or** ESP8266 | **ESP32 DevKit V1** | 2 × DHT22 + OneWire + reed + buzzer + LED need ≥ 7 free GPIOs; ESP8266 has very few safe pins and weaker Wi-Fi. Firmware still compiles for ESP8266. |
| Node count | 1 node per enclosure | **1 ESP32 for both shelves** | All 6 DS18B20 share one OneWire bus (unique 64-bit ROM IDs). Simpler wiring & one Wi-Fi client. Set `NUM_SHELVES` or run a 2nd node with another `NODE_ID` to scale. |
| Pi OS | – | **Raspberry Pi OS Lite 64-bit (Bookworm)** | aarch64 wheels for numpy/scikit-learn install in seconds; no desktop = ~250 MB more free RAM. |
| MQTT client | paho callbacks | **aiomqtt** (asyncio) | single event loop for MQTT + WebSocket + DB timers; no thread races. |
| Model | Isolation Forest | **IF + statistical envelope** | fixes IF's extrapolation blind spot (see §5.3) while keeping the proposal's algorithm. |
| Frontend build | Vite on Pi | **build on laptop, copy `dist/`** | `npm run build` on a Pi 3 is slow and needs ~600 MB RAM. |
| Charts | – | custom canvas (no Chart.js) | keeps the bundle small for the Pi web server. |
| Colour scale | 24–32 °C | **profile-driven** (`prototype` 24–32 °C, `coldroom` 2–10 °C) | the same code can be demonstrated on the room-temperature testbed and argued for a real chiller. |
| Optional | smoke/flame in proposal | add **MQ-2 / flame sensor** as extra JSON keys | the schema and DB are easy to extend (`hazard` field); left out of the core loop to keep scope. |
