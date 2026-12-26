"""Shared synchronization for the single-process worker."""

from contextlib import ExitStack, contextmanager
import os
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

_T = TypeVar("_T")
# Bounded stripes avoid retaining a lock per historical upload/space.
_locks = tuple(threading.RLock() for _ in range(256))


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
