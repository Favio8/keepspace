"""Regression checks for source quality, scene geometry and bounded mobile copies."""

from dataclasses import replace
import gzip
import math
from pathlib import Path
import struct
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from app.engines import filters, registration, sfm_cache
from app.engines.base import EngineError
from app.engines.geometry import ColmapCameraPose, compute_canonical_alignment
from app.engines.mobile_model import derive_mobile_copy
from app.engines.spz import GaussianCloud, encode_spz_v3, prune_and_canonicalize
from tests.conftest import make_settings
from tests.test_spz_and_geometry import write_sparse_fixture


@pytest.mark.parametrize("quality,sigma", [(95, 3), (85, 8), (98, 20)])
def test_sensor_noise_does_not_supply_scene_detail(tmp_path, quality, sigma):
    rng = np.random.default_rng(42)
    frames = []
    for i in range(24):
        noisy = np.clip(128 + rng.normal(0., sigma, (256, 256)), 0, 255)
        frame = tmp_path / f"{i}.jpg"
        Image.fromarray(noisy.round().astype(np.uint8)).save(frame, quality=quality)
        frames.append(frame)
    assert filters.compute_laplacian_variance(frames[0]) > 45
    with pytest.raises(EngineError) as exc:
        filters.select_sharp_frames(frames, target_frames=20)
    assert exc.value.code == "ERR_TOO_BLURRY"
    assert exc.value.details["sharp_frames"] == 0


def test_static_sharp_views_cannot_fill_a_capture_even_across_an_exposure_change(tmp_path):
    y, x = np.indices((128, 128))
    checker = ((x // 9 + y // 7) % 2) * 100
    frames = []
    for i in range(30):
        f = tmp_path / f"{i}.png"
        Image.fromarray((checker + 3*i).astype(np.uint8)).save(f)
        frames.append(f)
    with pytest.raises(EngineError) as exc:
        filters.select_sharp_frames(frames, target_frames=20)
    assert exc.value.code == "ERR_SFM_LOW_REGISTRATION"
    assert exc.value.details["distinct_sharp_frames"] == 1


def test_final_set_includes_the_minimum_clear_views_not_only_the_candidates(monkeypatch):
    frames = [Path(str(i)) for i in range(200)]
    monkeypatch.setattr(filters, "_score_frame",
                        lambda p: (85 if int(p.name) < 20 else 18, np.array(5 * int(p.name))))
    chosen, scores = filters.select_sharp_frames(frames, target_frames=80)
    assert sum(score >= 45 for _, score in scores) == 20
    assert chosen[:20] == frames[:20]
    assert 20 < len(chosen) <= 30


def _circle(times):
    angle = times / 60. * 2 * math.pi
    return np.column_stack([times, np.sin(angle), np.cos(angle), np.full_like(times, .1)])


def test_cross_preset_reconstruction_preserves_shared_source_frames(monkeypatch):
    monkeypatch.setattr(filters, "_score_frame", lambda p: (100., np.array(5 * int(p.name))))
    common = []
    for target in (45, 60, 80, 100, 120, 150):
        size = filters.SHARED_VIEWS * math.ceil((target * 2.5) / filters.SHARED_VIEWS)
        # First source frame at or after each nominal slot at 29.97 fps.
        rate = 30000 / 1001
        times = np.round(np.ceil(np.arange(size) * (60 * rate / size) - 1e-8) / rate, 6)
        chosen, _ = filters.select_sharp_frames(
            [Path(str(i)) for i in range(size)], target_frames=target,
            timestamps=times.tolist(), duration=60.,
        )
        common.append({times[int(p.name)] for p in chosen})
    assert len(set.intersection(*common)) >= 20


def test_legacy_source_times_register_across_different_sampling_rates():
    old = _circle(np.ceil(np.arange(45) * 112 / 45) * 60 / 112)
    new = _circle(np.ceil(np.arange(120) * 300 / 120) * 60 / 300)
    ids, target = registration._shared_times(new, old)
    assert len(ids) >= 8
    assert registration.fit_trajectory(new[ids, 1:], target) is not None
    # Do not extrapolate from one end, bridge a tracking interruption or
    # accept duplicate timestamps as independent measurements.
    assert registration._shared_times(new[:10], new) is None
    duplicate = new.copy()
    duplicate[1] = duplicate[0]
    assert registration._shared_times(new, duplicate) is None
    gap = new[[0, 1, 2, 3, -3, -2, -1]]
    assert registration._shared_times(new, gap) is None


@pytest.mark.parametrize("points,baseline", [(0, 1), (3, 1), (50, 0)])
def test_sparse_cache_requires_geometry_even_with_valid_hashes(tmp_path, points, baseline):
    ctx = SimpleNamespace(settings=make_settings(tmp_path), space_id="room")
    source, target = tmp_path / "source", tmp_path / "restore"
    write_sparse_fixture(source, 12, points, baseline=baseline)
    key = "c" * 64
    sfm_cache.save_sparse(ctx, key, source)
    assert not sfm_cache.restore_sparse(ctx, key, target, 12)
    assert not target.exists()


def test_sparse_cache_retries_transient_windows_sharing_violations(tmp_path, monkeypatch):
    ctx = SimpleNamespace(settings=make_settings(tmp_path), space_id="room")
    source, target = tmp_path / "source", tmp_path / "restore"
    write_sparse_fixture(source, 12, 64)
    key = "c" * 64
    # Fail exactly once at each publication point. Existing good files must
    # survive both the replacement and the copy into the fresh job directory.
    rename = Path.rename
    blocked = set()

    def first_attempt_locked(path, dest):
        if dest not in blocked:
            blocked.add(dest)
            raise PermissionError("file still being indexed")
        return rename(path, dest)

    monkeypatch.setattr(Path, "rename", first_attempt_locked)
    sfm_cache.save_sparse(ctx, key, source)
    sfm_cache.save_sparse(ctx, key, source)
    assert sfm_cache.restore_sparse(ctx, key, target, 12) == 12
    assert len(blocked) == 3
    for name in ("images.bin", "points3D.bin", "cameras.bin"):
        assert (target / name).read_bytes() == (source / name).read_bytes()


def _cloud(n=100):
    return GaussianCloud(
        positions=np.zeros((n, 3), np.float32),
        f_dc=np.zeros((n, 3), np.float32),
        opacity=np.full(n, 2., np.float32),
        log_scales=np.full((n, 3), -4., np.float32),
        quats_wxyz=np.tile(np.array([1., 0., 0., 0.], np.float32), (n, 1)),
    )


def _alignment():
    return replace(compute_canonical_alignment([]), has_points=True)


@pytest.mark.parametrize("giants", [19, 20, 21, 22])
def test_giant_removal_does_not_switch_off_above_a_fifth(giants):
    cloud = _cloud()
    cloud.log_scales[:giants] = math.log(3.)
    kept, _, counts = prune_and_canonicalize(cloud, alignment=_alignment())
    assert counts["pruned_floaters"] == giants
    assert kept.count == 100 - giants


def test_ambiguous_large_points_are_ranked_and_sheet_is_protected():
    cloud = _cloud()
    cloud.log_scales[:24] = np.log([.3, 1., 2.])
    cloud.log_scales[24] = np.log([.005, 1., 2.])
    cloud.log_scales[25] = np.log([.5, 1., 2.4])
    kept, _, counts = prune_and_canonicalize(cloud, alignment=_alignment())
    assert counts["suspected_floaters"] == 25
    assert counts["pruned_floaters"] == 20
    assert np.any(np.exp(kept.log_scales[:, 0]) < .006)
    assert np.max(np.exp(kept.log_scales)) <= 2.01


def test_cap_does_not_reward_large_diffuse_blobs():
    cloud = _cloud()
    cloud.log_scales[:20] = math.log(.8)
    kept, _, counts = prune_and_canonicalize(cloud, alignment=_alignment(), max_splats=80)
    assert counts["pruned_cap"] == 20
    assert np.max(np.exp(kept.log_scales)) < .02


def test_camera_haze_removed_with_supported_thin_details_preserved():
    cloud = _cloud()
    cloud.positions[:3] = [[0, 0, 3.99], [1.2, 0, 0], [0, 0, 5.]]
    cloud.log_scales[:3] = np.log([[.25, .25, .25], [.002, .003, .45], [.002, .003, .45]])
    cloud.opacity[:3] = -2
    cameras = [
        ColmapCameraPose(i, str(i), np.array([.1 * i, 0, 4.]), np.array([0., 1., 0.]),
                         np.array([0., 0., -1.]), np.eye(3)) for i in range(2)
    ]
    kept, _, counts = prune_and_canonicalize(cloud, alignment=replace(_alignment(), cameras=cameras))
    assert counts["pruned_floaters"] == 2
    assert kept.count == 98
    np.testing.assert_allclose(kept.positions[0], [1.2, 0, 0])


def test_outlier_distance_uses_registered_core_instead_of_global_origin():
    cloud = _cloud()
    cloud.positions[0, 0] = -40.
    kept, _, counts = prune_and_canonicalize(
        cloud, alignment=_alignment(),
        register=lambda a: replace(a, centroid=np.array([-40., 0., 0.])),
    )
    assert counts["pruned_outliers"] == 1
    np.testing.assert_allclose(kept.positions[:, 0], 40.)


def _write_splat(path, n=10_000):
    data = np.zeros((n, 32), np.uint8)
    xyz = data[:, :12].view("<f4")
    xyz[:, 0] = np.where(np.arange(n) % 2, 1., -1.)
    xyz[-1, 0] = 0.
    data[:, 12:24].view("<f4")[:] = .01
    data[:, 27] = 255
    data[:, 28:] = [255, 128, 128, 128]
    path.write_bytes(data.tobytes())


def test_mobile_budget_retains_both_alternating_surfaces_and_sparse_and_pinned_detail(tmp_path):
    source = tmp_path / "master.splat"
    _write_splat(source)
    unchanged = source.read_bytes()

    def sample(name, anchors):
        output = tmp_path / name
        assert derive_mobile_copy(source, output, max_points=5_000, anchors=anchors) == 5_000
        return np.frombuffer(output.read_bytes(), dtype="<f4").reshape(-1, 8)[:, 0]

    plain = sample("plain.splat", [])
    pinned = sample("pinned.splat", [[1., 0., 0.]])
    np.testing.assert_array_equal(pinned, sample("again.splat", [[1., 0., 0.]]))
    assert np.count_nonzero(plain == 0.) == np.count_nonzero(pinned == 0.) == 1
    assert 2200 < (plain > 0).sum() < 2800
    assert 3000 < (pinned > 0).sum() < 4500
    assert source.read_bytes() == unchanged


@pytest.mark.parametrize("endian,order", [("<", "little"), (">", "big")])
def test_compact_ply_supports_arbitrary_field_order_and_excludes_trailing_faces(tmp_path, endian, order):
    source, out = tmp_path / "master.ply", tmp_path / "phone.ply"
    header = (f"ply\nformat binary_{order}_endian 1.0\nelement vertex 200\n"
              "property float z\nproperty float opacity\nproperty float y\nproperty float x\n"
              "element face 1\nproperty list uchar int vertex_indices\nend_header\n")
    rows = np.zeros((200, 4), dtype=endian + "f4")
    rows[:, 1] = 2.
    rows[:, 3] = np.arange(200) % 2
    source.write_bytes(header.encode() + rows.tobytes() + struct.pack(endian + "B3i", 3, 0, 1, 2))
    assert derive_mobile_copy(source, out, max_points=100) == 100
    description, payload = out.read_bytes().split(b"end_header\n")
    assert b"element vertex 100" in description and b"face" not in description
    xyz = np.frombuffer(payload, dtype=endian + "f4").reshape(100, 4)
    assert set(xyz[:, 3]) == {0., 1.}


def test_phone_tier_preserves_sh_and_never_discards_visible_rows_for_padding(tmp_path):
    source, out = tmp_path / "master.spz", tmp_path / "phone.spz"
    cloud = _cloud(1000)
    cloud.opacity[:500] = -30.
    cloud.sh_coeffs = np.zeros((1000, 15, 3), dtype=np.float32)
    source.write_bytes(encode_spz_v3(cloud))
    assert derive_mobile_copy(source, out, max_points=400) == 400
    decoded = gzip.decompress(out.read_bytes())
    assert decoded[12] == 1
    assert len(decoded) == 16 + 400 * 29
    assert min(decoded[16+9*400:16+10*400]) > 0
