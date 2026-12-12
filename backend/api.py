#!/usr/bin/env python3
"""
api.py – REST API + static web server for the Cold-Chain Digital Twin.

    POST /api/auth/login             sign in, sets HttpOnly session cookie  {"username","password"}
    POST /api/auth/logout            end the session
    GET  /api/auth/me                current user {username, full_name, role}
    GET  /api/health                 service, DB, edge liveness, latest state per shelf  (public)
    GET  /api/config                 profile, colour scale, sensor layout, model metrics
    GET  /api/history                down-sampled telemetry   ?shelf=A&minutes=60&bucket=10
    GET  /api/stats                  per-shelf KPIs incl. Mean Kinetic Temperature ?hours=24
    GET  /api/events                 audit/alarm log          ?limit=100&shelf=A&severity=critical&unacked=1
    POST /api/events/{id}/ack        acknowledge an alarm     {"user": "manager01"}
    GET  /api/commands               actuator command log
    POST /api/actuators              manual override          {"node_id","buzzer","led","cooler","override"}
    POST /api/door                   open / close the garage door (any signed-in user) {"node_id","action"}
    GET  /api/export.csv             raw telemetry CSV        ?shelf=A&hours=24
    POST /api/twin/whatif            grey-box what-if forecast {"shelf","scenario","magnitude","minutes"}
    DELETE /api/twin/baseline        re-learn the healthy twin baseline (admin)  ?shelf=A
    GET  /                           built frontend (frontend/dist), /login.html = sign-in page

All /api/* routes except login and health need a valid session; actuators need engineer or admin;
the door can be operated by any signed-in user (every request is logged with the username).
Accounts are created with `python manage_users.py add <username> --role admin`.

Run:  uvicorn api:app --host 0.0.0.0 --port 8000      (or: python api.py)
"""
from __future__ import annotations

import asyncio
import csv
import io
import json
import math
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Literal

import paho.mqtt.publish as mqtt_publish
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from coldchain import db
from coldchain.twin_model import SCENARIOS, BaselineStore, twin_from_rows
from coldchain.settings import BACKEND_DIR, layout_block, settings

APP_VERSION = "2.4.0"
db.ensure_schema(settings.db_path)

app = FastAPI(title="Cold-Chain Digital Twin API", version=APP_VERSION,
              description="UTHM FSKTM PSM – IoT 3D Digital Twin & AI Predictive Maintenance")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@contextmanager
def get_db():
    conn = sqlite3.connect(settings.db_path, timeout=5)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


# -------------------------------------------------------------------------- auth
SESSION_COOKIE = "cct_session"


def current_user(request: Request) -> dict:
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        with get_db() as conn:
            user = db.session_user(conn, token)
        if user:
            return dict(user)
    raise HTTPException(401, "not signed in")


def require_role(*roles: str):
    def dep(user: dict = Depends(current_user)) -> dict:
        if user["role"] not in roles:
            raise HTTPException(403, f"requires role: {' or '.join(roles)}")
        return user
    return dep


AUTH = [Depends(current_user)]


class LoginBody(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=256)


@app.post("/api/auth/login")
async def login(body: LoginBody, request: Request, response: Response):
    def check():
        with get_db() as conn:
            user, reason = db.authenticate(conn, body.username.strip(), body.password)
            if user is None:
                return None, reason
            token = db.create_session(conn, user["id"], settings.session_hours * 3600,
                                      request.client.host if request.client else None,
                                      request.headers.get("user-agent"))
            return (dict(user), token), ""
    result, reason = await asyncio.to_thread(check)   # PBKDF2 is deliberately slow – keep the loop free
    if result is None:
        if reason == "locked":
            raise HTTPException(423, f"account locked after {db.MAX_FAILED_LOGINS} failed attempts – "
                                     f"try again in {db.LOCKOUT_SECONDS // 60} min")
        if reason == "disabled":
            raise HTTPException(403, "account disabled")
        raise HTTPException(401, "invalid username or password")
    user, token = result
    response.set_cookie(SESSION_COOKIE, token, max_age=int(settings.session_hours * 3600),
                        httponly=True, samesite="strict", secure=settings.cookie_secure, path="/")
    return {"username": user["username"], "full_name": user["full_name"], "role": user["role"]}


@app.post("/api/auth/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        with get_db() as conn:
            db.delete_session(conn, token)
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: dict = Depends(current_user)):
    return {k: user[k] for k in ("username", "full_name", "role")}


def model_report() -> dict:
    path = BACKEND_DIR / "models" / "model_report.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


# --------------------------------------------------------------------------- read
@app.get("/api/health")
def health():
    now = time.time()
    out = {"status": "ok", "version": APP_VERSION, "server_time": now, "profile": settings.profile_name}
    try:
        with get_db() as conn:
            latest = conn.execute(
                """SELECT t.* FROM telemetry t
                   JOIN (SELECT shelf_id, MAX(ts) AS mts FROM telemetry GROUP BY shelf_id) m
                     ON t.shelf_id = m.shelf_id AND t.ts = m.mts"""
            ).fetchall()
            open_alarms = conn.execute(
                "SELECT COUNT(*) FROM events WHERE acked = 0 AND severity != 'info'").fetchone()[0]
            n_rows = conn.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0]
        out["db"] = {"ok": True, "telemetry_rows": n_rows, "unacked_alarms": open_alarms}
        out["shelves"] = {
            r["shelf_id"]: {**dict(r), "age_s": round(now - r["ts"], 1),
                            # rows are flushed every DB_FLUSH_SECONDS -> allow for that lag
                            "online": now - r["ts"] < settings.offline_seconds + settings.db_flush_seconds + 2}
            for r in latest
        }
        out["edge_alive"] = any(s["online"] for s in out["shelves"].values())
    except sqlite3.Error as exc:
        out.update(status="degraded", db={"ok": False, "error": str(exc)})
    rep = model_report()
    out["model"] = {k: rep.get(k) for k in ("trained_at", "precision", "recall", "f1", "false_positive_rate")}
    return out


@app.get("/api/config", dependencies=AUTH)
def config():
    p = settings.profile
    return {
        "profile": p.name,
        "scale": {"min": p.scale_min, "max": p.scale_max},
        "thresholds": {"setpoint_low": p.setpoint_low, "setpoint_high": p.setpoint_high,
                       "warn": p.warn_temp, "crit": p.crit_temp},
        **layout_block(),
        "ws_port": settings.ws_port,
        "model": model_report(),
    }


@app.get("/api/history", dependencies=AUTH)
def history(shelf: str | None = None,
            minutes: int = Query(60, ge=1, le=60 * 24 * 31),
            bucket: int = Query(10, ge=1, le=3600, description="aggregation bucket in seconds")):
    since = time.time() - minutes * 60
    sql = """SELECT shelf_id, CAST(ts / :b AS INTEGER) * :b AS ts,
                    AVG(t_rear_left) AS t_rear_left, AVG(t_rear_center) AS t_rear_center,
                    AVG(t_rear_right) AS t_rear_right, AVG(t_front) AS t_front, AVG(rh) AS rh,
                    MAX(door) AS door, AVG(t_mean) AS t_mean, AVG(dtdt) AS dtdt,
                    MAX(anomaly_score) AS anomaly_score, MAX(is_anomaly) AS is_anomaly,
                    MIN(health) AS health, AVG(cooler) AS cooler, MAX(smoke) AS smoke
             FROM telemetry WHERE ts >= :since {shelf_filter}
             GROUP BY shelf_id, CAST(ts / :b AS INTEGER) ORDER BY ts"""
    params = {"b": bucket, "since": since}
    shelf_filter = ""
    if shelf:
        shelf_filter, params["shelf"] = "AND shelf_id = :shelf", shelf
    with get_db() as conn:
        rows = conn.execute(sql.format(shelf_filter=shelf_filter), params).fetchall()
    series: dict[str, list] = {}
    for r in rows:
        d = {k: (round(v, 3) if isinstance(v, float) else v) for k, v in dict(r).items()}
        series.setdefault(d.pop("shelf_id"), []).append(d)
    return {"since": since, "bucket": bucket, "series": series}


def mean_kinetic_temperature(temps_c: list[float], dh_over_r: float = 10000.0) -> float | None:
    """MKT (USP <1079>), ΔH/R ≈ 83.144 kJ/mol / 8.3144 J/mol·K = 10 000 K."""
    vals = [t for t in temps_c if t is not None]
    if not vals:
        return None
    s = sum(math.exp(-dh_over_r / (t + 273.15)) for t in vals) / len(vals)
    return round(dh_over_r / -math.log(s) - 273.15, 3)


@app.get("/api/stats", dependencies=AUTH)
def stats(hours: float = Query(24, gt=0, le=24 * 31)):
    since = time.time() - hours * 3600
    p = settings.profile
    out = {}
    with get_db() as conn:
        for (shelf,) in conn.execute("SELECT DISTINCT shelf_id FROM telemetry WHERE ts >= ?", (since,)):
            rows = conn.execute(
                "SELECT t_mean, health, is_anomaly, door, cooler FROM telemetry WHERE shelf_id=? AND ts>=?",
                (shelf, since)).fetchall()
            temps = [r["t_mean"] for r in rows if r["t_mean"] is not None]
            if not temps:
                continue
            in_band = sum(1 for t in temps if t <= p.warn_temp) / len(temps)
            ev = conn.execute("SELECT severity, COUNT(*) FROM events WHERE shelf_id=? AND ts>=? GROUP BY severity",
                              (shelf, since)).fetchall()
            out[shelf] = {
                "samples": len(rows), "t_min": round(min(temps), 2), "t_max": round(max(temps), 2),
                "t_avg": round(sum(temps) / len(temps), 2), "mkt": mean_kinetic_temperature(temps),
                "pct_in_spec": round(100 * in_band, 2),
                "pct_door_open": round(100 * sum(r["door"] or 0 for r in rows) / len(rows), 2),
                "pct_anomalous": round(100 * sum(r["is_anomaly"] or 0 for r in rows) / len(rows), 2),
                "min_health": min((r["health"] for r in rows if r["health"] is not None), default=None),
                "pct_cooler_on": (round(100 * sum(c) / len(c), 2)
                                  if (c := [r["cooler"] for r in rows if r["cooler"] is not None]) else None),
                "events": {s: n for s, n in ev},
            }
    return {"hours": hours, "profile": p.name, "shelves": out}


@app.get("/api/events", dependencies=AUTH)
def events(limit: int = Query(100, ge=1, le=2000), shelf: str | None = None,
           severity: Literal["info", "warning", "critical"] | None = None, unacked: bool = False,
           type: str | None = None):
    where, params = [], []
    if shelf:
        where.append("shelf_id = ?"); params.append(shelf)
    if severity:
        where.append("severity = ?"); params.append(severity)
    if unacked:
        where.append("acked = 0")
    if type:
        where.append("type = ?"); params.append(type)
    sql = "SELECT * FROM events" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY id DESC LIMIT ?"
    with get_db() as conn:
        rows = conn.execute(sql, (*params, limit)).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/events/{event_id}/ack")
def ack_event(event_id: int, user: dict = Depends(current_user)):
    # acked_by comes from the session, not the request body, so the audit trail can't be spoofed
    with get_db() as conn, conn:
        cur = conn.execute("UPDATE events SET acked=1, acked_by=?, acked_ts=? WHERE id=?",
                           (user["username"], time.time(), event_id))
        if cur.rowcount == 0:
            raise HTTPException(404, "event not found")
    return {"ok": True, "id": event_id}


@app.get("/api/commands", dependencies=AUTH)
def commands(limit: int = Query(100, ge=1, le=1000)):
    with get_db() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM commands ORDER BY id DESC LIMIT ?", (limit,))]


# ------------------------------------------------------------------------- write
class ActuatorBody(BaseModel):
    node_id: str = Field(..., max_length=64, pattern=r"^[A-Za-z0-9_\-]+$")
    buzzer: Literal[0, 1] | None = None
    led: Literal["green", "amber", "red", "off"] | None = None
    cooler: Literal[0, 1] | None = None   # force the cooling unit OFF/ON (fault demo); released by override=false
    override: bool = True            # True = latch manual control, False = hand back to AI/auto


@app.post("/api/actuators")
async def actuators(body: ActuatorBody, user: dict = Depends(require_role("engineer", "admin"))):
    payload = {"override": body.override, "source": f"api:{user['role']}"}
    if body.buzzer is not None:
        payload["buzzer"] = body.buzzer
    if body.led is not None:
        payload["led"] = body.led
    if body.cooler is not None:
        payload["cooler"] = body.cooler
    return await publish_command(body.node_id, payload, user)


async def publish_command(node_id: str, payload: dict, user: dict) -> dict:
    """Publish one command to coldchain/command/<node> (QoS 1) and record it in the audit table."""
    text = json.dumps(payload)
    auth = {"username": settings.mqtt_user, "password": settings.mqtt_pass} if settings.mqtt_user else None
    try:
        await asyncio.to_thread(
            mqtt_publish.single, f"{settings.topic_command_prefix}/{node_id}", text, qos=1,
            hostname=settings.mqtt_host, port=settings.mqtt_port, auth=auth,
            client_id=f"coldchain-api-{int(time.time() * 1000)}")
    except (OSError, Exception) as exc:  # broker down
        raise HTTPException(503, f"MQTT publish failed: {exc}") from exc
    with get_db() as conn:
        db.insert_command(conn, node_id, text, f"{payload['source']}:{user['username']}")
    return {"ok": True, "topic": f"{settings.topic_command_prefix}/{node_id}", "payload": payload}


class DoorBody(BaseModel):
    node_id: str = Field(..., max_length=64, pattern=r"^[A-Za-z0-9_\-]+$")
    action: Literal["open", "close"]


@app.post("/api/door")
async def door(body: DoorBody, user: dict = Depends(current_user)):
    """Garage door (two SG90 servos on the node). Any signed-in role; the username is logged."""
    return await publish_command(body.node_id, {"door": body.action, "source": f"api:{user['role']}"}, user)


@app.get("/api/export.csv", dependencies=AUTH)
def export_csv(shelf: str | None = None, hours: float = Query(24, gt=0, le=24 * 31)):
    since = time.time() - hours * 3600
    sql = f"SELECT {','.join(db.TELEMETRY_COLS)} FROM telemetry WHERE ts >= ?"
    params: list = [since]
    if shelf:
        sql += " AND shelf_id = ?"; params.append(shelf)
    sql += " ORDER BY ts"

    def gen():
        conn = sqlite3.connect(settings.db_path, timeout=5)
        try:
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(db.TELEMETRY_COLS)
            for row in conn.execute(sql, params):
                w.writerow(row)
                if buf.tell() > 64_000:
                    yield buf.getvalue(); buf.seek(0); buf.truncate()
            yield buf.getvalue()
        finally:
            conn.close()

    fname = f"coldchain_{shelf or 'all'}_{time.strftime('%Y%m%d_%H%M')}.csv"
    return StreamingResponse(gen(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


# ---------------------------------------------------------------- digital twin
class WhatIfBody(BaseModel):
    shelf: str = Field(..., max_length=16)
    scenario: Literal[SCENARIOS] = "cooler_fail"           # type: ignore[valid-type]
    magnitude: float | None = Field(None, gt=0, le=60)      # door minutes | leak factor | room +°C
    minutes: int = Field(30, ge=5, le=120)


@app.post("/api/twin/whatif", dependencies=AUTH)
async def twin_whatif(body: WhatIfBody):
    """Fit the grey-box twin on the shelf's recent history and simulate baseline vs scenario."""
    def run():
        with get_db() as conn:
            rows = conn.execute("SELECT t_mean, door, cooler FROM telemetry WHERE shelf_id=? AND t_mean IS NOT NULL "
                                "ORDER BY ts DESC LIMIT ?", (body.shelf, settings.twin_window_s)).fetchall()
        rows = [tuple(r) for r in reversed(rows)]
        if len(rows) < settings.twin_min_rows * settings.twin_step_s or rows[-1][2] is None:
            return None
        tw = twin_from_rows(body.shelf, rows, BaselineStore())
        t0, cooler0 = rows[-1][0], rows[-1][2]
        return {"shelf": body.shelf, "t0": t0, "cooler": cooler0, "crit": settings.profile.crit_temp,
                "baseline": tw.simulate(t0, cooler0, body.minutes),
                "scenario": tw.simulate(t0, cooler0, body.minutes, body.scenario, body.magnitude),
                "twin": tw.health()}
    out = await asyncio.to_thread(run)
    if out is None:
        raise HTTPException(409, "not enough recent data with cooler state to fit the twin "
                                 f"(needs {settings.twin_min_rows * settings.twin_step_s // 60} min)")
    return out


@app.delete("/api/twin/baseline")
def twin_reset_baseline(shelf: str | None = None, user: dict = Depends(require_role("admin"))):
    BaselineStore().clear(shelf)
    with get_db() as conn:
        db.insert_event(conn, {"ts": time.time(), "shelf_id": shelf, "type": "system", "severity": "info",
                               "message": f"Digital twin baseline reset by {user['username']} "
                                          f"({'shelf ' + shelf if shelf else 'all shelves'}) - will re-learn"})
    return {"ok": True, "shelf": shelf}


@app.exception_handler(sqlite3.OperationalError)
async def sqlite_error(_, exc):
    return JSONResponse(status_code=503, content={"detail": f"database unavailable: {exc}"})


# ------------------------------------------------------------------------ static
dist = Path(settings.frontend_dist)
if dist.is_dir():
    app.mount("/", StaticFiles(directory=dist, html=True), name="frontend")
else:
    @app.get("/")
    def no_frontend():
        return {"message": "Frontend not built. Run `npm run build` in frontend/ (or use `npm run dev`).",
                "docs": "/docs"}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("api:app", host=settings.api_host, port=settings.api_port, log_level="info")
