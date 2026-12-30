#!/usr/bin/env python3
"""
KeepSpace End-to-End Verification Script (AC-01, AC-02, AC-04).

Automatically spawns the FastAPI Worker in MockEngine mode against an isolated
temporary vault/data directory and verifies:
  1. Health & LAN pairing token discovery + unauthorized rejection (401).
  2. Resumable chunked upload (AC-04): partial upload -> simulated disconnect ->
     GET /api/uploads/{id} status check -> idempotent chunk retry -> resume ->
     bad SHA-256 rejection -> valid SHA-256 complete.
  3. MockEngine reconstruction state machine (AC-02): poll until COMPLETED,
     verify vault/{space_id}/manifest.json, scene.ply, cover.jpg, raw/capture.mp4,
     and HTTP /vault/* static asset serving.
  4. Memory Pin persistence, 2D attachment upload, default camera update,
     and re-compute (POST /api/spaces/{id}/reconstruct) preserving pins + .bak.
  5. Vault-First zero-lock-in recovery (AC-01): stop worker, delete SQLite DB
     keepspace.db, restart fresh worker, assert 100% of space & pin data survives.

Usage:
  apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import psutil

REPO_ROOT = Path(__file__).resolve().parent.parent
BUNDLE = REPO_ROOT / "apps/desktop/src-tauri/resources/bundle"
BUNDLED = "--bundled" in sys.argv
WORKER_DIR = BUNDLE / "worker" if BUNDLED else REPO_ROOT / "apps" / "worker"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def pick_worker_python() -> str:
    if BUNDLED:
        return str(BUNDLE / "python/python.exe")
    venv_py = WORKER_DIR / ".venv" / "Scripts" / "python.exe"
    if venv_py.exists():
        return str(venv_py)
    venv_py_unix = WORKER_DIR / ".venv" / "bin" / "python"
    if venv_py_unix.exists():
        return str(venv_py_unix)
    return sys.executable


def generate_test_video(dest: Path) -> bytes:
    """Create a real short MP4 with ffmpeg if available, else deterministic bytes."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        cmd = [
            ffmpeg, "-y",
            "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=15:duration=2",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "64k",
            str(dest),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if res.returncode == 0 and dest.exists() and dest.stat().st_size > 16_000:
            return dest.read_bytes()
    # Deterministic fallback (~220 KiB -> 4 chunks at 64 KiB)
    payload = (b"KEEPSPACE_E2E_DEMO_VIDEO_FRAME_" * 7500)
    dest.write_bytes(payload)
    return payload


def make_tiny_jpeg() -> bytes:
    """Return a minimal valid JPEG using Pillow if available, else SOI/EOI stub."""
    try:
        from PIL import Image  # type: ignore

        buf = io.BytesIO()
        img = Image.new("RGB", (64, 64), (217, 119, 6))
        img.save(buf, format="JPEG", quality=85)
        return buf.getvalue()
    except Exception:
        return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


@dataclass
class TestWorker:
    process: subprocess.Popen[str]
    url: str
    shutdown_key: str
    ready: bool = False


def start_worker(port: int, vault_dir: Path, data_dir: Path, token: str) -> TestWorker:
    progress = data_dir.parent / f"startup-{port}-{secrets.token_hex(6)}"
    shutdown_key = secrets.token_hex(24)
    env = os.environ.copy()
    env.update({
        "KEEPSPACE_STARTUP_PROGRESS": str(progress),
        "KEEPSPACE_SHUTDOWN_SECRET": shutdown_key,
        # Use an empty, disposable settings root for both runtimes. The source
        # worker would otherwise consult the user's two .env files on import.
        "KEEPSPACE_STANDALONE": "1",
        "KEEPSPACE_USER_DATA_DIR": str(data_dir.parent),
        "KEEPSPACE_DEMO_DIR": str(REPO_ROOT / "samples" / "demo_scene"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "HOST": "127.0.0.1",
        "PORT": str(port),
        "VAULT_DIR": str(vault_dir),
        "DATA_DIR": str(data_dir),
        "SAMPLES_DIR": str(REPO_ROOT / "samples"),
        "RECONSTRUCTION_ENGINE": "mock",
        "REQUIRE_AUTH": "true",
        "AUTO_START_TUNNEL": "false",
        "COLAB_ENABLED": "false",
        "REQUIRE_VAULT_AUTH": "true",
        "ADVERTISED_HOST": "127.0.0.1",
        "ADVERTISED_PORT": str(port),
        "KEEP_AWAKE": "false",
        "PAIRING_TOKEN": token,
        "SEED_DEMO_SCENE": "false",
        "PRINT_QR_ON_STARTUP": "false",
        "MOCK_STAGE_DELAY_SEC": "0.05",
    })
    if BUNDLED:
        env.update(KEEPSPACE_DEMO_DIR=str(BUNDLE / "samples/demo_scene"),
                   PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1", PYTHONPATH=str(WORKER_DIR))
    # Drain logs to a file. A full Windows pipe can otherwise stall the server mid-test.
    log_path = data_dir.parent / f"worker-{port}.log"
    with log_path.open("w", encoding="utf-8") as log:
        proc = subprocess.Popen(
            [pick_worker_python(), "run.py"], cwd=str(WORKER_DIR), env=env,
            stdout=log, stderr=subprocess.STDOUT, text=True,
        )
    worker = TestWorker(proc, f"http://127.0.0.1:{port}", shutdown_key)
    start = time.monotonic()
    deadline = start + 30
    previous = ""
    try:
        with httpx.Client(base_url=worker.url, timeout=2, trust_env=False) as probe:
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise RuntimeError(f"Worker exited prematurely ({proc.returncode}): " +
                                       log_path.read_text(encoding="utf-8", errors="replace")[-1600:])
                try:
                    message = progress.read_text(encoding="utf-8")
                    if message and message != previous:
                        previous = message
                        deadline = min(start + 180, time.monotonic() + 90)
                except (OSError, UnicodeError):
                    pass
                try:
                    if probe.get("/api/health").status_code == 200:
                        info = probe.get("/api/pairing/info").json()
                        if (info.get("token") != token or info.get("engine") != "mock"
                                or Path(info.get("vault_path", "")).resolve() != vault_dir.resolve()):
                            raise RuntimeError("Unexpected Worker identity. Refusing to run write tests.")
                        worker.ready = True
                        return worker
                except httpx.TransportError:
                    pass
                time.sleep(0.25)
        raise RuntimeError(f"Worker readiness timed out ({previous or 'no progress'}): " +
                           log_path.read_text(encoding="utf-8", errors="replace")[-1600:])
    except BaseException:
        stop_worker(worker)
        raise


def stop_worker(worker: TestWorker) -> None:
    proc = worker.process
    if proc.poll() is not None:
        return
    if worker.ready:
        try:
            response = httpx.post(
                worker.url + "/api/internal/shutdown",
                headers={"X-KeepSpace-Shutdown-Secret": worker.shutdown_key},
                timeout=3, trust_env=False,
            )
            if response.status_code == 202:
                proc.wait(timeout=12)
                return
        except (httpx.TransportError, subprocess.TimeoutExpired):
            pass
    # A Windows venv may launch the interpreter through a redirector.
    # Terminating only that wrapper leaves the isolated gallery locked.
    try:
        children = psutil.Process(proc.pid).children(recursive=True)
    except psutil.NoSuchProcess:
        children = []
    for child in reversed(children):
        try:
            child.terminate()
        except psutil.NoSuchProcess:
            pass
    proc.terminate()
    try:
        proc.wait(timeout=6)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=4)
    psutil.wait_procs(children, timeout=4)


def poll_job(client: httpx.Client, job_id: str, timeout_sec: float = 30.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_sec
    last_status = None
    while time.monotonic() < deadline:
        r = client.get(f"/api/jobs/{job_id}")
        assert r.status_code == 200, f"GET job failed: {r.status_code} {r.text}"
        data = r.json()
        if data["status"] != last_status:
            print(f"    [job {job_id}] status={data['status']} progress={data['progress']}%")
            last_status = data["status"]
        if data["status"] in ("COMPLETED", "FAILED", "CANCELLED"):
            return data
        time.sleep(0.15)
    raise TimeoutError(f"Job {job_id} did not finish within {timeout_sec}s")


def main(*, scratch: Path | None = None) -> int:
    print("============================================================")
    print("  KeepSpace End-to-End Verification (AC-01 / AC-02 / AC-04)", "bundled" if BUNDLED else "source")
    print("============================================================")

    scratch = scratch or REPO_ROOT / "tmp"
    scratch.mkdir(parents=True, exist_ok=True)
    tmp_root = Path(tempfile.mkdtemp(prefix="keepspace_e2e_", dir=scratch))
    vault_dir = tmp_root / "vault"
    data_dir = tmp_root / "data"
    vault_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)

    proc1: TestWorker | None = None
    proc2: TestWorker | None = None

    try:
        # ------------------------------------------------------------------
        # Step 1: Launch Worker #1 & Verify Health / Auth / Pairing
        # ------------------------------------------------------------------
        port = find_free_port()
        base_url = f"http://127.0.0.1:{port}"
        print(f"[1/6] Starting Worker (MockEngine) on {base_url} ...")
        proc1 = start_worker(port, vault_dir, data_dir, token)

        with httpx.Client(base_url=base_url, timeout=15.0, trust_env=False) as anon:
            health = anon.get("/api/health")
            assert health.status_code == 200 and health.json()["mock_mode"] is True

            unauth = anon.get("/api/spaces")
            assert unauth.status_code == 401
            assert unauth.json()["error"]["code"] == "ERR_UNAUTHORIZED"

            pairing = anon.get("/api/pairing/info")
            assert pairing.status_code == 200
            pinfo = pairing.json()
            assert pinfo["token"] == token
            assert pinfo["engine"] == "mock"
        print("  PASS: Health, localhost pairing info, and 401 auth guard verified.")

        headers = {"X-KeepSpace-Token": token}
        with httpx.Client(base_url=base_url, headers=headers, timeout=15.0, trust_env=False) as client:
            # --------------------------------------------------------------
            # Step 2: Resumable Chunked Upload with Simulated Interruption (AC-04)
            # --------------------------------------------------------------
            print("[2/6] Verifying chunked resumable upload + disconnect/resume + SHA-256 (AC-04) ...")
            video_path = tmp_root / "sample_capture.mp4"
            video_bytes = generate_test_video(video_path)
            full_sha256 = hashlib.sha256(video_bytes).hexdigest()
            chunk_size = max(1024, min(65536, len(video_bytes) // 4))
            chunks = [video_bytes[i : i + chunk_size] for i in range(0, len(video_bytes), chunk_size)]
            assert len(chunks) >= 3, f"Expected >= 3 chunks, got {len(chunks)}"

            init_res = client.post(
                "/api/uploads/init",
                json={
                    "filename": "dorm_tour.mp4",
                    "total_size": len(video_bytes),
                    "chunk_size": chunk_size,
                    "title": "大四 402 寝室 E2E",
                    "location": {"name": "东区宿舍 402", "lat": 31.2304, "lng": 121.4737},
                    "extract_audio": True,
                    "preset": "balanced",
                    "duration_sec": 30.0,
                },
            )
            assert init_res.status_code == 201, init_res.text
            init_data = init_res.json()
            upload_id = init_data["upload_id"]
            assert init_data["total_chunks"] == len(chunks)
            receipt_url = f"/api/uploads/{upload_id}/receipt"
            assert client.get(receipt_url).status_code == 404

            # Cancelling an independent, unfinished transfer must neither
            # enqueue a job nor affect another original from the same phone.
            spare = client.post("/api/uploads/init", json={"filename": "spare.mp4", "total_size": 3})
            assert spare.status_code == 201, spare.text
            spare_url = "/api/uploads/" + spare.json()["upload_id"]
            assert client.put(spare_url + "/chunk/0", content=b"abc").status_code == 200
            assert client.delete(spare_url).json()["cleaned"] is True
            assert client.post(spare_url + "/complete", json={}).status_code == 410

            # Upload first 2 chunks, then simulate disconnect
            for idx in (0, 1):
                c_sha = hashlib.sha256(chunks[idx]).hexdigest()
                r = client.put(
                    f"/api/uploads/{upload_id}/chunk/{idx}",
                    content=chunks[idx],
                    headers={"Content-Type": "application/octet-stream", "X-Chunk-SHA256": c_sha},
                )
                assert r.status_code == 200, r.text

            # Simulated reconnect: query server state
            status_res = client.get(f"/api/uploads/{upload_id}")
            assert status_res.status_code == 200
            received = status_res.json()["received_chunks"]
            assert received == [0, 1], f"Expected [0, 1], got {received}"

            # Idempotent retry of chunk 1 + remaining chunks
            for idx in range(1, len(chunks)):
                r = client.put(
                    f"/api/uploads/{upload_id}/chunk/{idx}",
                    content=chunks[idx],
                    headers={"Content-Type": "application/octet-stream"},
                )
                assert r.status_code == 200, r.text

            # Verify wrong SHA-256 is rejected
            bad_complete = client.post(
                f"/api/uploads/{upload_id}/complete",
                json={"sha256": "0" * 64},
            )
            assert bad_complete.status_code == 400
            assert bad_complete.json()["error"]["code"] == "ERR_CHECKSUM_MISMATCH"

            # Complete with true SHA-256
            ok_complete = client.post(
                f"/api/uploads/{upload_id}/complete",
                json={"sha256": full_sha256},
            )
            assert ok_complete.status_code == 200, ok_complete.text
            comp_data = ok_complete.json()
            job_id = comp_data["job_id"]
            space_id = comp_data["space_id"]
            assert comp_data["sha256"] == full_sha256
            print(f"  PASS: Resumed {len(chunks)} chunks & verified SHA-256 -> job={job_id}, space={space_id}")

            # --------------------------------------------------------------
            # Step 3: Poll Mock Reconstruction & Validate Vault Artifacts (AC-02)
            # --------------------------------------------------------------
            print("[3/6] Polling MockEngine reconstruction to COMPLETED (AC-02) ...")
            final_job = poll_job(client, job_id)
            assert final_job["status"] == "COMPLETED", f"Job failed: {final_job}"
            assert final_job["progress"] == 100.0
            final_receipt = comp_data | {"active_job_id": None, "status": "COMPLETED"}
            assert client.get(receipt_url).json() == final_receipt
            assert client.delete(f"/api/uploads/{upload_id}").status_code == 409

            space_dir = vault_dir / space_id
            manifest_file = space_dir / "manifest.json"
            assert manifest_file.is_file(), "Missing manifest.json"
            manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
            assert manifest["schema_version"] == "1.0"
            assert manifest["id"] == space_id
            assert manifest["title"] == "大四 402 寝室 E2E"
            splat_file = space_dir / manifest["assets"]["splat"]
            assert splat_file.is_file() and splat_file.stat().st_size > 100_000
            assert splat_file.read_bytes().startswith(b"ply\n")
            assert (space_dir / manifest["assets"]["cover"]).is_file()
            assert (space_dir / manifest["assets"]["raw_video"]).is_file()

            # Check static /vault/* route
            static_ply = client.get(f"/vault/{space_id}/{manifest['assets']['splat']}")
            assert static_ply.status_code == 200
            assert len(static_ply.content) == splat_file.stat().st_size
            print("  PASS: Vault artifacts & /vault/* static asset serving verified.")

            # --------------------------------------------------------------
            # Step 4: Attachments, Memory Pins, Default Camera, & Re-compute
            # --------------------------------------------------------------
            print("[4/6] Writing Memory Pin + attachment + default camera + recompute ...")
            att_res = client.post(
                f"/api/spaces/{space_id}/attachments",
                files={"file": ("desk.jpg", make_tiny_jpeg(), "image/jpeg")},
            )
            assert att_res.status_code == 201, att_res.text
            att_path = att_res.json()["path"]

            pin_payload = {
                "pins": [
                    {
                        "id": "pin_e2e_01",
                        "position": [-0.45, 0.92, -1.05],
                        "title": "论文书桌",
                        "note": "E2E 端到端持久化校验锚点。",
                        "photos": [att_path],
                        "created_at": "2026-12-22T23:40:00+08:00",
                    }
                ]
            }
            pin_res = client.patch(f"/api/spaces/{space_id}/pins", json=pin_payload)
            assert pin_res.status_code == 200, pin_res.text
            assert len(pin_res.json()["pins"]) == 1

            cam_res = client.patch(
                f"/api/spaces/{space_id}",
                json={
                    "initial_camera": {
                        "position": [2.0, 1.7, 2.8],
                        "target": [0.0, 0.8, -0.2],
                        "up": [0.0, 1.0, 0.0],
                        "fov": 52,
                    }
                },
            )
            assert cam_res.status_code == 200, cam_res.text

            recon_res = client.post(
                f"/api/spaces/{space_id}/reconstruct",
                json={"engine": "mock", "preset": "high"},
            )
            assert recon_res.status_code == 200, recon_res.text
            recon_job = poll_job(client, recon_res.json()["job_id"])
            assert recon_job["status"] == "COMPLETED"
            assert (space_dir / f"{manifest['assets']['splat']}.bak").is_file(), "Expected .bak backup on recompute"

            after_recon = client.get(f"/api/spaces/{space_id}").json()
            assert len(after_recon["pins"]) == 1
            assert after_recon["pins"][0]["id"] == "pin_e2e_01"
            assert after_recon["reconstruction"]["preset"] == "high"
            proof = client.get(f"/api/spaces/{space_id}/cache-proof?include_original=true").json()
            assert proof["engine"] == "mock" and proof["partial"] is False
            assert proof["completed_job_id"] == recon_job["job_id"] and proof["capture_id"] == job_id
            assert proof["raw_sha256"] == full_sha256
            print("  PASS: Pins, attachments, default camera, and recompute (.bak + pin preservation) verified.")

        # ------------------------------------------------------------------
        # Step 5: Delete SQLite DB & Restart Worker -> Zero Data Loss (AC-01)
        # ------------------------------------------------------------------
        print("[5/6] Deleting keepspace.db and restarting fresh Worker (AC-01) ...")
        stop_worker(proc1)
        proc1 = None

        db_file = data_dir / "keepspace.db"
        assert db_file.exists(), f"Expected SQLite DB at {db_file}"
        db_file.unlink()
        for suffix in ("-wal", "-shm"):
            sidecar = data_dir / f"keepspace.db{suffix}"
            if sidecar.exists():
                sidecar.unlink()
        assert not db_file.exists()

        port2 = find_free_port()
        base_url2 = f"http://127.0.0.1:{port2}"
        proc2 = start_worker(port2, vault_dir, data_dir, token)

        with httpx.Client(base_url=base_url2, headers=headers, timeout=15.0, trust_env=False) as client2:
            spaces_res = client2.get("/api/spaces")
            assert spaces_res.status_code == 200
            spaces = spaces_res.json()["spaces"]
            assert len(spaces) == 1
            assert spaces[0]["id"] == space_id
            assert spaces[0]["pin_count"] == 1

            detail = client2.get(f"/api/spaces/{space_id}").json()
            assert detail["title"] == "大四 402 寝室 E2E"
            assert detail["pins"][0]["id"] == "pin_e2e_01"
            assert detail["pins"][0]["photos"] == [att_path]
            assert client2.get(receipt_url).json() == final_receipt
            assert client2.get("/api/jobs").json()["jobs"] == []

            att_fetch = client2.get(f"/vault/{space_id}/{att_path}")
            assert att_fetch.status_code == 200 and len(att_fetch.content) > 10
        print("  PASS: Vault-First recovery after SQLite deletion verified (zero data loss)!")

        print("[6/6] ALL END-TO-END CHECKS PASSED (AC-01, AC-02, AC-04)!")
        return 0
    finally:
        if proc1 is not None:
            stop_worker(proc1)
        if proc2 is not None:
            stop_worker(proc2)
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
