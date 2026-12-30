"""Read-only verification and non-overwriting extraction of KeepSpace phone backups.

Python 3.11+, standard library only. This reader deliberately does not import the
Worker or load any workspace configuration. See docs/PHONE_BACKUP.zh-CN.md.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile
from contextlib import nullcontext
from pathlib import Path
from typing import BinaryIO

HEADER = struct.Struct(">8sIIIQ")
SIZE = struct.Struct(">Q")
HASH_SIZE = 32
BUFFER = 256 * 1024
MAX_JSON = 8 * 1024**2
MAX_FILES = 16_384
MAX_FILE = 16 * 1024**3
MAX_TOTAL = 128 * 1024**3
MODEL = re.compile(r"scene\.(ply|spz|splat)")
COVER = re.compile(r"cover\.(jpg|jpeg|png|webp)")
AUDIO = re.compile(r"ambient\.(m4a|mp3|wav|aac|ogg|opus)")
PHOTO = re.compile(r"attachments/p([0-9]{1,5})\.(jpg|jpeg|png|webp)")


class BackupError(ValueError):
    """The file is incomplete or outside the supported format."""


def _require(ok: object, message: str = "备份清单无效") -> None:
    if not ok:
        raise BackupError(message)


def _unique(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for name, value in pairs:
        _require(name not in result, "清单中有重复字段")
        result[name] = value
    return result


def _count(n: object) -> int:
    _require(type(n) is int and 0 <= n <= MAX_FILES)
    return int(n)


def _bad_constant(value: str):
    raise BackupError(f"无效 JSON 数值 {value}")


def _catalog(metadata: bytes, entries: int) -> tuple[dict, dict, dict]:
    """Use only exporter-generated aliases and paths, never user titles, as names."""
    try:
        catalog = json.loads(metadata.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_bad_constant)
    except (UnicodeError, ValueError, RecursionError) as error:
        raise BackupError("无法解析 UTF-8 备份清单") from error
    _require(isinstance(catalog, dict))
    spaces, captures, files = (catalog.get(k) for k in ("spaces", "captures", "files"))
    for section in (spaces, captures, files):
        _require(isinstance(section, list) and len(section) <= MAX_FILES)
    _require((spaces or captures) and len(files) == entries)
    _require(all(isinstance(key, str) and len(key) < 100 for key in files))
    present = set(files)
    _require(len(present) == len(files), "备份文件表中有重复项")
    allowed: set[str] = set()
    hashes: dict[str, str] = {}
    take_ids: set[str] = set()
    summary = {
        "spaces": len(spaces), "captures": len(captures), "files": entries,
        "pins": 0, "drafts": 0, "models": 0, "photos": 0,
        "missing_models": 0, "missing_photos": 0, "missing_audio": 0, "missing_covers": 0,
        "skipped_spaces": _count(catalog.get("skippedSpaces")),
        "skipped_captures": _count(catalog.get("skippedTakes")),
        "missing_links": _count(catalog.get("missingLinks")),
    }
    for i, take in enumerate(captures):
        key = f"c{i}"
        _require(isinstance(take, dict) and take.get("id") == key)
        _require(take.get("ext") in ("mp4", "mov"))
        filename = f"captures/{key}.{take['ext']}"
        _require(filename in present, "备份缺少清单中列出的原片")
        allowed.add(filename)
        take_ids.add(key)

    for i, space in enumerate(spaces):
        sid = f"s{i}"
        _require(isinstance(space, dict) and space.get("id") == sid and space.get("schema_version") == "1.0")
        _require("cached_assets" not in space and "mobile_copy" not in space)
        link = space.get("local_capture_id")
        _require(link is None or (isinstance(link, str) and link in take_ids), "空间原片关联无效")
        assets = space.get("assets")
        _require(isinstance(assets, dict) and assets.get("raw_video") is None)
        prefix = f"vault/{sid}/"
        for name, pattern, missing in (
            ("splat", MODEL, "missing_models"),
            ("cover", COVER, "missing_covers"),
            ("ambient_audio", AUDIO, "missing_audio"),
        ):
            value = assets.get(name)
            if value is None and name != "splat":
                continue
            _require(isinstance(value, str) and pattern.fullmatch(value), "空间文件名无效")
            key = prefix + value
            allowed.add(key)
            if key not in present:
                summary[missing] += 1
            elif name == "splat":
                summary["models"] += 1
                expected = space.get("model_sha256")
                if expected is not None:
                    _require(isinstance(expected, str) and re.fullmatch("[0-9a-f]{64}", expected))
                    hashes[key] = expected
        pins = space.get("pins")
        drafts = space.get("pending_pins", [])
        _require(isinstance(pins, list) and len(pins) <= 100 and isinstance(drafts, list))
        summary["pins"] += len(pins)
        summary["drafts"] += len(drafts)
        ids: set[str] = set()
        photos: set[str] = set()
        for pin in pins + drafts:
            _require(isinstance(pin, dict) and isinstance(pin.get("id"), str) and pin["id"])
            _require(pin["id"] not in ids, "锚点编号重复")
            ids.add(pin["id"])
            _require(isinstance(pin.get("photos"), list) and len(pin["photos"]) <= 5)
            for photo in pin["photos"]:
                _require(isinstance(photo, str) and PHOTO.fullmatch(photo), "锚点照片文件名无效")
                photos.add(prefix + photo)
        allowed.update(photos)
        summary["photos"] += len(photos & present)
        summary["missing_photos"] += len(photos - present)
    _require(present <= allowed, "文件表包含清单未引用的文件")
    return catalog, hashes, summary


def _output(root: Path | None, name: str):
    if root is None:
        return nullcontext(None)
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    return path.open("xb")


def _read(stream: BinaryIO, root: Path | None) -> dict:
    envelope = hashlib.sha256()

    def read_exact(length: int, *, trailer: bool = False) -> bytes:
        data = stream.read(length)
        _require(len(data) == length, "备份文件不完整")
        if not trailer:
            envelope.update(data)
        return data

    magic, version, length, count, total = HEADER.unpack(read_exact(HEADER.size))
    _require(magic == b"KSBACKUP", "请选择 .ksbackup 手机备份文件")
    _require(version == 1, "不支持的手机备份版本")
    _require(1 <= length <= MAX_JSON and count <= MAX_FILES, "清单大小或文件数超出上限")
    _require(count <= total <= min(MAX_FILE * count, MAX_TOTAL), "媒体总大小超出上限")
    metadata = read_exact(length)
    catalog, expected_hashes, result = _catalog(metadata, count)
    if root is not None:
        needed = total + 2 * length + 8192 * (count + len(catalog["spaces"])) + 1_048_576
        _require(shutil.disk_usage(root).free >= needed, "目标磁盘的可用空间不足")

    used = 0
    for key in catalog["files"]:
        size, = SIZE.unpack(read_exact(SIZE.size))
        _require(1 <= size <= min(MAX_FILE, total - used), "文件长度与媒体总大小不符")
        used += size
        digest = hashlib.sha256()
        with _output(root, key) as dest:
            while size:
                block = read_exact(min(size, BUFFER))
                digest.update(block)
                if dest:
                    dest.write(block)
                size -= len(block)
        _require(digest.digest() == read_exact(HASH_SIZE), f"文件校验失败 {key}")
        if key in expected_hashes:
            _require(digest.hexdigest() == expected_hashes[key], f"模型与清单不符 {key}")

    _require(used == total, "媒体大小不符")
    _require(envelope.digest() == read_exact(HASH_SIZE, trailer=True), "整包校验失败")
    _require(not stream.read(1), "备份文件末尾有额外内容")
    if root is not None:
        with _output(root, "catalog.json") as out:
            out.write(metadata)
        for i, space in enumerate(catalog["spaces"]):
            with _output(root, f"vault/s{i}/manifest.json") as out:
                out.write(json.dumps(space, ensure_ascii=False, allow_nan=False, indent=2).encode("utf-8"))
    return {**result, "media_bytes": total, "envelope_sha256": envelope.hexdigest()}


def read_backup(source: Path, extract: Path | None = None) -> dict:
    """Verify all records and optionally publish a new, independent directory."""
    if extract is None:
        with source.open("rb") as stream:
            return _read(stream, None)

    dest = extract.parent.resolve(strict=True) / extract.name
    if os.path.lexists(dest):
        raise FileExistsError("目标目录已存在。请选择一个新的目录")
    # Stage next to the destination so publication is a single filesystem rename.
    # An exception, failed checksum or Ctrl+C cleans only our temporary files.
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".ksbackup-") as tmp:
        staging = Path(tmp)
        _require(staging.resolve().parent == dest.parent and staging.name.startswith(".ksbackup-"))
        with source.open("rb") as stream:
            result = _read(stream, staging)
        if os.path.lexists(dest):
            raise FileExistsError("目标在校验期间已创建。请选择一个新的目录")
        staging.rename(dest)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="校验 KeepSpace 手机备份。默认只读，离线运行。")
    parser.add_argument("backup", type=Path, help="手机导出的 .ksbackup 文件")
    parser.add_argument("--extract", type=Path, metavar="DIRECTORY", help="解包到尚不存在的新目录")
    parser.add_argument("--json", action="store_true", help="以 JSON 输出统计结果")
    args = parser.parse_args()
    try:
        report = read_backup(args.backup, args.extract)
    except (OSError, ValueError) as exc:
        print(f"未完成。{exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(report, sort_keys=True))
    else:
        print("校验通过。{captures} 段原片，{spaces} 个空间，{models} 个模型，{photos} 张照片，"
              "{pins} 个锚点及 {drafts} 份草稿。".format(**report))
        missing = sum(n for key, n in report.items() if key.startswith(("missing_", "skipped_")))
        if missing:
            print("请保留原手机。备份中缺少 {missing_models} 个模型、{missing_photos} 张照片、"
                  "{missing_audio} 段环境音、{missing_covers} 张封面、{missing_links} 条原片关联，"
                  "另有 {skipped_spaces} 个空间及 {skipped_captures} 段原片未收录。".format(**report))
        if args.extract:
            print(f"已解包到 {args.extract}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
