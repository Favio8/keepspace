"""Single-node background reconstruction job queue and lifecycle manager."""

from __future__ import annotations

import hashlib
import logging
import os
import queue
import re
import secrets
import shutil
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from time import monotonic
from typing import Any

from app.config import Settings
from app.db import WorkerDB
from app.engines import get_engine
from app.engines.base import STAGE_LABELS, EngineError, JobCancelledError, JobContext
from app.errors import KeepSpaceError
from app.schemas import JobCancelResponse, JobStatus, ReconstructRequest, ReconstructResponse
from app.storage import storage_lock
from app.services import captures
from app.vault import VaultService

logger = logging.getLogger("keepspace.jobs")


def recover_colab_leases(settings: Settings) -> None:
    # Avoid importing the entire training stack (including NumPy) on server startup.
    if (settings.resolved_data_dir / "colab_leases.json").exists():
        from app.engines.colab_engine import recover_colab_leases as recover

        recover(settings)


@dataclass
class _QueuedTask:
    job_id: str
    space_id: str
    title: str
    captured_at: str
    location: dict[str, Any] | None
    engine_name: str
    preset: str
    extract_audio: bool
    is_reconstruct: bool
    raw_video_path: Path
    work_dir: Path
    params: dict[str, int]
    sha256: str | None = None
    capture_id: str | None = None


def _recover_legacy_input(work_dir: Path) -> None:
    """Rescue completed merges left in the pre-upgrade scratch layout."""
    inputs = work_dir / "input"
    if not inputs.is_dir() or inputs.resolve() != inputs:
        return
    for source in inputs.iterdir():
        if not re.fullmatch(r"capture\.[a-z0-9]{1,9}", source.name):
            continue
        if not source.is_file() or source.resolve() != source:
            continue
        recording = work_dir.parent.parent / "recordings" / work_dir.name
        # Fail closed on a conflicting destination. The caller skips the sweep
        # for this job on any error, keeping both originals for manual recovery.
        recording.mkdir(parents=True, exist_ok=False)
        source.rename(recording / f"input{source.suffix}")


def _recording_matches_vault_archive(recording_dir: Path, raw_dir: Path) -> bool:
    """Confirm every file in recordings/{job_id} is archived intact in vault/{space_id}/raw."""
    if not raw_dir.is_dir() or raw_dir.resolve() != raw_dir:
        return False
    archives = [p for p in raw_dir.iterdir() if p.is_file() and p.resolve() == p]
    if not archives:
        return False
    entries = list(recording_dir.iterdir())
    if not entries:
        return True
    raw_files = [p for p in entries if p.is_file() and p.resolve() == p]
    if len(raw_files) != len(entries):
        return False
    archive_hashes: dict[Path, str] = {}
    for raw_file in raw_files:
        matched = False
        raw_digest: str | None = None
        for archive in archives:
            try:
                if os.path.samefile(raw_file, archive):
                    matched = True
                    break
            except OSError:
                pass
            if raw_file.stat().st_size != archive.stat().st_size:
                continue
            if raw_digest is None:
                with raw_file.open("rb") as handle:
                    raw_digest = hashlib.file_digest(handle, "sha256").hexdigest()
            if archive not in archive_hashes:
                with archive.open("rb") as handle:
                    archive_hashes[archive] = hashlib.file_digest(handle, "sha256").hexdigest()
            if archive_hashes[archive] == raw_digest:
                matched = True
                break
        if not matched:
            return False
    return True


def _retire_recording(task: _QueuedTask, ctx: JobContext, raw: str | None) -> None:
    """Retire only this upload, after confirming its archived bytes."""
    recording = ctx.settings.resolved_data_dir / "recordings" / task.job_id
    if (ctx.is_cancelled or task.raw_video_path.parent != recording
            or not task.sha256 or not raw or Path(raw).parent != Path("raw")):
        return
    archive = ctx.vault_dir / task.space_id / raw
    try:
        if recording.resolve() != recording or archive.resolve() != archive or not archive.is_file():
            return
        try:
            same_inode = os.path.samefile(archive, task.raw_video_path)
        except OSError:
            same_inode = False
        if not same_inode:
            with archive.open("rb") as handle:
                if hashlib.file_digest(handle, "sha256").hexdigest() != task.sha256:
                    logger.warning("Archived video mismatch. Keeping %s", recording)
                    return
        task.raw_video_path.unlink()
        recording.rmdir()
    except OSError as exc:
        logger.warning("Unable to retire recording %s: %s", recording, exc)


class JobRunner:
    """Sequential background worker executing 3DGS jobs with instant cancellation."""

    def __init__(self, settings: Settings, db: WorkerDB, vault: VaultService) -> None:
        self.settings = settings
        self.db = db
        self.vault = vault

        self._queue: queue.Queue[_QueuedTask | None] = queue.Queue()
        self._lock = threading.RLock()
        self._active_contexts: dict[str, JobContext] = {}
        self._cancelled_queued: set[str] = set()
        self._stop_event = threading.Event()
        self.colab_recovery_done = threading.Event()
        self._recovery_thread: threading.Thread | None = None
        self._worker_thread: threading.Thread | None = None

    def _recover_colab(self) -> None:
        try:
            recover_colab_leases(self.settings)
        except Exception:
            logger.exception("Colab recovery failed. Unconfirmed leases block new allocations.")
        finally:
            self.colab_recovery_done.set()

    def _wait_for_colab(self, ctx: JobContext) -> None:
        deadline = monotonic() + 180
        while not self.colab_recovery_done.wait(timeout=0.2):
            ctx.check_cancelled()
            if monotonic() >= deadline:
                raise EngineError(
                    "ERR_RECONSTRUCTION_FAILED", "Colab lease recovery still running. Check colab sessions and retry.",
                )
        ctx.check_cancelled()

    def start(self, *, lazy: bool = False) -> None:
        with self._lock:
            if lazy and self._stop_event.is_set():
                raise KeepSpaceError("ERR_SPACE_BUSY", "Worker is shutting down", 503)
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            if self._recovery_thread is None or not self._recovery_thread.is_alive():
                self.colab_recovery_done.clear()
                self._recovery_thread = threading.Thread(
                    target=self._recover_colab, name="keepspace-lease-recovery", daemon=True,
                )
                self._recovery_thread.start()
            if not lazy:
                for space_id in self.db.active_spaces():
                    try:
                        m = self.vault.read_manifest(space_id)
                    except KeepSpaceError:
                        continue
                    if m.completed_job_id:
                        self.db.reconcile_publication(m.completed_job_id, m.id, STAGE_LABELS["COMPLETED"])
            interrupted = self.db.fail_interrupted_jobs(STAGE_LABELS["FAILED"])
            if interrupted:
                logger.warning("Marked %d interrupted jobs as failed", interrupted)
            # A stopped runner may still have queued tasks and a shutdown sentinel.
            self._queue = queue.Queue()
            self._cancelled_queued.clear()
            # Sweep verified-archived recordings only on explicit startup (not lazy start).
            if not lazy:
                recordings_dir = self.settings.resolved_data_dir.resolve() / "recordings"
                vault_root = self.settings.resolved_vault_dir.resolve()
                if recordings_dir.is_dir() and recordings_dir.resolve() == recordings_dir:
                    for child in recordings_dir.iterdir():
                        try:
                            if not child.is_dir() or child.resolve() != child:
                                continue
                            row = self.db.get_job(child.name)
                            if row is None:
                                continue
                            should_remove = False
                            if row["status"] == "COMPLETED":
                                raw_dir = (vault_root / row["space_id"] / "raw").resolve()
                                if (
                                    raw_dir.is_relative_to(vault_root)
                                    and _recording_matches_vault_archive(child, raw_dir)
                                ):
                                    should_remove = True
                            if should_remove:
                                shutil.rmtree(child, ignore_errors=True)
                        except (OSError, RuntimeError) as exc:
                            logger.warning("Unable to sweep recording %s: %s", child, exc)
            jobs_dir = self.settings.resolved_data_dir.resolve() / "jobs"
            if jobs_dir.is_dir() and jobs_dir.resolve() == jobs_dir:
                for child in jobs_dir.iterdir():
                    try:
                        if child.is_dir() and child.resolve() == child:
                            _recover_legacy_input(child)
                            shutil.rmtree(child)
                    except (OSError, RuntimeError) as exc:
                        logger.warning("Unable to clean orphaned job %s: %s", child, exc)
            if not lazy and recordings_dir.is_dir() and recordings_dir.resolve() == recordings_dir:
                for child in recordings_dir.iterdir():
                    try:
                        if child.is_dir() and child.resolve() == child:
                            captures.adopt_legacy(vault_root, child, self.db.get_job(child.name))
                    except (KeepSpaceError, OSError, ValueError, OverflowError) as exc:
                        logger.warning("Legacy input retained at %s: %s", child, exc)
            self._stop_event.clear()
            self._worker_thread = threading.Thread(
                target=self._worker_loop,
                name="keepspace-job-worker",
                daemon=True,
            )
            self._worker_thread.start()

    def cancel_active_for_shutdown(self) -> None:
        """Start cancellation before Uvicorn drains HTTP, without joining the worker."""
        with self._lock:
            if self._stop_event.is_set():
                return
            self._stop_event.set()
            self._queue.put(None)
            # cancel() may wait for an atomic publish or a process group to exit.
            for ctx in self._active_contexts.values():
                threading.Thread(target=ctx.cancel, name="keepspace-cancel", daemon=True).start()

    def shutdown(self, timeout: float | None = None) -> None:
        with self._lock:
            contexts = list(self._active_contexts.values())
        if timeout is None:
            timeout = 30.0 if any(ctx.engine_name == "gsplat" for ctx in contexts) else 5.0
        self.cancel_active_for_shutdown()
        thread = self._worker_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)

    def _job_work_dir(self, job_id: str) -> Path:
        return (self.settings.resolved_data_dir / "jobs" / job_id).resolve()

    def submit_upload_job(
        self,
        *,
        job_id: str,
        space_id: str,
        title: str,
        captured_at: str,
        location: dict[str, Any] | None,
        engine_name: str,
        preset: str,
        extract_audio: bool,
        raw_video_path: Path,
        upload_id: str | None = None,
        sha256: str | None = None,
        capture_id: str | None = None,
    ) -> dict[str, Any]:
        params = self.settings.resolve_preset_params(preset, engine=engine_name)
        work_dir = self._job_work_dir(job_id)
        with self._lock:
            self.start(lazy=True)
            if self._stop_event.is_set():
                raise KeepSpaceError("ERR_SPACE_BUSY", "Worker is shutting down", 503)
            job = self.db.create_job(
                {
                    "job_id": job_id,
                    "space_id": space_id,
                    "title": title,
                    "engine": engine_name,
                    "preset": preset,
                    "status": "QUEUED",
                    "stage_label": STAGE_LABELS["QUEUED"],
                    "progress": 0.0,
                    "stage_progress": 0.0,
                    "eta_sec": None,
                    "params": params,
                    "is_reconstruct": False,
                },
                upload_id=upload_id,
                sha256=sha256,
            )
            task = _QueuedTask(
                job_id=job_id,
                space_id=space_id,
                title=title,
                captured_at=captured_at,
                location=location,
                engine_name=engine_name,
                preset=preset,
                extract_audio=extract_audio,
                is_reconstruct=False,
                raw_video_path=raw_video_path,
                work_dir=work_dir,
                params=params,
                sha256=sha256,
                capture_id=capture_id or job_id,
            )
            self._queue.put(task)
        return job

    def _ensure_space_idle(self, space_id: str) -> None:
        with self._lock:
            active_in_mem = any(ctx.space_id == space_id for ctx in self._active_contexts.values())
        if active_in_mem or self.db.has_active_job(space_id):
            raise KeepSpaceError("ERR_SPACE_BUSY", f"Space '{space_id}' has an active job", 409)

    @contextmanager
    def idle_space(self, space_id: str) -> Iterator[Path]:
        """Reject in-flight exports promptly, then serialize the check with new submissions."""
        space_dir = self.vault.resolve_space_dir(space_id, must_exist=False)
        self._ensure_space_idle(space_dir.name)
        with storage_lock(space_dir):
            self._ensure_space_idle(space_dir.name)
            yield space_dir

    def submit_reconstruct_job(
        self, space_id: str, req: ReconstructRequest
    ) -> ReconstructResponse:
        self.start(lazy=True)
        with self.idle_space(space_id) as space_dir:
            return self._enqueue_reconstruction(space_dir, req)

    def _enqueue_reconstruction(
        self, space_dir: Path, req: ReconstructRequest
    ) -> ReconstructResponse:
        space_id = space_dir.name
        manifest = self.vault.read_manifest(space_id)

        if not manifest.assets.raw_video:
            raise KeepSpaceError(
                code="ERR_NO_RAW_VIDEO",
                message=f"Space '{space_id}' has no archived raw video for reconstruction",
                status_code=400,
            )
        raw_path = (space_dir / manifest.assets.raw_video).resolve()
        if not raw_path.is_relative_to(space_dir.resolve()) or not raw_path.is_file():
            raise KeepSpaceError(
                code="ERR_NO_RAW_VIDEO",
                message=f"Raw video file '{manifest.assets.raw_video}' is missing on disk",
                status_code=400,
            )

        engine_name = req.engine or self.settings.reconstruction_engine
        self.settings.check_engine_choice(req.engine)
        preset = req.preset or manifest.reconstruction.preset or self.settings.default_preset
        params = self.settings.resolve_preset_params(
            preset,
            engine=engine_name,
            target_frames=req.target_frames,
            max_splats=req.max_splats,
            iterations=req.iterations,
        )

        job_id = f"job_{secrets.token_hex(6)}"
        work_dir = self._job_work_dir(job_id)
        with self._lock:
            if self._stop_event.is_set():
                raise KeepSpaceError("ERR_SPACE_BUSY", "Worker is shutting down", 503)
            self.db.create_job(
                {
                    "job_id": job_id,
                    "space_id": space_id,
                    "title": manifest.title,
                    "engine": engine_name,
                    "preset": preset,
                    "status": "QUEUED",
                    "stage_label": STAGE_LABELS["QUEUED"],
                    "progress": 0.0,
                    "stage_progress": 0.0,
                    "eta_sec": None,
                    "params": params,
                    "is_reconstruct": True,
                }
            )
            task = _QueuedTask(
                job_id=job_id,
                space_id=space_id,
                title=manifest.title,
                captured_at=manifest.captured_at,
                location=manifest.location.model_dump() if manifest.location else None,
                engine_name=engine_name,
                preset=preset,
                extract_audio=False,
                is_reconstruct=True,
                raw_video_path=raw_path,
                work_dir=work_dir,
                params=params,
            )
            self._queue.put(task)
        return ReconstructResponse(job_id=job_id, space_id=space_id, status="QUEUED")

    def retry_capture(self, capture_id: str, request: ReconstructRequest) -> ReconstructResponse:
        data, path = captures.read_capture(self.vault.vault_dir, capture_id)
        sid = data["space_id"]
        engine = request.engine or data["engine"]
        if engine == "gsplat":
            self.settings.check_engine_choice(request.engine)
        with self.idle_space(sid) as space:
            if (space / "manifest.json").is_file():
                published = self.vault.read_manifest(sid)
                if published.capture_id != capture_id:
                    raise KeepSpaceError("ERR_SPACE_BUSY", "A different capture already owns this space", 409)
                if published.publication != "preview":
                    raise KeepSpaceError("ERR_SPACE_BUSY", "Capture already published", 409)
                return self._enqueue_reconstruction(space, ReconstructRequest(engine=engine, preset=request.preset))
            captures.verify(path, data["sha256"])
            job = f"job_{secrets.token_hex(6)}"
            self.submit_upload_job(
                job_id=job, space_id=sid, title=data["title"], captured_at=data["captured_at"],
                location=data.get("location"), engine_name=engine, preset=request.preset or data["preset"],
                extract_audio=data.get("extract_audio", True), raw_video_path=path,
                sha256=data["sha256"], capture_id=capture_id,
            )
            return ReconstructResponse(job_id=job, space_id=sid, status="QUEUED")

    def list_jobs(self, status: str | None = None, limit: int = 50) -> list[JobStatus]:
        rows = self.db.list_jobs(status=status, limit=limit)
        return [self._to_schema(row) for row in rows]

    def get_job(self, job_id: str) -> JobStatus:
        row = self.db.get_job(job_id)
        if row is None:
            raise KeepSpaceError(
                code="ERR_NOT_FOUND",
                message=f"Job '{job_id}' not found",
                status_code=404,
            )
        return self._to_schema(row)

    def cancel_job(self, job_id: str) -> JobCancelResponse:
        with self._lock:
            row = self.db.get_job(job_id)
            if row is None:
                raise KeepSpaceError("ERR_NOT_FOUND", f"Job '{job_id}' not found", 404)
            if row["status"] == "CANCELLED":
                return JobCancelResponse(job_id=job_id, status="CANCELLED", message="Job cancelled")
            if row["status"] in {"COMPLETED", "FAILED"}:
                raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Cannot cancel a terminal job", 422)
            ctx = self._active_contexts.get(job_id)
            if ctx is None:
                updated = self.db.update_job(
                    job_id, return_row=True, status="CANCELLED", stage_label=STAGE_LABELS["CANCELLED"],
                    eta_sec=None, log_tail=row["log_tail"],
                )
                if not updated or updated["status"] != "CANCELLED":
                    raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Cannot cancel a terminal job", 422)
                self._cancelled_queued.add(job_id)

        if ctx is not None:
            # Never hold JobRunner._lock while waiting on atomic publish or terminating subprocesses.
            if not ctx.request_cancel():
                raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Cannot cancel a terminal job", 422)
            updated = self.db.update_job(
                job_id, return_row=True, status="CANCELLED", stage_label=STAGE_LABELS["CANCELLED"],
                eta_sec=None, log_tail=ctx.log_tail(),
            )
            if not updated or updated["status"] != "CANCELLED":
                raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Cannot cancel a terminal job", 422)
            ctx.terminate_active_processes()
        else:
            # Only scratch files may be removed.
            shutil.rmtree(self._job_work_dir(job_id), ignore_errors=True)

        return JobCancelResponse(job_id=job_id, status="CANCELLED", message="Job cancelled")

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                task = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if task is None:
                break
            try:
                self._execute_task(task)
            except Exception as exc:
                logger.exception("Unexpected error in worker loop for job %s: %s", task.job_id, exc)
                try:
                    self.db.update_job(task.job_id, status="FAILED", stage_label=STAGE_LABELS["FAILED"],
                                       error_code="ERR_STORAGE" if isinstance(exc, OSError) else "ERR_RECONSTRUCTION_FAILED",
                                       error_message=str(exc), eta_sec=None)
                except Exception:
                    logger.exception("Could not persist terminal state for %s", task.job_id)
            finally:
                self._queue.task_done()

    def _execute_task(self, task: _QueuedTask) -> None:
        with self._lock:
            if task.job_id in self._cancelled_queued:
                self._cancelled_queued.discard(task.job_id)
                shutil.rmtree(task.work_dir, ignore_errors=True)

                return

        flush_lock = threading.Lock()
        last_stage: str | None = None
        last_progress: tuple[float, float, int | None] | None = None
        last_flush = 0.0
        last_progress_flush = 0.0
        terminal_stages = frozenset({"COMPLETED", "FAILED", "CANCELLED"})

        completed = False

        def on_progress(
            stage: str,
            label: str,
            progress: float,
            stage_progress: float,
            eta_sec: int | None,
            log_tail: list[str],
        ) -> None:
            nonlocal completed, last_stage, last_progress, last_flush, last_progress_flush
            with flush_lock:
                if ctx.is_cancelled:
                    return
                if stage == "COMPLETED":
                    completed = True
                    return
                now = monotonic()
                current_progress = (progress, stage_progress, eta_sec)
                progress_changed = current_progress != last_progress
                immediate = (
                    stage != last_stage
                    or stage in terminal_stages
                    or (stage_progress >= 100.0 and progress_changed)
                )
                if not immediate:
                    if progress_changed:
                        if now - last_progress_flush < 0.5:
                            return
                    elif now - last_flush < 0.5:
                        return
                self.db.update_job(
                    task.job_id, status=stage, stage_label=label, progress=progress,
                    stage_progress=stage_progress, eta_sec=eta_sec, log_tail=log_tail,
                )
                last_stage = stage
                last_flush = now
                if immediate or progress_changed:
                    last_progress = current_progress
                    last_progress_flush = now

        ctx = JobContext(
            job_id=task.job_id,
            space_id=task.space_id,
            title=task.title,
            captured_at=task.captured_at,
            location=task.location,
            preset=task.preset,
            engine_name=task.engine_name,
            extract_audio=task.extract_audio,
            is_reconstruct=task.is_reconstruct,
            raw_video_path=task.raw_video_path,
            work_dir=task.work_dir,
            vault_dir=self.settings.resolved_vault_dir,
            samples_dir=self.settings.resolved_samples_dir,
            params=task.params,
            settings=self.settings,
            on_progress=on_progress,
        )

        with self._lock:
            if task.job_id in self._cancelled_queued:
                self._cancelled_queued.discard(task.job_id)
                shutil.rmtree(task.work_dir, ignore_errors=True)

                return
            if self._stop_event.is_set():
                shutil.rmtree(task.work_dir, ignore_errors=True)
                return
            ctx.capture_id = task.capture_id
            ctx.raw_sha256 = task.sha256
            self._active_contexts[task.job_id] = ctx

        try:
            if task.engine_name == "gsplat":
                self._wait_for_colab(ctx)
            engine = get_engine(task.engine_name)
            result = engine.run(ctx)
        except JobCancelledError:
            interrupted = self._stop_event.is_set()
            ctx.log("Worker shutdown" if interrupted else "Job cancelled by user")
            self.db.update_job(
                task.job_id,
                status="FAILED" if interrupted else "CANCELLED",
                stage_label=STAGE_LABELS["FAILED" if interrupted else "CANCELLED"],
                error_code="ERR_WORKER_STOPPED" if interrupted else None,
                error_message="Worker stopped. Original retained." if interrupted else None,
                eta_sec=None,
                log_tail=ctx.log_tail(),
            )

        except EngineError as err:
            ctx.log(f"ERROR [{err.code}]: {err.message}")
            self.db.update_job(
                task.job_id,
                status="CANCELLED" if ctx.is_cancelled else "FAILED",
                stage_label=STAGE_LABELS["CANCELLED" if ctx.is_cancelled else "FAILED"],
                eta_sec=None,
                error_code=err.code,
                error_message=err.message,
                log_tail=ctx.log_tail(),
            )

        except Exception as exc:
            logger.exception("Job %s failed unexpectedly: %s", task.job_id, exc)
            ctx.log(f"ERROR [ERR_RECONSTRUCTION_FAILED]: {exc}")
            self.db.update_job(
                task.job_id,
                status="CANCELLED" if ctx.is_cancelled else "FAILED",
                stage_label=STAGE_LABELS["CANCELLED" if ctx.is_cancelled else "FAILED"],
                eta_sec=None,
                error_code="ERR_STORAGE" if isinstance(exc, OSError) else "ERR_RECONSTRUCTION_FAILED",
                error_message=str(exc),
                log_tail=ctx.log_tail(),
            )

        else:
            if ctx.final_published:
                raw = result.manifest.assets.raw_video
                _retire_recording(task, ctx, raw)
                capture_id = task.capture_id or result.manifest.capture_id
                if capture_id and raw:
                    captures.retire(ctx.vault_dir, capture_id, ctx.vault_dir / task.space_id / raw,
                                    ctx.settings.resolved_data_dir)
        finally:
            with self._lock:
                self._active_contexts.pop(task.job_id, None)
                if completed:
                    self.db.update_job(task.job_id, status="COMPLETED", stage_label=STAGE_LABELS["COMPLETED"],
                                       progress=100.0, stage_progress=100.0, eta_sec=0, log_tail=ctx.log_tail())
            shutil.rmtree(task.work_dir, ignore_errors=True)

    @staticmethod
    def _to_schema(row: dict[str, Any]) -> JobStatus:
        return JobStatus(
            job_id=row["job_id"],
            space_id=row["space_id"],
            title=row["title"],
            engine=row["engine"],
            preset=row["preset"],
            status=row["status"],
            stage_label=row["stage_label"],
            progress=row["progress"],
            stage_progress=row["stage_progress"],
            eta_sec=row["eta_sec"],
            error_code=row["error_code"],
            error_message=row["error_message"],
            log_tail=row["log_tail"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
