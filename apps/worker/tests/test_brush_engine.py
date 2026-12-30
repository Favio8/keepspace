"""Unit tests for BrushEngine quality gates (Laplacian blur, COLMAP ratio, missing binaries)."""

from __future__ import annotations

import struct
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from app.engines.base import (
    EngineError,
    FrameExtractionResult,
    JobContext,
    PoseEstimationResult,
    TrainingResult,
)
from app.engines.brush_engine import (
    BrushEngine,
    compute_laplacian_variance,
    parse_brush_progress_line,
    parse_colmap_points3d_count,
    parse_colmap_registered_images,
    select_and_promote_best_colmap_model,
    select_sharp_frames,
    validate_colmap_registration,
)
from app.main import create_app
from tests.conftest import auth_headers, make_settings, poll_job, upload_payload, worker_client


def _write_blurry_frame(path: Path, intensity: int = 128) -> None:
    arr = np.full((64, 64), intensity, dtype=np.uint8)
    Image.fromarray(arr, mode="L").save(path, format="PNG")


def _write_sharp_frame(path: Path, block: int = 4, offset: int = 0) -> None:
    y, x = np.indices((64, 64))
    checker = (((x // block) + (y // block)) % 2) * 255
    # A moving, non-repeating landmark distinguishes the views. Repeating
    # two static checkerboards must no longer pass as twenty camera poses.
    checker[:, offset:offset + 8] = 100
    Image.fromarray(checker.astype(np.uint8), mode="L").save(path, format="PNG")


def test_laplacian_blur_filter_triggers_err_too_blurry(tmp_path: Path) -> None:
    """AC-07: Uniform / blurry frames below threshold trigger ERR_TOO_BLURRY."""
    frames: list[Path] = []
    for idx in range(25):
        p = tmp_path / f"blur_{idx:03d}.png"
        _write_blurry_frame(p, intensity=100 + (idx % 5))
        frames.append(p)

    assert compute_laplacian_variance(frames[0]) == 0.0

    with pytest.raises(EngineError) as exc_info:
        select_sharp_frames(frames, target_frames=20, min_sharp_frames=20, blur_threshold=45.0)
    assert exc_info.value.code == "ERR_TOO_BLURRY"
    assert exc_info.value.details["sharp_frames"] == 0


def test_laplacian_filter_selects_sharp_frames_across_windows(tmp_path: Path) -> None:
    """Sharp textured frames survive while blurry frames are discarded."""
    frames: list[Path] = []
    for idx in range(30):
        p = tmp_path / f"cand_{idx:03d}.png"
        if idx % 3 == 0:
            _write_blurry_frame(p)
        else:
            _write_sharp_frame(p, block=2 if idx % 2 == 0 else 4, offset=idx)
        frames.append(p)

    selected, scored = select_sharp_frames(
        frames, target_frames=20, min_sharp_frames=20, blur_threshold=45.0
    )
    assert len(selected) == 20
    assert all(score >= 45.0 for _path, score in scored)


def test_colmap_registration_ratio_and_parsers(tmp_path: Path) -> None:
    """Registration ratio < 60% raises ERR_SFM_LOW_REGISTRATION; parsers handle txt & bin."""
    txt_dir = tmp_path / "sparse_txt"
    txt_dir.mkdir()
    lines = ["# Image list with two lines of data per image:\n"]
    for i in range(1, 13):  # 12 registered images out of 25 -> 48%
        lines.append(f"{i} 1 0 0 0 0 0 0 1 frame_{i:04d}.jpg\n")
        lines.append("10.0 20.0 -1\n")
    (txt_dir / "images.txt").write_text("".join(lines), encoding="utf-8")
    assert parse_colmap_registered_images(txt_dir) == 12

    with pytest.raises(EngineError) as exc_info:
        validate_colmap_registration(12, 25, min_ratio=0.60)
    assert exc_info.value.code == "ERR_SFM_LOW_REGISTRATION"

    # Binary images.bin format (first uint64 = registered image count)
    bin_dir = tmp_path / "sparse_bin"
    bin_dir.mkdir()
    (bin_dir / "images.bin").write_bytes(struct.pack("<Q", 20))
    assert parse_colmap_registered_images(bin_dir) == 20
    assert validate_colmap_registration(20, 25, min_ratio=0.60) == pytest.approx(0.80)


def test_brush_engine_missing_binaries_raise_err_engine_binary_missing(tmp_path: Path) -> None:
    cfg = make_settings(
        tmp_path,
        reconstruction_engine="brush",
        ffmpeg_path="definitely_missing_ffmpeg_bin",
        colmap_path="definitely_missing_colmap_bin",
        brush_path="definitely_missing_brush_bin",
    )
    engine = BrushEngine()
    ctx = JobContext(
        job_id="job_unit_01",
        space_id="2026-12_unit_123456",
        title="Unit Test",
        captured_at="2026-12-23T14:30:00+08:00",
        location=None,
        preset="balanced",
        engine_name="brush",
        extract_audio=False,
        is_reconstruct=False,
        raw_video_path=tmp_path / "missing.mp4",
        work_dir=tmp_path / "work",
        vault_dir=cfg.resolved_vault_dir,
        samples_dir=cfg.resolved_samples_dir,
        params=cfg.resolve_preset_params("balanced"),
        settings=cfg,
    )

    with pytest.raises(EngineError) as e_ffmpeg:
        engine.extract_frames(ctx)
    assert e_ffmpeg.value.code == "ERR_ENGINE_BINARY_MISSING"

    dummy_frames = FrameExtractionResult(
        frames_dir=tmp_path / "images",
        selected_frames=[],
        cover_path=None,
        ambient_audio_path=None,
    )
    with pytest.raises(EngineError) as e_colmap:
        engine.estimate_poses(ctx, dummy_frames)
    assert e_colmap.value.code == "ERR_ENGINE_BINARY_MISSING"

    dummy_poses = PoseEstimationResult(
        dataset_dir=tmp_path,
        sparse_dir=None,
        registered_images=20,
        total_images=20,
    )
    with pytest.raises(EngineError) as e_brush:
        engine.train_splats(ctx, dummy_frames, dummy_poses)
    assert e_brush.value.code == "ERR_ENGINE_BINARY_MISSING"


def test_brush_job_reports_structured_error_instead_of_500(tmp_path: Path, monkeypatch) -> None:
    """Reject missing tools up front, and retain a structured job error if they disappear later."""
    cfg = make_settings(
        tmp_path,
        reconstruction_engine="brush",
        ffmpeg_path="missing_ffmpeg_xyz",
        colmap_path="missing_colmap_xyz",
        brush_path="missing_brush_xyz",
    )
    headers = auth_headers()
    app = create_app(cfg)
    with worker_client(app) as client:
        rejected = client.post("/api/uploads/init", headers=headers, json={
            "filename": "capture.mp4", "total_size": 100, "engine": "brush",
        })
        assert rejected.status_code == 409
        assert rejected.json()["error"]["code"] == "ERR_ENGINE_BINARY_MISSING"
        assert rejected.json()["error"]["details"]["missing"] == ["ffmpeg", "colmap", "brush"]
        assert app.state.db.list_uploads() == [] and app.state.db.list_jobs() == []
        # Only the request-time probe sees the tools. The engine still checks its actual binaries.
        monkeypatch.setattr("app.media.resolve_binary", lambda name: name)
        comp = upload_payload(
            client,
            headers,
            b"video_payload" * 200,
            chunk_size=1024,
            title="Brush Missing Binaries",
            extra_init={"engine": "brush"},
        )
        job = poll_job(client, headers, comp["job_id"])
        assert job["status"] == "FAILED"
        assert job["error_code"] == "ERR_ENGINE_BINARY_MISSING"
        assert "ffmpeg" in (job["error_message"] or "").lower()


def test_parse_brush_progress_line() -> None:
    pct, psnr = parse_brush_progress_line("Step 2500 / 10000 | loss=0.041 | PSNR: 26.45", 10000)
    assert pct == pytest.approx(25.0)
    assert psnr == pytest.approx(26.45)

    pct2, psnr2 = parse_brush_progress_line("Training progress 72.5%", 10000)
    assert pct2 == pytest.approx(72.5)
    assert psnr2 is None

    pct3, psnr3 = parse_brush_progress_line(
        "[2026-12-23T05:29:56Z INFO  brush_cli] Refine iter 4001, 77542 splats.", 10000
    )
    assert pct3 == pytest.approx(40.01)
    assert psnr3 is None


def test_colmap_best_submodel_selection_and_promotion(tmp_path: Path) -> None:
    """COLMAP multi-model output (sparse/0=4 imgs vs sparse/1=50 imgs) promotes sparse/1 -> sparse/0."""
    sparse_root = tmp_path / "sparse"
    frag_0 = sparse_root / "0"
    full_1 = sparse_root / "1"
    frag_2 = sparse_root / "2"
    frag_0.mkdir(parents=True)
    full_1.mkdir(parents=True)
    frag_2.mkdir(parents=True)

    # Fragment 0: 4 images, 1291 3D points (matches real measured Honor video failure mode)
    (frag_0 / "images.bin").write_bytes(struct.pack("<Q", 4))
    (frag_0 / "points3D.bin").write_bytes(struct.pack("<Q", 1291))

    # Full model 1: 50 images, 7790 3D points
    (full_1 / "images.bin").write_bytes(struct.pack("<Q", 50))
    (full_1 / "points3D.bin").write_bytes(struct.pack("<Q", 7790))
    (full_1 / "cameras.bin").write_bytes(b"WINNER_CAMERAS_MARKER")

    # Tie-image fragment 2: 50 images, fewer 3D points (3000 < 7790)
    (frag_2 / "images.bin").write_bytes(struct.pack("<Q", 50))
    (frag_2 / "points3D.bin").write_bytes(struct.pack("<Q", 3000))

    assert parse_colmap_points3d_count(frag_0) == 1291
    assert parse_colmap_points3d_count(full_1) == 7790

    logs: list[str] = []
    promoted_dir, reg_count, pts_count = select_and_promote_best_colmap_model(
        sparse_root, log=logs.append
    )

    assert promoted_dir == sparse_root / "0"
    assert reg_count == 50
    assert pts_count == 7790
    assert (sparse_root / "0" / "cameras.bin").read_bytes() == b"WINNER_CAMERAS_MARKER"
    assert not (sparse_root / "1").exists()
    assert not (sparse_root / "2").exists()
    assert validate_colmap_registration(reg_count, 50, min_ratio=0.60) == pytest.approx(1.0)
    assert any("sparse/0" in line and "4 images" in line for line in logs)
    assert any("sparse/1" in line and "50 images" in line for line in logs)
    assert any("Promoted best COLMAP sub-model sparse/1 -> sparse/0" in line for line in logs)


def test_brush_compress_export_outputs_canonical_spz(tmp_path: Path) -> None:
    """BrushEngine.compress_export converts .ply to gzipped SPZ v3 and publishes scene.spz."""
    cfg = make_settings(tmp_path, reconstruction_engine="brush")
    work_dir = tmp_path / "work"
    export_dir = work_dir / "export"
    export_dir.mkdir(parents=True)

    # Create minimal valid 14-property 3DGS PLY
    n = 64
    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {n}\n"
        "property float x\nproperty float y\nproperty float z\n"
        "property float f_dc_0\nproperty float f_dc_1\nproperty float f_dc_2\n"
        "property float opacity\n"
        "property float scale_0\nproperty float scale_1\nproperty float scale_2\n"
        "property float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\n"
        "end_header\n"
    ).encode("ascii")
    arr = np.zeros((n, 14), dtype="<f4")
    arr[:, 0] = np.linspace(-1.0, 1.0, n)
    arr[:, 1] = np.linspace(-0.5, 0.5, n)
    arr[:, 6] = 3.0  # high opacity
    arr[:, 7:10] = -3.0
    arr[:, 10] = 1.0
    ply_path = export_dir / "scene.ply"
    ply_path.write_bytes(header + arr.tobytes())

    cover_path = work_dir / "cover.jpg"
    cover_path.write_bytes(b"FAKE_JPEG")
    raw_mp4 = tmp_path / "capture.mp4"
    raw_mp4.write_bytes(b"FAKE_MP4")

    ctx = JobContext(
        job_id="job_spz_01",
        space_id="2026-12_brush-spz_123456",
        title="Brush SPZ Space",
        captured_at="2026-12-23T14:30:00+08:00",
        location=None,
        preset="balanced",
        engine_name="brush",
        extract_audio=False,
        is_reconstruct=False,
        raw_video_path=raw_mp4,
        work_dir=work_dir,
        vault_dir=cfg.resolved_vault_dir,
        samples_dir=cfg.resolved_samples_dir,
        params=cfg.resolve_preset_params("balanced"),
        settings=cfg,
    )

    engine = BrushEngine()
    res = engine.compress_export(
        ctx,
        frames=FrameExtractionResult(work_dir / "images", [work_dir / "f0.jpg"], cover_path, None),
        poses=PoseEstimationResult(work_dir, None, 50, 50),
        training=TrainingResult(splat_path=ply_path, splat_count=n, psnr=27.5),
    )

    assert res.manifest.assets.splat == "scene.spz"
    assert res.manifest.reconstruction.splat_count == n
    spz_file = cfg.resolved_vault_dir / ctx.space_id / "scene.spz"
    assert spz_file.is_file()
    assert spz_file.read_bytes()[:2] == b"\x1f\x8b"  # gzipped SPZ v3
