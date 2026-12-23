"""Background reconstruction job inspection and cancellation endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Request

from app.pairing import require_auth
from app.schemas import JobCancelResponse, JobListResponse, JobStatus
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
