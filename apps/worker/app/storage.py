"""Shared synchronization for the single-process worker."""

import os
import re
import shutil
import threading
import time
from collections.abc import Callable
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import TypeVar

_T = TypeVar("_T")
# Bounded stripes avoid retaining a lock per historical upload/space.
_locks = tuple(threading.RLock() for _ in range(256))

OWNER = ".keepspace-owner"


def validate_layout(data: Path, vault: Path) -> None:
    """Check canonical roots before taking locks, migrating or sweeping anything."""
    data, vault = data.resolve(), vault.resolve()
    if data.is_relative_to(vault) or vault.is_relative_to(data):
        raise RuntimeError("DATA_DIR and VAULT_DIR must be separate, non-nested folders")
    for root, names in (
        (data, ("jobs", "uploads", "recordings", "sfm-cache")),
        (vault, ("_captures", "_receipts")),
    ):
        for name in names:
            child = root / name
            if child.resolve() != child:
                raise RuntimeError(f"KeepSpace storage subdirectory is redirected: {child}")


def create_scratch(folder: Path, kind: str) -> None:
    if folder.resolve() != folder:
        raise OSError("Refusing redirected scratch directory")
    folder.mkdir(parents=True, exist_ok=False)
    (folder / OWNER).write_text(f"{kind}:{folder.name}", encoding="ascii")


def owned(folder: Path, kind: str) -> bool:
    marker = folder / OWNER
    try:
        return (
            folder.resolve() == folder
            and marker.resolve() == marker
            and marker.read_text(encoding="ascii") == f"{kind}:{folder.name}"
        )
    except (OSError, ValueError):
        return False


def _known_job_item(relative: str, directory: bool) -> bool:
    """Recognize tool outputs explicitly, including a failed run's partial exports."""
    if directory:
        return bool(
            re.fullmatch(
                r"(?:candidates|images|export|preview|sparse(?:/\d+)?|undistorted(?:/images|/sparse(?:/\d+)?|/stereo(?:/(?:depth_maps|normal_maps|consistency_graphs))?)?)",
                relative,
            )
        )
    return bool(
        re.fullmatch(
            r"(?:job\.log|scratch\.tmp|cover\.jpg|ambient\.m4a|colmap\.db(?:-wal|-shm|-journal)?"
            r"|candidates/cand_\d+\.jpg|(?:undistorted/)?images/frame_\d+\.jpg"
            r"|(?:undistorted/)?sparse(?:/\d+)?/(?:cameras|images|points3D|rigs|frames)\.(?:bin|txt)"
            r"|undistorted/(?:run-colmap-(?:geometric|photometric)\.sh|stereo/(?:fusion|patch-match)\.cfg)"
            r"|(?:preview/|export/)?(?:export_\d+|scene)\.(?:ply|spz|npz|ply\.gz)(?:\.\d{4})?"
            r"|dataset\.zip(?:\.\d{4})?|launch\.py|(?:metrics|status)\.json"
            r"|(?:new_cuda_cache|gsplat_cache)\.so\.gz(?:\.\d{4})?)",
            relative,
        )
    )


def clean_scratch(folder: Path, kind: str, *, legacy_upload: bool = False) -> bool:
    """Never infer ownership just from a directory under data/jobs or uploads."""
    try:
        if not folder.exists():
            return True
        if folder.resolve() != folder or not folder.is_dir():
            return False
        if not owned(folder, kind) and not (legacy_upload and kind == "upload"):
            if not any(folder.iterdir()) and kind == "upload" and folder.name.startswith("upl_"):
                folder.rmdir()
                return True
            return False
        for path in folder.rglob("*"):
            if path.resolve() != path or path.name.lower() in {
                "raw",
                "manifest.json",
                "capture.json",
                "attachments",
                "recordings",
                "input",
            }:
                return False
            if path.name == OWNER and path.parent == folder:
                continue
            if kind == "upload" and not re.fullmatch(
                r"chunks(?:/\d{6}\.part(?:\.[0-9a-f]+\.tmp)?)?|job_[0-9a-f]+\.merging\.[a-z0-9]+",
                path.relative_to(folder).as_posix(),
            ):
                return False
            if kind == "job" and not _known_job_item(path.relative_to(folder).as_posix(), path.is_dir()):
                return False
        shutil.rmtree(folder)
        return True
    except (OSError, RuntimeError):
        return False


def storage_lock(path: Path) -> threading.RLock:
    return _locks[hash(path) % len(_locks)]


def retry_locked(operation: Callable[[], _T]) -> _T:
    """Allow short-lived Windows sharing violations to clear."""
    for delay in (0.02, 0.04, 0.08, 0.16):
        try:
            return operation()
        except OSError as exc:
            if not isinstance(exc, PermissionError) and getattr(exc, "winerror", None) not in (32, 33):
                raise
            time.sleep(delay)
    return operation()


def replace_file(src: Path, dst: Path) -> None:
    retry_locked(lambda: os.replace(src, dst))


@contextmanager
def exclusive_directories(*directories: Path):
    """Acquire OS leases before migration or cleanup. Never unlink a live lock inode."""
    with ExitStack() as stack:
        for root in sorted({p.resolve() for p in directories}):
            root.mkdir(parents=True, exist_ok=True)
            stream = stack.enter_context((root / ".keepspace.lock").open("a+b"))
            stream.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise RuntimeError(f"KeepSpace directory already in use: {root}") from exc
        yield


def sync_directory(directory: Path) -> None:
    if os.name == "posix":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
