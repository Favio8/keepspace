#!/usr/bin/env python3
"""Generate KeepSpace multi-size Windows desktop icon (.ico) and Web app PNG icons.

Reads the official 1024x1024 Swiss geometric K brand icon at
``apps/mobile/assets/icon.png`` and writes:
  - ``assets/keepspace.ico`` (16, 24, 32, 48, 64, 128, 256 px)
  - ``packages/viewer/public/favicon.png`` (192x192 RGBA PNG)
  - ``packages/viewer/public/icon-512.png`` (512x512 RGBA PNG)
"""

from __future__ import annotations

from pathlib import Path
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_ICON = REPO_ROOT / "apps" / "mobile" / "assets" / "icon.png"
ICO_OUTPUT = REPO_ROOT / "assets" / "keepspace.ico"
FAVICON_OUTPUT = REPO_ROOT / "packages" / "viewer" / "public" / "favicon.png"
ICON_512_OUTPUT = REPO_ROOT / "packages" / "viewer" / "public" / "icon-512.png"

ICO_SIZES: list[tuple[int, int]] = [
    (16, 16),
    (24, 24),
    (32, 32),
    (48, 48),
    (64, 64),
    (128, 128),
    (256, 256),
]


def build_icons() -> None:
    if not SOURCE_ICON.is_file():
        raise FileNotFoundError(f"Source icon not found: {SOURCE_ICON}")

    with Image.open(SOURCE_ICON) as raw:
        source = raw.convert("RGBA")

    # Ensure output directories exist.
    ICO_OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    FAVICON_OUTPUT.parent.mkdir(parents=True, exist_ok=True)

    # Pre-render every ICO size directly from the 1024x1024 master via LANCZOS.
    ico_frames = [
        source.resize(size, Image.Resampling.LANCZOS) for size in ICO_SIZES
    ]
    ico_frames[-1].save(
        ICO_OUTPUT,
        format="ICO",
        sizes=ICO_SIZES,
        append_images=ico_frames[:-1],
    )

    # Web app / browser tab / Edge & Chrome --app icons.
    favicon_img = source.resize((192, 192), Image.Resampling.LANCZOS)
    favicon_img.save(FAVICON_OUTPUT, format="PNG", optimize=True)

    icon_512_img = source.resize((512, 512), Image.Resampling.LANCZOS)
    icon_512_img.save(ICON_512_OUTPUT, format="PNG", optimize=True)

    # Verify generated ICO contains all 7 requested sizes and non-zero bytes.
    ico_bytes = ICO_OUTPUT.stat().st_size
    if ico_bytes <= 0:
        raise RuntimeError(f"Generated ICO is empty: {ICO_OUTPUT}")

    with Image.open(ICO_OUTPUT) as verify_ico:
        embedded_sizes = sorted(verify_ico.info.get("sizes", set()))
        expected_sizes = sorted(ICO_SIZES)
        if embedded_sizes != expected_sizes:
            raise RuntimeError(
                f"ICO size mismatch: expected {expected_sizes}, got {embedded_sizes}"
            )

    print(
        f"OK: {ICO_OUTPUT} ({ico_bytes:,} bytes, sizes={embedded_sizes})"
    )
    print(
        f"OK: {FAVICON_OUTPUT} ({FAVICON_OUTPUT.stat().st_size:,} bytes, 192x192 RGBA)"
    )
    print(
        f"OK: {ICON_512_OUTPUT} ({ICON_512_OUTPUT.stat().st_size:,} bytes, 512x512 RGBA)"
    )


if __name__ == "__main__":
    build_icons()
