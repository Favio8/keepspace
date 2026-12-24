"""Atomic Vault space exporter with .bak backup swap for re-computation."""

from __future__ import annotations

import logging
import os
import shutil
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory

from app.db import utc_iso_now
from app.engines.base import (
    ExportResult,
    FrameExtractionResult,
    JobContext,
    PoseEstimationResult,
    TrainingResult,
)
from app.schemas import ReconstructionMeta, SpaceAssets, SpaceLocation, SpaceManifest
from app.storage import replace_file, retry_locked, storage_lock
from app.vault import atomic_write_manifest, load_manifest, safe_asset_path

logger = logging.getLogger("keepspace.export")


def _snapshot(source: Path, copy: Path, *, ctx: JobContext | None = None, sync: bool = False) -> None:
    # All swaps replace directory entries. A hard link retains the previous
    # bytes without copying an entire scene on filesystems that support it.
    try:
        os.link(source, copy)
    except OSError:
        if not sync and ctx is None:
            shutil.copy2(source, copy)
            return
        with source.open("rb") as src, copy.open("xb") as dst:
            while buf := src.read(1024 * 1024):
                if ctx is not None:
                    ctx.check_cancelled()
                dst.write(buf)
            dst.flush()
            if sync:
                os.fsync(dst.fileno())


def _swap(stage: Path, target: Path, undo: ExitStack) -> None:
    if target.exists():
        previous = stage.with_name(stage.name + ".previous")
        _snapshot(target, previous)
        replace_file(stage, target)
        undo.callback(replace_file, previous, target)
    else:
        replace_file(stage, target)
        undo.callback(target.unlink, missing_ok=True)


def finalize_space_export(
    ctx: JobContext,
    *,
    frames: FrameExtractionResult,
    poses: PoseEstimationResult,
    training: TrainingResult,
    duration_sec: float,
    is_preview: bool = False,
) -> ExportResult:
    """Atomically publish reconstruction outputs into vault/{space_id}/."""
    if is_preview and (ctx.is_reconstruct or ctx.preview_published):
        raise ValueError("A preview may only create a new space")
    root = ctx.vault_dir.resolve()
    root.mkdir(parents=True, exist_ok=True)
    space_dir = root / ctx.space_id
    if space_dir.parent != root or space_dir.resolve() != space_dir:
        raise ValueError("Invalid export directory")
    name = training.splat_path.name
    if training.splat_path.suffix.lower() not in {".spz", ".ply", ".splat"}:
        raise ValueError("Invalid splat extension")
    meta = ReconstructionMeta(
        engine=ctx.engine_name, preset=ctx.preset,
        frames_used=poses.registered_images if poses.registered_images > 0 else len(frames.selected_frames),
        splat_count=training.splat_count, psnr=training.psnr,
        duration_sec=round(duration_sec, 2), created_at=utc_iso_now(),
    )
    ctx.check_cancelled()
    with TemporaryDirectory(dir=root, prefix=".export-", ignore_cleanup_errors=True) as folder:
        stage = Path(folder)
        shutil.copy2(training.splat_path, stage / name)
        cover = frames.cover_path
        if cover and cover.is_file():
            shutil.copy2(cover, stage / "cover.jpg")
        if ctx.log_path.is_file():
            shutil.copy2(ctx.log_path, stage / "job.log")

        if not (ctx.is_reconstruct or ctx.preview_published):
            assets = SpaceAssets(splat=name, cover="cover.jpg" if (stage / "cover.jpg").is_file() else None)
            if frames.ambient_audio_path and frames.ambient_audio_path.is_file():
                assets.ambient_audio = "ambient.m4a"
                shutil.copy2(frames.ambient_audio_path, stage / assets.ambient_audio)
            if ctx.raw_video_path.is_file():
                assets.raw_video = "raw/capture" + (ctx.raw_video_path.suffix.lower() or ".mp4")
                (stage / "raw").mkdir()
                # Prefer a zero-copy hard link on the same filesystem (the source
                # recording was already fsynced on merge); fall back to chunked
                # cancellable copy + fsync across devices.
                _snapshot(ctx.raw_video_path, stage / assets.raw_video, ctx=ctx, sync=True)
            manifest = SpaceManifest(
                id=ctx.space_id, title=ctx.title, captured_at=ctx.captured_at,
                location=SpaceLocation.model_validate(ctx.location) if ctx.location else None,
                assets=assets, reconstruction=meta, initial_camera=poses.initial_camera,
            )
            atomic_write_manifest(stage, manifest)
            with storage_lock(space_dir), ctx.publishing(is_preview=is_preview):
                if space_dir.exists():
                    raise FileExistsError(space_dir)
                retry_locked(lambda: stage.rename(space_dir))
        else:
            with storage_lock(space_dir):
                # Share the entire read/modify/write transaction with PATCH.
                manifest = load_manifest(space_dir)
                old = safe_asset_path(space_dir, manifest.assets.splat)
                if old.suffix.lower() not in {".spz", ".ply", ".splat"}:
                    raise ValueError("Invalid previous splat extension")
                target = safe_asset_path(space_dir, name)
                # Re-reconstruction creates a brand new COLMAP coordinate frame
                # for both same-engine and cross-engine runs (except mock->mock
                # which reuses the identical demo frame). Progressive preview ->
                # final keeps the preview frame and any user camera edits.
                refresh_view = ctx.is_reconstruct and (
                    manifest.reconstruction.engine != ctx.engine_name or ctx.engine_name != "mock"
                )
                manifest.assets.splat = name
                manifest.reconstruction = meta
                if refresh_view:
                    manifest.initial_camera = poses.initial_camera
                if ctx.is_reconstruct and old.is_file():
                    _snapshot(old, stage / "backup")
                with ctx.publishing(), ExitStack() as undo:
                    if (stage / "backup").exists():
                        _swap(stage / "backup", old.with_name(old.name + ".bak"), undo)
                    _swap(stage / name, target, undo)
                    if refresh_view and (stage / "cover.jpg").is_file():
                        _swap(stage / "cover.jpg", safe_asset_path(space_dir, "cover.jpg"), undo)
                        manifest.assets.cover = "cover.jpg"
                    if (stage / "job.log").is_file():
                        _swap(stage / "job.log", safe_asset_path(space_dir, "job.log"), undo)
                    atomic_write_manifest(space_dir, manifest)
                    undo.pop_all()
                if old != target:
                    try:
                        retry_locked(lambda: old.unlink(missing_ok=True))
                    except OSError as exc:
                        logger.warning("Committed export but could not remove %s: %s", old, exc)

    return ExportResult(space_id=ctx.space_id, manifest=manifest, duration_sec=duration_sec)
