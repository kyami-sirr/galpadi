"""GALPADI - server web (login username/password dari .env + penautan ID perangkat).

Sensor & kontrol TIDAK lewat server ini: browser langsung ke EMQX Cloud (MQTT/WSS).
Server ini: (1) memeriksa login, (2) menyimpan ID perangkat (ESP32) milik tiap user,
(3) memberi kredensial MQTT hanya kepada user yang sudah login.

Tambah user: tulis baris  USER_namauser=password  di file .env lalu restart server.
"""
import hmac
import os
import pathlib
import re
import secrets
import sqlite3
import time
import hashlib
import json

from flask import Flask, g, jsonify, redirect, request, send_from_directory, session
from werkzeug.security import check_password_hash

BASE = pathlib.Path(__file__).resolve().parent
WEB = BASE / "web"


def load_env(path):
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env(BASE / ".env")

MQTT_URL = os.environ.get("MQTT_URL", "").strip()
MQTT_USERNAME = os.environ.get("MQTT_USERNAME", "").strip()
MQTT_PASSWORD = os.environ.get("MQTT_PASSWORD", "")
MQTT_CLIENT_PREFIX = os.environ.get("MQTT_CLIENT_PREFIX", "GALPADI-APP")
PORT = int(os.environ.get("PORT", "5000"))
DB_PATH = BASE / "galpadi.db"
USER_PREFIX = "USER_"
DEVICE_RE = re.compile(r"^[A-Za-z0-9_-]{3,40}$")  # huruf besar/kecil dipertahankan (topic MQTT peka huruf)


def load_users():
    """USER_<nama>=<password>  ->  {nama(huruf kecil): password}. Password boleh hash werkzeug (scrypt:/pbkdf2:)."""
    return {k[len(USER_PREFIX):].lower(): v for k, v in os.environ.items()
            if k.upper().startswith(USER_PREFIX) and len(k) > len(USER_PREFIX) and v}


USERS = load_users()


def password_ok(stored, given):
    if stored.startswith(("scrypt:", "pbkdf2:")):
        return check_password_hash(stored, given)
    return hmac.compare_digest(stored.encode(), given.encode())


FAILS = {}  # ip -> (jumlah gagal, waktu kunci selesai)


def locked(ip):
    n, until = FAILS.get(ip, (0, 0))
    return n >= 5 and time.time() < until


def get_secret_key():
    key = os.environ.get("SECRET_KEY")
    if key:
        return key
    f = BASE / ".secret_key"
    if not f.exists():
        f.write_text(secrets.token_hex(32))
    return f.read_text().strip()


app = Flask(__name__, static_folder=None)
app.secret_key = get_secret_key()
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("COOKIE_SECURE", "0") == "1",  # isi 1 bila pakai HTTPS
    PERMANENT_SESSION_LIFETIME=60 * 60 * 24 * 365,
)


# ---------- database ----------
def db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH, timeout=5)
        g.db.execute("PRAGMA busy_timeout=5000")
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_):
    d = g.pop("db", None)
    if d is not None:
        d.close()


def init_db():
    c = sqlite3.connect(DB_PATH)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA busy_timeout=5000")
    c.executescript("""
        CREATE TABLE IF NOT EXISTS account_sessions(
            token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL,
            created REAL NOT NULL, last_seen REAL NOT NULL, expires REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_owner ON account_sessions(owner);
        CREATE TABLE IF NOT EXISTS user_state(
            owner TEXT NOT NULL, state_key TEXT NOT NULL, value TEXT NOT NULL,
            updated REAL NOT NULL, PRIMARY KEY(owner,state_key)
        );
        CREATE INDEX IF NOT EXISTS idx_user_state_updated ON user_state(owner,updated);
        CREATE TABLE IF NOT EXISTS device_owner(
            device_id TEXT PRIMARY KEY, owner TEXT NOT NULL, created REAL);
        CREATE INDEX IF NOT EXISTS idx_dev_owner ON device_owner(owner);

        CREATE TABLE IF NOT EXISTS telemetry_history(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner TEXT NOT NULL,
            device_id TEXT NOT NULL,
            ts INTEGER NOT NULL,
            soil REAL, tds REAL, ph REAL, flow REAL, temp REAL, hum REAL,
            pa INTEGER DEFAULT 0, pn INTEGER DEFAULT 0, sw INTEGER DEFAULT 0,
            sn INTEGER DEFAULT 0, za INTEGER DEFAULT 0, zb INTEGER DEFAULT 0,
            UNIQUE(owner, device_id, ts)
        );
        CREATE INDEX IF NOT EXISTS idx_telemetry_owner_ts
            ON telemetry_history(owner, device_id, ts);
    """)
    cols = [r[1] for r in c.execute("PRAGMA table_info(account_sessions)")]
    if "device_id" not in cols:  # ID perangkat aktif terikat ke sesi (browser), bukan ke akun
        c.execute("ALTER TABLE account_sessions ADD COLUMN device_id TEXT")
    c.commit()
    c.close()


def registered_device(user):
    """ID perangkat yang terdaftar pada akun (kepemilikan)."""
    r = db().execute("SELECT device_id FROM device_owner WHERE owner=?", (user,)).fetchone()
    return r["device_id"] if r else None


def _sid_digest():
    sid = session.get("sid")
    return hashlib.sha256(sid.encode()).hexdigest() if sid else None


def session_device():
    """ID perangkat yang sudah diverifikasi pada SESI/BROWSER ini. None = belum memasukkan ID di browser ini."""
    user, digest = session.get("user"), _sid_digest()
    if not user or not digest:
        return None
    row = db().execute("SELECT device_id FROM account_sessions WHERE token_hash=? AND owner=?", (digest, user)).fetchone()
    dev = row["device_id"] if row else None
    return dev if dev and dev == registered_device(user) else None  # lepas/ganti ID -> sesi lain otomatis tidak berlaku


# ---------- gerbang akses ----------
# Hanya halaman login & aset visual yang publik. Sisanya (termasuk config.js) butuh login.
PUBLIC_FILES = {"login.html", "style.css", "dashboard.css", "monitoring.css"}


@app.before_request
def gate():
    p = request.path.lstrip("/")
    if p.startswith("api/auth/") or p.startswith("assets/") or p in PUBLIC_FILES:
        return None
    owner = session.get("user")
    token = session.get("sid")
    if owner in USERS and token:
        digest = hashlib.sha256(token.encode()).hexdigest()
        row = db().execute("SELECT expires FROM account_sessions WHERE token_hash=? AND owner=?", (digest,owner)).fetchone()
        if row and row["expires"] > time.time():
            return None
    session.clear()
    if p.startswith("api/") or p.endswith(".js"):
        return jsonify(detail="Belum login"), 401
    return redirect("/login.html")


@app.after_request
def no_cache(resp):
    resp.headers["Cache-Control"] = "no-store"
    return resp


# ---------- auth ----------
def user_json(user):
    return dict(username=user, device_id=session_device())


@app.post("/api/auth/login")
def auth_login():
    ip = request.remote_addr or "?"
    if locked(ip):
        return jsonify(detail="Terlalu banyak percobaan. Coba lagi sebentar lagi."), 429
    b = request.get_json(silent=True) or {}
    user = str(b.get("username", "")).strip().lower()
    pw = str(b.get("password", ""))
    stored = USERS.get(user)
    if not stored or not password_ok(stored, pw):
        n, _ = FAILS.get(ip, (0, 0))
        FAILS[ip] = (n + 1, time.time() + 60)
        return jsonify(detail="Username atau password salah."), 401
    FAILS.pop(ip, None)
    session.clear()
    session["user"] = user
    token = secrets.token_urlsafe(40)
    session["sid"] = token
    session.permanent = True
    now = time.time()
    db().execute("INSERT INTO account_sessions(token_hash,owner,created,last_seen,expires) VALUES(?,?,?,?,?)",
                 (hashlib.sha256(token.encode()).hexdigest(),user,now,now,now+365*86400))
    db().execute("DELETE FROM account_sessions WHERE expires<?",(now,))
    db().commit()
    return jsonify(user_json(user))


@app.get("/api/auth/me")
def auth_me():
    user = session.get("user")
    sid = session.get("sid")
    if user not in USERS or not sid:
        return jsonify(detail="Belum login"), 401
    record = db().execute("SELECT expires FROM account_sessions WHERE owner=? AND token_hash=?",
        (user, hashlib.sha256(sid.encode()).hexdigest())).fetchone()
    if not record or record["expires"] <= time.time():
        session.clear()
        return jsonify(detail="Sesi tidak berlaku"), 401
    return jsonify(user_json(user))


@app.post("/api/auth/logout")
def auth_logout():
    sid = session.get("sid")
    if sid:
        db().execute("DELETE FROM account_sessions WHERE token_hash=?", (hashlib.sha256(sid.encode()).hexdigest(),))
        db().commit()
    session.clear()
    return jsonify(ok=True)


# ---------- state pengguna SQLite: sumber utama lintas perangkat ----------
STATE_PREFIXES = ("galpadi_crop_", "galpadi_calendar_activities_", "galpadi_activity_", "galpadi_deleted_crop_",
                  "galpadi_params_", "galpadi_control_", "galpadi_selected_zone",
                  "galpadi_phase", "galpadi_last_crop_sync", "galpadi_telemetry_history_")
STATE_EXACT = {"galpadi_crop_cycle_v3", "galpadi_control_log_v2"}

def allowed_state_key(key):
    return isinstance(key,str) and len(key)<=150 and (key in STATE_EXACT or key.startswith(STATE_PREFIXES))

@app.get("/api/state")
def state_get():
    rows = db().execute("SELECT state_key,value,updated FROM user_state WHERE owner=?", (session["user"],)).fetchall()
    return jsonify(state={r["state_key"]:r["value"] for r in rows}, version=max((r["updated"] for r in rows),default=0))

@app.put("/api/state/<path:key>")
def state_put(key):
    if not allowed_state_key(key): return jsonify(detail="Kunci state tidak diizinkan"),400
    body = request.get_json(silent=True) or {}
    value = body.get("value")
    if not isinstance(value,str) or len(value)>1500000: return jsonify(detail="Ukuran/nilai tidak valid"),400
    db().execute("INSERT INTO user_state(owner,state_key,value,updated) VALUES(?,?,?,?) "
                 "ON CONFLICT(owner,state_key) DO UPDATE SET value=excluded.value,updated=excluded.updated",
                 (session["user"],key,value,time.time()))
    db().commit()
    return jsonify(ok=True)

@app.delete("/api/state/<path:key>")
def state_delete(key):
    if not allowed_state_key(key): return jsonify(detail="Kunci state tidak diizinkan"),400
    db().execute("DELETE FROM user_state WHERE owner=? AND state_key=?",(session["user"],key))
    db().commit()
    return jsonify(ok=True)

# ---------- perangkat ----------
@app.post("/api/device/claim")
def device_claim():
    """Verifikasi/tautkan ID perangkat pada sesi ini.
    - Akun belum punya ID  -> ID didaftarkan.
    - ID sama dengan yang terdaftar -> sesi (browser) ini diizinkan.
    - ID berbeda -> ditolak, kecuali change=true dari sesi yang sudah terhubung (halaman Setting).
    """
    user = session["user"]
    body = request.get_json(silent=True) or {}
    dev = str(body.get("device_id") or "").strip()
    change = body.get("change") is True
    if not DEVICE_RE.match(dev):
        return jsonify(detail="ID Perangkat hanya boleh huruf, angka, - dan _ (3-40 karakter)."), 400
    row = db().execute("SELECT owner FROM device_owner WHERE device_id=?", (dev,)).fetchone()
    if row and row["owner"] != user:
        return jsonify(detail="ID Perangkat ini sudah dipakai akun lain."), 409
    current = registered_device(user)
    if current and current != dev:
        if not (change and session_device() == current):
            return jsonify(detail="ID Perangkat tidak cocok dengan perangkat yang tertaut ke akun ini."), 409
    if current != dev:
        db().execute("DELETE FROM device_owner WHERE owner=?", (user,))  # satu akun = satu perangkat
        db().execute("INSERT OR REPLACE INTO device_owner(device_id,owner,created) VALUES(?,?,?)", (dev, user, time.time()))
    db().execute("UPDATE account_sessions SET device_id=? WHERE token_hash=? AND owner=?", (dev, _sid_digest(), user))
    db().commit()
    return jsonify(device_id=dev)


@app.post("/api/device/release")
def device_release():
    if not session_device():
        return jsonify(detail="Masukkan ID perangkat terlebih dahulu."), 403
    db().execute("DELETE FROM device_owner WHERE owner=?", (session["user"],))
    db().execute("UPDATE account_sessions SET device_id=NULL WHERE owner=?", (session["user"],))
    db().commit()
    return jsonify(ok=True)


@app.get("/api/mqtt-config")
def mqtt_config():
    dev = session_device()
    if not dev:
        return jsonify(detail="Belum ada perangkat."), 404
    if not (MQTT_URL and MQTT_USERNAME):
        return jsonify(detail="MQTT_URL / MQTT_USERNAME belum diisi di .env"), 500
    return jsonify(url=MQTT_URL, username=MQTT_USERNAME, password=MQTT_PASSWORD,
                   client_prefix=MQTT_CLIENT_PREFIX, device_id=dev)


# ---------- histori telemetry ----------
def _safe_float(value):
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _bit(value):
    return 1 if value in (True, 1, "1", "ON", "on", "true", "True") else 0


@app.post("/api/telemetry")
def telemetry_store():
    user = session["user"]
    dev = session_device()
    if not dev:
        return jsonify(detail="Belum ada perangkat."), 404

    body = request.get_json(silent=True) or {}
    sensor = body.get("sensor") or {}
    actuator = body.get("actuators") or {}
    try:
        ts = int(body.get("ts") or int(time.time() * 1000))
    except (TypeError, ValueError):
        ts = int(time.time() * 1000)
    # Satu titik per menit agar database tetap ringan dan tren harian tetap detail.
    ts = (ts // 60000) * 60000

    db().execute("""
        INSERT INTO telemetry_history(
            owner, device_id, ts, soil, tds, ph, flow, temp, hum, pa, pn, sw, sn, za, zb
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(owner, device_id, ts) DO UPDATE SET
            soil=excluded.soil, tds=excluded.tds, ph=excluded.ph, flow=excluded.flow,
            temp=excluded.temp, hum=excluded.hum, pa=excluded.pa, pn=excluded.pn,
            sw=excluded.sw, sn=excluded.sn, za=excluded.za, zb=excluded.zb
    """, (
        user, dev, ts,
        _safe_float(sensor.get("soil")), _safe_float(sensor.get("tds")),
        _safe_float(sensor.get("ph")), _safe_float(sensor.get("flow")),
        _safe_float(sensor.get("temp")), _safe_float(sensor.get("hum")),
        _bit(actuator.get("pa")), _bit(actuator.get("pn")), _bit(actuator.get("sw")),
        _bit(actuator.get("sn")), _bit(actuator.get("za")), _bit(actuator.get("zb"))
    ))
    # Retensi 180 hari.
    cutoff = int((time.time() - 180 * 86400) * 1000)
    db().execute("DELETE FROM telemetry_history WHERE owner=? AND ts<?", (user, cutoff))
    db().commit()
    return jsonify(ok=True, ts=ts)


@app.get("/api/telemetry")
def telemetry_read():
    user = session["user"]
    dev = session_device()
    if not dev:
        return jsonify(points=[]), 200
    now_ms = int(time.time() * 1000)
    try:
        start = int(request.args.get("start", now_ms - 86400000))
        end = int(request.args.get("end", now_ms + 1))
        limit = max(1, min(30000, int(request.args.get("limit", 30000))))
    except (TypeError, ValueError):
        return jsonify(detail="Parameter waktu tidak valid."), 400
    if end <= start:
        return jsonify(detail="Rentang waktu tidak valid."), 400

    rows = db().execute("""
        SELECT ts, soil, tds, ph, flow, temp, hum, pa, pn, sw, sn, za, zb
        FROM telemetry_history
        WHERE owner=? AND device_id=? AND ts>=? AND ts<?
        ORDER BY ts ASC LIMIT ?
    """, (user, dev, start, end, limit)).fetchall()
    points = []
    for r in rows:
        points.append({
            "t": r["ts"],
            "s": {"soil": r["soil"], "tds": r["tds"], "ph": r["ph"],
                  "flow": r["flow"], "temp": r["temp"], "hum": r["hum"]},
            "a": {"pa": r["pa"], "pn": r["pn"], "sw": r["sw"],
                  "sn": r["sn"], "za": r["za"], "zb": r["zb"]}
        })
    return jsonify(points=points)


# ---------- halaman ----------
@app.get("/")
def index():
    return send_from_directory(WEB, "index.html")


@app.get("/<path:filename>")
def files(filename):
    if not (WEB / filename).is_file() and (WEB / (filename + ".html")).is_file():
        filename += ".html"  # /dashboard -> dashboard.html
    return send_from_directory(WEB, filename)


init_db()

if __name__ == "__main__":
    if not USERS:
        print("PERINGATAN: belum ada user. Tambahkan baris USER_namauser=password di .env lalu jalankan ulang.")
    else:
        print("User terdaftar:", ", ".join(sorted(USERS)))
    if not (MQTT_URL and MQTT_USERNAME):
        print("PERINGATAN: MQTT_URL/MQTT_USERNAME belum diisi di .env - web belum bisa terhubung ke broker.")
    app.run(host="0.0.0.0", port=PORT, debug=False)
