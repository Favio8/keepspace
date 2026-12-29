"""Background reconstruction job inspection and cancellation endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Body, Depends, Query, Request

from app.pairing import require_auth
from app.schemas import (
    JobCancelResponse,
    JobListResponse,
    JobStatus,
    ReconstructRequest,
)
from app.services.job_runner import JobRunner

router = APIRouter(
    prefix="/api/jobs",
    tags=["jobs"],
    dependencies=[Depends(require_auth)],
)


@router.get("", response_model=JobListResponse)
def list_jobs(
    request: Request,
    status: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
) -> JobListResponse:
    runner: JobRunner = request.app.state.job_runner
    return JobListResponse(jobs=runner.list_jobs(status=status, limit=limit))


@router.get("/{job_id}", response_model=JobStatus)
def get_job(job_id: str, request: Request) -> JobStatus:
    runner: JobRunner = request.app.state.job_runner
    return runner.get_job(job_id)


@router.delete("/{job_id}", response_model=JobCancelResponse)
def cancel_job(job_id: str, request: Request) -> JobCancelResponse:
    runner: JobRunner = request.app.state.job_runner
    return runner.cancel_job(job_id)


capture_router = APIRouter(prefix="/api/captures", dependencies=[Depends(require_auth)])


@capture_router.get("")
def pending_captures(request: Request):
    from app.errors import KeepSpaceError
    from app.services import captures

    runner = request.app.state.job_runner
    vault = runner.vault.vault_dir
    entries = []
    directory = captures.root(vault)
    if directory.is_dir():
        for folder in directory.iterdir():
            try:
                item, _ = captures.read_capture(vault, folder.name)
                if runner.db.has_active_job(item["space_id"]):
                    continue
                has_preview = (runner.vault.resolve_space_dir(item["space_id"], must_exist=False) / "manifest.json").exists()
                if has_preview:
                    if runner.vault.read_manifest(item["space_id"]).publication == "final":
                        continue
                entry = {key: item[key] for key in ("capture_id", "space_id", "title", "captured_at", "engine")}
                entries.append({**entry, "has_preview": has_preview})
            except KeepSpaceError:
                continue
    return {"captures": entries, "recovery_folders": sorted(runner.vault.recovery_folders)}


@capture_router.delete("/{capture_id}")
def delete_retained_capture(capture_id: str, request: Request):
    request.app.state.upload_service.delete_retained_capture(capture_id)
    return {"deleted": True, "capture_id": capture_id}


@capture_router.post("/{capture_id}/retry")
def retry_capture(capture_id: str, request: Request, payload: ReconstructRequest = Body(default_factory=ReconstructRequest)):
    return request.app.state.job_runner.retry_capture(capture_id, payload)
