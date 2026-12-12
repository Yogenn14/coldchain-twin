#!/usr/bin/env python3
"""
edge_service.py – Cold-Chain Digital Twin core edge daemon (Raspberry Pi).

Pipeline (one asyncio event loop, no threads):

    ESP8266 node --MQTT--> Mosquitto :1883 --> [ingest] --> [features dT/dt]
        --> [Isolation Forest + envelope] --> [rule engine / alarms]
        --> SQLite (batched, WAL)  +  WebSocket broadcast :8765  +  MQTT commands

Topics
    coldchain/telemetry            ESP32 -> edge   1 Hz JSON per shelf
    coldchain/status/<node_id>     ESP32 -> edge   online/offline (retained + LWT)
    coldchain/command/<node_id>    edge/api -> node  {"buzzer":0|1,"led":"green|amber|red|off","cooler":0|1,
                                                      "door":"open|close"}   (door from the API only)

Safety & access layer: the node may also report "smoke" (MQ-2 raw ADC, null while pre-heating) and the
garage-door servo state "door_cmd"/"door_angle"/"door_fault" ("jammed" = commanded shut but the reed reads
open, "stuck_shut" = commanded open but the reed reads shut). Smoke and door faults raise rule events
and drive the status light; they are deliberately NOT AI features (safety hazards, not thermal drift).
The door is shared by both racks: a node without a reed switch inherits the enclosure's door state.

Grey-box twin (coldchain/twin_model.py): per shelf, the heat-leak and cooling coefficients of the
physical model are re-estimated from the live data, giving a cooling margin vs the healthy baseline,
a remaining-useful-life trend and a 30-min Monte-Carlo forecast ("twin" block in each frame).

Equipment layer: the node reports the cooling unit state ("cooler": 0|1). The edge keeps a rolling
duty cycle / cycles-per-hour per shelf and raises two rule-based equipment events:
"cooling ineffective" (running but temperature still rising) and "overworked" (sustained high duty).

WebSocket messages to browsers (JSON, field "type"):
    snapshot  – sent once on connect: config, last frame per shelf, nodes, recent events
    telemetry – one per incoming sample, with "ai" and "alarm" blocks
    event     – a new alarm/audit event
    status    – every 2 s: node + shelf liveness, client count, uptime

Run:  python edge_service.py          (settings via env vars / backend/.env)
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import signal
import sqlite3
import sys
import time
from collections import deque
from dataclasses import dataclass, field

import aiomqtt
from websockets.asyncio.server import ServerConnection, broadcast, serve

from coldchain import db
from coldchain.ai import AnomalyEngine
from coldchain.twin_model import BaselineStore, GreyBoxTwin
from coldchain.settings import PROBE_KEYS, layout_block, settings

log = logging.getLogger("edge")
SEVERITY_RANK = {"normal": 0, "info": 0, "warning": 1, "critical": 2}
LED_FOR_LEVEL = {"normal": "green", "warning": "amber", "critical": "red"}


def clean(v):
    """Make a value JSON-safe (NaN/inf -> None) and round floats."""
    if isinstance(v, float):
        return None if (math.isnan(v) or math.isinf(v)) else round(v, 4)
    if isinstance(v, dict):
        return {k: clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [clean(x) for x in v]
    return v


def to_float(v):
    try:
        f = float(v)
        return None if math.isnan(f) else f
    except (TypeError, ValueError):
        return None


@dataclass
class ShelfState:
    shelf_id: str
    node_id: str = "unknown"
    last_seen: float = 0.0
    online: bool = False
    door_open_since: float | None = None
    anomaly_active: bool = False
    anomaly_label: str = ""
    conditions: dict[str, str] = field(default_factory=dict)   # condition -> severity
    last_frame: dict | None = None
    cooler: int | None = None                                   # last reported cooling-unit state
    cooler_since: float | None = None                           # when the current ON/OFF state began
    cooler_hist: deque = field(default_factory=lambda: deque(maxlen=settings.duty_window_s))  # 1 Hz samples
    twin: dict | None = None                                    # latest grey-box twin estimate + forecast


@dataclass
class NodeState:
    node_id: str
    state: str = "unknown"
    last_seen: float = 0.0
    ip: str | None = None
    fw: str | None = None
    rssi: int | None = None
    manual_override: bool = False
    last_cmd: dict | None = None
    cooler_ctl: str | None = None       # "thermostat" | "fixed" (always on) | "none" – from the status msg


class EdgeService:
    def __init__(self) -> None:
        self.started = time.time()
        self.engine = AnomalyEngine(settings.model_path)
        self.conn: sqlite3.Connection = db.connect(settings.db_path)
        self.pending_rows: list[tuple] = []
        self.clients: set[ServerConnection] = set()
        self.shelves: dict[str, ShelfState] = {s: ShelfState(s) for s in settings.shelves}
        self.twin_store = BaselineStore()
        self.twins: dict[str, GreyBoxTwin] = {}
        self.nodes: dict[str, NodeState] = {}
        self.cooldowns: dict[tuple, float] = {}
        self.recent_events: deque = deque(maxlen=50)
        self.mqtt: aiomqtt.Client | None = None
        self.enclosure_door = 0                  # shared door: last reed state from any node that has one
        self.msg_count = 0
        self.stop = asyncio.Event()
        self._load_recent_events()
        self._warm_start()

    # ------------------------------------------------------------- helpers
    def _load_recent_events(self) -> None:
        rows = self.conn.execute("SELECT * FROM events ORDER BY id DESC LIMIT 50").fetchall()
        for r in reversed(rows):
            self.recent_events.append(dict(r))

    def _warm_start(self) -> None:
        """Pre-fill the rolling feature windows from SQLite so a restart needs no 5-min warm-up."""
        since = time.time() - 2 * settings.window_long
        for shelf_id in self.shelves:
            rows = self.conn.execute(
                "SELECT t_rear_left, t_rear_center, t_rear_right, t_front, rh, door FROM telemetry "
                "WHERE shelf_id=? AND ts>=? ORDER BY ts DESC LIMIT ?",
                (shelf_id, since, settings.window_long)).fetchall()
            for r in reversed(rows):
                self.engine.process(shelf_id, {"rear_left": r[0], "rear_center": r[1], "rear_right": r[2]},
                                    r[3], r[4], r[5] or 0)
            if rows:
                log.info("warm start: shelf %s primed with %d samples", shelf_id, len(rows))
            hist = self.conn.execute(
                "SELECT cooler FROM telemetry WHERE shelf_id=? AND ts>=? AND cooler IS NOT NULL ORDER BY ts",
                (shelf_id, time.time() - settings.duty_window_s)).fetchall()
            self.shelves[shelf_id].cooler_hist.extend(r[0] for r in hist)
            tw = self.twin(shelf_id)
            rows = self.conn.execute(
                "SELECT t_mean, door, cooler FROM telemetry WHERE shelf_id=? ORDER BY ts DESC LIMIT ?",
                (shelf_id, settings.twin_window_s)).fetchall()
            for r in reversed(rows):
                tw.push(r[0], r[1] or 0, r[2])
            if tw.fit():
                log.info("warm start: twin %s fitted on %d rows (r2=%s)", shelf_id, len(tw.rows), tw.r2)

    def config_block(self) -> dict:
        p = settings.profile
        return {
            "profile": p.name,
            "scale": {"min": p.scale_min, "max": p.scale_max},
            "thresholds": {"setpoint_low": p.setpoint_low, "setpoint_high": p.setpoint_high,
                           "warn": p.warn_temp, "crit": p.crit_temp},
            **layout_block(),
            "model": {k: self.engine.bundle["report"].get(k) for k in
                      ("trained_at", "precision", "recall", "f1", "false_positive_rate")},
        }

    def send_all(self, msg: dict) -> None:
        if self.clients:
            broadcast(self.clients, json.dumps(clean(msg), separators=(",", ":")))

    def twin(self, shelf_id: str) -> GreyBoxTwin:
        if shelf_id not in self.twins:
            self.twins[shelf_id] = GreyBoxTwin(shelf_id, store=self.twin_store)
        return self.twins[shelf_id]

    def update_twin(self, st: ShelfState, ai: dict, door: int, cooler: int | None, node_id: str) -> None:
        """Feed the grey-box twin; every TWIN_FIT_EVERY samples refit, forecast and apply the twin rules."""
        tw = self.twin(st.shelf_id)
        tw.push(ai.get("t_mean"), door, cooler)
        if tw._samples % settings.twin_fit_every or not tw.fit():
            return
        if tw.maybe_lock_baseline(st.anomaly_active):
            p = tw.health()["params"]
            self.raise_event("system", "info", f"Digital twin baseline locked for shelf {st.shelf_id}: "
                             f"k_leak={p['k_leak']:.5f}/s, k_cool={p['k_cool']:.5f}/s (R² {tw.r2})",
                             st.shelf_id, node_id, cooldown=False)
        h = tw.health()
        fc = tw.simulate(ai["t_mean"], cooler) if ai.get("t_mean") is not None and cooler is not None else None
        st.twin = {**h, "forecast": fc, "bias": round(tw.bias, 6)}

        m = h["margin_pct"]
        if m is not None and m < settings.twin_margin_warn:
            self.set_condition(st, "margin", "warning")
            self.raise_event("equipment", "warning",
                             f"Cooling margin {m:.0f}% of baseline - cooler cannot keep up with the heat load "
                             f"(capacity {h['capacity_pct']}%, heat leak x{h['leak_factor']})",
                             st.shelf_id, node_id, m, key="twin-margin")
        else:
            self.set_condition(st, "margin", None)
        if h["rul_h"] is not None and h["rul_h"] < 24:
            self.raise_event("equipment", "warning" if h["rul_h"] < 6 else "info",
                             f"Cooling unit remaining useful life about {h['rul_h']:.1f} h at the current "
                             f"degradation trend ({h['margin_trend_pct_h']} %/h)",
                             st.shelf_id, node_id, h["rul_h"], key="twin-rul")
        if fc and fc["breach_prob"] >= settings.twin_breach_warn:
            self.set_condition(st, "forecast", "warning")
            self.raise_event("anomaly", "warning",
                             f"Forecast: {fc['breach_prob'] * 100:.0f}% probability of exceeding "
                             f"{self.engine.profile.crit_temp} °C within {settings.twin_horizon_min} min"
                             + (f" (ETA ~{fc['breach_eta_min']:.0f} min)" if fc["breach_eta_min"] else ""),
                             st.shelf_id, node_id, fc["breach_prob"], key="twin-forecast")
        else:
            self.set_condition(st, "forecast", None)

    def shelf(self, shelf_id: str) -> ShelfState:
        if shelf_id not in self.shelves:
            self.shelves[shelf_id] = ShelfState(shelf_id)
        return self.shelves[shelf_id]

    def node(self, node_id: str) -> NodeState:
        if node_id not in self.nodes:
            self.nodes[node_id] = NodeState(node_id)
        return self.nodes[node_id]

    # -------------------------------------------------------------- events
    def raise_event(self, type_: str, severity: str, message: str, shelf_id: str | None = None,
                    node_id: str | None = None, value: float | None = None, key: str = "",
                    cooldown: bool = True) -> None:
        ck = (shelf_id, type_, key or message)
        now = time.time()
        if cooldown and now - self.cooldowns.get(ck, 0) < settings.event_cooldown_seconds:
            return
        self.cooldowns[ck] = now
        ev = {"ts": now, "shelf_id": shelf_id, "node_id": node_id, "type": type_,
              "severity": severity, "message": message, "value": value, "acked": 0}
        try:
            ev["id"] = db.insert_event(self.conn, ev)
        except sqlite3.Error as exc:
            log.error("event insert failed: %s", exc)
        self.recent_events.append(ev)
        log.info("EVENT [%s] %s shelf=%s %s", severity.upper(), type_, shelf_id, message)
        self.send_all({"type": "event", "event": ev})

    def set_condition(self, st: ShelfState, name: str, severity: str | None) -> None:
        if severity is None:
            st.conditions.pop(name, None)
        else:
            st.conditions[name] = severity

    def alarm_level(self, st: ShelfState) -> str:
        if not st.conditions:
            return "normal"
        return max(st.conditions.values(), key=lambda s: SEVERITY_RANK[s])

    # ---------------------------------------------------------- actuation
    async def command(self, node_id: str, payload: dict, source: str = "auto") -> None:
        nd = self.node(node_id)
        if source == "auto" and nd.manual_override:
            return
        if nd.last_cmd == payload:
            return
        nd.last_cmd = payload
        body = json.dumps({**payload, "source": source})
        if self.mqtt is None:
            return
        try:
            await self.mqtt.publish(f"{settings.topic_command_prefix}/{node_id}", body, qos=1)
            db.insert_command(self.conn, node_id, body, source)
            log.info("CMD -> %s %s", node_id, body)
        except aiomqtt.MqttError as exc:
            log.warning("command publish failed: %s", exc)

    async def update_actuators(self, node_id: str) -> None:
        if not settings.auto_actuate or node_id == "unknown":
            return
        levels = [self.alarm_level(s) for s in self.shelves.values() if s.node_id == node_id]
        level = max(levels or ["normal"], key=lambda s: SEVERITY_RANK[s])
        await self.command(node_id, {"buzzer": 1 if level == "critical" else 0, "led": LED_FOR_LEVEL[level]})

    # ---------------------------------------------------------- equipment
    def update_equipment(self, st: ShelfState, cooler: int | None, ai: dict, now: float, node_id: str) -> dict:
        """Duty cycle, cycles/hour and the two cooling-unit rules for one shelf."""
        if cooler is None:
            self.set_condition(st, "cooling", None)
            self.set_condition(st, "duty", None)
            return {"cooler": None}
        if cooler != st.cooler:
            st.cooler, st.cooler_since = cooler, now
        st.cooler_hist.append(cooler)
        hist = list(st.cooler_hist)
        duty = 100.0 * sum(hist) / len(hist)
        cycles = sum(1 for a, b in zip(hist, hist[1:]) if b and not a)
        on_s = now - st.cooler_since if cooler and st.cooler_since else 0.0
        window_h = len(hist) / 3600.0

        # rule 1: running long enough but the long-window slope is still positive -> cooling ineffective
        rising = ai.get("ready") and (ai.get("dtdt_long") or 0) > settings.cooling_rise_rate
        if cooler and on_s >= settings.cooling_check_s and rising:
            self.set_condition(st, "cooling", "warning")
            ran = f"{on_s / 60:.0f} min" if on_s >= 60 else f"{on_s:.0f} s"
            self.raise_event("equipment", "warning",
                             f"Cooling unit running {ran} but temperature still rising "
                             f"(+{ai['dtdt_long']:.2f} °C/min) - check Peltier, heatsink fan and door seal",
                             st.shelf_id, node_id, ai["dtdt_long"], key="cooling-ineffective")
        else:
            self.set_condition(st, "cooling", None)

        # rule 2: sustained high duty over a mostly full window -> overworked (leak, door, degraded unit).
        # Not applicable when the unit is wired always-on (cooler_ctl "fixed"): 100 % duty is by design.
        fixed = self.node(node_id).cooler_ctl == "fixed"
        if not fixed and len(hist) >= 0.9 * settings.duty_window_s and duty >= settings.duty_warn_pct:
            self.set_condition(st, "duty", "warning")
            self.raise_event("equipment", "warning",
                             f"Cooling unit overworked: duty {duty:.0f}% over the last "
                             f"{settings.duty_window_s / 60:.0f} min - possible gasket leak or degraded cooling",
                             st.shelf_id, node_id, duty, key="duty-high")
        else:
            self.set_condition(st, "duty", None)

        return {"cooler": cooler, "control": self.node(node_id).cooler_ctl, "on_s": round(on_s), "duty_pct": round(duty, 1),
                "cycles": cycles, "cycles_per_h": round(cycles / window_h, 1) if window_h >= 0.25 else None,
                "window_min": round(len(hist) / 60, 1)}

    # ---------------------------------------------------------- telemetry
    async def handle_telemetry(self, raw: bytes) -> None:
        try:
            msg = json.loads(raw)
            shelf_id = str(msg["shelf_id"])
            probes_in = msg.get("probes") or {}
        except (ValueError, KeyError, TypeError) as exc:
            log.warning("bad telemetry payload (%s): %.120r", exc, raw)
            return

        now = time.time()
        node_id = str(msg.get("node_id", "unknown"))
        probes = {k: to_float(probes_in.get(k)) for k in PROBE_KEYS}
        dht = msg.get("dht") or {}
        dht_t, dht_rh = to_float(dht.get("t")), to_float(dht.get("rh"))
        if "door" in msg:                           # node with the reed switch -> owns the shared door state
            door = 1 if msg.get("door") in (1, True, "1", "open") else 0
            self.enclosure_door = door
        else:                                       # second-rack node without a reed: inherit it
            door = self.enclosure_door
        smoke_f = to_float(msg.get("smoke"))
        smoke = int(smoke_f) if smoke_f is not None else None
        door_ctl = None
        if "door_cmd" in msg or "door_fault" in msg:
            door_ctl = {"cmd": 1 if msg.get("door_cmd") in (1, True, "1", "open") else 0,
                        "angle": to_float(msg.get("door_angle")),
                        "fault": str(msg.get("door_fault") or "") or None}
        cooler_raw = msg.get("cooler")
        cooler = 1 if cooler_raw in (1, True, "1", "on") else 0 if cooler_raw in (0, False, "0", "off") else None

        st = self.shelf(shelf_id)
        if not st.online:
            self.raise_event("system", "info", f"Shelf {shelf_id} telemetry online", shelf_id, node_id,
                             cooldown=False)
        st.node_id, st.last_seen, st.online = node_id, now, True
        nd = self.node(node_id)
        nd.last_seen, nd.state = now, "online"
        if msg.get("rssi") is not None:
            nd.rssi = int(msg["rssi"])
        self.set_condition(st, "offline", None)

        ai = self.engine.process(shelf_id, probes, dht_t, dht_rh, door)
        p = settings.profile

        # ---------------- rule engine ----------------
        bad = ai["invalid_probes"]
        if bad:
            self.raise_event("probe_fault", "warning", f"Invalid reading from {', '.join(bad)}",
                             shelf_id, node_id, key=",".join(bad))
        if dht_t is None or dht_rh is None:
            self.raise_event("probe_fault", "warning", "DHT22 read failure", shelf_id, node_id, key="dht")
        self.set_condition(st, "probe", "warning" if (bad or dht_t is None) else None)

        valid_t = [v for k, v in probes.items() if k not in bad and v is not None]
        t_max = max(valid_t) if valid_t else None
        if t_max is not None and t_max >= p.crit_temp:
            self.set_condition(st, "temp", "critical")
            self.raise_event("threshold", "critical", f"Temperature {t_max:.1f} °C ≥ critical {p.crit_temp} °C",
                             shelf_id, node_id, t_max, key="crit")
        elif t_max is not None and t_max >= p.warn_temp:
            self.set_condition(st, "temp", "warning")
            self.raise_event("threshold", "warning", f"Temperature {t_max:.1f} °C ≥ warning {p.warn_temp} °C",
                             shelf_id, node_id, t_max, key="warn")
        else:
            self.set_condition(st, "temp", None)

        if door:
            st.door_open_since = st.door_open_since or now
            open_s = now - st.door_open_since
            if open_s >= 2 * settings.door_alarm_seconds:
                self.set_condition(st, "door", "critical")
                self.raise_event("door", "critical", f"Door open {open_s:.0f} s", shelf_id, node_id, open_s,
                                 key="door-crit")
            elif open_s >= settings.door_alarm_seconds:
                self.set_condition(st, "door", "warning")
                self.raise_event("door", "warning", f"Door open {open_s:.0f} s", shelf_id, node_id, open_s,
                                 key="door-warn")
        else:
            if st.door_open_since and now - st.door_open_since >= settings.door_alarm_seconds:
                self.raise_event("door", "info", f"Door closed after {now - st.door_open_since:.0f} s",
                                 shelf_id, node_id, cooldown=False)
            st.door_open_since = None
            self.set_condition(st, "door", None)

        # smoke / gas (MQ-2) – safety rule, independent of the thermal AI
        if smoke is not None and smoke >= settings.smoke_crit:
            self.set_condition(st, "smoke", "critical")
            self.raise_event("smoke", "critical", f"Smoke / gas detected: MQ-2 {smoke} ≥ critical {settings.smoke_crit}",
                             shelf_id, node_id, smoke, key="smoke-crit")
        elif smoke is not None and smoke >= settings.smoke_warn:
            self.set_condition(st, "smoke", "warning")
            self.raise_event("smoke", "warning", f"Smoke / gas rising: MQ-2 {smoke} ≥ warning {settings.smoke_warn}",
                             shelf_id, node_id, smoke, key="smoke-warn")
        else:
            self.set_condition(st, "smoke", None)

        # garage-door actuator vs reed switch (fault decided on the node, after the servo has settled)
        fault = door_ctl["fault"] if door_ctl else None
        if fault == "jammed":
            self.set_condition(st, "door_fault", "critical")
            self.raise_event("door", "critical", "Door jammed / forced open: servo commanded CLOSED but the reed "
                             "switch reads OPEN", shelf_id, node_id, key="door-jam")
        elif fault == "stuck_shut":
            self.set_condition(st, "door_fault", "warning")
            self.raise_event("door", "warning", "Door stuck shut: servo commanded OPEN but the reed switch "
                             "still reads SHUT - check servo horns / hinge", shelf_id, node_id, key="door-stuck")
        else:
            self.set_condition(st, "door_fault", None)

        if ai["is_anomaly"] and st.anomaly_active and ai["label"] != st.anomaly_label \
                and ai["label"] not in ("Normal", "Unusual thermal pattern"):
            st.anomaly_label = ai["label"]           # root-cause hypothesis became more specific
            self.raise_event("anomaly", "warning", f"Diagnosis refined: {ai['label']} – {ai['advice']}",
                             shelf_id, node_id, ai["anomaly_score"], key="refine:" + ai["label"])
        if ai["is_anomaly"] and not st.anomaly_active:
            st.anomaly_active = True
            st.anomaly_label = ai["label"]
            sev = "critical" if ai["health"] < 50 else "warning"
            self.raise_event("anomaly", sev, f"{ai['label']} – {ai['advice']} (score {ai['anomaly_score']:.2f})",
                             shelf_id, node_id, ai["anomaly_score"], key=ai["label"])
        elif not ai["is_anomaly"] and st.anomaly_active:
            st.anomaly_active = False
            self.raise_event("anomaly", "info", "Thermal behaviour back to baseline", shelf_id, node_id,
                             cooldown=False)
        if st.anomaly_active:
            self.set_condition(st, "anomaly", "critical" if ai["health"] < 50 else "warning")
        else:
            self.set_condition(st, "anomaly", None)

        equipment = self.update_equipment(st, cooler, ai, now, node_id)
        self.update_twin(st, ai, door, cooler, node_id)

        level = self.alarm_level(st)
        frame = {
            "type": "telemetry", "ts": now, "node_id": node_id, "shelf_id": shelf_id,
            "seq": msg.get("seq"), "device_ts": msg.get("ts"), "rssi": nd.rssi,
            "probes": probes, "dht": {"t": dht_t, "rh": dht_rh}, "door": door,
            "door_open_s": round(now - st.door_open_since, 1) if st.door_open_since else 0,
            "door_ctl": door_ctl, "smoke": smoke,
            "ai": ai, "equipment": equipment, "twin": st.twin,
            "alarm": {"level": level, "conditions": dict(st.conditions)},
        }
        st.last_frame = frame
        self.msg_count += 1
        self.send_all(frame)

        self.pending_rows.append((
            now, node_id, shelf_id, msg.get("seq"), probes["rear_left"], probes["rear_center"],
            probes["rear_right"], dht_t, dht_rh, door, ai.get("t_mean"), ai.get("t_spread"),
            ai.get("dtdt"), ai.get("dtdt_long"), ai.get("anomaly_score"), int(ai.get("is_anomaly", False)),
            ai.get("health"), ai.get("label"), cooler, smoke,
        ))
        await self.update_actuators(node_id)

    def handle_status(self, topic: str, raw: bytes) -> None:
        node_id = topic.rsplit("/", 1)[-1]
        nd = self.node(node_id)
        text = raw.decode("utf-8", "replace").strip()
        try:
            info = json.loads(text)
            if not isinstance(info, dict):
                info = {"state": str(info)}
        except ValueError:
            info = {"state": text}
        new_state = str(info.get("state", "online")).lower()
        nd.ip, nd.fw = info.get("ip", nd.ip), info.get("fw", nd.fw)
        nd.cooler_ctl = info.get("cooler_ctl", nd.cooler_ctl)
        if new_state != nd.state:
            sev = "warning" if new_state == "offline" else "info"
            self.raise_event("system", sev, f"Node {node_id} is {new_state}", node_id=node_id, cooldown=False)
        nd.state = new_state
        if new_state == "online":
            nd.last_seen = time.time()
            nd.last_cmd = None            # node rebooted -> resend actuator state

    def handle_command_echo(self, topic: str, raw: bytes) -> None:
        """Track manual overrides issued by the REST API (source starts with 'api')."""
        node_id = topic.rsplit("/", 1)[-1]
        try:
            cmd = json.loads(raw)
        except ValueError:
            return
        if str(cmd.get("source", "")).startswith("api") and cmd.get("door") in ("open", "close"):
            self.raise_event("actuator", "info", f"Door {cmd['door'].upper()} requested on {node_id} "
                             f"({cmd.get('source')})", node_id=node_id, cooldown=False)
        if str(cmd.get("source", "")).startswith("api") and "override" in cmd:
            nd = self.node(node_id)
            nd.manual_override = bool(cmd["override"])
            if not nd.manual_override:
                nd.last_cmd = None
            self.raise_event("actuator", "info",
                             f"Manual override {'ON' if nd.manual_override else 'released'} on {node_id} "
                             f"({cmd.get('source')})", node_id=node_id, cooldown=False)

    # --------------------------------------------------------------- tasks
    async def mqtt_loop(self) -> None:
        backoff = 1
        while not self.stop.is_set():
            try:
                async with aiomqtt.Client(
                    settings.mqtt_host, settings.mqtt_port,
                    username=settings.mqtt_user or None, password=settings.mqtt_pass or None,
                    identifier=f"coldchain-edge-{int(self.started)}", keepalive=30,
                ) as client:
                    self.mqtt = client
                    await client.subscribe(settings.topic_telemetry, qos=0)
                    await client.subscribe(settings.topic_status, qos=1)
                    await client.subscribe(f"{settings.topic_command_prefix}/+", qos=1)
                    log.info("MQTT connected %s:%s", settings.mqtt_host, settings.mqtt_port)
                    self.raise_event("system", "info", "Edge service connected to MQTT broker", cooldown=False)
                    backoff = 1
                    async for m in client.messages:
                        topic = m.topic.value
                        try:
                            if m.topic.matches(settings.topic_telemetry):
                                await self.handle_telemetry(m.payload)
                            elif m.topic.matches(settings.topic_status):
                                self.handle_status(topic, m.payload)
                            elif m.topic.matches(f"{settings.topic_command_prefix}/+"):
                                self.handle_command_echo(topic, m.payload)
                        except Exception:  # never let one bad message kill the daemon
                            log.exception("error handling message on %s", topic)
            except aiomqtt.MqttError as exc:
                self.mqtt = None
                log.warning("MQTT disconnected (%s) – retry in %ss", exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30)

    async def flush_loop(self) -> None:
        while not self.stop.is_set():
            await asyncio.sleep(settings.db_flush_seconds)
            self.flush()

    def flush(self) -> None:
        rows, self.pending_rows = self.pending_rows, []
        if rows:
            try:
                db.insert_telemetry_many(self.conn, rows)
            except sqlite3.Error as exc:
                log.error("telemetry flush failed (%d rows kept): %s", len(rows), exc)
                self.pending_rows = rows + self.pending_rows

    async def watchdog_loop(self) -> None:
        while not self.stop.is_set():
            await asyncio.sleep(2)
            now = time.time()
            for st in self.shelves.values():
                if st.online and now - st.last_seen > settings.offline_seconds:
                    st.online = False
                    self.set_condition(st, "offline", "warning")
                    self.raise_event("offline", "warning",
                                     f"No telemetry from shelf {st.shelf_id} for {settings.offline_seconds:.0f} s",
                                     st.shelf_id, st.node_id, cooldown=False)
            for nd in self.nodes.values():
                if nd.state == "online" and now - nd.last_seen > 3 * settings.offline_seconds:
                    nd.state = "stale"
            self.send_all(self.status_block())

    def status_block(self) -> dict:
        now = time.time()
        return {
            "type": "status", "ts": now, "uptime_s": round(now - self.started),
            "mqtt": self.mqtt is not None, "clients": len(self.clients), "messages": self.msg_count,
            "shelves": {s: {"online": st.online, "node_id": st.node_id,
                            "planned": s in settings.planned_shelves and not st.last_seen,
                            "age_s": round(now - st.last_seen, 1) if st.last_seen else None,
                            "level": self.alarm_level(st)} for s, st in self.shelves.items()},
            "nodes": {n: {"state": nd.state, "ip": nd.ip, "fw": nd.fw, "rssi": nd.rssi,
                          "manual_override": nd.manual_override, "cooler_ctl": nd.cooler_ctl,
                          "age_s": round(now - nd.last_seen, 1) if nd.last_seen else None}
                      for n, nd in self.nodes.items()},
        }

    async def retention_loop(self) -> None:
        while not self.stop.is_set():
            try:
                n = await asyncio.to_thread(db.purge_older_than, db.connect(settings.db_path),
                                            settings.retention_days)
                if n:
                    log.info("retention: purged %d telemetry rows", n)
            except sqlite3.Error as exc:
                log.warning("retention failed: %s", exc)
            await asyncio.sleep(3600)

    async def ws_handler(self, ws: ServerConnection) -> None:
        self.clients.add(ws)
        log.info("WS client connected (%d) %s", len(self.clients), ws.remote_address)
        try:
            snapshot = {
                "type": "snapshot", "config": self.config_block(),
                "shelves": {s: st.last_frame for s, st in self.shelves.items() if st.last_frame},
                "events": list(self.recent_events), **{k: v for k, v in self.status_block().items()
                                                       if k in ("nodes", "uptime_s", "mqtt")},
            }
            await ws.send(json.dumps(clean(snapshot), separators=(",", ":")))
            async for raw in ws:              # browsers only send keep-alive pings
                if raw == "ping":
                    await ws.send('{"type":"pong"}')
        except Exception as exc:  # connection closed abruptly
            log.debug("ws closed: %s", exc)
        finally:
            self.clients.discard(ws)
            log.info("WS client disconnected (%d)", len(self.clients))

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, self.stop.set)
            except NotImplementedError:  # Windows
                pass
        async with serve(self.ws_handler, settings.ws_host, settings.ws_port, ping_interval=20,
                         max_size=2 ** 16):
            log.info("WebSocket server on ws://%s:%s  profile=%s  shelves=%s",
                     settings.ws_host, settings.ws_port, settings.profile_name, ",".join(settings.shelves))
            tasks = [asyncio.create_task(c) for c in
                     (self.mqtt_loop(), self.flush_loop(), self.watchdog_loop(), self.retention_loop())]
            await self.stop.wait()
            log.info("shutting down…")
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        self.flush()
        self.conn.close()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-7s %(name)s: %(message)s")
    service = EdgeService()
    try:
        if sys.platform == "win32" and sys.version_info >= (3, 12):
            asyncio.run(service.run(), loop_factory=asyncio.SelectorEventLoop)
        elif sys.platform == "win32":
            asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
            asyncio.run(service.run())
        else:
            asyncio.run(service.run())
    except KeyboardInterrupt:
        log.info("Ctrl+C – flushing buffered telemetry and exiting")
        service.flush()
        service.conn.close()


if __name__ == "__main__":
    main()
