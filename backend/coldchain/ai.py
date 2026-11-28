"""
Edge AI inference engine: Isolation Forest scoring, persistence voting,
health index, time-to-breach estimate and human-readable diagnosis.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from pathlib import Path

import json

import joblib
import numpy as np

from .features import FEATURE_NAMES, FeatureExtractor
from .settings import ThermalProfile, settings


def load_bundle(path: str | Path) -> dict:
    bundle = joblib.load(path)
    if tuple(bundle["feature_names"]) != FEATURE_NAMES:
        raise RuntimeError("Model feature set does not match this code – re-run train_model.py")
    return bundle


def normalise_score(raw: np.ndarray, lo: float, thr: float, hi: float) -> np.ndarray:
    """
    Map the Isolation Forest path-length score s = -score_samples(x)
    (Liu et al. 2008; ~0.5 typical, ->1 anomalous) to 0..1 where
    the median normal sample -> 0, the model decision threshold -> 0.5,
    and the median fault sample -> 1.
    """
    raw = np.asarray(raw, dtype=np.float64)
    below = 0.5 * (raw - lo) / max(thr - lo, 1e-6)
    above = 0.5 + 0.5 * (raw - thr) / max(hi - thr, 1e-6)
    return np.clip(np.where(raw < thr, below, above), 0.0, 1.0)


def envelope_score(fv: np.ndarray, env_lo: np.ndarray, env_hi: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """
    Out-of-envelope novelty score.

    Isolation Forest cannot extrapolate: a point far beyond the training range
    lands in the same leaf as the most extreme *normal* point and therefore
    receives a near-boundary score. We complement it with a per-feature
    envelope learnt from the normal baseline (0.1-99.9 percentile band).
    exceedance e = distance outside band / band width; e=0.15 -> 0.5, e>=0.6 -> 1.
    Returns (score[n], exceedance[n, n_features]).
    """
    fv = np.atleast_2d(fv)
    width = np.maximum(env_hi - env_lo, 1e-6)
    exc = np.maximum(0.0, np.maximum(fv - env_hi, env_lo - fv)) / width
    e = exc.max(axis=1)
    score = np.where(e < 0.15, e / 0.15 * 0.5, 0.5 + 0.5 * (e - 0.15) / 0.45)
    return np.clip(score, 0.0, 1.0), exc


def hybrid_score(model, fv: np.ndarray, bundle: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Final anomaly score = max(IsolationForest score, envelope score)."""
    fv = np.atleast_2d(fv)
    s_if = normalise_score(-model.score_samples(fv), bundle["score_lo"], bundle["score_thr"], bundle["score_hi"])
    s_env, exc = envelope_score(fv, bundle["env_lo"], bundle["env_hi"])
    return np.maximum(s_if, s_env), s_if, exc


FEATURE_DIAGNOSIS = {
    "door_ratio": ("Door-open excursion", "Close the door / check MC-38 reed switch"),
    "noise": ("Probe signal fault", "Check DS18B20 wiring & 4.7k pull-up"),
    "t_spread": ("Localised hotspot", "Inspect air inlet / airflow obstruction"),
    "front_delta": ("Gasket micro-leak drift", "Inspect door gasket seal"),
    "rh": ("Humid air ingress", "Inspect door gasket seal"),
}


def diagnose(f: dict, profile: ThermalProfile, is_anomaly: bool, top_feature: str | None = None) -> tuple[str, str]:
    """
    Explainable-AI layer: maps the anomalous window to a probable root cause.
    1) the feature that leaves the learnt envelope furthest (top_feature), then
    2) physics-informed rules on the raw features.
    """
    if is_anomaly and top_feature in FEATURE_DIAGNOSIS:
        if top_feature != "front_delta" or f.get("door_ratio", 0) < 0.1:
            return FEATURE_DIAGNOSIS[top_feature]
    if f.get("door_ratio", 0) > 0.5:
        return "Door-open excursion", "Close the door / check MC-38 reed switch"
    if f.get("noise", 0) > 0.35:
        return "Probe signal fault", "Check DS18B20 wiring & 4.7k pull-up"
    if f.get("t_spread", 0) > 1.0:
        return "Localised hotspot", "Inspect air inlet / airflow obstruction"
    if f.get("t_mean", 0) >= profile.crit_temp:
        return "Temperature breach", "Relocate stock / emergency service"
    if f.get("front_delta", 0) > 1.2 and f.get("door_ratio", 0) < 0.1 and \
            (f.get("dtdt_long", 0) > 0.04 or f.get("cycle_amp", 9) < 0.9):
        return "Gasket micro-leak drift", "Inspect door gasket seal"
    if f.get("dtdt_long", 0) > 0.08:
        return "Slow pull-down / cooling loss", "Inspect compressor & condenser"
    if f.get("cycle_amp", 9) < 0.9 and f.get("t_mean", 0) > profile.setpoint_high:
        return "Compressor not cycling", "Cooling capacity degraded – service unit"
    if is_anomaly:
        return "Unusual thermal pattern", "Monitor; schedule inspection"
    return "Normal", "No action required"


@dataclass
class ShelfAIState:
    extractor: FeatureExtractor
    votes: deque = field(default_factory=lambda: deque(maxlen=settings.persist_n))
    active: bool = False
    health_ema: float = 1.0
    score_ema: float = 0.0


class AnomalyEngine:
    def __init__(self, model_path: str | Path = settings.model_path, profile: ThermalProfile | None = None):
        self.bundle = load_bundle(model_path)
        self.model = self.bundle["model"]
        self.lo, self.thr, self.hi = self.bundle["score_lo"], self.bundle["score_thr"], self.bundle["score_hi"]
        self.profile = profile or settings.profile
        self.baseline_fv = self._baseline_vector(model_path)
        if self.bundle.get("profile") != self.profile.name:
            print(f"[ai] WARNING: model trained for profile '{self.bundle.get('profile')}' "
                  f"but running '{self.profile.name}' – retrain for best accuracy")
        self.shelves: dict[str, ShelfAIState] = {}

    def _baseline_vector(self, model_path: str | Path) -> np.ndarray:
        """Typical normal feature vector used as the reference for alarm explanations."""
        if "feature_mean" in self.bundle:
            return np.asarray(self.bundle["feature_mean"], dtype=np.float64)
        try:
            rep = json.loads((Path(model_path).parent / "model_report.json").read_text(encoding="utf-8"))
            return np.array([rep["feature_mean_normal"][k] for k in FEATURE_NAMES], dtype=np.float64)
        except (OSError, ValueError, KeyError):
            return (np.asarray(self.bundle["env_lo"]) + np.asarray(self.bundle["env_hi"])) / 2.0

    def explain(self, fv: np.ndarray, score: float, probes: dict, invalid: list[str]) -> tuple[dict, dict]:
        """
        Two-sided baseline-substitution attribution (the first and last orderings of a Shapley value):
          * drop_i = score(x) - score(x with feature i set to its normal mean)   ("remove one")
          * rise_i = score(normal with only feature i taken from x) - score(normal)   ("add one")
        contribution_i = (drop_i + rise_i) / 2. The "add one" term keeps the explanation informative when
        several features are extreme and the score saturates at 1.0 (removing any single one then changes
        nothing). One batched model call of 19 rows. Normalised to percentages, then mapped onto the
        physical sensors that feed each feature so the 3D twin can highlight where the problem is.
        """
        if score < 0.25:
            return {}, {}
        n = len(FEATURE_NAMES)
        idx = np.arange(n)
        out_one = np.repeat(np.atleast_2d(fv), n, axis=0)
        out_one[idx, idx] = self.baseline_fv
        in_one = np.repeat(np.atleast_2d(self.baseline_fv), n, axis=0)
        in_one[idx, idx] = np.asarray(fv).ravel()
        s_all, _, _ = hybrid_score(self.model, np.vstack([out_one, in_one, np.atleast_2d(self.baseline_fv)]), self.bundle)
        s_all = np.asarray(s_all, dtype=float)
        drop = np.maximum(score - s_all[:n], 0.0)
        rise = np.maximum(s_all[n:2 * n] - s_all[-1], 0.0)
        phi = 0.5 * (drop + rise)
        if phi.sum() <= 1e-9:
            return {}, {}
        pct = phi / phi.sum() * 100.0
        contrib = {k: round(float(v), 1) for k, v in sorted(zip(FEATURE_NAMES, pct), key=lambda kv: -kv[1]) if v >= 1.0}

        valid = {k: float(v) for k, v in probes.items() if k not in invalid and v is not None}
        weights = {k: 0.0 for k in (*probes.keys(), "front_dht")}
        med = float(np.median(list(valid.values()))) if valid else 0.0
        for feat, c in contrib.items():
            if feat in ("front_delta", "rh", "door_ratio"):
                weights["front_dht"] += c
            elif feat == "t_spread" and valid:
                weights[max(valid, key=lambda k: abs(valid[k] - med))] += c
            elif feat == "noise" and invalid:
                for k in invalid:
                    weights[k] += c / len(invalid)
            elif valid:
                for k in valid:
                    weights[k] += c / len(valid)
        top = max(weights.values()) or 1.0
        return contrib, {k: round(v / top, 2) for k, v in weights.items() if v > 0}

    def _state(self, shelf: str) -> ShelfAIState:
        if shelf not in self.shelves:
            self.shelves[shelf] = ShelfAIState(
                FeatureExtractor(settings.window_short, settings.window_long, settings.min_samples))
        return self.shelves[shelf]

    def process(self, shelf: str, probes: dict, dht_t, dht_rh, door: int) -> dict:
        st = self._state(shelf)
        fv, info = st.extractor.push(probes, dht_t, dht_rh, door)
        out = {
            "ready": fv is not None,
            "invalid_probes": info.get("invalid_probes", []),
            "t_mean": info.get("t_mean"),
            "t_spread": info.get("t_spread"),
        }
        if fv is None:
            out.update(anomaly_score=0.0, is_anomaly=False, health=round(st.health_ema * 100, 1),
                       dtdt=0.0, dtdt_long=0.0, ttb_min=None, label="Warming up",
                       advice=f"Collecting {settings.min_samples}s baseline", features={})
            return out

        s_all, s_if, exc = hybrid_score(self.model, fv, self.bundle)
        score = float(s_all[0])
        top = int(np.argmax(exc[0]))
        top_feature = FEATURE_NAMES[top] if exc[0, top] > 0 else None
        st.votes.append(score >= 0.5)
        # vote-based persistence with hysteresis: raise at >= K of N, clear at <= CLEAR_K of N
        votes = sum(st.votes)
        if not st.active and votes >= settings.persist_k:
            st.active = True
        elif st.active and votes <= settings.clear_k:
            st.active = False
        is_anom = st.active

        st.score_ema += settings.health_alpha * 4 * (score - st.score_ema)   # fast-ish display EMA
        st.score_ema = min(1.0, max(0.0, st.score_ema))
        # health index: EMA of (1 - 0.9*score) -> 100 % healthy … 10 % fully anomalous
        st.health_ema += settings.health_alpha * ((1.0 - 0.9 * score) - st.health_ema)
        health = st.health_ema * 100.0
        if info["t_mean"] >= self.profile.crit_temp:
            health = min(health, 40.0)

        dtdt_long = info["dtdt_long"]
        ttb = None
        if dtdt_long > 0.02 and info["t_mean"] < self.profile.crit_temp:
            ttb = round((self.profile.crit_temp - info["t_mean"]) / dtdt_long, 1)

        label, advice = diagnose(info, self.profile, is_anom, top_feature)
        contributions, sensor_weights = self.explain(fv, score, probes, out["invalid_probes"])
        out.update(
            anomaly_score=round(score, 4),
            anomaly_score_smooth=round(st.score_ema, 4),
            is_anomaly=bool(is_anom),
            health=round(health, 1),
            dtdt=round(info["dtdt_short"], 4),
            dtdt_long=round(dtdt_long, 4),
            ttb_min=ttb,
            label=label,
            advice=advice,
            if_score=round(float(s_if[0]), 4),
            top_feature=top_feature,
            contributions=contributions,          # feature -> % of the anomaly score it explains
            sensor_weights=sensor_weights,        # sensor key -> 0..1 share of that explanation
            features={k: round(info[k], 4) for k in FEATURE_NAMES},
        )
        return out
