"""Authentication, pairing access rules, pin limit enforcement, and job cancellation tests."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import httpx

from app.main import create_app
from tests.conftest import TEST_TOKEN, auth_headers, make_settings, upload_payload, worker_client


def test_token_authentication_and_pairing_access(tmp_path: Path) -> None:
    cfg = make_settings(tmp_path, seed_demo_scene=True)
    app = create_app(cfg)

    with worker_client(app) as client:
        # Health is always public
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"
        assert health.json()["mock_mode"] is True

        # Protected routes reject missing or invalid token with standard error envelope
        unauth = client.get("/api/spaces")
        assert unauth.status_code == 401
        assert unauth.json()["error"]["code"] == "ERR_UNAUTHORIZED"

        wrong = client.get("/api/spaces", headers={"X-KeepSpace-Token": "ks_wrong"})
        assert wrong.status_code == 401
        assert wrong.json()["error"]["code"] == "ERR_UNAUTHORIZED"

        # Both X-KeepSpace-Token and Authorization: Bearer are accepted
        ok_header = client.get("/api/spaces", headers={"X-KeepSpace-Token": TEST_TOKEN})
        assert ok_header.status_code == 200

        ok_bearer = client.get(
            "/api/spaces", headers={"Authorization": f"Bearer {TEST_TOKEN}"}
        )
        assert ok_bearer.status_code == 200

        # Localhost access to /api/pairing/info works without token
        local_pair = client.get("/api/pairing/info")
        assert local_pair.status_code == 200
        pair_json = local_pair.json()
        assert pair_json["token"] == TEST_TOKEN
        qr = json.loads(pair_json["qr_payload"])
        assert qr["type"] == "keepspace_pair"
        assert qr["version"] == 2
        assert qr["url"] == pair_json["base_url"]
        assert qr["token"] == TEST_TOKEN

    # Remote LAN client MUST supply valid token for /api/pairing/info
    async def _check_remote_pairing() -> None:
        transport = httpx.ASGITransport(app=app, client=("192.168.1.99", 54321))
        async with httpx.AsyncClient(transport=transport, base_url="http://192.168.1.10:8787") as ac:
            r_unauth = await ac.get("/api/pairing/info")
            assert r_unauth.status_code == 401
            assert r_unauth.json()["error"]["code"] == "ERR_UNAUTHORIZED"

            r_ok = await ac.get("/api/pairing/info", headers=auth_headers())
            assert r_ok.status_code == 200

    asyncio.run(_check_remote_pairing())


def test_pin_limit_exceeded_returns_400(tmp_path: Path) -> None:
    cfg = make_settings(tmp_path, seed_demo_scene=True)
    headers = auth_headers()
    too_many_pins = [
        {
            "id": f"pin_{i:03d}",
            "position": [0.0, 0.5, 0.0],
            "title": f"Pin {i}",
            "note": "",
            "photos": [],
            "created_at": "2026-12-23T15:00:00+08:00",
        }
        for i in range(101)
    ]

    with worker_client(create_app(cfg)) as client:
        res = client.patch(
            "/api/spaces/demo_scene/pins",
            json={"pins": too_many_pins},
            headers=headers,
        )
        assert res.status_code == 400
        assert res.json()["error"]["code"] == "ERR_PIN_LIMIT_EXCEEDED"


def test_job_cancellation_aborts_running_job(tmp_path: Path) -> None:
    cfg = make_settings(tmp_path, seed_demo_scene=False, mock_stage_delay_sec=0.4)
    headers = auth_headers()

    with worker_client(create_app(cfg)) as client:
        comp = upload_payload(
            client,
            headers,
            b"cancel_me_video_" * 256,
            chunk_size=1024,
            title="Cancel Test Space",
        )
        job_id = comp["job_id"]

        # Cancel immediately while job is queued/running
        del_res = client.delete(f"/api/jobs/{job_id}", headers=headers)
        assert del_res.status_code == 200
        assert del_res.json()["status"] == "CANCELLED"

        # Give worker thread a moment to unwind and confirm it stays CANCELLED
        time.sleep(0.15)
        job_res = client.get(f"/api/jobs/{job_id}", headers=headers)
        assert job_res.status_code == 200
        assert job_res.json()["status"] == "CANCELLED"

        # List jobs endpoint includes cancelled job
        list_res = client.get("/api/jobs", params={"status": "CANCELLED"}, headers=headers)
        assert list_res.status_code == 200
        assert any(j["job_id"] == job_id for j in list_res.json()["jobs"])


def test_pairing_token_persists_across_restarts(tmp_path: Path) -> None:
    """When PAIRING_TOKEN is unset, token is generated once and persisted in data/pairing_token.txt."""
    cfg = make_settings(tmp_path, pairing_token=None, seed_demo_scene=False)

    with worker_client(create_app(cfg)) as client1:
        token1 = client1.get("/api/pairing/info").json()["token"]
        assert token1.startswith("ks_")
        assert (cfg.resolved_data_dir / "pairing_token.txt").is_file()

    with worker_client(create_app(cfg)) as client2:
        token2 = client2.get("/api/pairing/info").json()["token"]
        assert token2 == token1

