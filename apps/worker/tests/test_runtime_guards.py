"""Security, isolated runtime and resource guard regressions."""

import json
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, PropertyMock

import pytest
from pydantic import ValidationError

from app import pairing
from app.config import REPO_ROOT, Settings
from app.engines import base, colab_engine
from app.errors import _http_status_to_code
from app.main import create_app
from app.media import VideoMetadata
from app.schemas import MemoryPin, UploadInitRequest
from app.services import job_runner, upload_service
from tests.conftest import auth_headers, make_settings, worker_client
from tests.test_pipeline_resilience import context
from tests.test_worker_transactions import seed


def test_shared_pre_auth_guard_never_runs_any_hmac(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    peer = "192.0.2.7"
    manager = app.state.pairing
    with worker_client(app, client_host=peer) as client:
        for i in range(20):
            response = client.get("/api/spaces", headers={"CF-Connecting-IP": f"192.0.2.{i}"})
            assert response.status_code == 401
        fail = AssertionError("credentials checked after rate limit")
        monkeypatch.setattr(manager, "verify_token", Mock(side_effect=fail))
        monkeypatch.setattr(manager, "verify_vault_signature", Mock(side_effect=fail))
        monkeypatch.setattr(type(manager), "vault_session", PropertyMock(side_effect=fail))
        for path in ("/api/spaces", "/vault/room/scene.ply"):
            response = client.get(path, headers=auth_headers() | {"Cookie": "ks_vault_session=x"})
            assert response.status_code == 429
            assert response.json()["error"]["code"] == "ERR_RATE_LIMITED"


@pytest.mark.parametrize("peer,running,explicit,forward", [
    ("127.0.0.1", False, "", False),
    ("::1", True, "", True),
    ("192.0.2.1", True, "", False),
    ("192.0.2.1", False, "192.0.2.1, 192.0.2.2", True),
])
def test_forwarding_requires_trusted_peer(tmp_path, peer, running, explicit, forward):
    app = create_app(make_settings(tmp_path, trusted_proxies=explicit))
    with worker_client(app, client_host=peer) as client:
        app.state.remote_access.tunnel.tunnel_state = "running" if running else "stopped"
        assert client.get("/api/spaces", headers={"CF-Connecting-IP": "203.0.113.5"}).status_code == 401
        assert list(app.state.pairing.rate_limiter._failures) == ["203.0.113.5" if forward else peer]


def test_limiter_bounded_failure_order_and_expiry(monkeypatch):
    clock = Mock(return_value=0)
    monkeypatch.setattr(pairing, "monotonic", clock)
    limiter = pairing.AuthRateLimiter()
    for i in range(4096):
        limiter.record_failure(str(i))
    limiter.record_failure("0")
    limiter.record_failure("A" * 8192)
    assert len(limiter._failures) == 4096 and "0" in limiter._failures and "1" not in limiter._failures
    assert "a" * 128 in limiter._failures
    clock.return_value = 60
    limiter.check_allowed("0")
    assert not limiter._failures


@pytest.mark.parametrize("host", ["127.0.0.1", "::1", "192.0.2.9", "testclient"])
def test_shutdown_secret_and_tcp_peer(tmp_path, monkeypatch, host):
    monkeypatch.setenv("KEEPSPACE_SHUTDOWN_SECRET", "control")
    app = create_app(make_settings(tmp_path, require_auth=False))
    server = app.state.uvicorn_server = SimpleNamespace(should_exit=False)
    path = "/api/internal/shutdown"
    header = {"X-KeepSpace-Shutdown-Secret": "control"}
    assert _http_status_to_code(403) == "ERR_FORBIDDEN"
    with worker_client(app, client_host=host) as client:
        for headers in ({}, {"X-KeepSpace-Shutdown-Secret": "wrong"},
                        *(header | {proxy: ""} for proxy in ("CF-Connecting-IP", "X-Forwarded-For", "Forwarded"))):
            response = client.post(path, headers=headers)
            assert response.status_code == 403 and response.json()["error"]["code"] == "ERR_FORBIDDEN"
            assert not server.should_exit
        response = client.post(path, headers=header)
        if host in ("127.0.0.1", "::1"):
            assert response.status_code == 202 and response.json() == {"status": "shutting_down"}
            assert server.should_exit
        else:
            assert response.status_code == 403 and not server.should_exit


def test_shutdown_disabled_and_signal_fallback(tmp_path, monkeypatch):
    send = Mock()
    monkeypatch.setattr(signal, "raise_signal", send)
    for secret in ("", "control"):
        monkeypatch.setenv("KEEPSPACE_SHUTDOWN_SECRET", secret)
        with worker_client(create_app(make_settings(tmp_path)), client_host="127.0.0.1") as client:
            result = client.post("/api/internal/shutdown", headers={"X-KeepSpace-Shutdown-Secret": secret})
            assert result.status_code == (202 if secret else 403)
    send.assert_called_once_with(signal.SIGINT)


def test_shutdown_signals_colab_before_http_drain(tmp_path, monkeypatch):
    (tmp_path / "test.mp4").write_bytes(b"local test input")
    monkeypatch.setenv("KEEPSPACE_SHUTDOWN_SECRET", "control")
    app = create_app(make_settings(tmp_path, colab_enabled=True))
    runner = app.state.job_runner
    started, cleaning, release = (threading.Event() for _ in range(3))

    def run(ctx):
        started.set()
        try:
            ctx.sleep_cancellable(10)
        finally:
            cleaning.set()
            release.wait(5)

    monkeypatch.setattr(job_runner, "get_engine", lambda _: SimpleNamespace(run=run))
    server = app.state.uvicorn_server = SimpleNamespace(should_exit=False)
    with worker_client(app, client_host="127.0.0.1") as client:
        runner.submit_upload_job(job_id="job_test", space_id="room", title="Room", captured_at="2026-12-01",
                                 location=None, engine_name="gsplat", preset="fast", extract_audio=False,
                                 raw_video_path=tmp_path / "test.mp4")
        try:
            assert started.wait(2)
            before = time.monotonic()
            res = client.post("/api/internal/shutdown", headers={"X-KeepSpace-Shutdown-Secret": "control"})
            assert res.status_code == 202 and server.should_exit and runner._stop_event.is_set()
            assert cleaning.wait(1) and time.monotonic() - before < 2
        finally:
            release.set()
    assert runner.get_job("job_test").error_code == "ERR_WORKER_STOPPED"


def test_http_drain_timeout(monkeypatch, tmp_path):
    import run

    monkeypatch.setattr(run, "app", create_app(make_settings(tmp_path)))
    server = Mock()
    monkeypatch.setattr(run.uvicorn, "Server", server)
    monkeypatch.setenv("KEEPSPACE_SHUTDOWN_SECRET", "control")
    run.main()
    assert server.call_args.args[0].timeout_graceful_shutdown == 5


def test_loopback_pairing_reports_exact_vault_path(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, vault_dir=tmp_path / "旅行 #2026" / ".." / "Photos#2026")
    app = create_app(cfg)
    monkeypatch.setattr(app.state.pairing, "available_engines", lambda: ["mock"])
    monkeypatch.setattr(pairing, "detect_gpu_info", lambda: "CPU")
    with worker_client(app, client_host="127.0.0.1") as client:
        res = client.get("/api/pairing/info", headers={"Host": "127.0.0.1"})
        assert res.status_code == 200
        assert res.json()["vault_path"] == (tmp_path / "Photos#2026").as_posix()


def test_standalone_dotenv_paths_and_demo(tmp_path, monkeypatch):
    root = tmp_path / "user data"
    demo = tmp_path / "bundle"
    demo.mkdir()
    (demo / "scene.ply").write_bytes(b"standalone demo")
    manifest = json.loads((REPO_ROOT / "samples/demo_scene/manifest.json").read_bytes())
    manifest["title"] = "Bundled sample"
    (demo / "manifest.json").write_text(json.dumps(manifest))
    for key in ("VAULT_DIR", "DATA_DIR", "NODE_NAME"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("KEEPSPACE_STANDALONE", "1")
    monkeypatch.setenv("KEEPSPACE_USER_DATA_DIR", str(root))
    monkeypatch.setenv("KEEPSPACE_DEMO_DIR", str(demo))
    assert Settings().resolved_data_dir == root / "data" and root.is_dir()
    override = root / "redirect" / ".." / "store"
    (root / ".env").write_text(f'NODE_NAME=Standalone\nPORT="9132"\nDATA_DIR={override}\n', encoding="utf-8-sig")
    monkeypatch.setenv("PORT", "9133")
    settings = Settings(seed_demo_scene=True, print_qr_on_startup=False, auto_start_tunnel=False,
                        keep_awake=False, ffmpeg_path="missing_ffmpeg")
    assert settings.node_name == "Standalone" and settings.port == 9133
    assert settings.resolved_vault_dir == root / "vault"
    assert settings.resolved_data_dir == root / "store"
    app = create_app(settings)
    with worker_client(app) as client:
        result = client.get("/api/spaces/demo_scene", headers=auth_headers(app.state.pairing.token))
        assert result.status_code == 200 and result.json()["title"] == "Bundled sample"
        assert (root / "vault/demo_scene/scene.ply").read_bytes() == b"standalone demo"
        session = app.state.upload_service.init_upload(UploadInitRequest(filename="a.mp4", total_size=1))
        app.state.upload_service.put_chunk(session.upload_id, 0, b"a")
        assert app.state.upload_service.get_upload(session.upload_id).received_bytes == 1
    monkeypatch.delenv("KEEPSPACE_STANDALONE")
    dev = Settings(_env_file=None)
    assert dev.resolved_data_dir != root / "store" and dev.keepspace_demo_dir is None


def test_background_probes_and_gsplat_wait(tmp_path, monkeypatch):
    (tmp_path / "test.mp4").write_bytes(b"local test input")
    release, recovering, banner, ran = (threading.Event() for _ in range(4))
    seeding = threading.Event()
    app = create_app(make_settings(tmp_path, print_qr_on_startup=True, seed_demo_scene=True, colab_enabled=True))
    runner = app.state.job_runner

    def block(event):
        event.set()
        release.wait(5)

    monkeypatch.setattr(job_runner, "recover_colab_leases", lambda _: block(recovering))
    monkeypatch.setattr(app.state.vault, "seed_demo_if_empty", lambda: block(seeding))
    monkeypatch.setattr(app.state.pairing, "print_startup_banner", lambda: block(banner))
    monkeypatch.setattr(job_runner, "get_engine", lambda _: SimpleNamespace(run=lambda ctx: ran.set()))
    before = time.monotonic()
    with worker_client(app) as client:
        try:
            assert client.get("/api/health").status_code == 200
            assert time.monotonic() - before < 1
            assert recovering.wait(1) and banner.wait(1) and seeding.wait(1)
            runner.submit_upload_job(job_id="job_test", space_id="room", title="Room", captured_at="2026-12-01",
                                     location=None, engine_name="gsplat", preset="fast", extract_audio=False,
                                     raw_video_path=tmp_path / "test.mp4")
            assert not ran.wait(0.3)
        finally:
            release.set()
        assert runner.colab_recovery_done.wait(2) and ran.wait(2)


@pytest.mark.parametrize("engine,grace", [("gsplat", 30.0), ("brush", 5.0)])
def test_shutdown_grace_by_engine(tmp_path, engine, grace):
    runner = create_app(make_settings(tmp_path)).state.job_runner
    runner._worker_thread = Mock()
    ctx = Mock(engine_name=engine)
    runner._active_contexts["job"] = ctx
    runner.shutdown()
    ctx.cancel.assert_called_once()
    runner._worker_thread.join.assert_called_once_with(timeout=grace)


def test_colab_availability_expires_on_both_outcomes(monkeypatch):
    clock = Mock(return_value=1)
    monkeypatch.setattr(colab_engine, "time", SimpleNamespace(monotonic=clock))
    probe = colab_engine._ColabProbe()
    run = Mock(side_effect=[FileNotFoundError(), SimpleNamespace(returncode=0), SimpleNamespace(returncode=1)])
    monkeypatch.setattr(colab_engine.subprocess, "run", run)
    for now, expected in ((1, False), (15.9, False), (16, True), (75.9, True), (76, False)):
        clock.return_value = now
        assert probe("Ubuntu") is expected
    assert run.call_count == 3


def test_custom_gsplat_budget(tmp_path):
    env = tmp_path / ".env"
    env.write_text("TARGET_FRAMES=89\nMAX_IMAGE_EDGE=1111\nMAX_SPLATS=222222\nSH_DEGREE=2\nBRUSH_ITERATIONS=4567")
    cfg = Settings(_env_file=env)
    params = cfg.resolve_preset_params("custom", engine="gsplat")
    assert params == dict(target_frames=89, max_image_edge=1111, max_splats=222222, iterations=4567, sh_degree=2)


def test_vault_locked_delete_and_deferred_sweep(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    space = seed(cfg)
    app = create_app(cfg)
    for name in (".deleting-crashed", ".export-crashed", ".other"):
        (space.parent / name).mkdir()
    with worker_client(app, headers=auth_headers()) as client:
        assert {p.name for p in space.parent.iterdir()} == {"room", ".other", ".keepspace.lock"}
        with monkeypatch.context() as patch:
            patch.setattr(Path, "rename", Mock(side_effect=PermissionError()))
            result = client.delete("/api/spaces/room")
            assert result.status_code == 409 and result.json()["error"]["code"] == "ERR_SPACE_BUSY"
            assert space.exists()
        with monkeypatch.context() as patch:
            patch.setattr("app.vault.shutil.rmtree", Mock(side_effect=PermissionError()))
            assert client.delete("/api/spaces/room").status_code == 200
            assert not space.exists() and list(space.parent.glob(".deleting-*"))
    with worker_client(app):
        assert {p.name for p in space.parent.iterdir()} == {".other", ".keepspace.lock"}


def test_upload_expiry_without_sweep(tmp_path):
    app = create_app(make_settings(tmp_path))
    with worker_client(app, headers=auth_headers()) as client:
        body = {"filename": "a.mp4", "total_size": 1}
        uid = client.post("/api/uploads/init", json=body).json()["upload_id"]
        url = f"/api/uploads/{uid}"
        assert client.put(url + "/chunk/0", content=b"x").status_code == 200
        with closing(sqlite3.connect(app.state.settings.db_path)) as db:
            db.execute("UPDATE uploads SET expires_at='2000-01-01T00:00:00Z'")
            db.commit()
        for response in (client.get(url), client.put(url + "/chunk/0", content=b"x"), client.post(url + "/complete")):
            assert response.status_code == 410 and response.json()["error"]["code"] == "ERR_UPLOAD_EXPIRED"
        assert not app.state.db.list_jobs()


def test_probe_duration_even_with_gps_and_remaining_bytes(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    monkeypatch.setattr(upload_service, "probe_video_metadata", lambda *_: VideoMetadata(duration=180.01))
    with worker_client(app, headers=auth_headers()) as client:
        body = {"filename": "a.mp4", "total_size": 1100, "chunk_size": 1024,
                "duration_sec": 12, "location": {"lat": 1, "lng": 2}}
        uid = client.post("/api/uploads/init", json=body).json()["upload_id"]
        url = f"/api/uploads/{uid}"
        assert client.put(url + "/chunk/1", content=b"a" * 76).status_code == 200
        monkeypatch.setattr(upload_service, "get_free_disk_bytes", lambda _: 4323)
        res = client.post("/api/uploads/init", json=body)
        assert res.status_code == 507 and res.json()["error"]["details"]["free_bytes"] == 2199
        assert client.put(url + "/chunk/0", content=b"a" * 1024).status_code == 200
        res = client.post(url + "/complete")
        assert res.status_code == 400 and res.json()["error"]["code"] == "ERR_VIDEO_TOO_LONG"
        assert not app.state.db.list_jobs()


def test_photo_content_paths_and_dates(tmp_path):
    cfg = make_settings(tmp_path)
    space = seed(cfg)
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        for name, data in (("fake.jpg", b"not a photo"), ("bad.png", (space / "cover.jpg").read_bytes())):
            res = client.post("/api/spaces/room/attachments", files={"file": (name, data)})
            assert res.status_code == 422
        assert not (space / "attachments").exists()
    pin = dict(id="p", title="Desk", position=[0, 1, 2], created_at="2026-12-23T13:00:00Z")
    assert MemoryPin(**pin, photos=["attachments/照片.jpg"])
    assert MemoryPin(**pin, photos=["attachments/IMG (1).jpg", "attachments/旅行 #2 (相机).WEBP"])
    for name in ("", ".jpg", "  .png", "a..b.jpg", "a/b.jpeg", "a\\b.png", "a:b.jpg",
                 "x\x00.jpg", "x\n.jpg", "x\x1f.jpg", "x\x7f.jpg", "x\x85.jpg", "x.svg", "x.jpg.exe"):
        with pytest.raises(ValidationError):
            MemoryPin(**pin, photos=["attachments/" + name])
    for photos in (["../photo.jpg"], ["attachments/../a.jpg"], ["attachments\\x.jpg"], ["https://x.test/p.jpg"],
                   ["attachments/" + "a" * 256 + ".jpg"], ["attachments/x.jpg"] * 6):
        with pytest.raises(ValidationError):
            MemoryPin(**pin, photos=photos)
    with pytest.raises(ValidationError):
        MemoryPin(**(pin | {"created_at": "yesterday"}))
    with pytest.raises(ValidationError):
        UploadInitRequest(filename="x", total_size=1, captured_at="2026-02-30")


def test_subprocess_isolation_and_posix_tree(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    spawn = Mock(wraps=subprocess.Popen)
    monkeypatch.setattr(base.subprocess, "Popen", spawn)
    assert ctx.run_subprocess([sys.executable, "-c", "import sys; assert not sys.stdin.read()"]) == 0
    assert spawn.call_args.kwargs["stdin"] == subprocess.DEVNULL
    assert spawn.call_args.kwargs["start_new_session"] == (os.name != "nt")
    monkeypatch.setattr(base.platform, "system", lambda: "Linux")
    kill = Mock()
    monkeypatch.setattr(base.os, "killpg", kill, raising=False)
    monkeypatch.setattr(base.signal, "SIGKILL", 9, raising=False)
    proc = Mock(pid=321)
    proc.poll.return_value = None
    base.kill_process_tree(proc)
    assert [c.args for c in kill.call_args_list] == [(321, signal.SIGTERM), (321, signal.SIGKILL)]
