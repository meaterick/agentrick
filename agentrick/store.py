import json
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager


def uid():
    return uuid.uuid4().hex


class Store:
    def __init__(self, path):
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS records (
                kind TEXT, id TEXT, body TEXT, updated REAL,
                PRIMARY KEY(kind, id)
            );
            CREATE TABLE IF NOT EXISTS events (
                seq INTEGER PRIMARY KEY, session TEXT, run TEXT,
                kind TEXT, body TEXT, stamp REAL
            );
            CREATE INDEX IF NOT EXISTS events_session ON events(session, seq);
        """)

    @contextmanager
    def transaction(self):
        with self.lock, self.db:
            yield

    def put(self, kind, value):
        self.db.execute("""
            INSERT INTO records VALUES (?, ?, ?, ?)
            ON CONFLICT(kind, id) DO UPDATE SET body=excluded.body, updated=excluded.updated
        """, (kind, value["id"], json.dumps(value, ensure_ascii=False), time.time()))

    def get(self, kind, key):
        row = self.db.execute("SELECT body FROM records WHERE kind=? AND id=?", (kind, key)).fetchone()
        if row is None:
            raise ValueError(f"Unknown {kind}: {key}")
        return json.loads(row["body"])

    def list(self, kind):
        return [
            json.loads(row["body"]) for row in self.db.execute(
                "SELECT body FROM records WHERE kind=? ORDER BY updated DESC, id", (kind,)
            )
        ]

    def event(self, session, run, kind, data):
        self.db.execute("INSERT INTO events(session, run, kind, body, stamp) VALUES (?, ?, ?, ?, ?)",
                        (session, run, kind, json.dumps(data, ensure_ascii=False), time.time()))

    def events(self, session, after=0):
        rows = self.db.execute("""
            SELECT seq, run, kind, body, stamp FROM events
            WHERE session=? AND seq>? ORDER BY seq LIMIT 500
        """, (session, after))
        return [dict(row, body=json.loads(row["body"])) for row in rows]

    def close(self):
        with self.lock:
            self.db.close()
