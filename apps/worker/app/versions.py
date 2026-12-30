"""Immutable geometry generations. The root manifest is the only commit point."""

import hashlib
import logging
import os
import re
import secrets
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from app.errors import KeepSpaceError
from app.schemas import SpaceManifest
from app.storage import replace_file, retry_locked, sync_directory
from app.vault import (
    atomic_write_bytes,
    atomic_write_manifest,
    load_manifest,
    safe_asset_path,
)

logger = logging.getLogger(__name__)


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def link_or_copy(source: Path, dest: Path):
    try:
        os.link(source, dest)
    except OSError:
        shutil.copy2(source, dest)


def change_frame(m: SpaceManifest, frame: str):
    previous = m.coordinate_frame_id or "legacy"
    m.unplaced_pins = {
        p.id: origin for p in m.pins if (origin := m.unplaced_pins.get(p.id, previous)) != frame
    }
    m.coordinate_frame_id = frame


def version_dir(space: Path, version: str) -> Path:
    if not re.fullmatch(r"v[0-9a-f]{16}", version):
        raise KeepSpaceError("ERR_NOT_FOUND", "Unknown version", 404)
    return safe_asset_path(space, "versions/" + version)


def publish(
    space: Path,
    m: SpaceManifest,
    model: Path,
    cover: Path | None,
    alignment: Path | None,
    log: Path | None = None,
) -> Path:
    """Build a complete generation out of sight and then rename it into place."""
    version = m.model_version or "v" + secrets.token_hex(8)
    target = version_dir(space, version)
    if target.exists():
        raise FileExistsError(target)
    target.parent.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=target.parent, prefix=".building-") as temp:
        stage = Path(temp)
        link_or_copy(model, stage / model.name)
        m.model_version = version
        m.model_sha256 = digest(stage / model.name)
        m.assets.splat = f"versions/{version}/{model.name}"
        if cover and cover.is_file():
            link_or_copy(cover, stage / "cover.jpg")
            m.assets.cover = f"versions/{version}/cover.jpg"
        else:
            m.assets.cover = None
        for source, name in ((alignment, "alignment.json"), (log, "job.log")):
            if source and source.is_file():
                link_or_copy(source, stage / name)
        atomic_write_bytes(stage / "version.json", m.model_dump_json().encode())
        for item in stage.iterdir():
            with item.open("r+b") as stream:
                os.fsync(stream.fileno())
        sync_directory(stage)
        retry_locked(lambda: stage.rename(target))
        sync_directory(target.parent)
    return target


def preserve_legacy(space: Path, m: SpaceManifest) -> Path | None:
    if m.model_version and m.assets.splat.startswith(f"versions/{m.model_version}/"):
        return None
    old = m.model_copy(deep=True)
    old.coordinate_frame_id = old.coordinate_frame_id or "legacy"
    if old.model_version and version_dir(space, old.model_version).exists():
        # A previous interrupted attempt already preserved this generation.
        return None
    return publish(
        space,
        old,
        safe_asset_path(space, m.assets.splat),
        safe_asset_path(space, m.assets.cover) if m.assets.cover else None,
        space / "alignment.json",
        space / "job.log",
    )


def aliases(space: Path, m: SpaceManifest, old: SpaceManifest, backup: bool):
    """Best-effort legacy shortcuts. Current readers always use the versioned paths."""

    def alias(src: Path, target: Path):
        tmp = space / (".alias-" + secrets.token_hex(8))
        try:
            link_or_copy(src, tmp)
            replace_file(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)

    try:
        before = safe_asset_path(space, old.assets.splat)
        active = safe_asset_path(space, m.assets.splat)
        if backup and before.is_file():
            alias(before, space / (before.name + ".bak"))
        alias(active, space / active.name)
        if m.assets.cover:
            alias(safe_asset_path(space, m.assets.cover), space / "cover.jpg")
        if (active.parent / "job.log").is_file():
            alias(active.parent / "job.log", space / "job.log")
        if before.name != active.name and before.parent == space and before.stem == "scene":
            before.unlink(missing_ok=True)
    except OSError as exc:
        logger.warning("Generation committed. Could not update legacy shortcuts: %s", exc)


def load_version(space: Path, version: str) -> SpaceManifest:
    try:
        folder = version_dir(space, version)
        m = SpaceManifest.model_validate_json((folder / "version.json").read_bytes())
        if (
            m.id != space.name
            or m.model_version != version
            or safe_asset_path(space, m.assets.splat).parent != folder
        ):
            raise ValueError
        return m
    except (ValueError, OSError) as exc:
        raise KeepSpaceError("ERR_NOT_FOUND", "Invalid version", 404) from exc


def restore(space: Path, version: str, *, restore_camera: bool = False):
    current = load_manifest(space)
    selected = load_version(space, version)
    source = safe_asset_path(space, selected.assets.splat)
    if not source.is_file() or digest(source) != selected.model_sha256:
        raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Stored version damaged", 409)
    if current.model_version == version and not restore_camera:
        return
    if safe_asset_path(space, current.assets.splat).is_file():
        preserve_legacy(space, current)
    m = current.model_copy(deep=True)
    change_frame(m, selected.coordinate_frame_id or "legacy")
    if restore_camera or (current.coordinate_frame_id or "legacy") != (selected.coordinate_frame_id or "legacy"):
        m.initial_camera = selected.initial_camera
    m.reconstruction = selected.reconstruction
    m.assets.splat, m.assets.cover = selected.assets.splat, selected.assets.cover
    m.publication, m.model_version, m.model_sha256 = selected.publication, version, selected.model_sha256
    # The published proof must identify the job that produced this model.
    # The original capture and subsequent user edits remain with the album.
    m.completed_job_id = selected.completed_job_id
    m.revision += 1
    atomic_write_manifest(space, m)
    sync_directory(space)
    aliases(space, m, current, True)
