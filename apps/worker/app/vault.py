"""Vault-First archive storage service.

vault/{space_id}/manifest.json is the Single Source of Truth for all spaces.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import secrets
import shutil
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from app.errors import KeepSpaceError
from app.storage import OWNER, owned, replace_file, retry_locked, storage_lock, sync_directory
from app.media import generate_demo_ambient_audio, generate_warm_cover, write_fallback_ply
from app.schemas import (
    AttachmentUploadResponse,
    SpaceDetail,
    SpaceManifest,
    SpaceSummary,
    SpaceUrls,
)

logger = logging.getLogger("keepspace.vault")

SPACE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
ALLOWED_ATTACHMENT_EXTS: dict[str, str] = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024  # 20 MiB


def generate_space_id(title: str, captured_at: str) -> str:
    """Generate a compliant space ID: YYYY-MM_{slug}_{short6}."""
    ym = _extract_year_month(captured_at)
    ascii_slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    ascii_slug = (ascii_slug[:32].strip("-")) if ascii_slug else "space"
    return f"{ym}_{ascii_slug or 'space'}_{secrets.token_hex(3)}"


def _extract_year_month(captured_at: str) -> str:
    try:
        dt = datetime.fromisoformat(captured_at.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m")
    except ValueError:
        return datetime.now().strftime("%Y-%m")


def _sort_key_captured_at(manifest: SpaceManifest) -> float:
    try:
        dt = datetime.fromisoformat(manifest.captured_at.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except (ValueError, OSError, OverflowError):
        return 0.0


def atomic_write_bytes(target: Path, data: bytes) -> None:
    """Atomically write bytes via sibling .tmp file + fsync + os.replace."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(f"{target.name}.{secrets.token_hex(4)}.tmp")
    try:
        with open(tmp_path, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        replace_file(tmp_path, target)
        # Once replaced, a failure to sync the parent cannot roll back the visible file.
        try:
            sync_directory(target.parent)
        except OSError as exc:
            logger.warning("Directory sync failed for %s: %s", target.parent, exc)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def safe_asset_path(space_dir: Path, rel_path: str) -> Path:
    parts = rel_path.replace("\\", "/").split("/")
    if any(not p or p.startswith(".") or p.endswith((" ", ".")) or ":" in p or "\x00" in p
           for p in parts):
        raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Invalid vault file path", 422)
    root = space_dir.resolve()
    target = root.joinpath(*parts).resolve()
    if not target.is_relative_to(root):
        raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Path traversal rejected", 422)
    return target


def load_manifest(space_dir: Path) -> SpaceManifest:
    path = safe_asset_path(space_dir, "manifest.json")
    manifest = SpaceManifest.model_validate_json(path.read_bytes())
    if manifest.id != space_dir.name:
        raise ValueError("Manifest ID does not match its directory")
    for asset in manifest.assets.model_dump().values():
        if asset is not None:
            safe_asset_path(space_dir, asset)
    return manifest


def atomic_write_manifest(space_dir: Path, manifest: SpaceManifest) -> Path:
    """Atomically write manifest.json inside space_dir."""
    manifest_path = space_dir / "manifest.json"
    validated = SpaceManifest.model_validate(manifest.model_dump(mode="json"))
    payload = json.dumps(validated.model_dump(mode="json"), ensure_ascii=False, indent=2) + "\n"
    atomic_write_bytes(manifest_path, payload.encode("utf-8"))
    return manifest_path


@dataclass(frozen=True)
class _CachedSpace:
    mtime_ns: int
    size: int
    ino: int
    manifest: SpaceManifest
    has_raw_video: bool
    snapshot_id: str


def snapshot_id(manifest: SpaceManifest) -> str:
    """Content identity survives DB rebuilds, and detects divergent backups at equal revisions."""
    return hashlib.sha256(manifest.model_dump_json(exclude={"pin_receipts"}).encode()).hexdigest()


class VaultService:
    """Vault-First manager reading and writing spaces directly under vault/."""

    def __init__(
        self, vault_dir: Path, samples_dir: Path, ffmpeg_path: str = "ffmpeg", demo_dir: Path | None = None,
    ) -> None:
        self.demo_dir = demo_dir.resolve() if demo_dir else None
        self.vault_dir = vault_dir.resolve()
        self.samples_dir = samples_dir.resolve()
        self.ffmpeg_path = ffmpeg_path
        self._cache_lock = threading.Lock()
        self._cache: dict[str, _CachedSpace] = {}
        self.recovery_folders: set[str] = set()

    def retain_for_review(self, path: Path) -> None:
        logger.warning("Retaining unrecognized files for manual review: %s", path)
        with self._cache_lock:
            self.recovery_folders.add(f"{path.parent.name}/{path.name}")

    def validate_space_id(self, space_id: str) -> str:
        if (
            not space_id
            or space_id.startswith(".")
            or space_id.startswith("_")
            or "/" in space_id
            or "\\" in space_id
            or ".." in space_id
            or "\x00" in space_id
            or space_id.endswith(".")
            or not SPACE_ID_RE.fullmatch(space_id)
        ):
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Invalid space identifier: {space_id!r}",
                status_code=422,
            )
        return space_id

    def resolve_space_dir(self, space_id: str, *, must_exist: bool = True) -> Path:
        safe_id = self.validate_space_id(space_id)
        space_dir = (self.vault_dir / safe_id).resolve()
        if space_dir != self.vault_dir / safe_id:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message="Path traversal rejected",
                status_code=422,
            )
        if must_exist and not (space_dir / "manifest.json").is_file():
            raise KeepSpaceError(
                code="ERR_NOT_FOUND",
                message=f"Space '{safe_id}' not found",
                status_code=404,
            )
        return space_dir

    def resolve_vault_file(self, space_id: str, rel_path: str) -> Path:
        """Safely resolve a file inside vault/{space_id}/ blocking all path traversal."""
        space_dir = self.resolve_space_dir(space_id)
        target = safe_asset_path(space_dir, rel_path)
        if not target.is_file():
            raise KeepSpaceError(
                code="ERR_NOT_FOUND",
                message=f"Vault file not found: {space_id}/{rel_path}",
                status_code=404,
            )
        return target

    def read_manifest(self, space_id: str) -> SpaceManifest:
        space_dir = self.resolve_space_dir(space_id, must_exist=True)
        try:
            return load_manifest(space_dir)
        except Exception as exc:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Corrupted manifest for space '{space_id}': {exc}",
                status_code=422,
            ) from exc

    def write_manifest(self, manifest: SpaceManifest) -> Path:
        space_dir = self.resolve_space_dir(manifest.id, must_exist=False)
        space_dir.mkdir(parents=True, exist_ok=True)
        return atomic_write_manifest(space_dir, manifest)

    def sweep_temporary_directories(self) -> None:
        try:
            entries = list(self.vault_dir.iterdir()) if self.vault_dir.is_dir() else []
        except OSError as exc:
            logger.warning("Cannot scan temporary vault directories: %s", exc)
            return
        for entry in entries:
            if entry.name.startswith((".deleting-", ".export-")):
                try:
                    if entry.is_dir() and entry.resolve() == entry:
                        if entry.name.startswith(".deleting-") and owned(entry, "delete"):
                            shutil.rmtree(entry)
                        elif not any(entry.iterdir()):
                            entry.rmdir()
                        else:
                            self.retain_for_review(entry)
                except (OSError, RuntimeError) as exc:
                    logger.warning("Deferred cleanup of %s: %s", entry, exc)

    def delete_space(self, space_id: str) -> None:
        """Caller holds the space lock from the busy check through removal."""
        space_dir = self.resolve_space_dir(space_id)
        tombstone = self.vault_dir / f".deleting-{space_id}-{secrets.token_hex(6)}"
        if (space_dir / OWNER).exists():
            raise KeepSpaceError("ERR_SPACE_BUSY", "Unexpected ownership marker in archive", 409)
        try:
            retry_locked(lambda: space_dir.rename(tombstone))
        except OSError as exc:
            if isinstance(exc, PermissionError):
                raise KeepSpaceError("ERR_SPACE_BUSY", "Space is in use, retry shortly", 409) from exc
            raise
        try:
            # A crash before this marker leaves the entire hidden folder for review.
            atomic_write_bytes(tombstone / OWNER, f"delete:{tombstone.name}".encode("ascii"))
            retry_locked(lambda: shutil.rmtree(tombstone))
        except OSError as exc:
            logger.warning("Space deleted, deferring cleanup of %s: %s", tombstone, exc)

    def _scan_spaces(self) -> list[_CachedSpace]:
        """Refresh the snapshot from disk, retaining no deleted or invalid entries."""
        if not self.vault_dir.is_dir():
            with self._cache_lock:
                self._cache = {}
            return []
        with self._cache_lock:
            previous = dict(self._cache)
        current: dict[str, _CachedSpace] = {}
        with os.scandir(self.vault_dir) as entries:
            for entry in entries:
                if entry.name.startswith((".", "_")):
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    safe_id = self.validate_space_id(entry.name)
                    folder = self.vault_dir / safe_id
                    manifest_path = folder / "manifest.json"
                    if manifest_path.is_symlink():
                        manifest_path = safe_asset_path(folder, "manifest.json")
                    stat = manifest_path.stat()
                    cached = previous.get(safe_id)
                    if (
                        cached
                        and cached.mtime_ns == stat.st_mtime_ns
                        and cached.size == stat.st_size
                        and cached.ino == stat.st_ino
                        and cached.has_raw_video == self._has_raw_video(folder, cached.manifest)
                    ):
                        current[safe_id] = cached
                        continue
                    manifest = load_manifest(folder)
                    current[safe_id] = _CachedSpace(
                        stat.st_mtime_ns,
                        stat.st_size,
                        stat.st_ino,
                        manifest,
                        self._has_raw_video(folder, manifest),
                        snapshot_id(manifest),
                    )
                except FileNotFoundError:
                    continue
                except (KeepSpaceError, ValueError, OSError, RuntimeError) as exc:
                    self.retain_for_review(self.vault_dir / entry.name)
                    logger.warning("Skipping invalid vault entry %s: %s", entry.path, exc)
        with self._cache_lock:
            self._cache = current
        return sorted(current.values(), key=lambda item: _sort_key_captured_at(item.manifest), reverse=True)

    def scan_manifests(self) -> list[tuple[Path, SpaceManifest]]:
        return [(self.vault_dir / item.manifest.id, item.manifest) for item in self._scan_spaces()]

    def list_spaces(self, query: str | None = None) -> list[SpaceSummary]:
        needle = query.strip().lower() if query else ""
        summaries: list[SpaceSummary] = []
        for item in self._scan_spaces():
            manifest = item.manifest
            if needle:
                loc_name = (manifest.location.name or "") if manifest.location else ""
                if needle not in manifest.title.lower() and needle not in loc_name.lower():
                    continue
            summaries.append(self.to_summary(manifest, item.has_raw_video, item.snapshot_id))
        return summaries

    def get_space_detail(self, space_id: str) -> SpaceDetail:
        space_dir = self.resolve_space_dir(space_id, must_exist=True)
        return self.to_detail(space_dir, self.read_manifest(space_id))

    def _has_raw_video(self, space_dir: Path, manifest: SpaceManifest) -> bool:
        if not manifest.assets.raw_video:
            return False
        raw_rel = manifest.assets.raw_video
        if ".." in raw_rel or raw_rel.startswith(("/", "\\")):
            return False
        candidate = space_dir / raw_rel
        try:
            if candidate.is_symlink():
                resolved = candidate.resolve()
                return resolved.is_relative_to(space_dir.resolve()) and resolved.is_file()
            return candidate.is_file()
        except OSError:
            return False

    def to_summary(self, manifest: SpaceManifest, has_raw_video: bool, snapshot: str | None = None) -> SpaceSummary:
        sid = manifest.id
        return SpaceSummary(
            snapshot_id=snapshot or snapshot_id(manifest),
            id=sid,
            title=manifest.title,
            captured_at=manifest.captured_at,
            location=manifest.location,
            cover_url=f"/vault/{sid}/{manifest.assets.cover}" if manifest.assets.cover else None,
            splat_url=f"/vault/{sid}/{manifest.assets.splat}",
            ambient_audio_url=(
                f"/vault/{sid}/{manifest.assets.ambient_audio}"
                if manifest.assets.ambient_audio
                else None
            ),
            pin_count=len(manifest.pins), revision=manifest.revision,
            model_version=manifest.model_version, publication=manifest.publication,
            has_raw_video=has_raw_video,
            reconstruction=manifest.reconstruction,
        )

    def to_detail(self, space_dir: Path, manifest: SpaceManifest) -> SpaceDetail:
        sid = manifest.id
        has_raw = self._has_raw_video(space_dir, manifest)
        urls = SpaceUrls(
            splat=f"/vault/{sid}/{manifest.assets.splat}",
            ambient_audio=(
                f"/vault/{sid}/{manifest.assets.ambient_audio}"
                if manifest.assets.ambient_audio
                else None
            ),
            cover=f"/vault/{sid}/{manifest.assets.cover}" if manifest.assets.cover else None,
            raw_video=(
                f"/vault/{sid}/{manifest.assets.raw_video}"
                if has_raw and manifest.assets.raw_video
                else None
            ),
        )
        return SpaceDetail(**manifest.model_dump(), snapshot_id=snapshot_id(manifest), has_raw_video=has_raw, urls=urls)

    def save_attachment(
        self, space_id: str, filename: str | None, data: bytes
    ) -> AttachmentUploadResponse:
        space_dir = self.resolve_space_dir(space_id, must_exist=True)
        ext = Path(filename or "").suffix.lower()
        if ext not in ALLOWED_ATTACHMENT_EXTS:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Unsupported attachment extension '{ext or '(none)'}'. Allowed: .jpg, .jpeg, .png, .webp",
                status_code=422,
            )
        if not data or len(data) > MAX_ATTACHMENT_BYTES:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Attachment must be between 1 byte and {MAX_ATTACHMENT_BYTES} bytes",
                status_code=422,
            )

        try:
            with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
                if image.get_format_mimetype() != ALLOWED_ATTACHMENT_EXTS[ext]:
                    raise ValueError("Extension does not match image")
                image.verify()
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
            raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Invalid photo attachment", 422) from exc

        att_name = f"att_{secrets.token_hex(4)}{ext}"
        rel_path = f"attachments/{att_name}"
        with storage_lock(space_dir):
            self.resolve_space_dir(space_id)
            atomic_write_bytes(safe_asset_path(space_dir, rel_path), data)
        return AttachmentUploadResponse(
            path=rel_path,
            url=f"/vault/{space_id}/{rel_path}",
            size=len(data),
            content_type=ALLOWED_ATTACHMENT_EXTS[ext],
        )

    def seed_demo_if_empty(self) -> bool:
        """Atomically seed vault/demo_scene/ from samples/demo_scene/ when vault is empty."""
        if self.scan_manifests():
            return False

        sample_dir = self.samples_dir / "demo_scene"
        if self.demo_dir and (self.demo_dir / "scene.ply").is_file():
            sample_dir = self.demo_dir
        sample_manifest = sample_dir / "manifest.json"
        sample_ply = sample_dir / "scene.ply"
        target_dir = self.resolve_space_dir("demo_scene", must_exist=False)
        if target_dir.exists():
            # A missing or unreadable manifest does not make user files disposable.
            return False

        self.vault_dir.mkdir(parents=True, exist_ok=True)
        if sample_manifest.is_file():
            manifest = SpaceManifest.model_validate_json(sample_manifest.read_bytes())
        else:
            now = datetime.now().astimezone().isoformat(timespec="seconds")
            manifest = SpaceManifest.model_validate({
                "id": "demo_scene", "title": "KeepSpace Demo", "captured_at": now,
                "assets": {"splat": "scene.ply"},
                "reconstruction": {"engine": "mock", "preset": "balanced", "frames_used": 0,
                                   "splat_count": 0, "duration_sec": 0, "created_at": now},
                "initial_camera": {"position": [0, 0.2, 2], "target": [0, 0.2, 0],
                                   "up": [0, 1, 0], "fov": 50},
            })

        with TemporaryDirectory(
            dir=self.vault_dir, prefix=".export-", ignore_cleanup_errors=True
        ) as folder:
            stage = Path(folder)
            ply_path = safe_asset_path(stage, "scene.ply")
            if sample_ply.is_file():
                shutil.copy2(sample_ply, ply_path)
            else:
                manifest.reconstruction.splat_count = write_fallback_ply(ply_path)
                manifest.assets.splat = "scene.ply"

            cover_path = stage / "cover.jpg"
            generate_warm_cover(cover_path)
            manifest.assets.cover = "cover.jpg"

            ambient_path = stage / "ambient.m4a"
            if generate_demo_ambient_audio(ambient_path, self.ffmpeg_path):
                manifest.assets.ambient_audio = "ambient.m4a"
            else:
                manifest.assets.ambient_audio = None

            atomic_write_manifest(stage, manifest)
            with storage_lock(target_dir):
                if target_dir.exists():
                    return False
                try:
                    retry_locked(lambda: stage.rename(target_dir))
                except (FileExistsError, OSError):
                    if target_dir.exists():
                        return False
                    raise

        logger.info("Seeded demo space at %s", target_dir)
        return True
