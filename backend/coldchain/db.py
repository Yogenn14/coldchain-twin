"""SQLite persistence layer (WAL mode, shared by edge_service and api)."""
from __future__ import annotations

import hashlib
import hmac
import secrets
import sqlite3
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS telemetry (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            REAL    NOT NULL,          -- unix epoch seconds (gateway clock)
    node_id       TEXT    NOT NULL,
    shelf_id      TEXT    NOT NULL,
    seq           INTEGER,
    t_rear_left   REAL,
    t_rear_center REAL,
    t_rear_right  REAL,
    t_front       REAL,                      -- DHT22 temperature
    rh            REAL,                      -- DHT22 humidity
    door          INTEGER,                   -- 1 = open
    t_mean        REAL,
    t_spread      REAL,
    dtdt          REAL,                      -- °C/min (short window)
    dtdt_long     REAL,                      -- °C/min (long window)
    anomaly_score REAL,
    is_anomaly    INTEGER,
    health        REAL,
    label         TEXT,
    cooler        INTEGER,                   -- cooling unit state reported by the node (1 = running)
    smoke         INTEGER                    -- MQ-2 raw ADC 0-1023 (NULL = no sensor / pre-heating)
);
CREATE INDEX IF NOT EXISTS ix_tel_shelf_ts ON telemetry(shelf_id, ts);

CREATE TABLE IF NOT EXISTS events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        REAL NOT NULL,
    shelf_id  TEXT,
    node_id   TEXT,
    type      TEXT NOT NULL,     -- anomaly | threshold | door | smoke | offline | probe_fault | actuator | system
    severity  TEXT NOT NULL,     -- info | warning | critical
    message   TEXT NOT NULL,
    value     REAL,
    acked     INTEGER DEFAULT 0,
    acked_by  TEXT,
    acked_ts  REAL
);
CREATE INDEX IF NOT EXISTS ix_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS commands (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    ts       REAL NOT NULL,
    node_id  TEXT NOT NULL,
    payload  TEXT NOT NULL,
    source   TEXT NOT NULL       -- auto | api:<role>:<username>
);

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    full_name     TEXT,
    password_hash TEXT    NOT NULL,      -- pbkdf2_sha256$<iterations>$<salt hex>$<hash hex>
    role          TEXT    NOT NULL CHECK (role IN ('operator', 'engineer', 'admin')),
    active        INTEGER NOT NULL DEFAULT 1,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until  REAL,                  -- unix epoch; brute-force lockout
    created_ts    REAL    NOT NULL,
    last_login_ts REAL
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,         -- sha256(cookie token); raw token never stored
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_ts REAL    NOT NULL,
    expires_ts REAL    NOT NULL,
    ip         TEXT,
    user_agent TEXT
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
"""

ROLES = ("operator", "engineer", "admin")
PBKDF2_ITERATIONS = 240_000
MAX_FAILED_LOGINS = 5
LOCKOUT_SECONDS = 300

TELEMETRY_COLS = (
    "ts", "node_id", "shelf_id", "seq", "t_rear_left", "t_rear_center", "t_rear_right",
    "t_front", "rh", "door", "t_mean", "t_spread", "dtdt", "dtdt_long",
    "anomaly_score", "is_anomaly", "health", "label", "cooler", "smoke",
)


def connect(path: str | Path, readonly: bool = False) -> sqlite3.Connection:
    path = Path(path)
    if readonly:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, check_same_thread=False, timeout=5)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(path, check_same_thread=False, timeout=10)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")   # safe with WAL, far fewer SD-card fsyncs
        conn.executescript(SCHEMA)
        _add_missing_columns(conn)
    conn.row_factory = sqlite3.Row
    return conn


def _add_missing_columns(conn: sqlite3.Connection) -> None:
    """Additive-only upgrade for databases created before a column existed (keeps accounts and history)."""
    have = {r[1] for r in conn.execute("PRAGMA table_info(telemetry)")}
    for col in ("cooler", "smoke"):
        if col not in have:
            with conn:
                conn.execute(f"ALTER TABLE telemetry ADD COLUMN {col} INTEGER")


def ensure_schema(path: str | Path) -> None:
    connect(path).close()


def insert_telemetry_many(conn: sqlite3.Connection, rows: list[tuple]) -> None:
    if not rows:
        return
    sql = f"INSERT INTO telemetry ({','.join(TELEMETRY_COLS)}) VALUES ({','.join('?' * len(TELEMETRY_COLS))})"
    with conn:
        conn.executemany(sql, rows)


def insert_event(conn: sqlite3.Connection, ev: dict) -> int:
    with conn:
        cur = conn.execute(
            "INSERT INTO events (ts, shelf_id, node_id, type, severity, message, value) VALUES (?,?,?,?,?,?,?)",
            (ev["ts"], ev.get("shelf_id"), ev.get("node_id"), ev["type"], ev["severity"],
             ev["message"], ev.get("value")),
        )
        return int(cur.lastrowid)


def insert_command(conn: sqlite3.Connection, node_id: str, payload: str, source: str) -> None:
    with conn:
        conn.execute("INSERT INTO commands (ts, node_id, payload, source) VALUES (?,?,?,?)",
                     (time.time(), node_id, payload, source))


def purge_older_than(conn: sqlite3.Connection, days: int) -> int:
    cutoff = time.time() - days * 86400
    with conn:
        n = conn.execute("DELETE FROM telemetry WHERE ts < ?", (cutoff,)).rowcount
        conn.execute("DELETE FROM events WHERE ts < ? AND acked = 1", (cutoff,))
    return n


# --------------------------------------------------------------------- auth
def hash_password(password: str, iterations: int = PBKDF2_ITERATIONS) -> str:
    """PBKDF2-HMAC-SHA256 with a random 16-byte salt (stdlib only – runs on the Pi without extra deps)."""
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iterations, salt_hex, hash_hex = stored.split("$")
    except ValueError:
        return False
    if algo != "pbkdf2_sha256":
        return False
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(iterations))
    return hmac.compare_digest(dk.hex(), hash_hex)


def create_user(conn: sqlite3.Connection, username: str, password: str, role: str,
                full_name: str | None = None) -> int:
    if role not in ROLES:
        raise ValueError(f"role must be one of {ROLES}")
    with conn:
        cur = conn.execute(
            "INSERT INTO users (username, full_name, password_hash, role, created_ts) VALUES (?,?,?,?,?)",
            (username, full_name, hash_password(password), role, time.time()))
        return int(cur.lastrowid)


def set_password(conn: sqlite3.Connection, username: str, password: str) -> bool:
    with conn:
        cur = conn.execute("UPDATE users SET password_hash=?, failed_logins=0, locked_until=NULL WHERE username=?",
                           (hash_password(password), username))
        conn.execute("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username=?)", (username,))
    return cur.rowcount > 0


def authenticate(conn: sqlite3.Connection, username: str, password: str) -> tuple[sqlite3.Row | None, str]:
    """Return (user, "") on success or (None, reason). Locks the account after MAX_FAILED_LOGINS."""
    now = time.time()
    user = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    if user is None:
        verify_password(password, hash_password("dummy"))   # same cost as a real check -> no user enumeration by timing
        return None, "invalid"
    if not user["active"]:
        return None, "disabled"
    if user["locked_until"] and user["locked_until"] > now:
        return None, "locked"
    if not verify_password(password, user["password_hash"]):
        fails = user["failed_logins"] + 1
        locked = now + LOCKOUT_SECONDS if fails >= MAX_FAILED_LOGINS else None
        with conn:
            conn.execute("UPDATE users SET failed_logins=?, locked_until=? WHERE id=?",
                         (0 if locked else fails, locked, user["id"]))
        return None, "locked" if locked else "invalid"
    with conn:
        conn.execute("UPDATE users SET failed_logins=0, locked_until=NULL, last_login_ts=? WHERE id=?",
                     (now, user["id"]))
    return user, ""


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def create_session(conn: sqlite3.Connection, user_id: int, ttl_seconds: float,
                   ip: str | None = None, user_agent: str | None = None) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with conn:
        conn.execute("DELETE FROM sessions WHERE expires_ts < ?", (now,))
        conn.execute("INSERT INTO sessions (token_hash, user_id, created_ts, expires_ts, ip, user_agent) "
                     "VALUES (?,?,?,?,?,?)",
                     (_token_hash(token), user_id, now, now + ttl_seconds, ip, (user_agent or "")[:200]))
    return token


def session_user(conn: sqlite3.Connection, token: str) -> sqlite3.Row | None:
    return conn.execute(
        """SELECT u.id, u.username, u.full_name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ? AND s.expires_ts > ? AND u.active = 1""",
        (_token_hash(token), time.time())).fetchone()


def delete_session(conn: sqlite3.Connection, token: str) -> None:
    with conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))
