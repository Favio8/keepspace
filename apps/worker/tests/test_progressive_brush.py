"""Real frame filtering, COLMAP layout handling and progressive Vault publication."""

import gzip
import struct
import threading
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image

from app.config import Settings
from app.engines import brush_engine
from app.engines.base import EngineError, FrameExtractionResult, JobCancelledError, PoseEstimationResult
from app.engines.brush_engine import BrushEngine, select_sharp_frames
from app.engines.geometry import compute_canonical_alignment
from app.main import create_app
from app.media import VideoMetadata
from app.vault import load_manifest
from tests.conftest import auth_headers, worker_client
from tests.test_pipeline_resilience import context
from tests.test_spz_and_geometry import write_sparse_fixture


def test_preset_defaults_and_thread_bounds(monkeypatch):
    for key in ("BRUSH_ITERATIONS", "COLMAP_MAX_THREADS", "SH_DEGREE", "PROGRESSIVE_PREVIEW",
                "MAX_SPLATS", "MAX_IMAGE_EDGE", "TARGET_FRAMES"):
        monkeypatch.delenv(key, raising=False)
    cfg = Settings(_env_file=None)
    assert cfg.progressive_preview
    for preset, values in (
        ("fast", (45, 960, 250_000, 3_500, 0)),
        ("balanced", (80, 1280, 500_000, 7_000, 1)),
        ("high", (120, 1600, 800_000, 12_000, 3)),
    ):
        keys = ("target_frames", "max_image_edge", "max_splats", "iterations", "sh_degree")
        assert cfg.resolve_preset_params(preset) == dict(zip(keys, values, strict=True))
    for cores, expected in [(None, 4), (2, 4), (12, 10), (32, 12)]:
        monkeypatch.setattr("os.cpu_count", lambda: cores)
        assert cfg.resolved_colmap_threads == expected
    cfg.colmap_max_threads = 20
    assert cfg.resolved_colmap_threads == 20


def test_static_frames_cannot_fill_missing_views(tmp_path):
    paths = []
    x, y = np.indices((96, 96))
    for i, (level, offset) in enumerate([(0, 0), (1, 0), (0, 0), (1, 0), (40, 2), (80, 4)]):
        image = ((x // 6 + (y + offset) // 6) % 2) * 120 + level
        paths.append(tmp_path / f"{i}.png")
        Image.fromarray(image.astype(np.uint8)).save(paths[-1])
    selected, _ = select_sharp_frames(paths, target_frames=3, min_sharp_frames=6)
    assert selected == [paths[0], paths[4], paths[5]]
    with pytest.raises(EngineError) as exc:
        select_sharp_frames(paths, target_frames=5, min_sharp_frames=6)
    assert exc.value.code == "ERR_SFM_LOW_REGISTRATION"
    assert exc.value.details["distinct_sharp_frames"] == 3
    all_views, _ = select_sharp_frames(
        paths, target_frames=3, min_sharp_frames=6, dedup_mad_threshold=0
    )
    assert all_views == paths[::2]
    with pytest.raises(EngineError) as exc:
        select_sharp_frames(paths, target_frames=3, min_sharp_frames=6, blur_threshold=1e8)
    assert exc.value.code == "ERR_TOO_BLURRY"


@pytest.fixture
def job(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.settings.progressive_preview = True
    ctx.settings.sh_degree = 1
    ctx.params = ctx.settings.resolve_preset_params("balanced", iterations=7000)
    ctx.params["max_image_edge"] = 1280
    frames = FrameExtractionResult(ctx.work_dir / "images", [tmp_path / "f.jpg"] * 90, None, None)
    engine = BrushEngine()
    monkeypatch.setattr(engine, "_require_binary", lambda name, *_: name)
    return engine, ctx, frames


def test_high_quality_jpeg_extraction(job, monkeypatch):
    engine, ctx, _ = job
    ctx.settings.min_sharp_frames = 1
    ctx.settings.blur_variance_threshold = 0
    monkeypatch.setattr(brush_engine, "probe_video_metadata", lambda *_: VideoMetadata(duration=1))

    def run(cmd, *, timeout):
        assert timeout == ctx.settings.ffmpeg_timeout_sec
        assert cmd[cmd.index("-q:v") + 1] == "1"
        Image.new("L", (32, 32)).save(ctx.work_dir / "candidates/cand_00001.jpg")
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    assert engine.extract_frames(ctx).selected_frames[0].is_file()


def test_real_timestamps_and_location_choice_survive_reconstruction(job, monkeypatch):
    engine, ctx, _ = job
    ctx.settings.min_sharp_frames = 1
    ctx.settings.blur_variance_threshold = 0
    ctx.location = {"name": "home", "lat": None, "lng": None}
    monkeypatch.setattr(brush_engine, "probe_video_metadata", lambda *_: VideoMetadata(
        duration=4, location={"lat": 34.1257, "lng": 108.8238}
    ))

    def run(cmd, *, timeout):
        for i, pts in enumerate([0, 123456, 2890100]):
            Image.new("L", (32, 32), i * 20).save(ctx.work_dir / f"candidates/cand_{pts:012d}.jpg")
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    frames = engine.extract_frames(ctx)
    assert list(frames.timestamps.values()) == [0, 0.123456, 2.8901]
    assert ctx.location == {"name": "home", "lat": None, "lng": None}
    assert not any("34.1257" in message or "108.8238" in message for message in ctx.log_tail())


@pytest.mark.parametrize("layout", ["flat", "nested", "failed", "partial", "missing_binary"])
def test_undistortion_and_graceful_fallback(job, monkeypatch, layout):
    engine, ctx, frames = job
    ctx.settings.colmap_max_threads = 0
    monkeypatch.setattr("os.cpu_count", lambda: 12)
    monkeypatch.setattr(engine, "_detect_colmap_flag_prefixes", lambda _: ("Ext", "Match", "Ext"))
    alignment = Mock(wraps=brush_engine.compute_colmap_canonical_alignment)
    monkeypatch.setattr(brush_engine, "compute_colmap_canonical_alignment", alignment)
    original = ctx.work_dir / "sparse" / "0"
    output = ctx.work_dir / "undistorted"

    def run(cmd, *, timeout):
        assert timeout == ctx.settings.colmap_timeout_sec
        if cmd[1] != "image_undistorter":
            assert cmd[next(i for i, v in enumerate(cmd) if v.endswith(".num_threads")) + 1] == "10"
            if cmd[1] == "mapper":
                write_sparse_fixture(original, 85, 425)
            return 0
        assert cmd[2:] == [
            "--image_path", str(frames.frames_dir), "--input_path", str(original),
            "--output_path", str(output), "--output_type", "COLMAP", "--max_image_size", "1280",
        ]
        if layout == "missing_binary":
            raise FileNotFoundError()
        if layout == "failed":
            return 1
        (output / "images").mkdir()
        model = output / "sparse" / ("0" if layout == "nested" else "")
        model.mkdir(parents=True)
        if layout != "partial":
            write_sparse_fixture(model, 85, 425)
        else:
            (model / "cameras.bin").write_bytes(b"model")
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    poses = engine.estimate_poses(ctx, frames)
    if layout in ("nested", "flat"):
        assert poses.dataset_dir == output
        assert poses.sparse_dir == output / "sparse" / "0"
        assert (poses.sparse_dir / "cameras.bin").read_bytes() == (original / "cameras.bin").read_bytes()
    else:
        assert poses.dataset_dir == ctx.work_dir and poses.sparse_dir == original
        assert any("WARNING" in message for message in ctx.log_tail())
        assert not output.exists()
    alignment.assert_called_once_with(poses.sparse_dir)


def _write_ply(path: Path, n: int):
    header = (f"ply\nformat binary_little_endian 1.0\nelement vertex {n}\n"
              "property float x\nproperty float y\nproperty float z\nend_header\n")
    xyz = np.arange(n * 3, dtype="<f4").reshape(n, 3)
    path.write_bytes(header.encode() + xyz.tobytes())


@pytest.mark.parametrize("preset,enabled,reconstruct,steps,every,degree", [
    ("fast", True, False, 3500, 3500, 0),
    ("balanced", True, False, 7000, 1750, 1),
    ("balanced", False, False, 7000, 7000, 1),
    ("high", True, True, 12000, 12000, 3),
    ("high", True, False, 12000, 2000, 3),
])
def test_convergence_flags_and_numeric_final_selection(
    job, monkeypatch, preset, enabled, reconstruct, steps, every, degree
):
    engine, ctx, frames = job
    ctx.settings.progressive_preview = enabled
    ctx.preset = preset
    ctx.is_reconstruct = reconstruct
    ctx.params = ctx.settings.resolve_preset_params(preset, iterations=steps)
    poses = PoseEstimationResult(ctx.work_dir, None, 90, 90)

    def run(cmd, **kwargs):
        flags = dict(zip(cmd[2::2], cmd[3::2], strict=True))
        assert flags["--sh-degree"] == str(degree)
        assert flags["--refine-every"] == "90"
        assert flags["--growth-stop-iter"] == str(int(steps * 0.62))
        assert flags["--growth-select-fraction"] == "0.12"
        assert flags["--ssim-weight"] == "0.25"
        assert flags["--export-name"] == "export_{iter}.ply"
        assert flags["--export-every"] == str(every)
        kwargs["on_line"]("Eval PSNR: 29.125 dB")
        kwargs["on_line"]("STEP 500/7000 psnr=35")
        folder = Path(flags["--export-path"])
        for step in [steps, 999, 1100]:
            _write_ply(folder / f"export_{step}.ply", 3)
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    result = engine.train_splats(ctx, frames, poses)
    assert result.splat_path.name == f"export_{steps}.ply"
    assert result.psnr == 29.125
    assert not any(t.name == f"brush-preview-{ctx.job_id}" for t in threading.enumerate())


def test_stalled_ply_writer_retries_only_after_size_change(job, monkeypatch):
    engine, ctx, frames = job
    poses = PoseEstimationResult(ctx.work_dir, None, 90, 90)
    ply = ctx.work_dir / "export_1750.ply"
    _write_ply(ply, 4)
    complete = ply.read_bytes()
    stop = Mock()
    stop.is_set.return_value = False
    convert = Mock(wraps=brush_engine.convert_ply_to_spz)
    monkeypatch.setattr(brush_engine, "convert_ply_to_spz", convert)

    def poll(_interval):
        sizes = [8, 12, 12, 12, len(complete), len(complete)]
        index = stop.wait.call_count - 1
        if index >= len(sizes):
            return True
        ply.write_bytes(complete[:sizes[index]])
        return False

    stop.wait.side_effect = poll
    engine._watch_preview(ctx, frames, poses, ctx.work_dir, 1750, 1000, stop)
    assert convert.call_count == 2
    assert stop.wait.call_count == 6
    assert ctx.preview_published and not ctx.is_reconstruct
    assert load_manifest(ctx.vault_dir / ctx.space_id).reconstruction.splat_count == 4


def test_preview_then_hd_preserves_live_pin_edits_and_coordinates(job, monkeypatch):
    engine, ctx, frames = job
    ctx.raw_video_path.write_bytes(b"source")
    poses = PoseEstimationResult(ctx.work_dir, None, 90, 90, alignment=compute_canonical_alignment([]))
    folder = ctx.vault_dir / ctx.space_id
    published = threading.Event()
    preview_bytes = []
    pin = {"id": "one", "position": [1, 2, 3], "title": "Desk", "created_at": ctx.captured_at}
    convert = Mock(wraps=brush_engine.convert_ply_to_spz)
    monkeypatch.setattr(brush_engine, "convert_ply_to_spz", convert)
    publish = brush_engine.finalize_space_export

    def observe(*args, **kwargs):
        result = publish(*args, **kwargs)
        if kwargs.get("is_preview"):
            published.set()
        return result

    monkeypatch.setattr(brush_engine, "finalize_space_export", observe)
    with worker_client(create_app(ctx.settings), headers=auth_headers()) as client:
        def train(cmd, **kwargs):
            assert kwargs["timeout"] == ctx.settings.brush_timeout_sec
            export = ctx.work_dir / "export"
            _write_ply(export / "export_01750.ply", 4)
            assert published.wait(6), ctx.log_tail()
            assert ctx.preview_published and not ctx.is_reconstruct and not ctx.is_cancelled
            assert load_manifest(folder).reconstruction.splat_count == 4
            preview_bytes.append((folder / "scene.spz").read_bytes())
            response = client.patch(f"/api/spaces/{ctx.space_id}/pins", json={"pins": [pin]})
            assert response.status_code == 200, response.text
            _write_ply(export / "export_3500.ply", 5)
            _write_ply(export / "export_7000.ply", 7)
            return 0

        monkeypatch.setattr(ctx, "run_subprocess", train)
        training = engine.train_splats(ctx, frames, poses)
        preview_alignment = poses.alignment
        assert preview_alignment.has_points
        result = engine.compress_export(ctx, frames, poses, training)
        assert poses.alignment is preview_alignment
        assert result.manifest.reconstruction.splat_count == 7
        assert load_manifest(folder).pins[0].title == "Desk"
        assert not (folder / "scene.spz.bak").exists()
        assert (folder / "scene.spz").read_bytes() != preview_bytes[0]
        assert struct.unpack_from("<I", gzip.decompress((folder / "scene.spz").read_bytes()), 8)[0] == 7
        assert (folder / "raw/capture.mp4").read_bytes() == b"source"
        assert convert.call_count == 2
        assert convert.call_args_list[0].kwargs["compresslevel"] == 1
        assert not ctx.cancel()


@pytest.mark.parametrize("when", ["during_conversion", "after_preview"])
def test_preview_cancellation_does_not_publish_late_or_block_cancel(job, monkeypatch, when):
    engine, ctx, frames = job
    poses = PoseEstimationResult(ctx.work_dir, None, 90, 90)
    folder = ctx.vault_dir / ctx.space_id
    ready = threading.Event()
    release = threading.Event()
    func = "convert_ply_to_spz" if when == "during_conversion" else "finalize_space_export"
    original = getattr(brush_engine, func)

    def pause(*args, **kwargs):
        result = original(*args, **kwargs)
        ready.set()
        release.wait(6)
        return result

    def train(*args, **kwargs):
        _write_ply(ctx.work_dir / "export/export_1750.ply", 4)
        try:
            assert ready.wait(6)
            assert ctx.cancel()
        finally:
            release.set()
        ctx.check_cancelled()

    monkeypatch.setattr(brush_engine, func, pause)
    monkeypatch.setattr(ctx, "run_subprocess", train)
    with pytest.raises(JobCancelledError):
        engine.train_splats(ctx, frames, poses)
    assert folder.exists() == (when == "after_preview")
    assert not any(t.name == f"brush-preview-{ctx.job_id}" for t in threading.enumerate())


@pytest.mark.parametrize("global_ok", [True, False])
def test_global_mapper_preferred_with_incremental_fallback(job, monkeypatch, global_ok):
    engine, ctx, frames = job
    monkeypatch.setattr(engine, "_detect_colmap_flag_prefixes", lambda _: ("Ext", "Match", "Ext"))
    monkeypatch.setattr(engine, "_supports_global_mapper", lambda _: True)
    monkeypatch.setattr(engine, "_supports_view_graph_calibrator", lambda _: True)
    seen: list[str] = []

    def run(cmd, *, timeout):
        assert timeout == ctx.settings.colmap_timeout_sec
        seen.append(cmd[1])
        if cmd[1] == "sequential_matcher":
            assert "--SequentialMatching.overlap" in cmd
        if cmd[1] == "view_graph_calibrator":
            assert cmd[2:] == ["--database_path", str(ctx.work_dir / "colmap.db")]
            return 1  # A failed optional calibration must not block either mapper.
        if cmd[1] == "global_mapper":
            assert seen[-2] == "view_graph_calibrator"
            if not global_ok:
                return 1
            model = ctx.work_dir / "sparse" / "0"
            write_sparse_fixture(model, 90, 450)
            return 0
        if cmd[1] == "mapper":
            model = ctx.work_dir / "sparse" / "0"
            write_sparse_fixture(model, 85, 425)
            return 0
        if cmd[1] == "image_undistorter":
            return 1
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    poses = engine.estimate_poses(ctx, frames)
    if global_ok:
        assert "global_mapper" in seen and "mapper" not in seen
        assert poses.registered_images == 90
    else:
        assert "global_mapper" in seen and "mapper" in seen
        assert poses.registered_images == 85
