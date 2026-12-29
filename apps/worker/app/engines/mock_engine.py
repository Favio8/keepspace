"""Fast MockEngine for rapid E2E/UI development without COLMAP/Brush binaries."""

from __future__ import annotations

import shutil
import time
from pathlib import Path

from app.engines.base import (
    DEFAULT_CAMERA,
    BaseReconstructionEngine,
    ExportResult,
    FrameExtractionResult,
    JobContext,
    PoseEstimationResult,
    TrainingResult,
)
from app.engines.exporter import finalize_space_export
from app.engines.filters import count_ply_vertices
from app.media import (
    extract_ambient_audio_ffmpeg,
    extract_cover_ffmpeg,
    generate_demo_ambient_audio,
    generate_warm_cover,
    resolve_binary,
    write_fallback_ply,
)


class MockEngine(BaseReconstructionEngine):
    """Sub-second mock engine copying demo scene.ply with real cover/audio extraction."""

    name = "mock"

    def extract_frames(self, ctx: JobContext) -> FrameExtractionResult:
        delay = ctx.settings.mock_stage_delay_sec
        ctx.report_stage("EXTRACTING", 10.0)
        ctx.log("MockEngine: preparing cover thumbnail and ambient audio...")
        ctx.sleep_cancellable(delay)

        frames_dir = ctx.work_dir / "images"
        frames_dir.mkdir(parents=True, exist_ok=True)
        cover_path = ctx.work_dir / "cover.jpg"
        ambient_path: Path | None = None

        ffmpeg_bin = resolve_binary(ctx.settings.ffmpeg_path)
        if not ctx.is_reconstruct:
            if ffmpeg_bin and ctx.raw_video_path.is_file():
                if extract_cover_ffmpeg(ffmpeg_bin, ctx.raw_video_path, cover_path):
                    ctx.log("MockEngine: extracted real video thumbnail via FFmpeg")
                else:
                    generate_warm_cover(cover_path)
                    ctx.log("MockEngine: fallback warm cover generated via Pillow")
            else:
                generate_warm_cover(cover_path)
                ctx.log("MockEngine: generated warm cover via Pillow")

            if ctx.extract_audio:
                candidate_audio = ctx.work_dir / "ambient.m4a"
                if ffmpeg_bin and ctx.raw_video_path.is_file():
                    if extract_ambient_audio_ffmpeg(ffmpeg_bin, ctx.raw_video_path, candidate_audio):
                        ambient_path = candidate_audio
                        ctx.log("MockEngine: extracted crossfaded ambient audio via FFmpeg")
                    elif generate_demo_ambient_audio(candidate_audio, ffmpeg_bin):
                        ambient_path = candidate_audio
                        ctx.log("MockEngine: synthesized fallback ambient room tone via FFmpeg")
                elif ffmpeg_bin and generate_demo_ambient_audio(candidate_audio, ffmpeg_bin):
                    ambient_path = candidate_audio

        target_frames = int(ctx.params.get("target_frames", ctx.settings.target_frames))
        selected = [frames_dir / f"frame_{idx:04d}.jpg" for idx in range(target_frames)]
        ctx.report_stage("EXTRACTING", 100.0)
        return FrameExtractionResult(
            frames_dir=frames_dir,
            selected_frames=selected,
            cover_path=cover_path if cover_path.is_file() else None,
            ambient_audio_path=ambient_path,
        )

    def estimate_poses(
        self, ctx: JobContext, frames: FrameExtractionResult
    ) -> PoseEstimationResult:
        delay = ctx.settings.mock_stage_delay_sec
        ctx.report_stage("SFM", 25.0)
        ctx.log(
            f"MockEngine: simulating COLMAP pose estimation for {len(frames.selected_frames)} frames"
        )
        ctx.sleep_cancellable(delay)
        ctx.report_stage("SFM", 100.0)
        return PoseEstimationResult(
            dataset_dir=ctx.work_dir,
            sparse_dir=None,
            registered_images=len(frames.selected_frames),
            total_images=len(frames.selected_frames),
            initial_camera=DEFAULT_CAMERA.model_copy(deep=True),
        )

    def train_splats(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
    ) -> TrainingResult:
        delay = ctx.settings.mock_stage_delay_sec
        export_dir = ctx.work_dir / "export"
        export_dir.mkdir(parents=True, exist_ok=True)
        splat_dest = export_dir / "scene.ply"

        for pct in (20.0, 60.0, 95.0):
            ctx.report_stage("TRAINING", pct)
            ctx.log(f"MockEngine: training 3D Gaussian Splats ({pct:.0f}%)")
            ctx.sleep_cancellable(delay)

        sample_ply = ctx.samples_dir / "demo_scene" / "scene.ply"
        demo_dir = ctx.settings.keepspace_demo_dir
        if demo_dir and (demo_dir / "scene.ply").is_file():
            sample_ply = demo_dir / "scene.ply"
        if sample_ply.is_file():
            shutil.copy2(sample_ply, splat_dest)
        else:
            write_fallback_ply(splat_dest)

        splat_count = count_ply_vertices(splat_dest)
        ctx.report_stage("TRAINING", 100.0)
        return TrainingResult(splat_path=splat_dest, splat_count=splat_count, psnr=None)

    def compress_export(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
        training: TrainingResult,
    ) -> ExportResult:
        ctx.report_stage("EXPORTING", 40.0)
        ctx.log("MockEngine: publishing scene and manifest atomically to vault")
        elapsed = max(0.01, time.monotonic() - ctx.started_monotonic)
        result = finalize_space_export(
            ctx,
            frames=frames,
            poses=poses,
            training=training,
            duration_sec=elapsed,
        )
        ctx.report_stage("EXPORTING", 100.0)
        return result
