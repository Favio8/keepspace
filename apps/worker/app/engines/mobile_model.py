"""Derive a bounded phone copy without changing the coordinate frame or source files."""

from __future__ import annotations

import gzip
import io
import math
import struct
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import BinaryIO

import numpy as np

from app.engines.spz import _PLY_TYPE_MAP, SPZ_MAGIC, _sigmoid

MAX_POINTS = 500_000
MAX_BYTES = 30 * 1024**2
_MAX_INPUT_POINTS = 10_000_000
_INDEX_BITS = 24  # Room for every input row plus one, reserving zero as empty.
_ANCHORS = Sequence[Sequence[float]]


def _blocks(src: BinaryIO, n: int, width: int) -> Iterator[tuple[int, np.ndarray]]:
    block = min(65_536, (1024 * 1024) // width)
    for start in range(0, n, block):
        size = min(n - start, block) * width
        data = src.read(size)
        if len(data) != size:
            raise ValueError("Truncated model")
        yield start, np.frombuffer(data, dtype=np.uint8).reshape(-1, width)


def _sample(
    src: BinaryIO, dst: BinaryIO, n: int, count: int, width: int, take: int,
    *, indices: np.ndarray | None = None,
) -> None:
    """Use the very same selected rows across every SPZ attribute plane."""
    if not width:
        return
    if indices is None and count < n:
        # Stratified jitter avoids selecting only even rows of an alternating
        # foreground/background file. Used for the bounded bounds-estimation pass.
        edges = np.arange(count + 1, dtype=np.int64) * n // count
        indices = np.random.default_rng(42).integers(edges[:-1], edges[1:])
    for start, rows in _blocks(src, n, width):
        if indices is not None:
            a, b = np.searchsorted(indices, [start, start + len(rows)])
            rows = rows[indices[a:b] - start]
        dst.write(rows[:, :take].tobytes())


def _choose_rows(
    src: BinaryIO, n: int, count: int, width: int,
    positions: Callable[[np.ndarray], np.ndarray],
    opacity: Callable[[int, np.ndarray], np.ndarray],
    anchors: _ANCHORS,
) -> np.ndarray | None:
    """Reserve a visible point per occupied cell, fill the rest by weighted sampling.

    There is no dependence on the ordering of the attribute planes. In addition
    to a small spatial grid, keep at most two output-sized priority buffers and
    one block, regardless of source size. SPZ needs one extra byte per source
    point because opacity follows all positions in the stream.
    """
    if count == n:
        return None
    offset = src.tell()
    sample = io.BytesIO()
    _sample(src, sample, n, min(2048, n), width, width)
    pilot = positions(np.frombuffer(sample.getbuffer(), dtype=np.uint8).reshape(-1, width))
    pilot = pilot[np.isfinite(pilot).all(axis=1)]
    if not len(pilot):
        raise ValueError("No finite model positions")
    low, high = np.percentile(pilot, [1, 99], axis=0)
    extent = np.maximum(high - low, 1e-6)
    # A sheet-like scene should not spend its whole grid on depth noise.
    extent = np.maximum(extent, extent.max() / 32)
    origin = (high + low - extent) / 2
    bins = max(1, min(40, math.floor((count / 3) ** (1 / 3))))

    def cells(points: np.ndarray) -> np.ndarray:
        return np.clip((points - origin) * (bins / extent), 0, bins - 1).astype(np.int32)

    boost = np.ones((bins, bins, bins))
    for anchor in anchors:
        point = np.asarray(anchor, dtype=float)
        if (point.shape != (3,) or not np.isfinite(point).all()
                or np.any(point < origin - extent / bins) or np.any(point > origin + extent + extent / bins)):
            continue
        x, y, z = cells(point)
        region = boost[max(0, x-1):x+2, max(0, y-1):y+2, max(0, z-1):z+2]
        np.maximum(region, 1.5, out=region)
        boost[x, y, z] = 3.0

    src.seek(offset)
    best = np.zeros(bins ** 3, dtype=np.uint64)
    pool = np.empty(0, dtype=np.uint64)
    rng = np.random.default_rng(84)
    for start, rows in _blocks(src, n, width):
        xyz = positions(rows)
        alpha = opacity(start, rows)
        visible = np.isfinite(xyz).all(axis=1) & np.isfinite(alpha) & (alpha > 0)
        xyz[~visible] = origin
        grid = cells(xyz)
        key = (grid[:, 0] * bins + grid[:, 1]) * bins + grid[:, 2]
        # Weighted reservoir priorities. Preserve a chance for thin translucent
        # details, favour opacity, and give placed memory pins a local boost.
        alpha = np.where(visible, np.clip(alpha, 0, 1), 0)
        weight = (0.15 + 0.85 * np.sqrt(alpha)) * boost.ravel()[key]
        priority = rng.random(len(rows)) ** (1 / weight)
        priority = np.where(visible, 1 + priority * (2**32 - 1), 0).astype(np.uint64)
        packed = (priority << _INDEX_BITS) | np.arange(start + 1, start + 1 + len(rows), dtype=np.uint64)
        # Invisible padding must never claim a cell or displace a visible point.
        useful = alpha >= 0.02
        np.maximum.at(best, key[useful], packed[useful])
        pool = np.concatenate((pool, packed))
        if len(pool) > 2 * count:
            pool = np.partition(pool, -count)[-count:].copy()

    reserved = best[best > 0]
    pool = pool[~np.isin(pool, reserved, assume_unique=True)]
    need = count - len(reserved)
    extra = np.partition(pool, -need)[-need:] if need else pool[:0]
    selected = np.concatenate((reserved, extra))
    src.seek(offset)
    return np.sort(((selected & ((1 << _INDEX_BITS) - 1)) - 1).astype(np.int64))


def _spz(src: BinaryIO, dst: BinaryIO, max_points: int, anchors: _ANCHORS) -> int:
    fmt = "<IIIBBBB"
    magic, ver, n, degree, bits, flags, reserved = struct.unpack(fmt, src.read(16))
    if magic != SPZ_MAGIC or ver not in (2, 3) or not 0 < n <= _MAX_INPUT_POINTS or degree > 3 or bits > 24:
        raise ValueError("Unsupported SPZ")
    count = min(n, max_points)
    retained_degree = min(degree, 1 if max_points <= 250_000 else 2)

    def positions(rows: np.ndarray) -> np.ndarray:
        xyz = rows.reshape(-1, 3, 3).astype(np.int32)
        fixed = xyz[..., 0] | (xyz[..., 1] << 8) | (xyz[..., 2] << 16)
        return ((fixed ^ 0x800000) - 0x800000) / float(1 << bits)

    indices = None
    if count < n:
        if src.seek(16 + 9 * n) != 16 + 9 * n:
            raise ValueError("Truncated SPZ positions")
        alpha = np.frombuffer(src.read(n), dtype=np.uint8)
        if len(alpha) != n:
            raise ValueError("Truncated SPZ opacity")
        src.seek(16)
        indices = _choose_rows(src, n, count, 9, positions,
                               lambda start, rows: alpha[start:start + len(rows)] / 255., anchors)
    dst.write(struct.pack(fmt, magic, ver, count, retained_degree, bits, flags, reserved))
    for width in (9, 1, 3, 3, 4 if ver == 3 else 3):
        _sample(src, dst, n, count, width, width, indices=indices)
    _sample(src, dst, n, count, 3 * ((degree + 1) ** 2 - 1),
            3 * ((retained_degree + 1) ** 2 - 1), indices=indices)
    if src.read(1):
        raise ValueError("Unexpected extra SPZ bytes")
    return count


def _vertices(
    src: BinaryIO, dst: BinaryIO, n: int, count: int, dtype: np.dtype, anchors: _ANCHORS,
) -> None:
    def positions(rows: np.ndarray) -> np.ndarray:
        vertices = rows.view(dtype).ravel()
        return np.column_stack([vertices[k] for k in ("x", "y", "z")]).astype(float)

    def opacity(_start: int, rows: np.ndarray) -> np.ndarray:
        vertices = rows.view(dtype).ravel()
        if "opacity" in dtype.names:
            return _sigmoid(vertices["opacity"])
        if "alpha" in dtype.names:
            values = vertices["alpha"]
            return values / 255. if values.dtype.kind in "iu" else values
        return np.ones(len(rows))

    width = dtype.itemsize
    indices = _choose_rows(src, n, count, width, positions, opacity, anchors)
    _sample(src, dst, n, count, width, width, indices=indices)


def _ply(src: BinaryIO, dst: BinaryIO, max_points: int, anchors: _ANCHORS) -> int:
    header = []
    fields: list[tuple[str, str]] = []
    n = 0
    byte_order = ""
    tail = False
    while src.tell() < 65536:
        line = src.readline(4096)
        if not line or not line.endswith(b"\n"):
            raise ValueError("Truncated PLY")
        parts = line.decode("ascii").split()
        if not header and parts != ["ply"]:
            raise ValueError("Invalid PLY signature")
        if parts == ["end_header"]:
            header.append(line)
            break
        if parts[:1] == ["element"]:
            if n:
                # Drop trailing face/index elements from this point-only copy.
                # Their original vertex identifiers become invalid after sampling.
                tail = True
            elif len(parts) == 3 and parts[1] == "vertex":
                n = int(parts[2])
                if not 0 < n <= _MAX_INPUT_POINTS:
                    raise ValueError("Invalid PLY vertex count")
                vertex_line = len(header)
            else:
                raise ValueError("Expected PLY vertices first")
        if tail:
            continue
        header.append(line)
        if parts[:1] == ["format"] and len(parts) == 3:
            byte_order = {"binary_little_endian": "<", "binary_big_endian": ">"}.get(parts[1], "")
        if parts[:1] == ["property"]:
            if not n or len(parts) != 3 or parts[1] not in _PLY_TYPE_MAP:
                raise ValueError("Unsupported PLY property")
            fields.append((parts[2], byte_order + _PLY_TYPE_MAP[parts[1]]))
    else:
        raise ValueError("PLY header too long")
    dtype = np.dtype(fields)
    width = dtype.itemsize
    if not byte_order or not n or not {"x", "y", "z"} <= set(dtype.names or ()) or not 12 <= width <= 4096:
        raise ValueError("Invalid PLY data")
    count = min(n, max_points, (MAX_BYTES - 65536) // width)
    header[vertex_line] = f"element vertex {count}\n".encode()
    dst.write(b"".join(header))
    _vertices(src, dst, n, count, dtype, anchors)
    return count


def derive_mobile_copy(
    source: Path, target: Path, *, max_points: int = MAX_POINTS, anchors: _ANCHORS = (),
) -> int:
    if type(max_points) is not int or not 1 <= max_points <= MAX_POINTS:
        raise ValueError("Unsupported phone point budget")
    extension = source.suffix.lower()
    with source.open("rb") as src, target.open("xb") as dst:
        if extension == ".spz":
            packed = src.read(2) == b"\x1f\x8b"
            src.seek(0)
            with gzip.GzipFile(fileobj=src) if packed else src as stream:
                with gzip.GzipFile(filename="", fileobj=dst, mode="wb", compresslevel=1, mtime=0) as out:
                    return _spz(stream, out, max_points, anchors)
        if extension == ".ply":
            return _ply(src, dst, max_points, anchors)
        n, remainder = divmod(source.stat().st_size, 32)
        if extension != ".splat" or remainder or not 0 < n <= _MAX_INPUT_POINTS:
            raise ValueError("Unsupported model")
        count = min(n, max_points)
        dtype = np.dtype({"names": ["x", "y", "z", "alpha"], "formats": ["<f4", "<f4", "<f4", "u1"],
                          "offsets": [0, 4, 8, 27], "itemsize": 32})
        _vertices(src, dst, n, count, dtype, anchors)
        return count
