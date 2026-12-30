"""Abstract reconstruction engine interface (Strategy Pattern) and JobContext."""

from __future__ import annotations

import os
import platform
import signal
import subprocess
import threading
import time
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, TextIO

import psutil

from app.config import Settings
from app.schemas import CameraPose, SpaceManifest

if os.name == "nt":
    from app.engines.windows_job import CREATE_SUSPENDED, WindowsJob

STAGE_WEIGHTS: dict[str, tuple[float, float]] = {
    "QUEUED": (0.0, 0.0),
    "EXTRACTING": (0.0, 10.0),
    "SFM": (10.0, 40.0),
    "TRAINING": (40.0, 95.0),
    "EXPORTING": (95.0, 100.0),
    "COMPLETED": (100.0, 100.0),
}

STAGE_LABELS: dict[str, str] = {
    "QUEUED": "等待队列中",
    "EXTRACTING": "抽帧与清晰度筛选",
    "SFM": "相机位姿解算",
    "TRAINING": "3D 高斯训练",
    "EXPORTING": "模型导出与归档",
    "COMPLETED": "重建完成",
    "FAILED": "重建失败",
    "CANCELLED": "已取消",
}

DEFAULT_CAMERA = CameraPose(
    position=[2.25, 1.85, 2.75],
    target=[-0.15, 0.72, -0.35],
    up=[0.0, 1.0, 0.0],
    fov=50.0,
)


class EngineError(Exception):
    """Structured failure raised by reconstruction engines (maps to job error_code)."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


class JobCancelledError(Exception):
    """Raised internally when a running reconstruction job is cancelled."""


@dataclass
class FrameExtractionResult:
    frames_dir: Path
    selected_frames: list[Path]
    cover_path: Path | None
    ambient_audio_path: Path | None
    timestamps: dict[str, float] = field(default_factory=dict)


@dataclass
class PoseEstimationResult:
    dataset_dir: Path
    sparse_dir: Path | None
    registered_images: int
    total_images: int
    initial_camera: CameraPose = field(default_factory=lambda: DEFAULT_CAMERA.model_copy(deep=True))
    alignment: Any = None
    registered_frame: str | None = None


@dataclass
class TrainingResult:
    splat_path: Path
    splat_count: int
    psnr: float | None = None


@dataclass
class ExportResult:
    space_id: str
    manifest: SpaceManifest
    duration_sec: float


def kill_process_tree(proc: subprocess.Popen[Any]) -> None:
    """Terminate a subprocess and all of its children cleanly across Windows/POSIX."""
    if platform.system() == "Windows":
        if proc.poll() is not None:
            return
        try:
            result = subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=5,
                check=False,
            )
            if result.returncode == 0:
                proc.wait(timeout=2)
                return
        except (OSError, subprocess.SubprocessError):
            pass
        # A batch wrapper inherits the child's output pipe. Killing just the
        # wrapper can leave the reader blocked until the real process exits.
        if proc.poll() is None:
            try:
                for child in reversed(psutil.Process(proc.pid).children(recursive=True)):
                    try:
                        child.kill()
                    except psutil.Error:
                        continue
            except psutil.Error:
                pass
    else:
        # Each command owns its session. Kill the entire group even if a
        # wrapper exits first and a descendant still holds the output pipe.
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    try:
        proc.terminate()
        proc.wait(timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        try:
            proc.kill()
        except OSError:
            pass


ProgressCallback = Callable[[str, str, float, float, int | None, list[str]], None]


class JobContext:
    """Execution context shared across all stages of a single reconstruction job."""

    def __init__(
        self,
        *,
        job_id: str,
        space_id: str,
        title: str,
        captured_at: str,
        location: dict[str, Any] | None,
        preset: str,
        engine_name: str,
        extract_audio: bool,
        is_reconstruct: bool,
        raw_video_path: Path,
        work_dir: Path,
        vault_dir: Path,
        samples_dir: Path,
        params: dict[str, int],
        settings: Settings,
        on_progress: ProgressCallback | None = None,
    ) -> None:
        self.capture_id: str | None = None
        self.raw_sha256: str | None = None
        self.job_id = job_id
        self.space_id = space_id
        self.title = title
        self.captured_at = captured_at
        self.location = location
        self.preset = preset
        self.engine_name = engine_name
        self.extract_audio = extract_audio
        self.is_reconstruct = is_reconstruct
        self.preview_published = False
        self.raw_video_path = raw_video_path
        self.work_dir = work_dir
        self.vault_dir = vault_dir
        self.samples_dir = samples_dir
        self.params = params
        self.settings = settings
        self._on_progress = on_progress

        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.log_path = self.work_dir / "job.log"
        self.started_monotonic = time.monotonic()

        self._lock = threading.RLock()
        self._log_tail: deque[str] = deque(maxlen=30)
        self._cancel_event = threading.Event()
        self._publish_lock = threading.Lock()
        self._published = False
        self._active_procs: dict[subprocess.Popen[Any], Callable[[], None]] = {}
        self._current_stage = "QUEUED"
        self._current_progress = 0.0
        self._current_stage_progress = 0.0
        self._current_eta: int | None = None

    @property
    def is_cancelled(self) -> bool:
        return self._cancel_event.is_set()

    @property
    def final_published(self) -> bool:
        return self._published

    def check_cancelled(self) -> None:
        if self._cancel_event.is_set():
            raise JobCancelledError(f"Job {self.job_id} was cancelled")

    @contextmanager
    def publishing(self, *, is_preview: bool = False) -> Iterator[None]:
        """Serialize commits with cancellation. Only the final commit ends the job."""
        with self._publish_lock:
            self.check_cancelled()
            yield
            if is_preview:
                self.preview_published = True
            else:
                self._published = True

    def request_cancel(self) -> bool:
        """Mark the job cancelled without blocking on subprocess termination.

        Returns False if the final export has already committed.
        """
        with self._publish_lock:
            if self._published:
                return False
            self._cancel_event.set()
        return True

    def terminate_active_processes(self) -> None:
        """Terminate any active subprocess trees outside JobRunner's global lock."""
        with self._lock:
            terminators = list(self._active_procs.values())
        for terminate in terminators:
            terminate()

    def cancel(self) -> bool:
        """Return False if the export has already committed."""
        if not self.request_cancel():
            return False
        self.terminate_active_processes()
        return True

    def log(self, message: str, *, stream: TextIO | None = None) -> None:
        stamp = datetime.now().strftime("%H:%M:%S")
        line = f"[{stamp}] {message}"
        with self._lock:
            self._log_tail.append(line)
            try:
                if stream is None:
                    with self.log_path.open("a", encoding="utf-8") as handle:
                        handle.write(line + "\n")
                else:
                    stream.write(line + "\n")
            except OSError:
                pass  # Terminal state still needs to reach SQLite.
            tail_copy = list(self._log_tail)
            stage = self._current_stage
            prog = self._current_progress
            sprog = self._current_stage_progress
            eta = self._current_eta
        if self._on_progress:
            self._on_progress(stage, STAGE_LABELS.get(stage, stage), prog, sprog, eta, tail_copy)

    def log_tail(self) -> list[str]:
        with self._lock:
            return list(self._log_tail)

    def report_stage(
        self,
        stage: str,
        stage_progress: float,
        eta_sec: int | None = None,
    ) -> None:
        self.check_cancelled()
        clamped = max(0.0, min(100.0, float(stage_progress)))
        start, end = STAGE_WEIGHTS.get(stage, (0.0, 100.0))
        overall = start + (end - start) * (clamped / 100.0)
        if eta_sec is None and 1.0 < overall < 99.5:
            elapsed = max(0.05, time.monotonic() - self.started_monotonic)
            eta_sec = max(1, int(elapsed * (100.0 - overall) / overall))
        elif overall >= 100.0:
            eta_sec = 0

        with self._lock:
            self._current_stage = stage
            self._current_progress = round(overall, 2)
            self._current_stage_progress = round(clamped, 2)
            self._current_eta = eta_sec
            tail_copy = list(self._log_tail)

        if self._on_progress:
            self._on_progress(
                stage,
                STAGE_LABELS.get(stage, stage),
                round(overall, 2),
                round(clamped, 2),
                eta_sec,
                tail_copy,
            )

    def sleep_cancellable(self, seconds: float) -> None:
        """Sleep up to `seconds`, waking immediately on cancellation."""
        if seconds <= 0:
            self.check_cancelled()
            return
        if self._cancel_event.wait(timeout=seconds):
            raise JobCancelledError(f"Job {self.job_id} was cancelled")

    def run_subprocess(
        self,
        cmd: list[str],
        *,
        cwd: Path | None = None,
        on_line: Callable[[str], None] | None = None,
        env: dict[str, str] | None = None,
        timeout: float | None = None,
        log_output: bool = True,
        abort_event: threading.Event | None = None,
    ) -> int:
        """Launch a subprocess, stream stdout/stderr to job.log, and support instant kill."""
        self.check_cancelled()
        if abort_event is not None and abort_event.is_set():
            raise EngineError("ERR_RECONSTRUCTION_FAILED", "Parallel transfer was aborted")
        if log_output:
            self.log(f"$ {' '.join(cmd)}")
        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd) if cwd else None,
            env=env,
            stdin=subprocess.DEVNULL,
            start_new_session=os.name != "nt",
            creationflags=CREATE_SUSPENDED if os.name == "nt" else 0,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        job = None
        expired = threading.Event()

        def terminate() -> None:
            if job is not None:
                job.terminate()
            else:
                kill_process_tree(proc)

        def expire() -> None:
            # A wrapper may have exited while a descendant still owns stdout.
            expired.set()
            terminate()

        timer = None
        try:
            if os.name == "nt":
                job = WindowsJob(proc)
            with self._lock:
                self._active_procs[proc] = terminate
            if timeout is not None:
                timer = threading.Timer(timeout, expire)
                timer.start()
            self.check_cancelled()  # cancellation during Popen/registration
            if abort_event is not None and abort_event.is_set():
                raise EngineError("ERR_RECONSTRUCTION_FAILED", "Parallel transfer was aborted")
            assert proc.stdout is not None
            with self.log_path.open("a", encoding="utf-8", buffering=1) as stream:
                for raw_line in proc.stdout:
                    self.check_cancelled()
                    cleaned = raw_line.rstrip()
                    if cleaned:
                        if log_output:
                            self.log(cleaned, stream=stream)
                        if on_line:
                            on_line(cleaned)
            return_code = proc.wait()
            self.check_cancelled()
            if expired.is_set():
                raise EngineError("ERR_RECONSTRUCTION_FAILED", "Subprocess exceeded its time budget")
            return return_code
        finally:
            if timer is not None:
                timer.cancel()
                timer.join()
            with self._lock:
                self._active_procs.pop(proc, None)
            if job is not None:
                job.close(terminate=self.is_cancelled or proc.poll() is None)
            elif os.name == "nt":
                # Assignment failed. The suspended process cannot have children.
                proc.kill()
            elif proc.poll() is None:
                kill_process_tree(proc)
            if proc.stdout is not None:
                proc.stdout.close()
            proc.wait()


class BaseReconstructionEngine(ABC):
    """Strategy Pattern base class for KeepSpace 3DGS reconstruction engines."""

    name: str = "base"

    @abstractmethod
    def extract_frames(self, ctx: JobContext) -> FrameExtractionResult:
        """Extract sharp candidate frames, cover thumbnail, and optional ambient audio."""

    @abstractmethod
    def estimate_poses(
        self, ctx: JobContext, frames: FrameExtractionResult
    ) -> PoseEstimationResult:
        """Estimate camera poses (SfM) for the selected frames."""

    @abstractmethod
    def train_splats(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
    ) -> TrainingResult:
        """Train 3D Gaussian Splats and produce a .ply or .spz output."""

    @abstractmethod
    def compress_export(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
        training: TrainingResult,
    ) -> ExportResult:
        """Validate splat output, update vault atomically, and return ExportResult."""

    def run(self, ctx: JobContext) -> ExportResult:
        """Execute all four reconstruction stages in order."""
        ctx.log(
            f"Starting {self.name} reconstruction for space '{ctx.space_id}' "
            f"(preset={ctx.preset}, reconstruct={ctx.is_reconstruct})"
        )
        frames = self.extract_frames(ctx)
        ctx.check_cancelled()
        poses = self.estimate_poses(ctx, frames)
        ctx.check_cancelled()
        training = self.train_splats(ctx, frames, poses)
        ctx.check_cancelled()
        result = self.compress_export(ctx, frames, poses, training)
        ctx.log(
            f"Completed space '{ctx.space_id}' in {result.duration_sec:.2f}s "
            f"({result.manifest.reconstruction.splat_count} splats)"
        )
        ctx.report_stage("COMPLETED", 100.0, eta_sec=0)
        return result
