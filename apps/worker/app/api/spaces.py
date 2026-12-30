"""Vault-First spaces, memory pins, photo attachments, and re-computation endpoints."""

from __future__ import annotations

import hashlib
import shutil
import struct
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import APIRouter, Body, Depends, File, Query, Request, UploadFile, status
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse

from app.errors import KeepSpaceError
from app.pairing import require_auth
from app.schemas import (
    AttachmentUploadResponse,
    MemoryPin,
    PinReceipt,
    PinsUpdateRequest,
    ReconstructRequest,
    ReconstructResponse,
    SpaceDeleteResponse,
    SpaceDetail,
    SpaceListResponse,
    SpaceUpdateRequest,
)
from app.services import captures
from app.services.job_runner import JobRunner
from app.storage import storage_lock
from app.vault import MAX_ATTACHMENT_BYTES, VaultService, safe_asset_path, snapshot_id
from app.versions import digest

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


@router.get("/{space_id}/mobile-model")
def mobile_model(space_id: str, snapshot: str, request: Request, max_points: int = 500_000):
    """On-demand transfer for models too large to load through an offline WebView."""
    from app.engines.mobile_model import derive_mobile_copy

    if max_points not in (250_000, 500_000):
        raise KeepSpaceError("ERR_INVALID_PAYLOAD", "手机模型支持 25 万或 50 万点", 422)
    vault = request.app.state.vault
    temporary = TemporaryDirectory(dir=request.app.state.settings.resolved_data_dir, prefix=".mobile-")
    try:
        with storage_lock(vault.resolve_space_dir(space_id)):
            m = vault.read_manifest(space_id)
            if snapshot_id(m) != snapshot:
                raise KeepSpaceError("ERR_REVISION_CONFLICT", "模型已经更新，请重新下载", 409)
            source = vault.resolve_vault_file(space_id, m.assets.splat)
            if m.model_sha256 and digest(source) != m.model_sha256:
                raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "模型需要修复", 409)
            target = Path(temporary.name) / ("model" + source.suffix)
            try:
                count = derive_mobile_copy(
                    source, target, max_points=max_points,
                    anchors=[pin.position for pin in m.pins if pin.id not in m.unplaced_pins],
                )
            except (ValueError, EOFError, IndexError, struct.error) as exc:
                raise KeepSpaceError("ERR_INVALID_PAYLOAD", "模型格式不支持生成手机副本", 422) from exc
        return FileResponse(
            target,
            media_type="application/octet-stream",
            headers={
                "X-Model-SHA256": digest(target),
                "X-Model-Count": str(count),
                "Cache-Control": "private, no-store",
            },
            background=BackgroundTask(temporary.cleanup),
        )
    except BaseException:
        temporary.cleanup()
        raise


@router.get("/{space_id}/cache-proof")
def cache_proof(space_id: str, request: Request, include_original: bool = False):
    """Explicit eviction must not discard the last known good model on a phone."""
    vault = request.app.state.vault
    with storage_lock(vault.resolve_space_dir(space_id)):
        m = vault.read_manifest(space_id)
        model = vault.resolve_vault_file(space_id, m.assets.splat)
        actual = digest(model)
        if not model.stat().st_size or (m.model_sha256 and m.model_sha256 != actual):
            raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "电脑上的模型需要修复", 409)
        audio = m.assets.ambient_audio
        raw = None
        if include_original and m.publication == "final" and m.assets.raw_video:
            raw = digest(vault.resolve_vault_file(space_id, m.assets.raw_video))
            if raw != m.raw_sha256:
                raise KeepSpaceError("ERR_CHECKSUM_MISMATCH", "原片校验未通过", 409)
        return {
            "snapshot_id": snapshot_id(m),
            "model_sha256": actual,
            "raw_sha256": raw,
            "publication": m.publication,
            "engine": m.reconstruction.engine,
            "partial": m.reconstruction.partial,
            "capture_id": m.capture_id,
            "completed_job_id": m.completed_job_id,
            "space_id": space_id,
            "audio": digest(vault.resolve_vault_file(space_id, audio)) if audio else None,
        }


@router.delete("/{space_id}", response_model=SpaceDeleteResponse, response_model_exclude_none=True)
def delete_space(space_id: str, request: Request, purge_original: bool = False) -> SpaceDeleteResponse:
    vault: VaultService = request.app.state.vault
    runner: JobRunner = request.app.state.job_runner
    with runner.idle_space(space_id) as space:
        manifest = vault.read_manifest(space_id)
        receipt = SpaceDeleteResponse(space_id=space_id)
        if not purge_original:
            captures.retain_before_delete(space, manifest)
        elif manifest.capture_id:
            captures.purge_retained(
                vault.vault_dir,
                manifest.capture_id,
                space_id,
                runner.settings.resolved_data_dir,
                manifest.raw_sha256,
            )
        if manifest.assets.raw_video or manifest.capture_id:
            receipt.original = "purged" if purge_original else "retained"
            receipt.capture_id = manifest.capture_id
        vault.delete_space(space_id)
        # Derived camera poses and sparse points must not outlive an intentional deletion.
        cache = runner.settings.resolved_data_dir / "sfm-cache" / space_id
        if cache.is_dir() and cache.resolve() == cache:
            shutil.rmtree(cache, ignore_errors=True)
    return receipt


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


def merge_pin_fields(
    before: MemoryPin | None, local: MemoryPin, remote: MemoryPin | None
) -> MemoryPin | None:
    """None means two different edits to a field, or an edit racing creation/deletion."""
    if before is None or remote is None:
        return None
    updates = {}
    for field in ("title", "note", "position", "photos", "created_at"):
        base, left, right = (getattr(p, field) for p in (before, local, remote))
        if left == base:
            continue
        if right != base and right != left:
            return None
        updates[field] = left
    return remote.model_copy(update=updates)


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
        frame = manifest.coordinate_frame_id or "legacy"
        pending = dict(manifest.unplaced_pins)
        if payload.pins is not None:  # v1 clients
            pending = {
                p.id: pending[p.id]
                for p in payload.pins
                if p.id in pending and p.id in pins and pins[p.id].position == p.position
            }
            pins = {pin.id: pin for pin in payload.pins}
        acknowledgements = {}
        new_receipts = {}
        for op in payload.changes or []:
            current = pins.get(op.id)
            op_id = op.operation_id
            fingerprint = hashlib.sha256(op.model_dump_json().encode()).hexdigest()
            if op_id and (prior := manifest.pin_receipts.get(op_id)):
                if prior.fingerprint != fingerprint:
                    raise KeepSpaceError(
                        "ERR_OPERATION_CONFLICT", "Operation already has different content", 409
                    )
                acknowledgements[op_id] = prior
                continue
            actual = op.id
            outcome = "applied"
            if op.after is None:
                if current is None or current == op.before:
                    pins.pop(op.id, None)
                    pending.pop(op.id, None)
                    outcome = "deleted"
                else:
                    outcome = "kept_remote"
            else:
                result = op.after
                if current != op.before and current != op.after:
                    merged = merge_pin_fields(op.before, op.after, current)
                    if merged is None:
                        # Keep a stable destination for the editor's subsequent operations.
                        key = op_id or op.after.model_dump_json()
                        actual = "conflict_" + hashlib.sha256(key.encode()).hexdigest()[:24]
                        result = op.after.model_copy(update={"id": actual})
                        if actual in pins and pins[actual] != result:
                            raise KeepSpaceError("ERR_OPERATION_CONFLICT", "Conflict copy has changed", 409)
                        outcome = "conflict"
                    else:
                        result = merged
                pins[actual] = result
                moving = not current or result.position != current.position or actual != op.id
                if op.reposition or moving:
                    if op.source_frame and op.source_frame != frame:
                        pending[actual] = op.source_frame
                    else:
                        pending.pop(actual, None)
            if op_id:
                receipt = PinReceipt(pin_id=actual, outcome=outcome, fingerprint=fingerprint)
                new_receipts[op_id] = acknowledgements[op_id] = receipt
        if len(pins) > MAX_PINS_PER_SPACE:
            raise KeepSpaceError(
                "ERR_PIN_LIMIT_EXCEEDED",
                "Merge exceeds 100 pins. Keep both copies until resolved.",
                400,
                {"limit": MAX_PINS_PER_SPACE, "received": len(pins)},
            )
        updated = list(pins.values())
        if updated != manifest.pins or pending != manifest.unplaced_pins or new_receipts:
            manifest.unplaced_pins = pending
            manifest.pins = updated
            manifest.pin_receipts.update(new_receipts)
            manifest.revision += 1
            vault.write_manifest(manifest)
        detail = vault.get_space_detail(space_id)
        detail.applied_changes = acknowledgements
        return detail


def _check_revision(base: int | None, current: int) -> None:
    if base is not None and base != current:
        raise KeepSpaceError(
            "ERR_REVISION_CONFLICT", "空间已更新，请合并最新修改", 409, {"revision": current}
        )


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
        return {
            "versions": [
                {
                    "version": m.model_version,
                    "active": m.model_version == current.model_version,
                    "publication": m.publication,
                    "reconstruction": m.reconstruction,
                }
                for m in sorted(entries, key=lambda x: x.reconstruction.created_at, reverse=True)
            ]
        }


@router.post("/{space_id}/versions/{version}/restore", response_model=SpaceDetail)
def restore_version(space_id: str, version: str, request: Request, restore_camera: bool = False):
    from app.versions import restore

    with request.app.state.job_runner.idle_space(space_id) as space:
        restore(space, version, restore_camera=restore_camera)
        return request.app.state.vault.get_space_detail(space_id)
