"""Regression scenarios for dim pans, split reconstructions and clipped first views."""

import struct
from pathlib import Path

import numpy as np
import pytest

from app.engines import brush_engine, filters
from app.engines.base import EngineError, FrameExtractionResult
from app.engines.geometry import ColmapCamera, ColmapCameraPose, compute_canonical_alignment
from tests.test_pipeline_resilience import context
from tests.test_spz_and_geometry import write_sparse_fixture


@pytest.mark.parametrize("sharp_per_end", [12, 32])
def test_dim_pan_covers_original_timeline_even_when_ends_are_sharp(monkeypatch, sharp_per_end):
    paths = [Path(str(i)) for i in range(120)]
    values = [80 if i < sharp_per_end or i >= 120 - sharp_per_end else [15, 18, 33, 25][i % 4]
              for i in range(120)]
    monkeypatch.setattr(filters, "_score_frame", lambda p: (values[int(p.name)], np.array(int(p.name) * 3)))
    selected, scores = filters.select_sharp_frames(paths, target_frames=30)
    assert len(selected) == 30 and selected == sorted(set(selected), key=lambda p: int(p.name))
    assert {int(p.name) // 20 for p in selected} == set(range(6))
    assert sum(score >= 45 for _, score in scores) >= 20
    assert all(score in (80, 33) for _, score in scores)
    assert any(score == 33 for _, score in scores)


def test_dim_backfill_has_a_floor_and_cannot_bypass_sharp_gate(monkeypatch):
    paths = [Path(str(i)) for i in range(80)]
    values = [45.] * 19 + [15.75] * 11 + [15.74] * 50
    monkeypatch.setattr(filters, "_score_frame", lambda p: (values[int(p.name)], np.array(3 * int(p.name))))
    with pytest.raises(EngineError) as exc:
        filters.select_sharp_frames(paths, target_frames=40)
    assert exc.value.code == "ERR_TOO_BLURRY"
    values[-1] = 45.
    selected, scores = filters.select_sharp_frames(paths, target_frames=40)
    assert 20 < len(selected) <= 30
    assert selected[:20] == paths[:20] and selected[-1] == paths[-1]
    assert min(value for _, value in scores) == 15.75


def test_slow_brightening_pan_accumulates_motion_across_duplicates(monkeypatch):
    paths = [Path(str(i)) for i in range(12)]
    levels = [0] * 6 + list(range(1, 7))
    monkeypatch.setattr(filters, "_score_frame", lambda p: (50 + int(p.name), np.array(levels[int(p.name)])))
    selected, _ = filters.select_sharp_frames(paths, target_frames=4, min_sharp_frames=4)
    assert selected == [paths[i] for i in (6, 8, 10, 11)]


def test_camera_coverage_uses_per_view_focal_length():
    cameras = [
        ColmapCameraPose(i, str(i), np.zeros(3), np.array([0., -1., 0.]),
                         np.array([0., 0., 1.]), np.eye(3), cid)
        for i, cid in enumerate([1, 2, 2])
    ]
    intrinsics = {cid: ColmapCamera(cid, 1, 1600, 900, (fy, fy, 800., 450.))
                  for cid, fy in [(1, 800.), (2, 1500.)]}
    points = np.column_stack((np.linspace(-2.8, 2.8, 101), np.zeros(101), np.full(101, 4.)))
    alignment = compute_canonical_alignment(cameras, points, intrinsics)
    assert alignment.initial_camera.fov == pytest.approx(np.degrees(2 * np.arctan(450 / 800)))


@pytest.fixture
def cascade(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    engine = brush_engine.BrushEngine()
    monkeypatch.setattr(engine, "_require_binary", lambda name, *_: name)
    monkeypatch.setattr(engine, "_supports_global_mapper", lambda _: True)
    monkeypatch.setattr(engine, "_supports_view_graph_calibrator", lambda _: True)
    monkeypatch.setattr(engine, "_detect_colmap_flag_prefixes",
                        lambda _: ("FeatureExtraction", "FeatureMatching", "SiftExtraction"))
    commands = []

    def simulate(total, attempts, *, guided=True):
        models = iter(attempts)

        def run(cmd, *, timeout):
            assert timeout == ctx.settings.colmap_timeout_sec
            commands.append(cmd[1])
            if cmd[1] == "feature_extractor":
                assert cmd[cmd.index("--SiftExtraction.max_num_features") + 1] == "6144"
            if cmd[1] == "sequential_matcher":
                assert cmd[cmd.index("--SequentialMatching.overlap") + 1] == "15"
            if cmd[1] == "exhaustive_matcher":
                assert cmd[cmd.index("--ExhaustiveMatching.block_size") + 1] == "50"
                if commands.count("exhaustive_matcher") == 1:
                    assert cmd[-2:] == ["--FeatureMatching.guided_matching", "1"]
                    return 0 if guided else 1
                assert "--FeatureMatching.guided_matching" not in cmd
            if cmd[1] in ("mapper", "global_mapper"):
                output = Path(cmd[cmd.index("--output_path") + 1]) / "0"
                output.mkdir()
                attempt = next(models)
                if attempt is None:
                    return 1
                reg, pts = attempt
                write_sparse_fixture(output, reg, pts)
            if cmd[1] == "image_undistorter":
                return 1
            return 0

        monkeypatch.setattr(ctx, "run_subprocess", run)
        frames = FrameExtractionResult(ctx.work_dir / "images", [tmp_path / "f"] * total, None, None)
        poses = engine.estimate_poses(ctx, frames)
        assert list(ctx.work_dir.rglob("images.bin")) == [poses.sparse_dir / "images.bin"]
        assert filters.parse_colmap_registered_images(poses.sparse_dir) == poses.registered_images
        return poses.registered_images, filters.parse_colmap_points3d_count(poses.sparse_dir)

    return ctx, simulate, commands


@pytest.mark.parametrize("guided", [True, False])
def test_exhaustive_rescues_even_at_120_frames(cascade, guided):
    _, simulate, commands = cascade
    assert simulate(120, [(78, 5000), (77, 4900), (99, 4300)], guided=guided) == (99, 4300)
    assert commands.count("exhaustive_matcher") == (1 if guided else 2)
    assert commands.count("view_graph_calibrator") == commands.count("global_mapper") == 2


@pytest.mark.parametrize("total,reg", [(100, 70), (201, 130)])
def test_exhaustive_budget_limits(cascade, total, reg):
    _, simulate, commands = cascade
    assert simulate(total, [(reg, 4500)]) == (reg, 4500)
    assert "exhaustive_matcher" not in commands


def test_registration_ratio_cannot_rescue_three_points(cascade):
    _, simulate, commands = cascade
    with pytest.raises(EngineError) as exc:
        simulate(80, [(80, 0), (78, 3), (55, 0), (48, 3)])
    assert exc.value.code == "ERR_SFM_LOW_REGISTRATION"
    assert commands.count("mapper") == 2 and "exhaustive_matcher" in commands
    assert "image_undistorter" not in commands


def test_rescue_uses_the_same_quality_score_as_fragment_selection(cascade, monkeypatch):
    _, simulate, commands = cascade
    # Model the small apparent coverage gain of a spurious high-error closure.
    def score(path, registered, points, total):
        return filters.model_quality(path, registered, points, total) - (0.12 if registered > 65 else 0.)

    monkeypatch.setattr(brush_engine, "model_quality", score)
    assert simulate(100, [(62, 3000), (64, 3000), (66, 3000), (65, 3000)]) == (65, 3000)
    assert commands.count("mapper") == 2


@pytest.mark.parametrize("rescue,expected", [
    ([(61, 8000), None], (64, 3000)),
    ([(64, 4000), None], (64, 4000)),
    ([None, None], (64, 3000)),
])
def test_weaker_or_failed_rescue_never_destroys_better_model(cascade, rescue, expected):
    _, simulate, _ = cascade
    assert simulate(100, [(64, 3000), None, *rescue]) == expected


@pytest.mark.parametrize("total,reg,pts,accept", [
    (54, 27, 3000, True), (50, 24, 2500, True), (100, 42, 2500, True),
    (50, 23, 5000, False), (100, 41, 9000, False), (50, 24, 2499, False),
    (50, 25, 900, False), (50, 0, 0, False),
])
def test_partial_trajectory_requires_enough_geometry(cascade, total, reg, pts, accept):
    ctx, simulate, commands = cascade
    attempts = [(reg, pts), (12, 800), None, None]
    if accept:
        assert simulate(total, attempts) == (reg, pts)
        assert any("WARNING: Partial trajectory coverage" in line for line in ctx.log_tail())
    else:
        with pytest.raises(EngineError) as exc:
            simulate(total, attempts)
        assert exc.value.code == "ERR_SFM_LOW_REGISTRATION"
    assert commands.count("mapper") == 2
    with pytest.raises(EngineError):
        filters.validate_colmap_registration(reg, total, min_ratio=0.60)


@pytest.mark.parametrize("offset", [(1.6, 0., 0.), (0., 1., 0.)])
def test_centered_full_subject_beats_clipped_middle_view(offset):
    # Parallel optical axes, with the middle of the trajectory off-center.
    cameras = [
        ColmapCameraPose(i, str(i), np.array(center), np.array([0., -1., 0.]),
                         np.array([0., 0., 1.]), np.eye(3), 1)
        for i, center in enumerate([(0., 0., 0.), offset, offset])
    ]
    x, y = np.meshgrid(np.linspace(-2.3, 2.3, 140), np.linspace(-1.3, 1.3, 100))
    points = np.column_stack((x.ravel(), y.ravel(), np.full(x.size, 4.)))
    intrinsics = {1: ColmapCamera(1, 1, 1600, 900, (900., 900., 800., 450.))}
    alignment = compute_canonical_alignment(cameras, points, intrinsics)
    cam = alignment.initial_camera
    expected = alignment.scale * (alignment.R_align @ -alignment.centroid)
    np.testing.assert_allclose(cam.position, expected)
    np.testing.assert_allclose(cam.target, np.zeros(3), atol=1e-10)
    assert cam.fov == pytest.approx(np.degrees(2 * np.arctan(.5)))


def test_strict_mode_rejects_partial(cascade):
    ctx, simulate, _ = cascade
    ctx.settings.sfm_allow_partial = False
    with pytest.raises(EngineError):
        simulate(100, [(45, 3000), None, None, None])


def test_usable_model_preferred_over_more_frames(tmp_path):
    for name, frames, points in [("0", 50, 1800), ("1", 45, 3000)]:
        folder = tmp_path / name
        folder.mkdir()
        (folder / "images.bin").write_bytes(struct.pack("<Q", frames))
        (folder / "points3D.bin").write_bytes(struct.pack("<Q", points))
    _, frames, _ = filters.select_and_promote_best_colmap_model(tmp_path, usable=lambda n,p: n >= 42 and p >= 2500)
    assert frames == 45
