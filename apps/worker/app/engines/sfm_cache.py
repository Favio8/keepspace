"""Reuse the sparse solve only for the very same ordered inputs and COLMAP build."""

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from app.engines.filters import parse_colmap_registered_images
from app.versions import digest


def key_for(ctx, frames, colmap_bin: str) -> str | None:
    binary = Path(colmap_bin)
    if not binary.is_file() or not frames.selected_frames:
        return None
    tool = binary.stat()
    signature = hashlib.sha256(
        f"sfm-v1/{tool.st_mtime_ns}/{tool.st_size}/{ctx.settings.sfm_min_registration_ratio}/"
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


def restore_sparse(ctx, key: str, dest: Path, total: int) -> int:
    folder = cache_path(ctx, key)
    try:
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
        return registered
    except (ValueError, TypeError, AttributeError, OSError):
        return 0


def save_sparse(ctx, key: str, source: Path) -> None:
    folder = cache_path(ctx, key)
    if folder.exists():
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
        stage.rename(folder)
