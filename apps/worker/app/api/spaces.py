"""Vault-First spaces, memory pins, photo attachments, and re-computation endpoints."""

from __future__ import annotations

import hashlib
import shutil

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
from app.vault import MAX_ATTACHMENT_BYTES, VaultService, safe_asset_path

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
        # Derived camera poses and sparse points must not outlive an intentional deletion.
        cache = runner.settings.resolved_data_dir / "sfm-cache" / space_id
        if cache.is_dir() and cache.resolve() == cache:
            shutil.rmtree(cache, ignore_errors=True)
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

        _check_revision(payload.base_revision, manifest.revision)
        fields_set = payload.model_fields_set
        if "title" in fields_set and payload.title is not None:
            manifest.title = payload.title
        if "location" in fields_set:
            manifest.location = payload.location
        if "initial_camera" in fields_set and payload.initial_camera is not None:
            manifest.initial_camera = payload.initial_camera

        manifest.revision += 1
        vault.write_manifest(manifest)
        return vault.get_space_detail(space_id)


@router.patch("/{space_id}/pins", response_model=SpaceDetail)
def replace_pins(
    space_id: str,
    payload: PinsUpdateRequest,
    request: Request,
) -> SpaceDetail:
    vault: VaultService = request.app.state.vault
    with storage_lock(vault.resolve_space_dir(space_id)):
        manifest = vault.read_manifest(space_id)
        _check_revision(payload.base_revision, manifest.revision)
        pins = {pin.id: pin for pin in manifest.pins}
        if payload.pins is not None:  # v1 clients
            pins = {pin.id: pin for pin in payload.pins}
        pending_frames = {}
        for op in payload.changes or []:
            current = pins.get(op.id)
            if current == op.after:
                continue
            changed_id = op.id
            if current == op.before:
                if op.after is None:
                    pins.pop(op.id, None)
                else:
                    pins[op.id] = op.after
            elif op.after is not None:
                # Same pin edited twice, or an offline edit raced a deletion.
                # Stable ID makes a lost-response replay safe.
                key = "conflict_" + hashlib.sha256(op.after.model_dump_json().encode()).hexdigest()[:24]
                pins.setdefault(key, op.after.model_copy(update={"id": key}))
                changed_id = key
            if op.after is not None and op.source_frame and op.source_frame != (manifest.coordinate_frame_id or "legacy"):
                pending_frames[changed_id] = op.source_frame
            # If a delete conflicts with another user's edit, keep the edit.
        if len(pins) > MAX_PINS_PER_SPACE:
            raise KeepSpaceError("ERR_PIN_LIMIT_EXCEEDED", "Merge exceeds 100 pins. Keep both copies until resolved.", 400,
                                 {"limit": MAX_PINS_PER_SPACE, "received": len(pins)})
        updated = list(pins.values())
        if updated != manifest.pins:
            positions = {p.id: p.position for p in manifest.pins}
            manifest.unplaced_pins = {p.id: manifest.unplaced_pins[p.id] for p in updated
                                      if p.id in manifest.unplaced_pins and positions.get(p.id) == p.position}
            manifest.unplaced_pins.update(pending_frames)
            manifest.pins = updated
            manifest.revision += 1
            vault.write_manifest(manifest)
        return vault.get_space_detail(space_id)


def _check_revision(base: int | None, current: int) -> None:
    if base is not None and base != current:
        raise KeepSpaceError("ERR_REVISION_CONFLICT", "空间已更新，请合并最新修改", 409, {"revision": current})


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


@router.get("/{space_id}/versions")
def list_versions(space_id: str, request: Request):
    from app import versions
    vault = request.app.state.vault
    space = vault.resolve_space_dir(space_id)
    with storage_lock(space):
        current = vault.read_manifest(space_id)
        entries = []
        root = safe_asset_path(space, "versions")
        if root.is_dir():
            for path in root.iterdir():
                try:
                    entries.append(versions.load_version(space, path.name))
                except KeepSpaceError:
                    continue
        if current.model_version and not any(m.model_version == current.model_version for m in entries):
            entries.append(current)
        return {"versions": [
            {"version": m.model_version, "active": m.model_version == current.model_version,
             "publication": m.publication, "reconstruction": m.reconstruction}
            for m in sorted(entries, key=lambda x: x.reconstruction.created_at, reverse=True)
        ]}


@router.post("/{space_id}/versions/{version}/restore", response_model=SpaceDetail)
def restore_version(space_id: str, version: str, request: Request):
    from app.versions import restore

    with request.app.state.job_runner.idle_space(space_id) as space:
        restore(space, version)
        return request.app.state.vault.get_space_detail(space_id)
