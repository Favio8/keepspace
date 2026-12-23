"""Shared synchronization for the single-process worker."""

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
