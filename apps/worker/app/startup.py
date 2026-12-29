"""Progress heartbeat for the process that launched this Worker."""

import logging
import os
import threading
from pathlib import Path
from time import monotonic

from app.vault import atomic_write_bytes


class StartupProgress:
    def __init__(self) -> None:
        name = os.environ.pop("KEEPSPACE_STARTUP_PROGRESS", "")
        self.file = Path(name) if name else None
        self.message = "正在检查相册和数据目录"
        self.started = monotonic()
        self.done = threading.Event()
        self.thread = threading.Thread(target=self._heartbeat, name="startup-progress", daemon=True)

    def __enter__(self):
        if self.file:
            self.thread.start()
        return self

    def __exit__(self, *_):
        self.done.set()
        if self.file:
            self.thread.join()

    def _heartbeat(self):
        while not self.done.is_set():
            try:
                elapsed = int(monotonic() - self.started)
                atomic_write_bytes(self.file, f"{self.message} · {elapsed} 秒".encode())
            except OSError:
                logging.getLogger(__name__).warning("Cannot update startup progress")
                return
            self.done.wait(2)
