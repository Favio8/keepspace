"""Chunked resumable video upload endpoints."""

from __future__ import annotations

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


@router.put("/{upload_id}/chunk/{index}", response_model=ChunkUploadResponse)
async def upload_chunk(
    upload_id: str,
    index: int,
    request: Request,
    x_chunk_sha256: str | None = Header(default=None, alias="X-Chunk-SHA256"),
) -> ChunkUploadResponse:
    service: UploadService = request.app.state.upload_service
    body = bytearray()
    async for block in request.stream():
        if len(body) + len(block) > MAX_CHUNK_SIZE:
            raise KeepSpaceError("ERR_INVALID_PAYLOAD", "Chunk too large", 422)
        body.extend(block)
    return await run_in_threadpool(service.put_chunk, upload_id, index, bytes(body), x_chunk_sha256)


@router.post("/{upload_id}/complete", response_model=UploadCompleteResponse)
def complete_upload(
    upload_id: str,
    request: Request,
    payload: UploadCompleteRequest = Body(default_factory=UploadCompleteRequest),
) -> UploadCompleteResponse:
    service: UploadService = request.app.state.upload_service
    return service.complete_upload(upload_id, payload)
