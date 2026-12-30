"""Chunked resumable video upload service with SHA-256 verification and disk guard."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import secrets
import shutil
import threading
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from time import monotonic
from typing import TYPE_CHECKING, Any

from app.config import Settings
from app.db import WorkerDB, utc_iso_now
from app.errors import KeepSpaceError
from app.media import probe_video_metadata
from app.schemas import (
    MAX_TOTAL_CHUNKS,
    ChunkUploadResponse,
    UploadCompleteRequest,
    UploadCompleteResponse,
    UploadInitRequest,
    UploadInitResponse,
    UploadStatusResponse,
)
from app.services.captures import archive, purge_retained, read_capture, verify
from app.storage import clean_scratch, create_scratch, replace_file, storage_lock, validate_layout
from app.vault import VaultService, atomic_write_bytes, generate_space_id, safe_asset_path

if TYPE_CHECKING:
    from app.services.job_runner import JobRunner

MAX_VIDEO_DURATION_SEC = 180.0
MIN_RECOMMENDED_DURATION_SEC = 10.0
MAX_MISSING_CHUNKS_DETAIL = 64

logger = logging.getLogger("keepspace.uploads")


def get_free_disk_bytes(path: Path) -> int:
    """Return available free bytes for the filesystem containing `path`."""
    return int(shutil.disk_usage(path).free)


def _same_filesystem(vault: Path, data: Path) -> bool:
    return vault.stat().st_dev == data.stat().st_dev


@contextmanager
def capture_locks(space: Path, session: Path | None) -> Iterator[None]:
    """Completion, explicit recovery and deletion share the same ordered stripes."""
    locks = {storage_lock(space)}
    if session is not None:
        locks.add(storage_lock(session))
    with ExitStack() as stack:
        for lock in sorted(locks, key=id):
            stack.enter_context(lock)
        yield


class UploadFiles:
    """Storage shared by normal completion and recovery from a retained original."""

    def __init__(self, settings: Settings, vault: VaultService) -> None:
        self.settings = settings
        self.vault = vault

    def directory(self, upload_id: str) -> Path:
        if not isinstance(upload_id, str) or not re.fullmatch(r"upl_[a-zA-Z0-9_-]+", upload_id):
            raise KeepSpaceError("ERR_NOT_FOUND", "Invalid upload session", 404)
        path = self.settings.resolved_data_dir / "uploads" / upload_id
        if path.resolve() != path:
            raise KeepSpaceError("ERR_NOT_FOUND", "Invalid upload session", 404)
        return path

    def receipt_path(self, upload_id: str) -> Path:
        self.directory(upload_id)
        return safe_asset_path(self.vault.vault_dir, f"_receipts/{upload_id}.json")

    def receipt(self, upload_id: str) -> dict | None:
        path = self.receipt_path(upload_id)
        try:
            record = json.loads(path.read_bytes())
            if (record["upload_id"] != upload_id
                    or record["status"] != "completed"
                    or not re.fullmatch(r"job_[a-f0-9]{12}", record["job_id"])
                    or not re.fullmatch(r"job_[a-f0-9]{12}", record.get("last_job_id", record["job_id"]))
                    or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"])):
                raise ValueError
            self.vault.validate_space_id(record["space_id"])
            status = UploadStatusResponse.model_validate(record, strict=True)
            if not 0 < status.total_chunks <= MAX_TOTAL_CHUNKS or status.total_size != status.received_bytes:
                raise ValueError
            return record
        except FileNotFoundError:
            return None
        except (KeyError, TypeError, ValueError, OSError) as exc:
            raise KeepSpaceError("ERR_STORAGE", "Upload receipt needs recovery", 409) from exc

    def submitted(self, record: dict, job_id: str) -> None:
        # A receipt is an allocation of stable IDs until the queue transaction succeeds.
        # Losing this last write cannot roll back a committed job. The DB, capture and
        # manifest still provide independent evidence when the client retries.
        try:
            atomic_write_bytes(
                self.receipt_path(record["upload_id"]),
                json.dumps(dict(record, submitted=True, last_job_id=job_id)).encode(),
            )
        except (OSError, KeepSpaceError):
            logger.exception("Could not persist the submission marker for %s", record["upload_id"])

    def clean(self, path: Path, *, known: bool = False) -> bool:
        if clean_scratch(path, "upload", legacy_upload=known):
            return True
        self.vault.retain_for_review(path)
        return False


class UploadService:
    """Manages resumable multi-chunk uploads and triggers reconstruction jobs."""

    def __init__(self, settings: Settings, db: WorkerDB, job_runner: JobRunner) -> None:
        self.settings = settings
        self.db = db
        self.job_runner = job_runner
        self.files = UploadFiles(settings, job_runner.vault)
        self._cleanup_lock = threading.Lock()
        self._next_cleanup = 0.0

    def _upload_dir(self, upload_id: str) -> Path:
        return self.files.directory(upload_id)

    def _receipt_path(self, upload_id: str) -> Path:
        return self.files.receipt_path(upload_id)

    def _receipt(self, upload_id: str) -> dict | None:
        return self.files.receipt(upload_id)

    def _chunks_dir(self, upload_id: str) -> Path:
        return self._upload_dir(upload_id) / "chunks"

    def _chunk_path(self, upload_id: str, index: int) -> Path:
        return self._chunks_dir(upload_id) / f"{index:06d}.part"

    def _scan_received_chunks(self, upload_id: str) -> tuple[list[int], int]:
        cdir = self._chunks_dir(upload_id)
        if not cdir.is_dir():
            return [], 0
        indices: list[int] = []
        total_bytes = 0
        for part in cdir.iterdir():
            if part.is_file() and part.suffix == ".part":
                try:
                    idx = int(part.stem)
                except ValueError:
                    continue
                indices.append(idx)
                total_bytes += part.stat().st_size
        indices.sort()
        return indices, total_bytes

    def init_upload(self, req: UploadInitRequest) -> UploadInitResponse:
        # WSL detection can take seconds. Never hold the disk reservation lock while probing.
        self.settings.preflight_engine(req.engine)
        # Serialize the disk check with publication of the new reservation.
        with self._cleanup_lock:
            if monotonic() >= self._next_cleanup:
                self.cleanup_expired_uploads()
            with self.job_runner.capacity_lock:
                return self._reserve_upload(req)

    def _reserve_upload(self, req: UploadInitRequest) -> UploadInitResponse:
        vault, data = self.settings.resolved_vault_dir, self.settings.resolved_data_dir
        validate_layout(data, vault)
        vault.mkdir(parents=True, exist_ok=True)
        data.mkdir(parents=True, exist_ok=True)
        shared = _same_filesystem(vault, data)
        multiplier = 3 if shared else 2
        required_bytes = multiplier * req.total_size
        remaining = 0
        vault_pending = 0
        for active in self.db.list_uploads(status="uploading"):
            if not self._expired(active):
                size, chunk = active["total_size"], active["chunk_size"]
                received = sum(min(chunk, size - i * chunk) for i in active["received_chunks"])
                # Chunks stay on disk until the verified merge has been published.
                remaining += max(0, size - received) + size
                # On a separate volume the retained capture and published raw copy
                # can coexist. Never spend another pending session's reservation.
                vault_pending += size * 2
        scratch, publishing = self.job_runner.workspace_reservation
        data_free = get_free_disk_bytes(data) - remaining - scratch
        vault_free = get_free_disk_bytes(vault) - (remaining if shared else vault_pending) - publishing
        free_bytes = max(0, min(vault_free, data_free))
        if free_bytes < required_bytes:
            raise KeepSpaceError(
                code="ERR_INSUFFICIENT_DISK",
                message=(
                    f"Insufficient disk space: {free_bytes} bytes free, "
                    f"requires at least {required_bytes} bytes ({multiplier}x upload size)"
                ),
                status_code=507,
                details={"free_bytes": free_bytes, "required_bytes": required_bytes},
            )

        # Duration guard (> 180s -> 400 ERR_VIDEO_TOO_LONG; < 10s -> warning)
        warnings: list[str] = []
        if req.duration_sec is not None:
            if req.duration_sec > MAX_VIDEO_DURATION_SEC:
                raise KeepSpaceError(
                    code="ERR_VIDEO_TOO_LONG",
                    message=(
                        f"Video duration {req.duration_sec:.1f}s exceeds maximum "
                        f"limit of {int(MAX_VIDEO_DURATION_SEC)}s"
                    ),
                    status_code=400,
                    details={
                        "duration_sec": req.duration_sec,
                        "max_duration_sec": MAX_VIDEO_DURATION_SEC,
                    },
                )
            if req.duration_sec < MIN_RECOMMENDED_DURATION_SEC:
                warnings.append("VIDEO_TOO_SHORT")

        total_chunks = math.ceil(req.total_size / req.chunk_size)
        if total_chunks > MAX_TOTAL_CHUNKS:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Upload requires {total_chunks} chunks, exceeding maximum of {MAX_TOTAL_CHUNKS}",
                status_code=422,
                details={"total_chunks": total_chunks, "max_total_chunks": MAX_TOTAL_CHUNKS},
            )
        captured_at = req.captured_at or utc_iso_now()
        title = (req.title or "").strip()
        if not title:
            loc_name = req.location.name if req.location and req.location.name else ""
            date_label = captured_at[:10]
            title = f"{date_label} {loc_name}".strip()[:60] or f"Space {date_label}"

        upload_id = f"upl_{secrets.token_hex(6)}"
        expires_at = (
            datetime.now().astimezone() + timedelta(hours=self.settings.upload_ttl_hours)
        ).isoformat(timespec="seconds")

        engine_name = req.engine or self.settings.reconstruction_engine
        create_scratch(self._upload_dir(upload_id), "upload")
        self.db.create_upload(
            {
                "upload_id": upload_id,
                "status": "uploading",
                "filename": Path(req.filename).name or "capture.mp4",
                "total_size": req.total_size,
                "chunk_size": req.chunk_size,
                "total_chunks": total_chunks,
                "expected_sha256": req.sha256.lower() if req.sha256 else None,
                "title": title,
                "captured_at": captured_at,
                "location": req.location.model_dump() if req.location else None,
                "include_embedded_location": req.include_embedded_location,
                "extract_audio": req.extract_audio,
                "preset": req.preset,
                "engine": engine_name,
                "duration_sec": req.duration_sec,
                "received_chunks": [],
                "warnings": warnings,
                "expires_at": expires_at,
            }
        )
        return UploadInitResponse(
            upload_id=upload_id,
            chunk_size=req.chunk_size,
            total_chunks=total_chunks,
            received_chunks=[],
            expires_at=expires_at,
            warnings=warnings,
        )

    @staticmethod
    def _expired(rec: dict[str, Any]) -> bool:
        try:
            return datetime.fromisoformat(rec["expires_at"]).astimezone() <= datetime.now().astimezone()
        except (OSError, ValueError, TypeError, OverflowError):
            return True

    def _require_upload(self, upload_id: str) -> dict[str, Any]:
        rec = self.db.get_upload(upload_id)
        if rec is None or rec["status"] == "expired" or (rec["status"] == "uploading" and self._expired(rec)):
            # The Vault survives queue DB loss. Never synthesize an affirmative
            # acknowledgement here; completion rechecks the actual recording.
            receipt = self._receipt(upload_id)
            if receipt:
                vault = self.job_runner.vault
                space = vault.resolve_space_dir(receipt["space_id"], must_exist=False)
                if (receipt.get("submitted") or receipt.get("closed")
                        or (vault.vault_dir / "_captures" / receipt["job_id"] / "capture.json").is_file()
                        or (space / "manifest.json").is_file()):
                    return receipt
        if rec is None:
            raise KeepSpaceError(
                code="ERR_NOT_FOUND",
                message=f"Upload session '{upload_id}' not found",
                status_code=404,
            )
        if rec["status"] == "expired" or (rec["status"] == "uploading" and self._expired(rec)):
            raise KeepSpaceError("ERR_UPLOAD_EXPIRED", "Upload session expired. Start a new upload.", 410)
        return rec

    def get_upload(self, upload_id: str) -> UploadStatusResponse:
        with storage_lock(self._upload_dir(upload_id)):
            return self._get_upload(upload_id)

    def cancel_upload(self, upload_id: str) -> bool:
        session = self._upload_dir(upload_id)
        with storage_lock(session):
            # Even a not-yet-submitted receipt can own the only recoverable
            # original. Leave it and its staging files to explicit recovery.
            record = self.db.get_upload(upload_id)
            if (self._receipt(upload_id) or self.db.get_upload_result(upload_id)
                    or (record and record["status"] == "completed")):
                raise KeepSpaceError("ERR_SPACE_BUSY", "原片已进入归档流程，不能作为未完成上传取消", 409)
            if not record:
                raise KeepSpaceError("ERR_NOT_FOUND", "找不到上传会话", 404)
            if record["status"] != "expired":
                self.db.update_upload_status(upload_id, "expired")
            # A Windows handle held by an in-flight PUT can delay physical
            # cleanup. Its commit will be rejected and the sweeper will retry.
            return self.files.clean(session, known=True)

    def get_receipt(self, upload_id: str) -> UploadCompleteResponse:
        session = self._upload_dir(upload_id)
        with storage_lock(session):
            known = self._receipt(upload_id) or self.db.get_upload_result(upload_id)
            if not known:
                raise KeepSpaceError("ERR_NOT_FOUND", "该上传还没有归档回执", 404)
            space = self.job_runner.vault.resolve_space_dir(known["space_id"], must_exist=False)
        with capture_locks(space, session):
            result, _ = self._completion_record(upload_id)
            if not result or result["space_id"] != known["space_id"]:
                raise KeepSpaceError("ERR_STORAGE", "上传回执已变化，请重试", 409)
            return self._replay(result, UploadCompleteRequest())

    def _get_upload(self, upload_id: str) -> UploadStatusResponse:
        rec = self._require_upload(upload_id)

        if rec["status"] == "uploading":
            previous = self._receipt(upload_id)
            if previous and (previous.get("submitted") or previous.get("closed")):
                # A pre-upgrade receipt may disagree with the SQLite row. In
                # that case replay completion, never prompt a full re-upload.
                rec = previous
        if rec["status"] == "uploading":
            received, received_bytes = self._scan_received_chunks(upload_id)
        else:
            received = list(range(rec["total_chunks"])) if rec["status"] == "completed" else rec["received_chunks"]
            received_bytes = rec["total_size"] if rec["status"] == "completed" else 0

        return UploadStatusResponse(
            upload_id=rec["upload_id"],
            status=rec["status"],
            filename=rec["filename"],
            total_size=rec["total_size"],
            chunk_size=rec["chunk_size"],
            total_chunks=rec["total_chunks"],
            received_chunks=received,
            received_bytes=received_bytes,
        )

    def prepare_chunk_temp(self, upload_id: str, index: int) -> tuple[Path, int]:
        """Validate session/index and allocate a staging temp file for streaming writes."""
        with storage_lock(self._upload_dir(upload_id)):
            rec = self._require_upload(upload_id)
            if rec["status"] != "uploading":
                raise KeepSpaceError(
                    code="ERR_INVALID_PAYLOAD",
                    message=f"Upload session '{upload_id}' is in status '{rec['status']}'",
                    status_code=422,
                )
            if index < 0 or index >= rec["total_chunks"]:
                raise KeepSpaceError(
                    code="ERR_INVALID_PAYLOAD",
                    message=f"Chunk index {index} out of range [0, {rec['total_chunks'] - 1}]",
                    status_code=422,
                )
            expected = min(rec["chunk_size"], rec["total_size"] - index * rec["chunk_size"])
            cdir = self._chunks_dir(upload_id)
            cdir.mkdir(parents=True, exist_ok=True)
            tmp_path = cdir / f"{index:06d}.part.{secrets.token_hex(4)}.tmp"
            return tmp_path, expected

    def commit_chunk_file(
        self,
        upload_id: str,
        index: int,
        tmp_path: Path,
        size: int,
        actual_sha256: str,
        chunk_sha256: str | None = None,
    ) -> ChunkUploadResponse:
        """Verify streamed chunk size/hash and atomically promote into chunks/{index}.part."""
        with storage_lock(self._upload_dir(upload_id)):
            rec = self._require_upload(upload_id)
            if rec["status"] != "uploading":
                raise KeepSpaceError(
                    code="ERR_INVALID_PAYLOAD",
                    message=f"Upload session '{upload_id}' is in status '{rec['status']}'",
                    status_code=422,
                )
            if index < 0 or index >= rec["total_chunks"]:
                raise KeepSpaceError(
                    code="ERR_INVALID_PAYLOAD",
                    message=f"Chunk index {index} out of range [0, {rec['total_chunks'] - 1}]",
                    status_code=422,
                )
            expected = min(rec["chunk_size"], rec["total_size"] - index * rec["chunk_size"])
            if size != expected:
                raise KeepSpaceError(
                    code="ERR_INVALID_PAYLOAD",
                    message=f"Chunk {index} requires {expected} bytes, got {size}",
                    status_code=422,
                )
            if chunk_sha256 is not None and chunk_sha256.strip():
                expected_hash = chunk_sha256.strip().lower()
                if actual_sha256.lower() != expected_hash:
                    raise KeepSpaceError(
                        code="ERR_CHECKSUM_MISMATCH",
                        message=f"Chunk {index} SHA-256 checksum mismatch",
                        status_code=400,
                        details={
                            "index": index,
                            "expected": expected_hash,
                            "actual": actual_sha256,
                        },
                    )
            target = self._chunk_path(upload_id, index)
            target.parent.mkdir(parents=True, exist_ok=True)
            replace_file(tmp_path, target)
            received_set = set(rec["received_chunks"])
            is_new = index not in received_set
            received_set.add(index)
            received = sorted(received_set)
            if is_new:
                self.db.update_upload_chunks(upload_id, received)
            return ChunkUploadResponse(
                upload_id=upload_id,
                index=index,
                size=size,
                received_chunks=received,
                total_chunks=rec["total_chunks"],
            )

    def put_chunk(
        self,
        upload_id: str,
        index: int,
        data: bytes,
        chunk_sha256: str | None = None,
    ) -> ChunkUploadResponse:
        with storage_lock(self._upload_dir(upload_id)):
            return self._put_chunk(upload_id, index, data, chunk_sha256)

    def _put_chunk(
        self, upload_id: str, index: int, data: bytes, chunk_sha256: str | None
    ) -> ChunkUploadResponse:
        rec = self._require_upload(upload_id)
        if rec["status"] != "uploading":
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Upload session '{upload_id}' is in status '{rec['status']}'",
                status_code=422,
            )
        if index < 0 or index >= rec["total_chunks"]:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Chunk index {index} out of range [0, {rec['total_chunks'] - 1}]",
                status_code=422,
            )
        expected = min(rec["chunk_size"], rec["total_size"] - index * rec["chunk_size"])
        if len(data) != expected:
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Chunk {index} requires {expected} bytes, got {len(data)}",
                status_code=422,
            )

        if chunk_sha256 is not None and chunk_sha256.strip():
            actual_chunk_hash = hashlib.sha256(data).hexdigest()
            if actual_chunk_hash.lower() != chunk_sha256.strip().lower():
                raise KeepSpaceError(
                    code="ERR_CHECKSUM_MISMATCH",
                    message=f"Chunk {index} SHA-256 checksum mismatch",
                    status_code=400,
                    details={
                        "index": index,
                        "expected": chunk_sha256.strip().lower(),
                        "actual": actual_chunk_hash,
                    },
                )

        target = self._chunk_path(upload_id, index)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = target.with_name(f"{target.name}.{secrets.token_hex(4)}.tmp")
        try:
            tmp_path.write_bytes(data)
            replace_file(tmp_path, target)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise
        received_set = set(rec["received_chunks"])
        is_new = index not in received_set
        received_set.add(index)
        received = sorted(received_set)
        if is_new:
            self.db.update_upload_chunks(upload_id, received)
        return ChunkUploadResponse(
            upload_id=upload_id,
            index=index,
            size=len(data),
            received_chunks=received,
            total_chunks=rec["total_chunks"],
        )

    def complete_upload(
        self, upload_id: str, req: UploadCompleteRequest
    ) -> UploadCompleteResponse:
        session = self._upload_dir(upload_id)
        with storage_lock(session):
            previous = self._receipt(upload_id) or self.db.get_upload_result(upload_id)
            if not previous:
                # No space yet. Recovery cannot race the first archive because it
                # must acquire this same session lock before accepting a capture.
                return self._complete_upload(upload_id, req)
            space = self.job_runner.vault.resolve_space_dir(previous["space_id"], must_exist=False)
        with capture_locks(space, session):
            return self._complete_upload(upload_id, req)

    def delete_retained_capture(self, capture_id: str) -> None:
        """Close an interrupted submission before removing its only durable original."""
        vault = self.job_runner.vault
        item, _ = read_capture(vault.vault_dir, capture_id)
        sid = item["space_id"]
        uid = item.get("upload_id")
        space = vault.resolve_space_dir(sid, must_exist=False)
        session = self._upload_dir(uid) if uid else None
        with capture_locks(space, session), self.job_runner.idle_space(sid):
            if (space / "manifest.json").exists():
                raise KeepSpaceError("ERR_SPACE_BUSY", "请在空间中选择是否删除原片", 409)
            current, source = read_capture(vault.vault_dir, capture_id)
            if current != item:
                raise KeepSpaceError("ERR_STORAGE", "原片已变化，请刷新后重试", 409)
            if session:
                record = self.db.get_upload(uid)
                if session.exists() or (record and record["status"] == "uploading"):
                    receipt = self._receipt(uid) or self.db.get_upload_result(uid)
                    if not receipt or (receipt["job_id"], receipt["space_id"], receipt["sha256"]) != (
                        capture_id, sid, item["sha256"],
                    ):
                        raise KeepSpaceError("ERR_STORAGE", "无法确认关联上传，请先检查原片", 409)
                    verify(source, item["sha256"])
                    if record and record["status"] == "uploading":
                        self.db.update_upload_status(uid, "expired")
                    if not self.files.clean(session, known=record is not None):
                        raise KeepSpaceError("ERR_STORAGE", "上传目录仍需检查，已保留原片", 409)
                receipt = self._receipt(uid)
                if receipt and not receipt.get("submitted"):
                    # Closing a failed submission prevents resurrection, without
                    # claiming a job ever existed or an original still exists.
                    if (receipt["job_id"], receipt["space_id"], receipt["sha256"]) != (capture_id, sid, item["sha256"]):
                        raise KeepSpaceError("ERR_STORAGE", "原片与上传回执不匹配", 409)
                    atomic_write_bytes(self._receipt_path(uid), json.dumps(dict(receipt, closed=True)).encode())
            purge_retained(vault.vault_dir, capture_id, sid, self.settings.resolved_data_dir, item["sha256"])

    def _replay(self, result: dict, req: UploadCompleteRequest) -> UploadCompleteResponse:
        uid, cid, sid, digest = (result[k] for k in ("upload_id", "job_id", "space_id", "sha256"))
        if req.sha256 and req.sha256.strip().lower() != digest:
            raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Upload checksum mismatch")

        # Neither the queue DB nor an old submitted marker proves that the
        # recording survived. A user can delete a space and retain its original.
        vault = self.job_runner.vault
        archived = published = False
        try:
            item, source = read_capture(vault.vault_dir, cid)
            if (item["space_id"] == sid and item["sha256"] == digest
                    and item.get("upload_id") in (None, uid)):
                verify(source, digest)
                archived = True
        except (KeepSpaceError, OSError):
            pass
        try:
            manifest = vault.read_manifest(sid)
        except (KeepSpaceError, OSError):
            manifest = None
        if manifest and manifest.capture_id in (None, cid) and manifest.raw_sha256 in (None, digest):
            # A legacy album without a capture ID must own a matching raw
            # file. A separate retained original alone cannot prove its model.
            linked = manifest.capture_id == cid
            if manifest.assets.raw_video and (not archived or not linked):
                try:
                    verify(vault.resolve_vault_file(sid, manifest.assets.raw_video), digest)
                    archived = linked = True
                except (KeepSpaceError, OSError):
                    pass
            if manifest.publication == "final" and linked:
                try:
                    model = vault.resolve_vault_file(sid, manifest.assets.splat)
                    if manifest.model_sha256:
                        verify(model, manifest.model_sha256)
                    published = model.stat().st_size > 0
                except (KeepSpaceError, OSError):
                    pass

        status = "COMPLETED" if published else "RECOVERY_REQUIRED" if archived else "UNAVAILABLE"
        active_job_id = None
        if not published and archived:
            job = self.job_runner.capture_job(sid, cid, result.get("last_job_id", cid))
            if job:
                status = job["status"]
                if status not in ("FAILED", "CANCELLED"):
                    active_job_id = job["job_id"]
        return UploadCompleteResponse(
            upload_id=uid, job_id=cid, space_id=sid, sha256=digest,
            archived=archived, status=status, active_job_id=active_job_id,
        )

    def _completion_record(self, upload_id: str) -> tuple[dict | None, bool]:
        """Return the stable capture receipt and whether a DB submission committed."""
        previous = self._receipt(upload_id)
        committed = self.db.get_upload_result(upload_id)
        if previous and committed and any(previous[k] != committed[k] for k in ("space_id", "sha256")):
            raise KeepSpaceError("ERR_STORAGE", "Conflicting upload receipts", 409)
        return previous or committed, committed is not None

    def _complete_upload(
        self, upload_id: str, req: UploadCompleteRequest
    ) -> UploadCompleteResponse:
        rec = self._require_upload(upload_id)
        previous, committed = self._completion_record(upload_id)
        if committed or rec["status"] == "completed" or (previous and (previous.get("submitted") or previous.get("closed"))):
            if not previous:
                raise KeepSpaceError("ERR_STORAGE", "Upload receipt needs recovery", 409)
            response = self._replay(previous, req)
            if response.archived:
                if rec["status"] == "uploading":
                    # Preview 2 could persist submitted=True before its queue
                    # transaction. Once the original is verified, retire that
                    # stale reservation so a lost response cannot resend bytes.
                    self.db.update_upload_status(upload_id, "completed")
                # A crash between the queue commit and cleanup can leave all chunks behind.
                self.files.clean(self._upload_dir(upload_id), known=committed)
            return response
        if rec["status"] != "uploading":
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message=f"Upload session '{upload_id}' is already '{rec['status']}'",
                status_code=422,
            )

        received, _ = self._scan_received_chunks(upload_id)
        received_set = set(received)
        missing = [i for i in range(rec["total_chunks"]) if i not in received_set]
        if missing:
            details: dict[str, Any] = {"missing_chunks": missing[:MAX_MISSING_CHUNKS_DETAIL]}
            if len(missing) > MAX_MISSING_CHUNKS_DETAIL:
                details["missing_count"] = len(missing)
                details["truncated"] = True
            raise KeepSpaceError(
                code="ERR_MISSING_CHUNKS",
                message=f"Upload incomplete: missing {len(missing)} chunk(s)",
                status_code=400,
                details=details,
            )

        job_id = previous["job_id"] if previous else f"job_{secrets.token_hex(6)}"
        raw_ext = Path(rec["filename"]).suffix.lower() or ".mp4"
        if not re.fullmatch(r"\.[a-z0-9]{1,9}", raw_ext):
            raw_ext = ".mp4"
        # Unverified bytes share the session's lifetime. Once published, only
        # a successful vault export can retire the recording.
        # An interrupted attempt may have left a partial merge under the
        # stable capture ID. Give each attempt a private scratch name.
        merged_tmp = self._upload_dir(upload_id) / f"job_{secrets.token_hex(16)}.merging{raw_ext}"
        merged_final = self.settings.resolved_data_dir / "recordings" / job_id / f"input{raw_ext}"
        hasher = hashlib.sha256()
        merged_size = 0
        with ExitStack() as cleanup:
            with merged_tmp.open("xb") as out:
                cleanup.callback(merged_tmp.unlink, missing_ok=True)
                for idx in range(rec["total_chunks"]):
                    with self._chunk_path(upload_id, idx).open("rb") as src:
                        while buf := src.read(1024 * 1024):
                            hasher.update(buf)
                            out.write(buf)
                            merged_size += len(buf)
                out.flush()
                os.fsync(out.fileno())
            return self._submit_merged(
                rec, req, job_id, merged_tmp, merged_final, merged_size, hasher.hexdigest(),
            )

    def _submit_merged(
        self, rec: dict[str, Any], req: UploadCompleteRequest, job_id: str,
        merged_tmp: Path, merged_final: Path, merged_size: int, actual_sha256: str,
    ) -> UploadCompleteResponse:
        upload_id = rec["upload_id"]
        if merged_size != rec["total_size"]:
            raise KeepSpaceError(
                code="ERR_CHECKSUM_MISMATCH",
                message=(
                    f"Merged file size {merged_size} does not match expected "
                    f"total_size {rec['total_size']}"
                ),
                status_code=400,
                details={"expected_size": rec["total_size"], "actual_size": merged_size},
            )

        for digest in (rec["expected_sha256"], req.sha256):
            expected = (digest or "").strip().lower()
            if expected and actual_sha256 != expected:
                raise KeepSpaceError(
                    code="ERR_CHECKSUM_MISMATCH",
                    message="Merged file SHA-256 does not match expected checksum",
                    status_code=400,
                    details={"expected": expected, "actual": actual_sha256},
                )

        location: dict[str, Any] | None = rec["location"]
        needs_gps = location is None or (
            location.get("lat") is None and location.get("lng") is None
        )
        meta = probe_video_metadata(self.settings.ffmpeg_path, merged_tmp)
        if meta.duration is not None and meta.duration > MAX_VIDEO_DURATION_SEC:
            raise KeepSpaceError(
                "ERR_VIDEO_TOO_LONG", "Video exceeds the 180 second limit", 400,
                {"duration_sec": meta.duration, "max_duration_sec": MAX_VIDEO_DURATION_SEC},
            )
        if rec["include_embedded_location"] and needs_gps and meta.location is not None:
            location = dict(meta.location) | ({"name": location.get("name")} if location else {})

        receipt = self._receipt(upload_id)
        if receipt and receipt["sha256"] != actual_sha256:
            raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "This session already owns another recording")
        if not receipt:
            for _ in range(12):
                space_id = generate_space_id(rec["title"], rec["captured_at"])
                if not (self.settings.resolved_vault_dir / space_id).exists() and not self.db.has_active_job(space_id):
                    break
            else:
                raise KeepSpaceError("ERR_SPACE_BUSY", "Unable to reserve a fresh space ID", 409)
            receipt = dict(upload_id=upload_id, job_id=job_id, space_id=space_id, sha256=actual_sha256,
                           status="completed", filename=rec["filename"], total_size=merged_size,
                           chunk_size=rec["chunk_size"], total_chunks=rec["total_chunks"],
                           received_chunks=list(range(rec["total_chunks"])), received_bytes=merged_size)
            atomic_write_bytes(self._receipt_path(upload_id), json.dumps(receipt).encode())
        space_id = receipt["space_id"]
        upload_dir = self._upload_dir(upload_id)
        if merged_final.resolve() != merged_final:
            raise KeepSpaceError("ERR_STORAGE", "Recording folder is unavailable", 409)
        try:
            vault = self.settings.resolved_vault_dir
            if (vault / "_captures" / job_id).exists():
                data, path = read_capture(vault, job_id)
                if data.get("upload_id") != upload_id or data["space_id"] != space_id:
                    raise KeepSpaceError("ERR_STORAGE", "Conflicting capture identity", 409)
                verify(path, actual_sha256)
            else:
                # Publish before placing anything under the legacy recovery scanner.
                # A crash here can never turn the same upload into a second recovered space.
                archive(vault, merged_tmp, {
                    "capture_id": job_id, "space_id": space_id, "upload_id": upload_id,
                    "sha256": actual_sha256, "title": rec["title"], "captured_at": rec["captured_at"],
                    "location": location, "engine": rec["engine"], "preset": rec["preset"],
                    "extract_audio": rec["extract_audio"],
                })
            merged_final.parent.mkdir(parents=True, exist_ok=True)
            if merged_final.exists():
                verify(merged_final, actual_sha256)
            else:
                replace_file(merged_tmp, merged_final)
            self.settings.check_engine_choice(rec["engine"])
            job = self.job_runner.submit_upload_job(
                job_id=job_id,
                space_id=space_id,
                title=rec["title"],
                captured_at=rec["captured_at"],
                location=location,
                engine_name=rec["engine"],
                preset=rec["preset"],
                extract_audio=rec["extract_audio"],
                raw_video_path=merged_final,
                upload_id=upload_id,
                sha256=actual_sha256,
            )
        except BaseException:
            # Only discard our staging copy if the durable original is verified.
            try:
                data, saved = read_capture(self.settings.resolved_vault_dir, job_id)
                if (merged_final.is_file() and data.get("upload_id") == upload_id
                        and not self.db.get_upload_result(upload_id)):
                    verify(saved, actual_sha256)
                    verify(merged_final, actual_sha256)
                    merged_final.unlink()
                    merged_final.parent.rmdir()
            except (KeepSpaceError, OSError):
                pass
            raise
        self.files.submitted(receipt, job_id)
        self.files.clean(upload_dir, known=True)
        return UploadCompleteResponse(
            archived=True,
            upload_id=upload_id,
            job_id=job_id,
            active_job_id=job_id,
            space_id=space_id,
            status=job["status"],
            sha256=actual_sha256,
        )

    def cleanup_expired_uploads(self) -> int:
        """Expire stale upload sessions past TTL and delete orphaned chunk directories."""
        cleaned = 0
        validate_layout(self.settings.resolved_data_dir, self.settings.resolved_vault_dir)
        active_ids: set[str] = set()

        for rec in self.db.list_uploads(status="uploading"):
            upload_id = rec["upload_id"]
            if self._expired(rec):
                try:
                    folder = self._upload_dir(upload_id)
                except KeepSpaceError:
                    logger.warning("Skipping invalid upload directory for %r", upload_id)
                    continue
                with storage_lock(folder):
                    current = self.db.get_upload(upload_id)
                    if current and current["status"] == "uploading":
                        self.db.update_upload_status(upload_id, "expired")
                        cleaned += int(self.files.clean(folder, known=True))
            else:
                active_ids.add(upload_id)

        uploads_root = self.settings.resolved_data_dir.resolve() / "uploads"
        if uploads_root.is_dir() and uploads_root.resolve() == uploads_root:
            for child in uploads_root.iterdir():
                if child.is_dir() and child.name not in active_ids and child.resolve() == child:
                    with storage_lock(child):
                        current = self.db.get_upload(child.name)
                        if not current or current["status"] != "uploading":
                            cleaned += int(self.files.clean(child, known=current is not None))

        if cleaned:
            logger.info("Cleaned up %d expired/orphaned upload directories", cleaned)
        self._next_cleanup = monotonic() + 15 * 60
        return cleaned
