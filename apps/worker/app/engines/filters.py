"""Pure deterministic reconstruction filters, quality gates, and output parsers."""

from __future__ import annotations

import math
import os
import re
import secrets
import shutil
import struct
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

from app.engines.base import EngineError
from app.engines.geometry import parse_colmap_images, parse_colmap_points3d
from app.storage import retry_locked

STEP_RE = re.compile(r"(?:step|iter(?:ation)?)\s*[:=]?\s*(\d+)\s*/\s*(\d+)", re.IGNORECASE)
REFINE_ITER_RE = re.compile(r"\brefine\s+iter(?:ation)?\s*[:=]?\s*(\d+)\b", re.IGNORECASE)
PCT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")
PSNR_RE = re.compile(r"psnr\s*[:=]?\s*(\d+(?:\.\d+)?)", re.IGNORECASE)


def count_ply_vertices(ply_path: Path) -> int:
    """Parse `element vertex N` from a PLY header cleanly without reading body bytes."""
    try:
        with open(ply_path, "rb") as handle:
            for _ in range(128):
                raw_line = handle.readline(4096)
                if not raw_line:
                    break
                line = raw_line.decode("ascii", errors="ignore").strip()
                if line.startswith("element vertex "):
                    parts = line.split()
                    if len(parts) >= 3:
                        return int(parts[2])
                if line == "end_header":
                    break
    except (OSError, ValueError):
        pass
    return 0


def compute_laplacian_variance(image_path: Path) -> float:
    with Image.open(image_path) as img:
        return _laplacian_variance(img.convert("L"))


def _laplacian_variance(image: Image.Image) -> float:
    """Compute exact 2D discrete Laplacian variance Var(nabla^2 I) on grayscale image.

    Uses the 4-neighbor discrete Laplacian kernel:
        [[ 0,  1,  0],
         [ 1, -4,  1],
         [ 0,  1,  0]]
    """
    gray = np.asarray(image, dtype=np.float32)
    if gray.shape[0] < 3 or gray.shape[1] < 3:
        return 0.0
    laplacian = (
        gray[:-2, 1:-1]
        + gray[2:, 1:-1]
        + gray[1:-1, :-2]
        + gray[1:-1, 2:]
        - 4.0 * gray[1:-1, 1:-1]
    )
    return float(np.var(laplacian))


def _score_frame(path: Path) -> tuple[float, np.ndarray]:
    with Image.open(path) as img:
        gray = img.convert("L")
        # Score each preset on the same pixel scale. Detect high-frequency noise
        # in the quieter tiles instead of treating sensor grain as scene detail.
        gray.thumbnail((960, 960), Image.Resampling.BILINEAR)
        thumb = gray.resize((48, 48), Image.Resampling.BILINEAR)
        descriptor = np.asarray(thumb, dtype=np.int16)
        if np.ptp(descriptor) > 0:
            descriptor -= int(np.median(descriptor))
        # Severe JPEG compression also creates structured grain. Do not
        # promote an otherwise blank view on the strength of 8x8 blocks.
        if np.std(descriptor) < 7 and np.std(gray.resize((12, 12), Image.Resampling.BILINEAR)) < 2:
            return 0.0, descriptor
        sharpness = _laplacian_variance(gray)
        w, h = gray.size
        if min(w, h) >= 16:
            # For independent pixel noise of variance v the diagonal differences
            # below have variance 4v and the Laplacian has variance 20v. A small
            # margin accounts for choosing the lower quartile of tile energies.
            data = np.asarray(gray, dtype=np.float32)[:h // 16 * 16, :w // 16 * 16]
            diff = data[::2, ::2] - data[1::2, ::2] - data[::2, 1::2] + data[1::2, 1::2]
            tiles = (diff * diff).reshape(h // 16, 8, w // 16, 8).mean(axis=(1, 3))
            sharpness = max(0.0, sharpness - 6.0 * float(np.percentile(tiles, 25)))
        return sharpness, descriptor


def _distinct_views(
    scores: list[tuple[float, np.ndarray]], eligible: list[int], threshold: float,
) -> list[int]:
    """Keep the sharpest frame of each view, even across pauses and repeated pans."""
    if not eligible or threshold <= 0:
        return eligible
    views = np.asarray([thumb for _, thumb in scores], dtype=np.float32).reshape(len(scores), -1)
    # The MAD of block means lower-bounds the full MAD. Only compare full
    # descriptors for plausible matches, keeping slow accumulation affordable.
    coarse = (views.reshape(-1, 8, 6, 8, 6).mean(axis=(2, 4)).reshape(-1, 64)
              if views.shape[1] == 48 * 48 else views)
    anchors: list[int] = []
    chosen: list[int] = []
    for index in eligible:
        possible = np.flatnonzero(np.abs(coarse[anchors] - coarse[index]).mean(axis=1) < threshold)
        for group in possible:
            if np.abs(views[anchors[group]] - views[index]).mean() < threshold:
                # The anchor never moves: a slow pan eventually becomes a new view.
                if scores[index][0] > scores[chosen[group]][0]:
                    chosen[group] = index
                break
        else:
            anchors.append(index)
            chosen.append(index)
    return sorted(chosen)


def select_sharp_frames(
    candidate_paths: list[Path],
    *,
    target_frames: int,
    min_sharp_frames: int = 20,
    blur_threshold: float = 45.0,
    dedup_mad_threshold: float = 2.0,
    timestamps: list[float] | None = None,
    duration: float | None = None,
    check_cancelled: Callable[[], None] | None = None,
) -> tuple[list[Path], list[tuple[Path, float]]]:
    """Select distinct, well-distributed views with a guaranteed final sharp quota."""
    if target_frames < 1 or min_sharp_frames < 1:
        raise ValueError("Frame counts must be positive")

    def score(path: Path) -> tuple[float, np.ndarray]:
        if check_cancelled:
            check_cancelled()
        return _score_frame(path)

    with ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 2)) as pool:
        scores = list(pool.map(score, candidate_paths))
    quality = np.asarray([value for value, _ in scores])
    passing = int(np.count_nonzero(quality >= blur_threshold))

    if passing < min_sharp_frames:
        best_score = float(quality.max(initial=0))
        raise EngineError(
            code="ERR_TOO_BLURRY",
            message=(
                f"Only {passing} sharp frames survived blur and noise filtering "
                f"(minimum {min_sharp_frames} required, threshold={blur_threshold:.1f}). "
                "Please record more slowly with steady lighting."
            ),
            details={
                "sharp_frames": passing,
                "candidate_frames": len(candidate_paths),
                "min_required": min_sharp_frames,
                "blur_threshold": blur_threshold,
                "max_variance": round(best_score, 3),
            },
        )

    # A dim part of a pan can be useful, but it must not displace the minimum
    # number of sharp views or become the majority of the training set.
    floor = min(blur_threshold, max(12.0, blur_threshold * 0.35))
    eligible = _distinct_views(scores, np.flatnonzero(quality >= floor).tolist(), dedup_mad_threshold)
    sharp = [i for i in eligible if quality[i] >= blur_threshold]
    required = min(target_frames, min_sharp_frames)
    if len(sharp) < required:
        raise EngineError(
            "ERR_SFM_LOW_REGISTRATION",
            f"Only {len(sharp)} distinct clear views (minimum {required}). "
            "Walk slowly around the scene instead of turning in place.",
            {"distinct_sharp_frames": len(sharp), "min_required": required, "sharp_frames": passing},
        )

    # Preserve a common set of source frames across quality presets. Skip a
    # landmark if it is much softer than the best candidate in the same window.
    preferred: set[int] = set()
    times = np.arange(len(scores), dtype=float)
    length = float(len(scores))
    if timestamps is not None:
        times = np.asarray(timestamps, dtype=float)
        if (times.shape != quality.shape or not np.isfinite(times).all()
                or times[0] < 0 or (np.diff(times) < 0).any()):
            raise ValueError("Frame times must be finite, ordered and match the candidate count")
        length = max(duration or 0, float(times[-1]), 1e-6)
        if duration and duration > 0:
            landmarks = np.arange(SHARED_VIEWS) * duration / SHARED_VIEWS
            preferred.update(np.searchsorted(times, landmarks - 1e-6).tolist())

    desired = min(target_frames, len(eligible))
    windows: list[list[int]] = [[] for _ in range(desired)]
    for i in eligible:
        windows[min(desired - 1, int(times[i] * desired / length))].append(i)

    chosen: list[int] = []
    dim: list[int] = []
    for window in windows:
        if not window:
            continue
        best = max(window, key=quality.__getitem__)
        if quality[best] >= blur_threshold:
            threshold = max(blur_threshold, quality[best] * 0.75)
            chosen.append(next((i for i in window if i in preferred and quality[i] >= threshold), best))
        else:
            dim.append(best)
    # Retain a spread of darker views, then fill gaps with the sharp
    # distinct frames at the largest temporal distance from the current set.
    budget = min(len(dim), desired - required, desired // 3, len(sharp) // 2)
    if budget:
        chosen.extend(dim[i] for i in np.linspace(0, len(dim) - 1, budget, dtype=int))
    if len(chosen) < desired:
        remaining = np.asarray(sorted(set(sharp).difference(chosen)), dtype=int)
        distance = np.min(np.abs(times[remaining, None] - times[chosen]), axis=1)
        for _ in range(min(desired - len(chosen), len(remaining))):
            pos = int(np.argmax(distance))
            new = int(remaining[pos])
            chosen.append(new)
            distance = np.minimum(distance, np.abs(times[remaining] - times[new]))
            distance[pos] = -1
    chosen.sort()
    selected = [(candidate_paths[i], float(quality[i])) for i in chosen]
    return [p for p, _ in selected], selected


# Every candidate grid contains these same source-time boundaries.
SHARED_VIEWS = 24


def parse_colmap_registered_images(sparse_model_dir: Path) -> int:
    """Count registered images from COLMAP sparse model (images.txt or images.bin)."""
    images_bin = sparse_model_dir / "images.bin"
    if images_bin.is_file() and images_bin.stat().st_size >= 8:
        with open(images_bin, "rb") as handle:
            return int(struct.unpack("<Q", handle.read(8))[0])

    return len(parse_colmap_images(sparse_model_dir))


def parse_colmap_points3d_count(sparse_model_dir: Path) -> int:
    """Count reconstructed 3D points from COLMAP sparse model (points3D.bin or points3D.txt)."""
    points_bin = sparse_model_dir / "points3D.bin"
    if points_bin.is_file() and points_bin.stat().st_size >= 8:
        with open(points_bin, "rb") as handle:
            return int(struct.unpack("<Q", handle.read(8))[0])

    points_txt = sparse_model_dir / "points3D.txt"
    if points_txt.is_file():
        return sum(
            1
            for line in points_txt.read_text(encoding="utf-8", errors="replace").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        )

    return 0


def usable_colmap_counts(
    registered: int, points: int, total: int, min_ratio: float, *, allow_partial: bool = False,
) -> bool:
    # The trainer needs at least four points for its three-neighbour initializer.
    # Also reject long tracks supported by only a handful of landmarks.
    if not 2 <= registered <= total or points < max(4, math.ceil(registered / 4)):
        return False
    ratio = registered / total
    return ratio >= min_ratio or (
        allow_partial and registered >= 24 and ratio >= 0.42 and points >= 2500
    )


def model_quality(folder: Path, registered: int, points: int, total: int) -> float:
    """Use one geometric score for fragments, mapper retries and cache validation."""
    if not usable_colmap_counts(registered, points, total, 0.0):
        return -math.inf
    cameras = parse_colmap_images(folder)
    names = [c.name for c in cameras]
    if len(names) != registered or len(set(names)) != registered:
        return -math.inf
    ids = [int(name[6:-4]) for name in names if re.fullmatch(r"frame_\d+\.jpg", name)]
    span = (max(ids) - min(ids) + 1) / total if ids else registered / total
    errors = []
    sample = []
    binary = folder / "points3D.bin"
    if binary.is_file():
        size = binary.stat().st_size
        if size < 8 + points * 51:
            return -math.inf
        with binary.open("rb") as f:
            f.seek(8)
            for _ in range(min(points, 1024)):
                row = f.read(51)
                if len(row) != 51:
                    return -math.inf
                error, length = struct.unpack_from("<dQ", row, 35)
                if not math.isfinite(error) or error < 0 or f.tell() + length * 8 > size:
                    return -math.inf
                errors.append(error)
                sample.append(struct.unpack_from("<3d", row, 8))
                f.seek(length * 8, 1)
        xyz = np.asarray(sample, dtype=float)
    else:
        xyz = parse_colmap_points3d(folder)[:1024]
    if len(xyz) < 4 or not np.isfinite(xyz).all() or np.ptp(xyz, axis=0).max() < 1e-10:
        return -math.inf
    centers = np.asarray([c.center for c in cameras])
    origin = np.median(centers, axis=0)
    baseline = float(np.percentile(np.linalg.norm(centers - origin, axis=1), 90))
    depth = float(np.median(np.linalg.norm(xyz - origin, axis=1)))
    # Pure rotation can register many images without a triangulable baseline.
    if not math.isfinite(depth + baseline) or baseline <= max(1e-10, depth * 1e-4):
        return -math.inf
    error = float(np.median(errors)) if errors else 1.
    return (registered / total + 0.12 * min(span, 1.) + 0.04 * min(points / 10000, 1.)
            - 0.025 * min(error, 10.))


def select_and_promote_best_colmap_model(
    sparse_root: Path,
    *,
    log: Callable[[str], None] | None = None,
    usable: Callable[[int, int], bool] | None = None,
    total: int = 0,
) -> tuple[Path, int, int]:
    """Pick a usable, broad, low-error sparse model and promote it to sparse/0."""
    subdirs = sorted(
        (p for p in sparse_root.iterdir() if p.name.isascii() and p.name.isdecimal()
         and p.is_dir() and p.resolve() == p.absolute()),
        key=lambda p: (int(p.name), p.name),
    )
    if not subdirs:
        reg = parse_colmap_registered_images(sparse_root)
        pts = parse_colmap_points3d_count(sparse_root)
        if log:
            log(f"COLMAP sparse root contains no sub-models (images={reg}, points3D={pts})")
        return sparse_root, reg, pts

    candidates: list[tuple[Path, int, int]] = []
    for sub in subdirs:
        reg = parse_colmap_registered_images(sub)
        pts = parse_colmap_points3d_count(sub)
        candidates.append((sub, reg, pts))
        if log:
            log(f"COLMAP candidate sparse/{sub.name}: {reg} images, {pts} 3D points")

    def rank(item: tuple[Path, int, int]) -> tuple[bool, float, int, int]:
        _, reg, pts = item
        score = model_quality(*item, total) if total and len(candidates) > 1 else 0.
        return math.isfinite(score) and (usable(reg, pts) if usable else True), score, reg, pts

    winner_dir, winner_reg, winner_pts = max(candidates, key=rank)
    target_zero = sparse_root / "0"

    if winner_reg == 0:
        return winner_dir, winner_reg, winner_pts

    displaced = sparse_root / f".previous-{secrets.token_hex(6)}"
    if winner_dir != target_zero:
        if target_zero.exists():
            if target_zero not in subdirs:
                raise ValueError("Unsafe sparse/0 destination")
            retry_locked(lambda: target_zero.rename(displaced))
        try:
            retry_locked(lambda: winner_dir.rename(target_zero))
        except OSError:
            if displaced.exists():
                retry_locked(lambda: displaced.rename(target_zero))
            raise
        if log:
            log(
                f"Promoted best COLMAP sub-model sparse/{winner_dir.name} -> sparse/0 "
                f"({winner_reg} images, {winner_pts} 3D points)"
            )
    elif log:
        log(
            f"Selected COLMAP sub-model sparse/0 "
            f"({winner_reg} images, {winner_pts} 3D points)"
        )

    for fragment in [displaced, *subdirs]:
        if fragment != target_zero and fragment.is_dir():
            retry_locked(lambda: shutil.rmtree(fragment))
    return target_zero, winner_reg, winner_pts


def validate_colmap_registration(
    registered_count: int,
    total_frames: int,
    *,
    min_ratio: float = 0.60,
) -> float:
    """Validate COLMAP registration ratio >= 60%, else raise ERR_SFM_LOW_REGISTRATION."""
    ratio = (registered_count / total_frames) if total_frames > 0 else 0.0
    if ratio < min_ratio:
        raise EngineError(
            code="ERR_SFM_LOW_REGISTRATION",
            message=(
                f"COLMAP registered {registered_count}/{total_frames} frames "
                f"({ratio * 100:.1f}%, minimum {min_ratio * 100:.0f}% required). "
                "Scene lacked sufficient visual overlap or moved too fast."
            ),
            details={
                "registered_images": registered_count,
                "total_images": total_frames,
                "registration_ratio": round(ratio, 4),
                "min_ratio": min_ratio,
            },
        )
    return ratio


def parse_brush_progress_line(line: str, total_steps: int) -> tuple[float | None, float | None]:
    """Parse training step progress (0..100) and optional PSNR from Brush stdout."""
    pct: float | None = None
    psnr: float | None = None

    step_match = STEP_RE.search(line)
    if step_match:
        cur = int(step_match.group(1))
        denom = max(1, int(step_match.group(2)) or total_steps)
        pct = min(100.0, max(0.0, (cur / denom) * 100.0))
    else:
        refine_match = REFINE_ITER_RE.search(line)
        if refine_match and total_steps > 0:
            cur = int(refine_match.group(1))
            pct = min(100.0, max(0.0, (cur / total_steps) * 100.0))
        else:
            pct_match = PCT_RE.search(line)
            if pct_match:
                pct = min(100.0, max(0.0, float(pct_match.group(1))))

    psnr_match = PSNR_RE.search(line)
    if psnr_match:
        psnr = float(psnr_match.group(1))

    return pct, psnr
