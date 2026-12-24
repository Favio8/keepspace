"""Shared pytest helpers and fixtures for KeepSpace Worker tests."""

from __future__ import annotations

import hashlib
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import httpx
from anyio.from_thread import start_blocking_portal
from fastapi import FastAPI

from app.config import REPO_ROOT, Settings

TEST_TOKEN = "ks_test_token_a1b2c3d4e5f6"


@contextmanager
def worker_client(
    app: FastAPI, *, headers: dict[str, str] | None = None, client_host: str = "testclient",
) -> Iterator[httpx.Client]:
    """Run the real ASGI app and lifespan on one loop using only HTTPX and AnyIO."""
    transport = httpx.ASGITransport(app=app, client=(client_host, 50000))

    async def dispatch(request: httpx.Request) -> httpx.Response:
        response = await transport.handle_async_request(request)
        return httpx.Response(response.status_code, headers=response.headers, content=await response.aread())

    with start_blocking_portal() as portal, portal.wrap_async_context_manager(app.router.lifespan_context(app)):
        bridge = httpx.MockTransport(lambda request: portal.call(dispatch, request))
        with httpx.Client(transport=bridge, base_url="http://testserver", headers=headers) as client:
            yield client


def make_settings(tmp_path: Path, **overrides: Any) -> Settings:
    """Build isolated Settings backed by tmp_path (never touches repo-root vault/)."""
    defaults: dict[str, Any] = {
        "vault_dir": tmp_path / "vault",
        "data_dir": tmp_path / "data",
        "samples_dir": REPO_ROOT / "samples",
        "viewer_dist_dir": tmp_path / "no_viewer_dist",
        "pairing_token": TEST_TOKEN,
        "require_auth": True,
        "require_vault_auth": True,
        "auto_start_tunnel": False,
        "cloudflare_tunnel_token": None,
        "remote_public_url": None,
        "keep_awake": False,
        "seed_demo_scene": False,
        "reconstruction_engine": "mock",
        "mock_stage_delay_sec": 0.02,
        "print_qr_on_startup": False,
    }
    defaults.update(overrides)
    return Settings(**defaults)


def auth_headers(token: str = TEST_TOKEN) -> dict[str, str]:
    return {"X-KeepSpace-Token": token}


def poll_job(
    client: httpx.Client,
    headers: dict[str, str],
    job_id: str,
    *,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Poll GET /api/jobs/{job_id} until it reaches a terminal state."""
    deadline = time.monotonic() + timeout
    last_payload: dict[str, Any] = {}
    while time.monotonic() < deadline:
        res = client.get(f"/api/jobs/{job_id}", headers=headers)
        assert res.status_code == 200, res.text
        last_payload = res.json()
        if last_payload["status"] in {"COMPLETED", "FAILED", "CANCELLED"}:
            return last_payload
        time.sleep(0.03)
    raise AssertionError(f"Job {job_id} did not finish within {timeout}s: {last_payload}")


def upload_payload(
    client: httpx.Client,
    headers: dict[str, str],
    data: bytes,
    *,
    chunk_size: int = 2048,
    filename: str = "capture.mp4",
    title: str = "Dorm Room 402",
    duration_sec: float = 32.0,
    extra_init: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute full chunked upload init -> chunks -> complete flow."""
    sha256_hex = hashlib.sha256(data).hexdigest()
    init_body: dict[str, Any] = {
        "filename": filename,
        "total_size": len(data),
        "chunk_size": chunk_size,
        "sha256": sha256_hex,
        "title": title,
        "duration_sec": duration_sec,
        "extract_audio": True,
        "preset": "balanced",
    }
    if extra_init:
        init_body.update(extra_init)

    init_res = client.post("/api/uploads/init", json=init_body, headers=headers)
    assert init_res.status_code == 201, init_res.text
    init_json = init_res.json()
    upload_id = init_json["upload_id"]
    total_chunks = init_json["total_chunks"]

    for idx in range(total_chunks):
        chunk = data[idx * chunk_size : (idx + 1) * chunk_size]
        chunk_hash = hashlib.sha256(chunk).hexdigest()
        put_res = client.put(
            f"/api/uploads/{upload_id}/chunk/{idx}",
            content=chunk,
            headers={**headers, "X-Chunk-SHA256": chunk_hash},
        )
        assert put_res.status_code == 200, put_res.text

    comp_res = client.post(
        f"/api/uploads/{upload_id}/complete",
        json={"sha256": sha256_hex},
        headers=headers,
    )
    assert comp_res.status_code == 200, comp_res.text
    return comp_res.json()
