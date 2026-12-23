"""AC-04: Chunked resumable upload, idempotency, checksum, duration, and disk guard tests."""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from app.main import create_app
from app.services import upload_service
from tests.conftest import auth_headers, make_settings, poll_job, worker_client


def test_chunked_upload_resume_idempotent_and_validation(tmp_path: Path) -> None:
    """AC-04: Partial upload -> status query -> resume -> checksum checks -> merged hash match."""
    cfg = make_settings(tmp_path, seed_demo_scene=False)
    headers = auth_headers()
    chunk_size = 2048
    payload = bytes((i * 31) % 256 for i in range(chunk_size * 3 + 777))
    expected_sha256 = hashlib.sha256(payload).hexdigest()

    with worker_client(create_app(cfg)) as client:
        init_res = client.post(
            "/api/uploads/init",
            json={
                "filename": "dorm_walk.mp4",
                "total_size": len(payload),
                "chunk_size": chunk_size,
                "title": "Resume Test Dorm",
                "duration_sec": 45.0,
            },
            headers=headers,
        )
        assert init_res.status_code == 201
        init_data = init_res.json()
        upload_id = init_data["upload_id"]
        assert init_data["total_chunks"] == 4
        assert init_data["received_chunks"] == []
        assert init_data["warnings"] == []

        # Upload chunks 0 and 1, then simulate disconnect
        for idx in (0, 1):
            chunk = payload[idx * chunk_size : (idx + 1) * chunk_size]
            res = client.put(
                f"/api/uploads/{upload_id}/chunk/{idx}",
                content=chunk,
                headers={**headers, "X-Chunk-SHA256": hashlib.sha256(chunk).hexdigest()},
            )
            assert res.status_code == 200

        # Query server state to resume
        status_res = client.get(f"/api/uploads/{upload_id}", headers=headers)
        assert status_res.status_code == 200
        st = status_res.json()
        assert st["status"] == "uploading"
        assert st["received_chunks"] == [0, 1]
        assert st["received_bytes"] == chunk_size * 2

        # Bad chunk SHA-256 must fail immediately with 400 ERR_CHECKSUM_MISMATCH
        bad_chunk_res = client.put(
            f"/api/uploads/{upload_id}/chunk/2",
            content=payload[2 * chunk_size : 3 * chunk_size],
            headers={**headers, "X-Chunk-SHA256": "0" * 64},
        )
        assert bad_chunk_res.status_code == 400
        assert bad_chunk_res.json()["error"]["code"] == "ERR_CHECKSUM_MISMATCH"

        # Idempotent re-upload of chunk 1
        chunk1 = payload[chunk_size : 2 * chunk_size]
        re_res = client.put(
            f"/api/uploads/{upload_id}/chunk/1",
            content=chunk1,
            headers=headers,
        )
        assert re_res.status_code == 200
        assert re_res.json()["received_chunks"] == [0, 1]

        # Completing while chunks 2 & 3 are missing returns 400 ERR_MISSING_CHUNKS
        miss_res = client.post(
            f"/api/uploads/{upload_id}/complete",
            json={"sha256": expected_sha256},
            headers=headers,
        )
        assert miss_res.status_code == 400
        miss_err = miss_res.json()["error"]
        assert miss_err["code"] == "ERR_MISSING_CHUNKS"
        assert miss_err["details"]["missing_chunks"] == [2, 3]

        # Resume remaining chunks 2 and 3
        for idx in (2, 3):
            chunk = payload[idx * chunk_size : (idx + 1) * chunk_size]
            res = client.put(f"/api/uploads/{upload_id}/chunk/{idx}", content=chunk, headers=headers)
            assert res.status_code == 200

        # Completing with wrong whole-file SHA-256 returns 400 ERR_CHECKSUM_MISMATCH
        bad_comp = client.post(
            f"/api/uploads/{upload_id}/complete",
            json={"sha256": "f" * 64},
            headers=headers,
        )
        assert bad_comp.status_code == 400
        assert bad_comp.json()["error"]["code"] == "ERR_CHECKSUM_MISMATCH"

        # Complete with valid SHA-256 succeeds and preserves byte-exact file
        ok_comp = client.post(
            f"/api/uploads/{upload_id}/complete",
            json={"sha256": expected_sha256},
            headers=headers,
        )
        assert ok_comp.status_code == 200
        comp_data = ok_comp.json()
        assert comp_data["sha256"] == expected_sha256

        job = poll_job(client, headers, comp_data["job_id"])
        assert job["status"] == "COMPLETED"
        raw_file = cfg.resolved_vault_dir / comp_data["space_id"] / "raw" / "capture.mp4"
        assert hashlib.sha256(raw_file.read_bytes()).hexdigest() == expected_sha256


def test_upload_duration_and_disk_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = make_settings(tmp_path, seed_demo_scene=False)
    headers = auth_headers()

    with worker_client(create_app(cfg)) as client:
        # > 180s -> 400 ERR_VIDEO_TOO_LONG
        too_long = client.post(
            "/api/uploads/init",
            json={
                "filename": "long.mp4",
                "total_size": 4096,
                "chunk_size": 2048,
                "title": "Too Long",
                "duration_sec": 181.5,
            },
            headers=headers,
        )
        assert too_long.status_code == 400
        assert too_long.json()["error"]["code"] == "ERR_VIDEO_TOO_LONG"

        # < 10s -> 201 Created with VIDEO_TOO_SHORT warning
        short = client.post(
            "/api/uploads/init",
            json={
                "filename": "short.mp4",
                "total_size": 4096,
                "chunk_size": 2048,
                "title": "Short Clip",
                "duration_sec": 6.0,
            },
            headers=headers,
        )
        assert short.status_code == 201
        assert "VIDEO_TOO_SHORT" in short.json()["warnings"]

        # Insufficient disk space (< 3 * total_size) -> 507 ERR_INSUFFICIENT_DISK
        monkeypatch.setattr(upload_service, "get_free_disk_bytes", lambda _p: 10_000)
        no_disk = client.post(
            "/api/uploads/init",
            json={
                "filename": "big.mp4",
                "total_size": 5_000,
                "chunk_size": 2048,
                "title": "No Disk",
            },
            headers=headers,
        )
        assert no_disk.status_code == 507
        assert no_disk.json()["error"]["code"] == "ERR_INSUFFICIENT_DISK"
