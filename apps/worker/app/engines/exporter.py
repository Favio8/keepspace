"""Atomic Vault space exporter with .bak backup swap for re-computation."""

from __future__ import annotations

import json
import secrets
import os
import shutil
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory

from app import versions
from app.db import utc_iso_now
from app.engines.base import (
    ExportResult,
    FrameExtractionResult,
    JobContext,
    PoseEstimationResult,
    TrainingResult,
)
from app.schemas import ReconstructionMeta, SpaceAssets, SpaceLocation, SpaceManifest
from app.storage import retry_locked, storage_lock, sync_directory
from app.vault import atomic_write_manifest, load_manifest, safe_asset_path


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
        registration_ratio=poses.registered_images / poses.total_images if poses.total_images else None,
        partial=bool(poses.total_images and poses.registered_images / poses.total_images < ctx.settings.sfm_min_registration_ratio),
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

        if poses.alignment is not None:
            from app.engines.registration import trajectory
            (stage / "alignment.json").write_text(json.dumps(trajectory(poses, frames)), encoding="utf-8")
        version = "v" + secrets.token_hex(8)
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
                model_version=version, coordinate_frame_id=version, revision=1,
                capture_id=ctx.capture_id, raw_sha256=ctx.raw_sha256,
                completed_job_id=None if is_preview else ctx.job_id,
                publication="preview" if is_preview else "final", model_sha256=versions.digest(stage / name),
            )
            atomic_write_manifest(stage, manifest)
            for item in stage.iterdir():
                if item.is_file():
                    with item.open("r+b") as stream:
                        os.fsync(stream.fileno())
            if (stage / "raw").exists():
                sync_directory(stage / "raw")
            sync_directory(stage)
            with storage_lock(space_dir), ctx.publishing(is_preview=is_preview):
                if space_dir.exists():
                    raise FileExistsError(space_dir)
                retry_locked(lambda: stage.rename(space_dir))
                sync_directory(root)
        else:
            with storage_lock(space_dir):
                # Share the entire read/modify/write transaction with PATCH.
                manifest = load_manifest(space_dir)
                old = safe_asset_path(space_dir, manifest.assets.splat)
                if old.suffix.lower() not in {".spz", ".ply", ".splat"}:
                    raise ValueError("Invalid previous splat extension")
                previous = manifest.model_copy(deep=True)
                same_frame = (not ctx.is_reconstruct or
                              manifest.reconstruction.engine == ctx.engine_name == "mock" or
                              bool(poses.registered_frame and poses.registered_frame == manifest.coordinate_frame_id))
                if not same_frame:
                    versions.change_frame(manifest, version)
                    manifest.initial_camera = poses.initial_camera
                else:
                    manifest.coordinate_frame_id = manifest.coordinate_frame_id or "legacy"
                manifest.model_version = version
                manifest.completed_job_id = ctx.job_id
                manifest.publication = "final"
                manifest.revision += 1
                manifest.reconstruction = meta
                cover = stage / "cover.jpg"
                if (same_frame or not cover.is_file()) and previous.assets.cover:
                    cover = safe_asset_path(space_dir, previous.assets.cover)
                with ctx.publishing(), ExitStack() as undo:
                    versions_root = space_dir / "versions"
                    if not versions_root.exists():
                        def remove_empty():
                            try:
                                versions_root.rmdir()
                            except OSError:
                                pass
                        undo.callback(remove_empty)
                    if old.is_file():
                        preserved = versions.preserve_legacy(space_dir, previous)
                        if preserved:
                            undo.callback(shutil.rmtree, preserved, ignore_errors=True)
                    published = versions.publish(space_dir, manifest, stage / name, cover,
                                                 stage / "alignment.json", stage / "job.log")
                    undo.callback(shutil.rmtree, published, ignore_errors=True)
                    atomic_write_manifest(space_dir, manifest)
                    undo.pop_all()
                    sync_directory(space_dir)
                versions.aliases(space_dir, manifest, previous, ctx.is_reconstruct)

    return ExportResult(space_id=ctx.space_id, manifest=manifest, duration_sec=duration_sec)
