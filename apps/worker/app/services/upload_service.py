"""Chunked resumable video upload service with SHA-256 verification and disk guard."""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import secrets
import shutil
import threading
from datetime import datetime, timedelta
from pathlib import Path
from time import monotonic
from typing import Any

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
from app.services.job_runner import JobRunner
from app.services.captures import archive, read_capture
from app.storage import replace_file, storage_lock
from app.vault import generate_space_id

MAX_VIDEO_DURATION_SEC = 180.0
MIN_RECOMMENDED_DURATION_SEC = 10.0
MAX_MISSING_CHUNKS_DETAIL = 64

logger = logging.getLogger("keepspace.uploads")


def get_free_disk_bytes(path: Path) -> int:
    """Return available free bytes for the filesystem containing `path`."""
    return int(shutil.disk_usage(path).free)


def _same_filesystem(vault: Path, data: Path) -> bool:
    return vault.stat().st_dev == data.stat().st_dev


class UploadService:
    """Manages resumable multi-chunk uploads and triggers reconstruction jobs."""

    def __init__(self, settings: Settings, db: WorkerDB, job_runner: JobRunner) -> None:
        self.settings = settings
        self.db = db
        self.job_runner = job_runner
        self._cleanup_lock = threading.Lock()
        self._next_cleanup = 0.0

    def _upload_dir(self, upload_id: str) -> Path:
        root = self.settings.resolved_data_dir.resolve() / "uploads"
        path = root / upload_id
        if not re.fullmatch(r"upl_[a-zA-Z0-9_-]+", upload_id) or path.resolve() != path:
            raise KeepSpaceError("ERR_NOT_FOUND", "Invalid upload session", 404)
        return path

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
        # Serialize the disk check with publication of the new reservation.
        with self._cleanup_lock:
            if monotonic() >= self._next_cleanup:
                self.cleanup_expired_uploads()
            return self._reserve_upload(req)

    def _reserve_upload(self, req: UploadInitRequest) -> UploadInitResponse:
        vault, data = self.settings.resolved_vault_dir, self.settings.resolved_data_dir
        vault.mkdir(parents=True, exist_ok=True)
        data.mkdir(parents=True, exist_ok=True)
        shared = _same_filesystem(vault, data)
        multiplier = 3 if shared else 2
        required_bytes = multiplier * req.total_size
        remaining = 0
        for active in self.db.list_uploads(status="uploading"):
            if not self._expired(active):
                size, chunk = active["total_size"], active["chunk_size"]
                received = sum(min(chunk, size - i * chunk) for i in active["received_chunks"])
                # Chunks stay on disk until the verified merge has been published.
                remaining += max(0, size - received) + size
        data_free = get_free_disk_bytes(data) - remaining
        vault_free = get_free_disk_bytes(vault) - (remaining if shared else 0)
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

        self.settings.check_engine_choice(req.engine)
        engine_name = req.engine or self.settings.reconstruction_engine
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

    def _get_upload(self, upload_id: str) -> UploadStatusResponse:
        rec = self._require_upload(upload_id)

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
        with storage_lock(self._upload_dir(upload_id)):
            return self._complete_upload(upload_id, req)

    def _complete_upload(
        self, upload_id: str, req: UploadCompleteRequest
    ) -> UploadCompleteResponse:
        rec = self._require_upload(upload_id)
        if rec["status"] == "completed":
            result = self.db.get_upload_result(upload_id)
            if result:
                if req.sha256 and req.sha256.strip().lower() != result["sha256"]:
                    raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "Upload checksum mismatch")
                try:
                    _, source = read_capture(self.settings.resolved_vault_dir, result["job_id"])
                    with source.open("rb") as handle:
                        archived = hashlib.file_digest(handle, "sha256").hexdigest() == result["sha256"]
                except (KeepSpaceError, OSError):
                    try:
                        manifest = self.job_runner.vault.read_manifest(result["space_id"])
                        source = self.job_runner.vault.resolve_vault_file(result["space_id"], manifest.assets.raw_video or "")
                        with source.open("rb") as handle:
                            archived = hashlib.file_digest(handle, "sha256").hexdigest() == result["sha256"]
                    except (KeepSpaceError, OSError):
                        archived = False
                return UploadCompleteResponse(**result, status="QUEUED", archived=archived)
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

        job_id = f"job_{secrets.token_hex(6)}"
        raw_ext = Path(rec["filename"]).suffix.lower() or ".mp4"
        if not re.fullmatch(r"\.[a-z0-9]{1,9}", raw_ext):
            raw_ext = ".mp4"
        # Unverified bytes share the session's lifetime. Once published, only
        # a successful vault export can retire the recording.
        merged_tmp = self._upload_dir(upload_id) / f"{job_id}.merging{raw_ext}"
        merged_final = self.settings.resolved_data_dir / "recordings" / job_id / f"input{raw_ext}"
        try:
            return self._merge_and_submit(rec, req, job_id, merged_tmp, merged_final)
        finally:
            merged_tmp.unlink(missing_ok=True)

    def _merge_and_submit(
        self, rec: dict[str, Any], req: UploadCompleteRequest, job_id: str,
        merged_tmp: Path, merged_final: Path,
    ) -> UploadCompleteResponse:
        upload_id = rec["upload_id"]
        hasher = hashlib.sha256()
        merged_size = 0
        with open(merged_tmp, "xb") as out:
            for idx in range(rec["total_chunks"]):
                part_path = self._chunk_path(upload_id, idx)
                with open(part_path, "rb") as src:
                    while buf := src.read(1024 * 1024):
                        hasher.update(buf)
                        out.write(buf)
                        merged_size += len(buf)
            out.flush()
            os.fsync(out.fileno())

        actual_sha256 = hasher.hexdigest()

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
        if needs_gps and meta.location is not None:
            location = dict(meta.location) | ({"name": location.get("name")} if location else {})

        space_id = generate_space_id(rec["title"], rec["captured_at"])
        upload_dir = self._upload_dir(upload_id)
        merged_final.parent.mkdir(parents=True, exist_ok=False)
        try:
            replace_file(merged_tmp, merged_final)
            archive(self.settings.resolved_vault_dir, merged_final, {
                "capture_id": job_id, "space_id": space_id, "upload_id": upload_id,
                "sha256": actual_sha256, "title": rec["title"], "captured_at": rec["captured_at"],
                "location": location, "engine": rec["engine"], "preset": rec["preset"],
                "extract_audio": rec["extract_audio"],
            })
            self.job_runner.submit_upload_job(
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
            shutil.rmtree(merged_final.parent, ignore_errors=True)
            raise
        shutil.rmtree(upload_dir, ignore_errors=True)
        return UploadCompleteResponse(
            archived=True,
            upload_id=upload_id,
            job_id=job_id,
            space_id=space_id,
            status="QUEUED",
            sha256=actual_sha256,
        )

    def cleanup_expired_uploads(self) -> int:
        """Expire stale upload sessions past TTL and delete orphaned chunk directories."""
        cleaned = 0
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
                        shutil.rmtree(folder, ignore_errors=True)
                        cleaned += 1
            else:
                active_ids.add(upload_id)

        uploads_root = self.settings.resolved_data_dir.resolve() / "uploads"
        if uploads_root.is_dir() and uploads_root.resolve() == uploads_root:
            for child in uploads_root.iterdir():
                if child.is_dir() and child.name not in active_ids and child.resolve() == child:
                    with storage_lock(child):
                        current = self.db.get_upload(child.name)
                        if not current or current["status"] != "uploading":
                            shutil.rmtree(child, ignore_errors=True)
                            cleaned += 1

        if cleaned:
            logger.info("Cleaned up %d expired/orphaned upload directories", cleaned)
        self._next_cleanup = monotonic() + 15 * 60
        return cleaned
