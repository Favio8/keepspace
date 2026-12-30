"""Rebuild the offline study in apps/mobile/assets/example (worker venv, Python 3.11+).

Run python -B scripts/generate_mobile_example.py. The cover is a real frame
from the bundled WebGL2 viewer. Set CHROME_PATH to a Chromium executable if
needed, or pass --scene-only to regenerate just the SPZ and manifest.

Coordinates are metres, Y up. Colour is display RGB in 0..255, converted to
SH DC only at export. No photos, meshes, fonts, training data or network input.
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "apps/mobile/assets/example"
WORK = ROOT / "tmp/example-work"
sys.path.insert(0, str(ROOT / "apps/worker"))
from app.engines.spz import GaussianCloud, SH_C0, encode_spz_v3
from app.schemas import SpaceManifest

X, Y, Z = np.eye(3)
TAU = math.tau
LEFT, BACK = -1.48, -1.10
SILL, LINTEL = 0.73, 2.56
JAMB, END = -0.88, 1.55
TOP = 0.776
STOOL = np.array([-0.154, 0, 0.158])
MATTE, LEAF, GLAZE, UNLIT, LINEN, INK = range(6)
PORTRAIT = dict(position=[1.37, 1.91, 2.56], target=[-0.479, 0.985, -0.36], up=[0, 1, 0], fov=54.5)
COVER = dict(position=[1.19, 1.83, 2.52], target=[-0.30, 1.00, -0.32], up=[0, 1, 0], fov=46.5)


def rgb(value):
    if isinstance(value, str):
        return np.array(list(bytes.fromhex(value)), dtype=float)
    return np.asarray(value, dtype=float)


def length(a):
    return np.linalg.norm(a, axis=-1)


def unit(a):
    return a / np.maximum(length(a)[..., None], 1e-10)


def mix(a, b, t):
    return rgb(a) + (rgb(b) - rgb(a)) * np.asarray(t)[..., None]


def ramp(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def turn(a):
    c, s = math.cos(a), math.sin(a)
    return c * X - s * Z, s * X + c * Z


def grid(n):
    return (np.arange(n) + 0.5) / n


def panel_grid(n):
    """Concentrate narrow footprints along the silhouette, without adding points."""
    if n <= 4:
        return grid(n), np.full(n, (0.55 if n == 1 else 0.76) / n)
    w = np.ones(n)
    edge = np.array([0.18, 0.39, 0.68]) if n >= 11 else np.array([0.35, 0.71])
    w[:len(edge)] = edge
    w[-len(edge):] = edge[::-1]
    w /= w.sum()
    return np.cumsum(w) - w / 2, w


def frame_quaternion(u, v, w):
    """Right-handed column frames to WXYZ. Use the best-conditioned component."""
    a, b, c = u.T
    d, e, f = v.T
    g, h, i = w.T
    diag = np.stack([1 + a + e + i, 1 + a - e - i, 1 - a + e - i, 1 - a - e + i], axis=1)
    major = diag.argmax(axis=1)
    out = np.empty((len(a), 4))
    for j, components in enumerate((
        [diag[:, 0], f - h, g - c, b - d],
        [f - h, diag[:, 1], b + d, c + g],
        [g - c, b + d, diag[:, 2], f + h],
        [b - d, c + g, f + h, diag[:, 3]],
    )):
        keep = major == j
        out[keep] = np.stack([x[keep] for x in components], axis=1)
    return unit(out)


def timber(base, phase=0, vertical=False):
    """Long growth rings and small grain lines, in board coordinates."""
    def paint(u, v):
        if vertical:
            u, v = v, u
        vein = v * 9 + phase + 0.40 * np.sin(4 * u + phase + v * 3) + 0.14 * np.sin(9 * u + 4 * v)
        f = 1 + 0.038 * np.sin(vein * 2.5) + 0.031 * np.sin(vein * 5.2) + 0.02 * np.sin(vein * 11)
        return rgb(base) * f[:, None]
    return paint


class Study:
    """Build meshes directly as thin Gaussian patches, preserving the two local tangents."""

    def __init__(self):
        self.parts = []
        self.rng = np.random.default_rng(916)
        self.count = 0

    def add(self, p, u, v, color, *, normal=None, mat=MATTE, width=0.88, depth=None, alpha=0.997):
        # u and v are the two sample pitches. A small through-surface variance
        # seals grazing angles without inflating silhouettes like isotropic dots.
        p = np.atleast_2d(p)
        n = len(p)
        if not n:
            return
        u = np.broadcast_to(u, p.shape)
        v = np.broadcast_to(v, p.shape)
        su, sv = length(u), length(v)
        a = unit(u)
        axis = unit(np.cross(a, v))
        b = np.cross(axis, a)
        if depth is None:
            depth = np.maximum(0.00045, np.minimum(su, sv) * 0.115)
        scales = np.column_stack([su * width, sv * width, np.broadcast_to(depth, n)])
        self.parts.append((
            p, a, b, axis, scales, np.broadcast_to(rgb(color), p.shape),
            axis if normal is None else np.broadcast_to(normal, p.shape),
            np.broadcast_to(mat, n), np.broadcast_to(alpha, n),
        ))
        self.count += n

    def panel(self, center, u, v, color, step, *, normal=None, mat=MATTE, width=0.85, sharp=True):
        du, dv = np.broadcast_to(step, 2)
        nu = max(1, round(length(u) / du))
        nv = max(1, round(length(v) / dv))
        su, wu = panel_grid(nu) if sharp else (grid(nu), np.ones(nu) / nu)
        sv, wv = panel_grid(nv) if sharp else (grid(nv), np.ones(nv) / nv)
        s = np.tile(su, nv)
        t = np.repeat(sv, nu)
        p = center + (s - 0.5)[:, None] * u + (t - 0.5)[:, None] * v
        paint = color(s, t) if callable(color) else color
        self.add(p, u * np.tile(wu, nv)[:, None], v * np.repeat(wv, nu)[:, None],
                 paint, width=width, normal=normal, mat=mat)

    def box(self, center, size, color, step=0.024, *, faces="XxYyZz", yaw=0, mat=MATTE, wood=False):
        right, front = turn(yaw)
        axes = [right, Y, front]
        pitch = np.broadcast_to(step, 3)
        for face in faces:
            i = "XYZ".index(face.upper())
            out = axes[i] * (1 if face.isupper() else -1)
            j, k = ((2, 1), (0, 2), (0, 1))[i]
            paint = timber(color, center[i] * 17, size[k] > size[j]) if wood else color
            self.panel(center + out * size[i] * 0.5, axes[j] * size[j], axes[k] * size[k],
                       paint, [pitch[j], pitch[k]], normal=out, mat=mat)

    def line(self, path, radius, color, step=0.021, *, mat=MATTE, normal=Y, alpha=0.997):
        """Resample a 3D polyline into elongated, smoothly overlapping capsules."""
        pts = np.asarray(path)
        dist = np.r_[0, np.cumsum(length(np.diff(pts, axis=0)))]
        n = max(1, math.ceil(dist[-1] / step))
        # Short end caps prevent long strokes from extending past a book's
        # spine or a line of joinery. Closed rings keep their even spacing.
        intervals = np.ones(n)
        if n >= 6 and length(pts[0] - pts[-1]) > step:
            intervals[[0, -1]] = 0.24
            intervals[[1, -2]] = 0.56
        stops = np.r_[0, intervals.cumsum()] * (dist[-1] / intervals.sum())
        q = np.stack([np.interp(stops, dist, c) for c in pts.T], axis=1)
        u = np.diff(q, axis=0)
        e = np.where((abs(unit(u)[:, 1]) < 0.9)[:, None], Y, X)
        v = unit(np.cross(u, e)) * radius * 0.74
        self.add((q[:-1] + q[1:]) / 2, u, v, color, mat=mat, depth=radius * 0.65,
                 normal=normal, alpha=alpha)


    def lathe(self, center, profile, color, step=0.014, *, axis=Y, mat=MATTE):
        """Rotate a (height, radius) contour about an arbitrary axis, including rims and caps."""
        z = unit(axis)
        x = unit(np.cross(z, Z if abs(z[2]) < 0.91 else X))
        y = np.cross(z, x)
        for idx, ((h0, r0), (h1, r1)) in enumerate(zip(profile, profile[1:])):
            dh, dr = h1 - h0, r1 - r0
            rows = max(1, round(math.hypot(dh, dr) / step))
            cols = max(6, round(TAU * max(r1, r0) / step))
            s = np.tile(grid(cols), rows)
            t = np.repeat(grid(rows), cols)
            ca, sa = np.cos(TAU * s)[:, None], np.sin(TAU * s)[:, None]
            radial = x * ca + y * sa
            radius = (r0 + dr * t)[:, None]
            p = center + radial * radius + (h0 + dh * t)[:, None] * z
            du = (-x * sa + y * ca) * TAU * radius / cols
            dv = (z * dh + radial * dr) / rows
            paint = color(idx, s, t) if callable(color) else color
            self.add(p, du, dv, paint, mat=mat)

    def ball(self, center, radii, color, step=0.012, *, yaw=0, mat=MATTE):
        """Ellipsoid with latitude-dependent sample count and an optional local texture."""
        right, front = turn(yaw)
        axes = np.stack([right, Y, front]) * np.asarray(radii)[:, None]
        rows = max(5, round(math.pi * (radii[1] * 0.6 + max(radii) * 0.4) / step))
        lat = (grid(rows) - 0.5) * math.pi
        cols = np.maximum(5, np.rint(TAU * np.cos(lat) * max(radii[0], radii[2]) / step).astype(int))
        angle = np.concatenate([grid(n) for n in cols]) * TAU
        ct, st = np.cos(angle), np.sin(angle)
        cp, sp = np.cos(np.repeat(lat, cols)), np.sin(np.repeat(lat, cols))
        local = np.column_stack([cp * ct, sp, cp * st])
        du = np.column_stack([-cp * st, np.zeros_like(ct), cp * ct]) @ axes
        dv = np.column_stack([-sp * ct, cp, -sp * st]) @ axes
        paint = color(*local.T) if callable(color) else color
        self.add(center + local @ axes, du * (TAU / np.repeat(cols, cols))[:, None],
                 dv * (math.pi / rows), paint, normal=unit(np.cross(dv, du)), mat=mat)

    def export(self):
        p, u, v, axis, scales, base, normals, material, alpha = map(np.concatenate, zip(*self.parts))
        if not (120_000 <= len(p) <= 220_000):
            raise ValueError(f"Unexpected mobile sample budget: {len(p):,}")
        paint = illuminate(p, normals, base, material, scales, u, v)
        cloud = GaussianCloud(
            positions=p.astype("f4"),
            f_dc=((np.clip(paint, 0, 285) / 255 - 0.5) / SH_C0).astype("f4"),
            opacity=np.log(alpha / (1 - alpha)).astype("f4"),
            log_scales=np.log(scales).astype("f4"),
            quats_wxyz=frame_quaternion(u, v, axis).astype("f4"),
        )
        if not all(np.isfinite(a).all() for a in vars(cloud).values() if a is not None):
            raise ValueError("Non-finite Gaussian in study")
        return encode_spz_v3(cloud, compresslevel=9)

    def trim_floor(self):
        """Keep only the exposed boards and their overlap with the woven edge."""
        right, front = turn(-0.067)
        for i, part in enumerate(self.parts):
            rel = part[0] - [-0.07, 0, 0.49]
            keep = (abs(rel @ right) > 1.035) | (abs(rel @ front) > 0.79)
            self.count -= int((~keep).sum())
            self.parts[i] = tuple(a[keep] for a in part)


def ambient_occlusion(p, n, area):
    """Approximate near-field and room-scale contact shadows in a soft occupancy grid.

    Integrate Gaussian surface area instead of counting splats. A book with
    finely sampled type should cast the same soft shadow as a plain one.
    """
    shadow = np.zeros(len(p))
    for cell, strength in ((0.023, 0.82), (0.080, 0.73), (0.24, 0.46)):
        q = (p - p.min(axis=0)) / cell + 6
        size = tuple(q.max(axis=0).astype(int) + 8)
        field = np.zeros(size, dtype="f4")
        ijk = np.floor(q).astype(int)
        w = q - ijk
        for corner in np.ndindex(2, 2, 2):
            weight = np.where(corner, w, 1 - w).prod(axis=1)
            np.add.at(field, tuple((ijk + corner).T), weight * area / cell**2)
        # Three small separable filters approximate a Gaussian integral.
        np.minimum(field, 1.4, out=field)
        for axis in range(3):
            for _ in range(3):
                field = 0.5 * field + 0.25 * (np.roll(field, 1, axis) + np.roll(field, -1, axis))
        probe = q + n * 1.9
        ijk = np.floor(probe).astype(int)
        w = probe - ijk
        occ = np.zeros(len(p))
        for corner in np.ndindex(2, 2, 2):
            weight = np.where(corner, w, 1 - w).prod(axis=1)
            occ += field[tuple((ijk + corner).T)] * weight
        shadow += strength * np.maximum(occ - 0.118, 0)
    return np.exp(-shadow)


def sun_shadow(p, scales, u, v, mat):
    """Project surface patches onto the window, then filter a nearest-depth map."""
    slope, skew = 0.57, 0.745
    x, y, z = p.T
    height = y + slope * (x - LEFT)
    along = z + skew * (x - LEFT)
    feather = 0.012 + 0.012 * (x - LEFT)
    light = ramp(0, feather * 2, np.minimum(height - SILL, LINTEL - height))
    light *= ramp(0, feather * 2, np.minimum(along - JAMB, END - along))
    for j in range(1, 4):
        post = JAMB + (END - JAMB) * j / 4
        light *= 0.035 + 0.965 * ramp(0.013, feather + 0.043, abs(along - post))
    light *= 0.04 + 0.96 * ramp(0.015, feather + 0.045, abs(height - 1.79))

    spacing = 0.011
    depth = np.full((440, 440), 20, dtype="f4")
    active = (x > LEFT + 0.105) & (y > 0.03) & (mat != UNLIT) & (mat != INK)
    a = np.column_stack((height, along + 1.45))
    def project(d):
        return d[active, 1:] + d[active, :1] * [slope, skew]
    du = project(u * scales[:, :1])
    dv = project(v * scales[:, 1:2])
    q = a[active]
    for i in (-0.46, 0, 0.46):
        for j in (-0.46, 0, 0.46):
            ij = np.clip(((q + i * du + j * dv) / spacing).astype(int), 0, 439)
            np.minimum.at(depth, tuple(ij.T), x[active])
    ij = np.clip((a / spacing).astype(int), 3, 436)
    visibility = np.zeros(len(p))
    for i, j in np.ndindex(5, 5):
        hit = depth[ij[:, 0] + i - 2, ij[:, 1] + j - 2]
        visibility += ramp(0.022, 0.062, x - hit)
    return light * (1 - visibility / 25), unit(np.array([-1, slope, skew]))


def contact_shadows(p):
    """Occlusion under small feet, where the room-scale voxel grid loses detail."""
    x, y, z = p.T
    out = np.ones(len(p))
    floor = y < 0.021
    table = abs(y - TOP) < 0.001
    wall = abs(z - BACK) < 0.001

    def shade(mask, a, b, dx, dz, intensity):
        out[mask] *= 1 - intensity * np.exp(-((a[mask] / dx) ** 2 + (b[mask] / dz) ** 2))

    shade(floor, x - STOOL[0], z - STOOL[2], 0.36, 0.33, 0.24)
    for a in np.arange(4) * math.pi / 2 + 0.19:
        shade(floor, x - STOOL[0] - 0.259 * np.cos(a), z - STOOL[2] - 0.259 * np.sin(a), 0.055, 0.051, 0.64)
    shade(floor, x + 1.043, z - 0.095, 0.208, 0.211, 0.56)
    shade(floor, x + 0.11, z + 0.77, 1.55, 0.48, 0.35)
    for a in (-1.125, 0.014, 0.339):
        for b in (-0.463, -0.946):
            shade(floor, x - a, z - b, 0.072, 0.07, 0.57)
    for a, b, r in ((-0.976, -0.715, 0.14), (-0.102, -0.859, 0.062), (0.042, -0.554, 0.113),
                    (-0.414, -0.882, 0.083)):
        shade(table, x - a, z - b, r, r, 0.48)
    shade(table, x + 0.41, z + 0.529, 0.281, 0.142, 0.32)
    for h in (1.268, 1.746):
        shade(wall, x - 1.055, y - h + 0.068, 0.593, 0.092, 0.34)
    return out


def illuminate(p, n, base, mat, scales, u, v):
    y = p[:, 1]
    area = scales[:, 0] * scales[:, 1] / 0.77
    area[(mat == INK) | (mat == UNLIT)] = 0
    ao = ambient_occlusion(p, n, area)
    sunlight, direction = sun_shadow(p, scales, u, v, mat)
    # Diffuse skylight from the open window, a little amber floor bounce,
    # and the small pool of light under the enamel shade.
    window = np.array([LEFT - 0.3, 2.16, 0.36]) - p
    sky = np.maximum(0, (unit(window) * n).sum(axis=1))
    ambient = 0.639 + n[:, 1] * 0.079 + n[:, 2] * 0.045
    ambient += (0.307 * sky + 0.116) / (1 + 0.19 * length(window) ** 2)
    diff = n @ direction
    diff = np.where(mat == LEAF, 0.32 + 0.68 * abs(diff), np.maximum(0, diff))
    direct = sunlight * (0.17 + 0.83 * diff) * (diff > 0)
    lamp = np.array([-0.83, 1.17, -0.63]) - p
    glow = np.clip((unit(lamp) * n).sum(axis=1), 0.07, 1) / (1 + 16 * length(lamp) ** 2)
    glow *= ramp(-0.10, 0.11, lamp[:, 1])
    light = ambient[:, None] * np.array([1.025, 1.005, 1.01])
    light += (glow[:, None] * [0.56, 0.36, 0.119]) + (direct[:, None] * [0.86, 0.65, 0.347])
    light += (np.exp(-y * 2.8) * np.maximum(-n[:, 1], 0))[:, None] * [0.14, 0.073, 0.044]
    color = base * light * (0.11 + 0.89 * ao[:, None]) * contact_shadows(p)[:, None]
    eye = unit(np.asarray(PORTRAIT["position"]) - p)
    half = unit(unit(window) + eye)
    spec = np.maximum(0, (n * half).sum(axis=1))
    spec = np.where(mat == GLAZE, 100 * spec**34 + 20 * spec**8, 13 * spec**10)
    spec += np.where(mat == LEAF, 27 * np.maximum(0, -diff + 0.7), 0)
    color += (ao * spec)[:, None] * [1, 0.91, 0.70]
    # Linen transmits part of the light. Keep some colour in the highlights.
    cloth = mat == LINEN
    color[cloth] = mix(color[cloth], base[cloth] * [1.22, 1.145, 1.058], 0.58)
    color = np.minimum(color, 227) + 37 * (1 - np.exp(-np.maximum(0, color - 227) / 37))
    color[mat == UNLIT] = base[mat == UNLIT]
    return color


def room(s):
    # Oak boards. Staggering the end joints keeps them legible at grazing angles.
    for i in range(22):
        z = BACK + 0.085 + i * 0.17
        seams = [LEFT, -0.83 + (i * 0.55) % 1.17, 0.99 + (i * 0.55) % 1.17, 2.60]
        for a, b in zip(seams, seams[1:]):
            tone = rgb("BD8151") * s.rng.uniform(0.90, 1.085)
            grain = timber(tone, i * 13)
            def board(u, v):
                bevel = np.where((v < 0.11) | (u < 0.024), 0.78, 1.0)
                return grain(u, v) * bevel[:, None]
            s.panel([(a + b) / 2, 0, z], (b - a) * X, 0.17 * Z, board, (0.050, 0.0235), normal=Y, sharp=False)
        s.line([[LEFT, 0.001, z - 0.085], [2.60, 0.001, z - 0.085]], 0.0026, "5B341D", 0.080, mat=INK)
    s.trim_floor()
    s.panel([0.56, 3.2, 0.77], X * 4.1, Z * 3.75, "EBDBC2", 0.086)
    s.panel([0.56, 1.98, BACK], X * 4.1, Y * 2.46, "E9D1AE", 0.032)
    # Painted, vertically jointed lower panelling on both walls.
    for origin, side, out, span in (
        (np.array([LEFT, 0, BACK]), X, Z, 4.08),
        (np.array([LEFT, 0, BACK]), Z, X, 3.75),
    ):
        mid = origin + side * span / 2
        s.panel(mid + 0.39 * Y, span * side, 0.78 * Y, "65867B", (0.033, 0.055), normal=out)
        for f in np.arange(0.145, span, 0.145):
            b = origin + side * f + out * 0.006
            s.line([b, b + 0.76 * Y], 0.003, "314C45", 0.075, normal=out)
            s.line([b + side * 0.005, b + side * 0.005 + 0.76 * Y], 0.0024, "B0B699", 0.075, normal=out)
        for h, w, d, col in ((0.052, 0.10, 0.039, "354B44"), (0.111, 0.02, 0.045, "B29767"),
                             (0.735, 0.062, 0.035, "466356"), (0.777, 0.03, 0.056, "AD7646"),
                             (3.117, 0.11, 0.035, "BB9065"), (3.06, 0.021, 0.05, "765036")):
            c = mid + h * Y + d * out
            s.panel(c, span * side, w * Y, col, (0.05, 0.025), normal=out)
            s.panel(c + w / 2 * Y - d / 2 * out, span * side, d * out, col, 0.052, normal=Y)
    for a, b, y0, y1 in ((BACK, JAMB, 0.77, 3.20), (END, 2.65, 0.77, 3.20), (JAMB, END, LINTEL, 3.20)):
        s.panel([LEFT, (y0 + y1) / 2, (a + b) / 2], Y * (y1 - y0), Z * (b - a), "EDDBBC", 0.043)


def window(s):
    # A soft, receding landscape, visible through the sash. All marks are
    # generated in place, including the distant hills and the sunlit canopy.
    def distance(u, v):
        c = mix("FFFAD6", "92CFE2", ramp(0.20, 0.94, v))
        for y0, depth, col in ((0.43, 0.12, "CEDFCA"), (0.29, 0.09, "A5C7B1"), (0.20, 0.095, "8FB090")):
            hill = y0 + depth * np.sin(8 * u + y0 * 31) + 0.022 * np.sin(23 * u) + 0.009 * np.sin(u * 79)
            c = mix(c, col, ramp(hill + 0.02, hill - 0.02, v))
        return c
    s.panel([LEFT - 0.11, 1.65, 0.33], 2.95 * Z, 2.32 * Y, distance, 0.042, mat=UNLIT)
    for _ in range(270):
        z = s.rng.uniform(-0.88, 1.52)
        height = 1.48 + 0.26 * math.sin(z * 6) + 0.26 * math.cos(z * 3)
        h = s.rng.uniform(0.77, height + 0.14)
        radius = s.rng.uniform(0.02, 0.071)
        tone = mix("84AC74", "F5F8AC", s.rng.random())
        s.add([LEFT - 0.077, h, z], radius * Y, 1.2 * radius * Z, tone, mat=UNLIT, alpha=0.68)
    mid = (END + JAMB) / 2
    for j in range(5):
        z = JAMB + j * 0.25 * (END - JAMB)
        w = 0.083 if j in (0, 4) else (0.056 if j == 2 else 0.035)
        s.box([LEFT + 0.012, 1.645, z], [0.104, 1.86, w], "DFA96D",
              (0.036, 0.033, 0.018), faces="XzZ", wood=True)
        s.line([[LEFT + 0.069, 0.75, z - 0.5 * w], [LEFT + 0.069, 2.56, z - 0.5 * w]],
               0.006, "FFDE98", 0.038, mat=LINEN)
    for h, w in ((SILL, 0.077), (1.79, 0.043), (LINTEL, 0.086)):
        s.box([LEFT + 0.01, h, mid], [0.106, w, 2.5], "D59A62",
              (0.036, 0.02, 0.038), faces="XYy", wood=True)
    s.box([LEFT + 0.081, 0.793, mid], [0.218, 0.055, 2.57], "DCAB75", 0.024, wood=True)
    s.line([[LEFT + 0.154, 2.716, -1.01], [LEFT + 0.154, 2.716, 1.74]], 0.015, "71502C", 0.036)
    for edge, sign in ((JAMB, 1), (END, -1)):
        # Suspended linen, gathered into folds at waist height.
        def fabric(u, v):
            tie = np.exp(-((v - 0.395) / 0.128) ** 2)
            phase = TAU * (4.6 * u + 0.075 * np.sin(5 * v - 2 * u))
            z = edge + sign * (u * (0.36 - 0.17 * tie + 0.052 * v) - 0.145 + 0.019 * np.sin(6 * v))
            h = 0.115 + 2.57 * v + (1 - v) ** 6 * 0.022 * np.cos(phase)
            x = LEFT + 0.166 + 0.026 * (1 - 0.56 * tie) * np.sin(phase) + 0.033 * np.sin(5 * v)
            return np.column_stack((x, h, z))
        cols, rows = 37, 71
        u, v = np.tile(grid(cols), rows), np.repeat(grid(rows), cols)
        p = fabric(u, v)
        du = (fabric(u + 0.001, v) - fabric(u - 0.001, v)) / (0.002 * cols)
        dv = (fabric(u, v + 0.001) - fabric(u, v - 0.001)) / (0.002 * rows)
        tone = 0.94 + 0.12 * np.sin(TAU * (4.6 * u + 0.075 * np.sin(5 * v - 2 * u)))
        hem = (abs(v - 0.395) < 0.014) | (abs(v - 0.025) < 0.007)
        s.add(p, du, dv, np.where(hem[:, None], rgb("B27B42"), rgb("F9DFAE") * tone[:, None]),
              normal=unit(np.cross(dv, du)) * sign, mat=LINEN)
        for t in np.linspace(0.02, 0.98, 7):
            end = fabric(np.array([t]), np.array([1]))[0]
            s.line([end, [LEFT + 0.154, 2.723, end[2]]], 0.006, "BF915B", 0.018)


def carpet(s):
    # Woven flatweave, stepped lozenges and a contrasting double border.
    def kilim(u, v):
        x, z = (u - 0.5) * 2.14, (v - 0.5) * 1.65
        edge = np.minimum(1.07 - abs(x), 0.825 - abs(z))
        dx, dz = abs((x + 0.23) % 0.46 - 0.23), abs((z + 0.23) % 0.46 - 0.23)
        d = np.floor(dx * 50) + np.floor(dz * 50)
        cross = np.minimum(dx, dz)
        c = np.tile(rgb("B24A33"), (len(x), 1))
        for mask, color in (
            (d < 9, "CE6441"), ((d < 8) & (d > 5), "F1BD7D"),
            (d < 5, "315457"), (d < 2, "F0C17F"),
            ((cross < 0.019) & (d < 7), "F2C687"),
            (d > 15, "803528"), ((d > 17) & (abs(dx - dz) < 0.04), "E69856"),
            (edge < 0.161, "F1C38B"), (edge < 0.14, "813529"), (edge < 0.12, "365052"),
            ((edge < 0.115) & (edge > 0.051) & ((np.cos(x * 54) + np.cos(z * 54)) > 0.1), "EBBC73"),
            (edge < 0.037, "F1C38B"), (edge < 0.022, "A44331"),
        ):
            c[mask] = rgb(color)
        return c * s.rng.uniform(0.954, 1.047, (len(c), 1))

    center = np.array([-0.07, 0.016, 0.49])
    right, front = turn(-0.067)
    s.panel(center, 2.14 * right, 1.65 * front, kilim, 0.0143, normal=Y, width=0.84, sharp=False)
    for sign in (-1, 1):
        for inset, color in ((0.016, "F5C788"), (0.038, "492F28"), (0.133, "F0BA70"), (0.169, "862D24")):
            a = right * (1.07 - inset)
            b = front * (0.825 - inset)
            edge = center + Y * 0.0036
            s.line([edge + sign * a - b, edge + sign * a + b], 0.0032, color, 0.016, mat=INK)
            s.line([edge + sign * b - a, edge + sign * b + a], 0.0032, color, 0.016, mat=INK)
        for j in range(94):
            a = center + (j / 93 - 0.5) * 1.64 * front + right * 1.066 * sign
            s.line([a, a + sign * right * s.rng.uniform(0.035, 0.062) - 0.011 * Y
                    + s.rng.uniform(-0.01, 0.01) * front], 0.004, "F5CD94", 0.017)


def desk(s):
    # Three joined oak boards, routed front rail and a small pedestal.
    for j in range(3):
        z = -0.930 + j * 0.236
        s.panel([-0.385, TOP, z], 1.69 * X, 0.237 * Z, timber("B87542", j * 3), (0.018, 0.009), normal=Y)
        if j:
            s.line([[-1.23, TOP + 0.001, z - 0.118], [0.46, TOP + 0.001, z - 0.118]],
                   0.0016, "68361D", 0.029, mat=INK)
    s.box([-0.385, TOP - 0.027, -0.694], [1.69, 0.054, 0.708], "A05931",
          (0.016, 0.010, 0.016), faces="XxZ", wood=True)
    s.panel([-0.385, TOP - 0.054, -0.694], 1.69 * X, 0.708 * Z, "6C3A1F", 0.043)
    s.line([[-1.23, TOP - 0.005, -0.337], [0.46, TOP - 0.005, -0.337]], 0.004, "EDB56F")
    s.box([-0.617, 0.661, -0.706], [1.11, 0.116, 0.558], "743A1D", 0.024, faces="XxZy", wood=True)
    s.box([0.176, 0.423, -0.704], [0.433, 0.597, 0.586], "6E371C", 0.019, faces="XxZy", wood=True)
    for x in (-1.125, 0.014, 0.339):
        for z in (-0.463, -0.946):
            c = np.array([x, 0.008, z])
            axis = unit(Y + (0.094 if x < 0 else -0.07) * X + (-0.061 if z > -0.6 else 0.061) * Z)
            h = 0.65 if x < 0 else 0.153
            s.lathe(c, [(0, 0.02), (0.039, 0.023), (h, 0.039)], "924F2D", 0.018, axis=axis)
            s.lathe(c, [(0, 0.021), (0.042, 0.024)], "D5A653", 0.011, axis=axis, mat=GLAZE)
    for i, (x, y, w, h) in enumerate(((-0.615, 0.663, 1.085, 0.094), (0.176, 0.636, 0.403, 0.134),
                                      (0.176, 0.475, 0.403, 0.157), (0.176, 0.265, 0.403, 0.231))):
        s.box([x, y, -0.409], [w, h, 0.032], "A86537" if i % 2 else "B9733F",
              0.013, faces="ZXxYy", wood=True)
        for off in ((-0.281, 0.281) if i == 0 else (0,)):
            c = np.array([x + off, y, -0.385])
            s.lathe(c, [(-0.009, 0.019), (0.004, 0.008), (0.015, 0.017), (0.023, 0.016), (0.026, 0)],
                    "D7A455", 0.007, axis=Z, mat=GLAZE)


BOOKS = ("A6422D", "D29847", "25565C", "E5CA94", "6B7B54", "713A34", "385469", "D26E48", "F1DFC0")


def standing_books(s, x, y, z, count, scale=1.0):
    for i in range(count):
        w = s.rng.uniform(0.037, 0.066) * scale
        h = s.rng.uniform(0.197, 0.29) * scale
        d = 0.162 * scale
        c = np.array([x + w / 2, y + h / 2, z + s.rng.uniform(-0.016, 0.011)])
        color = BOOKS[(i + int(y * 9)) % len(BOOKS)]
        s.box(c, [w, h, d], color, (0.010, 0.015, 0.024), faces="Z")
        s.panel(c + h / 2 * Y - Z * 0.002, (w - 0.003) * X, (d - 0.004) * Z, "F4DDB6",
                (0.009, 0.011), normal=Y, sharp=False)
        for sign in (-1, 1):
            p = c + sign * w / 2 * X
            s.line([p + h / 2 * Y - d / 2 * Z, p + h / 2 * Y + d / 2 * Z], 0.0024, color, 0.012)
            if (sign == 1 and i == count - 1) or (sign == -1 and i == 0):
                s.panel(p, d * Z, h * Y, color, 0.017, normal=sign * X)
            else:
                # Fill the step between books with different heights, so the
                # binding never seems detached when viewed from the side.
                band = max(0.041, h - 0.171 * scale)
                s.panel(p + 0.5 * (h - band) * Y, d * Z, band * Y, color, 0.023, normal=sign * X)
                s.panel(p + 0.5 * (d - 0.045) * Z - 0.5 * band * Y, 0.046 * Z, (h - band) * Y,
                        color, 0.027, normal=sign * X)
        foil = "FFD78B" if i % 3 != 2 else "F4E4C5"
        for level in ([0.11, 0.16, 0.81, 0.88] if i % 2 else [0.12, 0.76]):
            a = c + Y * h * (level - 0.5) + Z * (d / 2 + 0.002)
            s.line([a - w * 0.4 * X, a + w * 0.4 * X], 0.0020, foil, 0.006, normal=Z, mat=INK)
        if i % 3:
            a = c + Y * (0.111 * h) + Z * (d / 2 + 0.003)
            s.panel(a, 0.53 * w * X, 0.17 * h * Y, foil if i % 3 == 1 else "523027", 0.008, mat=INK)
        x += w + 0.003


def stack(s, center, count, scale=1.0):
    p = np.asarray(center, dtype=float)
    for j in range(count):
        w = (0.284 - j * 0.012) * scale
        d, h = w * 0.71, s.rng.uniform(0.03, 0.046) * scale
        angle = s.rng.uniform(-0.19, 0.19)
        right, front = turn(angle)
        color = BOOKS[(j * 3 + 2) % len(BOOKS)]
        s.box(p + h / 2 * Y, [w - 0.012, h, d - 0.009], "E5CE9F", 0.015, faces="ZXx", yaw=angle)
        for dy in (0, h):
            s.panel(p + dy * Y, w * right, d * front, color, 0.02, normal=Y)
            s.line([p + dy * Y + d / 2 * front - w / 2 * right, p + dy * Y + d / 2 * front + w / 2 * right],
                   0.004, color, 0.016)
        s.panel(p + h / 2 * Y - right * w / 2, d * front, h * Y, color, 0.016)
        p += (h + 0.005) * Y


def print_and_frame(s):
    # An original reduction-print landscape: a vermilion sun over layers of
    # blue-green hills. The cut-paper shapes live on a physical sheet in a mat.
    def landscape(u, v):
        paper = mix("FFD694", "F8E6BB", v)
        sun = np.hypot((u - 0.616) * 0.82, v - 0.665)
        paper[sun < 0.202] = rgb("E44B24")
        for height, peak, col in ((0.355, 0.55, "D69A61"), (0.305, 0.68, "84978B"),
                                  (0.22, 0.44, "3D7471"), (0.115, 0.28, "21464D")):
            ridge = height + 0.34 * abs(np.cos(3.55 * u + peak * 8)) ** 3
            ridge += 0.029 * np.sin(17 * u + 23 * peak) + 0.012 * np.sin(51 * u + 13 * peak)
            paper[v < ridge] = rgb(col)
        paper[v < 0.192] = rgb("EFC079")
        paper[v < 0.165] = rgb("7EAF9B")
        for i in range(5):
            y = 0.025 + i * 0.033
            x = 0.62 + 0.06 * np.sin(168 * y)
            paper[(abs(v - y) < 0.008) & (abs(u - x) < 0.06 + y * 0.35)] = rgb("FFE3A4")
        paper[v < 0.125 * np.cos(3.9 * u + 0.1) + 0.032 * np.sin(13 * u)] = rgb("173E41")
        return paper

    c = np.array([-0.397, 1.747, BACK + 0.05])
    w, h = 0.808, 0.981
    s.panel(c + 0.009 * Z, 0.675 * X, 0.817 * Y, landscape, 0.0074, sharp=False)
    for sign in (-1, 1):
        s.panel(c + sign * X * 0.369, 0.076 * X, h * Y, "F5E2BB", (0.012, 0.018))
        s.panel(c + sign * Y * 0.45, 0.67 * X, 0.093 * Y, "F5E2BB", (0.018, 0.012))
        s.box(c + X * (w / 2 * sign), [0.037, h + 0.039, 0.071], "693C23",
              (0.010, 0.023, 0.019), faces="ZXx", wood=True)
        s.box(c + Y * (h / 2 * sign), [w, 0.037, 0.071], "724026",
              (0.022, 0.010, 0.019), faces="ZYy", wood=True)
        a = c + sign * X * (w / 2 - 0.024) + Z * 0.023
        s.line([a - h * Y / 2, a + h * Y / 2], 0.004, "DCAB61", normal=Z)
    for dx, dy, size in ((-0.16, 0.21, 0.037), (-0.092, 0.252, 0.022), (-0.202, 0.259, 0.017)):
        p = c + dx * X + dy * Y + 0.014 * Z
        s.line([p - size * X, p - size * 0.41 * X - 0.003 * Y, p - size * 0.39 * Y,
                p + size * 0.5 * X, p + size * X + 0.003 * Y], 0.0032, "283942", 0.006, mat=INK)
    for i, (dx, dy, angle) in enumerate(((0.212, 1.532, -0.116), (0.345, 1.483, 0.094),
                                        (0.266, 1.280, -0.055))):
        a = np.array([dx, dy, BACK + 0.018 + 0.004 * i])
        u, v = math.cos(angle) * X + math.sin(angle) * Y, math.cos(angle) * Y - math.sin(angle) * X
        s.panel(a, 0.124 * u, 0.157 * v, "F6EACC", 0.012)
        s.panel(a + 0.009 * v + 0.003 * Z, 0.103 * u, 0.105 * v,
                landscape if i == 0 else ("56888A" if i == 1 else "CA7446"), 0.006)
        s.panel(a + 0.08 * v + 0.007 * Z, 0.057 * u, 0.021 * v, "D3AC6F", 0.009)


def shelves(s):
    # Compact sideboard with reeded door fronts and two floating shelves.
    s.box([1.091, 0.418, -0.854], [1.083, 0.696, 0.434], "744425", 0.028, faces="XxZ", wood=True)
    s.box([1.091, 0.788, -0.854], [1.138, 0.053, 0.478], "AC6E3F", 0.021, faces="XxYyZ", wood=True)
    for a in (0.635, 1.55):
        for z in (-1.019, -0.723):
            s.box([a, 0.048, z], [0.052, 0.096, 0.052], "4B291C", 0.024)
    for a in (0.832, 1.35):
        s.box([a, 0.421, -0.623], [0.50, 0.632, 0.032], "A56133", 0.022, faces="ZXxY", wood=True)
        s.panel([a, 0.421, -0.601], 0.42 * X, 0.557 * Y, "713C21", 0.021)
        for x in np.linspace(a - 0.20, a + 0.20, 23):
            s.line([[x, 0.145, -0.591], [x, 0.692, -0.591]], 0.007, "CE9557", 0.024, normal=Z)
        s.ball([a + (0.19 if a < 1.09 else -0.19), 0.44, -0.575], (0.019, 0.014, 0.015), "EAC16B", 0.008, mat=GLAZE)
    for y in (1.268, 1.746):
        s.box([1.055, y, -0.918], [1.20, 0.047, 0.327], "AD6F42", 0.022, faces="ZXxYy", wood=True)
        for x in (0.594, 1.49):
            s.box([x, y - 0.136, -1.07], [0.036, 0.232, 0.039], "613C21", 0.012, faces="XxZ")
            s.box([x, y - 0.044, -0.925], [0.036, 0.042, 0.272], "714424", 0.012, faces="XxZy")
            s.line([[x, y - 0.217, -1.06], [x, y - 0.048, -0.813]], 0.015, "7B4B28", 0.013)
    standing_books(s, 0.581, 0.815, -0.774, 9, 1.14)
    stack(s, [1.307, 0.817, -0.821], 4, 1.13)
    standing_books(s, 0.735, 1.293, -0.9, 9)
    stack(s, [1.395, 1.293, -0.91], 3)
    standing_books(s, 1.149, 1.771, -0.90, 7)
    # Little brass clock on the top shelf.
    c = np.array([0.953, 1.934, -0.91])
    s.lathe(c, [(-0.055, 0), (-0.05, 0.125), (0.053, 0.125), (0.056, 0.11)],
            "A96A31", 0.015, axis=Z, mat=GLAZE)
    s.lathe(c, [(0.052, 0.110), (0.052, 0)], "F1DCAF", 0.013, axis=Z)
    for a in np.arange(12) * TAU / 12:
        v = np.cos(a) * X + np.sin(a) * Y
        s.line([c + v * 0.086 + Z * 0.057, c + v * 0.099 + Z * 0.057], 0.0034, "4E3728", 0.008, normal=Z)
    for v in (-0.078 * X - 0.025 * Y, 0.052 * X - 0.020 * Y):
        s.line([c + Z * 0.061, c + v + Z * 0.061], 0.005, "292E29", 0.012, normal=Z)
    for sign in (-1, 1):
        s.line([c + sign * 0.091 * X - 0.16 * Y, c + sign * 0.052 * X - 0.087 * Y], 0.011, "674322")


def reading_lamp(s):
    # Twin swing arms, brass rivets, enamel bell and warm inner reflector.
    base = np.array([-0.976, TOP, -0.715])
    pivot = base + Y * 0.104
    elbow = pivot + Y * 0.268 - X * 0.116 - Z * 0.052
    head = elbow + X * 0.317 + Y * 0.186 + Z * 0.055
    enamel, brass, dark = "B7341B", "DCAA59", "442A1B"
    s.lathe(base, [(0, 0.101), (0.014, 0.112), (0.026, 0.105), (0.043, 0.057),
                   (0.044, 0.021), (0.078, 0.021)], enamel, 0.008, mat=GLAZE)
    s.lathe(base, [(0.066, 0.024), (0.106, 0.024)], brass, 0.009, mat=GLAZE)
    for a, b in ((pivot, elbow), (elbow, head)):
        cross = unit(np.cross(b - a, Z)) * 0.014
        for sign in (-1, 1):
            p = a + sign * cross
            q = b + sign * cross
            s.line([p, q], 0.009, dark, 0.013)
            s.line([p + 0.005 * Z, q + 0.005 * Z], 0.0032, brass, 0.013, normal=Z)
    for p in (pivot, elbow, head):
        s.lathe(p, [(-0.018, 0.024), (0.018, 0.024), (0.018, 0.011)], enamel, 0.008, axis=Z, mat=GLAZE)
        s.ball(p + Z * 0.018, (0.011, 0.011, 0.006), brass, 0.005, mat=GLAZE)
    direction = unit(np.array([0.514, -0.92, 0.242]))
    s.lathe(head, [(0.008, 0.026), (0.070, 0.032), (0.076, 0.045)], brass, 0.007, axis=direction, mat=GLAZE)
    s.lathe(head, [(0.055, 0.03), (0.073, 0.066), (0.106, 0.092), (0.18, 0.131),
                   (0.193, 0.144), (0.201, 0.144), (0.201, 0.133)], enamel, 0.009, axis=direction, mat=GLAZE)
    s.lathe(head, [(0.201, 0.132), (0.13, 0.072), (0.13, 0)],
            "FFDE92", 0.01, axis=direction, mat=UNLIT)
    s.ball(head + direction * 0.181, (0.05, 0.05, 0.05), "FFFFDA", 0.009, mat=UNLIT)


def notebook(s):
    # The facing pages arch slightly towards a sewn binding. A ribbon runs
    # past the front edge, alongside a leaf study and short lines of script.
    c = np.array([-0.406, TOP + 0.007, -0.533])
    right, front = turn(-0.121)
    s.box(c, [0.426, 0.012, 0.278], "21433B", 0.016, yaw=-0.121, faces="YXxZz")
    for sign in (-1, 1):
        s.box(c + sign * 0.103 * right + 0.014 * Y, [0.201, 0.021, 0.264],
              "D5B276", 0.014, faces="XxZz", yaw=-0.121)
        def page(u, v):
            return c + (sign * u * 0.202)[..., None] * right + ((v - 0.5) * 0.263)[..., None] * front + (
                0.021 + 0.016 * np.sin(np.pi * (0.953 * u + 0.032)) ** 0.72)[..., None] * Y
        u = np.tile(grid(33), 39)
        v = np.repeat(grid(39), 33)
        du = (page(u + 0.001, v) - page(u - 0.001, v)) / 0.066
        s.add(page(u, v), du, 0.00674 * front, mix("E7CC97", "FFF3CB", ramp(0, 0.19, u)), normal=Y)
        for j in range(9 if sign < 0 else 3):
            begin = 0.097
            v0 = 0.153 + j * 0.081 if sign < 0 else 0.71 + j * 0.079
            for _ in range(4):
                end = begin + s.rng.uniform(0.10, 0.192)
                f = np.linspace(begin, end, 11)
                seg = page(f, v0 + s.rng.uniform(-0.013, 0.013, 11))
                s.line(seg + 0.0025 * Y, 0.0013, "8D6240" if j else "54463A", 0.005, mat=INK)
                begin = end + 0.046
        if sign > 0:
            for dx, dy in ((0.27, 0.32), (0.604, 0.17), (0.758, 0.395)):
                f = np.linspace(0, 1, 22)
                line = page(0.4 + (dx - 0.4) * f + 0.06 * np.sin(f * math.pi), 0.62 + (dy - 0.62) * f)
                s.line(line + Y * 0.003, 0.0019, "5E7537", 0.005, mat=INK)
                for a in np.arange(5) * TAU / 5:
                    p = line[-1] + 0.009 * (math.cos(a) * right + math.sin(a) * front) + Y * 0.004
                    s.add(p, 0.005 * right, 0.005 * front, "D35B29", mat=INK, normal=Y)
    s.line([c + 0.027 * Y + 0.042 * front, c + 0.023 * Y + 0.133 * front, c - 0.001 * Y + 0.173 * front,
            c - 0.065 * Y + 0.196 * front], 0.004, "B92419", 0.006, mat=INK)
    p = c + 0.019 * Y + 0.269 * right + 0.006 * front
    d = unit(front - 0.272 * right)
    s.lathe(p, [(-0.085, 0.006), (0.048, 0.006), (0.062, 0.001)], "173843", 0.004, axis=d, mat=GLAZE)
    s.lathe(p, [(-0.063, 0.007), (-0.058, 0.007)], "F7B55D", 0.004, axis=d, mat=GLAZE)


def tabletop(s):
    reading_lamp(s)
    notebook(s)
    stack(s, [-0.767, TOP + 0.003, -0.909], 3, 0.86)
    standing_books(s, 0.044, TOP, -0.898, 6, 0.97)
    # Speckled turquoise mug and coffee on a cork coaster.
    a = np.array([0.042, TOP + 0.003, -0.554])
    s.lathe(a, [(0, 0.085), (0.008, 0.086), (0.008, 0)], "824526", 0.011)
    s.lathe(a, [(0.008, 0.043), (0.014, 0.05), (0.099, 0.059), (0.112, 0.058)],
            "196766", 0.006, mat=GLAZE)
    s.lathe(a, [(0.111, 0.059), (0.115, 0.056), (0.112, 0.051), (0.085, 0.05)], "F9D79E", 0.006)
    s.lathe(a, [(0.096, 0.051), (0.096, 0)], "482010", 0.006, mat=GLAZE)
    t = np.linspace(-1.67, 1.70, 28)
    handle = a + (0.054 + 0.031 * np.cos(t))[:, None] * X + (0.065 + 0.033 * np.sin(t))[:, None] * Y
    s.line(handle, 0.010, "348477", 0.005)
    c = np.array([-0.102, TOP, -0.859])
    s.lathe(c, [(0, 0.043), (0.111, 0.042), (0.115, 0.039), (0.11, 0.034), (0.062, 0.032)],
            "BC6532", 0.009, mat=GLAZE)
    for i in range(7):
        theta = i * TAU / 7
        d = unit(Y + (X * np.cos(theta) + Z * np.sin(theta)) * (0.2 + 0.08 * (i % 3)))
        h = s.rng.uniform(0.177, 0.234)
        s.line([c + 0.036 * d, c + h * d], 0.005, BOOKS[i], 0.013)
        s.line([c + h * d, c + (h + 0.011) * d], 0.0034, "F9C174", 0.004)


def footstool(s):
    # Turned oak legs, a brass stretcher and a piped velvet cushion.
    for theta in np.arange(4) * math.pi / 2 + 0.19:
        radial = X * math.cos(theta) + Z * math.sin(theta)
        leg = STOOL + radial * 0.259 + Y * 0.014
        axis = unit(Y - radial * 0.163)
        s.lathe(leg, [(0, 0.018), (0.062, 0.022), (0.295, 0.031), (0.307, 0.039), (0.349, 0.039)],
                "854329", 0.014, axis=axis)
        s.lathe(leg, [(0, 0.019), (0.039, 0.022)], "C18C4C", 0.009, axis=axis, mat=GLAZE)
    t = np.linspace(0, TAU, 128)
    for h, r, thick, col in ((0.151, 0.231, 0.013, "9D6541"), (0.339, 0.282, 0.008, "D09E52"),
                             (0.378, 0.320, 0.004, "E4C47B"), (0.441, 0.314, 0.0035, "F7D495")):
        ring = STOOL + r * np.cos(t)[:, None] * X + r * np.sin(t)[:, None] * Z + h * Y
        s.line(ring, thick, col, 0.013)
    s.lathe(STOOL, [(0.319, 0), (0.319, 0.271), (0.327, 0.282), (0.37, 0.289)], "84452B", 0.022)

    def velvet(i, u, v):
        warp = 1 + 0.028 * np.sin(u * TAU * 64)
        band = 0.043 * np.cos(13 * u * TAU + v) if i < 3 else 0
        return rgb("286965") * (warp + band + 0.086 * i)[:, None]
    s.lathe(STOOL, [(0.354, 0.27), (0.365, 0.307), (0.383, 0.316), (0.424, 0.315),
                    (0.449, 0.306), (0.466, 0.269), (0.472, 0.196), (0.475, 0)], velvet, 0.012)
    for theta in grid(96) * TAU:
        along = np.cos(theta) * X + np.sin(theta) * Z
        center = STOOL + along * 0.317 + 0.432 * Y
        s.add(center, np.cross(along, Y) * 0.004, Y * 0.0012, "E3D29E", normal=along, mat=INK)


def tabby(s):
    # The cat has its own local frame, so the bent tail, ear folds, paws and
    # markings stay registered as the viewer orbits around the stool.
    yaw = 0.53
    right, front = turn(yaw)

    def at(x, y, z):
        return STOOL + x * right + y * Y + z * front

    def fur(x, y, z):
        c = mix("E98736", "F1AF5D", 0.5 + 0.5 * z)
        d = x + 0.153 * (y - 0.4) ** 2 + 0.049 * np.sin(4 * z)
        taper = 0.055 + 0.041 * y
        for a in (-0.71, -0.38, -0.082, 0.251, 0.56, 0.80):
            mask = ramp(taper, taper - 0.032, np.abs(d - a)) * ramp(-0.16, 0.44, y)
            c = mix(c, "AD451B", mask)
        return mix(c, "FFE4AE", ramp(-0.31, -0.63, y))

    s.ball(at(0.036, 0.555, -0.051), [0.222, 0.127, 0.16], fur, 0.0072, yaw=yaw)
    for i, x in enumerate((-0.174, -0.082)):
        p = at(x, 0.493, 0.154 - i * 0.004)
        s.ball(p, [0.043, 0.027, 0.062], "FFE3B6", 0.006, yaw=yaw)
        for dx in (-0.012, 0.01):
            q = p + dx * right + 0.052 * front
            s.line([q, q + 0.013 * Y - 0.007 * front], 0.0013, "C69368", 0.004, normal=front)

    # A ringed tail curls in front of the hind legs, ending in a creamy tip.
    def tail(t):
        a = -0.295 + t * 2.028
        return (STOOL + (0.231 * np.cos(a) + 0.009)[:, None] * right +
                (0.192 * np.sin(a) + 0.004)[:, None] * front + (0.505 + 0.079 * (1 - t) ** 5)[:, None] * Y)

    t, a = np.tile(grid(77), 24), np.repeat(grid(24) * TAU, 77)
    p = tail(t)
    d = unit(tail(t + 0.0005) - tail(t - 0.0005))
    across = unit(np.cross(Y, d))
    up = np.cross(d, across)
    n = np.cos(a)[:, None] * across + np.sin(a)[:, None] * up
    r = (0.051 - 0.017 * t) * (1 - 0.68 * ramp(0.944, 1.016, t))
    stripes = mix("E8903E", "B55425", ramp(0.04, 0.43, np.sin(t * TAU * 5.2)))
    s.add(p + n * r[:, None], d * 0.0064, np.cross(n, d) * (TAU * r / 24)[:, None],
          mix(stripes, "FFE2AF", ramp(0.80, 0.83, t)), normal=n)

    head = at(-0.123, 0.579, 0.098)
    def face(x, y, z):
        base = mix("E77F2D", "F6A146", 0.65 + 0.31 * y)
        for sign in (-1, 1):
            blaze = abs(x - (0.24 + 0.15 * y) * sign) < 0.116 * (0.41 + y)
            base[blaze & (y > 0.33)] = rgb("AB481C")
        base[(abs(x) < 0.083 * (0.76 + y)) & (y > 0.211)] = rgb("A2481B")
        base[(abs(x) > 0.68) & (abs(y - 0.19 * abs(x) + 0.12) < 0.072)] = rgb("B65020")
        return mix(base, "FFEBBE", ramp(0.09, 0.01, y + 0.73 * abs(x)))

    s.ball(head, (0.114, 0.094, 0.097), face, 0.0048, yaw=yaw)
    for sign in (-1, 1):
        # Small swept triangular ears with a salmon inner fold.
        u, v = np.tile(grid(17) * 2 - 1, 18), np.repeat(grid(18), 17)
        for side in (1, -1):
            x = (0.067 + v * 0.033) * sign + (1 - v) * u * 0.045
            y = 0.048 + 0.088 * v
            z = 0.002 + side * (1 - v) * 0.038 * (1 - u**2) - 0.026 * v
            col = np.tile(rgb("DB722E"), (len(x), 1))
            if side > 0:
                col[(abs(u) < 0.625) & (v > 0.135) & (v < 0.803)] = rgb("F29871")
            pos = head + x[:, None] * right + y[:, None] * Y + z[:, None] * front
            s.add(pos, right * (0.006 * (1.06 - v))[:, None], Y * 0.0064, col,
                  normal=unit(side * front + Y * 0.28))
        cheek = head + sign * right * 0.022 - Y * 0.027 + front * 0.084
        s.ball(cheek, [0.033, 0.024, 0.021], "FFF0D1", 0.004, yaw=yaw)
        # Curved closed eyelids. Conform the lines to the ellipsoidal face.
        t = np.linspace(-1, 1, 19)
        x = sign * (0.045 + 0.021 * t)
        y = 0.003 + 0.012 * t**2 + 0.002 * t
        z = 0.097 * np.sqrt(1 - (x / 0.114) ** 2 - (y / 0.094) ** 2) + 0.003
        s.line(head + x[:, None] * right + y[:, None] * Y + z[:, None] * front, 0.0034,
               "442417", 0.0035, normal=front, mat=INK)
        for j in range(3):
            a = cheek + 0.018 * front + right * 0.019 * sign - Y * (0.005 * j)
            s.line([a, a + sign * right * 0.056 + (0.013 - j * 0.007) * Y,
                    a + sign * right * 0.097 + (0.010 - j * 0.015) * Y],
                   0.00085, "FFE6BE", 0.008, normal=front, mat=INK)
    s.ball(head + 0.107 * front - 0.014 * Y, (0.011, 0.0063, 0.005), "9A4133", 0.0025, yaw=yaw)


def blade(s, root, tip, breadth, bow, hue, roll=0, step=0.012, *, lobed=False, hanging=False):
    """Bent, folded and tapered leaf with a pale midrib and secondary veins."""
    delta = tip - root
    side = unit(np.cross(delta, Z + 0.33 * X if hanging else Y))
    along = unit(delta)
    side = math.cos(roll) * side + math.sin(roll) * np.cross(along, side)
    normal = unit(np.cross(side, along))
    bend = unit(bow + 0.001 * Y)

    def surface(t, w):
        shape = np.sin(t * math.pi) ** 0.72 * (1.16 - 0.32 * t)
        arch = 4 * t * (1 - t)
        offset = side * w[:, None] + normal * (0.25 * abs(w) - 0.23 * w**2)[:, None]
        offset += bend * (0.12 * abs(w) * np.sin(17 * t))[:, None]
        return root + t[:, None] * delta + arch[:, None] * bow + (breadth * shape)[:, None] * offset

    rows = max(8, round((length(delta) + length(bow) * 1.46) / step))
    cols = max(6, round(2 * breadth / step))
    t = np.repeat(grid(rows), cols)
    w = np.tile(grid(cols) * 2 - 1, rows)
    vein = (6.0 * t - 1.28 * abs(w) + 0.29 * w) % 1
    keep = np.ones(len(w), dtype=bool)
    if lobed:
        keep &= (abs(w) < 0.40 + 0.35 * np.cos(22 * t) ** 2) | (vein > 0.17)
    t, w, vein = t[keep], w[keep], vein[keep]
    p = surface(t, w)
    u = (surface(t + 0.001, w) - surface(t - 0.001, w)) / (0.002 * rows)
    v = (surface(t, w + 0.001) - surface(t, w - 0.001)) / (0.001 * cols)
    tint = 0.17 + 0.38 * t + hue + 0.14 * (w > 0) - 0.17 * w ** 2
    tint += 0.095 * (vein > 0.86)
    color = mix("0E4434", "ABC959", np.clip(tint, 0, 1))
    s.add(p, v, u, color, normal=unit(np.cross(v, u)), mat=LEAF)
    mid = np.linspace(0, 0.96, 18)
    spine = surface(mid, np.zeros_like(mid))
    s.line(spine + 0.001 * normal, 0.0018 if lobed else 0.00095,
           "BCCA6A", step * 1.33, normal=normal, mat=LEAF)
    if lobed:
        for sign in (-1, 1):
            for j in range(4):
                f = np.linspace(0, 1, 11)
                q = surface(0.116 + 0.162 * j + 0.145 * f, sign * 0.71 * f)
                s.line(q + 0.0014 * normal, 0.0012, "97B45D", 0.009,
                       normal=normal, mat=LEAF, alpha=0.68)


def garden(s):
    # Two-tone wheel-thrown stoneware with a band of hand-painted arches.
    p = np.array([-1.043, 0, 0.095])
    def pottery(i, u, v):
        if i != 2:
            return ("763721", "CE6334", "FFF1C9", "BD542D", "E28349", "87341D")[i]
        motif = 0.37 + 0.36 * abs(np.sin(12 * math.pi * u))
        return mix("CC6734", "F9C582", ramp(motif, motif + 0.07, v))
    s.lathe(p, [(0, 0.127), (0.038, 0.137), (0.14, 0.171), (0.293, 0.19),
                (0.302, 0.207), (0.342, 0.201), (0.344, 0.179)], pottery, 0.013)
    s.lathe(p, [(0.329, 0.185), (0.329, 0)], "492F1A", 0.022)
    for j in range(17):
        a = j * 2.399 + 0.27
        out = X * np.cos(a) + Z * np.sin(a)
        fraction = j / 16
        source = p + Y * 0.322 + out * (0.023 + 0.053 * (j % 3) / 2)
        base = p + Y * (0.578 + 0.60 * fraction) + out * (0.18 - 0.118 * fraction)
        mid = (source + base) / 2 - out * (0.03 + 0.041 * fraction)
        t = np.linspace(0, 1, 20)[:, None]
        stem = source * (1 - t) ** 2 + mid * 2 * t * (1 - t) + base * t**2
        s.line(stem, s.rng.uniform(0.0045, 0.007), "53673D", 0.021)
        tip = base + s.rng.uniform(0.234, 0.35) * (1 - 0.31 * fraction) * out
        tip += Y * (-0.134 + 0.423 * fraction + s.rng.uniform(-0.093, 0.081))
        bend = Y * (0.17 - fraction * 0.093) + s.rng.uniform(-0.03, 0.03) * X
        blade(s, base, tip, s.rng.uniform(0.075, 0.112), bend,
              s.rng.uniform(-0.24, 0.27), s.rng.uniform(-0.87, 0.87), 0.011, lobed=True)

    # Pothos. Each trailing leaf has a short stem connecting it to its runner.
    pot = np.array([0.627, 1.771, -0.902])
    s.lathe(pot, [(0, 0.070), (0.024, 0.087), (0.136, 0.104), (0.157, 0.103),
                  (0.161, 0.088), (0.146, 0.087)], "DAAA69", 0.012, mat=GLAZE)
    s.lathe(pot, [(0.146, 0.09), (0.146, 0)], "3D3318", 0.016)
    for j in range(10):
        a = j * 2.399
        d = X * np.cos(a) + Z * np.sin(a)
        base = pot + 0.157 * Y + 0.023 * d
        end = base + 0.219 * d + s.rng.uniform(-0.024, 0.174) * Y
        blade(s, base, end, 0.046, Y * 0.078, s.rng.uniform(-0.13, 0.21), roll=0.26, step=0.014)
    for j, drop in enumerate((0.47, 0.373, 0.241)):
        start = pot + Y * 0.17
        out = pot + (0.121 * j - 0.111) * X + Z * (0.175 + 0.013 * j) + 0.157 * Y
        t = np.linspace(0, 1, 26)[:, None]
        path = out - Y * drop * t + 0.027 * X * np.sin(9 * t + j) + Z * 0.016 * np.sin(8 * t)
        crest = start + (path[0] - start) * t + Y * 0.203 * t * (1 - t)
        s.line(np.vstack((crest[:-1], path)), 0.003, "4C7227", 0.016)
        for k, i in enumerate(range(0, 25, 3 + j)):
            side = -1 if k % 2 else 1
            b = path[i]
            q = b + X * side * s.rng.uniform(0.031, 0.083) - Y * s.rng.uniform(0.072, 0.12) + Z * 0.037
            blade(s, b, q, 0.041, Z * 0.019, s.rng.uniform(-0.07, 0.38),
                  roll=s.rng.uniform(-0.4, 0.44), step=0.011, hanging=True)


def flowers(s):
    # Three cosmos, echoed in the ink sketch in the open notebook.
    c = np.array([-0.414, TOP + 0.002, -0.882])
    s.lathe(c, [(0, 0.047), (0.016, 0.055), (0.096, 0.06), (0.128, 0.043),
                (0.154, 0.022), (0.182, 0.022), (0.184, 0.017)], "82ABA0", 0.007, mat=GLAZE)
    s.lathe(c, [(0.024, 0.057), (0.03, 0.057), (0.032, 0.056)], "EBCD91", 0.007)
    s.lathe(c, [(0.174, 0.024), (0.184, 0.024), (0.184, 0.018)], "ECC680", 0.005, mat=GLAZE)
    for i, (dx, h, dz, petals) in enumerate(((-0.081, 0.345, 0.014, "FFD873"),
                                             (0.025, 0.411, -0.014, "FFF3D0"),
                                             (0.112, 0.323, 0.094, "E66B34"))):
        head = c + X * dx + Y * h + Z * dz
        stem = c + 0.155 * Y
        t = np.linspace(0, 1, 26)[:, None]
        path = stem + (head - stem) * t + Y * 0.151 * t * (1 - t)
        s.line(path, 0.0024, "557138", 0.009)
        for j, sign in enumerate((-1, 1)):
            a = path[4 + 6 * j]
            blade(s, a, a + X * sign * 0.066 + Y * 0.048 + Z * 0.012, 0.017,
                  0.025 * Y, 0.05, 0.59, 0.006)
        normal = unit(np.array([0.22 + dx * 4, 0.54 + i * 0.105, 1]))
        u = unit(np.cross(Y, normal))
        v = np.cross(normal, u)
        for angle in grid(8) * TAU + i * 0.76:
            out = np.cos(angle) * u + np.sin(angle) * v
            side = np.cross(normal, out)
            for d, width in ((0.014, 0.006), (0.023, 0.008), (0.033, 0.009), (0.038, 0.0072)):
                point = head + out * d + normal * (0.012 * (d / 0.038) ** 2)
                s.add(point, 0.0058 * (out + normal * d * 8), side * width, petals, normal=normal)
        s.ball(head + normal * 0.006, [0.012, 0.012, 0.012], "DE8326", 0.0038)


def viewer_frame(model, manifest, camera, destination, width=1440, height=1080, *, phone=False):
    """Use a fresh, offline Chromium profile and the real mobile bridge, with no server."""
    from http.client import HTTPConnection
    from websockets.sync.client import connect

    options = [os.environ.get("CHROME_PATH"), shutil.which("chromium"), shutil.which("google-chrome"),
               "C:/Program Files/Google/Chrome/Application/chrome.exe",
               "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
               "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    chrome = next((path for path in options if path and Path(path).is_file()), None)
    if not chrome:
        raise RuntimeError("Set CHROME_PATH to render the cover with the bundled viewer")
    WORK.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=WORK, ignore_cleanup_errors=True) as profile:
        proc = subprocess.Popen([
            chrome, "--headless=new", "--remote-debugging-port=0", f"--user-data-dir={profile}",
            "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
            "--disable-sync", "--disable-extensions", "--disable-component-update",
            "--host-resolver-rules=MAP * ~NOTFOUND", "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "about:blank",
        ], env={**os.environ, "TMP": profile, "TEMP": profile, "TMPDIR": profile},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            port_file = Path(profile) / "DevToolsActivePort"
            start = time.monotonic()
            while True:
                try:
                    port = int(port_file.read_text().splitlines()[0])
                    break
                except (OSError, IndexError, ValueError):
                    # Chromium holds an exclusive handle briefly on Windows.
                    if proc.poll() is not None or time.monotonic() - start > 35:
                        raise RuntimeError("Could not start an isolated Chromium session")
                    time.sleep(0.1)
            client = HTTPConnection("127.0.0.1", port, timeout=12)
            client.request("GET", "/json/list")
            tabs = json.loads(client.getresponse().read())
            client.close()
            url = next(t["webSocketDebuggerUrl"] for t in tabs if t["type"] == "page")
            with connect(url, max_size=12 << 20, proxy=None) as ws:
                seq = 0

                def call(method, **params):
                    nonlocal seq
                    seq += 1
                    ws.send(json.dumps(dict(id=seq, method=method, params=params)))
                    while True:
                        msg = json.loads(ws.recv(timeout=60))
                        if msg.get("id") == seq:
                            if "error" in msg:
                                raise RuntimeError(msg["error"])
                            return msg["result"]

                def evaluate(js):
                    response = call("Runtime.evaluate", expression=js, returnByValue=True, awaitPromise=True)
                    if "exceptionDetails" in response:
                        raise RuntimeError(response["exceptionDetails"])
                    return response["result"].get("value")

                call("Page.enable")
                call("Emulation.setDeviceMetricsOverride", width=width, height=height,
                     deviceScaleFactor=2 if phone else 1, mobile=phone)
                if phone:
                    call("Emulation.setUserAgentOverride", userAgent="Mozilla/5.0 (Linux; Android 13) Chrome Mobile")
                init = """window.events = [];
                    window.ReactNativeWebView = { postMessage: m => window.events.push(JSON.parse(m)) };"""
                if phone:
                    init += "Object.defineProperty(navigator, 'deviceMemory', {value:2});"
                call("Page.addScriptToEvaluateOnNewDocument", source=init)
                call("Page.navigate", url=(ROOT / "apps/mobile/assets/viewer/embed.html").as_uri())
                deadline = time.monotonic() + 45
                while not evaluate("!!window.KeepSpaceViewer"):
                    if time.monotonic() > deadline:
                        raise RuntimeError("Bundled WebGL2 viewer did not start")
                    time.sleep(0.1)
                if not evaluate("Array.isArray(window.events)"):
                    evaluate(init)
                payload = dict(spaceId=manifest["id"], splatUrl="scene.spz", splatFormat="spz",
                               initialCamera=camera, pins=manifest["pins"] if phone else [], requestId="study")
                msg = dict(protocol="keepspace-bridge/v1", type="LOAD_SPACE", payload=payload)
                encoded = base64.b64encode(model).decode("ascii")
                evaluate(f"__ksStreamStart({len(model)}, 'study')")
                for i in range(0, len(encoded), 196608):
                    evaluate(f"__ksStreamChunk('{encoded[i:i+196608]}', 'study')")
                evaluate(f"__ksStreamFinish({json.dumps(msg)})")
                while not evaluate("""events.some(e => e.type === 'FIRST_FRAME') &&
                        !KeepSpaceViewer.inspect().intro && !document.querySelector('.ks-embed-loader.is-active')"""):
                    if time.monotonic() > deadline or evaluate("events.some(e => e.type === 'ERROR')"):
                        raise RuntimeError(evaluate("events.slice(-3)"))
                    time.sleep(0.1)
                time.sleep(0.8)  # loader opacity, occlusion and dynamic resolution settle
                actual = evaluate("KeepSpaceViewer.inspect().camera")
                if not all(np.allclose(actual[k], camera[k], atol=0.0001) for k in camera):
                    raise RuntimeError(f"Unexpected fallback camera {actual}")
                data = call("Page.captureScreenshot", format="jpeg", quality=94)["data"]
                destination.write_bytes(base64.b64decode(data))
                if phone:
                    check_pins(call, evaluate, manifest)
                call("Browser.close")
        finally:
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.terminate()
                proc.wait(timeout=30)


def check_pins(call, evaluate, manifest):
    """Confirm that real browser hit testing selects both projected markers."""
    for i, pin in enumerate(manifest["pins"]):
        x, y, opacity, hit = evaluate(f"""(() => {{
            let el=document.querySelectorAll('.ks-pin')[{i}], r=el.getBoundingClientRect();
            return [r.x, r.y, Number(getComputedStyle(el).opacity), el.contains(document.elementFromPoint(r.x, r.y))];
        }})()""")
        print(f"{pin['id']}: screen ({x:.1f}, {y:.1f}), opacity {opacity}, target {hit}")
        if not hit or opacity < 0.85:
            raise RuntimeError("Pin is offscreen or occluded")
        for event in ("mousePressed", "mouseReleased"):
            call("Input.dispatchMouseEvent", type=event, x=x, y=y, button="left", clickCount=1)
        if not evaluate(f"events.some(e => e.type === 'PIN_SELECTED' && e.payload.pinId === '{pin['id']}')"):
            raise RuntimeError("Pin selection did not reach the mobile bridge")


def make_manifest(count):
    when = "2026-10-18T15:42:00+08:00"
    data = {
        "schema_version": "1.0",
        "id": "sample_study",
        "title": "午后的书房",
        "captured_at": when,
        "location": None,
        "assets": {"splat": "scene.spz", "ambient_audio": None, "cover": "cover.jpg", "raw_video": None},
        "reconstruction": {
            "engine": "mock", "preset": "balanced", "frames_used": 0, "splat_count": count,
            "psnr": None, "duration_sec": 0, "created_at": when,
        },
        "initial_camera": PORTRAIT,
        "pins": [
            {
                "id": "study_print",
                "position": [-0.315, 1.886, -1.035],
                "title": "那天的落日",
                "note": "下山前，我们坐在石阶上等最后一班车。你说太阳像一颗咸蛋黄，我回家就把它画成了这么大一颗。",
                "photos": [], "created_at": when,
            },
            {
                "id": "study_sketchbook",
                "position": [-0.30, 0.822, -0.535],
                "title": "窗边的手帐",
                "note": "本来想每天画一朵花。翻到这一页才发现，那年十月我只画了三朵，旁边还记着你教我的桂花糖做法。",
                "photos": [], "created_at": when,
            },
        ],
    }
    SpaceManifest.model_validate(data)
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scene-only", action="store_true", help="Skip browser capture")
    parser.add_argument("--check-phone", action="store_true", help="Also check both pins in a 390 × 844 low-memory viewport")
    args = parser.parse_args()
    scene = Study()
    for build in (room, window, carpet, desk, print_and_frame, shelves, tabletop, footstool, tabby, garden, flowers):
        build(scene)
        print(f"{build.__name__}: {scene.count:,} total")
    model = scene.export()
    manifest = make_manifest(scene.count)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    (OUTPUT / "scene.spz").write_bytes(model)
    (OUTPUT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"SPZ v3: {scene.count:,} points in {len(model):,} bytes")
    if not args.scene_only:
        viewer_frame(model, manifest, COVER, OUTPUT / "cover.jpg")
    if args.check_phone:
        viewer_frame(model, manifest, PORTRAIT, WORK / "phone.jpg", 390, 844, phone=True)


if __name__ == "__main__":
    main()
