"""Derive a bounded phone copy without changing the coordinate frame or source files."""

import gzip
import re
import struct
from pathlib import Path
from typing import BinaryIO

import numpy as np

from app.engines.spz import _PLY_TYPE_MAP, SPZ_MAGIC

MAX_POINTS = 500_000
MAX_BYTES = 30 * 1024**2


def _sample(src: BinaryIO, dst: BinaryIO, n: int, count: int, width: int, take: int) -> None:
    """Identical deterministic row choices across all planar attributes, bounded input blocks."""
    if not width:
        return
    indices = np.arange(count, dtype=np.int64) * n // count
    block = max(1, (1024 * 1024) // width)
    for start in range(0, n, block):
        end = min(n, start + block)
        data = src.read((end - start) * width)
        if len(data) != (end - start) * width:
            raise ValueError("Truncated model")
        a, b = np.searchsorted(indices, [start, end])
        rows = np.frombuffer(data, dtype=np.uint8).reshape(-1, width)
        dst.write(rows[indices[a:b] - start, :take].tobytes())


def _spz(src: BinaryIO, dst: BinaryIO) -> int:
    fmt = "<IIIBBBB"
    magic, ver, n, degree, bits, flags, reserved = struct.unpack(fmt, src.read(16))
    if magic != SPZ_MAGIC or ver not in (2, 3) or not 0 < n <= 10_000_000 or degree > 3 or bits > 24:
        raise ValueError("Unsupported SPZ")
    count = min(n, MAX_POINTS)
    dst.write(struct.pack(fmt, magic, ver, count, min(degree, 2), bits, flags, reserved))
    for width in (9, 1, 3, 3, 4 if ver == 3 else 3):
        _sample(src, dst, n, count, width, width)
    _sample(src, dst, n, count, 3 * ((degree + 1) ** 2 - 1), 3 * ((min(degree, 2) + 1) ** 2 - 1))
    if src.read(1):
        raise ValueError("Unexpected extra SPZ bytes")
    return count


def _ply(src: BinaryIO, dst: BinaryIO) -> int:
    header = []
    width = n = 0
    binary = False
    while src.tell() < 65536:
        line = src.readline(4096)
        if not line:
            raise ValueError("Truncated PLY")
        header.append(line)
        parts = line.decode("ascii").split()
        if parts[:1] == ["format"]:
            binary = parts[1] in ("binary_little_endian", "binary_big_endian")
        if parts[:1] == ["element"]:
            if n or parts[1] != "vertex":
                raise ValueError("Phone copy requires a single vertex element")
            n = int(parts[2])
        if parts[:1] == ["property"]:
            if parts[1] not in _PLY_TYPE_MAP:
                raise ValueError("Unsupported PLY property")
            width += np.dtype(_PLY_TYPE_MAP[parts[1]]).itemsize
        if parts == ["end_header"]:
            break
    else:
        raise ValueError("PLY header too long")
    if not binary or not 0 < n <= 10_000_000 or not 12 <= width <= 4096:
        raise ValueError("Invalid PLY data")
    count = min(n, MAX_POINTS, (MAX_BYTES - 65536) // width)
    dst.write(re.sub(rb"(?m)^element\s+vertex\s+\d+", f"element vertex {count}".encode(), b"".join(header)))
    _sample(src, dst, n, count, width, width)
    return count


def derive_mobile_copy(source: Path, target: Path) -> int:
    extension = source.suffix.lower()
    with source.open("rb") as src, target.open("xb") as dst:
        if extension == ".spz":
            packed = src.read(2) == b"\x1f\x8b"
            src.seek(0)
            with gzip.GzipFile(fileobj=src) if packed else src as stream:
                with gzip.GzipFile(filename="", fileobj=dst, mode="wb", compresslevel=1, mtime=0) as out:
                    return _spz(stream, out)
        if extension == ".ply":
            return _ply(src, dst)
        n, remainder = divmod(source.stat().st_size, 32)
        if extension != ".splat" or remainder or not 0 < n <= 10_000_000:
            raise ValueError("Unsupported model")
        count = min(n, MAX_POINTS)
        _sample(src, dst, n, count, 32, 32)
        return count
