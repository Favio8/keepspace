"""Lightweight SQLite store for volatile upload sessions and job states ONLY.

Spaces, albums, pins, and covers are NEVER persisted here — vault/*/manifest.json
is the Single Source of Truth (AC-01). Deleting keepspace.db is always safe.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any

_ACTIVE_JOB = "status IN ('QUEUED', 'EXTRACTING', 'SFM', 'TRAINING', 'EXPORTING')"
_ACTIVE_STATUSES = frozenset({"QUEUED", "EXTRACTING", "SFM", "TRAINING", "EXPORTING"})


def utc_iso_now() -> str:
    """Return local timezone-aware ISO-8601 timestamp (seconds precision)."""
    return datetime.now().astimezone().isoformat(timespec="seconds")


class WorkerDB:
    """Thread-safe SQLite repository with a persistent locked connection (AC-01 safe)."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        self._initialized = False
        self._conn: sqlite3.Connection | None = None
        self._conn_id: tuple[int, int] | None = None
        self._schema_id: tuple[int, int] | None = None

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def close(self) -> None:
        """Close the persistent SQLite connection cleanly."""
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None
                self._conn_id = None

    def _open_connection(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        # Keep AC-01 a single-file deletion even after opening a legacy WAL database.
        conn.execute("PRAGMA journal_mode=DELETE").fetchone()
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _get_conn(self) -> sqlite3.Connection:
        """Return a live persistent connection, reopening cleanly if db_path was replaced."""
        try:
            st = self.db_path.stat()
            current_id: tuple[int, int] | None = (st.st_dev, st.st_ino)
        except OSError:
            current_id = None

        if (
            self._conn is not None
            and self._initialized
            and current_id is not None
            and current_id == self._conn_id
            and current_id == self._schema_id
        ):
            return self._conn

        if self._conn is not None:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass
            self._conn = None
            self._conn_id = None

        if not self._initialized or current_id is None or current_id != self._schema_id:
            self.init_db()

        conn = self._open_connection()
        st = self.db_path.stat()
        self._conn = conn
        self._conn_id = (st.st_dev, st.st_ino)
        return conn

    def _release_if_idle(self, conn: sqlite3.Connection) -> None:
        """Keep the persistent connection open during active uploads/jobs, release when idle (Windows AC-01)."""
        try:
            has_active_job = conn.execute(
                f"SELECT 1 FROM jobs WHERE {_ACTIVE_JOB} LIMIT 1"
            ).fetchone() is not None
            if has_active_job:
                return
            has_active_upload = conn.execute(
                "SELECT 1 FROM uploads WHERE status = 'uploading' AND expires_at > ? LIMIT 1",
                (utc_iso_now(),),
            ).fetchone() is not None
            if not has_active_upload:
                self.close()
        except sqlite3.Error:
            self.close()

    def init_db(self) -> None:
        """Create volatile uploads and jobs tables if absent."""
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None
                self._conn_id = None
            with closing(self._open_connection()) as conn:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS uploads (
                        upload_id TEXT PRIMARY KEY,
                        status TEXT NOT NULL,
                        filename TEXT NOT NULL,
                        total_size INTEGER NOT NULL,
                        chunk_size INTEGER NOT NULL,
                        total_chunks INTEGER NOT NULL,
                        expected_sha256 TEXT,
                        title TEXT NOT NULL,
                        captured_at TEXT NOT NULL,
                        location_json TEXT,
                        include_embedded_location INTEGER NOT NULL DEFAULT 1,
                        extract_audio INTEGER NOT NULL DEFAULT 1,
                        preset TEXT NOT NULL,
                        engine TEXT NOT NULL,
                        duration_sec REAL,
                        received_chunks_json TEXT NOT NULL DEFAULT '[]',
                        warnings_json TEXT NOT NULL DEFAULT '[]',
                        expires_at TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS upload_results (
                        upload_id TEXT PRIMARY KEY,
                        job_id TEXT NOT NULL,
                        space_id TEXT NOT NULL,
                        sha256 TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS jobs (
                        job_id TEXT PRIMARY KEY,
                        space_id TEXT NOT NULL,
                        title TEXT NOT NULL,
                        engine TEXT NOT NULL,
                        preset TEXT NOT NULL,
                        status TEXT NOT NULL,
                        stage_label TEXT NOT NULL,
                        progress REAL NOT NULL DEFAULT 0.0,
                        stage_progress REAL NOT NULL DEFAULT 0.0,
                        eta_sec INTEGER,
                        error_code TEXT,
                        error_message TEXT,
                        log_tail_json TEXT NOT NULL DEFAULT '[]',
                        params_json TEXT NOT NULL DEFAULT '{}',
                        is_reconstruct INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );

                    CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
                    CREATE INDEX IF NOT EXISTS idx_jobs_space ON jobs(space_id, status);
                    """
                )
                # Preserve the previous location policy for sessions already in flight.
                columns = {row["name"] for row in conn.execute("PRAGMA table_info(uploads)")}
                if "include_embedded_location" not in columns:
                    conn.execute("ALTER TABLE uploads ADD COLUMN include_embedded_location INTEGER NOT NULL DEFAULT 1")
                conn.commit()
            st = self.db_path.stat()
            self._schema_id = (st.st_dev, st.st_ino)
            self._initialized = True

    # ------------------------------------------------------------------
    # Uploads CRUD
    # ------------------------------------------------------------------

    def create_upload(self, record: dict[str, Any]) -> None:
        now = utc_iso_now()
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    """
                    INSERT INTO uploads (
                        upload_id, status, filename, total_size, chunk_size, total_chunks,
                        expected_sha256, title, captured_at, location_json, include_embedded_location, extract_audio,
                        preset, engine, duration_sec, received_chunks_json, warnings_json,
                        expires_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record["upload_id"],
                        record["status"],
                        record["filename"],
                        record["total_size"],
                        record["chunk_size"],
                        record["total_chunks"],
                        record.get("expected_sha256"),
                        record["title"],
                        record["captured_at"],
                        json.dumps(record["location"], ensure_ascii=False)
                        if record.get("location") is not None
                        else None,
                        int(record.get("include_embedded_location", True)),
                        1 if record.get("extract_audio", True) else 0,
                        record["preset"],
                        record["engine"],
                        record.get("duration_sec"),
                        json.dumps(record.get("received_chunks", [])),
                        json.dumps(record.get("warnings", [])),
                        record["expires_at"],
                        now,
                        now,
                    ),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                self._release_if_idle(conn)
                raise
            if record["status"] != "uploading":
                self._release_if_idle(conn)

    def get_upload(self, upload_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn()
            try:
                row = conn.execute(
                    "SELECT * FROM uploads WHERE upload_id = ?", (upload_id,)
                ).fetchone()
            finally:
                self._release_if_idle(conn)
        if row is None:
            return None
        return self._row_to_upload(row)

    def update_upload_chunks(self, upload_id: str, received_chunks: list[int]) -> None:
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    "UPDATE uploads SET received_chunks_json = ?, updated_at = ? WHERE upload_id = ?",
                    (json.dumps(sorted(set(received_chunks))), utc_iso_now(), upload_id),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                self._release_if_idle(conn)
                raise

    def update_upload_status(self, upload_id: str, status: str) -> None:
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    "UPDATE uploads SET status = ?, updated_at = ? WHERE upload_id = ?",
                    (status, utc_iso_now(), upload_id),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                self._release_if_idle(conn)
                raise
            if status != "uploading":
                self._release_if_idle(conn)

    def list_uploads(self, status: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn()
            try:
                if status:
                    rows = conn.execute(
                        "SELECT * FROM uploads WHERE status = ?", (status,)
                    ).fetchall()
                else:
                    rows = conn.execute("SELECT * FROM uploads").fetchall()
            finally:
                self._release_if_idle(conn)
        return [self._row_to_upload(row) for row in rows]

    @staticmethod
    def _row_to_upload(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "upload_id": row["upload_id"],
            "status": row["status"],
            "filename": row["filename"],
            "total_size": row["total_size"],
            "chunk_size": row["chunk_size"],
            "total_chunks": row["total_chunks"],
            "expected_sha256": row["expected_sha256"],
            "title": row["title"],
            "captured_at": row["captured_at"],
            "location": json.loads(row["location_json"]) if row["location_json"] else None,
            "include_embedded_location": bool(row["include_embedded_location"]),
            "extract_audio": bool(row["extract_audio"]),
            "preset": row["preset"],
            "engine": row["engine"],
            "duration_sec": row["duration_sec"],
            "received_chunks": json.loads(row["received_chunks_json"]),
            "warnings": json.loads(row["warnings_json"]),
            "expires_at": row["expires_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    # ------------------------------------------------------------------
    # Jobs CRUD
    # ------------------------------------------------------------------

    def get_upload_result(self, upload_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn()
            try:
                row = conn.execute(
                    "SELECT * FROM upload_results WHERE upload_id = ?", (upload_id,)
                ).fetchone()
            finally:
                self._release_if_idle(conn)
        return dict(row) if row else None

    def create_job(
        self, record: dict[str, Any], *, upload_id: str | None = None, sha256: str | None = None
    ) -> dict[str, Any]:
        now = utc_iso_now()
        status = record.get("status", "QUEUED")
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    """
                    INSERT INTO jobs (
                        job_id, space_id, title, engine, preset, status, stage_label,
                        progress, stage_progress, eta_sec, error_code, error_message,
                        log_tail_json, params_json, is_reconstruct, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record["job_id"],
                        record["space_id"],
                        record["title"],
                        record["engine"],
                        record["preset"],
                        status,
                        record.get("stage_label", "等待队列中"),
                        float(record.get("progress", 0.0)),
                        float(record.get("stage_progress", 0.0)),
                        record.get("eta_sec"),
                        record.get("error_code"),
                        record.get("error_message"),
                        json.dumps(record.get("log_tail", []), ensure_ascii=False),
                        json.dumps(record.get("params", {}), ensure_ascii=False),
                        1 if record.get("is_reconstruct", False) else 0,
                        now,
                        now,
                    ),
                )
                if upload_id is not None:
                    # A job and its replayable completion receipt must commit together.
                    conn.execute(
                        "INSERT INTO upload_results VALUES (?, ?, ?, ?)",
                        (upload_id, record["job_id"], record["space_id"], sha256),
                    )
                    changed = conn.execute(
                        "UPDATE uploads SET status = 'completed', updated_at = ? "
                        "WHERE upload_id = ? AND status = 'uploading'", (now, upload_id)
                    )
                    if changed.rowcount != 1:
                        raise ValueError("Upload is no longer active")
                conn.commit()
            except Exception:
                conn.rollback()
                self._release_if_idle(conn)
                raise
            row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (record["job_id"],)).fetchone()
            if status not in _ACTIVE_STATUSES:
                self._release_if_idle(conn)
        assert row is not None
        return self._row_to_job(row)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn()
            try:
                row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
            finally:
                self._release_if_idle(conn)
        if row is None:
            return None
        return self._row_to_job(row)

    def list_jobs(self, status: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        clamped_limit = max(1, min(200, limit))
        with self._lock:
            conn = self._get_conn()
            try:
                if status:
                    rows = conn.execute(
                        "SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                        (status.upper(), clamped_limit),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?",
                        (clamped_limit,),
                    ).fetchall()
            finally:
                self._release_if_idle(conn)
        return [self._row_to_job(row) for row in rows]

    def has_active_job(self, space_id: str) -> bool:
        with self._lock:
            conn = self._get_conn()
            found = False
            try:
                found = conn.execute(
                    f"SELECT 1 FROM jobs WHERE space_id = ? AND {_ACTIVE_JOB} LIMIT 1", (space_id,)
                ).fetchone() is not None
                return found
            finally:
                if not found:
                    self._release_if_idle(conn)

    def active_spaces(self) -> set[str]:
        with self._lock:
            conn = self._get_conn()
            try:
                return {r[0] for r in conn.execute(f"SELECT DISTINCT space_id FROM jobs WHERE {_ACTIVE_JOB}")}
            finally:
                self._release_if_idle(conn)

    def publication_candidates(self) -> set[str]:
        """An earlier version could record FAILED after the manifest was committed."""
        with self._lock:
            conn = self._get_conn()
            try:
                return {row[0] for row in conn.execute(
                    f"SELECT DISTINCT space_id FROM jobs WHERE {_ACTIVE_JOB} OR status='FAILED'"
                )}
            finally:
                self._release_if_idle(conn)

    def reconcile_publication(self, job_id: str, space_id: str, label: str) -> None:
        """The durable commit can precede the last status write by a process crash."""
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    f"UPDATE jobs SET status='COMPLETED', stage_label=?, progress=100, stage_progress=100, "
                    f"eta_sec=0, error_code=NULL, error_message=NULL, updated_at=? "
                    f"WHERE job_id=? AND space_id=? AND ({_ACTIVE_JOB} OR status='FAILED')",
                    (label, utc_iso_now(), job_id, space_id),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                self._release_if_idle(conn)

    def fail_interrupted_jobs(self, label: str) -> int:
        with self._lock:
            conn = self._get_conn()
            try:
                result = conn.execute(
                    "UPDATE jobs SET status='FAILED', stage_label=?, eta_sec=NULL, "
                    "error_code='ERR_RECONSTRUCTION_FAILED', "
                    "error_message='Worker restarted while job was in progress', "
                    f"updated_at=? WHERE {_ACTIVE_JOB}", (label, utc_iso_now()),
                )
                conn.commit()
                count = result.rowcount
            except Exception:
                conn.rollback()
                raise
            finally:
                self._release_if_idle(conn)
            return count

    def update_job(
        self, job_id: str, *, return_row: bool = False, **fields: Any
    ) -> dict[str, Any] | None:
        """Update an active job, optionally returning its state on the same connection."""
        allowed = {
            "status",
            "stage_label",
            "progress",
            "stage_progress",
            "eta_sec",
            "error_code",
            "error_message",
            "log_tail",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, value in fields.items():
            if key not in allowed:
                continue
            if key == "log_tail":
                assignments.append("log_tail_json = ?")
                values.append(json.dumps(list(value)[-30:], ensure_ascii=False))
            else:
                assignments.append(f"{key} = ?")
                values.append(value)

        if not assignments:
            return self.get_job(job_id) if return_row else None

        assignments.append("updated_at = ?")
        values.append(utc_iso_now())
        values.append(job_id)

        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute(
                    f"UPDATE jobs SET {', '.join(assignments)} WHERE job_id = ? "
                    f"AND {_ACTIVE_JOB}",
                    tuple(values),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                self._release_if_idle(conn)
                raise
            if return_row:
                row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
                out = self._row_to_job(row) if row else None
            else:
                out = None
            if fields.get("status") in {"COMPLETED", "FAILED", "CANCELLED"}:
                self._release_if_idle(conn)
            return out

    @staticmethod
    def _row_to_job(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "job_id": row["job_id"],
            "space_id": row["space_id"],
            "title": row["title"],
            "engine": row["engine"],
            "preset": row["preset"],
            "status": row["status"],
            "stage_label": row["stage_label"],
            "progress": round(float(row["progress"]), 2),
            "stage_progress": round(float(row["stage_progress"]), 2),
            "eta_sec": row["eta_sec"],
            "error_code": row["error_code"],
            "error_message": row["error_message"],
            "log_tail": json.loads(row["log_tail_json"]),
            "params": json.loads(row["params_json"]),
            "is_reconstruct": bool(row["is_reconstruct"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }
