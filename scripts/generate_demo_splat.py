#!/usr/bin/env python3
"""
Generate a self-contained, standard 3D Gaussian Splatting demo model (.ply)
representing a cozy miniature dorm / study room ("KeepSpace Demo Dorm 402").

Zero third-party dependencies — uses only Python stdlib (math, random, struct, pathlib).
Produces a binary little-endian PLY with standard 3DGS vertex properties:
  x, y, z, f_dc_0, f_dc_1, f_dc_2, opacity, scale_0, scale_1, scale_2,
  rot_0, rot_1, rot_2, rot_3

Usage:
  python scripts/generate_demo_splat.py
  python scripts/generate_demo_splat.py --output samples/demo_scene/scene.ply
"""

from __future__ import annotations

import argparse
import math
import random
import struct
from pathlib import Path
from typing import Iterable

# SH degree-0 constant: 1 / (2 * sqrt(pi))
SH_C0 = 0.28209479177387814

Splat = tuple[
    float, float, float,  # x, y, z
    float, float, float,  # f_dc_0, f_dc_1, f_dc_2
    float,                # opacity (logit)
    float, float, float,  # scale_0, scale_1, scale_2 (log)
    float, float, float, float,  # rot_0..3 (w, x, y, z)
]


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _logit(alpha: float) -> float:
    a = _clamp(alpha, 1e-4, 1.0 - 1e-4)
    return math.log(a / (1.0 - a))


def _rgb_to_sh(r: float, g: float, b: float) -> tuple[float, float, float]:
    return (
        (_clamp(r, 0.0, 1.0) - 0.5) / SH_C0,
        (_clamp(g, 0.0, 1.0) - 0.5) / SH_C0,
        (_clamp(b, 0.0, 1.0) - 0.5) / SH_C0,
    )


def _normalize_quat(w: float, x: float, y: float, z: float) -> tuple[float, float, float, float]:
    n = math.sqrt(w * w + x * x + y * y + z * z)
    if n < 1e-8:
        return (1.0, 0.0, 0.0, 0.0)
    return (w / n, x / n, y / n, z / n)


def _jitter_color(
    rng: random.Random,
    rgb: tuple[float, float, float],
    amount: float = 0.035,
) -> tuple[float, float, float]:
    return (
        _clamp(rgb[0] + rng.uniform(-amount, amount), 0.0, 1.0),
        _clamp(rgb[1] + rng.uniform(-amount, amount), 0.0, 1.0),
        _clamp(rgb[2] + rng.uniform(-amount, amount), 0.0, 1.0),
    )


def make_splat(
    x: float,
    y: float,
    z: float,
    rgb: tuple[float, float, float],
    alpha: float,
    scale: tuple[float, float, float],
    rot: tuple[float, float, float, float] = (1.0, 0.0, 0.0, 0.0),
) -> Splat:
    f0, f1, f2 = _rgb_to_sh(*rgb)
    op = _logit(alpha)
    sx, sy, sz = (
        math.log(max(scale[0], 1e-4)),
        math.log(max(scale[1], 1e-4)),
        math.log(max(scale[2], 1e-4)),
    )
    rw, rx, ry, rz = _normalize_quat(*rot)
    return (x, y, z, f0, f1, f2, op, sx, sy, sz, rw, rx, ry, rz)


def add_plane_xy(
    out: list[Splat],
    rng: random.Random,
    x0: float,
    x1: float,
    y0: float,
    y1: float,
    z: float,
    nx: int,
    ny: int,
    rgb: tuple[float, float, float],
    alpha: float = 0.94,
    thickness: float = 0.012,
    jitter: float = 0.025,
    color_fn=None,
) -> None:
    dx = (x1 - x0) / max(nx, 1)
    dy = (y1 - y0) / max(ny, 1)
    sx = dx * 0.62
    sy = dy * 0.62
    for ix in range(nx):
        for iy in range(ny):
            u = (ix + 0.5) / nx
            v = (iy + 0.5) / ny
            x = x0 + (ix + 0.5) * dx + rng.uniform(-dx * 0.14, dx * 0.14)
            y = y0 + (iy + 0.5) * dy + rng.uniform(-dy * 0.14, dy * 0.14)
            zz = z + rng.uniform(-0.004, 0.004)
            base_rgb = color_fn(u, v) if color_fn else rgb
            col = _jitter_color(rng, base_rgb, jitter)
            out.append(make_splat(x, y, zz, col, alpha, (sx, sy, thickness)))


def add_plane_xz(
    out: list[Splat],
    rng: random.Random,
    x0: float,
    x1: float,
    z0: float,
    z1: float,
    y: float,
    nx: int,
    nz: int,
    rgb: tuple[float, float, float],
    alpha: float = 0.95,
    thickness: float = 0.012,
    jitter: float = 0.028,
    color_fn=None,
) -> None:
    dx = (x1 - x0) / max(nx, 1)
    dz = (z1 - z0) / max(nz, 1)
    sx = dx * 0.62
    sz = dz * 0.62
    for ix in range(nx):
        for iz in range(nz):
            u = (ix + 0.5) / nx
            v = (iz + 0.5) / nz
            x = x0 + (ix + 0.5) * dx + rng.uniform(-dx * 0.14, dx * 0.14)
            z = z0 + (iz + 0.5) * dz + rng.uniform(-dz * 0.14, dz * 0.14)
            yy = y + rng.uniform(-0.004, 0.004)
            base_rgb = color_fn(u, v) if color_fn else rgb
            col = _jitter_color(rng, base_rgb, jitter)
            out.append(make_splat(x, yy, z, col, alpha, (sx, thickness, sz)))


def add_plane_yz(
    out: list[Splat],
    rng: random.Random,
    y0: float,
    y1: float,
    z0: float,
    z1: float,
    x: float,
    ny: int,
    nz: int,
    rgb: tuple[float, float, float],
    alpha: float = 0.94,
    thickness: float = 0.012,
    jitter: float = 0.025,
    color_fn=None,
) -> None:
    dy = (y1 - y0) / max(ny, 1)
    dz = (z1 - z0) / max(nz, 1)
    sy = dy * 0.62
    sz = dz * 0.62
    for iy in range(ny):
        for iz in range(nz):
            u = (iy + 0.5) / ny
            v = (iz + 0.5) / nz
            y = y0 + (iy + 0.5) * dy + rng.uniform(-dy * 0.14, dy * 0.14)
            z = z0 + (iz + 0.5) * dz + rng.uniform(-dz * 0.14, dz * 0.14)
            xx = x + rng.uniform(-0.004, 0.004)
            base_rgb = color_fn(u, v) if color_fn else rgb
            col = _jitter_color(rng, base_rgb, jitter)
            out.append(make_splat(xx, y, z, col, alpha, (thickness, sy, sz)))


def add_box(
    out: list[Splat],
    rng: random.Random,
    x0: float,
    x1: float,
    y0: float,
    y1: float,
    z0: float,
    z1: float,
    rgb: tuple[float, float, float],
    step: float = 0.075,
    alpha: float = 0.95,
    top_rgb: tuple[float, float, float] | None = None,
) -> None:
    nx = max(2, int(round((x1 - x0) / step)))
    ny = max(2, int(round((y1 - y0) / step)))
    nz = max(2, int(round((z1 - z0) / step)))
    side_shade = (rgb[0] * 0.92, rgb[1] * 0.91, rgb[2] * 0.90)
    front_shade = (rgb[0] * 0.97, rgb[1] * 0.97, rgb[2] * 0.96)
    top_col = top_rgb or (min(1.0, rgb[0] * 1.05), min(1.0, rgb[1] * 1.04), min(1.0, rgb[2] * 1.02))

    # Top face
    add_plane_xz(out, rng, x0, x1, z0, z1, y1, nx, nz, top_col, alpha=alpha, thickness=0.01)
    # Front (+z) & Back (-z)
    add_plane_xy(out, rng, x0, x1, y0, y1, z1, nx, ny, front_shade, alpha=alpha, thickness=0.01)
    add_plane_xy(out, rng, x0, x1, y0, y1, z0, nx, ny, side_shade, alpha=alpha, thickness=0.01)
    # Right (+x) & Left (-x)
    add_plane_yz(out, rng, y0, y1, z0, z1, x1, ny, nz, side_shade, alpha=alpha, thickness=0.01)
    add_plane_yz(out, rng, y0, y1, z0, z1, x0, ny, nz, side_shade, alpha=alpha, thickness=0.01)


def add_cylinder_y(
    out: list[Splat],
    rng: random.Random,
    cx: float,
    cz: float,
    y0: float,
    y1: float,
    radius: float,
    rgb: tuple[float, float, float],
    n_theta: int = 12,
    n_y: int = 6,
    alpha: float = 0.94,
) -> None:
    dy = (y1 - y0) / max(n_y, 1)
    arc = (2.0 * math.pi * radius) / max(n_theta, 1)
    s = max(arc, dy) * 0.58
    for iy in range(n_y):
        y = y0 + (iy + 0.5) * dy
        for it in range(n_theta):
            ang = (2.0 * math.pi * it) / n_theta + rng.uniform(-0.08, 0.08)
            x = cx + math.cos(ang) * radius
            z = cz + math.sin(ang) * radius
            shade = 0.88 + 0.16 * math.cos(ang - 0.6)
            col = _jitter_color(rng, (rgb[0] * shade, rgb[1] * shade, rgb[2] * shade), 0.02)
            out.append(make_splat(x, y, z, col, alpha, (s, dy * 0.6, s)))


def add_sphere_cluster(
    out: list[Splat],
    rng: random.Random,
    cx: float,
    cy: float,
    cz: float,
    radius: float,
    count: int,
    rgb: tuple[float, float, float],
    alpha: float = 0.85,
    splat_scale: float = 0.045,
) -> None:
    for _ in range(count):
        # Fibonacci-ish random unit vector inside sphere
        u = rng.uniform(0.0, 1.0) ** (1.0 / 3.0)
        theta = rng.uniform(0.0, 2.0 * math.pi)
        phi = math.acos(rng.uniform(-1.0, 1.0))
        r = radius * u
        x = cx + r * math.sin(phi) * math.cos(theta)
        y = cy + r * math.cos(phi)
        z = cz + r * math.sin(phi) * math.sin(theta)
        col = _jitter_color(rng, rgb, 0.06)
        s = splat_scale * rng.uniform(0.75, 1.25)
        out.append(make_splat(x, y, z, col, alpha, (s, s, s)))


def build_demo_dorm_scene(seed: int = 202612) -> list[Splat]:
    """Build a warm, recognizable miniature dorm room diorama in Y-up meters."""
    rng = random.Random(seed)
    splats: list[Splat] = []

    # 1. Warm hardwood floor with subtle wood-plank striping & sunlit amber patch
    def floor_color(u: float, v: float) -> tuple[float, float, float]:
        plank = 0.035 if int(u * 14) % 2 == 0 else -0.025
        # Soft sunlit glow near window (x around -0.45, z around -0.5)
        sun_dist = math.hypot(u - 0.36, v - 0.36)
        sun_boost = max(0.0, 1.0 - sun_dist / 0.34) * 0.14
        return (
            _clamp(0.64 + plank + sun_boost, 0.0, 1.0),
            _clamp(0.49 + plank * 0.8 + sun_boost * 0.82, 0.0, 1.0),
            _clamp(0.35 + plank * 0.6 + sun_boost * 0.45, 0.0, 1.0),
        )

    add_plane_xz(
        splats, rng,
        x0=-1.65, x1=1.65, z0=-1.45, z1=1.45, y=0.0,
        nx=34, nz=30, rgb=(0.64, 0.49, 0.35), alpha=0.96, thickness=0.014,
        color_fn=floor_color,
    )

    # 2. Woven gallery rug in center of room (warm cream + terracotta border)
    def rug_color(u: float, v: float) -> tuple[float, float, float]:
        border = u < 0.10 or u > 0.90 or v < 0.12 or v > 0.88
        stripe = int(v * 9) % 2 == 0
        if border:
            return (0.76, 0.38, 0.24)
        return (0.91, 0.87, 0.79) if stripe else (0.85, 0.79, 0.69)

    add_plane_xz(
        splats, rng,
        x0=-0.85, x1=0.60, z0=-0.25, z1=0.95, y=0.018,
        nx=18, nz=15, rgb=(0.90, 0.85, 0.77), alpha=0.95, thickness=0.008,
        color_fn=rug_color,
    )

    # 3. Back Wall (z = -1.45) with sunlit golden-hour window opening painted in
    def back_wall_color(u: float, v: float) -> tuple[float, float, float]:
        # Window occupies u in [0.16, 0.48], v in [0.46, 0.88]
        in_win = 0.16 <= u <= 0.48 and 0.46 <= v <= 0.88
        if in_win:
            frame = (
                abs(u - 0.16) < 0.022 or abs(u - 0.48) < 0.022
                or abs(v - 0.46) < 0.026 or abs(v - 0.88) < 0.026
                or abs(u - 0.32) < 0.014 or abs(v - 0.67) < 0.016
            )
            if frame:
                return (0.94, 0.92, 0.88)
            # Sunset sky gradient inside window
            t = (v - 0.46) / 0.42
            return (
                0.96 - 0.32 * t,
                0.78 - 0.05 * t,
                0.55 + 0.36 * t,
            )
        # Warm paper plaster gradient
        grad = 0.95 - 0.06 * (1.0 - v)
        return (grad, grad * 0.97, grad * 0.92)

    add_plane_xy(
        splats, rng,
        x0=-1.65, x1=1.65, y0=0.0, y1=2.15, z=-1.45,
        nx=36, ny=24, rgb=(0.94, 0.91, 0.86), alpha=0.95, thickness=0.016,
        color_fn=back_wall_color,
    )

    # 4. Left Wall (x = -1.65) in warm plaster with baseboard
    def left_wall_color(u: float, v: float) -> tuple[float, float, float]:
        if u < 0.06:  # wooden baseboard
            return (0.50, 0.36, 0.25)
        grad = 0.92 - 0.05 * (1.0 - u)
        return (grad, grad * 0.96, grad * 0.91)

    add_plane_yz(
        splats, rng,
        y0=0.0, y1=2.15, z0=-1.45, z1=1.45, x=-1.65,
        ny=24, nz=30, rgb=(0.91, 0.88, 0.83), alpha=0.95, thickness=0.016,
        color_fn=left_wall_color,
    )

    # 5. Study Desk against back wall (x in [-1.15, 0.25], z in [-1.38, -0.72], top y=0.76)
    oak = (0.72, 0.53, 0.34)
    oak_dark = (0.52, 0.37, 0.23)
    # Desktop slab
    add_box(splats, rng, -1.15, 0.25, 0.71, 0.76, -1.38, -0.72, oak, step=0.065)
    # Four desk legs
    for lx in (-1.10, 0.18):
        for lz in (-1.33, -0.77):
            add_box(splats, rng, lx, lx + 0.05, 0.0, 0.71, lz, lz + 0.05, oak_dark, step=0.06)

    # 6. Desk Monitor + Laptop + Warm Amber Lamp + Coffee Mug
    # Monitor stand & screen (glowing cool code editor blue/amber)
    add_box(splats, rng, -0.58, -0.32, 0.76, 0.84, -1.24, -1.18, (0.18, 0.19, 0.22), step=0.045)
    add_box(splats, rng, -0.76, -0.14, 0.84, 1.24, -1.24, -1.20, (0.12, 0.14, 0.18), step=0.05)
    add_plane_xy(
        splats, rng,
        x0=-0.73, x1=-0.17, y0=0.87, y1=1.21, z=-1.195,
        nx=11, ny=7, rgb=(0.24, 0.52, 0.78), alpha=0.96, thickness=0.008,
        color_fn=lambda u, v: (0.88, 0.62, 0.26) if (0.15 < u < 0.45 and 0.45 < v < 0.70) else (0.18, 0.38, 0.58),
    )
    # Keyboard
    add_box(splats, rng, -0.68, -0.22, 0.76, 0.785, -1.03, -0.87, (0.24, 0.25, 0.28), step=0.045)
    # Warm Amber Desk Lamp (right corner of desk)
    add_cylinder_y(splats, rng, 0.05, -1.16, 0.76, 1.06, 0.025, (0.78, 0.58, 0.24), n_theta=8, n_y=5)
    add_cylinder_y(splats, rng, 0.05, -1.16, 1.04, 1.18, 0.095, (0.98, 0.78, 0.36), n_theta=12, n_y=4, alpha=0.92)
    # Translucent amber halo around lamp shade
    add_sphere_cluster(
        splats, rng, 0.05, 1.08, -1.16, radius=0.22, count=55,
        rgb=(0.98, 0.68, 0.22), alpha=0.22, splat_scale=0.06,
    )
    # Coffee mug on desk
    add_cylinder_y(splats, rng, -0.92, -0.90, 0.76, 0.87, 0.042, (0.88, 0.42, 0.25), n_theta=10, n_y=4)

    # 7. Desk Chair tucked in front of desk
    chair_col = (0.28, 0.34, 0.40)
    add_box(splats, rng, -0.66, -0.24, 0.42, 0.47, -0.58, -0.18, chair_col, step=0.055)
    add_box(splats, rng, -0.65, -0.25, 0.47, 0.88, -0.22, -0.17, chair_col, step=0.055)
    add_cylinder_y(splats, rng, -0.45, -0.38, 0.04, 0.42, 0.032, (0.22, 0.22, 0.24), n_theta=8, n_y=6)
    add_cylinder_y(splats, rng, -0.45, -0.38, 0.02, 0.06, 0.22, (0.20, 0.20, 0.22), n_theta=12, n_y=2)

    # 8. Cozy Single Bed on the right side (x in [0.58, 1.56], z in [-1.36, 0.78])
    # Wooden frame
    add_box(splats, rng, 0.58, 1.56, 0.08, 0.30, -1.36, 0.78, oak_dark, step=0.085)
    # Cream mattress
    add_box(splats, rng, 0.60, 1.54, 0.30, 0.46, -1.34, 0.76, (0.94, 0.92, 0.87), step=0.085)
    # Sage/Indigo folded duvet covering lower two-thirds of bed
    add_box(
        splats, rng, 0.59, 1.55, 0.34, 0.50, -0.68, 0.77,
        (0.24, 0.42, 0.46), step=0.08, top_rgb=(0.28, 0.48, 0.52),
    )
    # Warm amber throw blanket strip
    add_box(
        splats, rng, 0.59, 1.55, 0.48, 0.53, 0.22, 0.64,
        (0.84, 0.52, 0.18), step=0.075,
    )
    # Two pillows at headboard
    add_box(splats, rng, 0.68, 1.46, 0.46, 0.61, -1.30, -0.92, (0.97, 0.95, 0.91), step=0.065)
    # Wooden headboard
    add_box(splats, rng, 0.58, 1.56, 0.30, 0.96, -1.40, -1.33, oak_dark, step=0.08)

    # 9. Bookshelf along left wall (x in [-1.60, -1.26], z in [-0.25, 0.95], y in [0.0, 1.55])
    add_box(splats, rng, -1.60, -1.26, 0.0, 1.55, -0.25, 0.95, oak, step=0.11)
    # Colorful books on 3 shelves
    book_palette = [
        (0.78, 0.28, 0.24),
        (0.22, 0.46, 0.66),
        (0.84, 0.62, 0.20),
        (0.28, 0.56, 0.38),
        (0.62, 0.34, 0.52),
        (0.90, 0.84, 0.72),
    ]
    for shelf_y in (0.36, 0.78, 1.18):
        z_cursor = -0.15
        while z_cursor < 0.80:
            bw = rng.uniform(0.055, 0.095)
            bh = rng.uniform(0.18, 0.27)
            col = rng.choice(book_palette)
            add_box(
                splats, rng, -1.52, -1.24, shelf_y, shelf_y + bh,
                z_cursor, min(0.86, z_cursor + bw), col, step=0.055,
            )
            z_cursor += bw + 0.015

    # 10. Potted Monstera / Green Plant in corner near window (x = -1.35, z = -1.08)
    add_cylinder_y(splats, rng, -1.35, -1.08, 0.0, 0.32, 0.14, (0.76, 0.39, 0.24), n_theta=14, n_y=6)
    add_sphere_cluster(
        splats, rng, -1.35, 0.56, -1.08, radius=0.25, count=140,
        rgb=(0.20, 0.54, 0.28), alpha=0.92, splat_scale=0.048,
    )
    add_sphere_cluster(
        splats, rng, -1.28, 0.72, -1.02, radius=0.18, count=70,
        rgb=(0.28, 0.64, 0.34), alpha=0.90, splat_scale=0.042,
    )

    # 11. Framed Gallery Poster on Back Wall above Bed
    add_box(splats, rng, 0.72, 1.40, 1.15, 1.76, -1.44, -1.41, (0.20, 0.18, 0.16), step=0.06)
    add_plane_xy(
        splats, rng,
        x0=0.77, x1=1.35, y0=1.20, y1=1.71, z=-1.405,
        nx=10, ny=9, rgb=(0.94, 0.90, 0.82), alpha=0.96, thickness=0.008,
        color_fn=lambda u, v: (0.85, 0.47, 0.14) if math.hypot(u - 0.5, v - 0.58) < 0.22 else (
            (0.22, 0.38, 0.48) if v < 0.36 else (0.94, 0.89, 0.80)
        ),
    )

    return splats


def write_ply(path: Path, splats: Iterable[Splat]) -> int:
    items = list(splats)
    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {len(items)}\n"
        "property float x\n"
        "property float y\n"
        "property float z\n"
        "property float f_dc_0\n"
        "property float f_dc_1\n"
        "property float f_dc_2\n"
        "property float opacity\n"
        "property float scale_0\n"
        "property float scale_1\n"
        "property float scale_2\n"
        "property float rot_0\n"
        "property float rot_1\n"
        "property float rot_2\n"
        "property float rot_3\n"
        "end_header\n"
    ).encode("ascii")

    path.parent.mkdir(parents=True, exist_ok=True)
    packer = struct.Struct("<14f")
    with path.open("wb") as f:
        f.write(header)
        for s in items:
            f.write(packer.pack(*s))
    return len(items)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate KeepSpace demo 3DGS PLY model")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "samples" / "demo_scene" / "scene.ply",
        help="Destination path for generated .ply file",
    )
    parser.add_argument("--seed", type=int, default=202612, help="Deterministic PRNG seed")
    args = parser.parse_args()

    splats = build_demo_dorm_scene(seed=args.seed)
    count = write_ply(args.output, splats)
    size_kb = args.output.stat().st_size / 1024.0
    print(f"Generated {count} 3D Gaussians -> {args.output} ({size_kb:.1f} KiB)")


if __name__ == "__main__":
    main()
