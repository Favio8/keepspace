"""Pure deterministic reconstruction filters, quality gates, and output parsers."""

from __future__ import annotations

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
from app.engines.geometry import parse_colmap_images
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
        thumb = gray.resize((48, 48), Image.Resampling.BILINEAR)
        return _laplacian_variance(gray), np.asarray(thumb, dtype=np.int16)


def select_sharp_frames(
    candidate_paths: list[Path],
    *,
    target_frames: int,
    min_sharp_frames: int = 20,
    blur_threshold: float = 45.0,
    dedup_mad_threshold: float = 2.0,
) -> tuple[list[Path], list[tuple[Path, float]]]:
    """Score candidate frames with Laplacian variance and pick sharpest per time window."""
    with ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 2)) as pool:
        scores = list(pool.map(_score_frame, candidate_paths))
        scored = [(idx, candidate_paths[idx], score) for idx, (score, _) in enumerate(scores)]
    passing = [item for item in scored if item[2] >= blur_threshold]

    if len(passing) < min_sharp_frames:
        best_score = max((s[2] for s in scored), default=0.0)
        raise EngineError(
            code="ERR_TOO_BLURRY",
            message=(
                f"Only {len(passing)} sharp frames survived blur filtering "
                f"(minimum {min_sharp_frames} required, threshold={blur_threshold:.1f}). "
                "Please record more slowly with steady lighting."
            ),
            details={
                "sharp_frames": len(passing),
                "candidate_frames": len(candidate_paths),
                "min_required": min_sharp_frames,
                "blur_threshold": blur_threshold,
                "max_variance": round(best_score, 3),
            },
        )

    # Relax only after the strict scene-level gate. Even when there are plenty
    # of sharp frames they may all come from just one end of the pan.
    floor = min(blur_threshold, max(12.0, blur_threshold * 0.35))
    eligible = [item for item in scored if item[2] >= floor]
    dedup_min = min(target_frames, min_sharp_frames)
    if dedup_mad_threshold > 0 and len(eligible) > dedup_min:
        distinct = [eligible[0]]
        previous = scores[eligible[0][0]][1]
        for item in eligible[1:]:
            # Anchor each group at its first view, even if a later frame is
            # sharper. Otherwise a slow pan getting brighter never accumulates.
            if np.mean(np.abs(scores[item[0]][1] - previous)) >= dedup_mad_threshold:
                distinct.append(item)
                previous = scores[item[0]][1]
            elif item[2] > distinct[-1][2]:
                distinct[-1] = item
        if len(distinct) >= dedup_min:
            eligible = distinct

    # Use original timestamps, not the rank among survivors. Split crowded
    # windows evenly when another window is entirely blank or a static pause.
    desired = min(target_frames, len(eligible))
    if not desired:
        return [], []
    windows: list[list[tuple[int, Path, float]]] = [[] for _ in range(desired)]
    for item in eligible:
        windows[item[0] * desired // len(scored)].append(item)
    windows = [window for window in windows if window]
    while len(windows) < desired:
        largest = max(range(len(windows)), key=lambda i: len(windows[i]))
        window = windows[largest]
        mid = len(window) // 2
        windows[largest:largest+1] = [window[:mid], window[mid:]]

    chosen = [max(window, key=lambda item: item[2]) for window in windows]

    return [item[1] for item in chosen], [(item[1], item[2]) for item in chosen]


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


def model_quality(folder: Path, registered: int, points: int, total: int) -> float:
    """Prefer broad capture coverage at comparable counts, penalizing reprojection error."""
    if not total:
        return 0.
    names = [c.name for c in parse_colmap_images(folder)]
    ids = [int(name[6:-4]) for name in names if re.fullmatch(r"frame_\d+\.jpg", name)]
    span = (max(ids) - min(ids) + 1) / total if ids else registered / total
    errors = []
    binary = folder / "points3D.bin"
    if binary.is_file():
        with binary.open("rb") as f:
            f.seek(8)
            for _ in range(min(points, 1024)):
                row = f.read(51)
                if len(row) != 51:
                    break
                error, length = struct.unpack_from("<dQ", row, 35)
                if np.isfinite(error) and error >= 0:
                    errors.append(error)
                if length > 1_000_000:
                    break
                f.seek(length * 8, 1)
    error = float(np.median(errors)) if errors else 1.
    return (registered / total + 0.12 * min(span, 1.) + 0.04 * min(points / 10000, 1.)
            - 0.025 * min(error, 5.))


def select_and_promote_best_colmap_model(
    sparse_root: Path,
    *,
    log: Callable[[str], None] | None = None,
    usable: Callable[[int, int], bool] | None = None,
    total: int = 0,
) -> tuple[Path, int, int]:
    """Inspect all COLMAP sparse/* sub-models, pick max (registered_images, points3D), promote to sparse/0."""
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

    winner_dir, winner_reg, winner_pts = max(candidates, key=lambda item: (
        usable(item[1], item[2]) if usable else True,
        model_quality(*item, total) if total and len(candidates) > 1 else 0., item[1], item[2]))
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
