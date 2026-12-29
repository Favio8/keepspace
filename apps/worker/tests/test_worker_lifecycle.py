"""Integration checks for startup, space transactions, and bounded log writes."""

import asyncio
import html
import os
import shutil
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock

import pytest

from app import vault
from app.engines.filters import count_ply_vertices
from app.main import create_app
from app.services import job_runner, upload_service
from tests.conftest import auth_headers, make_settings, worker_client
from tests.test_worker_transactions import seed


def test_onboarding_only_when_console_is_missing(tmp_path):
    cfg = make_settings(tmp_path)
    cfg.resolved_viewer_dist_dir.mkdir()
    with worker_client(create_app(cfg)) as client:
        res = client.get("/")
        assert res.status_code == 200 and res.headers["content-type"].startswith("text/html")
        for text in ("启动桌面控制台", "Desktop Console", "start.bat", "./start.sh",
                     "cd packages/viewer && npm install && npm run build",
                     'href="/api/health"', 'href="/api/pairing/info"', 'href="/docs"'):
            assert text in html.unescape(res.text)
    (cfg.resolved_viewer_dist_dir / "index.html").write_text("console")
    with worker_client(create_app(cfg)) as client:
        assert client.get("/").text == "console"


def test_delete_renames_before_removal_and_rejects_unknown(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    folder = seed(cfg)
    app = create_app(cfg)
    url = "/api/spaces/room"
    original = shutil.rmtree
    removed = []

    def observe(path, *args, **kwargs):
        if Path(path).parent == folder.parent:
            assert not folder.exists() and Path(path).name.startswith(".deleting-room-")
            assert (Path(path) / "manifest.json").exists()
            assert app.state.vault.list_spaces() == []
            removed.append(path)
        return original(path, *args, **kwargs)

    with worker_client(app) as client:
        assert client.delete(url).status_code == 401
        monkeypatch.setattr(shutil, "rmtree", observe)
        response = client.delete(url, headers=auth_headers())
        assert response.status_code == 200
        assert response.json() == {"deleted": True, "space_id": "room"}
        assert len(removed) == 1 and not removed[0].exists()
        missing = client.delete(url, headers=auth_headers())
        assert missing.status_code == 404 and missing.json()["error"]["code"] == "ERR_NOT_FOUND"


def room_with_raw(app):
    folder = seed(app.state.settings)
    manifest = app.state.vault.read_manifest("room")
    manifest.assets.raw_video = "capture.mp4"
    app.state.vault.write_manifest(manifest)
    (folder / "capture.mp4").write_bytes(b"raw")
    return folder


def test_concurrent_reconstruction_and_delete_are_guarded(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    folder = room_with_raw(app)
    release = threading.Event()
    barrier = threading.Barrier(2)

    def run(ctx):
        ctx.report_stage("TRAINING", 10)
        assert release.wait(5)
        ctx.report_stage("COMPLETED", 100)

    monkeypatch.setattr(job_runner, "get_engine", lambda _: Mock(run=run))
    with worker_client(app, headers=auth_headers()) as client, ThreadPoolExecutor(2) as pool:
        def submit(_):
            barrier.wait(5)
            return client.post("/api/spaces/room/reconstruct", json={})

        try:
            responses = sorted(pool.map(submit, range(2)), key=lambda res: res.status_code)
            assert responses[0].status_code == 200
            for res in (responses[1], client.delete("/api/spaces/room")):
                assert res.status_code == 409 and res.json()["error"]["code"] == "ERR_SPACE_BUSY"
            assert len(app.state.db.list_jobs()) == 1
            assert (folder / "capture.mp4").is_file()
        finally:
            release.set()
        app.state.job_runner._queue.join()
        assert client.delete("/api/spaces/room").status_code == 200


def test_startup_recovers_all_stages_and_sweeps_orphans(tmp_path):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    db = app.state.db
    folder = seed(cfg)
    active = ("QUEUED", "EXTRACTING", "SFM", "TRAINING", "EXPORTING")
    terminal = ("COMPLETED", "FAILED", "CANCELLED")
    jobs = cfg.resolved_data_dir / "jobs"
    recording = cfg.resolved_data_dir / "recordings/QUEUED/input.mov"
    recording.parent.mkdir(parents=True)
    recording.write_bytes(b"interrupted recording")
    for status in active + terminal:
        db.create_job(dict(job_id=status, space_id="room", title="room", engine="mock",
                           preset="fast", status=status, eta_sec=123, log_tail=["last line"]))
    for job_id in ("QUEUED", "FAILED", "unknown"):
        (jobs / job_id).mkdir(parents=True)
        (jobs / job_id / "input").write_bytes(b"orphan")
    from app.storage import create_scratch
    create_scratch(jobs / "known", "job")
    (jobs / "known/job.log").write_bytes(b"log")
    with worker_client(app):
        assert not (jobs / "known").exists() and folder.exists()
        for job_id in ("QUEUED", "FAILED", "unknown"):
            assert (jobs / job_id / "input").read_bytes() == b"orphan"
            assert "jobs/" + job_id in app.state.vault.recovery_folders
        assert recording.read_bytes() == b"interrupted recording"
        for status in active:
            row = db.get_job(status)
            assert row["status"] == "FAILED" and row["eta_sec"] is None
            assert row["error_code"] == "ERR_RECONSTRUCTION_FAILED"
            assert row["error_message"] == "Worker restarted while job was in progress"
            assert row["log_tail"] == ["last line"]
        for status in terminal:
            assert db.get_job(status)["status"] == status
            assert db.get_job(status)["error_code"] is None
        db.create_job(dict(job_id="new", space_id="room", title="room", engine="mock", preset="fast"))
        app.state.job_runner.start()
        assert db.get_job("new")["status"] == "QUEUED"


def test_upgrade_rescues_previous_worker_input_before_sweep(tmp_path):
    cfg = make_settings(tmp_path)
    scratch = cfg.resolved_data_dir / "jobs/job_123456789abc"
    inputs = scratch / "input"
    inputs.mkdir(parents=True)
    (inputs / "capture.mov").write_bytes(b"only copy")
    (inputs / "capture.mp4.merging").write_bytes(b"incomplete")
    (scratch / "log").write_bytes(b"scratch")
    with worker_client(create_app(cfg)):
        saved = cfg.resolved_data_dir / "recordings" / scratch.name
        assert {p.name: p.read_bytes() for p in saved.iterdir()} == {"input.mov": b"only copy"}
        assert not scratch.exists()


def test_subprocess_log_throttle_and_immediate_progress(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    room_with_raw(app)
    db = app.state.db
    clock = Mock(return_value=1.0)
    monkeypatch.setattr(job_runner, "monotonic", clock)
    writes = Mock(wraps=db.update_job)
    monkeypatch.setattr(db, "update_job", writes)
    opens = []
    real_open = Path.open

    def count_open(path, *args, **kwargs):
        if path.name == "job.log":
            opens.append(path)
        return real_open(path, *args, **kwargs)

    def run(ctx):
        ctx.report_stage("EXTRACTING", 1)
        ctx.run_subprocess([sys.executable, "-c", "for i in range(200): print(i)"])
        clock.return_value = 1.49
        ctx.log("before")
        clock.return_value = 1.5
        ctx.log("due")
        ctx.report_stage("EXTRACTING", 2)
        ctx.report_stage("SFM", 0)
        ctx.log("last")
        ctx.report_stage("COMPLETED", 100)

    monkeypatch.setattr(Path, "open", count_open)
    monkeypatch.setattr(job_runner, "get_engine", lambda _: Mock(run=run))
    with worker_client(app, headers=auth_headers()) as client:
        job = client.post("/api/spaces/room/reconstruct", json={}).json()["job_id"]
        app.state.job_runner._queue.join()
        row = db.get_job(job)
        assert row["status"] == "COMPLETED" and row["log_tail"][-1].endswith("last")
        assert len(row["log_tail"]) == 30 and row["log_tail"][-4].endswith("199")
        assert [c.kwargs["status"] for c in writes.call_args_list] == [
            "EXTRACTING", "EXTRACTING", "EXTRACTING", "SFM", "COMPLETED"
        ]
        assert writes.call_args_list[1].kwargs["log_tail"][-1].endswith("due")
        assert len(opens) <= 5


def test_external_manifest_and_raw_edits_invalidate_cached_list(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    folder = room_with_raw(app)
    service = app.state.vault
    load = Mock(wraps=vault.load_manifest)
    monkeypatch.setattr(vault, "load_manifest", load)
    assert service.list_spaces()[0].has_raw_video
    assert service.list_spaces("room")[0].title == "Room" and load.call_count == 1
    path = folder / "manifest.json"
    before = path.stat()
    path.write_bytes(path.read_bytes().replace(b'"Room"', b'"Hall"'))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns + 2_000_000_000))
    assert service.list_spaces()[0].title == "Hall" and load.call_count == 2
    raw = folder / "capture.mp4"
    raw.unlink()
    assert not service.list_spaces()[0].has_raw_video
    raw.touch()
    assert service.list_spaces()[0].has_raw_video
    shutil.rmtree(folder)
    assert service.list_spaces() == []


def test_title_validation_and_attachment_thread(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    seed(cfg)
    app = create_app(cfg)
    save = app.state.vault.save_attachment
    threads = []

    def wrapped(*args):
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        threads.append(threading.get_ident())
        return save(*args)

    monkeypatch.setattr(app.state.vault, "save_attachment", wrapped)
    with worker_client(app, headers=auth_headers()) as client:
        request = {"filename": "one.mp4", "total_size": 1}
        for title in ("", " \t\n"):
            assert client.patch("/api/spaces/room", json={"title": title}).status_code == 422
            assert client.post("/api/uploads/init", json={**request, "title": title}).status_code == 422
        assert client.patch("/api/spaces/room", json={"title": " Room "}).json()["title"] == "Room"
        uid = client.post("/api/uploads/init", json={**request, "title": " Clip "}).json()["upload_id"]
        assert app.state.db.get_upload(uid)["title"] == "Clip"
        photo = (cfg.resolved_vault_dir / "room/cover.jpg").read_bytes()
        res = client.post("/api/spaces/room/attachments", files={"file": ("pic.jpg", photo)})
        assert res.status_code == 201 and len(threads) == 1


def test_periodic_upload_cleanup_and_data_disk_guard(tmp_path, monkeypatch):
    clock = Mock(return_value=10.0)
    monkeypatch.setattr(upload_service, "monotonic", clock)
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    cleanup = Mock(wraps=app.state.upload_service.cleanup_expired_uploads)
    monkeypatch.setattr(app.state.upload_service, "cleanup_expired_uploads", cleanup)
    request = {"filename": "a.mp4", "total_size": 100}
    with worker_client(app, headers=auth_headers()) as client:
        assert client.post("/api/uploads/init", json=request).status_code == 201
        assert cleanup.call_count == 1
        clock.return_value += 900
        monkeypatch.setattr(upload_service, "get_free_disk_bytes",
                            lambda path: 299 if path == cfg.resolved_data_dir else 10000)
        res = client.post("/api/uploads/init", json=request)
        assert cleanup.call_count == 2 and res.status_code == 507
        assert res.json()["error"]["details"]["required_bytes"] == 300
        assert res.json()["error"]["details"]["free_bytes"] == 99
        monkeypatch.setattr(upload_service, "_same_filesystem", lambda *_: False)
        assert client.post("/api/uploads/init", json=request).status_code == 507
        monkeypatch.setattr(upload_service, "get_free_disk_bytes", lambda _: 400)
        assert client.post("/api/uploads/init", json=request).status_code == 201
        monkeypatch.setattr(upload_service, "get_free_disk_bytes",
                            lambda path: 199 if path == cfg.resolved_vault_dir else 10000)
        res = client.post("/api/uploads/init", json=request)
        assert res.status_code == 507 and res.json()["error"]["details"]["required_bytes"] == 200


@pytest.mark.parametrize("with_manifest", [True, False])
def test_existing_demo_is_never_seeded(tmp_path, with_manifest):
    cfg = make_settings(tmp_path)
    folder = cfg.resolved_vault_dir / "demo_scene"
    folder.mkdir(parents=True)
    (folder / "scene.ply").write_bytes(b"original")
    if with_manifest:
        (folder / "manifest.json").write_bytes(b"{broken")
    before = {p.name: p.read_bytes() for p in folder.iterdir()}
    assert not create_app(cfg).state.vault.seed_demo_if_empty()
    assert before == {p.name: p.read_bytes() for p in folder.iterdir()}


@pytest.mark.parametrize("with_manifest", [True, False])
def test_missing_sample_ply_generates_valid_demo(tmp_path, with_manifest):
    cfg = make_settings(tmp_path, samples_dir=tmp_path / "samples", ffmpeg_path="absent_ffmpeg")
    if with_manifest:
        sample = cfg.resolved_samples_dir / "demo_scene"
        sample.mkdir(parents=True)
        shutil.copy2(make_settings(tmp_path).resolved_samples_dir / "demo_scene/manifest.json", sample)
    service = create_app(cfg).state.vault
    assert service.seed_demo_if_empty()
    manifest = service.read_manifest("demo_scene")
    ply = service.resolve_vault_file("demo_scene", manifest.assets.splat)
    assert count_ply_vertices(ply) == manifest.reconstruction.splat_count > 0
    assert len(ply.read_bytes().split(b"end_header\n")[1]) == manifest.reconstruction.splat_count * 56
    assert not service.seed_demo_if_empty()
