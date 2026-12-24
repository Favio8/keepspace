#!/usr/bin/env python3
"""Generate KeepSpace rounded-corner Windows desktop (.ico), Tauri, and Web PNG icons.

Reads the official 1024x1024 full-bleed Swiss geometric K brand icon at
``apps/mobile/assets/icon.png`` (leaving the mobile source untouched so
Android/iOS adaptive masks stay intact), applies 4x supersampled rounded
corners with optical sizing and a subtle hairline edge, and writes:
  - ``assets/keepspace.ico`` (16, 24, 32, 48, 64, 128, 256 px)
  - ``packages/viewer/public/favicon.png`` (192x192 RGBA PNG)
  - ``packages/viewer/public/icon-512.png`` (512x512 RGBA PNG)
  - ``apps/desktop/src-tauri/icons/*`` (all 16 Tauri v2 desktop/tray/installer icons)
"""

from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_ICON = REPO_ROOT / "apps" / "mobile" / "assets" / "icon.png"
ICO_OUTPUT = REPO_ROOT / "assets" / "keepspace.ico"
FAVICON_OUTPUT = REPO_ROOT / "packages" / "viewer" / "public" / "favicon.png"
ICON_512_OUTPUT = REPO_ROOT / "packages" / "viewer" / "public" / "icon-512.png"
TAURI_ICONS_DIR = REPO_ROOT / "apps" / "desktop" / "src-tauri" / "icons"

ICO_SIZES: list[tuple[int, int]] = [
    (16, 16),
    (24, 24),
    (32, 32),
    (48, 48),
    (64, 64),
    (128, 128),
    (256, 256),
]

TAURI_PNG_SPECS: dict[str, int] = {
    "32x32.png": 32,
    "64x64.png": 64,
    "128x128.png": 128,
    "128x128@2x.png": 256,
    "icon.png": 512,
    "StoreLogo.png": 50,
    "Square30x30Logo.png": 30,
    "Square44x44Logo.png": 44,
    "Square71x71Logo.png": 71,
    "Square89x89Logo.png": 89,
    "Square107x107Logo.png": 107,
    "Square142x142Logo.png": 142,
    "Square150x150Logo.png": 150,
    "Square284x284Logo.png": 284,
    "Square310x310Logo.png": 310,
}


def make_rounded_master(
    source: Image.Image,
    canvas_size: int = 1024,
    *,
    margin_ratio: float = 0.045,
    radius_ratio: float = 0.225,
    add_shadow: bool = True,
) -> Image.Image:
    """Create a 4x supersampled rounded-corner icon with subtle hairline edge."""
    ss = 4
    hi = canvas_size * ss
    margin = round(hi * margin_ratio)
    tile_size = hi - 2 * margin
    radius = round(tile_size * radius_ratio)
    box = [margin, margin, margin + tile_size - 1, margin + tile_size - 1]

    # Build supersampled tile and alpha mask.
    tile = source.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
    mask = Image.new("L", (tile_size, tile_size), 0)
    mask_draw = ImageDraw.Draw(mask)
    mask_draw.rounded_rectangle(
        [0, 0, tile_size - 1, tile_size - 1],
        radius=radius,
        fill=255,
    )

    canvas = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))

    # Soft grounded drop shadow so the warm ivory tile floats cleanly on light or dark desktops.
    if add_shadow and margin >= 16:
        shadow_layer = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(shadow_layer)
        y_off = max(4, round(hi * 0.008))
        sbox = [margin, margin + y_off, margin + tile_size - 1, margin + tile_size - 1 + y_off]
        sdraw.rounded_rectangle(sbox, radius=radius, fill=(20, 18, 16, 36))
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=max(4, round(hi * 0.012))))
        canvas = Image.alpha_composite(canvas, shadow_layer)

    # Paste rounded tile onto transparent canvas.
    tile_layer = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    tile_layer.paste(tile, (margin, margin), mask)
    canvas = Image.alpha_composite(canvas, tile_layer)

    # Subtle inner hairline border so the warm #FAF9F6 surface never disappears on light wallpapers.
    border_layer = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(border_layer)
    stroke_w = max(4, round(hi * 0.0022))
    bdraw.rounded_rectangle(
        box,
        radius=radius,
        outline=(28, 25, 23, 30),
        width=stroke_w,
    )
    canvas = Image.alpha_composite(canvas, border_layer)

    return canvas.resize((canvas_size, canvas_size), Image.Resampling.LANCZOS)


def save_ico(
    output_path: Path,
    large_master: Image.Image,
    small_master: Image.Image,
) -> list[tuple[int, int]]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    ico_frames = [
        (small_master if w <= 32 else large_master).resize((w, h), Image.Resampling.LANCZOS)
        for (w, h) in ICO_SIZES
    ]
    ico_frames[-1].save(
        output_path,
        format="ICO",
        sizes=ICO_SIZES,
        append_images=ico_frames[:-1],
    )

    ico_bytes = output_path.stat().st_size
    if ico_bytes <= 0:
        raise RuntimeError(f"Generated ICO is empty: {output_path}")

    with Image.open(output_path) as verify_ico:
        embedded_sizes = sorted(verify_ico.info.get("sizes", set()))
        expected_sizes = sorted(ICO_SIZES)
        if embedded_sizes != expected_sizes:
            raise RuntimeError(
                f"ICO size mismatch for {output_path}: expected {expected_sizes}, got {embedded_sizes}"
            )
    return embedded_sizes


def build_icons() -> None:
    if not SOURCE_ICON.is_file():
        raise FileNotFoundError(f"Source icon not found: {SOURCE_ICON}")

    with Image.open(SOURCE_ICON) as raw:
        source = raw.convert("RGBA")

    # Optical sizing:
    # - Desktop / taskbar / Start menu (>= 48px): 4.5% inset + soft shadow + hairline border.
    # - Tray / small favicon (<= 32px): tighter 2% inset without shadow so the K stays razor sharp.
    large_master = make_rounded_master(
        source,
        canvas_size=1024,
        margin_ratio=0.045,
        radius_ratio=0.225,
        add_shadow=True,
    )
    small_master = make_rounded_master(
        source,
        canvas_size=1024,
        margin_ratio=0.02,
        radius_ratio=0.225,
        add_shadow=False,
    )

    FAVICON_OUTPUT.parent.mkdir(parents=True, exist_ok=True)

    # 1. Root desktop shortcut ICO.
    embedded_sizes = save_ico(ICO_OUTPUT, large_master, small_master)

    # 2. Web app / browser tab icons.
    favicon_img = large_master.resize((192, 192), Image.Resampling.LANCZOS)
    favicon_img.save(FAVICON_OUTPUT, format="PNG", optimize=True)

    icon_512_img = large_master.resize((512, 512), Image.Resampling.LANCZOS)
    icon_512_img.save(ICON_512_OUTPUT, format="PNG", optimize=True)

    # 3. Tauri v2 desktop app, tray, Windows Store / MSIX & NSIS installer icons.
    tauri_ico = TAURI_ICONS_DIR / "icon.ico"
    if TAURI_ICONS_DIR.is_dir():
        save_ico(tauri_ico, large_master, small_master)
        for filename, px in TAURI_PNG_SPECS.items():
            master = small_master if px <= 32 else large_master
            out = TAURI_ICONS_DIR / filename
            master.resize((px, px), Image.Resampling.LANCZOS).save(
                out, format="PNG", optimize=True
            )

    print(
        f"OK: {ICO_OUTPUT} ({ICO_OUTPUT.stat().st_size:,} bytes, sizes={embedded_sizes})"
    )
    print(
        f"OK: {FAVICON_OUTPUT} ({FAVICON_OUTPUT.stat().st_size:,} bytes, 192x192 RGBA)"
    )
    print(
        f"OK: {ICON_512_OUTPUT} ({ICON_512_OUTPUT.stat().st_size:,} bytes, 512x512 RGBA)"
    )
    if TAURI_ICONS_DIR.is_dir():
        print(
            f"OK: {TAURI_ICONS_DIR} (icon.ico + {len(TAURI_PNG_SPECS)} rounded PNGs updated)"
        )


if __name__ == "__main__":
    build_icons()
