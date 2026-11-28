"""
Lumped-capacitance thermal model of one scaled cold-chain shelf.

Used by BOTH ``train_model.py`` (to synthesise baseline/fault cycles) and
``simulate_esp.py`` (to publish realistic MQTT telemetry), so the training
distribution and the test traffic come from exactly the same physics.

Model (Newton's law of heating/cooling, explicit Euler, dt = 1 s):

    dT/dt = k_leak * (T_room - T)  +  k_cool * (T_evap - T) * compressor_on

* compressor_on follows a hysteresis thermostat (setpoint_low/high)
* door opening multiplies infiltration (k_leak) and warms the front sensor
* faults alter the parameters:
    - gasket_leak      : k_leak ramps 1x -> 5x  (slow upward drift, warm front)
    - compressor_fail  : k_cool -> 0            (steady exponential rise)
    - airflow_block    : rear-right probe offset ramps +3.5 °C (local hotspot)
    - sensor_fault     : rear-left probe noisy / stuck / -127 °C dropouts
    - door_stuck       : door held open
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

from .settings import ThermalProfile

DS18B20_RES = 0.0625   # 12-bit resolution
DHT22_RES = 0.1

FAULTS = ("gasket_leak", "compressor_fail", "airflow_block", "sensor_fault", "door_stuck")


def _q(value: float, res: float) -> float:
    return round(round(value / res) * res, 4)


@dataclass
class ShelfPhysics:
    profile: ThermalProfile
    shelf_id: str = "A"
    seed: int | None = None
    random_doors: bool = True          # brief, legitimate door openings
    door_rate_per_hour: float = 5.0
    k_leak: float = 0.0015             # 1/s infiltration through walls/gasket
    k_cool: float = 0.0035             # 1/s evaporator coupling
    k_door: float = 0.010              # 1/s extra infiltration with door open

    t: float = 0.0
    temp: float = field(init=False)
    rh: float = field(init=False)
    compressor_on: bool = field(init=False, default=False)
    door_open: bool = field(init=False, default=False)
    door_remaining: float = field(init=False, default=0.0)
    faults: dict[str, float] = field(init=False, default_factory=dict)  # name -> activation time
    _stuck_value: float | None = field(init=False, default=None)
    cooler_override: bool | None = field(init=False, default=None)   # manual ON/OFF (simulator only; None = thermostat)

    def __post_init__(self) -> None:
        self.rng = random.Random(self.seed)
        p = self.profile
        self.temp = self.rng.uniform(p.setpoint_low, p.setpoint_high)
        self.rh = 60.0
        self.compressor_on = self.rng.random() < 0.5
        # small fixed per-probe calibration offsets (each physical probe differs)
        self.offsets = {
            "rear_left": self.rng.uniform(-0.25, -0.05),
            "rear_center": self.rng.uniform(-0.1, 0.1),
            "rear_right": self.rng.uniform(0.05, 0.25),
        }
        self.phase = self.rng.uniform(0, 2 * math.pi)

    # ------------------------------------------------------------------ faults
    def set_fault(self, name: str, active: bool = True) -> None:
        if name not in FAULTS:
            raise ValueError(f"unknown fault {name!r}; choose from {FAULTS}")
        if active:
            self.faults.setdefault(name, self.t)
        else:
            self.faults.pop(name, None)
            if name == "sensor_fault":
                self._stuck_value = None

    def clear_faults(self) -> None:
        self.faults.clear()
        self._stuck_value = None

    def open_door(self, seconds: float) -> None:
        self.door_open = True
        self.door_remaining = max(self.door_remaining, seconds)

    def _ramp(self, name: str, ramp_s: float) -> float:
        """0..1 progression of a fault since it was activated."""
        if name not in self.faults:
            return 0.0
        return min(1.0, (self.t - self.faults[name]) / ramp_s)

    # -------------------------------------------------------------------- step
    def step(self, dt: float = 1.0) -> dict:
        p, rng = self.profile, self.rng
        self.t += dt

        # room temperature drifts slowly (tropical day, +/-0.8 °C, 2 h period)
        room = p.ambient_room + 0.8 * math.sin(2 * math.pi * self.t / 7200 + self.phase)

        # --- door ---------------------------------------------------------
        if "door_stuck" in self.faults:
            self.door_open = True
        elif self.door_remaining > 0:
            self.door_remaining -= dt
            self.door_open = self.door_remaining > 0
        elif self.random_doors and rng.random() < self.door_rate_per_hour * dt / 3600:
            self.open_door(rng.uniform(4, 25))
        else:
            self.door_open = False

        # --- thermostat -----------------------------------------------------
        if self.cooler_override is not None:
            self.compressor_on = self.cooler_override
        elif self.temp >= p.setpoint_high:
            self.compressor_on = True
        elif self.temp <= p.setpoint_low:
            self.compressor_on = False

        leak_mult = 1.0 + 4.0 * self._ramp("gasket_leak", 600)
        k_leak = self.k_leak * leak_mult + (self.k_door if self.door_open else 0.0)
        k_cool = 0.0 if "compressor_fail" in self.faults else self.k_cool
        cooling = k_cool * (p.evaporator_temp - self.temp) if self.compressor_on else 0.0
        self.temp += dt * (k_leak * (room - self.temp) + cooling)

        # --- humidity -------------------------------------------------------
        rh_target = 58.0
        if self.compressor_on and k_cool > 0:
            rh_target -= 5.0                         # evaporator dehumidifies
        if self.door_open:
            rh_target = p.ambient_rh
        rh_target += 6.0 * (leak_mult - 1.0) / 4.0   # humid air ingress via gasket
        self.rh += 0.03 * (rh_target - self.rh) + rng.gauss(0, 0.15)
        self.rh = min(99.0, max(20.0, self.rh))

        # --- sensors --------------------------------------------------------
        strat = -0.3 if (self.compressor_on and k_cool > 0) else 0.1   # rear sits near evaporator
        probes: dict[str, float] = {}
        for key, off in self.offsets.items():
            v = self.temp + off + strat + rng.gauss(0, 0.04)
            if key == "rear_right":
                v += 3.5 * self._ramp("airflow_block", 300)
            probes[key] = _q(v, DS18B20_RES)

        if "sensor_fault" in self.faults:
            r = rng.random()
            if r < 0.08:
                probes["rear_left"] = -127.0                     # OneWire dropout
            elif r < 0.25:
                probes["rear_left"] = _q(probes["rear_left"] + rng.gauss(0, 2.5), DS18B20_RES)
            else:
                if self._stuck_value is None:
                    self._stuck_value = probes["rear_left"]
                probes["rear_left"] = self._stuck_value

        front_off = 0.6 + 1.6 * (leak_mult - 1.0) / 4.0 + (2.2 if self.door_open else 0.0)
        dht_t = _q(self.temp + front_off + rng.gauss(0, 0.08), DHT22_RES)
        dht_rh = _q(self.rh, DHT22_RES)

        return {
            "shelf_id": self.shelf_id,
            "probes": probes,
            "dht": {"t": dht_t, "rh": dht_rh},
            "door": 1 if self.door_open else 0,
            "cooler": int(self.compressor_on),       # commanded state; stays 1 during compressor_fail
            "_truth": {"compressor": int(self.compressor_on), "faults": sorted(self.faults)},
        }
