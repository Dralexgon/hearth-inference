"""Every request llama-swap answered, kept in SQLite: llama-swap only remembers them in memory,
so a restart (a rebuild, a config change) used to wipe the Last requests list.

One row per finished request: llama-swap's activity entry (model, status, tokens, speed,
duration) and its capture (request and response headers and bodies), when it kept one.
"""

import base64
import json
import os
import sqlite3
import threading
from pathlib import Path

DEFAULT_DB = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "models-monitor/requests.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
    key               INTEGER PRIMARY KEY,
    time              REAL NOT NULL,     -- when llama-swap got it (unix time)
    swap_id           INTEGER,           -- llama-swap's id: starts again at 1 when it restarts
    model             TEXT,
    path              TEXT,              -- /v1/chat/completions, /v1/images/generations...
    src               TEXT,              -- the IP it came from
    who               TEXT,              -- the app, from the User-Agent
    user_agent        TEXT,
    status            INTEGER,
    duration_ms       INTEGER,
    input_tokens      INTEGER,
    output_tokens     INTEGER,
    cache_tokens      INTEGER,
    draft_tokens      INTEGER,
    draft_acc_tokens  INTEGER,
    tokens_per_second REAL,
    prompt_per_second REAL,
    content_type      TEXT,              -- of the response
    req_headers       TEXT,              -- JSON (llama-swap hides Authorization)
    req_body          BLOB,
    resp_headers      TEXT,              -- JSON
    resp_body         BLOB,
    has_capture       INTEGER NOT NULL,  -- 0: llama-swap kept no capture (too big, or capture off)
    activity          TEXT NOT NULL,     -- llama-swap's whole activity entry, JSON
    UNIQUE (swap_id, time, model)
);
CREATE INDEX IF NOT EXISTS requests_time ON requests (time);
CREATE INDEX IF NOT EXISTS requests_model ON requests (model, time);
"""

TOKENS = ("input_tokens", "output_tokens", "cache_tokens", "draft_tokens", "draft_acc_tokens",
          "tokens_per_second", "prompt_per_second")
LIST_COLUMNS = ("key", "time", "swap_id", "model", "path", "who", "status", "duration_ms") + TOKENS


def _b64(value):
    if not value:
        return None
    try:
        return base64.b64decode(value)
    except ValueError:
        return value.encode()


class History:
    def __init__(self, path=DEFAULT_DB):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.path.parent, 0o700)  # the prompts and answers are in there (and in -wal)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        with self.lock, self.db:
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.executescript(SCHEMA)
        os.chmod(self.path, 0o600)

    def has(self, a, time):
        with self.lock:
            return self.db.execute("SELECT 1 FROM requests WHERE swap_id IS ? AND time = ? AND model IS ?",
                                   (a.get("id"), time, a.get("model"))).fetchone() is not None

    def add(self, a, time, who, capture):
        """a: llama-swap's activity entry; capture: its /api/captures/<id> answer, or None."""
        tokens = a.get("tokens") or {}
        c = capture or {}
        headers = c.get("req_headers") or {}
        row = {
            "time": time, "swap_id": a.get("id"), "model": a.get("model"), "path": a.get("req_path"),
            "src": str(a.get("src") or "").removeprefix("ip:") or None, "who": who,
            "user_agent": headers.get("User-Agent"), "status": a.get("resp_status_code"),
            "duration_ms": a.get("duration_ms"), **{k: tokens.get(k) for k in TOKENS},
            "content_type": a.get("resp_content_type"),
            "req_headers": json.dumps(headers) if capture else None, "req_body": _b64(c.get("req_body")),
            "resp_headers": json.dumps(c.get("resp_headers")) if capture else None,
            "resp_body": _b64(c.get("resp_body")), "has_capture": int(capture is not None),
            "activity": json.dumps(a),
        }
        cols = ", ".join(row)
        with self.lock, self.db:
            self.db.execute(f"INSERT OR IGNORE INTO requests ({cols}) VALUES ({', '.join('?' * len(row))})",
                            list(row.values()))

    def recent(self, limit=40):
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(LIST_COLUMNS)}, has_capture FROM requests "
                                   "ORDER BY time DESC, swap_id DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]

    def count(self):
        with self.lock:
            return self.db.execute("SELECT count(*) FROM requests").fetchone()[0]

    def get(self, key):
        """One request in full, bodies as text (JSON pretty-printed when it is JSON)."""
        with self.lock:
            r = self.db.execute("SELECT * FROM requests WHERE key = ?", (key,)).fetchone()
        if r is None:
            return None
        out = dict(r)
        for k in ("req_headers", "resp_headers", "activity"):
            out[k] = json.loads(out[k]) if out[k] else None
        for k in ("req_body", "resp_body"):
            out[k] = _text(out[k])
        return out


def _text(body, limit=2_000_000):
    if body is None:
        return None
    text = body.decode("utf-8", "replace")
    try:
        text = json.dumps(json.loads(text), indent=2, ensure_ascii=False)
    except ValueError:
        pass  # a stream (data: ... lines) or plain text: as it is
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"
