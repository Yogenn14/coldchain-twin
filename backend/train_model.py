#!/usr/bin/env python3
"""
train_model.py – build the Isolation Forest baseline for the edge gateway.

1. Synthesises NORMAL operating cycles with the shared physics model:
   compressor on/off refrigeration transients, room-temperature drift and
   short legitimate door openings.
2. Synthesises labelled FAULT cycles for evaluation only (never used for
   fitting – Isolation Forest is unsupervised / one-class):
   gasket micro-leak drift, compressor failure, air-inlet blockage hotspot,
   DS18B20 probe fault, door left open.
3. Extracts features with the SAME FeatureExtractor used at run time.
4. Fits sklearn IsolationForest on normal windows, calibrates a 0..1 score
   and reports precision / recall / F1 per fault type.
5. Exports models/isolation_forest.pkl (+ models/model_report.json).

Optionally pass --real <csv> to blend real "normal" telemetry logged by the
edge service (export it from /api/export.csv while the testbed runs healthy).

Usage:
    python train_model.py                       # default profile from settings
    python train_model.py --profile coldroom --hours 24
    python train_model.py --real data/normal_week.csv
"""
from __future__ import annotations

import argparse
import csv
import json
import time
from pathlib import Path

import joblib
import numpy as np
import sklearn
from sklearn.ensemble import IsolationForest
from sklearn.metrics import f1_score, precision_score, recall_score

from coldchain.ai import hybrid_score, normalise_score
from coldchain.features import FEATURE_NAMES, FeatureExtractor
from coldchain.physics import ShelfPhysics
from coldchain.settings import PROFILES, settings

FAULT_SCENARIOS = {
    "gasket_leak": ["gasket_leak"],
    "compressor_fail": ["compressor_fail"],
    "airflow_block": ["airflow_block"],
    "sensor_fault": ["sensor_fault"],
    "door_stuck": ["door_stuck"],
}


def run_cycle(profile, seconds: int, seed: int, faults=(), fault_after: int = 0,
              stride: int = 1) -> np.ndarray:
    """Simulate one shelf and return its feature matrix (rows every `stride` s)."""
    sim = ShelfPhysics(profile, seed=seed)
    fx = FeatureExtractor(settings.window_short, settings.window_long, settings.min_samples)
    rows = []
    # burn-in so the thermostat is in a steady cycle and the long window is full
    for _ in range(settings.window_long):
        s = sim.step()
        fx.push(s["probes"], s["dht"]["t"], s["dht"]["rh"], s["door"])
    for i in range(seconds):
        if faults and i == fault_after:
            for f in faults:
                sim.set_fault(f)
        s = sim.step()
        fv, _ = fx.push(s["probes"], s["dht"]["t"], s["dht"]["rh"], s["door"])
        if fv is not None and i % stride == 0 and (not faults or i >= fault_after):
            rows.append(fv)
    return np.asarray(rows)


def load_real_csv(path: Path, stride: int) -> np.ndarray:
    """Replay real exported telemetry through the feature extractor."""
    per_shelf: dict[str, list[dict]] = {}
    with path.open(newline="", encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            per_shelf.setdefault(r["shelf_id"], []).append(r)
    rows = []
    for shelf_rows in per_shelf.values():
        shelf_rows.sort(key=lambda r: float(r["ts"]))
        fx = FeatureExtractor(settings.window_short, settings.window_long, settings.min_samples)
        for i, r in enumerate(shelf_rows):
            probes = {"rear_left": r["t_rear_left"], "rear_center": r["t_rear_center"],
                      "rear_right": r["t_rear_right"]}
            fv, _ = fx.push(probes, r["t_front"], r["rh"], int(float(r["door"] or 0)))
            if fv is not None and i % stride == 0:
                rows.append(fv)
    return np.asarray(rows)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--profile", default=settings.profile_name, choices=sorted(PROFILES))
    ap.add_argument("--hours", type=float, default=12.0, help="hours of normal data per simulated shelf")
    ap.add_argument("--shelves", type=int, default=4, help="independent simulated shelves (different seeds)")
    ap.add_argument("--stride", type=int, default=3, help="keep every Nth window (decorrelation)")
    ap.add_argument("--trees", type=int, default=150)
    ap.add_argument("--contamination", type=float, default=0.003)
    ap.add_argument("--real", type=Path, help="optional CSV of real normal telemetry to blend in")
    ap.add_argument("--out", type=Path, default=Path(settings.model_path))
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    profile = PROFILES[args.profile]
    t0 = time.time()
    print(f"[train] profile={profile.name}  band={profile.setpoint_low}-{profile.setpoint_high} °C  "
          f"crit={profile.crit_temp} °C")

    # ---------------------------------------------------------------- normal
    secs = int(args.hours * 3600)
    normal = [run_cycle(profile, secs, seed=args.seed + k, stride=args.stride) for k in range(args.shelves)]
    X_normal = np.vstack(normal)
    if args.real:
        X_real = load_real_csv(args.real, args.stride)
        print(f"[train] blended {len(X_real)} real windows from {args.real}")
        if len(X_real):
            X_normal = np.vstack([X_normal, X_real])
    rng = np.random.default_rng(args.seed)
    rng.shuffle(X_normal)
    split = int(0.8 * len(X_normal))
    X_train, X_val = X_normal[:split], X_normal[split:]
    print(f"[train] normal windows: train={len(X_train)} validation={len(X_val)}")

    # ---------------------------------------------------------------- faults
    X_fault, fault_tags = [], []
    for k, (name, faults) in enumerate(FAULT_SCENARIOS.items()):
        # only score the part of the cycle where the fault has actually developed
        settle = {"gasket_leak": 420, "compressor_fail": 180, "airflow_block": 150,
                  "sensor_fault": 30, "door_stuck": 60}[name]
        for rep in range(3):
            X = run_cycle(profile, 1800, seed=1000 + 10 * k + rep, faults=faults, fault_after=0, stride=args.stride)
            X = X[settle // args.stride:]
            X_fault.append(X)
            fault_tags += [name] * len(X)
    X_fault = np.vstack(X_fault)
    fault_tags = np.array(fault_tags)

    # ------------------------------------------------------------------- fit
    model = IsolationForest(n_estimators=args.trees, max_samples=256, contamination=args.contamination,
                            random_state=args.seed, n_jobs=1)
    model.fit(X_train)

    s_train = -model.score_samples(X_train)
    s_fault = -model.score_samples(X_fault)
    lo = float(np.median(s_train))
    thr = float(-model.offset_)                       # sklearn decision boundary in s-space
    hi = float(max(np.median(s_fault), thr + 0.05))

    env_lo = np.percentile(X_train, 0.1, axis=0)
    env_hi = np.percentile(X_train, 99.9, axis=0)
    bundle = {"model": model, "feature_names": FEATURE_NAMES, "score_lo": lo, "score_thr": thr,
              "score_hi": hi, "env_lo": env_lo, "env_hi": env_hi, "profile": profile.name,
              "feature_mean": X_train.mean(axis=0)}

    def flags(X, if_only=False):
        if if_only:
            return normalise_score(-model.score_samples(X), lo, thr, hi) >= 0.5
        return hybrid_score(model, X, bundle)[0] >= 0.5

    y_true = np.r_[np.zeros(len(X_val)), np.ones(len(X_fault))]
    y_pred = np.r_[flags(X_val), flags(X_fault)].astype(int)
    report = {
        "profile": profile.name,
        "trained_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "sklearn_version": sklearn.__version__,
        "n_train": int(len(X_train)), "n_val_normal": int(len(X_val)), "n_fault": int(len(X_fault)),
        "false_positive_rate": round(float(flags(X_val).mean()), 4),
        "precision": round(float(precision_score(y_true, y_pred)), 4),
        "recall": round(float(recall_score(y_true, y_pred)), 4),
        "f1": round(float(f1_score(y_true, y_pred)), 4),
        "recall_per_fault": {n: round(float(flags(X_fault[fault_tags == n]).mean()), 4) for n in FAULT_SCENARIOS},
        "if_only": {
            "false_positive_rate": round(float(flags(X_val, True).mean()), 4),
            "recall_per_fault": {n: round(float(flags(X_fault[fault_tags == n], True).mean()), 4)
                                 for n in FAULT_SCENARIOS},
        },
        "envelope": {"lo": dict(zip(FEATURE_NAMES, np.round(env_lo, 4).tolist())),
                     "hi": dict(zip(FEATURE_NAMES, np.round(env_hi, 4).tolist()))},
        "score_calibration": {"lo": lo, "thr": thr, "hi": hi},
        "feature_names": list(FEATURE_NAMES),
        "feature_mean_normal": dict(zip(FEATURE_NAMES, np.round(X_train.mean(0), 4).tolist())),
        "feature_std_normal": dict(zip(FEATURE_NAMES, np.round(X_train.std(0), 4).tolist())),
        "params": {"n_estimators": args.trees, "max_samples": 256, "contamination": args.contamination,
                   "window_short": settings.window_short, "window_long": settings.window_long},
        "train_seconds": round(time.time() - t0, 1),
    }

    bundle["report"] = report
    args.out.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(bundle, args.out, compress=3)
    (args.out.parent / "model_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(json.dumps({k: report[k] for k in ("false_positive_rate", "precision", "recall", "f1",
                                             "recall_per_fault", "if_only")}, indent=2))
    print(f"[train] saved {args.out}  ({args.out.stat().st_size/1024:.0f} KiB) in {report['train_seconds']} s")


if __name__ == "__main__":
    main()
