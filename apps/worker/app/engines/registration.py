"""Register new SfM results in the published frame, using source times, never re-numbered JPEG names."""

import json
from dataclasses import replace

import numpy as np

from app.storage import storage_lock
from app.vault import load_manifest, safe_asset_path


def fit_trajectory(x, y):
    """RANSAC + proper (non-reflected) Umeyama similarity. Reject short/linear tracks."""
    if len(x) < 8 or x.shape != y.shape or not np.isfinite([x, y]).all():
        return None
    radius = np.median(np.linalg.norm(y - np.median(y, axis=0), axis=1))
    if radius < 1e-4:
        return None
    limit = min(0.09, 0.045 * radius)

    def fit(a, b):
        ac, bc = a.mean(0), b.mean(0)
        a, b = a - ac, b - bc
        u, s, vh = np.linalg.svd(b.T @ a)
        if s[1] <= max(s[0] * 0.005, 1e-10):
            return None
        sign = np.array([1.0, 1.0, np.linalg.det(u @ vh)])
        rotation = (u * sign) @ vh
        scale = (s @ sign) / np.sum(a * a)
        return scale, rotation, bc - scale * rotation @ ac

    rng = np.random.default_rng(84)
    best = np.zeros(len(x), dtype=bool)
    for _ in range(96):
        ids = rng.choice(len(x), 4, replace=False)
        result = fit(x[ids], y[ids])
        if result is not None:
            k, r, t = result
            mask = np.linalg.norm(k * x @ r.T + t - y, axis=1) <= limit
            if mask.sum() > best.sum():
                best = mask
    if best.sum() < max(8, 0.75 * len(x)):
        return None
    result = fit(x[best], y[best])
    if result is None:
        return None
    k, r, t = result
    if not 0.2 <= k <= 5 or np.median(np.linalg.norm(k * x @ r.T + t - y, axis=1)) > limit / 2:
        return None
    return k, r, t


def trajectory(poses, frames):
    a = poses.alignment
    if a is None:
        return []
    return sorted(
        [
            [frames.timestamps[c.name], *(a.scale * a.R_align @ (c.center - a.centroid)).tolist()]
            for c in a.cameras
            if c.name in frames.timestamps
        ]
    )


def register_to_archive(ctx, frames, poses):
    poses.registered_frame = None
    if not ctx.is_reconstruct or poses.alignment is None or not poses.alignment.has_points:
        return
    space = ctx.vault_dir / ctx.space_id
    with storage_lock(space):
        old = load_manifest(space)
        if not old.coordinate_frame_id:
            return
        src = safe_asset_path(space, old.assets.splat).parent / "alignment.json"
        try:
            previous = np.asarray(json.loads(src.read_text(encoding="utf-8")), dtype=float)
            current = np.asarray(trajectory(poses, frames), dtype=float)
            if previous.ndim != 2 or previous.shape[1] != 4 or len(current) < 8:
                return
            delta = abs(current[:, None, 0] - previous[None, :, 0])
            j = delta.argmin(1)
            i = np.arange(len(current))
            keep = (delta[i, j] <= 0.04) & (delta.argmin(0)[j] == i)
            result = fit_trajectory(current[keep, 1:], previous[j[keep], 1:])
        except (OSError, TypeError, ValueError, np.linalg.LinAlgError):
            return
        if result is None:
            ctx.log("Registration uncertain. Keep previous version for manual pin placement.")
            return
        k, rotation, shift = result
        a = poses.alignment
        matrix = rotation @ a.R_align
        poses.alignment = replace(
            a,
            R_align=matrix,
            scale=k * a.scale,
            centroid=a.centroid - matrix.T @ shift / (k * a.scale),
            initial_camera=old.initial_camera,
        )
        # Validate the exact transform going into the exporter, not just the fit.
        aligned = np.asarray(trajectory(poses, frames), dtype=float)[keep, 1:]
        target = previous[j[keep], 1:]
        residual = np.linalg.norm(aligned - target, axis=1)
        radius = np.median(np.linalg.norm(target - np.median(target, axis=0), axis=1))
        limit = min(0.09, 0.045 * radius)
        if (not np.isfinite(residual).all() or np.median(residual) > limit / 2
                or (residual <= limit).sum() < max(8, 0.75 * len(residual))):
            poses.alignment = a
            ctx.log("Final camera residual too high, using an independent frame")
            return
        poses.registered_frame = old.coordinate_frame_id
        ctx.log(f"Registered reconstruction to previous frame using {keep.sum()} shared camera times")
