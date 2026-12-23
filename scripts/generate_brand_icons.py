"""Generate KeepSpace official 30-degree isometric spatial-K brand icons across all platforms.

Outputs:
  - apps/mobile/assets/brand-k.svg
  - apps/mobile/assets/icon.png (1024x1024, #FAF9F6 background)
  - apps/mobile/assets/adaptive-icon.png (1024x1024 transparent foreground within Android 66/108 safe zone)
  - apps/mobile/assets/splash-icon.png (1024x1024 transparent centered mark)
  - apps/mobile/android/app/src/main/res/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/
      ic_launcher.webp, ic_launcher_round.webp, ic_launcher_foreground.webp
  - apps/mobile/android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml & ic_launcher_round.xml
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

REPO_ROOT = Path(__file__).resolve().parent.parent
MOBILE_ASSETS = REPO_ROOT / "apps" / "mobile" / "assets"
ANDROID_RES = REPO_ROOT / "apps" / "mobile" / "android" / "app" / "src" / "main" / "res"

BG_HEX = "#FAF9F6"
C_LEFT = "#141416"
C_UPPER = "#57534E"
C_LOWER = "#E07A12"
CORNER_RADIUS = 8.0


def rounded_poly_points(pts: list[tuple[float, float]], radius: float, steps: int = 24) -> list[tuple[float, float]]:
    """Round every vertex of a convex polygon with exact circular arc fillets."""
    out: list[tuple[float, float]] = []
    n = len(pts)
    for i in range(n):
        p_prev = np.array(pts[(i - 1) % n], dtype=float)
        p_curr = np.array(pts[i], dtype=float)
        p_next = np.array(pts[(i + 1) % n], dtype=float)
        v1 = p_prev - p_curr
        v2 = p_next - p_curr
        l1 = float(np.linalg.norm(v1))
        l2 = float(np.linalg.norm(v2))
        u1 = v1 / l1
        u2 = v2 / l2
        cos_a = float(np.clip(np.dot(u1, u2), -0.9999, 0.9999))
        angle = math.acos(cos_a)
        half = angle / 2.0
        t = min(radius / math.tan(half), l1 * 0.40, l2 * 0.40)
        actual_r = t * math.tan(half)
        p1 = p_curr + u1 * t
        p2 = p_curr + u2 * t
        bis = u1 + u2
        bis /= float(np.linalg.norm(bis))
        center = p_curr + bis * (actual_r / math.sin(half))
        a1 = math.atan2(p1[1] - center[1], p1[0] - center[0])
        a2 = math.atan2(p2[1] - center[1], p2[0] - center[0])
        diff = (a2 - a1 + math.pi) % (2.0 * math.pi) - math.pi
        for s in range(steps + 1):
            ang = a1 + diff * (s / steps)
            out.append((center[0] + actual_r * math.cos(ang), center[1] + actual_r * math.sin(ang)))
    return out


def svg_rounded_path(pts: list[tuple[float, float]], radius: float) -> str:
    parts: list[str] = []
    n = len(pts)
    for i in range(n):
        p_prev = np.array(pts[(i - 1) % n], dtype=float)
        p_curr = np.array(pts[i], dtype=float)
        p_next = np.array(pts[(i + 1) % n], dtype=float)
        v1, v2 = p_prev - p_curr, p_next - p_curr
        l1, l2 = float(np.linalg.norm(v1)), float(np.linalg.norm(v2))
        u1, u2 = v1 / l1, v2 / l2
        angle = math.acos(float(np.clip(np.dot(u1, u2), -0.9999, 0.9999)))
        half = angle / 2.0
        t = min(radius / math.tan(half), l1 * 0.40, l2 * 0.40)
        r = t * math.tan(half)
        p1 = p_curr + u1 * t
        p2 = p_curr + u2 * t
        cross = u1[0] * u2[1] - u1[1] * u2[0]
        sweep = 0 if cross > 0 else 1
        cmd = "M" if i == 0 else "L"
        parts.append(f"{cmd} {p1[0]:.2f} {p1[1]:.2f}")
        parts.append(f"A {r:.2f} {r:.2f} 0 0 {sweep} {p2[0]:.2f} {p2[1]:.2f}")
    parts.append("Z")
    return " ".join(parts)


def build_spatial_k_polygons(radius: float = CORNER_RADIUS) -> tuple[list[tuple[float, float]], list[tuple[float, float]], list[tuple[float, float]]]:
    """Build exact 30-degree isometric spatial-K polygons optically centered in 1024x1024."""
    k = math.tan(math.radians(30.0))
    x0 = 246.0
    w_left = 154.0
    x1 = x0 + w_left
    gap_v = 26.0
    x2 = x1 + gap_v
    x3 = 778.0
    w_right = x3 - x2

    y_top_x1 = 212.0
    y_bot_x1 = 812.0
    left_pillar = [
        (x0, y_top_x1 + w_left * k),
        (x1, y_top_x1),
        (x1, y_bot_x1),
        (x0, y_bot_x1 - w_left * k),
    ]

    gap_d = gap_v / math.cos(math.radians(30.0))
    arm_h = (y_bot_x1 - w_right * k - gap_d) - (y_top_x1 + w_right * k)
    y_u_top_x2 = y_top_x1 + w_right * k
    y_u_bot_x2 = y_u_top_x2 + arm_h
    y_u_bot_x3 = y_top_x1 + arm_h
    upper_wing = [
        (x2, y_u_top_x2),
        (x3, y_top_x1),
        (x3, y_u_bot_x3),
        (x2, y_u_bot_x2),
    ]

    y_l_left = y_bot_x1 - w_right * k
    y_l_top_x3 = y_bot_x1 - arm_h
    x_peak = (y_l_left - y_l_top_x3 + (x2 + x3) * k) / (2.0 * k)
    y_peak = y_l_left - (x_peak - x2) * k

    base_lower = [(x2, y_l_left), (x_peak, y_peak), (x3, y_l_top_x3), (x3, y_bot_x1)]
    all_x = [p[0] for poly in (left_pillar, upper_wing, base_lower) for p in poly]
    all_y = [p[1] for poly in (left_pillar, upper_wing, base_lower) for p in poly]
    dx = 512.0 - (min(all_x) + max(all_x)) / 2.0
    dy = 512.0 - (min(all_y) + max(all_y)) / 2.0

    nose_shift = radius * 0.65
    lower_wing = [
        (x2 - nose_shift, y_l_left),
        (x_peak, y_peak),
        (x3, y_l_top_x3),
        (x3, y_bot_x1),
    ]
    return (
        [(x + dx, y + dy) for x, y in left_pillar],
        [(x + dx, y + dy) for x, y in upper_wing],
        [(x + dx, y + dy) for x, y in lower_wing],
    )


def render_mark(
    size: int,
    *,
    bg: str | None,
    mark_scale: float = 1.0,
    radius: float = CORNER_RADIUS,
    supersample: int = 4,
) -> Image.Image:
    left, upper, lower = build_spatial_k_polygons(radius)
    w = size * supersample
    mode = "RGB" if bg is not None else "RGBA"
    fill_bg = bg if bg is not None else (0, 0, 0, 0)
    img = Image.new(mode, (w, w), fill_bg)
    draw = ImageDraw.Draw(img)

    factor = (w / 1024.0) * mark_scale
    offset = w * (1.0 - mark_scale) / 2.0

    for poly, col in ((left, C_LEFT), (upper, C_UPPER), (lower, C_LOWER)):
        scaled = [(x * factor + offset, y * factor + offset) for x, y in poly]
        rpts = rounded_poly_points(scaled, radius * factor, steps=24)
        draw.polygon(rpts, fill=col)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def apply_circle_mask(img: Image.Image) -> Image.Image:
    size = img.size[0]
    s = 4
    mask = Image.new("L", (size * s, size * s), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * s - 1, size * s - 1), fill=255)
    mask = mask.resize((size, size), Image.Resampling.LANCZOS)
    rgba = img.convert("RGBA")
    rgba.putalpha(mask)
    return rgba


def main() -> None:
    MOBILE_ASSETS.mkdir(parents=True, exist_ok=True)
    left, upper, lower = build_spatial_k_polygons(CORNER_RADIUS)

    # 1. Master SVG
    svg_text = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">\n'
        f'  <rect width="1024" height="1024" fill="{BG_HEX}"/>\n'
        f'  <path d="{svg_rounded_path(left, CORNER_RADIUS)}" fill="{C_LEFT}"/>\n'
        f'  <path d="{svg_rounded_path(upper, CORNER_RADIUS)}" fill="{C_UPPER}"/>\n'
        f'  <path d="{svg_rounded_path(lower, CORNER_RADIUS)}" fill="{C_LOWER}"/>\n'
        "</svg>\n"
    )
    (MOBILE_ASSETS / "brand-k.svg").write_text(svg_text, encoding="utf-8")

    # 2. Expo PNG assets
    icon_1024 = render_mark(1024, bg=BG_HEX, mark_scale=1.0)
    icon_1024.save(MOBILE_ASSETS / "icon.png", format="PNG", optimize=True)

    # Android adaptive foreground: 66/108 safe zone (~61% of full 108dp layer);
    # our mark already occupies ~58% height of 1024, so mark_scale=0.84 keeps it comfortably centered inside any mask!
    adaptive_fg_1024 = render_mark(1024, bg=None, mark_scale=0.84)
    adaptive_fg_1024.save(MOBILE_ASSETS / "adaptive-icon.png", format="PNG", optimize=True)

    splash_1024 = render_mark(1024, bg=None, mark_scale=0.92)
    splash_1024.save(MOBILE_ASSETS / "splash-icon.png", format="PNG", optimize=True)

    print("Generated Expo assets in apps/mobile/assets/: brand-k.svg, icon.png, adaptive-icon.png, splash-icon.png")

    # 3. Android native mipmaps & adaptive icon XML (if android/ exists)
    if ANDROID_RES.is_dir():
        densities = {
            "mdpi": (48, 108),
            "hdpi": (72, 162),
            "xhdpi": (96, 216),
            "xxhdpi": (144, 324),
            "xxxhdpi": (192, 432),
        }
        for density, (legacy_px, fg_px) in densities.items():
            d_dir = ANDROID_RES / f"mipmap-{density}"
            d_dir.mkdir(parents=True, exist_ok=True)
            legacy_img = icon_1024.resize((legacy_px, legacy_px), Image.Resampling.LANCZOS)
            legacy_img.save(d_dir / "ic_launcher.webp", format="WEBP", quality=96, method=6)
            round_img = apply_circle_mask(legacy_img)
            round_img.save(d_dir / "ic_launcher_round.webp", format="WEBP", quality=96, method=6)
            fg_img = adaptive_fg_1024.resize((fg_px, fg_px), Image.Resampling.LANCZOS)
            fg_img.save(d_dir / "ic_launcher_foreground.webp", format="WEBP", quality=96, method=6)

        anydpi = ANDROID_RES / "mipmap-anydpi-v26"
        anydpi.mkdir(parents=True, exist_ok=True)
        adaptive_xml = (
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
            '    <background android:drawable="@color/iconBackground"/>\n'
            '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
            "</adaptive-icon>\n"
        )
        (anydpi / "ic_launcher.xml").write_text(adaptive_xml, encoding="utf-8")
        (anydpi / "ic_launcher_round.xml").write_text(adaptive_xml, encoding="utf-8")

        colors_xml = ANDROID_RES / "values" / "colors.xml"
        if colors_xml.is_file():
            text = colors_xml.read_text(encoding="utf-8")
            if 'name="iconBackground"' not in text:
                text = text.replace(
                    "</resources>",
                    f'  <color name="iconBackground">{BG_HEX}</color>\n</resources>',
                )
                colors_xml.write_text(text, encoding="utf-8")

        print("Generated Android mipmap-* WebP icons + mipmap-anydpi-v26 adaptive icon XML.")


if __name__ == "__main__":
    main()
