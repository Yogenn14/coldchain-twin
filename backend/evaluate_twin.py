#!/usr/bin/env python3
"""
evaluate_twin.py – quantitative evaluation of the grey-box digital twin against the physics model
(where the true coefficients and future temperatures are known).

Reports (and writes models/twin_report.json):
  * parameter identification error on healthy shelves (k_leak, k_door, k_cool vs truth);
  * forecast accuracy: MAE of the p50 forecast at +15 / +30 min, and coverage of the p05–p95 band;
  * cooling margin and remaining-useful-life signal after each injected fault.

Usage:  python evaluate_twin.py            (about 1–2 min)
        python evaluate_twin.py --seeds 8
"""
from __future__ import annotations

import argparse
import json
import tempfile
import time
from pathlib import Path

import numpy as np

from coldchain.physics import ShelfPhysics
from coldchain.settings import BACKEND_DIR, settings
from coldchain.twin_model import NOMINAL, PARAMS, BaselineStore, GreyBoxTwin

FAULTS = ("compressor_fail", "gasket_leak", "airflow_block", "sensor_fault")


def mean_probe(s: dict) -> float:
    v = [x for x in s["probes"].values() if -50 < x < 84]
    return float(np.mean(v)) if v else float("nan")


def run(seed: int, fault: str | None, healthy_s: int = 4200, fault_s: int = 2400, horizon: int = 30):
    store = BaselineStore(Path(tempfile.mkdtemp()) / "baseline.json")
    sim = ShelfPhysics(settings.profile, seed=seed)
    tw = GreyBoxTwin("A", store=store)
    temps, forecasts = [], []                      # true mean temperature per second; (t_index, forecast)
    total = healthy_s + (fault_s if fault else 0)
    for t in range(total):
        if fault and t == healthy_s:
            sim.set_fault(fault)
        s = sim.step(1.0)
        tm = mean_probe(s)
        temps.append(sim.temp)
        tw.push(tm, s["door"], s["cooler"])
        if tw._samples % settings.twin_fit_every == 0 and tw.fit():
            tw.maybe_lock_baseline(anomaly_active=bool(fault and t >= healthy_s))
            tw.health()                              # as the edge does after every refit (fills the margin trend)
            if not fault and t >= 1800 and (t + 1) % 300 == 0 and t + horizon * 60 < total:
                forecasts.append((t, tw.simulate(tm, s["cooler"], horizon, seed=seed + t)))
    return tw, np.array(temps), forecasts


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seeds", type=int, default=5)
    args = ap.parse_args()
    t0 = time.time()
    truth = np.array([NOMINAL[k] for k in PARAMS])

    est, err15, err30, cover, pers15, pers30, false_rul = [], [], [], [], [], [], []
    for k in range(args.seeds):
        tw, temps, fcs = run(100 + k, None, healthy_s=7200)
        est.append(tw.theta)
        false_rul.append(tw.health()["rul_h"] is not None)   # a healthy unit must not get a RUL
        for t, fc in fcs:
            for m, bucket, pers in ((15, err15, pers15), (30, err30, pers30)):
                actual = temps[t + m * 60]
                bucket.append(abs(fc["p50"][m] - actual))
                pers.append(abs(temps[t] - actual))              # naive persistence baseline
                cover.append(fc["p05"][m] <= actual <= fc["p95"][m])
    est = np.array(est)
    rel = np.abs(est - truth) / truth * 100

    faults = {}
    for f in FAULTS:
        margins, caps, leaks, ruls = [], [], [], []
        for k in range(args.seeds):
            tw, _, _ = run(200 + k, f)
            h = tw.health()
            margins.append(h["margin_pct"]); caps.append(h["capacity_pct"]); leaks.append(h["leak_factor"])
            ruls.append(h["rul_h"])
        mm = [m for m in margins if m is not None]
        faults[f] = {"margin_pct_mean": round(float(np.mean(mm)), 1) if mm else None,
                     "capacity_pct_mean": round(float(np.mean([c for c in caps if c is not None])), 1) if any(c is not None for c in caps) else None,
                     "leak_factor_mean": round(float(np.mean([l for l in leaks if l is not None])), 2) if any(l is not None for l in leaks) else None,
                     "below_warn_pct": round(100 * float(np.mean([m < settings.twin_margin_warn for m in mm])), 1) if mm else None,
                     "rul_reported_pct": round(100 * float(np.mean([r is not None for r in ruls])), 1)}

    report = {
        "evaluated_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "profile": settings.profile_name, "seeds": args.seeds,
        "settings": {"window_s": settings.twin_window_s, "step_s": settings.twin_step_s,
                     "halflife_s": settings.twin_halflife_s, "horizon_min": settings.twin_horizon_min,
                     "mc_paths": settings.twin_mc},
        "parameter_identification": {
            "truth": dict(zip(PARAMS, truth.tolist())),
            "estimate_mean": dict(zip(PARAMS, np.round(est.mean(0), 6).tolist())),
            "abs_rel_error_pct_mean": dict(zip(PARAMS, np.round(rel.mean(0), 1).tolist())),
        },
        "forecast": {"n": len(err30), "mae_15min_C": round(float(np.mean(err15)), 3),
                     "mae_30min_C": round(float(np.mean(err30)), 3),
                     "p05_p95_coverage_pct": round(100 * float(np.mean(cover)), 1),
                     "persistence_mae_15min_C": round(float(np.mean(pers15)), 3),
                     "persistence_mae_30min_C": round(float(np.mean(pers30)), 3)},
        "rul_false_alarm_healthy_pct": round(100 * float(np.mean(false_rul)), 1),
        "faults": faults, "eval_seconds": round(time.time() - t0, 1),
    }
    out = BACKEND_DIR / "models" / "twin_report.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2), encoding="utf-8")

    pi = report["parameter_identification"]
    print(f"[twin] parameter identification ({args.seeds} healthy shelves)")
    for k in PARAMS:
        print(f"   {k:7s} truth {truth[PARAMS.index(k)]:.5f}  estimate {pi['estimate_mean'][k]:.5f}  "
              f"|error| {pi['abs_rel_error_pct_mean'][k]:.1f} %")
    fc = report["forecast"]
    print(f"[twin] forecast  MAE +15 min {fc['mae_15min_C']} °C  +30 min {fc['mae_30min_C']} °C  "
          f"p05-p95 coverage {fc['p05_p95_coverage_pct']} %  (n={fc['n']})")
    print(f"[twin] persistence baseline MAE +15 min {fc['persistence_mae_15min_C']} °C  "
          f"+30 min {fc['persistence_mae_30min_C']} °C")
    print(f"[twin] RUL reported on healthy shelves (false prognosis): {report['rul_false_alarm_healthy_pct']} %")
    print("[twin] cooling margin after fault (baseline = 100 %)")
    for f, r in faults.items():
        print(f"   {f:16s} margin {r['margin_pct_mean']}%  capacity {r['capacity_pct_mean']}%  "
              f"leak x{r['leak_factor_mean']}  below warning {r['below_warn_pct']}%  RUL given {r['rul_reported_pct']}%")
    print(f"[twin] saved {out} in {report['eval_seconds']} s")


if __name__ == "__main__":
    main()
