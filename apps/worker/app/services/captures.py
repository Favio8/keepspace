"""Durable originals independent of the queue database and disposable scratch files."""

import hashlib
import json
import os
import re
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from app.errors import KeepSpaceError
from app.storage import sync_directory
from app.vault import atomic_write_bytes, safe_asset_path


def root(vault: Path) -> Path:
    return safe_asset_path(vault, "_captures")


def archive(vault: Path, recording: Path, metadata: dict) -> Path:
    parent = root(vault)
    parent.mkdir(exist_ok=True, parents=True)
    dest = parent / metadata["capture_id"]
    with TemporaryDirectory(dir=parent, prefix=".incoming-") as name:
        stage = Path(name)
        target = stage / recording.name
        try:
            os.link(recording, target)
        except OSError:
            with recording.open("rb") as src, target.open("xb") as out:
                shutil.copyfileobj(src, out, 1024 * 1024)
                out.flush()
                os.fsync(out.fileno())
            verify(target, metadata["sha256"])
        atomic_write_bytes(
            stage / "capture.json",
            json.dumps(dict(metadata, filename=recording.name), ensure_ascii=False).encode(),
        )
        sync_directory(stage)
        stage.rename(dest)
        sync_directory(parent)
        sync_directory(vault)
    return dest


def verify(path: Path, digest: str) -> None:
    with path.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != digest:
            raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Original recording changed", 409)


def read_capture(vault: Path, capture_id: str) -> tuple[dict, Path]:
    if not re.fullmatch(r"job_[a-f0-9]{12}", capture_id):
        raise KeepSpaceError("ERR_NOT_FOUND", "Unknown capture", 404)
    folder = root(vault) / capture_id
    try:
        if folder.resolve() != folder:
            raise ValueError
        data = json.loads(safe_asset_path(folder, "capture.json").read_bytes())
        if data["capture_id"] != capture_id or not re.fullmatch(r"input\.[a-z0-9]{1,9}", data["filename"]):
            raise ValueError
        path = safe_asset_path(folder, data["filename"])
        if not path.is_file():
            raise ValueError
        for key in ("space_id", "title", "captured_at", "engine", "preset", "sha256"):
            if not isinstance(data[key], str):
                raise ValueError
        return data, path
    except (OSError, ValueError, TypeError, KeyError) as exc:
        raise KeepSpaceError("ERR_NOT_FOUND", "Capture unavailable", 404) from exc


def retire(vault: Path, capture_id: str, published: Path, data_dir: Path) -> None:
    try:
        data, original = read_capture(vault, capture_id)
        if not os.path.samefile(original, published):
            verify(published, data["sha256"])
        staging = data_dir / "recordings" / capture_id / original.name
        if staging.is_file() and staging.resolve() == staging:
            if not os.path.samefile(staging, original):
                verify(staging, data["sha256"])
            staging.unlink()
            try:
                staging.parent.rmdir()
            except OSError:
                pass
        original.unlink()
        (original.parent / "capture.json").unlink()
        original.parent.rmdir()
    except (OSError, KeepSpaceError):
        pass  # Never discard an unverified original.


def adopt_legacy(vault: Path, recording_dir: Path, row: dict | None):
    """Index a previous release's retained input without moving or overwriting it."""
    from datetime import datetime

    capture_id = recording_dir.name
    if not re.fullmatch(r"job_[a-f0-9]{12}", capture_id) or (root(vault) / capture_id).exists():
        return
    if row and row["status"] == "COMPLETED":
        return
    originals = [
        p
        for p in recording_dir.iterdir()
        if re.fullmatch(r"input\.[a-z0-9]{1,9}", p.name) and p.resolve() == p and p.is_file()
    ]
    if len(originals) != 1:
        return
    path = originals[0]
    with path.open("rb") as src:
        digest = hashlib.file_digest(src, "sha256").hexdigest()
    # Do not attach an untracked file to an existing gallery entry by title.
    metadata = {
        "capture_id": capture_id,
        "space_id": "recovered_" + capture_id,
        "sha256": digest,
        "title": (row or {}).get("title") or "Recovered " + capture_id,
        "captured_at": datetime.fromtimestamp(path.stat().st_mtime).astimezone().isoformat(),
        "engine": (row or {}).get("engine") or "mock",
        "preset": (row or {}).get("preset") or "balanced",
        "extract_audio": False,
    }
    archive(vault, path, metadata)
