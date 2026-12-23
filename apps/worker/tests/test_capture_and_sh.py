"""Independent camera, real harmonic and byte-stream checks through order three."""

import gzip
import math
import struct

import numpy as np
import pytest

from app.engines.geometry import (
    compute_colmap_canonical_alignment, parse_colmap_cameras, parse_colmap_images,
    quat_wxyz_to_rotmat, rotate_sh,
)
from app.engines.remote_gsplat_train import write_ply
from app.engines.spz import encode_spz_v3, prune_and_canonicalize, read_gaussian_ply
from tests.test_spz_and_geometry import _write_colmap_binary_model


@pytest.mark.parametrize("binary", [True, False])
def test_colmap_intrinsics_and_image_ids(tmp_path, binary):
    models = [
        ("SIMPLE_PINHOLE", 3), ("PINHOLE", 4), ("SIMPLE_RADIAL", 4), ("RADIAL", 5),
        ("OPENCV", 8), ("OPENCV_FISHEYE", 8), ("FULL_OPENCV", 12), ("FOV", 5),
    ]
    data = bytearray(struct.pack("<Q", len(models)))
    lines = ["# camera list"]
    for mid, (name, size) in enumerate(models):
        params = [1000., 900., *([0.] * (size-2))]
        data.extend(struct.pack(f"<IiQQ{size}d", mid+10, mid, 1600, 800, *params))
        lines.append(f"{mid+10} {name} 1600 800 " + " ".join(map(str, params)))
    if binary:
        (tmp_path / "cameras.bin").write_bytes(data)
        (tmp_path / "images.bin").write_bytes(
            struct.pack("<QI7dI", 1, 23, 1, 0, 0, 0, 0, 0, 0, 11) + b"frame.jpg\0" + bytes(8)
        )
    else:
        (tmp_path / "cameras.bin").write_bytes(struct.pack("<Q", 2**64-1))
        (tmp_path / "cameras.txt").write_text("\n".join(lines))
        (tmp_path / "images.txt").write_text("23 1 0 0 0 0 0 0 11 frame.jpg\n\n")
    parsed = parse_colmap_cameras(tmp_path)
    assert len(parsed) == 8
    for mid, (_, size) in enumerate(models):
        cam = parsed[mid+10]
        assert (cam.camera_id, cam.model_id, cam.width, cam.height) == (mid+10, mid, 1600, 800)
        assert cam.fy == (1000 if mid in (0, 2, 3) else 900)
        assert len(cam.params) == size
    assert parse_colmap_images(tmp_path)[0].camera_id == 11


@pytest.mark.parametrize("fy,expected", [
    (900., math.degrees(2 * math.atan(400/900))), (1., 62.), (9000., 36.),
    (math.nan, 48.), (-1., 48.),
])
def test_capture_frustum_ignores_side_and_behind_points(tmp_path, fy, expected):
    cameras = [(i+1, f"f{i}", (1, 0, 0, 0), (2-i, 0, 0)) for i in range(5)]
    points = np.array([[0, 0, 1], [0, 0, 2], [0, 0, 4], [-4, 0, 3], [4, 0, 3], [0, 0, -1]])
    _write_colmap_binary_model(tmp_path, cameras, points)
    (tmp_path / "cameras.bin").write_bytes(
        struct.pack("<QIiQQ4d", 1, 1, 1, 1600, 800, 1300, fy, 800, 400)
    )
    alignment = compute_colmap_canonical_alignment(tmp_path)
    cam = alignment.initial_camera
    pos = -alignment.scale * (alignment.R_align @ alignment.centroid)
    np.testing.assert_allclose(cam.position, pos)
    np.testing.assert_allclose(cam.target, pos + alignment.scale * np.array([0, 0, -2]))
    assert cam.fov == pytest.approx(expected)
    assert np.linalg.norm(pos) < 5.4


def real_basis(directions):
    # Independent associated Legendre recurrence, including Condon–Shortley phase.
    x, y, z = directions.T
    phi = np.arctan2(y, x)
    p = {(0, 0): np.ones_like(z)}
    result = []
    for l in range(1, 4):
        p[l, l] = -(2*l-1) * np.sqrt(1-z*z) * p[l-1, l-1]
        for m in range(l):
            p[l, m] = ((2*l-1)*z*p[l-1, m] - (l+m-1)*p.get((l-2, m), 0)) / (l-m)
        for m in range(-l, l+1):
            k = abs(m)
            norm = math.sqrt((2*l+1)*math.factorial(l-k) / (4*math.pi*math.factorial(l+k)))
            phase = np.sin(k*phi) if m < 0 else np.cos(k*phi)
            result.append(norm * (math.sqrt(2) if m else 1) * p[l, k] * phase)
    return np.column_stack(result)


@pytest.mark.parametrize("k", [3, 8, 15])
def test_sh_rotation_matches_independent_radiance(k):
    rng = np.random.default_rng(9521)
    rotations = [quat_wxyz_to_rotmat(q) for q in rng.normal(size=(1024, 4))]
    directions = rng.normal(size=(len(rotations), 3))
    directions /= np.linalg.norm(directions, axis=1, keepdims=True)
    coeffs = rng.normal(size=(len(rotations), k, 3)).astype("f4")
    rotated = np.concatenate([rotate_sh(c[None], r) for c, r in zip(coeffs, rotations)])
    expected = np.einsum("nk,nkc->nc", real_basis(directions)[:, :k], coeffs)
    actual = np.einsum("nk,nkc->nc", real_basis(np.einsum("nij,nj->ni", rotations, directions))[:, :k], rotated)
    assert np.max(np.abs(actual - expected)) < 1e-6
    np.testing.assert_allclose(np.linalg.norm(rotated, axis=1), np.linalg.norm(coeffs, axis=1), rtol=3e-7)


def ply_values(n, k):
    rng = np.random.default_rng(513)
    return dict(means=rng.normal(size=(n, 3)), sh0=rng.normal(size=(n, 1, 3)),
                shN=rng.uniform(-0.95, 0.95, size=(n, k, 3)).astype("f4"),
                opacities=np.full(n, -4.5), scales=np.full((n, 3), -4),
                quats=np.tile([1, 0, 0, 0], (n, 1)))


@pytest.mark.parametrize("degree,k", list(enumerate([0, 3, 8, 15])))
@pytest.mark.parametrize("aa", [True, False])
def test_remote_ply_soft_alpha_and_spz_round_trip(tmp_path, degree, k, aa):
    path = tmp_path / "scene.ply"
    values = ply_values(13, k)
    values["opacities"][-1] = -5.
    if k:
        values["shN"][0, 0] = [3.5/128, -4.5/128, -3.5/128]
    write_ply(path, values)
    cloud = read_gaussian_ply(path)
    assert cloud.sh_degree == degree
    if k:
        np.testing.assert_array_equal(cloud.sh_coeffs, values["shN"])
    clean, _, counts = prune_and_canonicalize(cloud)
    assert clean.count == 12 and counts["pruned_faint"] == 1
    raw = gzip.decompress(encode_spz_v3(clean, antialiased=aa))
    assert struct.unpack_from("<IIIBBBB", raw) == (0x5053474E, 3, 12, degree, 12, int(aa), 0)
    assert len(raw) == 16 + 12 * (20 + 3*k)
    if k:
        wire = np.frombuffer(raw, np.uint8, offset=16+12*20).reshape(12, k, 3)
        np.testing.assert_array_equal(wire[0, 0], [136, 120, 128])
        decoded = (wire.astype(float) - 128) / 128
        np.testing.assert_allclose(decoded[:, :3], clean.sh1, atol=4.5/128)
        np.testing.assert_allclose(decoded[:, 3:], clean.sh_coeffs[:, 3:], atol=8.5/128)
        assert np.all(wire[:, :3] % 8 == 0)
        assert np.all((wire[:, 3:] % 16 == 0) | (wire[:, 3:] == 255))


def test_invalid_poses_and_nonfinite_points_do_not_poison_camera(tmp_path):
    (tmp_path / "images.txt").write_text(
        "1 1 0 0 0 inf 0 0 1 f1.jpg\n\n"
        "2 nan 0 0 0 0 0 0 1 f2.jpg\n\n"
        "3 1 0 0 0 0 0 0 1 f3.jpg\n\n"
    )
    (tmp_path / "points3D.txt").write_text("1 nan 1 3\n2 1 0 0\n3 0 inf 1\n")
    alignment = compute_colmap_canonical_alignment(tmp_path)
    assert [c.image_id for c in alignment.cameras] == [3]
    camera = alignment.initial_camera
    assert np.isfinite([camera.position, camera.target, camera.up]).all()
    direction = np.subtract(camera.target, camera.position)
    assert np.linalg.norm(direction) >= 0.4
    assert abs(direction @ camera.up) < 1e-10
