"""Shared media helpers: Pillow cover rendering and FFmpeg thumbnail/audio extraction."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import secrets
import shutil
import struct
import subprocess
import threading
import time
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

from app.config import REPO_ROOT

logger = logging.getLogger("keepspace.media")

_ISO6709_RE = re.compile(
    r"^\s*([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?/?\s*$"
)


@dataclass
class VideoMetadata:
    """Container metadata extracted via ffprobe (duration, embedded GPS, creation_time)."""

    duration: float | None = None
    location: dict[str, Any] | None = None
    creation_time: str | None = None
    fps: float | None = None


def parse_iso6709_location(raw: str | None) -> dict[str, Any] | None:
    """Parse ISO-6709 GPS tag (e.g. '+34.1257+108.8238/') into SpaceLocation dict."""
    if not raw:
        return None
    match = _ISO6709_RE.match(raw)
    if not match:
        return None
    try:
        lat = float(match.group(1))
        lng = float(match.group(2))
    except ValueError:
        return None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0):
        return None
    return {"name": None, "lat": round(lat, 6), "lng": round(lng, 6)}


def _resolve_ffprobe(ffmpeg_path: str) -> str | None:
    resolved_ffmpeg = resolve_binary(ffmpeg_path)
    if resolved_ffmpeg:
        for name in (("ffprobe.exe", "ffprobe") if os.name == "nt" else ("ffprobe",)):
            sibling = Path(resolved_ffmpeg).with_name(name)
            if sibling.is_file():
                return str(sibling)
    return shutil.which("ffprobe")


def probe_video_metadata(ffmpeg_path: str, video_path: Path) -> VideoMetadata:
    """Extract duration, ISO-6709 GPS location, and creation_time via ffprobe."""
    ffprobe = _resolve_ffprobe(ffmpeg_path)
    if not ffprobe or not video_path.is_file():
        return VideoMetadata()
    try:
        res = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "format=duration:format_tags:stream=avg_frame_rate,r_frame_rate",
                "-of",
                "json",
                str(video_path),
            ],
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
        if res.returncode != 0 or not res.stdout.strip():
            return VideoMetadata()
        payload = json.loads(res.stdout)
        if not isinstance(payload, dict) or not isinstance(payload.get("format"), dict):
            return VideoMetadata()
        fmt = payload["format"]

        duration: float | None = None
        raw_dur = fmt.get("duration")
        if raw_dur is not None:
            try:
                parsed_dur = float(raw_dur)
                if math.isfinite(parsed_dur) and parsed_dur > 0.0:
                    duration = max(0.1, parsed_dur)
            except (TypeError, ValueError):
                pass

        tags = fmt.get("tags")
        if not isinstance(tags, dict):
            tags = {}
        # Case-insensitive tag lookup across Android / Honor / Apple QuickTime containers
        tags_lower = {str(k).lower(): str(v) for k, v in tags.items() if v is not None}
        location = (
            parse_iso6709_location(tags_lower.get("location"))
            or parse_iso6709_location(tags_lower.get("location-eng"))
            or parse_iso6709_location(tags_lower.get("com.apple.quicktime.location.iso6709"))
        )
        creation_time = tags_lower.get("creation_time")
        fps = None
        streams = payload.get("streams")
        if isinstance(streams, list) and streams and isinstance(streams[0], dict):
            for key in ("avg_frame_rate", "r_frame_rate"):
                try:
                    rate = float(Fraction(str(streams[0].get(key))))
                except (ValueError, ZeroDivisionError, OverflowError):
                    continue
                if math.isfinite(rate) and rate > 0:
                    fps = rate
                    break
        return VideoMetadata(
            duration=duration,
            location=location,
            creation_time=creation_time,
            fps=fps,
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return VideoMetadata()


_TOOL_PATHS = {
    "colmap": ("colmap/bin/colmap.exe", "colmap/bin/colmap", "colmap/COLMAP.bat"),
    "brush": ("brush/brush_app.exe", "brush/brush"),
    "ffmpeg": ("ffmpeg/bin/ffmpeg.exe", "ffmpeg/bin/ffmpeg"),
}
_BINARY_CACHE_LOCK = threading.Lock()
_BINARY_CACHE: dict[tuple[str, str, str, tuple[int, ...]], tuple[float, str | None]] = {}
_BINARY_CACHE_TTL_SEC = 15.0


def _dir_mtime_ns(path: Path) -> int:
    try:
        return os.stat(path).st_mtime_ns
    except OSError:
        return 0


def _resolve_binary_uncached(binary: str) -> str | None:
    for relative in _TOOL_PATHS.get(binary, ()):
        bundled = REPO_ROOT / "tools" / relative
        if bundled.is_file() and os.access(bundled, os.X_OK):
            return str(bundled.resolve())
    candidate = Path(binary)
    if not candidate.is_file():
        found = shutil.which(binary)
        if not found:
            return None
        candidate = Path(found)
    if candidate.name.lower() == "colmap.bat":
        native = candidate.parent / "bin" / "colmap.exe"
        if native.is_file():
            candidate = native
    return str(candidate.resolve()) if os.access(candidate, os.X_OK) else None


def resolve_binary(binary: str) -> str | None:
    """Honor explicit paths, probing bundled tools for bare defaults before PATH (TTL-cached)."""
    if not binary:
        return None
    tools_root = REPO_ROOT / "tools"
    if binary in _TOOL_PATHS:
        sig: tuple[int, ...] = (
            _dir_mtime_ns(tools_root),
            _dir_mtime_ns(tools_root / binary),
            _dir_mtime_ns(tools_root / binary / "bin"),
        )
    else:
        sig = (_dir_mtime_ns(Path(binary).parent),)
    key = (binary, str(REPO_ROOT), os.environ.get("PATH", ""), sig)
    now = time.monotonic()
    with _BINARY_CACHE_LOCK:
        cached = _BINARY_CACHE.get(key)
        if cached is not None and now < cached[0]:
            result = cached[1]
            if result is None or os.path.isfile(result):
                return result
    resolved = _resolve_binary_uncached(binary)
    with _BINARY_CACHE_LOCK:
        if len(_BINARY_CACHE) >= 64:
            _BINARY_CACHE.clear()
        _BINARY_CACHE[key] = (time.monotonic() + _BINARY_CACHE_TTL_SEC, resolved)
    return resolved


def clear_binary_cache() -> None:
    with _BINARY_CACHE_LOCK:
        _BINARY_CACHE.clear()


def probe_video_duration(ffmpeg_bin: str, video_path: Path) -> float | None:
    """Return video duration in seconds via ffprobe when available."""
    ffprobe = _resolve_ffprobe(ffmpeg_bin)
    if not ffprobe:
        return None
    try:
        res = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(video_path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            duration = float(res.stdout.strip())
            if math.isfinite(duration) and duration > 0:
                return max(0.1, duration)
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def write_fallback_ply(dest_path: Path, vertex_count: int = 32) -> int:
    """Create a tiny valid binary_little_endian 3DGS PLY if samples/demo_scene is absent."""
    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {vertex_count}\n"
        "property float x\nproperty float y\nproperty float z\n"
        "property float f_dc_0\nproperty float f_dc_1\nproperty float f_dc_2\n"
        "property float opacity\n"
        "property float scale_0\nproperty float scale_1\nproperty float scale_2\n"
        "property float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\n"
        "end_header\n"
    ).encode("ascii")
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    with open(dest_path, "wb") as handle:
        handle.write(header)
        for i in range(vertex_count):
            handle.write(
                struct.pack(
                    "<14f",
                    (i % 8) * 0.15 - 0.5,
                    (i // 8) * 0.15,
                    0.0,
                    0.8,
                    0.5,
                    0.2,
                    2.0,
                    -3.0,
                    -3.0,
                    -3.0,
                    1.0,
                    0.0,
                    0.0,
                    0.0,
                )
            )
    return vertex_count


def generate_warm_cover(dest_path: Path, width: int = 900, height: int = 1200) -> Path:
    """Render a crisp warm minimalist architectural cover JPEG using Pillow."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (width, height), (245, 240, 232))
    draw = ImageDraw.Draw(img)

    for y in range(height):
        t = y / max(1, height - 1)
        r = int(250 - 38 * t)
        g = int(244 - 66 * t)
        b = int(234 - 92 * t)
        draw.line([(0, y), (width, y)], fill=(r, g, b))

    draw.rectangle([90, 120, width - 90, int(height * 0.62)], fill=(252, 247, 239))
    draw.rectangle(
        [135, 165, width - 135, int(height * 0.56)],
        fill=(242, 224, 198),
        outline=(217, 119, 6),
        width=3,
    )
    mid_x, mid_y = width // 2, int(height * 0.36)
    draw.line([(mid_x, 165), (mid_x, int(height * 0.56))], fill=(250, 244, 234), width=8)
    draw.line([(135, mid_y), (width - 135, mid_y)], fill=(250, 244, 234), width=8)

    draw.polygon(
        [
            (70, int(height * 0.72)),
            (width - 70, int(height * 0.72)),
            (width - 130, int(height * 0.88)),
            (130, int(height * 0.88)),
        ],
        fill=(92, 68, 52),
    )
    pin_cx, pin_cy = int(width * 0.56), int(height * 0.66)
    draw.ellipse([pin_cx - 46, pin_cy - 46, pin_cx + 46, pin_cy + 46], fill=(246, 211, 152))
    draw.ellipse([pin_cx - 26, pin_cy - 26, pin_cx + 26, pin_cy + 26], fill=(217, 119, 6))
    draw.ellipse([pin_cx - 9, pin_cy - 9, pin_cx + 9, pin_cy + 9], fill=(255, 251, 244))

    tmp_path = dest_path.with_name(f"{dest_path.name}.{secrets.token_hex(4)}.tmp")
    try:
        img.save(tmp_path, format="JPEG", quality=88, optimize=True)
        os.replace(tmp_path, dest_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return dest_path


def extract_cover_ffmpeg(ffmpeg_bin: str, video_path: Path, cover_dest: Path) -> bool:
    """Extract a single JPEG cover frame from a video file via FFmpeg."""
    cmd = [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(video_path),
        "-frames:v",
        "1",
        "-vf",
        "scale='min(900,iw)':-2",
        "-q:v",
        "3",
        str(cover_dest),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False)
        return res.returncode == 0 and cover_dest.is_file() and cover_dest.stat().st_size > 0
    except (OSError, subprocess.SubprocessError):
        return False


def build_ambient_audio_cmd(
    ffmpeg_bin: str,
    video_path: Path,
    audio_dest: Path,
    duration: float | None = None,
) -> list[str]:
    """Build FFmpeg command for 15-30s -16 LUFS crossfaded AAC ambient audio."""
    effective_dur = min(30.0, duration) if duration is not None else 20.0
    fade_len = min(1.5, max(0.2, effective_dur / 4.0))
    # Rotate the loop by fade_len, mixing the tail into the removed head.
    # The wrap boundary now joins two consecutive source samples.
    length = max(0.05, effective_dur)
    fade = min(fade_len, length / 4)
    filters = (
        f"atrim=duration={length:.6f},asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11,"
        f"asplit=2[body][head];[body]atrim=start={fade:.6f},asetpts=PTS-STARTPTS[b];"
        f"[head]atrim=end={fade:.6f},asetpts=PTS-STARTPTS[h];"
        f"[b][h]acrossfade=d={fade:.6f}:c1=tri:c2=tri"
    )
    return [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(video_path),
        "-vn", "-af", filters,
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        str(audio_dest),
    ]


def extract_ambient_audio_ffmpeg(
    ffmpeg_bin: str,
    video_path: Path,
    audio_dest: Path,
    duration: float | None = None,
) -> bool:
    """Extract normalized crossfaded ambient audio from a video stream."""
    dur = duration if duration is not None else probe_video_duration(ffmpeg_bin, video_path)
    cmd = build_ambient_audio_cmd(ffmpeg_bin, video_path, audio_dest, duration=dur)
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
        return res.returncode == 0 and audio_dest.is_file() and audio_dest.stat().st_size > 0
    except (OSError, subprocess.SubprocessError):
        return False


def generate_demo_ambient_audio(dest_path: Path, ffmpeg_path: str = "ffmpeg") -> bool:
    """Synthesize a gentle 16s warm ambient room-tone .m4a via FFmpeg if available."""
    resolved = resolve_binary(ffmpeg_path)
    if not resolved:
        return False

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_name(f"{dest_path.stem}_{secrets.token_hex(4)}.m4a")
    cmd = [
        resolved,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anoisesrc=color=pink:amplitude=0.015:duration=16",
        "-af",
        "lowpass=f=480,afade=t=in:st=0:d=1.5,afade=t=out:st=14.5:d=1.5",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        str(tmp_path),
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False)
        if result.returncode == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
            os.replace(tmp_path, dest_path)
            return True
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("Failed to synthesize demo ambient audio: %s", exc)
    tmp_path.unlink(missing_ok=True)
    return False
