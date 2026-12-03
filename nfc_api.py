#!/usr/bin/env python3
"""
Pozitron Market — NFC Bitki & NFC Tasma (PatiNFC) Cloud API Module
Mounted on https://api.pozitronmarket.com/api/nfc/... via server.py
Uses a dedicated SQLite database at data/nfc.db (zero impact on pozitron.db).
"""

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
NFC_DB_PATH = os.path.join(BASE_DIR, "data", "nfc.db")
BITKI_CATALOG_PATH = os.path.join(BASE_DIR, "nfc", "bitki", "catalog.json")
BITKI_ALLOWED_HASHES_PATH = os.path.join(BASE_DIR, "nfc", "bitki", "allowed_hashes.json")
TASMA_LEGAL_PATH = os.path.join(BASE_DIR, "nfc", "tasma", "legal.json")
TASMA_ALLOWED_HASHES_PATH = os.path.join(BASE_DIR, "nfc", "tasma", "allowed_hashes.json")

TR_TZ = timezone(timedelta(hours=3))
MAX_NFC_BODY_BYTES = 4 * 1024 * 1024  # 4 MB (supports base64 pet photos)

_catalog_cache = None
_allowed_bitki_hashes_cache = None
_allowed_tasma_hashes_cache = None
_legal_cache = None
_db_initialized = False
_pin_failures = {}  # (ip, tag_id) -> list[timestamp]
_support_rate = {}  # ip -> list[timestamp]


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _get_db() -> sqlite3.Connection:
    global _db_initialized
    os.makedirs(os.path.dirname(NFC_DB_PATH), exist_ok=True)
    con = sqlite3.connect(NFC_DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    if not _db_initialized:
        _init_db(con)
        _db_initialized = True
    return con


def _init_db(con: sqlite3.Connection) -> None:
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS nfc_plants (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            plant_id          TEXT UNIQUE NOT NULL,
            plant_key         TEXT,
            plant_name        TEXT,
            nickname          TEXT,
            setup_done        INTEGER DEFAULT 0,
            legal_accepted_at TEXT,
            created_at        TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS nfc_watering_log (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            plant_id    TEXT NOT NULL,
            watered_at  TEXT NOT NULL,
            note        TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_nfc_watering_plant ON nfc_watering_log(plant_id, watered_at DESC);

        CREATE TABLE IF NOT EXISTS nfc_care_schedule (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            plant_id        TEXT NOT NULL,
            task            TEXT NOT NULL,
            interval_days   INTEGER NOT NULL,
            last_done_at    TEXT,
            created_at      TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_nfc_schedule_plant ON nfc_care_schedule(plant_id);

        CREATE TABLE IF NOT EXISTS nfc_support_messages (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            plant_id    TEXT,
            topic       TEXT,
            contact     TEXT,
            message     TEXT NOT NULL,
            sent_via    TEXT,
            created_at  TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS nfc_tasma_tags (
            id                TEXT PRIMARY KEY,
            status            TEXT NOT NULL DEFAULT 'unclaimed',
            pet_name          TEXT DEFAULT '',
            pet_species       TEXT DEFAULT 'kedi',
            pet_breed         TEXT DEFAULT '',
            pet_notes         TEXT DEFAULT '',
            microchip_no      TEXT DEFAULT '',
            photo_path        TEXT DEFAULT '',
            owner_name        TEXT DEFAULT '',
            phone_primary     TEXT DEFAULT '',
            phone_secondary   TEXT DEFAULT '',
            whatsapp_enabled  INTEGER DEFAULT 1,
            sms_enabled       INTEGER DEFAULT 1,
            district          TEXT DEFAULT '',
            reward_note       TEXT DEFAULT '',
            lost_mode         INTEGER DEFAULT 0,
            pin_hash          TEXT DEFAULT '',
            legal_version     TEXT DEFAULT '1.0',
            activated_at      TEXT,
            updated_at        TEXT,
            scan_count        INTEGER DEFAULT 0,
            last_consent_json TEXT
        );
        """
    )
    con.commit()


def _load_bitki_catalog():
    global _catalog_cache
    if _catalog_cache is None:
        if os.path.isfile(BITKI_CATALOG_PATH):
            with open(BITKI_CATALOG_PATH, "r", encoding="utf-8") as f:
                _catalog_cache = json.load(f)
        else:
            _catalog_cache = {"categories": [], "plants": {}}
    return _catalog_cache


def _load_allowed_bitki_hashes():
    global _allowed_bitki_hashes_cache
    if _allowed_bitki_hashes_cache is None:
        if os.path.isfile(BITKI_ALLOWED_HASHES_PATH):
            with open(BITKI_ALLOWED_HASHES_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            _allowed_bitki_hashes_cache = set(data.get("hashes") or [])
        else:
            _allowed_bitki_hashes_cache = set()
    return _allowed_bitki_hashes_cache


def _is_bitki_token_allowed(plant_id: str) -> bool:
    allowed = _load_allowed_bitki_hashes()
    if not allowed:
        return False
    digest = hashlib.sha256(plant_id.encode("utf-8")).hexdigest()
    return digest in allowed


def _load_allowed_tasma_hashes():
    global _allowed_tasma_hashes_cache
    if _allowed_tasma_hashes_cache is None:
        if os.path.isfile(TASMA_ALLOWED_HASHES_PATH):
            with open(TASMA_ALLOWED_HASHES_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            _allowed_tasma_hashes_cache = set(data.get("hashes") or [])
        else:
            _allowed_tasma_hashes_cache = set()
    return _allowed_tasma_hashes_cache


def _is_tasma_token_allowed(tag_id: str) -> bool:
    allowed = _load_allowed_tasma_hashes()
    if not allowed:
        return False
    digest = hashlib.sha256(tag_id.encode("utf-8")).hexdigest()
    return digest in allowed


def _load_tasma_legal():
    global _legal_cache
    if _legal_cache is None:
        if os.path.isfile(TASMA_LEGAL_PATH):
            with open(TASMA_LEGAL_PATH, "r", encoding="utf-8") as f:
                _legal_cache = json.load(f)
        else:
            _legal_cache = {"version": "1.0", "updated_at": "", "controller": {}, "docs": {}}
    return _legal_cache


# ==============================================================================
# NFC BITKI HELPERS
# ==============================================================================
def _calendar_days_since(iso_str):
    if not iso_str:
        return None
    try:
        last = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        if last.tzinfo is None:
            last = last.replace(tzinfo=timezone.utc)
        now_tr = datetime.now(TR_TZ)
        last_tr = last.astimezone(TR_TZ)
        return max(0, (now_tr.date() - last_tr.date()).days)
    except Exception:
        return None


def _days_until(last_done_iso, interval_days):
    if not last_done_iso:
        return 0
    elapsed = _calendar_days_since(last_done_iso)
    if elapsed is None:
        return 0
    return max(interval_days - elapsed, 0)


def _iso_from_setup_watering(days_ago=None, date_str=None):
    today_tr = datetime.now(TR_TZ).date()
    target_date = None
    if date_str:
        try:
            d = datetime.strptime(str(date_str).strip()[:10], "%Y-%m-%d").date()
            if d <= today_tr:
                target_date = d
        except Exception:
            pass
    elif days_ago is not None and str(days_ago) != "":
        try:
            n = int(days_ago)
            if 0 <= n <= 365:
                target_date = today_tr - timedelta(days=n)
        except Exception:
            pass
    if target_date is None:
        return None
    if target_date == today_tr:
        return _now_iso()
    dt_tr = datetime(target_date.year, target_date.month, target_date.day, 12, 0, 0, tzinfo=TR_TZ)
    return dt_tr.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _bitki_get_state(plant_id: str):
    cat = _load_bitki_catalog()
    plants_map = cat.get("plants") or {}
    categories = cat.get("categories") or []

    con = _get_db()
    try:
        con.execute("INSERT OR IGNORE INTO nfc_plants (plant_id) VALUES (?)", (plant_id,))
        con.commit()
        plant = dict(con.execute("SELECT * FROM nfc_plants WHERE plant_id=?", (plant_id,)).fetchone())
        sched_rows = con.execute(
            "SELECT * FROM nfc_care_schedule WHERE plant_id=? ORDER BY interval_days",
            (plant_id,),
        ).fetchall()
        water_rows = con.execute(
            "SELECT watered_at FROM nfc_watering_log WHERE plant_id=? ORDER BY watered_at DESC, id DESC LIMIT 30",
            (plant_id,),
        ).fetchall()
    finally:
        con.close()

    info = plants_map.get(plant["plant_key"]) if plant["plant_key"] else None
    setup_done = bool(plant["setup_done"] and info)
    schedule = []
    for r in sched_rows:
        d = dict(r)
        d["days_remaining"] = _days_until(d["last_done_at"], d["interval_days"])
        schedule.append(d)

    return {
        "plant_id": plant_id,
        "setup_done": setup_done,
        "plant_key": plant["plant_key"],
        "plant_name": plant["plant_name"],
        "nickname": plant["nickname"],
        "catalog": plants_map if not setup_done else None,
        "categories": categories if not setup_done else None,
        "info": info,
        "schedule": schedule,
        "waterings": [r["watered_at"] for r in water_rows],
    }


# ==============================================================================
# NFC TASMA (PATINFC) HELPERS
# ==============================================================================
def _clean_str(val, max_len=200) -> str:
    if val is None:
        return ""
    return str(val).strip()[:max_len]


def _normalize_phone(raw: str):
    s = str(raw or "").strip()
    if not s:
        return "", ""
    digits = re.sub(r"[^\d+]", "", s)
    if digits.startswith("00"):
        digits = "+" + digits[2:]
    only = re.sub(r"\D", "", digits)
    if len(only) == 10 and only.startswith("5"):
        return "0" + only, "+90" + only
    if len(only) == 11 and only.startswith("05"):
        return only, "+90" + only[1:]
    if len(only) == 12 and only.startswith("905"):
        return "0" + only[2:], "+" + only
    return s, (digits if digits.startswith("+") else ("+" + only if only else ""))


def _hash_pin(pin: str) -> str:
    salt = secrets.token_hex(12)
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"pbkdf2${salt}${dk.hex()}"


def _verify_pin_hash(pin: str, stored: str) -> bool:
    if not stored or not stored.startswith("pbkdf2$"):
        return False
    parts = stored.split("$")
    if len(parts) != 3:
        return False
    _, salt, expected = parts
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return hmac.compare_digest(dk.hex(), expected)


def _check_pin_rate_limit(ip: str, tag_id: str) -> bool:
    now = time.time()
    key = (ip, tag_id)
    recent = [t for t in _pin_failures.get(key, []) if now - t < 900]
    _pin_failures[key] = recent
    return len(recent) < 10


def _record_pin_failure(ip: str, tag_id: str) -> None:
    key = (ip, tag_id)
    _pin_failures.setdefault(key, []).append(time.time())


def _clear_pin_failures(ip: str, tag_id: str) -> None:
    _pin_failures.pop((ip, tag_id), None)


def _tasma_row_to_public(row):
    disp_p, e164_p = _normalize_phone(row["phone_primary"] or "")
    disp_s, e164_s = _normalize_phone(row["phone_secondary"] or "")
    return {
        "exists": True,
        "id": row["id"],
        "status": row["status"] or "unclaimed",
        "pet_name": row["pet_name"] or "",
        "pet_species": row["pet_species"] or "kedi",
        "pet_breed": row["pet_breed"] or "",
        "pet_notes": row["pet_notes"] or "",
        "microchip_no": row["microchip_no"] or "",
        "photo_path": row["photo_path"] or "",
        "owner_name": row["owner_name"] or "",
        "phone_primary": disp_p or (row["phone_primary"] or ""),
        "phone_primary_e164": e164_p or "",
        "phone_secondary": disp_s or (row["phone_secondary"] or ""),
        "phone_secondary_e164": e164_s or "",
        "whatsapp_enabled": bool(row["whatsapp_enabled"]),
        "sms_enabled": bool(row["sms_enabled"]),
        "district": row["district"] or "",
        "reward_note": row["reward_note"] or "",
        "lost_mode": bool(row["lost_mode"]),
        "legal_version": row["legal_version"] or "1.0",
        "activated_at": row["activated_at"],
        "updated_at": row["updated_at"],
        "scan_count": int(row["scan_count"] or 0),
    }


def _sanitize_photo_data_url(val) -> str:
    if not val or not isinstance(val, str):
        return ""
    s = val.strip()
    if not s.startswith("data:image/"):
        return ""
    # Cap at ~2.5 MB base64 string
    if len(s) > 2_600_000:
        return ""
    return s


def _read_json_body(handler):
    try:
        length = int(handler.headers.get("Content-Length", 0) or 0)
    except (TypeError, ValueError):
        length = 0
    if length > MAX_NFC_BODY_BYTES:
        return None, (413, {"error": "İstek boyutu çok büyük (maksimum 4 MB)."})
    if length <= 0:
        return {}, None
    raw = handler.rfile.read(length)
    try:
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            return {}, None
        return data, None
    except Exception:
        return None, (400, {"error": "Geçersiz JSON verisi."})


def _client_ip(handler) -> str:
    xff = handler.headers.get("X-Forwarded-For", "")
    if xff:
        return xff.split(",")[0].strip()
    return handler.client_address[0] if handler.client_address else "0.0.0.0"


# ==============================================================================
# ROUTE DISPATCHER (CALLED FROM server.py)
# ==============================================================================
def handle_nfc_request(handler, method: str, path: str, query: dict) -> bool:
    """
    Handles any /api/nfc/... request.
    Returns True if the path was handled, False otherwise.
    """
    if not path.startswith("/api/nfc/"):
        return False

    clean_path = path.rstrip("/")
    method = method.upper()

    # ─── NFC BITKI ROUTES ────────────────────────────────────────────────────
    if clean_path == "/api/nfc/bitki/catalog" and method == "GET":
        handler.send_json(200, _load_bitki_catalog())
        return True

    if clean_path == "/api/nfc/bitki/support" and method == "POST":
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        ip = _client_ip(handler)
        now_t = time.time()
        recent = [t for t in _support_rate.get(ip, []) if now_t - t < 600]
        if len(recent) >= 5:
            handler.send_json(429, {"ok": False, "error": "Çok fazla mesaj gönderildi, lütfen biraz sonra tekrar deneyin."})
            return True
        msg = _clean_str(body.get("message"), 2000)
        if len(msg) < 5:
            handler.send_json(400, {"ok": False, "error": "Lütfen en az birkaç kelimelik bir mesaj yazın."})
            return True
        recent.append(now_t)
        _support_rate[ip] = recent
        con = _get_db()
        try:
            con.execute(
                "INSERT INTO nfc_support_messages (plant_id, topic, contact, message, sent_via, created_at) VALUES (?,?,?,?,?,?)",
                (
                    _clean_str(body.get("plant_id"), 64),
                    _clean_str(body.get("topic") or "Genel Destek", 80),
                    _clean_str(body.get("contact"), 120),
                    msg,
                    "db_only",
                    _now_iso(),
                ),
            )
            con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "sent_via": "db_only"})
        return True

    m = re.match(r"^/api/nfc/bitki/([a-zA-Z0-9_-]{1,40})$", clean_path)
    if m and method == "GET":
        plant_id = m.group(1)
        if not _is_bitki_token_allowed(plant_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Bitki etiketi."})
            return True
        handler.send_json(200, _bitki_get_state(plant_id))
        return True

    m = re.match(r"^/api/nfc/bitki/([a-zA-Z0-9_-]{1,40})/setup$", clean_path)
    if m and method == "POST":
        plant_id = m.group(1)
        if not _is_bitki_token_allowed(plant_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Bitki etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        plant_key = _clean_str(body.get("plant_key"), 80)
        cat = _load_bitki_catalog()
        info = (cat.get("plants") or {}).get(plant_key)
        if not info:
            handler.send_json(400, {"ok": False, "error": "Geçersiz bitki türü"})
            return True
        nickname = _clean_str(body.get("nickname"), 80) or None
        legal_ts = _now_iso() if body.get("legal_accepted") else None
        initial_water_ts = _iso_from_setup_watering(
            body.get("last_watered_days_ago"),
            body.get("last_watered_date"),
        )
        con = _get_db()
        try:
            con.execute("INSERT OR IGNORE INTO nfc_plants (plant_id) VALUES (?)", (plant_id,))
            con.execute(
                "UPDATE nfc_plants SET plant_key=?, plant_name=?, nickname=?, setup_done=1, legal_accepted_at=COALESCE(legal_accepted_at, ?) WHERE plant_id=?",
                (plant_key, info.get("name", plant_key), nickname, legal_ts, plant_id),
            )
            con.execute("DELETE FROM nfc_watering_log WHERE plant_id=?", (plant_id,))
            con.execute("DELETE FROM nfc_care_schedule WHERE plant_id=?", (plant_id,))
            if initial_water_ts:
                con.execute(
                    "INSERT INTO nfc_watering_log (plant_id, watered_at, note) VALUES (?,?,?)",
                    (plant_id, initial_water_ts, "İlk kurulumda girilen son sulama"),
                )
            for task, interval in info.get("tasks") or []:
                task_last = initial_water_ts if (initial_water_ts and task == "Sulama") else None
                con.execute(
                    "INSERT INTO nfc_care_schedule (plant_id, task, interval_days, last_done_at) VALUES (?,?,?,?)",
                    (plant_id, task, int(interval), task_last),
                )
            con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "initial_watered_at": initial_water_ts})
        return True

    m = re.match(r"^/api/nfc/bitki/([a-zA-Z0-9_-]{1,40})/water$", clean_path)
    if m and method == "POST":
        plant_id = m.group(1)
        if not _is_bitki_token_allowed(plant_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Bitki etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        note = _clean_str(body.get("note"), 200)
        ts = _now_iso()
        con = _get_db()
        try:
            con.execute("INSERT INTO nfc_watering_log (plant_id, watered_at, note) VALUES (?,?,?)", (plant_id, ts, note))
            con.execute("UPDATE nfc_care_schedule SET last_done_at=? WHERE plant_id=? AND task='Sulama'", (ts, plant_id))
            con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "watered_at": ts})
        return True

    m = re.match(r"^/api/nfc/bitki/([a-zA-Z0-9_-]{1,40})/water/undo$", clean_path)
    if m and method == "POST":
        plant_id = m.group(1)
        if not _is_bitki_token_allowed(plant_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Bitki etiketi."})
            return True
        con = _get_db()
        try:
            latest = con.execute(
                "SELECT id FROM nfc_watering_log WHERE plant_id=? ORDER BY watered_at DESC, id DESC LIMIT 1",
                (plant_id,),
            ).fetchone()
            if latest:
                con.execute("DELETE FROM nfc_watering_log WHERE id=?", (latest["id"],))
                prev = con.execute(
                    "SELECT watered_at FROM nfc_watering_log WHERE plant_id=? ORDER BY watered_at DESC, id DESC LIMIT 1",
                    (plant_id,),
                ).fetchone()
                prev_ts = prev["watered_at"] if prev else None
                con.execute(
                    "UPDATE nfc_care_schedule SET last_done_at=? WHERE plant_id=? AND task='Sulama'",
                    (prev_ts, plant_id),
                )
                con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True})
        return True

    m = re.match(r"^/api/nfc/bitki/([a-zA-Z0-9_-]{1,40})/task/(\d+)$", clean_path)
    if m and method == "POST":
        plant_id = m.group(1)
        if not _is_bitki_token_allowed(plant_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Bitki etiketi."})
            return True
        task_id = int(m.group(2))
        ts = _now_iso()
        con = _get_db()
        try:
            con.execute(
                "UPDATE nfc_care_schedule SET last_done_at=? WHERE id=? AND plant_id=?",
                (ts, task_id, plant_id),
            )
            con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True})
        return True

    # ─── NFC TASMA (PATINFC) ROUTES ──────────────────────────────────────────
    if clean_path == "/api/nfc/tasma/legal" and method == "GET":
        handler.send_json(200, _load_tasma_legal())
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})$", clean_path)
    if m and method == "GET":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        count_flag = (query.get("count") or [""])[0] == "1"
        con = _get_db()
        try:
            con.execute("INSERT OR IGNORE INTO nfc_tasma_tags (id, status) VALUES (?, 'unclaimed')", (tag_id,))
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if row["status"] == "active" and count_flag:
                con.execute("UPDATE nfc_tasma_tags SET scan_count = COALESCE(scan_count, 0) + 1 WHERE id=?", (tag_id,))
                con.commit()
                row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            else:
                con.commit()
            payload = _tasma_row_to_public(row)
        finally:
            con.close()
        handler.send_json(200, payload)
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})/activate$", clean_path)
    if m and method == "POST":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        pet_name = _clean_str(body.get("pet_name"), 80)
        owner_name = _clean_str(body.get("owner_name"), 80)
        phone_primary = _clean_str(body.get("phone_primary"), 30)
        pin = _clean_str(body.get("pin"), 10)
        if not pet_name:
            handler.send_json(400, {"error": "Lütfen evcil hayvanınızın adını girin."})
            return True
        if len(owner_name) < 2:
            handler.send_json(400, {"error": "Lütfen adınızı veya hitap bilginizi girin."})
            return True
        if not phone_primary:
            handler.send_json(400, {"error": "Lütfen ana telefon numaranızı girin."})
            return True
        if not re.match(r"^\d{4,6}$", pin):
            handler.send_json(400, {"error": "Yönetim PIN kodu 4 ile 6 rakam arasında olmalıdır."})
            return True
        if not (body.get("consent_kvkk_aydinlatma") and body.get("consent_acik_riza") and body.get("consent_kullanim_kosullari")):
            handler.send_json(400, {"error": "Devam etmek için tüm KVKK ve yasal onaylar zorunludur."})
            return True

        now = _now_iso()
        legal_ver = (_load_tasma_legal().get("version") or "1.0")
        consent_obj = {
            "tag_id": tag_id,
            "action": "activate",
            "legal_version": legal_ver,
            "consented_at": now,
            "kvkk_aydinlatma": True,
            "acik_riza": True,
            "kullanim_kosullari": True,
        }
        photo_url = _sanitize_photo_data_url(body.get("photo_data_url"))

        con = _get_db()
        try:
            con.execute("INSERT OR IGNORE INTO nfc_tasma_tags (id, status) VALUES (?, 'unclaimed')", (tag_id,))
            cur_row = con.execute("SELECT status FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if cur_row and cur_row["status"] == "active":
                handler.send_json(409, {"error": "Bu tasma zaten aktive edilmiş."})
                return True
            con.execute(
                """
                UPDATE nfc_tasma_tags SET
                    status='active',
                    pet_name=?, pet_species=?, pet_breed=?, pet_notes=?, microchip_no=?,
                    photo_path=?, owner_name=?, phone_primary=?, phone_secondary=?,
                    whatsapp_enabled=?, sms_enabled=?, district=?, reward_note=?,
                    lost_mode=0, pin_hash=?, legal_version=?,
                    activated_at=?, updated_at=?, scan_count=0, last_consent_json=?
                WHERE id=?
                """,
                (
                    pet_name,
                    _clean_str(body.get("pet_species") or "kedi", 20),
                    _clean_str(body.get("pet_breed"), 80),
                    _clean_str(body.get("pet_notes"), 600),
                    _clean_str(body.get("microchip_no"), 40),
                    photo_url,
                    owner_name,
                    phone_primary,
                    _clean_str(body.get("phone_secondary"), 30),
                    1 if body.get("whatsapp_enabled", True) else 0,
                    1 if body.get("sms_enabled", True) else 0,
                    _clean_str(body.get("district"), 80),
                    _clean_str(body.get("reward_note"), 200),
                    _hash_pin(pin),
                    legal_ver,
                    now,
                    now,
                    json.dumps(consent_obj, ensure_ascii=False),
                    tag_id,
                ),
            )
            con.commit()
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            pub = _tasma_row_to_public(row)
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "tag": pub})
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})/verify-pin$", clean_path)
    if m and method == "POST":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        ip = _client_ip(handler)
        if not _check_pin_rate_limit(ip, tag_id):
            handler.send_json(429, {"error": "Çok fazla hatalı PIN denemesi. Lütfen 15 dakika sonra tekrar deneyin."})
            return True
        pin = _clean_str(body.get("pin"), 10)
        con = _get_db()
        try:
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if not row or row["status"] != "active":
                handler.send_json(404, {"error": "Tasma henüz aktive edilmemiş."})
                return True
            if not _verify_pin_hash(pin, row["pin_hash"]):
                _record_pin_failure(ip, tag_id)
                handler.send_json(403, {"error": "PIN kodu hatalı."})
                return True
            _clear_pin_failures(ip, tag_id)
            last_consent = json.loads(row["last_consent_json"]) if row["last_consent_json"] else None
            pub = _tasma_row_to_public(row)
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "tag": pub, "last_consent": last_consent})
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})$", clean_path)
    if m and method == "PUT":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        ip = _client_ip(handler)
        if not _check_pin_rate_limit(ip, tag_id):
            handler.send_json(429, {"error": "Çok fazla hatalı PIN denemesi. Lütfen 15 dakika sonra tekrar deneyin."})
            return True
        pin = _clean_str(body.get("pin"), 10)
        con = _get_db()
        try:
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if not row or row["status"] != "active":
                handler.send_json(404, {"error": "Tasma bulunamadı."})
                return True
            if not _verify_pin_hash(pin, row["pin_hash"]):
                _record_pin_failure(ip, tag_id)
                handler.send_json(403, {"error": "PIN kodu hatalı."})
                return True
            _clear_pin_failures(ip, tag_id)

            new_pin = _clean_str(body.get("new_pin"), 10)
            pin_hash = row["pin_hash"]
            if new_pin:
                if not re.match(r"^\d{4,6}$", new_pin):
                    handler.send_json(400, {"error": "Yeni PIN kodu 4 ile 6 rakam arasında olmalıdır."})
                    return True
                pin_hash = _hash_pin(new_pin)

            photo_path = row["photo_path"] or ""
            if body.get("remove_photo"):
                photo_path = ""
            elif body.get("photo_data_url"):
                cleaned_photo = _sanitize_photo_data_url(body.get("photo_data_url"))
                if cleaned_photo:
                    photo_path = cleaned_photo

            con.execute(
                """
                UPDATE nfc_tasma_tags SET
                    lost_mode=?, pet_name=?, pet_species=?, pet_breed=?, microchip_no=?,
                    pet_notes=?, owner_name=?, district=?, phone_primary=?, phone_secondary=?,
                    whatsapp_enabled=?, sms_enabled=?, reward_note=?, photo_path=?,
                    pin_hash=?, updated_at=?
                WHERE id=?
                """,
                (
                    1 if body.get("lost_mode") else 0,
                    _clean_str(body.get("pet_name") or row["pet_name"], 80),
                    _clean_str(body.get("pet_species") or row["pet_species"], 20),
                    _clean_str(body.get("pet_breed") if "pet_breed" in body else row["pet_breed"], 80),
                    _clean_str(body.get("microchip_no") if "microchip_no" in body else row["microchip_no"], 40),
                    _clean_str(body.get("pet_notes") if "pet_notes" in body else row["pet_notes"], 600),
                    _clean_str(body.get("owner_name") or row["owner_name"], 80),
                    _clean_str(body.get("district") if "district" in body else row["district"], 80),
                    _clean_str(body.get("phone_primary") or row["phone_primary"], 30),
                    _clean_str(body.get("phone_secondary") if "phone_secondary" in body else row["phone_secondary"], 30),
                    1 if body.get("whatsapp_enabled", bool(row["whatsapp_enabled"])) else 0,
                    1 if body.get("sms_enabled", bool(row["sms_enabled"])) else 0,
                    _clean_str(body.get("reward_note") if "reward_note" in body else row["reward_note"], 200),
                    photo_path,
                    pin_hash,
                    _now_iso(),
                    tag_id,
                ),
            )
            con.commit()
            updated_row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            pub = _tasma_row_to_public(updated_row)
        finally:
            con.close()
        handler.send_json(200, {"ok": True, "tag": pub})
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})/consent-receipt$", clean_path)
    if m and method == "POST":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        pin = _clean_str(body.get("pin"), 10)
        con = _get_db()
        try:
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if not row or row["status"] != "active" or not _verify_pin_hash(pin, row["pin_hash"]):
                handler.send_json(403, {"error": "PIN kodu hatalı."})
                return True
            receipt = json.loads(row["last_consent_json"]) if row["last_consent_json"] else {
                "tag_id": tag_id,
                "legal_version": row["legal_version"],
                "consented_at": row["activated_at"],
            }
        finally:
            con.close()
        handler.send_json(200, receipt)
        return True

    m = re.match(r"^/api/nfc/tasma/tag/([a-zA-Z0-9_-]{1,40})/erase$", clean_path)
    if m and method == "POST":
        tag_id = m.group(1)
        if not _is_tasma_token_allowed(tag_id):
            handler.send_json(404, {"ok": False, "code": "INVALID_TAG", "error": "Geçersiz veya kayıtlı olmayan NFC Tasma etiketi."})
            return True
        body, err = _read_json_body(handler)
        if err:
            handler.send_json(*err)
            return True
        pin = _clean_str(body.get("pin"), 10)
        con = _get_db()
        try:
            row = con.execute("SELECT * FROM nfc_tasma_tags WHERE id=?", (tag_id,)).fetchone()
            if not row or row["status"] != "active" or not _verify_pin_hash(pin, row["pin_hash"]):
                handler.send_json(403, {"error": "PIN kodu hatalı."})
                return True
            con.execute("DELETE FROM nfc_tasma_tags WHERE id=?", (tag_id,))
            con.commit()
        finally:
            con.close()
        handler.send_json(200, {"ok": True})
        return True

    handler.send_json(404, {"error": "NFC API endpoint bulunamadı."})
    return True
