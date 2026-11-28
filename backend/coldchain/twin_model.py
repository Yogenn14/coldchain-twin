"""
Grey-box digital-twin model of one shelf: live parameter estimation, cooling-unit
health / remaining useful life, probabilistic forecasting and what-if simulation.

The model has the same physical structure as ``physics.py`` (first-order lumped
thermal balance, Newton's law of cooling) but its coefficients are *identified
from the live telemetry* instead of being assumed:

    dT/dt = k_leak (T_room - T) + k_door (T_room - T) door + k_cool (T_evap - T) u

    T       mean rack temperature (°C)            door  0/1 reed switch
    u       cooling unit state 0/1 ("cooler")     T_room, T_evap  profile constants

Estimation (moving-window least squares, refit every TWIN_FIT_EVERY samples):
  * 1 Hz samples are aggregated into TWIN_STEP_S steps; each step gives one row
    y = ΔT/Δt (K/s) with regressors averaged over the step;
  * a weak ridge prior (worth TWIN_PRIOR_ROWS rows) pulls each coefficient towards
    the healthy baseline (or the nominal physics value before a baseline exists),
    so a coefficient that is not excited in the window – e.g. k_door when the door
    stayed shut – stays at its prior instead of drifting;
  * the parameter covariance (σ² (XᵀX)⁻¹) and R² are reported.

Health: the first well-fitted, anomaly-free window is locked as the *baseline*
(persisted in TWIN_BASELINE_PATH). The primary indicator is the **cooling margin**
= (k_cool / k_leak) / (k_cool / k_leak)_baseline, i.e. cooling power relative to the
heat load. It stays identifiable even when the cooler runs continuously (then only
the ratio of the two coefficients is observable), whereas the separate breakdown –
cooling capacity k_cool/k_cool,base and heat-leak factor k_leak/k_leak,base – is
reported as indicative. A linear trend of the margin over TWIN_RUL_WINDOW_S gives
the remaining useful life until it reaches TWIN_FAIL_PCT.

Forecast bias correction: the weighted mean residual of the most recent rows (model
error from e.g. an unmeasured room temperature) is added as a constant drift term,
analogous to the innovation correction of a Kalman filter.

Forecast / what-if: Monte-Carlo simulation of the identified model with the
node's thermostat (hysteresis at the profile setpoints), sampling the parameters
from their covariance and adding the fitted residual noise -> p05 / p50 / p95
trajectories and the probability of breaching the critical temperature.

References: grey-box refrigeration models with re-estimated parameters
(Leerbeck et al., 2023); grey-box models for refrigeration fault detection
(Poks et al., 2023).
"""
from __future__ import annotations

import json
import time
from collections import deque
from pathlib import Path

import numpy as np

from .settings import ThermalProfile, settings

PARAMS = ("k_leak", "k_door", "k_cool")
NOMINAL = {"k_leak": 0.0015, "k_door": 0.010, "k_cool": 0.0035}   # nominal values of physics.py (1/s)
SCENARIOS = ("cooler_fail", "door_open", "gasket_leak", "room_hot")


# ------------------------------------------------------------- baseline store
class BaselineStore:
    """Healthy-baseline coefficients per shelf, shared by the edge service and the API via a JSON file."""

    def __init__(self, path: str | Path = settings.twin_baseline_path):
        self.path = Path(path)
        self._mtime = None
        self.data: dict[str, dict] = {}
        self.reload()

    def reload(self) -> None:
        try:
            m = self.path.stat().st_mtime
        except OSError:
            self.data, self._mtime = {}, None
            return
        if m != self._mtime:
            try:
                self.data = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                self.data = {}
            self._mtime = m

    def get(self, shelf: str) -> dict | None:
        self.reload()
        return self.data.get(shelf)

    def set(self, shelf: str, theta: np.ndarray, r2: float | None) -> None:
        self.reload()
        self.data[shelf] = {**{k: float(v) for k, v in zip(PARAMS, theta)}, "r2": r2, "ts": time.time()}
        self._write()

    def clear(self, shelf: str | None = None) -> None:
        self.reload()
        if shelf:
            self.data.pop(shelf, None)
        else:
            self.data = {}
        self._write()

    def _write(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.data, indent=2), encoding="utf-8")
        self._mtime = self.path.stat().st_mtime


# --------------------------------------------------------------- grey-box twin
class GreyBoxTwin:
    def __init__(self, shelf: str, profile: ThermalProfile | None = None, store: BaselineStore | None = None):
        self.shelf = shelf
        self.p = profile or settings.profile
        self.store = store
        self.step = settings.twin_step_s
        self.rows: deque = deque(maxlen=max(10, settings.twin_window_s // self.step))
        self._acc: list[tuple[float, int, int]] = []
        self.theta = np.array([NOMINAL[k] for k in PARAMS])
        self.cov: np.ndarray | None = None
        self.sigma: float | None = None
        self.r2: float | None = None
        self.bias = 0.0                                # recent mean residual (K/s) used by the forecast
        self.excited = {k: False for k in PARAMS}
        self.capacity_hist: deque = deque(maxlen=max(10, settings.twin_rul_window_s // 60))
        self._samples = 0
        self._last_cap_t = -1e9

    # ---------------------------------------------------------------- data
    def push(self, t_mean: float | None, door: int, cooler: int | None) -> None:
        """Add one 1 Hz sample. Samples without a temperature or cooler state break the current step."""
        if t_mean is None or cooler is None:
            self._acc.clear()
            return
        self._acc.append((float(t_mean), int(bool(door)), int(cooler)))
        self._samples += 1
        if len(self._acc) <= self.step:
            return
        a = np.array(self._acc[:-1])
        n = len(a)
        T, d, u = a[:, 0], a[:, 1], a[:, 2]
        tr, te = self.p.ambient_room, self.p.evaporator_temp
        self.rows.append((float(np.mean(tr - T)), float(np.mean((tr - T) * d)), float(np.mean((te - T) * u)),
                          (self._acc[-1][0] - self._acc[0][0]) / n))
        self._acc = self._acc[-1:]

    def prior(self) -> np.ndarray:
        b = self.store.get(self.shelf) if self.store else None
        return np.array([b[k] for k in PARAMS]) if b else np.array([NOMINAL[k] for k in PARAMS])

    # ------------------------------------------------------------- estimate
    def fit(self) -> bool:
        if len(self.rows) < settings.twin_min_rows:
            return False
        A = np.array(self.rows)
        X, y = A[:, :3], A[:, 3]
        # exponential forgetting: a row TWIN_HALFLIFE_S old counts half, so the estimate follows a
        # fault within minutes instead of averaging it with an hour of healthy data
        age_s = (len(y) - 1 - np.arange(len(y))) * self.step
        w = 0.5 ** (age_s / settings.twin_halflife_s)
        sw = np.sqrt(w)[:, None]
        prior = self.prior()
        rms = np.sqrt((w[:, None] * X ** 2).sum(axis=0) / w.sum())
        s = np.sqrt(settings.twin_prior_rows) * np.where(rms > 1e-9, rms, 1.0)
        Xa = np.vstack([X * sw, np.diag(s)])
        ya = np.concatenate([y * sw[:, 0], s * prior])
        theta, *_ = np.linalg.lstsq(Xa, ya, rcond=None)
        resid = y - X @ theta
        n_eff = w.sum()
        sigma2 = float((w * resid ** 2).sum()) / max(n_eff - 3, 1)
        self.cov = sigma2 * np.linalg.inv(Xa.T @ Xa)
        y_bar = float((w * y).sum() / n_eff)
        ss_tot = float((w * (y - y_bar) ** 2).sum())
        self.r2 = round(1 - float((w * resid ** 2).sum()) / ss_tot, 3) if ss_tot > 0 else None
        self.theta = np.maximum(theta, 0.0)
        self.sigma = float(np.sqrt(sigma2))
        last = slice(max(0, len(y) - settings.twin_bias_rows), None)
        self.bias = float((y[last] - X[last] @ self.theta).mean())
        recent = w > 0.25                                                 # excitation judged on recent data
        self.excited = {"k_leak": True, "k_door": bool((X[recent, 1] != 0).mean() > 0.02),
                        "k_cool": bool((X[recent, 2] != 0).mean() > 0.05)}
        return True

    def maybe_lock_baseline(self, anomaly_active: bool) -> bool:
        """Lock the first well-fitted, anomaly-free full window as the healthy reference."""
        if not self.store or self.store.get(self.shelf) or anomaly_active:
            return False
        if len(self.rows) < 0.9 * self.rows.maxlen or not self.excited["k_cool"] or (self.r2 or 0) < settings.twin_baseline_r2:
            return False
        self.store.set(self.shelf, self.theta, self.r2)
        return True

    # --------------------------------------------------------------- health
    def health(self) -> dict:
        now_s = float(self._samples)                                   # device seconds (works with sped-up simulation)
        base = self.store.get(self.shelf) if self.store else None
        out = {"params": {k: float(v) for k, v in zip(PARAMS, self.theta)},
               "std": ({k: float(np.sqrt(max(self.cov[i, i], 0))) for i, k in enumerate(PARAMS)} if self.cov is not None else None),
               "r2": self.r2, "rows": len(self.rows), "window_min": round(len(self.rows) * self.step / 60, 1),
               "excited": self.excited, "baseline": bool(base), "baseline_ts": base.get("ts") if base else None,
               "margin_pct": None, "capacity_pct": None, "leak_factor": None, "door_factor": None,
               "rul_h": None, "margin_trend_pct_h": None}
        if not base:
            return out
        out["leak_factor"] = round(float(self.theta[0] / max(base["k_leak"], 1e-9)), 2)
        if self.excited["k_door"]:
            out["door_factor"] = round(float(self.theta[1] / max(base["k_door"], 1e-9)), 2)
        if self.excited["k_cool"]:
            out["capacity_pct"] = round(float(np.clip(100.0 * self.theta[2] / max(base["k_cool"], 1e-9), 0, 200)), 1)
            ratio = (self.theta[2] / max(self.theta[0], 1e-9)) / max(base["k_cool"] / max(base["k_leak"], 1e-9), 1e-9)
            out["margin_pct"] = round(float(np.clip(100.0 * ratio, 0, 200)), 1)
            if now_s - self._last_cap_t >= 60:                    # one margin point per (device) minute
                self.capacity_hist.append((now_s, out["margin_pct"]))
                self._last_cap_t = now_s
        # remaining useful life: linear trend of the margin -> time until it reaches TWIN_FAIL_PCT
        if len(self.capacity_hist) >= 30:
            t = np.array([p[0] for p in self.capacity_hist]) / 3600.0
            c = np.array([p[1] for p in self.capacity_hist])
            (slope, _), cov = np.polyfit(t - t[0], c, 1, cov=True)  # % per hour
            slope = float(slope)
            t_stat = slope / max(float(np.sqrt(max(cov[0, 0], 0.0))), 1e-9)
            out["margin_trend_pct_h"] = round(slope, 2)
            now_m = out["margin_pct"] if out["margin_pct"] is not None else float(c[-1])
            # two-stage prognostics: only extrapolate once the unit is measurably degraded AND the
            # downward trend is statistically significant (|t| >= 3) - noise on a healthy unit gives no RUL
            if now_m <= settings.twin_fail_pct:
                out["rul_h"] = 0.0
            elif now_m < settings.twin_rul_start_pct and slope < -0.5 and t_stat <= -3.0:
                out["rul_h"] = round((now_m - settings.twin_fail_pct) / -slope, 1)
        return out

    # -------------------------------------------------------------- simulate
    def simulate(self, t0: float, cooler0: int, minutes: int | None = None, scenario: str | None = None,
                 magnitude: float | None = None, n: int | None = None, seed: int = 7) -> dict:
        """Monte-Carlo forecast of the mean rack temperature (1-min resolution)."""
        minutes = minutes or settings.twin_horizon_min
        n = n or settings.twin_mc
        rng = np.random.default_rng(seed)
        dt = 10.0
        steps = int(minutes * 60 / dt)
        theta = np.tile(self.theta, (n, 1))
        if self.cov is not None:
            theta = theta + rng.multivariate_normal(np.zeros(3), self.cov, size=n, method="cholesky")
        theta = np.maximum(theta, 0.0)
        theta[0] = self.theta                                            # path 0 = point estimate
        k_leak, k_door, k_cool = theta[:, 0].copy(), theta[:, 1], theta[:, 2].copy()
        t_room = np.full(n, self.p.ambient_room)
        door_until = 0.0
        if scenario == "cooler_fail":
            k_cool[:] = 0.0
        elif scenario == "gasket_leak":
            k_leak *= magnitude or 3.0
        elif scenario == "room_hot":
            t_room += magnitude or 3.0
        elif scenario == "door_open":
            door_until = 60.0 * (magnitude or 5.0)
        noise = (self.sigma or 0.0) * dt
        T = np.full(n, float(t0))
        u = np.full(n, float(cooler0))
        lo, hi, crit = self.p.setpoint_low, self.p.setpoint_high, self.p.crit_temp
        out = np.empty((minutes + 1, n))
        out[0] = T
        first_breach = np.full(n, np.nan)
        for i in range(1, steps + 1):
            u = np.where(T >= hi, 1.0, np.where(T <= lo, 0.0, u))           # node thermostat
            door = 1.0 if i * dt <= door_until else 0.0
            dT = (k_leak * (t_room - T) + k_door * (t_room - T) * door
                  + k_cool * (self.p.evaporator_temp - T) * u + self.bias)
            T = T + dt * dT + rng.normal(0.0, noise, n)
            newly = np.isnan(first_breach) & (T >= crit)
            first_breach[newly] = i * dt / 60.0
            if i % 6 == 0:
                out[i // 6] = T
        p05, p50, p95 = np.percentile(out, [5, 50, 95], axis=1)
        breached = ~np.isnan(first_breach)
        return {"minutes": list(range(minutes + 1)), "p05": np.round(p05, 2).tolist(),
                "p50": np.round(p50, 2).tolist(), "p95": np.round(p95, 2).tolist(),
                "breach_prob": round(float(breached.mean()), 2),
                "breach_eta_min": round(float(np.median(first_breach[breached])), 1) if breached.any() else None,
                "scenario": scenario, "magnitude": magnitude}


def twin_from_rows(shelf: str, rows, store: BaselineStore | None = None) -> GreyBoxTwin:
    """Rebuild and fit a twin from (t_mean, door, cooler) history rows (used by the REST API)."""
    tw = GreyBoxTwin(shelf, store=store)
    for t_mean, door, cooler in rows:
        tw.push(t_mean, door or 0, cooler)
    tw.fit()
    return tw
