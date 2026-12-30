"""Chunked resumable video upload endpoints."""

from __future__ import annotations

import hashlib

from fastapi import APIRouter, Body, Depends, Header, Request, status

from starlette.concurrency import run_in_threadpool

from app.errors import KeepSpaceError
from app.pairing import require_auth
from app.schemas import (
    MAX_CHUNK_SIZE,
    ChunkUploadResponse,
    UploadCompleteRequest,
    UploadCompleteResponse,
    UploadInitRequest,
    UploadInitResponse,
    UploadStatusResponse,
)
from app.services.upload_service import UploadService

router = APIRouter(
    prefix="/api/uploads",
    tags=["uploads"],
    dependencies=[Depends(require_auth)],
)


@router.post("/init", response_model=UploadInitResponse, status_code=status.HTTP_201_CREATED)
def init_upload(payload: UploadInitRequest, request: Request) -> UploadInitResponse:
    service: UploadService = request.app.state.upload_service
    return service.init_upload(payload)


@router.get("/{upload_id}", response_model=UploadStatusResponse)
def get_upload_status(upload_id: str, request: Request) -> UploadStatusResponse:
    service: UploadService = request.app.state.upload_service
    return service.get_upload(upload_id)


@router.get("/{upload_id}/receipt", response_model=UploadCompleteResponse)
def get_upload_receipt(upload_id: str, request: Request) -> UploadCompleteResponse:
    """Check an older phone's receipt without merging chunks or scheduling work."""
    service: UploadService = request.app.state.upload_service
    return service.get_receipt(upload_id)


@router.delete("/{upload_id}")
def cancel_upload(upload_id: str, request: Request) -> dict[str, str | bool]:
    """Release only an unfinished transfer. Published originals and jobs are separate."""
    service: UploadService = request.app.state.upload_service
    cleaned = service.cancel_upload(upload_id)
    return {"upload_id": upload_id, "cancelled": True, "cleaned": cleaned}


@router.put("/{upload_id}/chunk/{index}", response_model=ChunkUploadResponse)
async def upload_chunk(
    upload_id: str,
    index: int,
    request: Request,
    x_chunk_sha256: str | None = Header(default=None, alias="X-Chunk-SHA256"),
) -> ChunkUploadResponse:
    service: UploadService = request.app.state.upload_service
    tmp_path, expected = await run_in_threadpool(service.prepare_chunk_temp, upload_id, index)
    max_bytes = min(expected, MAX_CHUNK_SIZE)
    hasher = hashlib.sha256()
    size = 0
    try:
        try:
            handle = open(tmp_path, "wb", buffering=256 * 1024)
        except FileNotFoundError as exc:
            raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Upload session is no longer active", 422) from exc
        with handle:
            async for block in request.stream():
                if not block:
                    continue
                size += len(block)
                if size > max_bytes:
                    raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Chunk too large", 422)
                hasher.update(block)
                await run_in_threadpool(handle.write, block)
        return await run_in_threadpool(
            service.commit_chunk_file,
            upload_id,
            index,
            tmp_path,
            size,
            hasher.hexdigest(),
            x_chunk_sha256,
        )
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


@router.post("/{upload_id}/complete", response_model=UploadCompleteResponse)
def complete_upload(
    upload_id: str,
    request: Request,
    payload: UploadCompleteRequest = Body(default_factory=UploadCompleteRequest),
) -> UploadCompleteResponse:
    service: UploadService = request.app.state.upload_service
    return service.complete_upload(upload_id, payload)
