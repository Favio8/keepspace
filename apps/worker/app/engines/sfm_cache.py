"""Reuse the sparse solve only for the very same ordered inputs and COLMAP build."""

import hashlib
import json
import os
import re
import secrets
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from app.engines.filters import parse_colmap_registered_images
from app.versions import digest


def key_for(ctx, frames, colmap_bin: str) -> str | None:
    binary = Path(colmap_bin)
    if not binary.is_file() or not frames.selected_frames:
        return None
    signature = hashlib.sha256(
        f"sfm-v2/{digest(binary)}/{ctx.settings.sfm_min_registration_ratio}/"
        f"{ctx.settings.sfm_allow_partial}".encode()
    )
    for path in frames.selected_frames:
        ctx.check_cancelled()
        if not path.is_file():
            return None
        signature.update(path.name.encode() + b"\0" + bytes.fromhex(digest(path)))
    return signature.hexdigest()


def cache_path(ctx, key):
    return ctx.settings.resolved_data_dir / "sfm-cache" / ctx.space_id / key


_FILES = {"cameras.bin", "images.bin", "points3D.bin", "rigs.bin", "frames.bin", "index.json"}


def _managed(folder: Path) -> bool:
    return (
        folder.resolve() == folder
        and folder.is_dir()
        and all(p.is_file() and p.resolve() == p and p.name in _FILES for p in folder.iterdir())
    )


def trim_cache(root: Path, maximum: int) -> None:
    entries = []
    if not root.is_dir() or root.resolve() != root:
        return
    for album in root.iterdir():
        if not album.is_dir() or album.resolve() != album:
            continue
        for folder in album.iterdir():
            if re.fullmatch(r"[a-f0-9]{64}", folder.name) and _managed(folder):
                entries.append(
                    (folder.stat().st_mtime_ns, folder, sum(p.stat().st_size for p in folder.iterdir()))
                )
    remaining = sum(size for _, _, size in entries)
    for _, path, size in sorted(entries):
        if remaining <= maximum:
            break
        shutil.rmtree(path)
        remaining -= size


def restore_sparse(ctx, key: str, dest: Path, total: int) -> int:
    folder = cache_path(ctx, key)
    try:
        if not ctx.settings.sfm_cache_max_bytes or not _managed(folder):
            return 0
        metadata = json.loads((folder / "index.json").read_bytes())
        required = {"cameras.bin", "images.bin", "points3D.bin"}
        allowed = required | {"rigs.bin", "frames.bin"}
        if not required <= set(metadata) <= allowed:
            return 0
        for name, expected in metadata.items():
            if digest(folder / name) != expected:
                return 0
        registered = parse_colmap_registered_images(folder)
        if not 0 < registered <= total or registered / total < ctx.settings.sfm_min_registration_ratio:
            return 0
        with TemporaryDirectory(dir=dest.parent, prefix=".reuse-") as tmp:
            for name in metadata:
                shutil.copyfile(folder / name, Path(tmp) / name)
            Path(tmp).rename(dest)
        try:
            os.utime(folder, None)
        except OSError:
            pass
        return registered
    except (ValueError, TypeError, AttributeError, OSError):
        return 0


def save_sparse(ctx, key: str, source: Path) -> None:
    folder = cache_path(ctx, key)
    if (
        not ctx.settings.sfm_cache_max_bytes
        or folder.resolve() != folder
        or (folder.exists() and not _managed(folder))
    ):
        return
    folder.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=folder.parent, prefix=".saving-") as tmp:
        stage = Path(tmp)
        index = {}
        for name in ("cameras.bin", "images.bin", "points3D.bin", "rigs.bin", "frames.bin"):
            if (source / name).is_file():
                shutil.copyfile(source / name, stage / name)
                index[name] = digest(stage / name)
        (stage / "index.json").write_text(json.dumps(index), encoding="utf-8")
        old = folder.parent / (".replaced-" + secrets.token_hex(8))
        if folder.exists():
            folder.rename(old)
        try:
            stage.rename(folder)
        except OSError:
            if old.exists() and not folder.exists():
                old.rename(folder)
            raise
        if old.exists():
            shutil.rmtree(old)
    trim_cache(folder.parent.parent, ctx.settings.sfm_cache_max_bytes)
