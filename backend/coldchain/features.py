"""
Feature extraction shared by training and live inference (no train/serve skew).

One ``FeatureExtractor`` instance is kept per shelf. Each 1 Hz sample is
validated, pushed into rolling windows, and turned into a 9-dimensional
feature vector once the warm-up window is filled.

Features (all per shelf):
    t_mean      mean of valid DS18B20 probes                         [°C]
    t_spread    max - min of valid probes (spatial gradient)          [°C]
    dtdt_short  least-squares slope of t_mean over WINDOW_SHORT       [°C/min]
    dtdt_long   least-squares slope of t_mean over WINDOW_LONG        [°C/min]
    front_delta DHT22 front temp - t_mean (gasket / door infiltration)[°C]
    rh          DHT22 relative humidity                               [%]
    door_ratio  fraction of WINDOW_SHORT the door was open            [0..1]
    noise       std of residuals around the short linear trend        [°C]
    cycle_amp   max - min of t_mean over WINDOW_LONG – the refrigeration
                on/off swing. Collapses when the compressor can no longer
                reach cut-out (gasket leak, undersized cooling) and grows
                when it stops cooling altogether.                     [°C]

Features (9 total) are listed in FEATURE_NAMES.
"""
from __future__ import annotations

import math
from collections import deque

import numpy as np

from .settings import PROBE_KEYS

FEATURE_NAMES = (
    "t_mean", "t_spread", "dtdt_short", "dtdt_long",
    "front_delta", "rh", "door_ratio", "noise", "cycle_amp",
)

# DS18B20 error codes: -127 = disconnected, 85 = power-on reset value
PROBE_INVALID = (-127.0, 85.0)
PROBE_RANGE = (-55.0, 125.0)


def valid_probe(v) -> bool:
    if v is None:
        return False
    try:
        f = float(v)
    except (TypeError, ValueError):
        return False
    if math.isnan(f) or f in PROBE_INVALID:
        return False
    return PROBE_RANGE[0] <= f <= PROBE_RANGE[1]


def _slope_per_min(y: np.ndarray) -> float:
    """OLS slope of evenly spaced 1 Hz samples, returned in °C/min."""
    n = y.size
    if n < 3:
        return 0.0
    x = np.arange(n, dtype=np.float64)
    x -= x.mean()
    return float((x * (y - y.mean())).sum() / (x * x).sum()) * 60.0


class FeatureExtractor:
    def __init__(self, window_short: int = 60, window_long: int = 300, min_samples: int = 30):
        self.ws, self.wl, self.min_samples = window_short, window_long, min_samples
        self.t_mean = deque(maxlen=window_long)
        self.door = deque(maxlen=window_short)
        self.last_valid: dict[str, float] = {}

    def reset(self) -> None:
        self.t_mean.clear()
        self.door.clear()

    def push(self, probes: dict, dht_t, dht_rh, door: int) -> tuple[np.ndarray | None, dict]:
        """Add one sample. Returns (feature_vector or None, info dict)."""
        valid = {k: float(probes[k]) for k in PROBE_KEYS if valid_probe(probes.get(k))}
        invalid = [k for k in PROBE_KEYS if k not in valid]
        self.last_valid.update(valid)

        if valid:
            vals = list(valid.values())
        elif self.last_valid:
            vals = list(self.last_valid.values())      # hold last known values
        else:
            return None, {"invalid_probes": invalid, "warming_up": True}

        t_mean = float(np.mean(vals))
        t_spread = float(max(vals) - min(vals)) if len(vals) > 1 else 0.0
        self.t_mean.append(t_mean)
        self.door.append(1 if door else 0)

        try:
            front = float(dht_t)
            rh = float(dht_rh)
            if math.isnan(front) or math.isnan(rh):
                raise ValueError
        except (TypeError, ValueError):
            front, rh = t_mean, 60.0                   # DHT read failure -> neutral

        info = {"invalid_probes": invalid, "t_mean": t_mean, "t_spread": t_spread,
                "warming_up": len(self.t_mean) < self.min_samples}
        if info["warming_up"]:
            return None, info

        arr = np.fromiter(self.t_mean, dtype=np.float64)
        short = arr[-self.ws:]
        dtdt_s = _slope_per_min(short)
        dtdt_l = _slope_per_min(arr)
        x = np.arange(short.size, dtype=np.float64)
        resid = short - np.polyval(np.polyfit(x, short, 1), x)
        noise = float(resid.std())

        fv = np.array([
            t_mean, t_spread, dtdt_s, dtdt_l,
            front - t_mean, rh, float(np.mean(self.door)), noise,
            float(arr.max() - arr.min()),
        ], dtype=np.float64)
        info.update(dict(zip(FEATURE_NAMES, map(float, fv))))
        return fv, info
