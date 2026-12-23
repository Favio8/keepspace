"""COLMAP binary/text parsing, gravity Y-up canonicalization, and Gaussian SO(3) transforms."""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from app.schemas import CameraPose


@dataclass
class ColmapCameraPose:
    """Single registered COLMAP camera in COLMAP world coordinates."""

    image_id: int
    name: str
    center: np.ndarray  # (3,) float64
    up: np.ndarray  # (3,) float64, unit true-sky direction (R^T [0, -1, 0])
    forward: np.ndarray  # (3,) float64, unit viewing direction (R^T [0, 0, 1])
    rotation: np.ndarray  # (3, 3) float64 world-to-camera R


@dataclass
class CanonicalAlignment:
    """Similarity transform mapping COLMAP world -> canonical Y-up Three.js space."""

    R_align: np.ndarray  # (3, 3) float64, det = +1
    centroid: np.ndarray  # (3,) float64 in COLMAP world coordinates
    scale: float
    r_core: float  # robust core radius in COLMAP world units
    initial_camera: CameraPose
    cameras: list[ColmapCameraPose]
    has_points: bool = True


def _normalize_vec(v: np.ndarray, fallback: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(v))
    if not math.isfinite(norm) or norm < 1e-8:
        return fallback.astype(np.float64, copy=True)
    return (v / norm).astype(np.float64, copy=False)


def quat_wxyz_to_rotmat(q: np.ndarray) -> np.ndarray:
    """Convert unit quaternion (w, x, y, z) into 3x3 rotation matrix."""
    q_arr = np.asarray(q, dtype=np.float64).reshape(4)
    norm = float(np.linalg.norm(q_arr))
    if norm < 1e-12 or not math.isfinite(norm):
        return np.eye(3, dtype=np.float64)
    w, x, y, z = q_arr / norm
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - w * z), 2.0 * (x * z + w * y)],
            [2.0 * (x * y + w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - w * x)],
            [2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def rotmat_to_quat_wxyz(R: np.ndarray) -> np.ndarray:
    """Convert 3x3 SO(3) rotation matrix to unit quaternion (w, x, y, z) via Shepperd's method."""
    m = np.asarray(R, dtype=np.float64).reshape(3, 3)
    trace = float(m[0, 0] + m[1, 1] + m[2, 2])
    if trace > 0.0:
        s = 2.0 * math.sqrt(max(1e-15, 1.0 + trace))
        w = 0.25 * s
        x = (m[2, 1] - m[1, 2]) / s
        y = (m[0, 2] - m[2, 0]) / s
        z = (m[1, 0] - m[0, 1]) / s
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = 2.0 * math.sqrt(max(1e-15, 1.0 + m[0, 0] - m[1, 1] - m[2, 2]))
        w = (m[2, 1] - m[1, 2]) / s
        x = 0.25 * s
        y = (m[0, 1] + m[1, 0]) / s
        z = (m[0, 2] + m[2, 0]) / s
    elif m[1, 1] > m[2, 2]:
        s = 2.0 * math.sqrt(max(1e-15, 1.0 + m[1, 1] - m[0, 0] - m[2, 2]))
        w = (m[0, 2] - m[2, 0]) / s
        x = (m[0, 1] + m[1, 0]) / s
        y = 0.25 * s
        z = (m[1, 2] + m[2, 1]) / s
    else:
        s = 2.0 * math.sqrt(max(1e-15, 1.0 + m[2, 2] - m[0, 0] - m[1, 1]))
        w = (m[1, 0] - m[0, 1]) / s
        x = (m[0, 2] + m[2, 0]) / s
        y = (m[1, 2] + m[2, 1]) / s
        z = 0.25 * s
    q = np.array([w, x, y, z], dtype=np.float64)
    norm = float(np.linalg.norm(q))
    return q / norm if norm > 1e-12 else np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float64)


def quat_mul_wxyz(q1: np.ndarray, q2: np.ndarray) -> np.ndarray:
    """Hamilton product for quaternions in (w, x, y, z) order; supports broadcasting."""
    a = np.asarray(q1, dtype=np.float64)
    b = np.asarray(q2, dtype=np.float64)
    w1, x1, y1, z1 = a[..., 0], a[..., 1], a[..., 2], a[..., 3]
    w2, x2, y2, z2 = b[..., 0], b[..., 1], b[..., 2], b[..., 3]
    out = np.stack(
        [
            w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
            w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
            w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
            w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
        ],
        axis=-1,
    )
    return out


def _pose_from_qt(
    image_id: int,
    name: str,
    qvec: tuple[float, float, float, float],
    tvec: tuple[float, float, float],
) -> ColmapCameraPose:
    R = quat_wxyz_to_rotmat(np.array(qvec, dtype=np.float64))
    t = np.array(tvec, dtype=np.float64)
    center = -R.T @ t
    # OpenCV camera axes: +Y points down, +Z points forward into the scene.
    up = _normalize_vec(R.T @ np.array([0.0, -1.0, 0.0]), np.array([0.0, 1.0, 0.0]))
    forward = _normalize_vec(R.T @ np.array([0.0, 0.0, 1.0]), np.array([0.0, 0.0, 1.0]))
    return ColmapCameraPose(
        image_id=image_id,
        name=name,
        center=center,
        up=up,
        forward=forward,
        rotation=R,
    )


def parse_colmap_images(sparse_model_dir: Path) -> list[ColmapCameraPose]:
    """Parse camera poses from COLMAP images.bin (preferred) or images.txt fallback."""
    images_bin = sparse_model_dir / "images.bin"
    if images_bin.is_file() and images_bin.stat().st_size >= 8:
        data = images_bin.read_bytes()
        n_bytes = len(data)
        num_images = struct.unpack_from("<Q", data, 0)[0]
        offset = 8
        poses: list[ColmapCameraPose] = []
        for _ in range(num_images):
            if offset + 64 > n_bytes:
                break
            image_id = struct.unpack_from("<I", data, offset)[0]
            offset += 4
            qw, qx, qy, qz = struct.unpack_from("<4d", data, offset)
            offset += 32
            tx, ty, tz = struct.unpack_from("<3d", data, offset)
            offset += 24
            _camera_id = struct.unpack_from("<I", data, offset)[0]
            offset += 4

            nul_idx = data.find(b"\x00", offset)
            if nul_idx < 0:
                break
            name = data[offset:nul_idx].decode("utf-8", errors="replace")
            offset = nul_idx + 1

            if offset + 8 > n_bytes:
                break
            num_pts2d = struct.unpack_from("<Q", data, offset)[0]
            offset += 8
            pts_bytes = int(num_pts2d) * 24
            if offset + pts_bytes > n_bytes:
                break
            offset += pts_bytes

            poses.append(_pose_from_qt(image_id, name, (qw, qx, qy, qz), (tx, ty, tz)))
        if poses:
            poses.sort(key=lambda p: (p.name, p.image_id))
            return poses

    images_txt = sparse_model_dir / "images.txt"
    if images_txt.is_file():
        lines = [
            line.strip()
            for line in images_txt.read_text(encoding="utf-8", errors="replace").splitlines()
            if not line.lstrip().startswith("#")
        ]
        poses = []
        for idx in range(0, len(lines), 2):
            parts = lines[idx].split(maxsplit=9)
            if len(parts) < 10:
                continue
            try:
                image_id = int(parts[0])
                qw, qx, qy, qz = (float(parts[1]), float(parts[2]), float(parts[3]), float(parts[4]))
                tx, ty, tz = (float(parts[5]), float(parts[6]), float(parts[7]))
                name = parts[9]
            except ValueError:
                continue
            poses.append(_pose_from_qt(image_id, name, (qw, qx, qy, qz), (tx, ty, tz)))
        if poses:
            poses.sort(key=lambda p: (p.name, p.image_id))
            return poses

    return []


def parse_colmap_points3d(sparse_model_dir: Path) -> np.ndarray:
    """Parse 3D point coordinates (M, 3) float64 from COLMAP points3D.bin or points3D.txt."""
    points_bin = sparse_model_dir / "points3D.bin"
    if points_bin.is_file() and points_bin.stat().st_size >= 8:
        data = points_bin.read_bytes()
        n_bytes = len(data)
        num_pts = struct.unpack_from("<Q", data, 0)[0]
        offset = 8
        coords = np.empty((min(num_pts, (n_bytes - 8) // 51), 3), dtype=np.float64)
        count = 0
        for _ in range(num_pts):
            # point3D_id (8) + xyz (24) + rgb (3) + error (8) + track_len (8) = 51 bytes
            if offset + 51 > n_bytes:
                break
            x, y, z = struct.unpack_from("<3d", data, offset + 8)
            track_len = struct.unpack_from("<Q", data, offset + 43)[0]
            offset += 51 + int(track_len) * 8
            if offset > n_bytes:
                break
            coords[count, 0] = x
            coords[count, 1] = y
            coords[count, 2] = z
            count += 1
        if count > 0:
            return coords[:count]

    points_txt = sparse_model_dir / "points3D.txt"
    if points_txt.is_file():
        pts: list[tuple[float, float, float]] = []
        for raw_line in points_txt.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) < 4:
                continue
            try:
                pts.append((float(parts[1]), float(parts[2]), float(parts[3])))
            except ValueError:
                continue
        if pts:
            return np.asarray(pts, dtype=np.float64)

    return np.empty((0, 3), dtype=np.float64)


def compute_robust_bounds(points: np.ndarray) -> tuple[np.ndarray, float]:
    """Compute robust scene centroid (median of p10..p90 core) and p80 core radius."""
    pts = np.asarray(points, dtype=np.float64)
    if pts.ndim != 2 or pts.shape[1] != 3 or len(pts) == 0:
        return np.zeros(3, dtype=np.float64), 2.5

    finite_mask = np.all(np.isfinite(pts), axis=1)
    pts = pts[finite_mask]
    if len(pts) == 0:
        return np.zeros(3, dtype=np.float64), 2.5

    if len(pts) >= 10:
        lo = np.percentile(pts, 10.0, axis=0)
        hi = np.percentile(pts, 90.0, axis=0)
        in_core = np.all((pts >= lo) & (pts <= hi), axis=1)
        core_pts = pts[in_core] if np.any(in_core) else pts
    else:
        core_pts = pts

    centroid = np.median(core_pts, axis=0).astype(np.float64)
    dists = np.linalg.norm(pts - centroid[None, :], axis=1)
    r_core = float(np.percentile(dists, 80.0))
    if not math.isfinite(r_core) or r_core <= 1e-12:
        r_core = 1.0
    return centroid, r_core


def _build_alignment_rotation(cameras: list[ColmapCameraPose]) -> np.ndarray:
    """Build right-handed SO(3) R_align mapping up_world->+Y, -fwd_world->+Z, right_world->+X."""
    if not cameras:
        return np.eye(3, dtype=np.float64)

    up_mean = np.mean([c.up for c in cameras], axis=0)
    up_world = _normalize_vec(up_mean, _normalize_vec(cameras[0].up, np.array([0.0, 1.0, 0.0])))

    fwd_mean = np.mean([c.forward for c in cameras], axis=0)
    fwd_proj = fwd_mean - float(np.dot(fwd_mean, up_world)) * up_world
    if float(np.linalg.norm(fwd_proj)) < 1e-6:
        fallback_axis = (
            np.array([0.0, 0.0, 1.0]) if abs(float(up_world[2])) < 0.9 else np.array([1.0, 0.0, 0.0])
        )
        fwd_proj = fallback_axis - float(np.dot(fallback_axis, up_world)) * up_world
    fwd_world = _normalize_vec(fwd_proj, np.array([0.0, 0.0, -1.0]))

    # right = fwd x up -> cross(right, up) = -fwd, so det([right; up; -fwd]) = +1.
    right_world = _normalize_vec(np.cross(fwd_world, up_world), np.array([1.0, 0.0, 0.0]))
    neg_fwd = _normalize_vec(np.cross(right_world, up_world), -fwd_world)

    R_align = np.vstack([right_world, up_world, neg_fwd]).astype(np.float64)
    return R_align


def _compute_initial_camera(
    cameras: list[ColmapCameraPose],
    R_align: np.ndarray,
    centroid: np.ndarray,
    scale: float,
    r_core: float,
) -> CameraPose:
    """Derive a natural, upright initial Three.js camera pose from COLMAP camera trajectory."""
    # A sphere of radius r fits a 52-degree frustum at d >= r / sin(26 degrees).
    radius = r_core * scale
    fit = max(0.35, 1.05 * radius / math.sin(math.radians(26)))
    up = np.array([0., 1., 0.])
    pos = np.array([0., 0.15 * fit, fit])
    fov = 52.0
    if cameras:
        median = np.median([c.center for c in cameras], axis=0)

        def score(cam: ColmapCameraPose) -> tuple[bool, bool, float]:
            delta = centroid - cam.center
            distance = float(np.linalg.norm(delta))
            facing = float(delta @ cam.forward) > 0.0
            return (
                facing and distance * scale >= fit,
                facing,
                -float(np.linalg.norm(cam.center - median)),
            )

        rep = max(cameras, key=score)
        pos = scale * (R_align @ (rep.center - centroid))
        forward = _normalize_vec(R_align @ rep.forward, np.array([0., 0., -1.]))
        distance = float(np.linalg.norm(pos))
        # Retain a captured viewpoint where possible. Widen gently up to a natural
        # photographic 58-degree vertical FOV, then pull back along the same view
        # ray so close-range indoor captures avoid fisheye distortion and uncaptured
        # peripheral borders.
        if distance < 0.35 or pos @ forward >= 0:
            pos = -forward * fit
        elif distance < fit:
            max_fov_deg = 58.0
            minimum = 1.05 * radius / math.sin(math.radians(max_fov_deg / 2.0))
            pos *= max(1.0, minimum / distance)
            sin_arg = min(1.0, 1.05 * radius / float(np.linalg.norm(pos)))
            fov = min(max_fov_deg, math.degrees(2.0 * math.asin(sin_arg)))

        view = -pos / np.linalg.norm(pos)
        if abs(float(view @ up)) > 0.999:
            # lookAt is singular at a pole. Preserve captured screen-up there.
            screen_up = R_align @ rep.up
            projected = screen_up - (screen_up @ view) * view
            axis = np.eye(3)[np.argmin(np.abs(view))]
            up = _normalize_vec(projected, _normalize_vec(np.cross(view, axis), axis))

    return CameraPose(position=pos.tolist(), target=[0., 0., 0.], up=up.tolist(), fov=fov)


def compute_canonical_alignment(
    cameras: list[ColmapCameraPose],
    points_3d: np.ndarray | None = None,
) -> CanonicalAlignment:
    """Compute canonical gravity-aligned Y-up similarity transform and initial_camera."""
    cameras = [c for c in cameras if np.isfinite([c.center, c.up, c.forward]).all()]
    R_align = _build_alignment_rotation(cameras)
    if points_3d is not None and len(points_3d):
        points_3d = np.asarray(points_3d, dtype=np.float64)
        points_3d = points_3d[np.isfinite(points_3d).all(axis=1)]
    has_points = points_3d is not None and len(points_3d) >= 3

    if has_points and points_3d is not None:
        centroid, r_core = compute_robust_bounds(points_3d)
        has_points = bool(np.max(np.abs(points_3d - centroid)) > 1e-12)
    if not has_points and cameras:
        cam_centers = np.stack([c.center for c in cameras], axis=0)
        cam_median = np.median(cam_centers, axis=0)
        fwd_mean = _normalize_vec(np.mean([c.forward for c in cameras], axis=0), np.array([0.0, 0.0, 1.0]))
        cam_spread = float(np.percentile(np.linalg.norm(cam_centers - cam_median, axis=1), 80.0))
        r_core = max(cam_spread, 1.0)
        centroid = cam_median + fwd_mean * max(2.0, r_core)
    elif not has_points:
        centroid = np.zeros(3, dtype=np.float64)
        r_core = 2.5

    scale = 2.5 / r_core
    initial_camera = _compute_initial_camera(cameras, R_align, centroid, scale, r_core)
    return CanonicalAlignment(
        R_align=R_align,
        centroid=centroid,
        scale=float(scale),
        r_core=float(r_core),
        initial_camera=initial_camera,
        cameras=cameras,
        has_points=has_points,
    )


def finalize_alignment_with_points(
    alignment: CanonicalAlignment,
    points_3d: np.ndarray,
) -> CanonicalAlignment:
    """Recompute centroid/scale/initial_camera from Gaussian centers when sparse points were absent."""
    if alignment.has_points or len(points_3d) < 3:
        return alignment
    updated = compute_canonical_alignment(alignment.cameras, points_3d)
    return updated if updated.has_points else alignment


def compute_colmap_canonical_alignment(sparse_model_dir: Path) -> CanonicalAlignment | None:
    """Load COLMAP sparse model and return its canonical Y-up alignment, or None if unreadable."""
    cameras = parse_colmap_images(sparse_model_dir)
    points_3d = parse_colmap_points3d(sparse_model_dir)
    if not cameras and len(points_3d) < 3:
        return None
    return compute_canonical_alignment(cameras, points_3d if len(points_3d) >= 3 else None)


def rotate_sh1(sh1: np.ndarray, R_align: np.ndarray) -> np.ndarray:
    """Rotate RGB first-order SH coefficients in the 3DGS (-y, z, -x) basis."""
    # B maps each RGB column to v = (-c1, -c_minus1, c0). Conjugate
    # once so (R d) dot (R v) = d dot v for every viewing direction d.
    B = np.array([[0, 0, -1], [-1, 0, 0], [0, 1, 0]], dtype=np.float32)
    rotation = B.T @ np.asarray(R_align, dtype=np.float32) @ B
    return rotation @ sh1


def transform_gaussians(
    positions: np.ndarray,
    log_scales: np.ndarray,
    quats_wxyz: np.ndarray,
    R_align: np.ndarray,
    centroid: np.ndarray,
    scale: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Apply similarity transform (R_align, centroid, scale) to 3D Gaussian parameters."""
    pos = np.asarray(positions, dtype=np.float64)
    ls = np.asarray(log_scales, dtype=np.float64)
    quats = np.asarray(quats_wxyz, dtype=np.float64)
    R = np.asarray(R_align, dtype=np.float64).reshape(3, 3)
    c = np.asarray(centroid, dtype=np.float64).reshape(3)
    s = float(scale)

    new_positions = ((pos - c[None, :]) @ R.T) * s
    new_log_scales = ls + math.log(max(s, 1e-12))

    # Normalize input quaternions, left-multiply by q_align, and re-normalize.
    norms = np.linalg.norm(quats, axis=1, keepdims=True)
    safe_quats = np.where(norms > 1e-12, quats / np.where(norms > 1e-12, norms, 1.0), np.array([1.0, 0.0, 0.0, 0.0]))
    q_align = rotmat_to_quat_wxyz(R)
    rot_quats = quat_mul_wxyz(q_align[None, :], safe_quats)
    rot_norms = np.linalg.norm(rot_quats, axis=1, keepdims=True)
    rot_quats = np.where(
        rot_norms > 1e-12,
        rot_quats / np.where(rot_norms > 1e-12, rot_norms, 1.0),
        np.array([1.0, 0.0, 0.0, 0.0]),
    )

    return (
        new_positions.astype(np.float32, copy=False),
        new_log_scales.astype(np.float32, copy=False),
        rot_quats.astype(np.float32, copy=False),
    )
