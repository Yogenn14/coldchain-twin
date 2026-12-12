"""
Central configuration for the Cold-Chain Digital Twin edge stack.

Every value can be overridden with an environment variable of the same name
(e.g. ``MQTT_HOST=192.168.1.50 python edge_service.py``) or through the
``backend/.env`` file loaded by the systemd units.

Two thermal *profiles* are provided:

* ``prototype`` – the scaled acrylic/foam testbed running in a tropical room.
  Normal band 24-27 °C, alarm at 32 °C (matches the proposal's ">32 °C climate
  risk" and the ice-blue <24 °C / red >32 °C colour scale).
* ``coldroom`` – a real chilled cold-chain room, 2-8 °C band, alarm at 10 °C.

The profile drives the simulator, the training data generator, the rule
engine and the colour scale served to the frontend through ``/api/config``.
Changing the profile requires re-running ``train_model.py``.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent


def _load_dotenv(path: Path) -> None:
    """Minimal .env loader (KEY=VALUE lines) so we need no extra dependency."""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv(BACKEND_DIR / ".env")


def _env(name: str, default):
    raw = os.environ.get(name)
    if raw is None:
        return default
    if isinstance(default, bool):
        return raw.lower() in ("1", "true", "yes", "on")
    if isinstance(default, int):
        return int(raw)
    if isinstance(default, float):
        return float(raw)
    return raw


@dataclass(frozen=True)
class ThermalProfile:
    name: str
    setpoint_low: float      # compressor cuts OUT below this (°C)
    setpoint_high: float     # compressor cuts IN above this (°C)
    warn_temp: float         # warning threshold (°C)
    crit_temp: float         # critical threshold / "breach" (°C)
    scale_min: float         # heatmap colour scale – ice blue
    scale_max: float         # heatmap colour scale – alert red
    ambient_room: float      # room temperature outside the enclosure (°C)
    ambient_rh: float        # room relative humidity (%)
    evaporator_temp: float   # coil temperature while cooling (°C)


PROFILES: dict[str, ThermalProfile] = {
    "prototype": ThermalProfile(
        name="prototype", setpoint_low=24.5, setpoint_high=26.5,
        warn_temp=29.0, crit_temp=32.0, scale_min=24.0, scale_max=32.0,
        ambient_room=31.5, ambient_rh=78.0, evaporator_temp=18.0,
    ),
    "coldroom": ThermalProfile(
        name="coldroom", setpoint_low=3.0, setpoint_high=5.0,
        warn_temp=8.0, crit_temp=10.0, scale_min=2.0, scale_max=10.0,
        ambient_room=31.5, ambient_rh=78.0, evaporator_temp=-6.0,
    ),
}


@dataclass(frozen=True)
class SensorDef:
    key: str          # payload key (stable ID – MQTT, DB columns, firmware; never renamed)
    label: str        # human label (physical position)
    kind: str         # "ds18b20" | "dht22"
    x: float          # cm, shelf-local, +x = right (mirrored for racks right of centre)
    z: float          # cm, shelf-local, -z = rear (Peltier wall), +z = front (door)
    y: float = 10.0   # cm above the rack floor (sensor tip)
    mount: str = "deck"   # "deck" = standoff on the deck | "hang" = under it | "brace" = slanted along the
                          # end-frame diagonal brace (twin snaps it onto the brace) | "wall" = box wall
    face: str = "in"      # brace mount: "in" = rack side of the frame | "out" = outer side (door / Peltier)


# Physical layout of ONE 3D-printed rack: 15 W (x) x 30 D (z) x 17 H cm, the long side pointing at the
# enclosure door (+z), two slatted decks (bottom at ~1.4 cm, "1st floor" at ~7.3 cm). As built on the
# prototype (Dec 2026):
#   P1  centre, hanging under the 1st-floor deck   -> product core, lower air layer
#   P2  rear end frame, slanted along the diagonal brace, facing the Peltier -> supply-air end
#   P3  front end frame, slanted along the diagonal brace, facing the door   -> door end; P3 - P2 = front-rear gradient
#   DHT22 on the left inner wall of the box        -> box air temperature + humidity
# The keys are historical IDs (rear_left = P1 ...) kept for the MQTT/DB/AI contract; x/y/z only drive
# the 3D twin – the AI features never use positions, so moving a sensor here needs no retraining.
SHELF_W, SHELF_D, SHELF_H = 15.0, 30.0, 17.0
SENSORS: tuple[SensorDef, ...] = (
    SensorDef("rear_left",   "Probe P1 (centre, under the 1st-floor deck)", "ds18b20", 0.0,   0.0,
              _env("P1_Y", 5.2), "hang"),
    SensorDef("rear_center", "Probe P2 (rear frame, Peltier side)",         "ds18b20", 0.0, -14.8,
              _env("P2_Y", 12.0), "brace", "out"),
    SensorDef("rear_right",  "Probe P3 (front frame, door side)",           "ds18b20", 0.0,  14.8,
              _env("P3_Y", 12.0), "brace", "out"),
    SensorDef("front_dht",   "DHT22 (left inner wall of the box)",          "dht22",
              _env("DHT_X", -9.8), _env("DHT_Z", -3.0), _env("DHT_Y", 14.0), "wall"),
)
PROBE_KEYS = ("rear_left", "rear_center", "rear_right")

# Shared EPS (styrofoam) enclosure holding both racks side by side. Inner dimensions in cm –
# measure your box and override in backend/.env. Door = top-hinged "garage" door in the front (+z)
# wall, lifted 0-90 deg by two mirrored SG90 servos; Peltier units high on the rear (-z) wall, one
# lined up with each rack; MQ-2 smoke sensor under the lid; traffic-light LED module on the front.
ENCLOSURE: dict = {
    "w": _env("ENCLOSURE_W", 37.0),
    "d": _env("ENCLOSURE_D", 54.0),
    "h": _env("ENCLOSURE_H", 28.0),
    "wall": _env("ENCLOSURE_WALL", 2.5),
    "rack_gap": _env("RACK_GAP", 2.0),          # air gap between the two racks
    "door": {"type": "garage", "w_frac": _env("DOOR_W_FRAC", 0.5), "h_frac": _env("DOOR_H_FRAC", 0.62),
             "open_angle": 90, "servos": 2},
    "smoke": {"x": _env("SMOKE_X", -8.5), "z": _env("SMOKE_Z", 8.0)},   # under the lid, facing down
    "node": {"id": _env("NODE_ID", "esp8266-01"), "board": "NodeMCU ESP8266"},
    "coolers": [
        {"id": "peltier-1", "label": "Peltier #1", "shelf": "A", "status": "installed"},
        {"id": "peltier-2", "label": "Peltier #2", "shelf": "B", "status": _env("PELTIER2_STATUS", "planned")},
    ],
}

# Asset register for the twin's information panel. "installed"/"calibrated" stay None until they are
# recorded on the real prototype (shown as "not recorded" in the UI). "equivalent" is the full-scale
# cold-room component that the prototype part stands for (used by the warehouse view).
EQUIPMENT_ASSETS: list[dict] = [
    {"id": "peltier-1", "name": "Cooling unit #1", "category": "cooling", "binding": "cooler", "shelf": "A",
     "model": "TEC1-12706 Peltier + heatsink/fan kit",
     "spec": "12 V, 6 A max, about 15-20 W usable at small dT. Always on (12 V PSU); logic-level MOSFET on "
             "D8/GPIO15 planned for the node thermostat",
     "location": "Rear wall, behind rack A (cold-side fan inside)", "equivalent": "Unit cooler (evaporator) + condensing unit",
     "status": "installed"},
    {"id": "peltier-2", "name": "Cooling unit #2", "category": "cooling", "binding": "cooler", "shelf": "B",
     "model": "TEC1-12706 Peltier + heatsink/fan kit", "spec": "Planned second cooling zone",
     "location": "Rear wall, in line with rack B", "equivalent": "Second unit cooler (redundancy / zoning)",
     "status": ENCLOSURE["coolers"][1]["status"]},
    {"id": "door", "name": "Garage door + reed switch", "category": "access", "binding": "door",
     "model": "Top-hinged door lifted by 2x SG90 servos (mirrored), magnetic reed switch",
     "spec": "Servos D4/GPIO2 + D3/GPIO0 (0 deg shut, 90 deg open), reed D0/GPIO16 (HIGH = shut); "
             "jam / stuck-shut detection by comparing servo command with the reed",
     "location": "Front wall", "equivalent": "Insulated overhead dock door with door contact", "status": "installed"},
    {"id": "smoke", "name": "Smoke / gas sensor", "category": "safety", "binding": "smoke",
     "model": "MQ-2 gas/smoke module (analog out)",
     "spec": "A0, raw ADC 0-1023; warning >= {w}, critical >= {c}; 60 s pre-heat after power-on",
     "location": "Under the lid, facing down", "equivalent": "Smoke / refrigerant-leak detector", "status": "installed"},
    {"id": "node", "name": "IoT node", "category": "control", "binding": "node",
     "model": "NodeMCU ESP8266 (ESP-12E)", "spec": "Wi-Fi, MQTT 1 Hz, door servo control, local fail-safe alarm",
     "location": "Outside the enclosure", "equivalent": "Field controller / data-logger gateway", "status": "installed"},
    {"id": "alarm", "name": "Status light", "category": "control", "binding": "alarm",
     "model": "3-colour traffic-light LED module", "spec": "Red D5/GPIO14, yellow D6/GPIO12, green D7/GPIO13",
     "location": "Front wall, top left", "equivalent": "Stack light / alarm beacon", "status": "installed"},
    {"id": "enclosure", "name": "Insulated enclosure", "category": "structure", "binding": None,
     "model": "EPS styrofoam box", "spec": "Inner about {w:.0f} x {d:.0f} x {h:.0f} cm".format(**ENCLOSURE),
     "location": "-", "equivalent": "Insulated sandwich-panel cold room", "status": "installed"},
]
SENSOR_MODELS = {
    "ds18b20": ("DS18B20 waterproof probe", "+/-0.5 °C, 12-bit (0.0625 °C), OneWire D1/GPIO5",
                "Temperature logger at a mapping point"),
    "dht22": ("DHT22 / AM2302", "+/-0.5 °C, +/-2-5 %RH, D2/GPIO4, read every 2 s",
              "Temperature/humidity transmitter"),
}


def asset_register(shelves: tuple[str, ...], planned: tuple[str, ...] = ()) -> list[dict]:
    """Equipment plus one entry per physical sensor, with empty installation/calibration records."""
    out = [{**a, "spec": a["spec"].format(w=settings.smoke_warn, c=settings.smoke_crit) if a["id"] == "smoke"
            else a["spec"], "installed": None, "calibrated": None} for a in EQUIPMENT_ASSETS]
    for shelf in shelves:
        for s in SENSORS:
            model, spec, eq = SENSOR_MODELS[s.kind]
            out.append({"id": f"{shelf}:{s.key}", "name": f"Shelf {shelf} - {s.label}", "category": "sensor",
                        "binding": "sensor", "shelf": shelf, "key": s.key, "model": model, "spec": spec,
                        "location": f"Rack {shelf} - {s.label.split('(', 1)[-1].rstrip(')')}", "equivalent": eq,
                        "status": "planned" if shelf in planned else "installed",
                        "installed": None, "calibrated": None})
    return out


def layout_block() -> dict:
    """Physical layout shared by GET /api/config and the WebSocket snapshot."""
    return {
        "shelf": {"w": SHELF_W, "d": SHELF_D, "h": SHELF_H},
        "enclosure": ENCLOSURE,
        "sensors": [s.__dict__ for s in SENSORS],
        "shelves": list(settings.shelves),
        "planned_shelves": [s for s in settings.planned_shelves if s in settings.shelves],
        "smoke": {"warn": settings.smoke_warn, "crit": settings.smoke_crit},
        "assets": asset_register(settings.shelves, settings.planned_shelves),
    }


@dataclass(frozen=True)
class Settings:
    # --- MQTT ---------------------------------------------------------------
    mqtt_host: str = _env("MQTT_HOST", "127.0.0.1")
    mqtt_port: int = _env("MQTT_PORT", 1883)
    mqtt_user: str = _env("MQTT_USER", "")
    mqtt_pass: str = _env("MQTT_PASS", "")
    topic_telemetry: str = _env("TOPIC_TELEMETRY", "coldchain/telemetry")
    topic_status: str = _env("TOPIC_STATUS", "coldchain/status/+")
    topic_command_prefix: str = _env("TOPIC_COMMAND_PREFIX", "coldchain/command")

    # --- WebSocket / API ----------------------------------------------------
    ws_host: str = _env("WS_HOST", "0.0.0.0")
    ws_port: int = _env("WS_PORT", 8765)
    api_host: str = _env("API_HOST", "0.0.0.0")
    api_port: int = _env("API_PORT", 8000)

    # --- Storage ------------------------------------------------------------
    db_path: str = _env("DB_PATH", str(BACKEND_DIR / "data" / "coldchain.db"))
    db_flush_seconds: float = _env("DB_FLUSH_SECONDS", 5.0)   # batch writes (SD-card wear)
    retention_days: int = _env("RETENTION_DAYS", 30)

    # --- AI -----------------------------------------------------------------
    model_path: str = _env("MODEL_PATH", str(BACKEND_DIR / "models" / "isolation_forest.pkl"))
    profile_name: str = _env("PROFILE", "prototype")
    window_short: int = _env("WINDOW_SHORT", 60)      # samples (s) for dT/dt
    window_long: int = _env("WINDOW_LONG", 300)       # samples (s) for drift trend
    min_samples: int = _env("MIN_SAMPLES", 300)       # warm-up before inference (= long window)
    persist_n: int = _env("PERSIST_N", 20)            # anomaly vote window (samples)
    persist_k: int = _env("PERSIST_K", 12)            # votes needed to RAISE an anomaly
    clear_k: int = _env("CLEAR_K", 4)                 # votes at/below which it CLEARS (hysteresis)
    health_alpha: float = _env("HEALTH_ALPHA", 0.012) # EMA smoothing of health index (~80 s)

    # --- Rules / actuation --------------------------------------------------
    door_alarm_seconds: int = _env("DOOR_ALARM_SECONDS", 60)
    smoke_warn: int = _env("SMOKE_WARN", 300)          # MQ-2 raw ADC (0-1023) warning level
    smoke_crit: int = _env("SMOKE_CRIT", 350)          # ... critical level (matches the node's local rule)
    offline_seconds: float = _env("OFFLINE_SECONDS", 6.0)
    event_cooldown_seconds: int = _env("EVENT_COOLDOWN_SECONDS", 120)
    auto_actuate: bool = _env("AUTO_ACTUATE", True)

    # --- Equipment (cooling unit) rules ------------------------------------
    duty_window_s: int = _env("DUTY_WINDOW_S", 3600)                 # rolling window for duty cycle / cycles
    cooling_check_s: int = _env("COOLING_CHECK_S", 300)              # cooler ON this long while T keeps rising
    cooling_rise_rate: float = _env("COOLING_RISE_RATE", 0.02)       # °C/min (long-window slope) = "rising"
    duty_warn_pct: float = _env("DUTY_WARN_PCT", 90.0)               # sustained duty above this = overworked

    # --- Grey-box digital twin (coldchain/twin_model.py) ---------------------
    twin_window_s: int = _env("TWIN_WINDOW_S", 3600)          # moving estimation window (device seconds)
    twin_step_s: int = _env("TWIN_STEP_S", 10)                # aggregation step for one regression row
    twin_min_rows: int = _env("TWIN_MIN_ROWS", 60)            # rows before the first fit (10 min)
    twin_prior_rows: float = _env("TWIN_PRIOR_ROWS", 10.0)    # weight of the ridge prior, in equivalent rows
    twin_halflife_s: float = _env("TWIN_HALFLIFE_S", 600.0)   # exponential forgetting of old rows
    twin_fit_every: int = _env("TWIN_FIT_EVERY", 30)          # refit + forecast every N samples
    twin_horizon_min: int = _env("TWIN_HORIZON_MIN", 30)      # forecast horizon
    twin_mc: int = _env("TWIN_MC", 40)                        # Monte-Carlo paths
    twin_baseline_r2: float = _env("TWIN_BASELINE_R2", 0.5)   # minimum fit quality to lock the healthy baseline
    twin_margin_warn: float = _env("TWIN_MARGIN_WARN", 60.0)       # cooling margin (% of baseline) warning
    twin_bias_rows: int = _env("TWIN_BIAS_ROWS", 30)               # recent rows for the forecast bias correction
    twin_leak_warn: float = _env("TWIN_LEAK_WARN", 2.0)            # x baseline heat-leak coefficient
    twin_breach_warn: float = _env("TWIN_BREACH_WARN", 0.5)        # forecast probability of a critical breach
    twin_rul_window_s: int = _env("TWIN_RUL_WINDOW_S", 21600)      # capacity trend window for RUL (6 h)
    twin_rul_start_pct: float = _env("TWIN_RUL_START_PCT", 75.0)  # RUL only once margin is below this (degradation onset)
    twin_fail_pct: float = _env("TWIN_FAIL_PCT", 50.0)             # capacity at which the cooler counts as failed
    twin_baseline_path: str = _env("TWIN_BASELINE_PATH", str(BACKEND_DIR / "data" / "twin_baseline.json"))

    # --- Auth ---------------------------------------------------------------
    session_hours: float = _env("SESSION_HOURS", 12.0)        # login cookie lifetime
    cookie_secure: bool = _env("COOKIE_SECURE", False)        # True only when served over HTTPS

    # --- Frontend -----------------------------------------------------------
    frontend_dist: str = _env("FRONTEND_DIST", str(PROJECT_DIR / "frontend" / "dist"))

    shelves: tuple[str, ...] = field(
        default_factory=lambda: tuple(s.strip() for s in _env("SHELVES", "A,B").split(",") if s.strip())
    )
    # racks that physically exist but have no node yet: drawn as "awaiting node", never counted offline.
    # A planned shelf becomes live automatically as soon as its node publishes telemetry.
    planned_shelves: tuple[str, ...] = field(
        default_factory=lambda: tuple(s.strip() for s in _env("PLANNED_SHELVES", "B").split(",") if s.strip())
    )

    @property
    def profile(self) -> ThermalProfile:
        return PROFILES[self.profile_name]


settings = Settings()
