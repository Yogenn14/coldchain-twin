#!/usr/bin/env python3
"""
simulate_esp.py – virtual acquisition node (NodeMCU ESP8266) for hardware-free testing.

Publishes exactly the same MQTT contract as firmware/coldchain_node/coldchain_node.ino:

    coldchain/telemetry          {"node_id","shelf_id","seq","ts","probes":{...},"dht":{"t","rh"},"door","cooler",
                                  "smoke","door_cmd","door_angle","door_fault","rssi"}
    coldchain/status/<node_id>   {"state":"online","ip","fw"}   (retained, LWT = offline)

and listens on coldchain/command/<node_id> for LED / cooler / door commands. The enclosure-level
hardware (MQ-2 smoke sensor, garage-door servos + reed) is reported on the FIRST shelf only, as on the
real prototype where it is wired to node A.

Examples
    python simulate_esp.py                                  # 2 shelves, normal operation
    python simulate_esp.py --scenario demo                  # scripted viva demo (door, leak, hotspot…)
    python simulate_esp.py --scenario gasket_leak --shelf B --after 90
    python simulate_esp.py --speed 10                       # 10x faster (fills history quickly)
    python simulate_esp.py --scenario smoke --after 120     # MQ-2 smoke alarm
    python simulate_esp.py --scenario door_jam --after 60   # door forced open while commanded shut

Interactive commands while running (type + Enter):
    door A 45            open shelf A door for 45 s (as if the servo opened it)
    gate open|close      garage-door servo command (same as the dashboard button)
    jam / unjam          door forced open while the servo is commanded shut
    smoke on|off         start / stop a smoke-gas event at the MQ-2
    fault B gasket_leak  activate fault  (gasket_leak|compressor_fail|airflow_block|sensor_fault|door_stuck)
    clear B              clear all faults on shelf B
    drop A / resume A    stop / resume publishing shelf A (offline test)
    status               print current simulated state
    quit
"""
from __future__ import annotations

import argparse
import json
import random
import sys
import threading
import time

import paho.mqtt.client as mqtt

from coldchain.physics import FAULTS, ShelfPhysics
from coldchain.settings import PROFILES, settings

DEMO_SCRIPT = [  # (seconds from start, action, shelf, arg)
    (90, "door", "A", 80),
    (240, "fault", "B", "gasket_leak"),
    (1080, "clear", "B", None),
    (1200, "fault", "A", "airflow_block"),
    (1700, "clear", "A", None),
    (1800, "fault", "B", "sensor_fault"),
    (1920, "clear", "B", None),
    (1400, "smoke", None, "on"),
    (1520, "smoke", None, "off"),
    (2000, "fault", "A", "compressor_fail"),
    (2600, "clear", "A", None),
    (2700, "jam", None, None),
    (2780, "unjam", None, None),
    (2900, "restart", None, None),
]


class VirtualNode:
    def __init__(self, args):
        self.args = args
        self.profile = PROFILES[args.profile]
        self.node_id = args.node_id
        self.shelves = {sid: ShelfPhysics(self.profile, shelf_id=sid, seed=args.seed + i,
                                          random_doors=not args.no_random_doors)
                        for i, sid in enumerate(args.shelves.split(","))}
        self.dropped: set[str] = set()
        self.seq = 0
        self.lock = threading.Lock()
        self.running = True
        self.t_start = time.time()
        self.script_pos = 0
        self.first = next(iter(self.shelves))      # shelf that carries the enclosure hardware (node A)
        self.door_manual: int | None = None        # servo command from the API; None = follows the door
        self.mismatch_s = 0.0                      # how long servo command and reed have disagreed
        self.smoke_base = random.uniform(120, 170)  # clean-air MQ-2 reading
        self.smoke_extra = 0.0
        self.smoke_on = False

        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"{self.node_id}-{random.randint(0, 9999)}")
        if settings.mqtt_user:
            self.client.username_pw_set(settings.mqtt_user, settings.mqtt_pass)
        self.status_topic = f"coldchain/status/{self.node_id}"
        self.client.will_set(self.status_topic, json.dumps({"state": "offline"}), qos=1, retain=True)
        self.client.on_connect = self.on_connect
        self.client.on_message = self.on_message

    # ------------------------------------------------------------------ mqtt
    def on_connect(self, client, userdata, flags, reason_code, properties):
        print(f"[sim] connected to {self.args.host}:{self.args.port} rc={reason_code}")
        client.publish(self.status_topic, json.dumps({"state": "online", "ip": "127.0.0.1", "fw": "sim-2.6.0",
                                                         "cooler_ctl": "thermostat"}),
                       qos=1, retain=True)
        client.subscribe(f"{settings.topic_command_prefix}/{self.node_id}", qos=1)

    def on_message(self, client, userdata, msg):
        try:
            cmd = json.loads(msg.payload)
        except ValueError:
            return
        if str(cmd.get("source", "")).startswith("api") and ("cooler" in cmd or cmd.get("override") is False):
            forced = None if cmd.get("override") is False else bool(cmd.get("cooler"))
            with self.lock:
                for sh in self.shelves.values():
                    sh.cooler_override = forced
            print(f"[sim] COOLER  {'thermostat' if forced is None else ('forced ON' if forced else 'forced OFF')}")
        if cmd.get("door") in ("open", "close"):
            self.act("gate", None, cmd["door"])
            return
        buzzer = "ON " if cmd.get("buzzer") else "off"
        print(f"[sim] ACTUATOR  led={cmd.get('led', '-'):5s} buzzer={buzzer} source={cmd.get('source')}"
              f"{'  (manual override)' if cmd.get('override') else ''}")

    # --------------------------------------------------------------- actions
    def act(self, action: str, shelf: str | None, arg=None) -> None:
        with self.lock:
            if action == "restart":
                self.t_start, self.script_pos = time.time(), 0
                print("[sim] demo script restarting")
                return
            if action in ("gate", "jam", "unjam", "smoke"):
                sh = self.shelves[self.first]
                if action == "gate":                       # servo command: lift / lower the door
                    self.door_manual = 1 if arg == "open" else None   # after a close the door follows the servo again
                    if arg == "open":
                        sh.open_door(1e9)
                    else:
                        sh.door_remaining, sh.door_open = 0.0, False
                elif action == "jam":                      # forced open while commanded shut
                    self.door_manual = 0
                    sh.set_fault("door_stuck")
                elif action == "unjam":
                    sh.set_fault("door_stuck", False)
                    self.door_manual = None
                else:
                    self.smoke_on = arg == "on"
                print(f"[sim] >> {action} {arg or ''}")
                return
            sh = self.shelves.get(shelf or "")
            if sh is None:
                print(f"[sim] unknown shelf {shelf!r}; have {list(self.shelves)}")
                return
            if action == "door":
                sh.open_door(float(arg or 30))
            elif action == "fault":
                sh.set_fault(arg)
            elif action == "clear":
                sh.clear_faults()
            elif action == "drop":
                self.dropped.add(shelf)
            elif action == "resume":
                self.dropped.discard(shelf)
        print(f"[sim] >> {action} {shelf} {arg if arg is not None else ''}")

    def stdin_loop(self) -> None:
        for line in sys.stdin:
            parts = line.split()
            if not parts:
                continue
            cmd = parts[0].lower()
            try:
                if cmd in ("quit", "exit"):
                    self.running = False
                    return
                if cmd == "status":
                    for sid, sh in self.shelves.items():
                        print(f"   {sid}: T={sh.temp:.2f} comp={'ON' if sh.compressor_on else 'off'} "
                              f"door={'OPEN' if sh.door_open else 'closed'} faults={sorted(sh.faults)}"
                              f"{' DROPPED' if sid in self.dropped else ''}")
                elif cmd == "door":
                    self.act("door", parts[1].upper(), float(parts[2]) if len(parts) > 2 else 30)
                elif cmd == "fault":
                    if parts[2] not in FAULTS:
                        print(f"   faults: {FAULTS}")
                        continue
                    self.act("fault", parts[1].upper(), parts[2])
                elif cmd in ("clear", "drop", "resume"):
                    self.act(cmd, parts[1].upper())
                elif cmd == "gate" and parts[1] in ("open", "close"):
                    self.act("gate", None, parts[1])
                elif cmd in ("jam", "unjam"):
                    self.act(cmd, None)
                elif cmd == "smoke" and parts[1] in ("on", "off"):
                    self.act("smoke", None, parts[1])
                else:
                    print(__doc__.split("Interactive commands")[1])
            except (IndexError, ValueError) as exc:
                print(f"   bad command: {exc}")

    def enclosure_hw(self, door: int, sim_s: int) -> dict:
        """MQ-2 + garage-door servo fields, computed like the firmware does (1 call per simulated second)."""
        target = 260.0 if self.smoke_on else 0.0              # smoke drives the raw ADC up by ~260
        self.smoke_extra += 0.06 * (target - self.smoke_extra)
        smoke = None if sim_s < 60 else int(self.smoke_base + self.smoke_extra + random.gauss(0, 4))  # pre-heat
        cmd = door if self.door_manual is None else self.door_manual
        self.mismatch_s = self.mismatch_s + 1 if cmd != door else 0.0
        fault = None
        if self.mismatch_s > 2:                                 # node waits 2 s after the servo settles
            fault = "jammed" if (cmd == 0 and door) else "stuck_shut"
        return {"smoke": smoke, "door_cmd": cmd, "door_angle": 90 if cmd else 0, "door_fault": fault}

    # ------------------------------------------------------------------ loop
    def run(self) -> None:
        self.client.connect_async(self.args.host, self.args.port, keepalive=30)
        self.client.loop_start()
        threading.Thread(target=self.stdin_loop, daemon=True).start()

        a = self.args
        if a.scenario not in ("normal", "demo"):
            print(f"[sim] scenario '{a.scenario}' on shelf {a.shelf} after {a.after}s")
        period = 1.0 / a.speed
        next_t = time.time()
        sim_seconds = 0
        try:
            while self.running:
                # scripted scenarios run on SIMULATED time so --speed accelerates them too
                if a.scenario == "demo":
                    while self.script_pos < len(DEMO_SCRIPT) and sim_seconds >= DEMO_SCRIPT[self.script_pos][0]:
                        _, act, shelf, arg = DEMO_SCRIPT[self.script_pos]
                        self.script_pos += 1
                        self.act(act, shelf, arg)
                        if act == "restart":
                            sim_seconds = 0
                elif a.scenario != "normal" and sim_seconds == a.after:
                    if a.scenario == "door":
                        self.act("door", a.shelf, a.door_seconds)
                    elif a.scenario == "smoke":
                        self.act("smoke", None, "on")
                    elif a.scenario == "door_jam":
                        self.act("jam", None)
                    else:
                        self.act("fault", a.shelf, a.scenario)

                with self.lock:
                    for sid, sh in self.shelves.items():
                        s = sh.step(1.0)
                        if sid in self.dropped:
                            continue
                        self.seq += 1
                        payload = {
                            "node_id": self.node_id, "shelf_id": sid, "seq": self.seq,
                            "ts": int(time.time() * 1000), "probes": s["probes"], "dht": s["dht"],
                            "door": s["door"], "cooler": s["cooler"], "rssi": random.randint(-67, -55),
                        }
                        if sid == self.first:
                            payload.update(self.enclosure_hw(s["door"], sim_seconds))
                        if a.dht_fail and random.random() < a.dht_fail:
                            payload["dht"] = {"t": None, "rh": None}
                        self.client.publish(settings.topic_telemetry, json.dumps(payload), qos=0)
                        if a.verbose:
                            print(json.dumps(payload))
                sim_seconds += 1
                if sim_seconds % 30 == 0 and not a.verbose:
                    line = "  ".join(f"{sid}:{sh.temp:5.2f}°C{'*' if sh.compressor_on else ' '}"
                                     f"{' DOOR' if sh.door_open else ''}{' ' + ','.join(sh.faults) if sh.faults else ''}"
                                     for sid, sh in self.shelves.items())
                    print(f"[sim] t={sim_seconds:5d}s  {line}")
                next_t += period
                time.sleep(max(0.0, next_t - time.time()))
        except KeyboardInterrupt:
            pass
        finally:
            self.client.publish(self.status_topic, json.dumps({"state": "offline"}), qos=1, retain=True).wait_for_publish(2)
            self.client.loop_stop()
            self.client.disconnect()
            print("[sim] stopped")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default=settings.mqtt_host)
    ap.add_argument("--port", type=int, default=settings.mqtt_port)
    ap.add_argument("--node-id", default="esp8266-sim")
    ap.add_argument("--shelves", default=",".join(settings.shelves))
    ap.add_argument("--profile", default=settings.profile_name, choices=sorted(PROFILES))
    ap.add_argument("--scenario", default="normal", choices=["normal", "demo", "door", "smoke", "door_jam", *FAULTS])
    ap.add_argument("--shelf", default="B", help="target shelf for --scenario")
    ap.add_argument("--after", type=int, default=60, help="seconds before scenario starts")
    ap.add_argument("--door-seconds", type=float, default=90)
    ap.add_argument("--speed", type=float, default=1.0, help="time acceleration (samples/s per shelf)")
    ap.add_argument("--dht-fail", type=float, default=0.0, help="probability of a DHT22 read failure")
    ap.add_argument("--no-random-doors", action="store_true")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("-v", "--verbose", action="store_true", help="print every payload")
    VirtualNode(ap.parse_args()).run()


if __name__ == "__main__":
    main()
