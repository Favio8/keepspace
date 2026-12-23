"""Vault-First spaces, memory pins, photo attachments, and re-computation endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Body, Depends, File, Query, Request, UploadFile, status
from starlette.concurrency import run_in_threadpool

from app.errors import KeepSpaceError
from app.pairing import require_auth
from app.schemas import (
    AttachmentUploadResponse,
    PinsUpdateRequest,
    ReconstructRequest,
    ReconstructResponse,
    SpaceDeleteResponse,
    SpaceDetail,
    SpaceListResponse,
    SpaceUpdateRequest,
)
from app.services.job_runner import JobRunner
from app.storage import storage_lock
from app.vault import MAX_ATTACHMENT_BYTES, VaultService

router = APIRouter(
    prefix="/api/spaces",
    tags=["spaces"],
    dependencies=[Depends(require_auth)],
)

MAX_PINS_PER_SPACE = 100


@router.get("", response_model=SpaceListResponse)
def list_spaces(
    request: Request,
    q: str | None = Query(default=None),
) -> SpaceListResponse:
    vault: VaultService = request.app.state.vault
    spaces = vault.list_spaces(query=q)
    return SpaceListResponse(spaces=spaces, total=len(spaces))


@router.get("/{space_id}", response_model=SpaceDetail)
def get_space(space_id: str, request: Request) -> SpaceDetail:
    vault: VaultService = request.app.state.vault
    return vault.get_space_detail(space_id)


@router.delete("/{space_id}", response_model=SpaceDeleteResponse)
def delete_space(space_id: str, request: Request) -> SpaceDeleteResponse:
    vault: VaultService = request.app.state.vault
    runner: JobRunner = request.app.state.job_runner
    with runner.idle_space(space_id):
        vault.delete_space(space_id)
    return SpaceDeleteResponse(space_id=space_id)


@router.patch("/{space_id}", response_model=SpaceDetail)
def update_space(
    space_id: str,
    payload: SpaceUpdateRequest,
    request: Request,
) -> SpaceDetail:
    vault: VaultService = request.app.state.vault
    with storage_lock(vault.resolve_space_dir(space_id)):
        manifest = vault.read_manifest(space_id)

        fields_set = payload.model_fields_set
        if "title" in fields_set and payload.title is not None:
            manifest.title = payload.title
        if "location" in fields_set:
            manifest.location = payload.location
        if "initial_camera" in fields_set and payload.initial_camera is not None:
            manifest.initial_camera = payload.initial_camera

        vault.write_manifest(manifest)
    return vault.get_space_detail(space_id)


@router.patch("/{space_id}/pins", response_model=SpaceDetail)
def replace_pins(
    space_id: str,
    payload: PinsUpdateRequest,
    request: Request,
) -> SpaceDetail:
    if len(payload.pins) > MAX_PINS_PER_SPACE:
        raise KeepSpaceError(
            code="ERR_PIN_LIMIT_EXCEEDED",
            message=f"A space can hold at most {MAX_PINS_PER_SPACE} memory pins (received {len(payload.pins)})",
            status_code=400,
            details={"limit": MAX_PINS_PER_SPACE, "received": len(payload.pins)},
        )

    vault: VaultService = request.app.state.vault
    with storage_lock(vault.resolve_space_dir(space_id)):
        manifest = vault.read_manifest(space_id)
        manifest.pins = payload.pins
        vault.write_manifest(manifest)
    return vault.get_space_detail(space_id)


@router.post(
    "/{space_id}/attachments",
    response_model=AttachmentUploadResponse,
    status_code=status.HTTP_201_CREATED,
)
async def upload_attachment(
    space_id: str,
    request: Request,
    file: UploadFile = File(...),
) -> AttachmentUploadResponse:
    vault: VaultService = request.app.state.vault
    data = await file.read(MAX_ATTACHMENT_BYTES + 1)
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise KeepSpaceError(
            code="ERR_INVALID_PAYLOAD",
            message=f"Attachment exceeds maximum allowed size of {MAX_ATTACHMENT_BYTES} bytes",
            status_code=422,
        )
    return await run_in_threadpool(vault.save_attachment, space_id, file.filename, data)


@router.post("/{space_id}/reconstruct", response_model=ReconstructResponse)
def reconstruct_space(
    space_id: str,
    request: Request,
    payload: ReconstructRequest = Body(default_factory=ReconstructRequest),
) -> ReconstructResponse:
    runner: JobRunner = request.app.state.job_runner
    return runner.submit_reconstruct_job(space_id, payload)
