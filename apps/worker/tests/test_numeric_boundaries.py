"""Independent checks at the COLMAP, Brush, and viewer boundaries."""

import gzip
import math
import struct

import numpy as np
import pytest

from app.engines.geometry import (
    ColmapCameraPose, compute_canonical_alignment, finalize_alignment_with_points,
    parse_colmap_points3d, quat_wxyz_to_rotmat, transform_gaussians,
)
from app.engines.spz import GaussianCloud, convert_ply_to_spz, encode_spz_v3, read_gaussian_ply
from tests.test_spz_and_geometry import _js_decode_spz_v3


@pytest.mark.parametrize("axis", [[1, 2, 3, 4], [0, 5, 1, 0], [0, 0, 5, 1], [0, 1, 0, 5]])
def test_anisotropic_covariance(axis):
    align = quat_wxyz_to_rotmat(axis)
    q = np.array([[2., 3., -7., 5.]])
    rot = quat_wxyz_to_rotmat(q[0])
    axes = np.array([[0.03, 0.5, 4.]])
    scale = 1.7
    _, ls, rotated = transform_gaussians(np.zeros((1, 3)), np.log(axes), q, align, np.zeros(3), scale)
    world = quat_wxyz_to_rotmat(rotated[0])
    expected = scale**2 * align @ rot @ np.diag(axes[0]**2) @ rot.T @ align.T
    np.testing.assert_allclose(world @ np.diag(np.exp(2 * ls[0])) @ world.T,
                               expected, atol=1e-5, rtol=1e-6)


def test_top_down_alignment_and_tiny_core():
    # Slanted cameras have valid orthogonal axes, yet their mean forward is vertical.
    cameras = []
    for i, sign in enumerate((1, -1)):
        up = np.array([0, 0.6, sign * 0.8])
        fwd = np.array([0, -0.8, sign * 0.6])
        cameras.append(ColmapCameraPose(i, str(i), np.array([0, 3e-8, 0]), up, fwd,
                                        np.stack([np.cross(fwd, up), -up, fwd])))
    empty = compute_canonical_alignment(cameras, np.zeros((4, 3)))
    assert not empty.has_points
    pts = np.array([[0., 0, 0], [1e-8, 0, 0], [-1e-8, 0, 0], [np.nan, 1, 1]])
    fit = finalize_alignment_with_points(empty, pts)
    assert fit.has_points and fit.r_core * fit.scale == pytest.approx(2.5)
    np.testing.assert_allclose(fit.R_align @ fit.R_align.T, np.eye(3), atol=1e-12)
    assert np.linalg.det(fit.R_align) == pytest.approx(1, abs=1e-12)
    cam = fit.initial_camera
    view = np.subtract(cam.target, cam.position)
    assert np.linalg.norm(np.cross(view, cam.up)) > 0.99 * np.linalg.norm(view)
    assert np.dot(cam.up, fit.R_align @ cameras[0].up) > 0
    assert np.linalg.norm(view) == pytest.approx(6.)
    assert cam.position[1] > 0
    assert np.isfinite(compute_canonical_alignment([], np.zeros((3, 3))).scale)


def test_camera_prefers_valid_captured_view():
    def pose(z, direction):
        return ColmapCameraPose(1, "", np.array([0., 0., z]), np.array([0., 1., 0.]),
                                np.array([0., 0., direction]), np.eye(3))
    cloud = np.array([[-1., 0, 0], [0, 0, 0], [1., 0, 0]])
    fit = compute_canonical_alignment([pose(0.1, -1), pose(2, 1), pose(4, -1)], cloud)
    np.testing.assert_allclose(fit.initial_camera.position, [0., 0., 10.])
    fallback = compute_canonical_alignment([pose(2, 1)], cloud)
    assert fallback.initial_camera.position[2] == -5.
    assert np.linalg.norm(np.subtract(fallback.initial_camera.target, fallback.initial_camera.position)) == pytest.approx(0.4)
    assert np.linalg.norm(compute_canonical_alignment([], cloud).initial_camera.position) > 5.7


def test_spz_exact_bytes_signed_limits_hdr_and_rotation():
    # A known positive w, negative x and distinct y,z expose sign or field-order reversals.
    xyz = np.array([-123., 34., -7.]) / (511 * math.sqrt(2))
    quat = np.r_[math.sqrt(1 - xyz @ xyz), xyz]
    cloud = GaussianCloud(np.array([[-9999., -1/4096, 2048.]]), np.array([[-9., 0., 8.]]),
                          np.zeros(1), np.array([[-11., 6., -1.]]), quat[None, :])
    for bits in (-1, 25, 1.5):
        with pytest.raises(ValueError, match="fractional_bits"):
            encode_spz_v3(cloud, fractional_bits=bits)
    encoded = encode_spz_v3(cloud)
    raw = gzip.decompress(encoded)
    assert raw[:16] == struct.pack("<IIIBBBB", 0x5053474E, 3, 1, 0, 12, 0, 0)
    assert raw[16:25] == bytes.fromhex("000080 ffffff ffff7f")
    assert raw[25:32] == bytes([128, 0, 128, 255, 0, 255, 144])
    assert raw[32:] == struct.pack("<I", 3 << 30 | (512 + 123) << 20 | 34 << 10 | (512 + 7))
    result = _js_decode_spz_v3(encoded)
    np.testing.assert_allclose(result["centers"], [[-2048., -1/4096, 2048.-1/4096]])
    np.testing.assert_allclose(result["scales"], np.exp([[-10, 5.9375, -1]]), rtol=1e-6)
    np.testing.assert_array_equal(result["colors"], [[0, 128, 255, 128]])


@pytest.mark.parametrize("endian,order", [("<", "little"), (">", "big")])
def test_mixed_14_properties_and_invisible_export(tmp_path, endian, order):
    ply = tmp_path / "test.ply"
    names = "x y z red green blue opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split()
    kinds = ["double"] * 3 + ["uchar"] * 3 + ["float"] * 8
    header = ["ply", f"format binary_{order}_endian 1.0", "comment end_header later",
              "element vertex 1", *[f"property {t} {n}" for t, n in zip(kinds, names)],
              "element face 0", "property list uchar int vertex_indices", "end_header", ""]
    data = struct.pack(endian + "3d3B8f", 1, -2, 3, 255, 0, 100, -99, -3, -2, -1, 1, 0, 0, 0)
    ply.write_bytes("\r\n".join(header).encode() + data)
    cloud = read_gaussian_ply(ply)
    np.testing.assert_array_equal(cloud.positions, [[1, -2, 3]])
    np.testing.assert_allclose(255 * (0.5 + cloud.f_dc * 0.28209479177387814),
                               [[255, 0, 100]], atol=1e-4)
    np.testing.assert_array_equal(cloud.log_scales, [[-3, -2, -1]])
    np.testing.assert_array_equal(cloud.quats_wxyz, [[1, 0, 0, 0]])
    with pytest.raises(ValueError, match="visible"):
        convert_ply_to_spz(ply, tmp_path / "scene.spz")
    assert not (tmp_path / "scene.spz").exists()


def test_truncated_points_header_cannot_request_unbounded_allocation(tmp_path):
    (tmp_path / "points3D.bin").write_bytes(struct.pack("<Q", 2**64 - 1))
    assert parse_colmap_points3d(tmp_path).shape == (0, 3)
