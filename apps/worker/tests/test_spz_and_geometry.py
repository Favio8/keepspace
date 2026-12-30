"""Unit tests for SPZ v3 bit-for-bit encoding, COLMAP gravity canonicalization, pruning, GPS, and vault headers."""

from __future__ import annotations

import gzip
import json
import math
import struct
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pytest

from app.engines.base import FrameExtractionResult, JobContext, PoseEstimationResult, TrainingResult
from app.engines.exporter import finalize_space_export
from app.engines.geometry import (
    compute_colmap_canonical_alignment,
    parse_colmap_images,
    parse_colmap_points3d,
    quat_wxyz_to_rotmat,
    rotmat_to_quat_wxyz,
    transform_gaussians,
)
from app.engines.spz import (
    SH_C0,
    SPZ_COLOR_SCALE,
    SPZ_MAGIC,
    GaussianCloud,
    convert_ply_to_spz,
    encode_spz_v3,
    prune_and_canonicalize,
    read_gaussian_ply,
)
from app.main import create_app
from app.media import parse_iso6709_location
from app.schemas import CameraPose
from tests.conftest import auth_headers, make_settings, worker_client


def _js_decode_spz_v3(spz_bytes: bytes) -> dict[str, np.ndarray]:
    """Exact Python port of `packages/viewer/src/viewer/splat/spzLoader.ts` for bit-exact verification."""
    assert len(spz_bytes) > 2 and spz_bytes[0] == 0x1F and spz_bytes[1] == 0x8B
    raw = gzip.decompress(spz_bytes)
    assert len(raw) >= 16
    magic, version, n, sh_degree, frac_bits, flags, reserved = struct.unpack_from("<IIIBBBB", raw, 0)
    assert magic == SPZ_MAGIC
    assert version == 3
    assert sh_degree == 0
    assert flags == 0 and reserved == 0

    pos_off = 16
    alpha_off = pos_off + n * 9
    color_off = alpha_off + n
    scale_off = color_off + n * 3
    rot_off = scale_off + n * 3
    assert rot_off + n * 4 == len(raw)

    centers = np.zeros((n, 3), dtype=np.float32)
    scales = np.zeros((n, 3), dtype=np.float32)
    rotations = np.zeros((n, 4), dtype=np.float32)
    colors = np.zeros((n, 4), dtype=np.uint8)
    pos_scale = 1.0 / (1 << frac_bits)

    for i in range(n):
        for a in range(3):
            b = pos_off + (i * 3 + a) * 3
            v = raw[b] | (raw[b + 1] << 8) | (raw[b + 2] << 16)
            if v & 0x800000:
                v |= ~0xFFFFFF
            centers[i, a] = v * pos_scale
            scales[i, a] = math.exp(raw[scale_off + i * 3 + a] / 16.0 - 10.0)
            c = (raw[color_off + i * 3 + a] / 255.0 - 0.5) / SPZ_COLOR_SCALE
            rgb = min(1.0, max(0.0, 0.5 + SH_C0 * c))
            colors[i, a] = math.floor(rgb * 255.0 + 0.5)
        colors[i, 3] = raw[alpha_off + i]

        # Exact spzLoader.ts decodeRotation (version === 3)
        b = rot_off + i * 4
        comp = raw[b] | (raw[b + 1] << 8) | (raw[b + 2] << 16) | (raw[b + 3] << 24)
        largest = (comp >> 30) & 3
        mask = (1 << 9) - 1
        q = [0.0, 0.0, 0.0, 0.0]  # x, y, z, w
        sum_sq = 0.0
        for k in range(3, -1, -1):
            if k == largest:
                continue
            mag = comp & mask
            neg = (comp >> 9) & 1
            comp >>= 10
            val = math.sqrt(0.5) * (mag / mask)
            q[k] = -val if neg else val
            sum_sq += val * val
        q[largest] = math.sqrt(max(0.0, 1.0 - sum_sq))
        # Output (w, x, y, z) normalized
        # The viewer writes Float32Array before calling normalizeQuat.
        rotations[i] = [q[3], q[0], q[1], q[2]]
        w, x, y, z = rotations[i].tolist()
        norm = math.hypot(w, x, y, z)
        rotations[i] = [w / norm, x / norm, y / norm, z / norm]

    return {
        "centers": centers,
        "scales": scales,
        "rotations": rotations,
        "colors": colors,
    }


def _write_brush_59prop_ply(path: Path, cloud: GaussianCloud) -> None:
    """Write a binary little-endian 59-property PLY matching Brush v0.3.0 exact property order."""
    n = cloud.count
    lines = ["ply", "format binary_little_endian 1.0", f"element vertex {n}"]
    for i in range(3):
        lines.append(f"property float f_dc_{i}")
    for i in range(45):
        lines.append(f"property float f_rest_{i}")
    lines.append("property float opacity")
    for i in range(4):
        lines.append(f"property float rot_{i}")
    for i in range(3):
        lines.append(f"property float scale_{i}")
    for axis in ("x", "y", "z"):
        lines.append(f"property float {axis}")
    lines.append("end_header\n")
    header = "\n".join(lines).encode("ascii")

    buf = np.zeros((n, 59), dtype="<f4")
    buf[:, 0:3] = cloud.f_dc
    buf[:, 48] = cloud.opacity
    buf[:, 49:53] = cloud.quats_wxyz
    buf[:, 53:56] = cloud.log_scales
    buf[:, 56:59] = cloud.positions
    path.write_bytes(header + buf.tobytes())


def _write_colmap_binary_model(
    model_dir: Path,
    cameras: list[tuple[int, str, tuple[float, float, float, float], tuple[float, float, float]]],
    points_3d: np.ndarray,
) -> None:
    """Write valid COLMAP images.bin and points3D.bin files."""
    model_dir.mkdir(parents=True, exist_ok=True)
    img_parts = [struct.pack("<Q", len(cameras))]
    for img_id, name, qvec, tvec in cameras:
        img_parts.append(struct.pack("<I4d3dI", img_id, *qvec, *tvec, 1))
        img_parts.append(name.encode("utf-8") + b"\x00")
        # 2 dummy 2D points per image
        img_parts.append(struct.pack("<Q", 2))
        img_parts.append(struct.pack("<ddqddq", 100.0, 200.0, 1, 300.0, 400.0, -1))
    (model_dir / "images.bin").write_bytes(b"".join(img_parts))

    pts_parts = [struct.pack("<Q", len(points_3d))]
    for idx, (x, y, z) in enumerate(points_3d, start=1):
        pts_parts.append(struct.pack("<Q3d3BdQ", idx, float(x), float(y), float(z), 200, 180, 160, 0.5, 1))
        pts_parts.append(struct.pack("<II", 1, 0))
    (model_dir / "points3D.bin").write_bytes(b"".join(pts_parts))


def write_sparse_fixture(folder: Path, registered: int, points: int, *, baseline: float = 1.) -> None:
    """Valid binary SfM records for mapper, cache and recovery checks."""
    cameras = [
        (i + 1, f"frame_{i:04d}.jpg", (1, 0, 0, 0), (-baseline * i / registered, 0, 0))
        for i in range(registered)
    ]
    xyz = np.random.default_rng(26).normal(size=(points, 3)) + [0, 0, 4]
    _write_colmap_binary_model(folder, cameras, xyz)
    (folder / "cameras.bin").write_bytes(struct.pack("<QIiQQ4d", 1, 1, 1, 640, 480, 520, 520, 320, 240))


def test_spz_v3_roundtrip_matches_js_decoder_bit_for_bit() -> None:
    """SPZ v3 encode -> exact spzLoader.ts decode roundtrip across all 4 quaternion largest indices."""
    rng = np.random.default_rng(42)

    # Explicitly craft quaternions covering largest = 0(x), 1(y), 2(z), 3(w) with both + and - signs
    crafted_wxyz = np.array(
        [
            [0.12, 0.92, -0.25, 0.27],   # largest = x (+), index 0
            [-0.12, -0.92, 0.25, -0.27], # largest = x (-), index 0
            [0.18, -0.21, 0.91, 0.31],   # largest = y (+), index 1
            [0.18, 0.21, -0.91, -0.31],  # largest = y (-), index 1
            [0.22, 0.19, -0.28, 0.91],   # largest = z (+), index 2
            [-0.22, -0.19, 0.28, -0.91], # largest = z (-), index 2
            [0.93, -0.15, 0.22, -0.25],  # largest = w (+), index 3
            [-0.93, 0.15, -0.22, 0.25],  # largest = w (-), index 3
        ],
        dtype=np.float64,
    )
    random_q = rng.normal(size=(64, 4))
    all_q = np.vstack([crafted_wxyz, random_q])
    all_q /= np.linalg.norm(all_q, axis=1, keepdims=True)
    n = len(all_q)

    positions = rng.uniform(-12.0, 12.0, size=(n, 3)).astype(np.float32)
    f_dc = rng.uniform(-1.6, 1.6, size=(n, 3)).astype(np.float32)
    opacity = rng.uniform(-2.5, 4.0, size=(n,)).astype(np.float32)
    log_scales = rng.uniform(-7.0, 1.5, size=(n, 3)).astype(np.float32)

    cloud = GaussianCloud(
        positions=positions,
        f_dc=f_dc,
        opacity=opacity,
        log_scales=log_scales,
        quats_wxyz=all_q.astype(np.float32),
    )
    spz_bytes = encode_spz_v3(cloud)
    decoded = _js_decode_spz_v3(spz_bytes)

    # 1. Positions within 12-bit fixed-point resolution (1 / 4096 = 2.44e-4)
    np.testing.assert_allclose(decoded["centers"], positions, atol=1.0 / 4096.0 + 1e-5)

    # 2. Scales within exp(0.5 / 16) relative quantization tolerance (~3.2%)
    expected_scales = np.exp(log_scales)
    np.testing.assert_allclose(decoded["scales"], expected_scales, rtol=0.04)

    # 3. Colors & alphas match within quantization step
    expected_rgb = np.round(np.clip(0.5 + SH_C0 * f_dc, 0.0, 1.0) * 255.0)
    expected_alpha = np.round((1.0 / (1.0 + np.exp(-opacity))) * 255.0)
    assert np.max(np.abs(decoded["colors"][:, :3].astype(float) - expected_rgb)) <= 3.0
    assert np.max(np.abs(decoded["colors"][:, 3].astype(float) - expected_alpha)) <= 1.0

    # 4. Quaternions: |dot(q_orig, q_decoded)| > 0.9999 for ALL 4 largest indices and random SO(3)
    dots = np.abs(np.sum(all_q * decoded["rotations"].astype(np.float64), axis=1))
    assert float(np.min(dots)) > 0.9999, f"Min quaternion dot={float(np.min(dots))}"


def test_read_brush_59prop_ply_arbitrary_property_order(tmp_path: Path) -> None:
    """Brush v0.3.0 59-property PLY with x,y,z at the END parses cleanly and compresses strongly."""
    rng = np.random.default_rng(7)
    n = 2000
    cloud = GaussianCloud(
        positions=rng.normal(0.0, 1.5, size=(n, 3)).astype(np.float32),
        f_dc=rng.uniform(-1.0, 1.0, size=(n, 3)).astype(np.float32),
        opacity=rng.uniform(0.5, 4.0, size=(n,)).astype(np.float32),
        log_scales=rng.uniform(-5.0, -1.5, size=(n, 3)).astype(np.float32),
        quats_wxyz=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n, 1)),
    )
    ply_path = tmp_path / "brush_59.ply"
    _write_brush_59prop_ply(ply_path, cloud)

    parsed = read_gaussian_ply(ply_path)
    assert parsed.count == n
    np.testing.assert_allclose(parsed.positions, cloud.positions, atol=1e-6)
    np.testing.assert_allclose(parsed.f_dc, cloud.f_dc, atol=1e-6)
    np.testing.assert_allclose(parsed.opacity, cloud.opacity, atol=1e-6)
    np.testing.assert_allclose(parsed.log_scales, cloud.log_scales, atol=1e-6)
    np.testing.assert_allclose(parsed.quats_wxyz, cloud.quats_wxyz, atol=1e-6)

    spz_path = tmp_path / "scene.spz"
    stats, _ = convert_ply_to_spz(ply_path, spz_path)
    assert spz_path.is_file()
    assert stats.input_splats == n
    assert stats.kept_splats > 1900
    assert stats.output_bytes < stats.input_bytes / 8.0  # > 8x compression vs 59-float PLY


def test_gravity_yup_canonicalization_and_real_camera(tmp_path: Path) -> None:
    """COLMAP OpenCV upside-down world (up=[0,-1,0], scene at +Z=16) canonicalizes to Y-up centered."""
    rng = np.random.default_rng(123)

    # Simulate real Honor video COLMAP output: cameras near origin with R ≈ I (OpenCV: +Y down, +Z forward)
    cameras = []
    for i in range(10):
        # Slight horizontal pan along X around [0.14, 0.07, 0.02], R = I -> t = -R @ C = -C
        cx = 0.14 + (i - 4.5) * 0.12
        cy = 0.07
        cz = 0.02
        cameras.append((i + 1, f"frame_{i:04d}.jpg", (1.0, 0.0, 0.0, 0.0), (-cx, -cy, -cz)))

    # 3D scene points clustered around [-0.7, 0.07, 16.0] with radius ~4.0
    pts_3d = rng.normal(loc=[-0.7, 0.07, 16.0], scale=[2.5, 1.5, 2.5], size=(500, 3))

    sparse_dir = tmp_path / "sparse" / "0"
    _write_colmap_binary_model(sparse_dir, cameras, pts_3d)

    parsed_cams = parse_colmap_images(sparse_dir)
    parsed_pts = parse_colmap_points3d(sparse_dir)
    assert len(parsed_cams) == 10
    assert parsed_pts.shape == (500, 3)

    alignment = compute_colmap_canonical_alignment(sparse_dir)
    assert alignment is not None

    # R_align must be right-handed orthonormal (det = +1)
    assert float(np.linalg.det(alignment.R_align)) == pytest.approx(1.0, abs=1e-6)
    np.testing.assert_allclose(alignment.R_align @ alignment.R_align.T, np.eye(3), atol=1e-6)

    # OpenCV sky [0, -1, 0] must map to Three.js +Y [0, +1, 0]!
    mapped_up = alignment.R_align @ np.array([0.0, -1.0, 0.0])
    np.testing.assert_allclose(mapped_up, np.array([0.0, 1.0, 0.0]), atol=1e-5)

    # OpenCV forward [0, 0, +1] must map to Three.js -Z [0, 0, -1]!
    mapped_fwd = alignment.R_align @ np.array([0.0, 0.0, 1.0])
    np.testing.assert_allclose(mapped_fwd, np.array([0.0, 0.0, -1.0]), atol=1e-5)

    # Initial camera must be upright, placed at +Z looking toward scene center near origin
    cam = alignment.initial_camera
    assert cam.up == [0.0, 1.0, 0.0]
    pos = np.array(cam.position)
    tgt = np.array(cam.target)
    dist = float(np.linalg.norm(pos - tgt))
    assert dist >= 0.35
    look_dir = (tgt - pos) / dist
    to_origin = (-pos) / float(np.linalg.norm(pos))
    assert float(np.dot(look_dir, to_origin)) > 0.90
    assert pos[2] > 0.0  # Camera sits on +Z side looking toward -Z!

    # Verify transform_gaussians applies exact SO(3) rotation to ellipsoid orientations
    q_in = rng.normal(size=(20, 4))
    q_in /= np.linalg.norm(q_in, axis=1, keepdims=True)
    pos_out, ls_out, q_out = transform_gaussians(
        pts_3d[:20].astype(np.float32),
        np.full((20, 3), -3.0, dtype=np.float32),
        q_in.astype(np.float32),
        alignment.R_align,
        alignment.centroid,
        alignment.scale,
    )
    # Transformed scene is centered near origin with normalized scale
    all_pos_out, _, _ = transform_gaussians(
        pts_3d.astype(np.float32),
        np.zeros((500, 3), dtype=np.float32),
        np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (500, 1)),
        alignment.R_align,
        alignment.centroid,
        alignment.scale,
    )
    assert float(np.linalg.norm(np.median(all_pos_out, axis=0))) < 0.25
    assert float(np.percentile(np.linalg.norm(all_pos_out, axis=1), 80)) == pytest.approx(2.5, abs=0.15)
    np.testing.assert_allclose(ls_out, -3.0 + math.log(alignment.scale), atol=1e-5)
    for i in range(20):
        expected_R = alignment.R_align @ quat_wxyz_to_rotmat(q_in[i])
        actual_R = quat_wxyz_to_rotmat(q_out[i])
        np.testing.assert_allclose(actual_R, expected_R, atol=1e-5)

    # Also test rotmat_to_quat_wxyz exact roundtrip for 180-deg flip R_align
    q_align = rotmat_to_quat_wxyz(alignment.R_align)
    np.testing.assert_allclose(quat_wxyz_to_rotmat(q_align), alignment.R_align, atol=1e-6)


def test_colmap_text_fallback_parser(tmp_path: Path) -> None:
    """images.txt and points3D.txt fallbacks parse camera poses and 3D points cleanly."""
    sparse_txt = tmp_path / "sparse_txt"
    sparse_txt.mkdir()
    (sparse_txt / "images.txt").write_text(
        "# comment\n"
        "1 1 0 0 0 0 0 0 1 frame_0000.jpg\n"
        "10 20 -1\n"
        "2 1 0 0 0 -1 0 0 1 frame_0001.jpg\n"
        "30 40 -1\n",
        encoding="utf-8",
    )
    (sparse_txt / "points3D.txt").write_text(
        "# comment\n"
        "1 0.0 0.0 5.0 255 255 255 0.1 1 0\n"
        "2 1.0 0.0 5.0 255 255 255 0.1 1 0\n"
        "3 0.0 1.0 5.0 255 255 255 0.1 1 0\n"
        "4 -1.0 -1.0 6.0 255 255 255 0.1 1 0\n",
        encoding="utf-8",
    )
    alignment = compute_colmap_canonical_alignment(sparse_txt)
    assert alignment is not None
    assert len(alignment.cameras) == 2
    assert alignment.has_points is True


def test_floater_pruning_and_max_splats_cap() -> None:
    """Prunes NaN/Inf, ultra-faint (<0.02 alpha), far outliers (>12*r_core), and enforces max_splats."""
    rng = np.random.default_rng(99)
    n_good = 120
    pos_good = rng.normal(0.0, 1.0, size=(n_good, 3)).astype(np.float32)
    op_good = np.linspace(0.0, 4.0, n_good, dtype=np.float32)  # sigmoid >= 0.5

    # Add 3 NaN/Inf splats
    pos_nan = np.array([[np.nan, 0.0, 0.0], [np.inf, 0.0, 0.0], [0.0, -np.inf, 0.0]], dtype=np.float32)
    # Add 5 ultra-faint floaters (opacity = -6.0 -> sigmoid ≈ 0.0025 < 0.02)
    pos_faint = rng.normal(0.0, 0.5, size=(5, 3)).astype(np.float32)
    op_faint = np.full((5,), -6.0, dtype=np.float32)
    # Add 4 extreme spatial outliers at distance ~500 (> 12 * r_core)
    pos_far = np.array([[500.0, 0.0, 0.0], [-400.0, 300.0, 0.0], [0.0, 0.0, 600.0], [0.0, -550.0, 0.0]], dtype=np.float32)

    total = n_good + 3 + 5 + 4
    cloud = GaussianCloud(
        positions=np.vstack([pos_good, pos_nan, pos_faint, pos_far]),
        f_dc=np.zeros((total, 3), dtype=np.float32),
        opacity=np.concatenate([op_good, np.ones(3, np.float32), op_faint, np.full(4, 3.0, np.float32)]),
        log_scales=np.full((total, 3), -2.5, dtype=np.float32),
        quats_wxyz=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (total, 1)),
    )

    pruned, _, counts = prune_and_canonicalize(cloud, max_splats=80)
    assert counts["pruned_nonfinite"] == 3
    assert counts["pruned_faint"] == 5
    assert counts["pruned_outliers"] == 4
    assert counts["pruned_cap"] == 40
    assert pruned.count == 80
    assert np.all(np.isfinite(pruned.positions))
    assert float(np.max(np.linalg.norm(pruned.positions, axis=1))) < 50.0


def test_iso6709_gps_tag_parsing() -> None:
    """ISO-6709 GPS tags from Honor/Android/iOS MP4 containers parse accurately."""
    honor = parse_iso6709_location("+34.1257+108.8238/")
    assert honor == {"name": None, "lat": 34.1257, "lng": 108.8238}

    with_alt = parse_iso6709_location("+34.1257+108.8238+420.5/")
    assert with_alt == {"name": None, "lat": 34.1257, "lng": 108.8238}

    southern = parse_iso6709_location("-33.8688+151.2093")
    assert southern == {"name": None, "lat": -33.8688, "lng": 151.2093}

    assert parse_iso6709_location(None) is None
    assert parse_iso6709_location("not-a-coord") is None
    assert parse_iso6709_location("+95.0000+108.0000/") is None  # lat out of range


def test_exporter_engine_upgrade_updates_camera_cover_and_cleans_old_ply(tmp_path: Path) -> None:
    """Upgrading mock (scene.ply) -> brush (scene.spz) updates initial_camera & cover, removes old .ply."""
    cfg = make_settings(tmp_path)
    vault_dir = cfg.resolved_vault_dir
    space_id = "2026-12_upgrade_abcdef"
    space_dir = vault_dir / space_id
    space_dir.mkdir(parents=True, exist_ok=True)

    # Seed existing mock space with scene.ply, old cover, and a saved pin
    (space_dir / "scene.ply").write_bytes(b"OLD_MOCK_PLY_BYTES")
    (space_dir / "cover.jpg").write_bytes(b"OLD_MOCK_COVER")
    manifest = {
        "schema_version": "1.0",
        "id": space_id,
        "title": "My Room",
        "captured_at": "2026-12-23T12:00:00+08:00",
        "location": None,
        "assets": {
            "splat": "scene.ply",
            "ambient_audio": None,
            "cover": "cover.jpg",
            "raw_video": "raw/capture.mp4",
        },
        "reconstruction": {
            "engine": "mock",
            "preset": "balanced",
            "frames_used": 80,
            "splat_count": 9000,
            "psnr": None,
            "duration_sec": 1.0,
            "created_at": "2026-12-23T12:00:00+08:00",
        },
        "initial_camera": {
            "position": [2.0, 2.0, 2.0],
            "target": [0.0, 0.0, 0.0],
            "up": [0.0, 1.0, 0.0],
            "fov": 50.0,
        },
        "pins": [
            {
                "id": "pin_keep",
                "position": [0.1, 0.2, 0.3],
                "title": "Keep Me",
                "note": "Must survive upgrade",
                "photos": [],
                "created_at": "2026-12-23T12:05:00+08:00",
            }
        ],
    }
    (space_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    new_cover = work_dir / "cover.jpg"
    new_cover.write_bytes(b"NEW_REAL_SHARP_COVER")
    new_spz = work_dir / "scene.spz"
    new_spz.write_bytes(b"NEW_SPZ_DATA")

    new_cam = CameraPose(position=[0.2, 0.1, 4.5], target=[0.0, 0.0, 0.0], up=[0.0, 1.0, 0.0], fov=52.0)
    ctx = JobContext(
        job_id="job_upg_01",
        space_id=space_id,
        title="My Room",
        captured_at="2026-12-23T12:00:00+08:00",
        location=None,
        preset="balanced",
        engine_name="brush",
        extract_audio=False,
        is_reconstruct=True,
        raw_video_path=space_dir / "raw" / "capture.mp4",
        work_dir=work_dir,
        vault_dir=vault_dir,
        samples_dir=cfg.resolved_samples_dir,
        params=cfg.resolve_preset_params("balanced"),
        settings=cfg,
    )
    res = finalize_space_export(
        ctx,
        frames=FrameExtractionResult(work_dir / "images", [work_dir / "f0.jpg"], new_cover, None),
        poses=PoseEstimationResult(work_dir, work_dir / "sparse/0", 50, 50, initial_camera=new_cam),
        training=TrainingResult(splat_path=new_spz, splat_count=123456, psnr=28.5),
        duration_sec=120.0,
    )

    assert res.manifest.assets.splat == f"versions/{res.manifest.model_version}/scene.spz"
    assert res.manifest.unplaced_pins == {"pin_keep": "legacy"}
    assert res.manifest.reconstruction.engine == "brush"
    assert res.manifest.initial_camera == new_cam
    assert len(res.manifest.pins) == 1
    assert res.manifest.pins[0].id == "pin_keep"
    assert (space_dir / "scene.spz").read_bytes() == b"NEW_SPZ_DATA"
    assert (space_dir / "scene.ply.bak").read_bytes() == b"OLD_MOCK_PLY_BYTES"
    assert not (space_dir / "scene.ply").exists()  # Superseded .ply removed!
    assert (space_dir / "cover.jpg").read_bytes() == b"NEW_REAL_SHARP_COVER"


def test_vault_no_cache_headers_and_expired_upload_cleanup(tmp_path: Path) -> None:
    """Mutable vault files send Cache-Control: no-cache; expired uploads are cleaned on startup."""
    cfg = make_settings(tmp_path, seed_demo_scene=True)
    app = create_app(cfg)

    # Seed an expired upload session and an orphan upload folder before lifespan startup
    app.state.db.init_db()
    expired_time = (datetime.now().astimezone() - timedelta(hours=2)).isoformat(timespec="seconds")
    expired_dir = cfg.resolved_data_dir / "uploads" / "upl_expired123" / "chunks"
    expired_dir.mkdir(parents=True, exist_ok=True)
    (expired_dir / "000000.part").write_bytes(b"stale")
    app.state.db.create_upload(
        {
            "upload_id": "upl_expired123",
            "status": "uploading",
            "filename": "old.mp4",
            "total_size": 100,
            "chunk_size": 100,
            "total_chunks": 1,
            "expected_sha256": None,
            "title": "Expired",
            "captured_at": expired_time,
            "location": None,
            "extract_audio": False,
            "preset": "fast",
            "engine": "mock",
            "duration_sec": 10.0,
            "received_chunks": [0],
            "warnings": [],
            "expires_at": expired_time,
        }
    )
    orphan_dir = cfg.resolved_data_dir / "uploads" / "upl_orphan999"
    orphan_dir.mkdir(parents=True, exist_ok=True)

    with worker_client(app) as client:
        # Expired & orphan directories must be cleaned on lifespan startup
        assert not (cfg.resolved_data_dir / "uploads" / "upl_expired123").exists()
        assert not orphan_dir.exists()
        rec = app.state.db.get_upload("upl_expired123")
        assert rec is not None and rec["status"] == "expired"

        # Mutable metadata/cover files MUST carry Cache-Control: no-cache
        manifest_res = client.get("/vault/demo_scene/manifest.json", headers=auth_headers())
        assert manifest_res.status_code == 200
        assert manifest_res.headers.get("cache-control") == "private, no-cache"

        cover_res = client.get("/vault/demo_scene/cover.jpg")
        assert cover_res.status_code == 200
        assert cover_res.headers.get("cache-control") == "private, no-cache"

        # Geometry uses the same private cache policy and supports HEAD
        ply_res = client.get("/vault/demo_scene/scene.ply")
        assert ply_res.status_code == 200
        for response in (manifest_res, cover_res, ply_res):
            assert response.headers["cache-control"] == "private, no-cache"
            assert {"Cookie", "Authorization", "X-KeepSpace-Token"} <= set(response.headers["vary"].split(", "))
            assert response.headers["x-content-type-options"] == "nosniff"

        head_res = client.head("/vault/demo_scene/scene.ply")
        assert head_res.status_code == 200
        assert int(head_res.headers.get("content-length", "0")) == len(ply_res.content)


def test_close_range_camera_preserves_capture_center(tmp_path: Path) -> None:
    """Missing intrinsics use the natural indoor default without moving the camera."""
    rng = np.random.default_rng(321)
    # Camera close to the subject (distance ~ 2.0 while r_core ~ 2.5 -> distance < fit)
    cameras = [
        (i + 1, f"frame_{i:04d}.jpg", (1.0, 0.0, 0.0, 0.0), (0.0, 0.0, 0.0))
        for i in range(5)
    ]
    pts_3d = rng.normal(loc=[0.0, 0.0, 2.0], scale=[1.5, 1.0, 0.8], size=(200, 3))
    sparse_dir = tmp_path / "sparse" / "0"
    _write_colmap_binary_model(sparse_dir, cameras, pts_3d)

    alignment = compute_colmap_canonical_alignment(sparse_dir)
    assert alignment is not None
    cam = alignment.initial_camera
    assert cam.fov == 48.
    np.testing.assert_allclose(cam.position, -alignment.scale * (alignment.R_align @ alignment.centroid))
    dist = float(np.linalg.norm(np.array(cam.position) - np.array(cam.target)))
    assert 0.4 <= dist < 5.4


def test_giant_and_needle_floater_pruning() -> None:
    """World-scale giant blobs and far oversized smudges are pruned while smooth-wall pancakes survive."""
    rng = np.random.default_rng(77)
    n_good = 200
    pos_good = rng.normal(0.0, 0.8, size=(n_good, 3)).astype(np.float32)
    op_good = np.full((n_good,), 2.0, dtype=np.float32)

    ls_good = np.full((n_good, 3), -3.5, dtype=np.float32)  # scale ~ 0.03

    # 4 legitimate flat smooth-wall pancake splats inside the scene (scale ~ 0.30) MUST survive!
    pos_wall = np.zeros((4, 3), dtype=np.float32)
    op_wall = np.full((4,), 1.5, dtype=np.float32)
    ls_wall = np.tile(np.array([[math.log(0.01), math.log(0.28), math.log(0.32)]], dtype=np.float32), (4, 1))

    # 3 world-scale giant blobs (scale = 3.0 >> 0.60 * r_core) MUST be pruned
    pos_giant = np.zeros((3, 3), dtype=np.float32)
    op_giant = np.full((3,), 2.0, dtype=np.float32)
    ls_giant = np.full((3, 3), math.log(3.0), dtype=np.float32)

    # 3 far oversized peripheral smudges (dist = 5.0 > 2.0 * r_core, scale = 0.8 > 0.25 * r_core) MUST be pruned
    pos_far_smudge = np.tile(np.array([[5.0, 0.0, 0.0]], dtype=np.float32), (3, 1))
    op_far_smudge = np.full((3,), 2.0, dtype=np.float32)
    ls_far_smudge = np.full((3, 3), math.log(0.8), dtype=np.float32)

    total = n_good + 4 + 3 + 3
    cloud = GaussianCloud(
        positions=np.vstack([pos_good, pos_wall, pos_giant, pos_far_smudge]),
        f_dc=np.zeros((total, 3), dtype=np.float32),
        opacity=np.concatenate([op_good, op_wall, op_giant, op_far_smudge]),
        log_scales=np.vstack([ls_good, ls_wall, ls_giant, ls_far_smudge]),
        quats_wxyz=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (total, 1)),
    )

    pruned, _, counts = prune_and_canonicalize(cloud)
    assert counts["pruned_floaters"] == 6
    assert pruned.count == n_good + 4
