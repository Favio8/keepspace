"""Production BrushEngine: FFmpeg -> Laplacian filter -> COLMAP (CPU) -> Brush (WebGPU)."""

from __future__ import annotations

import gzip
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
from dataclasses import replace
from functools import lru_cache
from pathlib import Path

from PIL import Image, UnidentifiedImageError

from app.engines.base import (
    BaseReconstructionEngine,
    EngineError,
    ExportResult,
    FrameExtractionResult,
    JobCancelledError,
    JobContext,
    PoseEstimationResult,
    TrainingResult,
)
from app.engines import sfm_cache
from app.engines.exporter import finalize_space_export
from app.engines.filters import (
    SHARED_VIEWS,
    compute_laplacian_variance,
    count_ply_vertices,
    model_quality,
    parse_brush_progress_line,
    parse_colmap_points3d_count,
    parse_colmap_registered_images,
    select_and_promote_best_colmap_model,
    select_sharp_frames,
    usable_colmap_counts,
    validate_colmap_registration,
)
from app.engines.geometry import compute_colmap_canonical_alignment
from app.engines.spz import SPZ_MAGIC, convert_npz_to_spz, convert_ply_to_spz
from app.media import (
    build_ambient_audio_cmd,
    probe_video_duration,
    probe_video_metadata,
    resolve_binary,
)
from app.storage import retry_locked

__all__ = [
    "BrushEngine",
    "compute_laplacian_variance",
    "parse_brush_progress_line",
    "parse_colmap_points3d_count",
    "parse_colmap_registered_images",
    "select_and_promote_best_colmap_model",
    "select_sharp_frames",
    "validate_colmap_registration",
]


def _export_iteration(path: Path) -> int:
    match = re.fullmatch(r"export_(\d+)", path.stem)
    return int(match[1]) if match else -1


def validate_spz(path: Path, maximum: int) -> int:
    """Read to EOF in bounded chunks so a header-only export or bad gzip trailer cannot pass."""
    try:
        with path.open("rb") as source:
            compressed = source.read(2) == bytes((31, 139))
            source.seek(0)
            with (gzip.GzipFile(fileobj=source) if compressed else source) as stream:
                magic, version, count, degree, bits, _, _ = struct.unpack("<IIIBBBB", stream.read(16))
                if (magic != SPZ_MAGIC or version not in (2, 3) or not 0 < count <= maximum
                        or degree > 3 or bits > 24):
                    raise ValueError("Invalid SPZ header")
                remaining = count * (16 + (4 if version == 3 else 3) + 3 * ((degree + 1)**2 - 1))
                while remaining:
                    chunk = stream.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError("Truncated SPZ payload")
                    remaining -= len(chunk)
                if stream.read(1):
                    raise ValueError("Unexpected SPZ trailing bytes")
                return count
    except (OSError, EOFError, struct.error, ValueError) as exc:
        raise EngineError("ERR_RECONSTRUCTION_FAILED", f"Invalid SPZ export: {exc}") from exc


def _prune_superseded_plys(export_dir: Path, *, keep_preview_step: int | None = None) -> None:
    """Remove older intermediate Brush export_*.ply checkpoints once a newer one appears."""
    plys = sorted(
        (p for p in export_dir.glob("export_*.ply") if _export_iteration(p) >= 0),
        key=_export_iteration,
        reverse=True,
    )
    if len(plys) <= 1:
        return
    for old_ply in plys[1:]:
        if keep_preview_step is not None and _export_iteration(old_ply) == keep_preview_step:
            continue
        try:
            old_ply.unlink(missing_ok=True)
        except OSError:
            pass


def _save_cover_thumbnail(source: Path, dest: Path, *, max_edge: int = 900, quality: int = 85) -> None:
    """Downscale cover frame to max 900px JPEG q85 (fallback to direct copy on non-image mocks)."""
    try:
        with Image.open(source) as img:
            rgb = img.convert("RGB")
            rgb.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            rgb.save(dest, format="JPEG", quality=quality, optimize=True)
            return
    except (OSError, UnidentifiedImageError):
        shutil.copy2(source, dest)


class BrushEngine(BaseReconstructionEngine):
    """Cross-platform 3DGS engine using FFmpeg, CPU COLMAP, and Rust/WebGPU Brush."""

    name = "brush"
    antialiased = False

    def _require_binary(self, name: str, configured: str, hint: str) -> str:
        resolved = resolve_binary(configured)
        if not resolved:
            raise EngineError(
                code="ERR_ENGINE_BINARY_MISSING",
                message=f"Required external binary '{name}' ('{configured}') was not found. {hint}",
                details={"binary": name, "configured_path": configured},
            )
        return resolved

    def _check_trainer(self, ctx: JobContext) -> None:
        self._require_binary("brush", ctx.settings.brush_path, "Set BRUSH_PATH in .env.")

    def extract_frames(self, ctx: JobContext) -> FrameExtractionResult:
        ffmpeg_bin = self._require_binary(
            "ffmpeg",
            ctx.settings.ffmpeg_path,
            "Install FFmpeg (e.g. `choco install ffmpeg`) or set FFMPEG_PATH in .env.",
        )
        self._require_binary("colmap", ctx.settings.colmap_path, "Set COLMAP_PATH in .env.")
        self._check_trainer(ctx)
        ctx.report_stage("EXTRACTING", 5.0)

        target_frames = int(ctx.params.get("target_frames", ctx.settings.target_frames))
        max_edge = int(ctx.params.get("max_image_edge", ctx.settings.max_image_edge))
        # Every quality level samples the first source frame after each of
        # SHARED_VIEWS boundaries. A higher preset only adds finer subdivisions.
        candidate_target = SHARED_VIEWS * math.ceil(
            max(ctx.settings.min_sharp_frames, target_frames * 2.5) / SHARED_VIEWS
        )

        candidates_dir = ctx.work_dir / "candidates"
        images_dir = ctx.work_dir / "images"
        candidates_dir.mkdir(parents=True, exist_ok=True)
        images_dir.mkdir(parents=True, exist_ok=True)

        video_meta = probe_video_metadata(ffmpeg_bin, ctx.raw_video_path)
        duration = video_meta.duration or probe_video_duration(ffmpeg_bin, ctx.raw_video_path)
        if duration is not None and duration > 180.0:
            raise EngineError("ERR_VIDEO_TOO_LONG", "Video exceeds the 180 second limit")
        # The upload handler already applied the user's location preference.
        # Preserve it on both first reconstruction and subsequent retries.
        fps = max(0.5, candidate_target / duration) if duration else 4.0
        # Do not resample or duplicate frames. Variable-rate clips need their
        # actual PTS, including after pauses and dropped camera frames.
        rate = f"{fps:.12g}"
        scale_filter = (
            "setpts=PTS-STARTPTS,"
            f"select='isnan(prev_selected_t)+gt(floor(t*{rate}+0.000001),"
            f"floor(prev_selected_t*{rate}+0.000001))',"
            f"scale='if(gt(iw,ih),min(iw,{max_edge}),-2)':'if(gt(iw,ih),-2,min(ih,{max_edge}))'"
        )
        rc = ctx.run_subprocess(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "warning",
                "-i",
                str(ctx.raw_video_path),
                "-map", "0:v:0",
                "-vf",
                scale_filter,
                "-fps_mode", "vfr",
                "-enc_time_base", "1:1000000",
                "-frame_pts", "1",
                "-frames:v", "722",
                "-q:v",
                "1",
                str(candidates_dir / "cand_%012d.jpg"),
            ],
            timeout=ctx.settings.ffmpeg_timeout_sec,
        )
        if rc != 0:
            raise EngineError(
                code="ERR_RECONSTRUCTION_FAILED",
                message=f"FFmpeg frame extraction failed with exit code {rc}",
                details={"stage": "EXTRACTING", "exit_code": rc},
            )

        ctx.report_stage("EXTRACTING", 55.0)
        candidates = sorted(candidates_dir.glob("cand_*.jpg"))
        source_time = {p: int(p.stem[5:]) / 1_000_000 for p in candidates}
        if len(candidates) >= 722 or (candidates and source_time[candidates[-1]] > 180.0):
            raise EngineError("ERR_VIDEO_TOO_LONG", "Video exceeds the frame extraction budget")
        selected, scored_selected = select_sharp_frames(
            candidates,
            target_frames=target_frames,
            min_sharp_frames=ctx.settings.min_sharp_frames,
            blur_threshold=ctx.settings.blur_variance_threshold,
            timestamps=list(source_time.values()),
            duration=duration,
            check_cancelled=ctx.check_cancelled,
        )
        backfilled = sum(score < ctx.settings.blur_variance_threshold for _, score in scored_selected)
        ctx.log(
            f"Selected {len(selected)}/{len(candidates)} distinct frames "
            f"(threshold={ctx.settings.blur_variance_threshold:.1f}, backfilled={backfilled})"
        )

        cover_path = ctx.work_dir / "cover.jpg"
        best_frame = max(scored_selected, key=lambda pair: pair[1])[0]
        _save_cover_thumbnail(best_frame, cover_path)
        final_frames = []
        for idx, src in enumerate(selected):
            dest = images_dir / f"frame_{idx:04d}.jpg"
            src.replace(dest)
            final_frames.append(dest)
        retry_locked(lambda: shutil.rmtree(candidates_dir))

        ambient_path = None
        if ctx.extract_audio and not ctx.is_reconstruct:
            ctx.report_stage("EXTRACTING", 85.0)
            audio_dest = ctx.work_dir / "ambient.m4a"
            audio_cmd = build_ambient_audio_cmd(
                ffmpeg_bin, ctx.raw_video_path, audio_dest, duration=duration
            )
            rc = ctx.run_subprocess(audio_cmd, timeout=ctx.settings.ffmpeg_timeout_sec)
            if rc == 0 and audio_dest.is_file() and audio_dest.stat().st_size > 0:
                ambient_path = audio_dest
            else:
                ctx.log("No extractable audio stream detected; proceeding with ambient_audio=null")

        ctx.report_stage("EXTRACTING", 100.0)
        return FrameExtractionResult(
            frames_dir=images_dir,
            selected_frames=final_frames,
            cover_path=cover_path,
            ambient_audio_path=ambient_path,
            timestamps={dst.name: source_time[src] for src, dst in zip(selected, final_frames, strict=True)},
        )

    @staticmethod
    @lru_cache(maxsize=16)
    def _detect_colmap_flag_prefixes(colmap_bin: str) -> tuple[str, str, str]:
        """Detect COLMAP 4.x (FeatureExtraction/FeatureMatching) vs 3.x (Sift*) prefixes."""
        try:
            res = subprocess.run(
                [colmap_bin, "feature_extractor", "-h"],
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            if "--FeatureExtraction.use_gpu" in combined:
                # Recent builds keep the feature limit on the SIFT extractor.
                limit = (
                    "SiftExtraction" if "--SiftExtraction.max_num_features" in combined
                    else "FeatureExtraction"
                )
                return ("FeatureExtraction", "FeatureMatching", limit)
        except (OSError, subprocess.SubprocessError):
            pass
        return ("SiftExtraction", "SiftMatching", "SiftExtraction")

    @staticmethod
    @lru_cache(maxsize=16)
    def _supports_global_mapper(colmap_bin: str) -> bool:
        """Detect COLMAP 4.x built-in GLOMAP (`global_mapper`) solver."""
        try:
            res = subprocess.run(
                [colmap_bin, "global_mapper", "-h"],
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            return "--GlobalMapper.num_threads" in combined
        except (OSError, subprocess.SubprocessError):
            return False

    @staticmethod
    @lru_cache(maxsize=16)
    def _supports_view_graph_calibrator(colmap_bin: str) -> bool:
        try:
            result = subprocess.run(
                [colmap_bin, "view_graph_calibrator", "-h"], capture_output=True,
                encoding="utf-8", errors="replace", timeout=10, check=False,
            )
            return result.returncode == 0 and "--database_path" in result.stdout + result.stderr
        except (OSError, subprocess.SubprocessError):
            return False

    @staticmethod
    def _undistort(
        ctx: JobContext, colmap_bin: str, images: Path, sparse: Path
    ) -> tuple[Path, Path]:
        output = ctx.work_dir / "undistorted"
        max_edge = ctx.params.get("max_image_edge", ctx.settings.max_image_edge)
        try:
            output.mkdir(exist_ok=True)
            rc = ctx.run_subprocess([
                colmap_bin, "image_undistorter",
                "--image_path", str(images),
                "--input_path", str(sparse),
                "--output_path", str(output),
                "--output_type", "COLMAP",
                "--max_image_size", str(max_edge),
            ], timeout=ctx.settings.colmap_timeout_sec)
            if rc:
                raise OSError(f"exit code {rc}")
            root = output / "sparse"
            model = root / "0"
            if (root / "cameras.bin").is_file():
                # COLMAP 4.x writes a flat model. Keep only one copy for Brush.
                model.mkdir(exist_ok=True)
                for path in root.glob("*.bin"):
                    path.replace(model / path.name)
            if not (output / "images").is_dir() or not all(
                (model / name).is_file() for name in ("cameras.bin", "images.bin", "points3D.bin")
            ):
                raise OSError("incomplete undistorted dataset")
            return output, model
        except (OSError, subprocess.SubprocessError, EngineError) as exc:
            ctx.check_cancelled()
            ctx.log(f"WARNING: COLMAP image_undistorter failed ({exc}), using original images")
            # Brush searches recursively. Do not leave partial models under its input.
            if output.is_dir():
                try:
                    retry_locked(lambda: shutil.rmtree(output))
                except OSError as cleanup_error:
                    ctx.log(f"WARNING: Unable to clean partial undistortion: {cleanup_error}")
            return ctx.work_dir, sparse

    def estimate_poses(
        self, ctx: JobContext, frames: FrameExtractionResult
    ) -> PoseEstimationResult:
        colmap_bin = self._require_binary(
            "colmap",
            ctx.settings.colmap_path,
            "Download COLMAP from https://colmap.github.io/install.html and set COLMAP_PATH in .env.",
        )
        ctx.report_stage("SFM", 5.0)

        ext_prefix, match_prefix, limit_prefix = self._detect_colmap_flag_prefixes(colmap_bin)
        threads = str(ctx.settings.resolved_colmap_threads)
        db_path = ctx.work_dir / "colmap.db"
        sparse_root = ctx.work_dir / "sparse"
        sparse_root.mkdir(parents=True, exist_ok=True)

        total = len(frames.selected_frames)
        try:
            cache_key = sfm_cache.key_for(ctx, frames, colmap_bin)
        except OSError:
            cache_key = None
        if cache_key:
            reused = sfm_cache.restore_sparse(ctx, cache_key, sparse_root / "0", total)
            if reused:
                ctx.log(f"Reused verified SfM solution ({reused}/{total} frames)")
                ctx.report_stage("SFM", 95.0)
                return self._finish_poses(ctx, frames, colmap_bin, sparse_root / "0", reused, total)

        pre_steps: list[tuple[str, float, list[str]]] = [
            (
                "feature_extractor",
                35.0,
                [
                    colmap_bin,
                    "feature_extractor",
                    "--database_path",
                    str(db_path),
                    "--image_path",
                    str(frames.frames_dir),
                    "--ImageReader.single_camera",
                    "1",
                    f"--{ext_prefix}.use_gpu",
                    "0",
                    f"--{ext_prefix}.num_threads",
                    threads,
                    f"--{limit_prefix}.max_num_features",
                    "6144",
                ],
            ),
            (
                "sequential_matcher",
                65.0,
                [
                    colmap_bin,
                    "sequential_matcher",
                    "--database_path",
                    str(db_path),
                    f"--{match_prefix}.use_gpu",
                    "0",
                    f"--{match_prefix}.num_threads",
                    threads,
                    "--SequentialMatching.overlap",
                    "15",
                ],
            ),
        ]

        for step_name, stage_pct, cmd in pre_steps:
            rc = ctx.run_subprocess(cmd, timeout=ctx.settings.colmap_timeout_sec)
            if rc != 0:
                raise EngineError(
                    code="ERR_RECONSTRUCTION_FAILED",
                    message=f"COLMAP {step_name} failed with exit code {rc}",
                    details={"stage": "SFM", "step": step_name, "exit_code": rc},
                )
            ctx.report_stage("SFM", stage_pct)

        min_ratio = ctx.settings.sfm_min_registration_ratio
        rescue_ratio = max(min_ratio, 0.70) if total <= 200 else min_ratio

        def usable(reg: int, pts: int) -> bool:
            return usable_colmap_counts(reg, pts, total, min_ratio, allow_partial=ctx.settings.sfm_allow_partial)

        # Reserve each attempt separately until we know which model won. Brush
        # scans recursively, so remove all alternates before undistortion.
        models: list[tuple[float, int, int, Path]] = []

        def strong(score: float, reg: int, pts: int) -> bool:
            return math.isfinite(score) and usable(reg, pts) and reg >= rescue_ratio * total

        def solve(output: Path) -> None:
            global_mapper = self._supports_global_mapper(colmap_bin)
            if global_mapper and self._supports_view_graph_calibrator(colmap_bin):
                rc = ctx.run_subprocess([
                    colmap_bin, "view_graph_calibrator", "--database_path", str(db_path),
                ], timeout=ctx.settings.colmap_timeout_sec)
                if rc:
                    ctx.log(f"WARNING: view_graph_calibrator exited {rc}, continuing with global_mapper")

            for mapper in (["global_mapper", "mapper"] if global_mapper else ["mapper"]):
                sparse_root.mkdir(exist_ok=True)
                options = [
                    "--GlobalMapper.num_threads", threads,
                    "--GlobalMapper.gp_use_gpu", "0",
                    "--GlobalMapper.ba_ceres_use_gpu", "0",
                ] if mapper == "global_mapper" else ["--Mapper.num_threads", threads]
                rc = ctx.run_subprocess([
                    colmap_bin, mapper, "--database_path", str(db_path),
                    "--image_path", str(frames.frames_dir),
                    "--output_path", str(sparse_root), *options,
                ], timeout=ctx.settings.colmap_timeout_sec)
                dest = output / mapper
                if rc:
                    ctx.log(f"WARNING: COLMAP {mapper} exited {rc}")
                    retry_locked(lambda: sparse_root.rename(dest))
                    continue

                model, reg, pts = select_and_promote_best_colmap_model(sparse_root, log=ctx.log, usable=usable, total=total)
                retry_locked(lambda: sparse_root.rename(dest))
                if reg:
                    folder = dest / model.relative_to(sparse_root)
                    score = model_quality(folder, reg, pts, total)
                    models.append((score, reg, pts, folder))
                    ctx.log(f"COLMAP {mapper}: {reg}/{total} registered, {pts} points, score={score:.3f}")
                    if strong(score, reg, pts):
                        break
                if mapper == "global_mapper":
                    ctx.log(f"WARNING: global_mapper registered {reg}/{total}, trying incremental mapper")

        with tempfile.TemporaryDirectory(dir=ctx.work_dir, prefix="sfm-") as temp:
            first = Path(temp) / "sequential"
            first.mkdir()
            solve(first)
            registered = max((reg for _, reg, _, _ in models), default=0)
            if 0 < total <= 200 and not any(strong(score, reg, pts) for score, reg, pts, _ in models):
                ctx.log(f"Sequential matching registered {registered}/{total}, retrying with exhaustive_matcher")
                matcher = [
                    colmap_bin, "exhaustive_matcher", "--database_path", str(db_path),
                    f"--{match_prefix}.use_gpu", "0", f"--{match_prefix}.num_threads", threads,
                    "--ExhaustiveMatching.block_size", "50",
                ]
                rc = ctx.run_subprocess(
                    [*matcher, f"--{match_prefix}.guided_matching", "1"], timeout=ctx.settings.colmap_timeout_sec,
                )
                if rc:
                    ctx.log("WARNING: Guided matching failed, retrying standard exhaustive matching")
                    rc = ctx.run_subprocess(matcher, timeout=ctx.settings.colmap_timeout_sec)
                if not rc:
                    rescue = Path(temp) / "exhaustive"
                    rescue.mkdir()
                    solve(rescue)
                else:
                    ctx.log("WARNING: Exhaustive matching failed, retaining sequential model")

            ctx.report_stage("SFM", 95.0)
            score, registered, points3d_count, best = max(
                models, key=lambda m: (math.isfinite(m[0]) and usable(m[1], m[2]), *m[:3]),
                default=(-math.inf, 0, 0, None),
            )
            if best is None or not math.isfinite(score) or not usable(registered, points3d_count):
                validate_colmap_registration(registered, total, min_ratio=min_ratio)
                raise EngineError(
                    "ERR_SFM_LOW_REGISTRATION",
                    "Insufficient scene geometry. Move sideways around the subject and keep nearby details in view.",
                    {"registered_images": registered, "total_images": total, "points_3d": points3d_count},
                )
            ratio = registered / total
            if ratio < min_ratio:
                ctx.log(
                    f"WARNING: Partial trajectory coverage ({registered}/{total}, {ratio:.1%}, "
                    f"{points3d_count} 3D points). Proceeding with the reconstructed segment only."
                )
            sparse_root.mkdir(exist_ok=True)
            sparse_model_dir = sparse_root / "0"
            retry_locked(lambda: best.rename(sparse_model_dir))

        ctx.log(
            f"COLMAP registered {registered}/{total} images "
            f"({ratio * 100:.1f}%, {points3d_count} 3D points)"
        )

        result = self._finish_poses(ctx, frames, colmap_bin, sparse_model_dir, registered, total)
        if cache_key and ratio >= min_ratio:
            try:
                sfm_cache.save_sparse(ctx, cache_key, sparse_model_dir)
            except OSError as exc:
                ctx.log(f"Could not cache SfM solution: {exc}")
        return result

    def _finish_poses(self, ctx, frames, colmap_bin, sparse_model_dir, registered, total) -> PoseEstimationResult:
        dataset_dir, sparse_model_dir = self._undistort(
            ctx, colmap_bin, frames.frames_dir, sparse_model_dir
        )
        alignment = compute_colmap_canonical_alignment(sparse_model_dir)
        if (alignment is None or not alignment.has_points or len(alignment.cameras) != registered
                or not usable_colmap_counts(registered, parse_colmap_points3d_count(sparse_model_dir), total, 0)):
            raise EngineError("ERR_SFM_LOW_REGISTRATION", "Incomplete camera poses or sparse points after undistortion")
        initial_camera = alignment.initial_camera
        ctx.log(
            f"Canonical Y-up alignment computed from {len(alignment.cameras)} cameras "
            f"(scale={alignment.scale:.4f}, r_core={alignment.r_core:.3f}, "
            f"cam_pos={initial_camera.position}, cam_target={initial_camera.target})"
        )

        ctx.report_stage("SFM", 100.0)
        return PoseEstimationResult(
            dataset_dir=dataset_dir,
            sparse_dir=sparse_model_dir,
            registered_images=registered,
            total_images=total,
            initial_camera=initial_camera,
            alignment=alignment,
        )

    @staticmethod
    def _watch_preview(
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
        export_dir: Path,
        step: int,
        max_splats: int,
        stop: threading.Event,
    ) -> None:
        """Publish one complete intermediate PLY while Brush continues training."""
        previous_size = 0
        attempted_size = 0
        while not stop.wait(0.5) and not ctx.is_cancelled:
            try:
                # Brush pads iteration numbers to the width of total_steps.
                ply = next(
                    (p for p in export_dir.glob("export_*.ply") if _export_iteration(p) == step),
                    None,
                )
                if ply is None:
                    continue
                size = ply.stat().st_size
                if size != previous_size or size == attempted_size:
                    previous_size = size
                    continue
                attempted_size = size
                spz = ctx.work_dir / "preview" / "scene.spz"
                stats, alignment = convert_ply_to_spz(
                    ply, spz, alignment=poses.alignment, max_splats=max_splats, compresslevel=1
                )
                if stop.is_set() or ctx.is_cancelled:
                    return
                preview_poses = poses
                if alignment is not None:
                    preview_poses = replace(
                        poses, alignment=alignment, initial_camera=alignment.initial_camera
                    )
                finalize_space_export(
                    ctx, frames=frames, poses=preview_poses,
                    training=TrainingResult(spz, stats.kept_splats),
                    duration_sec=time.monotonic() - ctx.started_monotonic,
                    is_preview=True,
                )
                # Only a published preview fixes the coordinate system for pins.
                poses.alignment = preview_poses.alignment
                poses.initial_camera = preview_poses.initial_camera
                ctx.log(f"Published preview at step {step} ({stats.kept_splats} splats)")
                return
            except JobCancelledError:
                return
            except Exception as exc:
                # A stalled writer can look stable. Retry only if the PLY grows.
                ctx.log(f"WARNING: Could not publish training preview: {exc}")

    def train_splats(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
    ) -> TrainingResult:
        brush_bin = self._require_binary(
            "brush",
            ctx.settings.brush_path,
            "Download Brush CLI from https://github.com/ArthurBrussee/brush/releases and set BRUSH_PATH in .env.",
        )
        ctx.report_stage("TRAINING", 2.0)

        iterations = int(ctx.params.get("iterations", ctx.settings.brush_iterations))
        max_splats = int(ctx.params.get("max_splats", ctx.settings.max_splats))
        max_edge = int(ctx.params.get("max_image_edge", ctx.settings.max_image_edge))
        # Legacy dataset-only calls lack frame metadata and use DC color.
        default_degree = (ctx.settings.resolve_preset_params(ctx.preset, engine=self.name)["sh_degree"]
                          if frames is not None else 0)
        sh_degree = ctx.params.get("sh_degree", default_degree)
        frame_count = len(frames.selected_frames) if frames is not None else 0
        refine_every = max(80, min(150, frame_count or 100))
        preview = (
            ctx.settings.progressive_preview and iterations >= 5_000
            and not ctx.is_reconstruct and not ctx.preview_published and frames is not None
        )
        # Brush 0.3.0 also writes the last step for non-divisible custom totals.
        export_every = min(2_000, iterations // 4) if preview else iterations
        export_dir = ctx.work_dir / "export"
        export_dir.mkdir(parents=True, exist_ok=True)
        last_psnr = eval_psnr = None
        progress_lock = threading.Lock()
        best_pct: list[float] = [2.0]
        has_real_progress: list[bool] = [False]
        train_start = time.monotonic()
        expected_sec = max(60.0, float(iterations) * 0.08)
        stop_training_helpers = threading.Event()

        last_prune_at = 0.0

        def _maybe_prune_exports() -> None:
            nonlocal last_prune_at
            now = time.monotonic()
            if now - last_prune_at < 1.0:
                return
            last_prune_at = now
            keep_step = export_every if (preview and not ctx.preview_published) else None
            _prune_superseded_plys(export_dir, keep_preview_step=keep_step)

        def _on_line(line: str) -> None:
            nonlocal last_psnr, eval_psnr
            pct, psnr = parse_brush_progress_line(line, iterations)
            if psnr is not None and math.isfinite(psnr):
                last_psnr = psnr
                if re.search(r"eval|validation|test", line, re.I):
                    eval_psnr = psnr
            if pct is not None:
                elapsed = max(0.1, time.monotonic() - train_start)
                eta_sec = max(1, int(elapsed * (100.0 - pct) / pct)) if 0.5 <= pct < 99.9 else None
                with progress_lock:
                    has_real_progress[0] = True
                    best_pct[0] = max(best_pct[0], pct)
                    ctx.report_stage("TRAINING", best_pct[0], eta_sec=eta_sec)
            _maybe_prune_exports()

        def _heartbeat() -> None:
            while not stop_training_helpers.wait(timeout=3.0):
                if ctx.is_cancelled:
                    return
                _maybe_prune_exports()
                with progress_lock:
                    if has_real_progress[0]:
                        continue
                    elapsed = max(0.0, time.monotonic() - train_start)
                    ratio_t = elapsed / expected_sec
                    if ratio_t <= 0.85:
                        est_pct = 2.0 + 90.0 * ratio_t
                    else:
                        est_pct = 78.5 + 16.5 * (1.0 - math.exp(-(ratio_t - 0.85) * 2.0))
                    est_pct = min(94.5, est_pct)
                    est_eta = (
                        max(1, int(expected_sec - elapsed))
                        if elapsed < expected_sec
                        else max(5, int(expected_sec * 0.15))
                    )
                    if est_pct <= best_pct[0]:
                        continue
                    best_pct[0] = est_pct
                    try:
                        ctx.report_stage("TRAINING", est_pct, eta_sec=est_eta)
                    except Exception:
                        return

        heartbeat_thread = threading.Thread(
            target=_heartbeat,
            name=f"brush-heartbeat-{ctx.job_id}",
            daemon=True,
        )
        brush_env = dict(os.environ)
        brush_env["RUST_LOG"] = "info"
        brush_cache_dir = ctx.settings.resolved_data_dir / "brush_cache"
        brush_cache_dir.mkdir(parents=True, exist_ok=True)

        preview_thread = None
        if preview:
            preview_thread = threading.Thread(
                target=self._watch_preview,
                args=(ctx, frames, poses, export_dir, export_every, max_splats, stop_training_helpers),
                name=f"brush-preview-{ctx.job_id}",
                daemon=True,
            )
            preview_thread.start()
        heartbeat_thread.start()
        try:
            rc = ctx.run_subprocess(
                [
                    brush_bin,
                    str(poses.dataset_dir),
                    "--total-steps",
                    str(iterations),
                    "--max-splats",
                    str(max_splats),
                    "--max-resolution",
                    str(max_edge),
                    "--sh-degree",
                    str(sh_degree),
                    "--refine-every",
                    str(refine_every),
                    "--growth-stop-iter",
                    str(max(500, int(iterations * 0.62))),
                    "--growth-select-fraction",
                    "0.12",
                    "--ssim-weight",
                    "0.25",
                    "--export-every",
                    str(export_every),
                    "--export-path",
                    str(export_dir),
                    "--export-name",
                    "export_{iter}.ply",
                ],
                cwd=brush_cache_dir,
                timeout=ctx.settings.brush_timeout_sec,
                on_line=_on_line,
                env=brush_env,
            )
        finally:
            stop_training_helpers.set()
            heartbeat_thread.join()
            if preview_thread is not None:
                preview_thread.join()

        if rc != 0:
            raise EngineError(
                code="ERR_RECONSTRUCTION_FAILED",
                message=f"Brush training exited with code {rc}",
                details={"stage": "TRAINING", "exit_code": rc},
            )

        # Prefer the requested PLY so the COLMAP transform is applied before quantization.
        candidates = [*export_dir.glob("*.ply"), *export_dir.glob("*.spz")]
        # A successful process exit alone cannot promote a preview to a final model.
        exact = [p for p in candidates if _export_iteration(p) == iterations]
        if not exact and frames is None:  # legacy dataset-only adapters emit scene.*
            exact = [p for p in candidates if p.stem == "scene"]
        if not exact:
            raise EngineError(
                "ERR_RECONSTRUCTION_FAILED", f"Brush did not export the final step {iterations}",
                {"export_dir": str(export_dir)},
            )
        splat_path = min(exact, key=lambda path: path.suffix.lower() != ".ply")
        if splat_path.suffix.lower() == ".ply":
            splat_count = count_ply_vertices(splat_path)
            if not splat_count:
                raise EngineError("ERR_RECONSTRUCTION_FAILED", "Empty Brush PLY export")
        else:
            if poses.alignment is not None:
                raise EngineError("ERR_RECONSTRUCTION_FAILED", "Expected PLY for COLMAP alignment")
            splat_count = validate_spz(splat_path, max_splats)
        ctx.report_stage("TRAINING", 100.0)
        return TrainingResult(
            splat_path=splat_path, splat_count=splat_count,
            psnr=eval_psnr if eval_psnr is not None else last_psnr,
        )

    def compress_export(
        self,
        ctx: JobContext,
        frames: FrameExtractionResult,
        poses: PoseEstimationResult,
        training: TrainingResult,
    ) -> ExportResult:
        ctx.report_stage("EXPORTING", 20.0)
        if not training.splat_path.is_file() or training.splat_path.stat().st_size == 0:
            raise EngineError(
                code="ERR_RECONSTRUCTION_FAILED",
                message="Exported splat file is missing or empty",
                details={"path": str(training.splat_path)},
            )

        effective_training = training
        suffix = training.splat_path.suffix.lower()
        if suffix in {".ply", ".npz"}:
            ctx.report_stage("EXPORTING", 40.0)
            max_splats = int(ctx.params.get("max_splats", ctx.settings.max_splats))
            spz_dest = training.splat_path.with_name("scene.spz")
            converter = convert_npz_to_spz if suffix == ".npz" else convert_ply_to_spz
            from app.engines.registration import register_to_archive
            def register(alignment):
                poses.alignment = alignment
                register_to_archive(ctx, frames, poses)
                return poses.alignment

            stats, updated_alignment = converter(
                training.splat_path,
                spz_dest,
                alignment=poses.alignment,
                register=register,
                antialiased=self.antialiased,
                min_alpha=0.008,
                max_splats=max_splats,
            )
            if updated_alignment is not None:
                poses.alignment = updated_alignment
                poses.initial_camera = updated_alignment.initial_camera
            ratio = (stats.input_bytes / stats.output_bytes) if stats.output_bytes > 0 else 0.0
            if stats.suspected_floaters > stats.pruned_floaters:
                ctx.log(
                    f"WARNING: Kept {stats.suspected_floaters - stats.pruned_floaters} ambiguous "
                    "large splats to avoid cutting out scene surfaces. Check the result for artifacts."
                )
            ctx.log(
                f"Canonicalized & compressed SPZ v3: {stats.input_splats} -> {stats.kept_splats} splats "
                f"(pruned nonfinite={stats.pruned_nonfinite}, faint={stats.pruned_faint}, "
                f"outliers={stats.pruned_outliers}, floaters={stats.pruned_floaters}, cap={stats.pruned_cap}), "
                f"{stats.input_bytes / (1024 * 1024):.2f} MB -> {stats.output_bytes / (1024 * 1024):.2f} MB "
                f"({ratio:.1f}x)"
            )
            effective_training = TrainingResult(
                splat_path=spz_dest,
                splat_count=stats.kept_splats,
                psnr=training.psnr,
            )

        if effective_training.splat_path.suffix.lower() == ".spz":
            count = validate_spz(effective_training.splat_path, ctx.params.get("max_splats", ctx.settings.max_splats))
            if count != effective_training.splat_count:
                raise EngineError("ERR_RECONSTRUCTION_FAILED", "SPZ count changed during export")
        ctx.report_stage("EXPORTING", 80.0)
        elapsed = max(0.01, time.monotonic() - ctx.started_monotonic)
        result = finalize_space_export(
            ctx,
            frames=frames,
            poses=poses,
            training=effective_training,
            duration_sec=elapsed,
        )
        ctx.report_stage("EXPORTING", 100.0)
        return result
