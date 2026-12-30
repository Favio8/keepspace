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
from time import monotonic, sleep
from typing import Any

from app.config import Settings
from app.db import WorkerDB
from app.engines import get_engine
from app.engines.base import STAGE_LABELS, EngineError, JobCancelledError, JobContext
from app.errors import KeepSpaceError
from app.schemas import JobCancelResponse, JobStatus, ReconstructRequest, ReconstructResponse
from app.storage import clean_scratch, create_scratch, storage_lock, validate_layout
from app.services import captures
from app.services.upload_service import UploadFiles, capture_locks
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
    if (not re.fullmatch(r"job_[0-9a-f]{12}", work_dir.name)
            or (work_dir / "manifest.json").exists() or (work_dir / "raw").exists()
            or not inputs.is_dir() or inputs.resolve() != inputs):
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
        # The old scratch format has no owner marker. Remove only its known residue.
        for partial in inputs.glob("capture.*.merging"):
            if partial.is_file() and partial.resolve() == partial:
                partial.unlink()
        if (work_dir / "log").is_file() and (work_dir / "log").resolve() == work_dir / "log":
            (work_dir / "log").unlink()
        if not any(inputs.iterdir()):
            inputs.rmdir()
        if not any(work_dir.iterdir()):
            work_dir.rmdir()
        return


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


class JobRunner:
    """Sequential background worker executing 3DGS jobs with instant cancellation."""

    def __init__(self, settings: Settings, db: WorkerDB, vault: VaultService) -> None:
        self.settings = settings
        self.db = db
        self.vault = vault

        self._queue: queue.Queue[_QueuedTask | None] = queue.Queue()
        self._lock = threading.RLock()
        self.capacity_lock = threading.Lock()
        self.workspace_reservation = (0, 0)  # peak data and vault bytes for the one active solve
        self._active_contexts: dict[str, JobContext] = {}
        self._pending: dict[str, _QueuedTask] = {}  # one accepted task per space, including queued work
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

    def start(self, *, lazy: bool = False, progress=None) -> None:
        with self._lock:
            if lazy and self._stop_event.is_set():
                raise KeepSpaceError("ERR_SPACE_BUSY", "Worker is shutting down", 503)
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            validate_layout(self.settings.resolved_data_dir, self.vault.vault_dir)
            if self._recovery_thread is None or not self._recovery_thread.is_alive():
                self.colab_recovery_done.clear()
                self._recovery_thread = threading.Thread(
                    target=self._recover_colab, name="keepspace-lease-recovery", daemon=True,
                )
                self._recovery_thread.start()
            if not lazy:
                for space_id in self.db.publication_candidates():
                    try:
                        m = self.vault.read_manifest(space_id)
                    except KeepSpaceError:
                        continue
                    if m.completed_job_id and m.publication == "final":
                        self.db.reconcile_publication(m.completed_job_id, m.id, STAGE_LABELS["COMPLETED"])
            interrupted = self.db.fail_interrupted_jobs(STAGE_LABELS["FAILED"])
            if interrupted:
                logger.warning("Marked %d interrupted jobs as failed", interrupted)
            # A stopped runner may still have queued tasks and a shutdown sentinel.
            self._queue = queue.Queue()
            self._pending.clear()
            self._cancelled_queued.clear()
            # Sweep verified-archived recordings only on explicit startup (not lazy start).
            if not lazy:
                recordings_dir = self.settings.resolved_data_dir.resolve() / "recordings"
                vault_root = self.settings.resolved_vault_dir.resolve()
                if progress:
                    progress.message = "正在核对原片归档"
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
                            if not clean_scratch(child, "job"):
                                self.vault.retain_for_review(child)
                    except (OSError, RuntimeError) as exc:
                        logger.warning("Unable to clean orphaned job %s: %s", child, exc)
            if not lazy and recordings_dir.is_dir() and recordings_dir.resolve() == recordings_dir:
                originals = list(recordings_dir.iterdir())
                for index, child in enumerate(originals, 1):
                    if progress:
                        progress.message = f"正在恢复原片 {index}/{len(originals)}"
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
        path = self.settings.resolved_data_dir / "jobs" / job_id
        if path.resolve() != path or path.name != job_id:
            raise KeepSpaceError("ERR_STORAGE", "Invalid working directory", 409)
        return path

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
        overrides: ReconstructRequest | None = None,
    ) -> dict[str, Any]:
        self.settings.check_engine_choice(engine_name)
        params = self.settings.resolve_preset_params(
            preset, engine=engine_name,
            **(overrides.model_dump(exclude={"preset", "engine"}, exclude_none=True) if overrides else {}),
        )
        work_dir = self._job_work_dir(job_id)
        with self._lock:
            self.start(lazy=True)
            if self._stop_event.is_set():
                raise KeepSpaceError("ERR_SPACE_BUSY", "Worker is shutting down", 503)
            self._ensure_space_idle(space_id)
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
            self._enqueue(task)
        return job

    def _enqueue(self, task: _QueuedTask) -> None:
        """Register under _lock so a DB rebuild cannot make a live task appear idle."""
        self._pending[task.space_id] = task
        try:
            self._queue.put(task)
        except BaseException:
            self._pending.pop(task.space_id, None)
            self.db.update_job(
                task.job_id, status="FAILED", stage_label=STAGE_LABELS["FAILED"],
                error_code="ERR_RECONSTRUCTION_FAILED", error_message="未能加入重建队列，原片已保留",
            )
            raise

    def capture_job(self, space_id: str, capture_id: str, last_job_id: str) -> dict[str, Any] | None:
        """Only report active work when both the live queue and its pollable row agree."""
        with self._lock:
            task = self._pending.get(space_id)
            live = task is not None and task.capture_id == capture_id and not self._stop_event.is_set()
            row = self.db.get_job(task.job_id if live else last_job_id)
            if not row or row["space_id"] != space_id:
                return None
            if row["status"] in ("FAILED", "CANCELLED"):
                return row
            if live and row["status"] in ("QUEUED", "EXTRACTING", "SFM", "TRAINING", "EXPORTING"):
                return row
            return None

    def _ensure_space_idle(self, space_id: str) -> None:
        with self._lock:
            active_in_mem = space_id in self._pending or any(
                ctx.space_id == space_id for ctx in self._active_contexts.values()
            )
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
        self.settings.preflight_engine(req.engine)
        self.start(lazy=True)
        with self.idle_space(space_id) as space_dir:
            return self._enqueue_reconstruction(space_dir, req)

    def _enqueue_reconstruction(
        self, space_dir: Path, req: ReconstructRequest
    ) -> ReconstructResponse:
        space_id = space_dir.name
        manifest = self.vault.read_manifest(space_id)

        engine_name = req.engine or self.settings.reconstruction_engine
        if engine_name == "mock" and manifest.reconstruction.engine != "mock":
            raise KeepSpaceError("ERR_ENGINE_CHOICE", "演示模型不能替换真实空间，请选择真实重建引擎", 409)
        raw_path = captures.resolve_original(space_dir, manifest)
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
                capture_id=manifest.capture_id,
            )
            self._enqueue(task)
        return ReconstructResponse(job_id=job_id, space_id=space_id, status="QUEUED")

    def retry_capture(self, capture_id: str, request: ReconstructRequest) -> ReconstructResponse:
        data, path = captures.read_capture(self.vault.vault_dir, capture_id)
        sid = data["space_id"]
        engine = request.engine or data["engine"]
        if engine == "gsplat" and request.engine is None:
            raise KeepSpaceError("ERR_ENGINE_CHOICE", "恢复原片时请明确选择本地或云端引擎", 409)
        self.settings.preflight_engine(engine)
        uid = data.get("upload_id")
        files = UploadFiles(self.settings, self.vault)
        session = files.directory(uid) if uid else None
        space = self.vault.resolve_space_dir(sid, must_exist=False)
        with capture_locks(space, session), self.idle_space(sid):
            current, path = captures.read_capture(self.vault.vault_dir, capture_id)
            if current != data:
                raise KeepSpaceError("ERR_STORAGE", "原片已变化，请刷新后重试", 409)
            receipt = files.receipt(uid) if uid else None
            record = self.db.get_upload(uid) if uid else None
            if receipt and (receipt["job_id"], receipt["space_id"], receipt["sha256"]) != (
                capture_id, sid, data["sha256"],
            ):
                raise KeepSpaceError("ERR_STORAGE", "原片与上传回执不匹配", 409)
            if record and record["status"] == "uploading" and not receipt:
                raise KeepSpaceError("ERR_STORAGE", "无法核实上传会话，已保留原片", 409)
            if (space / "manifest.json").is_file():
                published = self.vault.read_manifest(sid)
                if published.capture_id != capture_id:
                    raise KeepSpaceError("ERR_SPACE_BUSY", "A different capture already owns this space", 409)
                if published.publication != "preview":
                    raise KeepSpaceError("ERR_SPACE_BUSY", "Capture already published", 409)
                response = self._enqueue_reconstruction(space, request.model_copy(update={"engine": engine}))
            else:
                captures.verify(path, data["sha256"])
                upload_id = uid if record and record["status"] == "uploading" else None
                job = capture_id if upload_id and not self.db.get_job(capture_id) else f"job_{secrets.token_hex(6)}"
                self.submit_upload_job(
                    job_id=job, space_id=sid, title=data["title"], captured_at=data["captured_at"],
                    location=data.get("location"), engine_name=engine, preset=request.preset or data["preset"],
                    extract_audio=data.get("extract_audio", True), raw_video_path=path,
                    sha256=data["sha256"], capture_id=capture_id,
                    upload_id=upload_id, overrides=request,
                )
                response = ReconstructResponse(job_id=job, space_id=sid, status="QUEUED")
            if receipt and session:
                files.submitted(receipt, response.job_id)
                files.clean(session, known=record is not None)
            return response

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
                pending = self._pending.get(row["space_id"])
                if pending and pending.job_id == job_id:
                    self._pending.pop(row["space_id"])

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
            clean_scratch(self._job_work_dir(job_id), "job")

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
                    if self._reconcile_published(task):
                        continue
                    self.db.update_job(task.job_id, status="FAILED", stage_label=STAGE_LABELS["FAILED"],
                                       error_code="ERR_STORAGE" if isinstance(exc, OSError) else "ERR_RECONSTRUCTION_FAILED",
                                       error_message=str(exc), eta_sec=None)
                except Exception:
                    logger.exception("Could not persist terminal state for %s", task.job_id)
            finally:
                with self._lock:
                    if self._pending.get(task.space_id) is task:
                        self._pending.pop(task.space_id)
                with self.capacity_lock:
                    self.workspace_reservation = (0, 0)
                self._queue.task_done()

    def _reconcile_published(self, task: _QueuedTask) -> bool:
        try:
            m = self.vault.read_manifest(task.space_id)
        except KeepSpaceError:
            return False
        if m.publication != "final" or m.completed_job_id != task.job_id:
            return False
        self.db.reconcile_publication(task.job_id, task.space_id, STAGE_LABELS["COMPLETED"])
        return True

    def _complete(self, task: _QueuedTask, ctx: JobContext) -> None:
        for delay in (0, .05, .2):
            if delay:
                sleep(delay)
            try:
                self.db.update_job(task.job_id, status="COMPLETED", stage_label=STAGE_LABELS["COMPLETED"],
                                   progress=100.0, stage_progress=100.0, eta_sec=0, log_tail=ctx.log_tail())
                return
            except Exception:
                logger.exception("Final job status delayed for %s", task.job_id)
        if not self._reconcile_published(task):
            raise RuntimeError("Could not confirm publication")

    def _check_workspace(self, task: _QueuedTask) -> None:
        """Budget one running solve. Recheck here since the upload can wait in the queue."""
        if task.engine_name == "mock":
            return
        data, vault = self.settings.resolved_data_dir, self.vault.vault_dir
        params = task.params
        count, edge = params["target_frames"], params["max_image_edge"]
        raw = task.raw_video_path.stat().st_size
        # Selected + candidate JPEGs, COLMAP database, intermediate PLY export.
        scratch = count * edge**2 * 2 + params["max_splats"] * 256
        publication = params["max_splats"] * 66 + 4 * 1024**2
        if not task.is_reconstruct and task.raw_video_path.stat().st_dev != vault.stat().st_dev:
            publication += raw
        same = data.stat().st_dev == vault.stat().st_dev
        with self.capacity_lock:
            chunks = raw_copies = 0
            for rec in self.db.list_uploads(status="uploading"):
                size, chunk = rec["total_size"], rec["chunk_size"]
                received = sum(min(chunk, size - i * chunk) for i in rec["received_chunks"])
                chunks += max(0, size - received) + size
                raw_copies += size * 2
            data_peak = scratch + (publication if same else 0)
            if (shutil.disk_usage(data).free < data_peak + chunks or
                    (not same and shutil.disk_usage(vault).free < publication + raw_copies)):
                raise EngineError("ERR_INSUFFICIENT_DISK", "请释放重建工作目录或相册的可用空间，原片已保留")
            self.workspace_reservation = (data_peak, data_peak if same else publication)

    def _execute_task(self, task: _QueuedTask) -> None:
        with self._lock:
            if task.job_id in self._cancelled_queued:
                self._cancelled_queued.discard(task.job_id)
                clean_scratch(task.work_dir, "job")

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

        create_scratch(task.work_dir, "job")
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
                clean_scratch(task.work_dir, "job")

                return
            if self._stop_event.is_set():
                clean_scratch(task.work_dir, "job")
                return
            ctx.capture_id = task.capture_id
            ctx.raw_sha256 = task.sha256
            self._active_contexts[task.job_id] = ctx

        try:
            self._check_workspace(task)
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
            if ctx.final_published or self._reconcile_published(task):
                completed = True
                return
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
            if ctx.final_published or self._reconcile_published(task):
                completed = True
                return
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
                capture_id = task.capture_id or result.manifest.capture_id
                if capture_id and raw:
                    space = ctx.vault_dir / task.space_id
                    with storage_lock(space):
                        captures.retire(ctx.vault_dir, capture_id, space / raw, ctx.settings.resolved_data_dir)
        finally:
            try:
                if completed or ctx.final_published:
                    self._complete(task, ctx)
            finally:
                with self._lock:
                    self._active_contexts.pop(task.job_id, None)
                    if self._pending.get(task.space_id) is task:
                        self._pending.pop(task.space_id)
                if not clean_scratch(task.work_dir, "job"):
                    self.vault.retain_for_review(task.work_dir)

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
