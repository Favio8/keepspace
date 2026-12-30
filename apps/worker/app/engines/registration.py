"""Register new SfM results in the published frame, using source times, never re-numbered JPEG names."""

import json
from dataclasses import replace

import numpy as np

from app.storage import storage_lock
from app.vault import load_manifest, safe_asset_path


def fit_trajectory(x, y):
    """RANSAC + proper (non-reflected) Umeyama similarity. Reject short/linear tracks."""
    if (x.ndim != 2 or x.shape[1] != 3 or len(x) < 8 or x.shape != y.shape
            or not np.isfinite([x, y]).all()):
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


def _shared_times(current: np.ndarray, previous: np.ndarray) -> tuple[np.ndarray, np.ndarray] | None:
    """Match distinct source times and avoid fitting to only one end of a clip.

    New exports share exact source-frame timestamps. Legacy exports used a
    preset-specific fixed-rate timeline. For those, interpolate only between
    adjacent camera samples with a short, well-supported time interval.
    """
    for track in (current, previous):
        if (track.ndim != 2 or track.shape[1] != 4 or not 8 <= len(track) <= 200
                or not np.isfinite(track).all() or (np.diff(track[:, 0]) <= 0).any()):
            return None
    times, archived = current[:, 0], previous[:, 0]
    delta = np.abs(times[:, None] - archived[None, :])
    nearest = delta.argmin(axis=1)
    i = np.arange(len(times))
    mutual = delta.argmin(axis=0)[nearest] == i
    offset = delta[i, nearest]

    def spans_clip(ids):
        return (len(ids) >= 8 and np.ptp(times[ids]) >= 0.5 * max(np.ptp(times), np.ptp(archived)))

    exact = i[mutual & (offset <= 1e-5)]
    if spans_clip(exact):
        return exact, previous[nearest[exact], 1:]

    # Never extrapolate or bridge a long tracking gap. The reciprocal check
    # limits each actual camera to a single correspondence. The geometric fit
    # below must still pass the original inlier and residual tests.
    right = np.clip(np.searchsorted(archived, times), 1, len(archived) - 1)
    left = right - 1
    gap = archived[right] - archived[left]
    cadence = np.median(np.diff(archived))
    supported = ((times >= archived[0]) & (times <= archived[-1])
                 & (gap <= min(3.0, 2.25 * cadence)) & (offset <= 0.5 * gap))
    ids = i[mutual & ((offset <= 1e-5) | supported)]
    if not spans_clip(ids):
        return None
    fraction = np.clip((times[ids] - archived[left[ids]]) / gap[ids], 0.0, 1.0)[:, None]
    target = previous[left[ids], 1:] * (1.0 - fraction) + previous[right[ids], 1:] * fraction
    return ids, target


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
            matches = _shared_times(current, previous)
            if matches is None:
                ctx.log("Too few well-distributed camera times. Keep pins for manual placement.")
                return
            ids, target = matches
            result = fit_trajectory(current[ids, 1:], target)
        except (OSError, TypeError, ValueError, np.linalg.LinAlgError):
            return
        if result is None:
            ctx.log("Registration uncertain. Keep previous version for manual pin placement.")
            return
        k, rotation, shift = result
        a = poses.alignment
        matrix = rotation @ a.R_align
        candidate = replace(
            a,
            R_align=matrix,
            scale=k * a.scale,
            centroid=a.centroid - matrix.T @ shift / (k * a.scale),
            initial_camera=old.initial_camera,
        )
        # Validate the exact transform going into the exporter, not just the fit.
        aligned = np.asarray(trajectory(replace(poses, alignment=candidate), frames), dtype=float)[ids, 1:]
        residual = np.linalg.norm(aligned - target, axis=1)
        radius = np.median(np.linalg.norm(target - np.median(target, axis=0), axis=1))
        limit = min(0.09, 0.045 * radius)
        if (not np.isfinite(residual).all() or np.median(residual) > limit / 2
                or (residual <= limit).sum() < max(8, 0.75 * len(residual))):
            ctx.log("Final camera residual too high, using an independent frame")
            return
        poses.alignment = candidate
        poses.registered_frame = old.coordinate_frame_id
        ctx.log(f"Registered reconstruction to previous frame using {len(ids)} shared camera times")
