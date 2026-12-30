"""Standard Niantic SPZ v3 quantized Gaussian encoder, PLY reader, and floater pruner."""

from __future__ import annotations

import gzip
import io
import math
import re
import secrets
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Callable

import numpy as np

from app.storage import replace_file
from app.engines.geometry import (
    CanonicalAlignment,
    compute_robust_bounds,
    finalize_alignment_with_points,
    rotate_sh,
    transform_gaussians,
)

SPZ_MAGIC = 0x5053474E  # "NGSP" little-endian
SPZ_VERSION = 3
SPZ_FRACTIONAL_BITS = 12
SPZ_COLOR_SCALE = 0.15
FLAG_ANTIALIASED = 1
SH_C0 = 0.28209479177387814

# For each largest component index in (0=x, 1=y, 2=z, 3=w), the other three indices in ascending order.
_SMALLEST_THREE_OTHER_IDX = np.array(
    [
        [1, 2, 3],
        [0, 2, 3],
        [0, 1, 3],
        [0, 1, 2],
    ],
    dtype=np.int32,
)

_PLY_TYPE_MAP: dict[str, str] = {
    "char": "i1",
    "int8": "i1",
    "uchar": "u1",
    "uint8": "u1",
    "short": "i2",
    "int16": "i2",
    "ushort": "u2",
    "uint16": "u2",
    "int": "i4",
    "int32": "i4",
    "uint": "u4",
    "uint32": "u4",
    "float": "f4",
    "float32": "f4",
    "double": "f8",
    "float64": "f8",
}


@dataclass
class GaussianCloud:
    """In-memory 3DGS arrays with DC color and optional view-dependent color."""

    positions: np.ndarray  # (N, 3) float32
    f_dc: np.ndarray  # (N, 3) float32
    opacity: np.ndarray  # (N,) float32 (logit)
    log_scales: np.ndarray  # (N, 3) float32
    quats_wxyz: np.ndarray  # (N, 4) float32 (w, x, y, z)
    sh_coeffs: np.ndarray | None = None  # (N, K, 3) float32 [splat, basis, RGB]

    @property
    def sh1(self) -> np.ndarray | None:
        return None if self.sh_coeffs is None else self.sh_coeffs[:, :3]

    @property
    def sh_degree(self) -> int:
        if self.sh_coeffs is None:
            return 0
        if (self.sh_coeffs.ndim != 3 or self.sh_coeffs.shape[0] != self.count
                or self.sh_coeffs.shape[1:] not in ((3, 3), (8, 3), (15, 3))):
            raise ValueError("Expected SH shape (N, 3|8|15, 3)")
        return {3: 1, 8: 2, 15: 3}[self.sh_coeffs.shape[1]]

    @property
    def count(self) -> int:
        return int(self.positions.shape[0])


@dataclass
class SpzExportStats:
    """Summary metrics produced during PLY -> SPZ v3 canonicalization and compression."""

    input_splats: int
    kept_splats: int
    input_bytes: int
    output_bytes: int
    pruned_nonfinite: int
    pruned_faint: int
    pruned_outliers: int
    pruned_cap: int
    pruned_floaters: int = 0
    suspected_floaters: int = 0


def _sigmoid(x: np.ndarray) -> np.ndarray:
    clipped = np.clip(x.astype(np.float64, copy=False), -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-clipped))


def read_gaussian_ply(ply_path: Path) -> GaussianCloud:
    """Zero-copy memmap binary PLY reader handling arbitrary property order (14-prop, 59-prop Brush, etc.)."""
    file_size = ply_path.stat().st_size
    with ply_path.open("rb") as handle:
        header_buf = handle.read(65536)
        marker = re.search(rb"(?m)^end_header[ \t]*\r?\n", header_buf)
        while marker is None and len(header_buf) < 1024 * 1024:
            more = handle.read(65536)
            if not more:
                break
            header_buf += more
            marker = re.search(rb"(?m)^end_header[ \t]*\r?\n", header_buf)
    if not header_buf.startswith(b"ply") or marker is None:
        raise ValueError(f"Invalid PLY file (missing header): {ply_path}")

    header_end = marker.end()
    header_text = header_buf[:marker.start()].decode("ascii", errors="replace")
    endian = "<"
    elements: list[tuple[str, int, list[tuple[str, str]]]] = []

    for line in header_text.splitlines():
        parts = line.strip().split()
        if not parts:
            continue
        if parts[0] == "format":
            if len(parts) < 2 or parts[1] == "ascii":
                raise ValueError("ASCII PLY is not supported; expected binary_little_endian")
            endian = ">" if parts[1] == "binary_big_endian" else "<"
        elif parts[0] == "element" and len(parts) >= 3:
            if elements and elements[-1][0] == "vertex":
                break  # Later elements (e.g. face lists) do not affect the vertex stride.
            if int(parts[2]) < 0:
                raise ValueError("Negative PLY element count")
            elements.append((parts[1], int(parts[2]), []))
        elif parts[0] == "property" and elements:
            if len(parts) >= 2 and parts[1] == "list":
                raise ValueError(f"Unsupported PLY list property in element '{elements[-1][0]}'")
            if len(parts) >= 3:
                dtype_code = _PLY_TYPE_MAP.get(parts[1])
                if dtype_code is None:
                    raise ValueError(f"Unsupported PLY property type: {parts[1]}")
                elements[-1][2].append((parts[2], f"{endian}{dtype_code}"))

    offset = header_end
    vertex_spec: tuple[int, list[tuple[str, str]]] | None = None
    for elem_name, elem_count, elem_props in elements:
        elem_dtype = np.dtype(elem_props)
        if elem_name == "vertex":
            vertex_spec = (elem_count, elem_props)
            break
        offset += elem_count * elem_dtype.itemsize

    if vertex_spec is None:
        raise ValueError(f"PLY file has no vertex element: {ply_path}")

    num_vertices, vertex_props = vertex_spec
    vertex_dtype = np.dtype(vertex_props)
    needed_bytes = offset + num_vertices * vertex_dtype.itemsize
    if needed_bytes > file_size:
        raise ValueError(f"PLY truncated: need {needed_bytes} bytes, have {file_size}")

    names = set(vertex_dtype.names or ())
    for req in ("x", "y", "z"):
        if req not in names:
            raise ValueError(f"PLY missing required vertex property '{req}'")

    rest_count = sum(bool(re.fullmatch(r"f_rest_\d+", name)) for name in names)
    if rest_count and (
        rest_count not in (9, 24, 45) or any(f"f_rest_{i}" not in names for i in range(rest_count))
    ):
        raise ValueError("PLY requires contiguous f_rest fields for a complete SH degree")

    if num_vertices == 0:
        return GaussianCloud(
            positions=np.zeros((0, 3), dtype=np.float32),
            f_dc=np.zeros((0, 3), dtype=np.float32),
            opacity=np.zeros((0,), dtype=np.float32),
            log_scales=np.zeros((0, 3), dtype=np.float32),
            quats_wxyz=np.zeros((0, 4), dtype=np.float32),
            sh_coeffs=np.zeros((0, rest_count // 3, 3), dtype=np.float32) if rest_count else None,
        )

    mm = np.memmap(ply_path, dtype=vertex_dtype, mode="r", offset=offset, shape=(num_vertices,))
    try:
        positions = np.column_stack([mm["x"], mm["y"], mm["z"]]).astype(np.float32, copy=True)

        if {"f_dc_0", "f_dc_1", "f_dc_2"}.issubset(names):
            f_dc = np.column_stack([mm["f_dc_0"], mm["f_dc_1"], mm["f_dc_2"]]).astype(
                np.float32, copy=True
            )
        elif {"red", "green", "blue"}.issubset(names):
            rgb = np.column_stack([mm["red"], mm["green"], mm["blue"]]).astype(np.float32) / 255.0
            f_dc = ((rgb - 0.5) / SH_C0).astype(np.float32, copy=False)
        else:
            f_dc = np.zeros((num_vertices, 3), dtype=np.float32)

        sh_coeffs = None
        if rest_count:
            # PLY stores all orders of a single channel together. SPZ interleaves RGB.
            stride = rest_count // 3
            fields_info = vertex_dtype.fields
            assert fields_info is not None
            base_off = fields_info["f_rest_0"][1]
            f_rest_dtype = fields_info["f_rest_0"][0]
            is_contiguous = (
                f_rest_dtype.kind == "f"
                and f_rest_dtype.itemsize == 4
                and all(
                    fields_info[f"f_rest_{i}"][0] == f_rest_dtype
                    and fields_info[f"f_rest_{i}"][1] == base_off + i * 4
                    for i in range(rest_count)
                )
            )
            if is_contiguous:
                sub_dtype = np.dtype(
                    {
                        "names": ["f_rest"],
                        "formats": [np.dtype((f_rest_dtype, (3, stride)))],
                        "offsets": [base_off],
                        "itemsize": vertex_dtype.itemsize,
                    }
                )
                f_rest_view = mm.view(sub_dtype)["f_rest"]  # (N, 3, stride) zero-copy view
                sh_coeffs = np.ascontiguousarray(f_rest_view.transpose(0, 2, 1), dtype=np.float32)
            else:
                sh_coeffs = np.empty((num_vertices, stride, 3), dtype=np.float32)
                for channel in range(3):
                    for basis in range(stride):
                        sh_coeffs[:, basis, channel] = mm[f"f_rest_{channel * stride + basis}"]

        if "opacity" in names:
            opacity = mm["opacity"].astype(np.float32, copy=True)
        else:
            opacity = np.full((num_vertices,), 4.0, dtype=np.float32)

        if {"scale_0", "scale_1", "scale_2"}.issubset(names):
            log_scales = np.column_stack([mm["scale_0"], mm["scale_1"], mm["scale_2"]]).astype(
                np.float32, copy=True
            )
        else:
            log_scales = np.full((num_vertices, 3), -4.5, dtype=np.float32)

        if {"rot_0", "rot_1", "rot_2", "rot_3"}.issubset(names):
            quats_wxyz = np.column_stack(
                [mm["rot_0"], mm["rot_1"], mm["rot_2"], mm["rot_3"]]
            ).astype(np.float32, copy=True)
        else:
            quats_wxyz = np.zeros((num_vertices, 4), dtype=np.float32)
            quats_wxyz[:, 0] = 1.0
    finally:
        # Explicitly release Windows file mapping handle so callers can delete work_dir immediately.
        if getattr(mm, "_mmap", None) is not None:
            mm._mmap.close()
        del mm

    return GaussianCloud(
        positions=positions,
        f_dc=f_dc,
        opacity=opacity,
        log_scales=log_scales,
        quats_wxyz=quats_wxyz,
        sh_coeffs=sh_coeffs,
    )


def read_gaussian_npz(npz_path: Path) -> GaussianCloud:
    """Read compact float16/int8 Colab NPZ directly into GaussianCloud without intermediate PLY."""
    with np.load(npz_path) as data:
        positions = np.ascontiguousarray(data["means"], dtype=np.float32)
        if positions.ndim != 2 or positions.shape[1] != 3:
            raise ValueError(f"Invalid NPZ Gaussian positions shape in {npz_path}")
        n = int(positions.shape[0])
        sh0 = np.ascontiguousarray(data["sh0"], dtype=np.float32)
        if sh0.ndim == 3 and sh0.shape[1] == 1:
            sh0 = sh0[:, 0, :]
        opacity = np.ascontiguousarray(data["opacities"], dtype=np.float32).reshape(-1)
        log_scales = np.ascontiguousarray(data["scales"], dtype=np.float32)
        quats_wxyz = np.ascontiguousarray(data["quats"], dtype=np.float32)
        if (
            sh0.shape != (n, 3)
            or opacity.shape != (n,)
            or log_scales.shape != (n, 3)
            or quats_wxyz.shape != (n, 4)
        ):
            raise ValueError(f"Invalid NPZ Gaussian array shapes in {npz_path}")
        shn_q = data["shN_q"]
        shn_scale = float(np.asarray(data["shN_scale"]).item())
        if not math.isfinite(shn_scale):
            raise ValueError(f"Non-finite shN_scale in {npz_path}")
        if (
            shn_q.ndim != 3
            or shn_q.shape[0] != n
            or shn_q.shape[1] not in (0, 3, 8, 15)
            or shn_q.shape[2] != 3
        ):
            raise ValueError(f"Invalid NPZ shN_q shape {shn_q.shape} in {npz_path}")
        if shn_q.shape[1] > 0:
            sh_coeffs: np.ndarray | None = shn_q.astype(np.float32) * shn_scale
        else:
            sh_coeffs = None
    return GaussianCloud(
        positions=positions,
        f_dc=sh0,
        opacity=opacity,
        log_scales=log_scales,
        quats_wxyz=quats_wxyz,
        sh_coeffs=sh_coeffs,
    )


def _slice_cloud(cloud: GaussianCloud, mask_or_idx: np.ndarray) -> GaussianCloud:
    return GaussianCloud(
        positions=cloud.positions[mask_or_idx],
        f_dc=cloud.f_dc[mask_or_idx],
        opacity=cloud.opacity[mask_or_idx],
        log_scales=cloud.log_scales[mask_or_idx],
        quats_wxyz=cloud.quats_wxyz[mask_or_idx],
        sh_coeffs=cloud.sh_coeffs[mask_or_idx] if cloud.sh_coeffs is not None else None,
    )


def _isolated_artifacts(
    positions: np.ndarray,
    center: np.ndarray,
    radius: float,
    alignment: CanonicalAlignment | None,
    needles: np.ndarray,
    haze: np.ndarray,
    relative_size: np.ndarray,
) -> np.ndarray:
    """Only remove thin streaks or lens haze with weak geometric support.

    A long Gaussian could be part of a real wire. Require isolation *and* few
    plausible views before removing it. A camera frustum is a conservative
    proxy for visibility here, not a depth map or a photometric observation.
    """
    drop = np.zeros(len(positions), dtype=bool)
    candidates = np.flatnonzero(needles | haze)
    if not len(candidates):
        return drop
    # Two staggered voxel grids avoid classifying a point at the edge of a
    # populated cell as isolated. Limit the grid to 64^3 counters.
    for offset in (0., .5):
        cells = np.clip((positions - center) * (16 / radius) + 32 + offset, 0, 63).astype(np.int32)
        keys = (cells[:, 0] * 64 + cells[:, 1]) * 64 + cells[:, 2]
        occupancy = np.bincount(keys)
        candidates = candidates[occupancy[keys[candidates]] <= 2]
        if not len(candidates):
            return drop
    if alignment is None or len(alignment.cameras) < 2:
        # Without cameras a diffuse region cannot be classified as lens haze.
        drop[candidates] = needles[candidates]
        return drop

    cameras = alignment.cameras
    support = np.zeros(len(candidates), dtype=np.int16)
    near_camera = np.zeros(len(candidates), dtype=bool)
    range2 = (relative_size[candidates] * radius * 2) ** 2
    for i in np.linspace(0, len(cameras) - 1, min(len(cameras), 32), dtype=int):
        camera = cameras[i]
        eye = alignment.scale * (alignment.R_align @ (camera.center - alignment.centroid))
        rays = positions[candidates] - eye
        dist2 = np.einsum("ij,ij->i", rays, rays)
        depth = rays @ (alignment.R_align @ camera.forward)
        close = dist2 < range2
        near_camera |= close
        # A wide 120-degree cone errs on the side of preserving details.
        support += (~close) & (depth > 0) & (dist2 <= 4 * depth**2)
    drop[candidates] = (support < 2) & (needles[candidates] | near_camera)
    return drop


def _floater_mask(
    cloud: GaussianCloud, alpha: np.ndarray, distance: np.ndarray, center: np.ndarray,
    radius: float, alignment: CanonicalAlignment | None,
) -> tuple[np.ndarray, int]:
    """Separate definite volumetric giants from ambiguous large surfaces."""
    relative = np.clip(cloud.log_scales - math.log(radius), -15.0, 10.0)
    relative.sort(axis=1)
    np.exp(relative, out=relative)
    small, mid, large = relative.T
    # Flat, wide Gaussians often describe an entire wall or tabletop. Do not
    # interpret a single long axis or a small thickness alone as a defect.
    sheet = (small < mid * 0.08) & (mid > large * 0.18) & (large < 1.5) & (distance <= 2 * radius)
    oversized = ~sheet & ((large > 0.60) | ((distance > 2 * radius) & (large > 0.25)))
    needles = (large > 0.12) & (mid * 60 < large) & (alpha < 0.35)
    haze = (large > 0.05) & (small > large * 0.25) & (alpha < 0.20)
    isolated = _isolated_artifacts(cloud.positions, center, radius, alignment, needles, haze, large)
    # A Gaussian wider than the scene on all three axes is not a thin surface.
    # For less certain detections, rank and bound removals instead of disabling
    # the entire pass as soon as the candidate fraction exceeds 20%.
    definite = small > 0.60
    possible = np.flatnonzero((oversized | isolated) & ~definite)
    suspected = int(np.count_nonzero(definite)) + len(possible)
    limit = max(0, cloud.count // 5 - int(np.count_nonzero(definite)))
    if len(possible) > limit:
        severity = large[possible] * (1 + 0.5 * (distance[possible] > 2 * radius))
        severity *= 2 - alpha[possible]
        possible = possible[np.argsort(-severity, kind="stable")[:limit]]
    definite[possible] = True
    return definite, suspected


def prune_and_canonicalize(
    cloud: GaussianCloud,
    *,
    alignment: CanonicalAlignment | None = None,
    register: Callable[[CanonicalAlignment], CanonicalAlignment] | None = None,
    min_alpha: float = 0.008,
    max_outlier_radius_factor: float = 12.0,
    prune_floaters: bool = True,
    max_splats: int | None = None,
) -> tuple[GaussianCloud, CanonicalAlignment | None, dict[str, int]]:
    """Filter NaN/Inf, prune faint/giant/needle floaters & far outliers, canonicalize to Y-up, and cap count."""
    counts = {
        "pruned_nonfinite": 0,
        "pruned_faint": 0,
        "pruned_outliers": 0,
        "pruned_floaters": 0,
        "suspected_floaters": 0,
        "pruned_cap": 0,
    }
    if cloud.count == 0:
        return cloud, alignment, counts

    # 1. Remove any non-finite splats
    finite_mask = (
        np.all(np.isfinite(cloud.positions), axis=1)
        & np.all(np.isfinite(cloud.f_dc), axis=1)
        & np.isfinite(cloud.opacity)
        & np.all(np.isfinite(cloud.log_scales), axis=1)
        & np.all(np.isfinite(cloud.quats_wxyz), axis=1)
    )
    if cloud.sh_coeffs is not None:
        finite_mask &= np.all(np.isfinite(cloud.sh_coeffs), axis=(1, 2))
    counts["pruned_nonfinite"] = int(cloud.count - np.count_nonzero(finite_mask))
    work = _slice_cloud(cloud, finite_mask) if counts["pruned_nonfinite"] else cloud
    if work.count == 0:
        return work, alignment, counts

    # 2. Prune ultra-faint floaters: sigmoid(opacity) < min_alpha
    alpha = _sigmoid(work.opacity)
    faint_keep = alpha >= min_alpha
    if not np.all(faint_keep):
        counts["pruned_faint"] = int(work.count - np.count_nonzero(faint_keep))
        work = _slice_cloud(work, faint_keep)
        alpha = alpha[faint_keep]
        if not work.count:
            return work, alignment, counts

    # 3. Canonicalize into gravity Y-up, origin-centered, normalized-scale frame
    effective_alignment = alignment
    if effective_alignment is not None:
        if not effective_alignment.has_points:
            effective_alignment = finalize_alignment_with_points(
                effective_alignment, work.positions
            )
        core = effective_alignment.centroid.copy()
        # Fit exactly once, after Gaussian-derived bounds have settled.
        if register is not None:
            effective_alignment = register(effective_alignment)
        new_pos, new_ls, new_q = transform_gaussians(
            work.positions,
            work.log_scales,
            work.quats_wxyz,
            effective_alignment.R_align,
            effective_alignment.centroid,
            effective_alignment.scale,
        )
        work = GaussianCloud(
            positions=new_pos,
            f_dc=work.f_dc,
            opacity=work.opacity,
            log_scales=new_ls,
            quats_wxyz=new_q,
            sh_coeffs=rotate_sh(work.sh_coeffs, effective_alignment.R_align) if work.sh_coeffs is not None else None,
        )
        # Registering against an archived trajectory can translate the scene.
        # Crop around the original core transformed into that same frame.
        scene_center = effective_alignment.scale * (
            effective_alignment.R_align @ (core - effective_alignment.centroid)
        )
        r_core_eval = max(effective_alignment.r_core * effective_alignment.scale, 0.25)
    else:
        scene_center, r_core_raw = compute_robust_bounds(work.positions)
        r_core_eval = max(r_core_raw, 0.25)

    # 4. Prune extreme far spatial outliers (> max_outlier_radius_factor * r_core)
    dists: np.ndarray | None = None
    if work.count > 8:
        dists = np.linalg.norm(
            work.positions.astype(np.float64) - scene_center[None, :], axis=1
        )
    if max_outlier_radius_factor > 0.0 and dists is not None:
        max_dist = max_outlier_radius_factor * r_core_eval
        inlier_mask = dists <= max_dist
        if not np.all(inlier_mask):
            counts["pruned_outliers"] = int(work.count - np.count_nonzero(inlier_mask))
            work = _slice_cloud(work, inlier_mask)
            alpha = alpha[inlier_mask]
            dists = dists[inlier_mask]

    # 4b. Preserve legitimate flat surfaces and supported thin structures.
    if prune_floaters and work.count >= 64 and dists is not None:
        is_floater, counts["suspected_floaters"] = _floater_mask(
            work, alpha, dists, scene_center, r_core_eval, effective_alignment,
        )
        floater_count = int(np.count_nonzero(is_floater))
        if floater_count:
            keep_mask = ~is_floater
            counts["pruned_floaters"] = floater_count
            work = _slice_cloud(work, keep_mask)
            alpha = alpha[keep_mask]
            dists = dists[keep_mask]

    # 5. Reward useful footprint up to a plateau. Large diffuse blobs must
    # not outrank every small, opaque detail just because they occupy volume.
    if max_splats is not None and max_splats > 0 and work.count > max_splats:
        log_size = np.clip(work.log_scales - math.log(r_core_eval), -15.0, 10.0)
        geom = np.exp(log_size.mean(axis=1))
        largest = np.exp(log_size.max(axis=1))
        footprint = np.sqrt(np.minimum(geom / 0.015, 1.0))
        footprint /= 1 + (geom / 0.10) ** 2 + (largest / 0.45) ** 2
        dists_cap = (
            dists
            if dists is not None
            else np.linalg.norm(work.positions.astype(np.float64) - scene_center[None, :], axis=1)
        )
        importance = alpha * footprint / np.maximum(dists_cap, 0.5 * r_core_eval)
        top_idx = np.argpartition(importance, -max_splats)[-max_splats:]
        top_idx.sort()
        counts["pruned_cap"] = int(work.count - max_splats)
        work = _slice_cloud(work, top_idx)

    return work, effective_alignment, counts


def _pack_spz_v3_rotations(quats_wxyz: np.ndarray) -> bytes:
    """Encode (N, 4) wxyz quaternions into SPZ v3 smallest-three uint32 stream.

    Exact inverse of `packages/viewer/src/viewer/splat/spzLoader.ts:decodeRotation`:
      - SPZ internal order is q = [x, y, z, w].
      - largest = argmax(|q|); if q[largest] < 0, negate whole quaternion so q[largest] >= 0.
      - Bits 31..30 hold `largest`.
      - Remaining 3 components in ascending index k order occupy bits 29..20, 19..10, 9..0
        (each 10 bits: bit 9 = sign, bits 8..0 = round(|q[k]| / SQRT1_2 * 511)), so the
        decoder loop `for (k = 3; k >= 0; k--)` unpacks k=3..0 LSB-first!
    """
    n = int(quats_wxyz.shape[0])
    if n == 0:
        return b""

    q_wxyz = quats_wxyz.astype(np.float64, copy=False)
    norms = np.linalg.norm(q_wxyz, axis=1, keepdims=True)
    valid = norms[:, 0] > 1e-12
    q_norm = np.empty_like(q_wxyz)
    q_norm[valid] = q_wxyz[valid] / norms[valid]
    q_norm[~valid] = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float64)

    # Reorder (w, x, y, z) -> SPZ (x, y, z, w)
    q_xyzw = np.empty((n, 4), dtype=np.float64)
    q_xyzw[:, 0] = q_norm[:, 1]
    q_xyzw[:, 1] = q_norm[:, 2]
    q_xyzw[:, 2] = q_norm[:, 3]
    q_xyzw[:, 3] = q_norm[:, 0]

    largest = np.argmax(np.abs(q_xyzw), axis=1).astype(np.int32)
    rows = np.arange(n)
    neg_largest = q_xyzw[rows, largest] < 0.0
    q_xyzw[neg_largest] *= -1.0

    other_idx = _SMALLEST_THREE_OTHER_IDX[largest]  # (N, 3) strictly ascending k
    scale = 511.0 * math.sqrt(2.0)

    def _pack10(vals: np.ndarray) -> np.ndarray:
        neg = (vals < 0.0).astype(np.uint32)
        mag = np.clip(np.rint(np.abs(vals) * scale), 0, 511).astype(np.uint32)
        return (neg << np.uint32(9)) | mag

    v0 = q_xyzw[rows, other_idx[:, 0]]
    v1 = q_xyzw[rows, other_idx[:, 1]]
    v2 = q_xyzw[rows, other_idx[:, 2]]

    comp = (
        (largest.astype(np.uint32) << np.uint32(30))
        | (_pack10(v0) << np.uint32(20))
        | (_pack10(v1) << np.uint32(10))
        | _pack10(v2)
    )
    return comp.astype("<u4").tobytes()


def _write_spz_v3_stream(
    cloud: GaussianCloud,
    out_stream: BinaryIO,
    *,
    fractional_bits: int = SPZ_FRACTIONAL_BITS,
    compresslevel: int = 6,
    antialiased: bool = False,
) -> None:
    """Stream-encode GaussianCloud directly into a gzip-compressed SPZ v3 output stream."""
    if not isinstance(fractional_bits, (int, np.integer)) or not 0 <= fractional_bits <= 24:
        raise ValueError("SPZ fractional_bits must be an integer from 0 to 24")
    fractional_bits = int(fractional_bits)
    n = cloud.count
    header = struct.pack(
        "<IIIBBBB",
        SPZ_MAGIC,
        SPZ_VERSION,
        n,
        cloud.sh_degree,
        int(fractional_bits),
        FLAG_ANTIALIASED if antialiased else 0,
        0,  # reserved
    )

    with gzip.GzipFile(
        filename="", mode="wb", compresslevel=compresslevel, fileobj=out_stream, mtime=0,
    ) as gz:
        gz.write(header)
        if n == 0:
            return

        # 1. Positions: signed 24-bit little-endian fixed-point
        pos_scale = float(1 << fractional_bits)
        qpos = np.clip(
            np.rint(cloud.positions.astype(np.float64, copy=False) * pos_scale),
            -8388608,
            8388607,
        ).astype(np.int32)
        u24 = (qpos & 0xFFFFFF).astype(np.uint32)
        pos_bytes = np.empty((n, 3, 3), dtype=np.uint8)
        pos_bytes[..., 0] = (u24 & 0xFF).astype(np.uint8)
        pos_bytes[..., 1] = ((u24 >> 8) & 0xFF).astype(np.uint8)
        pos_bytes[..., 2] = ((u24 >> 16) & 0xFF).astype(np.uint8)
        gz.write(memoryview(pos_bytes).cast("B"))
        del pos_bytes, u24, qpos

        # 2. Alphas: uint8 sigmoid(opacity) * 255
        alpha_bytes = np.clip(np.rint(_sigmoid(cloud.opacity) * 255.0), 0, 255).astype(np.uint8)
        gz.write(memoryview(alpha_bytes).cast("B"))
        del alpha_bytes

        # 3. Colors (SH DC): inverse of c = (byte/255 - 0.5) / 0.15
        color_bytes = np.clip(
            np.rint((cloud.f_dc.astype(np.float64, copy=False) * SPZ_COLOR_SCALE + 0.5) * 255.0),
            0,
            255,
        ).astype(np.uint8)
        gz.write(memoryview(color_bytes).cast("B"))
        del color_bytes

        # 4. Scales: inverse of exp(byte / 16 - 10)
        scale_bytes = np.clip(
            np.rint((cloud.log_scales.astype(np.float64, copy=False) + 10.0) * 16.0),
            0,
            255,
        ).astype(np.uint8)
        gz.write(memoryview(scale_bytes).cast("B"))
        del scale_bytes

        # 5. Rotations: SPZ v3 smallest-three uint32
        gz.write(_pack_spz_v3_rotations(cloud.quats_wxyz))

        # 6. Higher-order SH streamed in 32768-splat chunks to bound peak memory.
        if cloud.sh_coeffs is not None:
            k = cloud.sh_coeffs.shape[1]
            bucket = np.full((1, k, 1), 16, dtype=np.int16)
            bucket[:, :3] = 8
            for i in range(0, n, 32768):
                values = np.clip(cloud.sh_coeffs[i:i + 32768], -1.0, 1.0) * 128.0
                q = np.copysign(np.floor(np.abs(values) + 0.5), values).astype(np.int16) + 128
                chunk = np.clip((q + bucket // 2) // bucket * bucket, 0, 255).astype(np.uint8)
                gz.write(memoryview(chunk).cast("B"))


def encode_spz_v3(
    cloud: GaussianCloud,
    *,
    fractional_bits: int = SPZ_FRACTIONAL_BITS,
    compresslevel: int = 6,
    antialiased: bool = False,
) -> bytes:
    """Encode GaussianCloud into a gzip-compressed Niantic SPZ v3 binary payload."""
    buf = io.BytesIO()
    _write_spz_v3_stream(
        cloud,
        buf,
        fractional_bits=fractional_bits,
        compresslevel=compresslevel,
        antialiased=antialiased,
    )
    return buf.getvalue()


def _convert_cloud_to_spz(
    cloud: GaussianCloud,
    input_bytes: int,
    spz_path: Path,
    *,
    alignment: CanonicalAlignment | None = None,
    register: Callable[[CanonicalAlignment], CanonicalAlignment] | None = None,
    min_alpha: float = 0.008,
    max_outlier_radius_factor: float = 12.0,
    max_splats: int | None = None,
    compresslevel: int = 6,
    antialiased: bool = False,
) -> tuple[SpzExportStats, CanonicalAlignment | None]:
    """Prune, canonicalize, and stream-compress a GaussianCloud to SPZ v3 atomically."""
    input_splats = cloud.count
    pruned, updated_alignment, counts = prune_and_canonicalize(
        cloud,
        alignment=alignment,
        register=register,
        min_alpha=min_alpha,
        max_outlier_radius_factor=max_outlier_radius_factor,
        max_splats=max_splats,
    )
    if not pruned.count:
        raise ValueError("No visible finite Gaussians to export")
    del cloud  # Release the full unpruned SH3 input before allocating encoding buffers.

    spz_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = spz_path.with_name(f".{spz_path.name}.{secrets.token_hex(4)}.tmp")
    try:
        with tmp_path.open("wb") as out:
            _write_spz_v3_stream(
                pruned,
                out,
                compresslevel=compresslevel,
                antialiased=antialiased,
            )
        output_bytes = tmp_path.stat().st_size
        replace_file(tmp_path, spz_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    stats = SpzExportStats(
        input_splats=input_splats,
        kept_splats=pruned.count,
        input_bytes=input_bytes,
        output_bytes=output_bytes,
        pruned_nonfinite=counts["pruned_nonfinite"],
        pruned_faint=counts["pruned_faint"],
        pruned_outliers=counts["pruned_outliers"],
        pruned_cap=counts["pruned_cap"],
        pruned_floaters=counts["pruned_floaters"],
        suspected_floaters=counts["suspected_floaters"],
    )
    return stats, updated_alignment


def convert_ply_to_spz(
    ply_path: Path,
    spz_path: Path,
    *,
    alignment: CanonicalAlignment | None = None,
    register: Callable[[CanonicalAlignment], CanonicalAlignment] | None = None,
    min_alpha: float = 0.008,
    max_outlier_radius_factor: float = 12.0,
    max_splats: int | None = None,
    compresslevel: int = 6,
    antialiased: bool = False,
) -> tuple[SpzExportStats, CanonicalAlignment | None]:
    """Read a 3DGS .ply, prune floaters, canonicalize to Y-up, and write gzipped SPZ v3 atomically."""
    input_bytes = ply_path.stat().st_size
    cloud = read_gaussian_ply(ply_path)
    return _convert_cloud_to_spz(
        cloud,
        input_bytes,
        spz_path,
        alignment=alignment,
        register=register,
        min_alpha=min_alpha,
        max_outlier_radius_factor=max_outlier_radius_factor,
        max_splats=max_splats,
        compresslevel=compresslevel,
        antialiased=antialiased,
    )


def convert_npz_to_spz(
    npz_path: Path,
    spz_path: Path,
    *,
    alignment: CanonicalAlignment | None = None,
    register: Callable[[CanonicalAlignment], CanonicalAlignment] | None = None,
    min_alpha: float = 0.008,
    max_outlier_radius_factor: float = 12.0,
    max_splats: int | None = None,
    compresslevel: int = 6,
    antialiased: bool = False,
) -> tuple[SpzExportStats, CanonicalAlignment | None]:
    """Read a Colab .npz directly, prune/canonicalize, and write gzipped SPZ v3 atomically."""
    input_bytes = npz_path.stat().st_size
    cloud = read_gaussian_npz(npz_path)
    return _convert_cloud_to_spz(
        cloud,
        input_bytes,
        spz_path,
        alignment=alignment,
        register=register,
        min_alpha=min_alpha,
        max_outlier_radius_factor=max_outlier_radius_factor,
        max_splats=max_splats,
        compresslevel=compresslevel,
        antialiased=antialiased,
    )
