"""Strict Pydantic v2 schemas matching docs/CONTRACTS.md v1.0 1:1."""

from __future__ import annotations

from datetime import datetime
import math
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.config import EngineName

# ---------------------------------------------------------------------------
# Standard Error Envelope
# ---------------------------------------------------------------------------


class ErrorBody(BaseModel):
    code: str
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


class ErrorResponse(BaseModel):
    error: ErrorBody


# ---------------------------------------------------------------------------
# Vault Manifest Models (CONTRACTS.md Section 1.2)
# ---------------------------------------------------------------------------

Vec3 = tuple[float, float, float]


def _iso_timestamp(value: str) -> str:
    try:
        datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("Expected an ISO-8601 date or timestamp") from exc
    return value


def _photo_path(value: str) -> str:
    folder, _, name = value.partition("/")
    stem, _, extension = name.rpartition(".")
    if (
        folder != "attachments" or not stem.strip() or name.startswith(".") or ".." in name
        or any(char in '/\\:*?"<>|' for char in name)
        or extension.lower() not in {"jpg", "jpeg", "png", "webp"}
    ):
        raise ValueError("Expected a single image filename under attachments/")
    return value


IsoTimestamp = Annotated[str, AfterValidator(_iso_timestamp)]
PhotoPath = Annotated[str, StringConstraints(max_length=255, pattern=r"^[^\p{Cc}]+$"), AfterValidator(_photo_path)]


class SpaceLocation(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    name: str | None = Field(default=None, max_length=120)
    lat: float | None = Field(default=None, ge=-90.0, le=90.0)
    lng: float | None = Field(default=None, ge=-180.0, le=180.0)


class SpaceAssets(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    splat: str = Field(..., min_length=1)
    ambient_audio: str | None = None
    cover: str | None = None
    raw_video: str | None = None


class ReconstructionMeta(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    # A phone-exported album is readable by the desktop. "device" describes
    # its origin only and is deliberately not a selectable Worker engine.
    engine: EngineName | Literal["device"]
    preset: Literal["fast", "balanced", "high", "custom"]
    partial: bool = False
    registration_ratio: float | None = None
    frames_used: int = Field(..., ge=0)
    splat_count: int = Field(..., ge=0)
    psnr: float | None = None
    duration_sec: float = Field(..., ge=0.0)
    created_at: IsoTimestamp


class CameraPose(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    position: list[float] = Field(..., min_length=3, max_length=3)
    target: list[float] = Field(..., min_length=3, max_length=3)
    up: list[float] = Field(..., min_length=3, max_length=3)
    fov: float = Field(..., ge=20.0, le=120.0)


    @model_validator(mode="after")
    def valid_orientation(self):
        view = [a - b for a, b in zip(self.target, self.position)]
        length, up = math.hypot(*view), math.hypot(*self.up)
        if min(length, up) <= 1e-9 or not math.isfinite(length + up):
            raise ValueError("Camera requires a viewing direction and a nonzero up vector")
        cosine = sum(a / length * (b / up) for a, b in zip(view, self.up))
        if abs(cosine) >= 1 - 1e-12:
            raise ValueError("Camera up vector parallel to viewing direction")
        return self


class MemoryPin(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    id: str = Field(..., min_length=1, max_length=64)
    position: list[float] = Field(..., min_length=3, max_length=3)
    title: str = Field(..., min_length=1, max_length=100)
    note: str = Field(default="", max_length=2000)
    photos: list[PhotoPath] = Field(default_factory=list, max_length=5)
    created_at: IsoTimestamp


class PinReceipt(BaseModel):
    pin_id: str
    outcome: Literal["applied", "conflict", "kept_remote", "deleted"]
    fingerprint: str


class SpaceManifest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    schema_version: Literal["1.0"] = "1.0"
    revision: int = Field(default=0, ge=0)
    model_version: str | None = None
    coordinate_frame_id: str | None = None
    publication: Literal["preview", "final"] = "final"
    unplaced_pins: dict[str, str] = Field(default_factory=dict)
    pin_receipts: dict[str, PinReceipt] = Field(default_factory=dict)
    model_sha256: str | None = None
    capture_id: str | None = None
    raw_sha256: str | None = None
    completed_job_id: str | None = None
    id: str = Field(..., min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    title: str = Field(..., min_length=1, max_length=60)
    captured_at: IsoTimestamp
    location: SpaceLocation | None = None
    assets: SpaceAssets
    reconstruction: ReconstructionMeta
    initial_camera: CameraPose
    pins: list[MemoryPin] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def unique_pins(self):
        if len({p.id for p in self.pins}) != len(self.pins):
            raise ValueError("Duplicate pin ids. Preserve the original before repairing this manifest.")
        return self


# ---------------------------------------------------------------------------
# Health & Pairing Models (CONTRACTS.md Section 2.2)
# ---------------------------------------------------------------------------


class HealthResponse(BaseModel):
    node_id: str | None = None
    status: Literal["ok"] = "ok"
    version: str
    engine: str
    mock_mode: bool


class NodeEndpoint(BaseModel):
    kind: Literal["usb", "lan", "tailscale", "tunnel", "custom"]
    url: str
    label: str


class RemoteAccessStatus(BaseModel):
    tailscale_ip: str | None
    tailscale_url: str | None
    tunnel_state: Literal["stopped", "starting", "running", "error"]
    tunnel_mode: Literal["quick", "named"]
    tunnel_url: str | None
    custom_url: str | None
    cloudflared_available: bool
    keep_awake: bool
    vault_auth_enforced: bool
    last_error: str | None


class RemoteSettingsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    keep_awake: bool = True
    auto_start_tunnel: bool = False


class PairingInfoResponse(BaseModel):
    node_id: str | None = None
    node_name: str
    lan_ip: str
    port: int
    base_url: str
    token: str
    qr_payload: str
    endpoints: list[NodeEndpoint]
    remote: RemoteAccessStatus
    engine: str
    mock_mode: bool
    available_engines: list[str]
    presets: dict[str, dict[str, dict[str, int]]] = Field(default_factory=dict)
    cloud_cleanup_pending: bool = False
    gpu_info: str
    cpu_percent: float
    memory_percent: float
    disk_free_bytes: int
    disk_total_bytes: int
    vault_path: str
    version: str


# ---------------------------------------------------------------------------
# Chunked Upload Models (CONTRACTS.md Section 2.3)
# ---------------------------------------------------------------------------

DEFAULT_CHUNK_SIZE = 5_242_880
MIN_CHUNK_SIZE = 1_024
MAX_CHUNK_SIZE = 20_971_520
MAX_UPLOAD_TOTAL_SIZE = 2_147_483_648
MAX_TOTAL_CHUNKS = 2_048
SpaceTitle = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class UploadInitRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    total_size: int = Field(..., ge=1, le=MAX_UPLOAD_TOTAL_SIZE)
    chunk_size: int = Field(default=DEFAULT_CHUNK_SIZE, ge=MIN_CHUNK_SIZE, le=MAX_CHUNK_SIZE)
    sha256: str | None = Field(default=None, max_length=128)
    title: SpaceTitle | None = None
    captured_at: IsoTimestamp | None = None
    location: SpaceLocation | None = None
    include_embedded_location: bool = True
    extract_audio: bool = True
    preset: Literal["fast", "balanced", "high", "custom"] = "balanced"
    engine: EngineName | None = None
    # Checked explicitly in service so > 180 raises 400 ERR_VIDEO_TOO_LONG per CONTRACTS.md
    duration_sec: float | None = Field(default=None, ge=0.0)

    @model_validator(mode="after")
    def _validate_chunk_count(self) -> UploadInitRequest:
        total_chunks = math.ceil(self.total_size / self.chunk_size)
        if total_chunks > MAX_TOTAL_CHUNKS:
            raise ValueError(
                f"Upload requires {total_chunks} chunks, exceeding maximum of {MAX_TOTAL_CHUNKS}"
            )
        return self


class UploadInitResponse(BaseModel):
    upload_id: str
    chunk_size: int
    total_chunks: int
    received_chunks: list[int]
    expires_at: str
    warnings: list[str]


class UploadStatusResponse(BaseModel):
    upload_id: str
    status: Literal["uploading", "completed", "expired"]
    filename: str
    total_size: int
    chunk_size: int
    total_chunks: int
    received_chunks: list[int]
    received_bytes: int


class ChunkUploadResponse(BaseModel):
    upload_id: str
    index: int
    size: int
    received_chunks: list[int]
    total_chunks: int


class UploadCompleteRequest(BaseModel):
    sha256: str | None = None


class UploadCompleteResponse(BaseModel):
    archived: bool = False
    upload_id: str
    # The stable job_id is also the capture ID used by older phones to verify the original.
    job_id: str
    active_job_id: str | None = None
    space_id: str
    status: str
    sha256: str


# ---------------------------------------------------------------------------
# Jobs Models (CONTRACTS.md Section 2.4)
# ---------------------------------------------------------------------------

JobState = Literal[
    "QUEUED",
    "EXTRACTING",
    "SFM",
    "TRAINING",
    "EXPORTING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
]


class JobStatus(BaseModel):
    job_id: str
    space_id: str
    title: str
    engine: str
    preset: str
    status: JobState
    stage_label: str
    progress: float
    stage_progress: float
    eta_sec: int | None
    error_code: str | None
    error_message: str | None
    log_tail: list[str]
    created_at: str
    updated_at: str


class JobListResponse(BaseModel):
    jobs: list[JobStatus]


class JobCancelResponse(BaseModel):
    job_id: str
    status: Literal["CANCELLED"] = "CANCELLED"
    message: str = "Job cancelled"


# ---------------------------------------------------------------------------
# Spaces, Pins, Attachments & Reconstruct Models (CONTRACTS.md Section 2.5)
# ---------------------------------------------------------------------------


class SpaceSummary(BaseModel):
    snapshot_id: str | None = None
    revision: int = 0
    model_version: str | None = None
    publication: str = "final"
    id: str
    title: str
    captured_at: str
    location: SpaceLocation | None
    cover_url: str | None
    splat_url: str
    ambient_audio_url: str | None
    pin_count: int
    has_raw_video: bool
    reconstruction: ReconstructionMeta


class SpaceListResponse(BaseModel):
    spaces: list[SpaceSummary]
    total: int


class SpaceUrls(BaseModel):
    splat: str
    ambient_audio: str | None
    cover: str | None
    raw_video: str | None


class SpaceDetail(SpaceManifest):
    model_config = ConfigDict(extra="ignore")

    has_raw_video: bool
    urls: SpaceUrls
    snapshot_id: str | None = None
    pin_receipts: dict[str, PinReceipt] = Field(default_factory=dict, exclude=True)
    applied_changes: dict[str, PinReceipt] = Field(default_factory=dict)


class SpaceUpdateRequest(BaseModel):
    base_revision: int | None = Field(None, ge=0)
    title: SpaceTitle | None = None
    location: SpaceLocation | None = None
    initial_camera: CameraPose | None = None


class SpaceDeleteResponse(BaseModel):
    deleted: Literal[True] = True
    space_id: str
    original: Literal["retained", "purged"] | None = None
    capture_id: str | None = None


class PinChange(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    operation_id: str | None = Field(None, min_length=1, max_length=100)
    reposition: bool = False
    source_frame: str | None = Field(None, max_length=128)
    before: MemoryPin | None
    after: MemoryPin | None


class PinsUpdateRequest(BaseModel):
    base_revision: int | None = Field(None, ge=0)
    pins: list[MemoryPin] | None = None
    changes: list[PinChange] | None = Field(None, max_length=200)

    @model_validator(mode="after")
    def validate_edits(self):
        if (self.pins is None) == (self.changes is None):
            raise ValueError("Provide either pins or changes")
        items = self.pins or self.changes or []
        if len({item.id for item in items}) != len(items):
            raise ValueError("Duplicate pin ids")
        if self.changes is not None and self.base_revision is None:
            raise ValueError("Incremental edits require base_revision")
        op_ids = [op.operation_id for op in self.changes or [] if op.operation_id]
        if len(set(op_ids)) != len(op_ids):
            raise ValueError("Duplicate operation ids")
        for op in self.changes or []:
            if op.reposition and (not op.source_frame or op.after is None):
                raise ValueError("Repositioning needs a target frame and position")
            if any(pin and pin.id != op.id for pin in (op.before, op.after)):
                raise ValueError("Inconsistent pin id")
        return self


class AttachmentUploadResponse(BaseModel):
    path: str
    url: str
    size: int
    content_type: str


class ReconstructRequest(BaseModel):
    engine: EngineName | None = None
    preset: Literal["fast", "balanced", "high", "custom"] | None = None
    target_frames: int | None = Field(default=None, ge=30, le=200)
    max_splats: int | None = Field(default=None, ge=100_000, le=1_500_000)
    iterations: int | None = Field(default=None, ge=1_000, le=50_000)


class ReconstructResponse(BaseModel):
    job_id: str
    space_id: str
    status: str
