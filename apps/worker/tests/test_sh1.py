"""First-order SH invariance and Brush PLY → SPZ wire compatibility."""

import gzip
import struct
from dataclasses import replace

import numpy as np
import pytest

from app.engines.geometry import compute_canonical_alignment, quat_wxyz_to_rotmat, rotate_sh1
from app.engines.spz import SPZ_MAGIC, encode_spz_v3, prune_and_canonicalize, read_gaussian_ply


def test_sh1_radiance_is_invariant_under_world_rotation():
    rng = np.random.default_rng(581)
    sh1 = rng.normal(size=(128, 3, 3)).astype(np.float32)
    directions = rng.normal(size=(128, 3))
    directions /= np.linalg.norm(directions, axis=1, keepdims=True)

    def radiance(d, c):
        x, y, z = d.T[:, :, None]
        return 0.4886025119 * (-y * c[:, 0] + z * c[:, 1] - x * c[:, 2])

    expected = radiance(directions, sh1)
    for q in [[0, 1, 0, 0], *rng.normal(size=(20, 4))]:
        rotation = quat_wxyz_to_rotmat(q)
        rotated = rotate_sh1(sh1, rotation)
        assert rotated.dtype == np.float32
        np.testing.assert_allclose(radiance(directions @ rotation.T, rotated), expected, atol=4e-7)


@pytest.mark.parametrize("stride", [3, 8, 15])
def test_channel_major_ply_and_sh1_wire_bytes(tmp_path, stride):
    # Both field order and the number of higher coefficients vary.
    path = tmp_path / "brush.ply"
    fields = [f"f_rest_{i}" for i in reversed(range(3 * stride))] + ["z", "x", "y"]
    header = ["ply", "format binary_little_endian 1.0", "element vertex 3"]
    header.extend(f"property float {field}" for field in fields)
    arr = np.zeros(3, dtype=[(field, "<f4") for field in fields])
    coeffs = np.array([
        [[-256, -124, -121], [-12, -4, 0], [3, 4, 127]],
        [[256, 120, 116], [11, 12, 16], [20, 24, 28]],
        [[0, 0, 0], [0, 0, np.inf], [0, 0, 0]],
    ], dtype=np.float32) / 128
    for channel in range(3):
        for basis in range(3):
            arr[f"f_rest_{channel * stride + basis}"] = coeffs[:, basis, channel]
    path.write_bytes(("\n".join(header) + "\nend_header\n").encode() + arr.tobytes())
    cloud = read_gaussian_ply(path)
    assert cloud.sh1.dtype == np.float32
    np.testing.assert_array_equal(cloud.sh1, coeffs)

    clean, _, counts = prune_and_canonicalize(cloud)
    assert counts["pruned_nonfinite"] == 1
    raw = gzip.decompress(encode_spz_v3(clean))
    assert struct.unpack_from("<IIIBBBB", raw) == (SPZ_MAGIC, 3, 2, {3:1, 8:2, 15:3}[stride], 12, 0, 0)
    expected = bytes([0, 8, 8, 120, 128, 128, 128, 136, 255,
                      255, 248, 248, 136, 144, 144, 152, 152, 160])
    padding = bytes([128]) * (3 * (stride - 3))
    expected = expected[:9] + padding + expected[9:] + padding
    assert raw[16 + 20 * 2:] == expected
    decoded = (np.frombuffer(expected, dtype=np.uint8).astype(np.float32) - 128) / 128
    roundtrip = replace(clean, sh_coeffs=decoded.reshape(2, stride, 3))
    assert gzip.decompress(encode_spz_v3(roundtrip)) == raw
    dc = gzip.decompress(encode_spz_v3(replace(clean, sh_coeffs=None)))
    assert dc == raw[:12] + b"\x00" + raw[13:56]

    flip = np.diag([1, -1, -1])
    alignment = replace(compute_canonical_alignment([]), R_align=flip, has_points=True)
    cloud.opacity[0] = -2
    rotated, _, counts = prune_and_canonicalize(cloud, alignment=alignment, max_splats=1)
    assert counts["pruned_cap"] == 1
    np.testing.assert_array_equal(rotated.sh1[0], coeffs[1] * np.array([[-1], [-1], [1]]))
