"""Durable originals independent of the queue database and disposable scratch files."""

import hashlib
import json
import os
import re
import secrets
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from app.errors import KeepSpaceError
from app.schemas import SpaceManifest
from app.storage import replace_file, retry_locked, sync_directory
from app.vault import atomic_write_bytes, atomic_write_manifest, safe_asset_path


def root(vault: Path) -> Path:
    return safe_asset_path(vault, "_captures")


def archive(vault: Path, recording: Path, metadata: dict) -> Path:
    parent = root(vault)
    parent.mkdir(exist_ok=True, parents=True)
    if not re.fullmatch(r"job_[a-f0-9]{12}", metadata["capture_id"]):
        raise KeepSpaceError("ERR_STORAGE", "Invalid capture identity", 409)
    dest = parent / metadata["capture_id"]
    ext = recording.suffix.lower()
    name_on_disk = "input" + (ext if re.fullmatch(r"\.[a-z0-9]{1,9}", ext) else ".mp4")
    with TemporaryDirectory(dir=parent, prefix=".incoming-") as name:
        stage = Path(name)
        target = stage / name_on_disk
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
            json.dumps(dict(metadata, filename=name_on_disk), ensure_ascii=False).encode(),
        )
        sync_directory(stage)
        retry_locked(lambda: stage.rename(dest))
        sync_directory(parent)
        sync_directory(vault)
    return dest


def verify(path: Path, digest: str) -> None:
    with path.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != digest:
            raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Original recording changed", 409)


def resolve_original(space: Path, manifest: SpaceManifest) -> Path:
    """Resolve the original under the space lock. Repair from a verified retained copy."""
    relative = manifest.assets.raw_video
    raw = safe_asset_path(space, relative) if relative else None
    mismatch = None
    if raw and raw.is_file():
        try:
            if manifest.raw_sha256:
                verify(raw, manifest.raw_sha256)
            return raw
        except KeepSpaceError as exc:
            mismatch = exc
    try:
        data, retained = read_capture(space.parent, manifest.capture_id or "")
    except KeepSpaceError:
        if mismatch:
            raise mismatch
        raise KeepSpaceError("ERR_NO_RAW_VIDEO", "No archived original is available", 400) from None
    if data["space_id"] != manifest.id or (manifest.raw_sha256 and data["sha256"] != manifest.raw_sha256):
        raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Retained original belongs to another capture", 409)
    verify(retained, data["sha256"])
    if raw is None or mismatch:
        # Keep the unrecognized bytes; never silently destroy a user replacement.
        relative = f"raw/recovered-{secrets.token_hex(6)}{retained.suffix}"
        raw = safe_asset_path(space, relative)
    raw.parent.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(dir=raw.parent, prefix=".repair-") as tmp:
        copy = Path(tmp) / "verified"
        shutil.copyfile(retained, copy)
        verify(copy, data["sha256"])
        with copy.open("r+b") as out:
            os.fsync(out.fileno())
        replace_file(copy, raw)
        sync_directory(raw.parent)
    if manifest.assets.raw_video != relative or not manifest.raw_sha256:
        manifest.assets.raw_video = relative
        manifest.raw_sha256 = data["sha256"]
        manifest.revision += 1
        atomic_write_manifest(space, manifest)
    return raw


def retain_before_delete(space: Path, manifest: SpaceManifest) -> None:
    """No gallery removal until a recoverable copy exists independently of the space."""
    raw = safe_asset_path(space, manifest.assets.raw_video) if manifest.assets.raw_video else None
    raw_dir = safe_asset_path(space, "raw")
    if raw_dir.is_dir() and any(p != raw for p in raw_dir.iterdir()):
        raise KeepSpaceError("ERR_STORAGE", "原片目录还有其他文件，请先独立备份并移出后再删除空间", 409)
    if not raw or not raw.is_file():
        if manifest.assets.raw_video or manifest.capture_id:
            resolve_original(space, manifest)
        return
    with raw.open("rb") as src:
        digest = hashlib.file_digest(src, "sha256").hexdigest()
    if manifest.raw_sha256 and digest != manifest.raw_sha256:
        raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "原片已改变，请先单独备份", 409)
    cid = manifest.capture_id or "job_" + secrets.token_hex(6)
    if (root(space.parent) / cid).exists():
        info, src = read_capture(space.parent, cid)
        if info["space_id"] != manifest.id or info["sha256"] != digest:
            raise KeepSpaceError("ERR_STORAGE", "Retained recording has a different identity", 409)
        verify(src, digest)
        return
    archive(
        space.parent,
        raw,
        {
            "capture_id": cid,
            "space_id": manifest.id,
            "sha256": digest,
            "title": manifest.title,
            "captured_at": manifest.captured_at,
            "location": manifest.location.model_dump() if manifest.location else None,
            "engine": manifest.reconstruction.engine,
            "preset": manifest.reconstruction.preset,
            "extract_audio": bool(manifest.assets.ambient_audio),
        },
    )
    if not manifest.capture_id:
        manifest.capture_id = cid
        manifest.raw_sha256 = digest
        manifest.revision += 1
        atomic_write_manifest(space, manifest)


def purge_retained(vault: Path, capture_id: str, sid: str, data_dir: Path, digest: str | None = None) -> None:
    """Destructive path is explicit. Only the matching original and receipt may be removed."""
    if not re.fullmatch(r"job_[a-f0-9]{12}", capture_id):
        raise KeepSpaceError("ERR_STORAGE", "Invalid capture identity", 409)
    folder = root(vault) / capture_id
    original = None
    if folder.exists():
        data, original = read_capture(vault, capture_id)
        if data["space_id"] != sid or (digest and digest != data["sha256"]):
            raise KeepSpaceError("ERR_STORAGE", "Capture identity mismatch", 409)
        digest = data["sha256"]
        verify(original, digest)
        if set(folder.iterdir()) != {original, folder / "capture.json"}:
            raise KeepSpaceError("ERR_STORAGE", "Unexpected files in retained capture", 409)
    staging = data_dir / "recordings" / capture_id
    if staging.exists():
        if staging.resolve() != staging or not digest:
            raise KeepSpaceError("ERR_STORAGE", "Cannot verify staging folder", 409)
        files = list(staging.iterdir())
        for path in files:
            if not re.fullmatch(r"input\.[a-z0-9]{1,9}", path.name) or path.resolve() != path:
                raise KeepSpaceError("ERR_STORAGE", "Unexpected staging file", 409)
            verify(path, digest)
        for path in files:
            path.unlink()
        staging.rmdir()
    if original:
        original.unlink()
        (folder / "capture.json").unlink()
        folder.rmdir()
        sync_directory(folder.parent)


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
        verify(published, data["sha256"])
        staging = data_dir / "recordings" / capture_id / original.name
        if staging.is_file() and staging.resolve() == staging:
            if not os.path.samefile(staging, published):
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
