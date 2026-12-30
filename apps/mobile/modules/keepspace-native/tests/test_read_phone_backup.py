"""Standalone v1 reader compatibility. No Android, project imports or user data."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]
SCRIPT = ROOT / "scripts" / "read_phone_backup.py"
SPEC = importlib.util.spec_from_file_location("read_phone_backup", SCRIPT)
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)


def pack(catalog, files: list[bytes]) -> bytes:
    payload = catalog if isinstance(catalog, bytes) else json.dumps(catalog, ensure_ascii=False).encode()
    body = struct.pack(">8sIIIQ", b"KSBACKUP", 1, len(payload), len(files), sum(map(len, files))) + payload
    for data in files:
        body += len(data).to_bytes(8, "big") + data + hashlib.sha256(data).digest()
    return body + hashlib.sha256(body).digest()


class BackupReader(unittest.TestCase):
    def setUp(self):
        temp = ROOT / "tmp" / "backup-finish"
        temp.mkdir(parents=True, exist_ok=True)
        scratch = tempfile.TemporaryDirectory(dir=temp, prefix="reader-")
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name)
        self.path = self.folder / "场景.ksbackup"
        self.dest = self.folder / "独立相册"
        self.files = [b"clip", b"scene", b"photo", b"audio", b"poster"]
        self.pin = {"id": "p", "title": "键盘", "note": "想念这个工位", "position": [0, 1, 2],
                    "photos": ["attachments/p0.jpg"], "created_at": "2026-12-29T12:00:00Z"}
        self.space = {
            "id": "s0", "schema_version": "1.0", "title": "我的工位", "local_capture_id": "c0",
            "assets": {"splat": "scene.splat", "cover": "cover.jpg", "ambient_audio": "ambient.m4a", "raw_video": None},
            "model_sha256": hashlib.sha256(self.files[1]).hexdigest(),
            "pins": [self.pin], "pending_pins": [{**self.pin, "id": "p2", "note": "草稿"}],
            "initial_camera": {"position": [1, 0, 0], "target": [0, 0, 0], "up": [0, 1, 0], "fov": 50},
            "reconstruction": {"engine": "device", "preset": "balanced", "splat_count": 97, "frames_used": 26,
                               "psnr": 25.8, "duration_sec": 30, "created_at": "2026-12-29T12:00:00Z"},
            "location": None, "captured_at": "2026-12-29T12:00:00Z",
        }
        self.catalog = {
            "createdAt": "2026-12-29T12:00:01Z", "skippedSpaces": 0, "skippedTakes": 0, "missingLinks": 0,
            "spaces": [self.space],
            "captures": [{"id": "c0", "ext": "mov", "title": "影像", "capturedAt": "2026-12-29T12:00:00Z",
                          "durationSec": 13, "location": None, "extractAudio": True, "preset": "balanced", "engine": None}],
            "files": ["captures/c0.mov", "vault/s0/scene.splat", "vault/s0/attachments/p0.jpg",
                      "vault/s0/ambient.m4a", "vault/s0/cover.jpg"],
        }

    def check_rejected(self, data: bytes):
        self.path.write_bytes(data)
        with self.assertRaises(reader.BackupError):
            reader.read_backup(self.path, self.dest)
        self.assertEqual(list(self.folder.iterdir()), [self.path])
        self.assertEqual(data, self.path.read_bytes())

    def test_default_is_read_only_and_extract_does_not_replace_an_existing_directory(self):
        self.path.write_bytes(pack(self.catalog, self.files))
        expected = reader.read_backup(self.path)
        self.assertEqual(list(self.folder.iterdir()), [self.path])
        self.assertEqual(reader.read_backup(self.path, self.dest), expected)
        self.assertEqual(expected["drafts"], 1)
        self.assertEqual(expected["photos"], 1)
        self.assertEqual(expected["models"], 1)
        self.assertEqual(expected["missing_audio"], 0)
        self.assertEqual(json.loads((self.dest / "catalog.json").read_bytes()), self.catalog)
        self.assertEqual(json.loads((self.dest / "vault/s0/manifest.json").read_bytes()), self.space)
        for name, data in zip(self.catalog["files"], self.files, strict=True):
            self.assertEqual((self.dest / name).read_bytes(), data)
        (self.dest / "captures/c0.mov").write_bytes(b"after")
        with self.assertRaises(FileExistsError):
            reader.read_backup(self.path, self.dest)
        self.assertEqual((self.dest / "captures/c0.mov").read_bytes(), b"after")

    def test_offline_text_only_drafts_survive_missing_media(self):
        self.catalog.update(files=[], captures=[], skippedTakes=1, missingLinks=1)
        self.space.pop("local_capture_id")
        self.path.write_bytes(pack(self.catalog, []))
        report = reader.read_backup(self.path, self.dest)
        for field in ("spaces", "pins", "drafts", "missing_models", "missing_photos", "missing_audio",
                      "missing_covers", "skipped_captures", "missing_links"):
            self.assertEqual(report[field], 1, field)
        self.assertEqual(report["media_bytes"], 0)
        self.assertEqual(json.loads((self.dest / "vault/s0/manifest.json").read_bytes())["pending_pins"][0]["note"], "草稿")

    def test_truncation_wrong_length_trailing_data_and_payload_corruption(self):
        data = pack(self.catalog, self.files)
        for cut in (0, 7, 8, 12, 26, 28, 44, -92, -33, -32, -1):
            self.check_rejected(data[:cut])
        self.check_rejected(data + b"extra")
        self.check_rejected(b"PK\x03\x04" + data)
        self.check_rejected(data[:-1] + bytes([data[-1] ^ 1]))
        changed = data[:-65] + bytes([data[-65] ^ 1]) + data[-64:-32]
        self.check_rejected(changed + hashlib.sha256(changed).digest())
        for offset, value in ((8, 2), (12, 8 * 1024**2 + 1), (16, 16385), (20, 0xFFFFFFFF)):
            self.check_rejected(data[:offset] + value.to_bytes(4, "big") + data[offset + 4:])

    def test_catalog_and_expected_model_hash_are_checked_separately(self):
        self.check_rejected(pack(b'{"spaces": [], "spaces": []}', []))
        self.check_rejected(pack(b"\xff", []))
        self.check_rejected(pack({**self.catalog, "skippedTakes": -1}, self.files))
        self.check_rejected(pack({**self.catalog, "skippedSpaces": True}, self.files))
        self.space["model_sha256"] = hashlib.sha256(b"different").hexdigest()
        self.check_rejected(pack(self.catalog, self.files))

    def test_only_expected_logical_names_are_published(self):
        for name in ("../clip.mp4", "vault/s0/manifest.json", "vault/s0/scene.splat", "captures/c99.mp4", r"C:\other.mp4"):
            self.catalog["files"][0] = name
            self.check_rejected(pack(self.catalog, self.files))
        self.catalog["files"][0] = "captures/c0.mov"
        for name in ("attachments/p0.jpg/../p1.jpg", "other.jpg", "/tmp/p0.jpg"):
            self.pin["photos"] = [name]
            self.check_rejected(pack(self.catalog, self.files))

    def test_script_runs_without_an_environment_or_worker(self):
        self.path.write_bytes(pack(self.catalog, self.files))
        command = [sys.executable, "-I", "-B", "-X", "utf8", str(SCRIPT), str(self.path), "--json"]
        good = subprocess.run(command, cwd=self.folder, capture_output=True, check=True)
        self.assertEqual(json.loads(good.stdout), reader.read_backup(self.path))
        self.assertNotIn("我的工位", good.stdout.decode())
        self.path.write_bytes(b"not a backup")
        bad = subprocess.run(command, cwd=self.folder, capture_output=True, check=False)
        self.assertEqual(bad.returncode, 1)
        self.assertNotIn(b"Traceback", bad.stderr)
        self.assertEqual(list(self.folder.iterdir()), [self.path])


if __name__ == "__main__":
    unittest.main()
