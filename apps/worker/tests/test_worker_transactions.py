import hashlib
import json
import os
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import Mock

import pytest

from app import storage
from app.engines import exporter
from app.engines.base import FrameExtractionResult, PoseEstimationResult, TrainingResult
from app.errors import KeepSpaceError
from app.main import create_app
from app.schemas import UploadCompleteRequest, UploadInitRequest
from app.services import job_runner, upload_service
from tests.conftest import auth_headers, make_settings, poll_job, upload_payload, worker_client
from tests.test_pipeline_resilience import context
from tests.test_vault_recovery import _seed_space


def seed(cfg):
    _seed_space(cfg.resolved_vault_dir, "room", "Room", "2026-12-01", "Home", "Desk")
    return cfg.resolved_vault_dir / "room"


def test_concurrent_put_complete_and_durable_replay(tmp_path):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    data = b"a" * 4097
    with worker_client(app, headers=auth_headers()) as client, ThreadPoolExecutor(6) as pool:
        uid = client.post("/api/uploads/init", json={
            "filename": "capture.mp4", "total_size": len(data), "chunk_size": 1024,
        }).json()["upload_id"]
        url = "/api/uploads/" + uid
        for idx, length in [(0, 1023), (3, 1025), (4, 2), (4, 0)]:
            assert client.put(f"{url}/chunk/{idx}", content=b"a" * length).status_code == 422
        barrier = threading.Barrier(5)

        def put(i):
            barrier.wait(5)
            return client.put(f"{url}/chunk/{i}", content=data[i * 1024:(i + 1) * 1024])

        assert all(r.status_code == 200 for r in list(pool.map(put, range(5))))
        assert app.state.db.get_upload(uid)["received_chunks"] == list(range(5))

        def complete(i):
            barrier.wait(5)
            return client.post(url + "/complete", json={})

        results = list(pool.map(complete, range(5)))
        assert all(r.status_code == 200 for r in results)
        receipt = next(r.json() for r in results if r.json()["status"] == "QUEUED")
        assert receipt["active_job_id"] == receipt["job_id"] and receipt["archived"] is True
        for r in results:
            snapshot = r.json()
            assert snapshot["status"] in {"QUEUED", "EXTRACTING", "SFM", "TRAINING", "EXPORTING", "COMPLETED"}
            assert snapshot == receipt | {
                "status": snapshot["status"],
                "active_job_id": None if snapshot["status"] == "COMPLETED" else receipt["job_id"],
            }
        assert len(app.state.db.list_jobs()) == 1
        assert receipt["sha256"] == hashlib.sha256(data).hexdigest()
        assert poll_job(client, auth_headers(), receipt["job_id"])["status"] == "COMPLETED"
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        assert client.post(url + "/complete", json={}).json() == receipt | {"status": "COMPLETED", "active_job_id": None}
        assert client.post(url + "/complete", json={"sha256": "bad"}).status_code == 400
    assert not cfg.db_path.with_name("keepspace.db-wal").exists()
    assert not (cfg.resolved_data_dir / "recordings" / receipt["job_id"]).exists()
    assert (cfg.resolved_vault_dir / receipt["space_id"] / "raw/capture.mp4").read_bytes() == data
    cfg.db_path.unlink()


def test_failed_job_keeps_verified_video_through_restart(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    source = b"original recording"
    inputs = []

    def fail(ctx):
        inputs.append(ctx.raw_video_path)
        (ctx.work_dir / "scratch.tmp").write_bytes(b"partial")
        raise job_runner.EngineError("ERR_RECONSTRUCTION_FAILED", "interrupted")

    monkeypatch.setattr(job_runner, "get_engine", lambda _: Mock(run=fail))
    with worker_client(app) as client:
        result = upload_payload(client, auth_headers(), source, filename="clip.MOV")
        job = result["job_id"]
        recording = cfg.resolved_data_dir / "recordings" / job / "input.mov"
        assert recording.read_bytes() == source
        assert poll_job(client, auth_headers(), job)["status"] == "FAILED"
        assert inputs == [recording]
    assert not (cfg.resolved_data_dir / "jobs" / job).exists()
    with worker_client(create_app(cfg)):
        assert recording.read_bytes() == source


def test_fully_received_sessions_still_reserve_merge_bytes(tmp_path, monkeypatch):
    service = create_app(make_settings(tmp_path)).state.upload_service
    req = UploadInitRequest(filename="a.mp4", total_size=100)
    for _ in range(2):
        uid = service.init_upload(req).upload_id
        service.put_chunk(uid, 0, b"x" * 100)
    monkeypatch.setattr(upload_service, "get_free_disk_bytes", lambda _: 499)
    with pytest.raises(KeepSpaceError) as exc:
        service.init_upload(req)
    assert exc.value.status_code == 507 and exc.value.details["free_bytes"] == 299
    monkeypatch.setattr(upload_service, "get_free_disk_bytes", lambda _: 500)
    assert service.init_upload(req).upload_id


def test_recording_survives_same_size_archive_mismatch(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    engine = job_runner.get_engine("mock")
    run = engine.run

    def replace_archive(ctx):
        result = run(ctx)
        archive = ctx.vault_dir / ctx.space_id / result.manifest.assets.raw_video
        archive.unlink()
        archive.write_bytes(b"other")
        return result

    monkeypatch.setattr(engine, "run", replace_archive)
    monkeypatch.setattr(job_runner, "get_engine", lambda _: engine)
    with worker_client(app) as client:
        result = upload_payload(client, auth_headers(), b"video", extra_init={"extract_audio": False})
        app.state.job_runner._queue.join()
        assert (cfg.resolved_vault_dir / result["space_id"] / "raw/capture.mp4").read_bytes() == b"other"
        assert (cfg.resolved_data_dir / "recordings" / result["job_id"] / "input.mp4").read_bytes() == b"video"


def test_failed_submission_preserves_upload_and_init_checksum(tmp_path, monkeypatch):
    app = create_app(make_settings(tmp_path))
    service = app.state.upload_service
    uid = service.init_upload(UploadInitRequest(filename="v.mp4", total_size=1,
                              sha256=hashlib.sha256(b"a").hexdigest())).upload_id
    service.put_chunk(uid, 0, b"b")
    with pytest.raises(KeepSpaceError, match="checksum"):
        service.complete_upload(uid, UploadCompleteRequest(sha256=hashlib.sha256(b"b").hexdigest()))
    service.put_chunk(uid, 0, b"a")
    monkeypatch.setattr(app.state.db, "create_job", Mock(side_effect=OSError))
    with pytest.raises(OSError):
        service.complete_upload(uid, UploadCompleteRequest())
    assert service.get_upload(uid).received_bytes == 1
    assert app.state.db.get_upload_result(uid) is None
    assert not list(tmp_path.rglob("capture.mp4"))


def test_malformed_expiry_skips_unsafe_directories(tmp_path):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    service = app.state.upload_service
    uid = service.init_upload(UploadInitRequest(filename="v", total_size=1)).upload_id
    service.put_chunk(uid, 0, b"a")
    with closing(sqlite3.connect(cfg.db_path)) as conn:
        conn.execute("UPDATE uploads SET expires_at = ?", (b"broken",))
        conn.commit()
    assert service.cleanup_expired_uploads() == 1
    with pytest.raises(KeepSpaceError) as error:
        service.get_upload(uid)
    assert error.value.code == "ERR_UPLOAD_EXPIRED"
    with pytest.raises(KeepSpaceError):
        service.get_upload("../bad")


def test_invalid_manifest_isolation_range_and_cache(tmp_path):
    cfg = make_settings(tmp_path)
    folder = seed(cfg)
    raw = json.loads((folder / "manifest.json").read_bytes())
    for name in ("mismatch", "badpath", "broken", "nonfinite"):
        path = folder.parent / name
        path.mkdir()
        item = {**raw, "id": name}
        if name == "mismatch":
            item["id"] = "room"
        if name == "badpath":
            item["assets"] = {**raw["assets"], "raw_video": "bad\x00file"}
        if name == "nonfinite":
            item["reconstruction"] = {**raw["reconstruction"], "psnr": float("nan")}
        (path / "manifest.json").write_text("{" if name == "broken" else json.dumps(item))
    (folder / "ambient.m4a").write_bytes(b"abcdefgh")
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        assert [s["id"] for s in client.get("/api/spaces").json()["spaces"]] == ["room"]
        for path in ("..%5Cfile", "scene.ply%3Astream", "C%3A%5Cfile", ".stage", "scene.ply."):
            assert client.get("/vault/room/" + path).status_code == 422
        audio = "/vault/room/ambient.m4a"
        r = client.get(audio, headers={"range": "bytes=-3"})
        assert r.status_code == 206 and r.content == b"fgh"
        assert r.headers["content-range"] == "bytes 5-7/8"
        assert r.headers["content-type"] == "audio/mp4"
        assert r.headers["cache-control"] == "private, no-cache"
        assert client.get(audio, headers={"range": "bytes=100-"}).status_code == 416


def test_atomic_retry_and_failed_export_restore_previous_generation(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.is_reconstruct = True
    folder = seed(ctx.settings)
    backup = folder / "scene.ply.bak"
    backup.write_bytes(b"older")
    old = {p: p.read_bytes() for p in folder.iterdir()}
    target = ctx.work_dir / "scene.ply"
    target.write_bytes(b"new")
    cover = ctx.work_dir / "cover.jpg"
    cover.write_bytes(b"new cover")
    kwargs = dict(frames=FrameExtractionResult(tmp_path, [], cover, None),
                  poses=PoseEstimationResult(tmp_path, None, 1, 1),
                  training=TrainingResult(target, 5), duration_sec=1.)
    replace = os.replace
    failures = []

    def locked(src, dst):
        if dst.name == "manifest.json" and len(failures) < 7:
            failures.append(True)
            raise PermissionError("sharing violation")
        replace(src, dst)

    monkeypatch.setattr(storage.os, "replace", locked)
    with pytest.raises(PermissionError):
        exporter.finalize_space_export(ctx, **kwargs)
    assert {p: p.read_bytes() for p in folder.iterdir()} == old
    exporter.finalize_space_export(ctx, **kwargs)
    assert len(failures) == 7
    assert backup.read_bytes() == old[folder / "scene.ply"]
    assert (folder / "scene.ply").read_bytes() == b"new"
    assert not list(folder.parent.glob(".export-*"))


def test_cancel_before_new_space_commit_and_late_progress(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    ready, release = threading.Event(), threading.Event()
    write = exporter.atomic_write_manifest

    def blocked(*args):
        write(*args)
        ready.set()
        assert release.wait(5)

    monkeypatch.setattr(exporter, "atomic_write_manifest", blocked)
    with worker_client(app) as client:
        result = upload_payload(client, auth_headers(), b"video", extra_init={"extract_audio": False})
        job = result["job_id"]
        try:
            assert ready.wait(5)
            assert client.delete("/api/jobs/" + job, headers=auth_headers()).status_code == 200
            app.state.db.update_job(job, status="TRAINING", progress=91)
        finally:
            release.set()
        app.state.job_runner._queue.join()
        assert app.state.db.get_job(job)["status"] == "CANCELLED"
        assert (cfg.resolved_vault_dir / "_captures" / job / "input.mp4").read_bytes() == b"video"
        assert not (cfg.resolved_data_dir / "jobs" / job).exists()
        assert not (cfg.resolved_vault_dir / result["space_id"]).exists()
        assert not list(cfg.resolved_vault_dir.glob(".export-*"))


def test_patch_and_delete_during_reconstruction_commit(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    with worker_client(app, headers=auth_headers()) as client, ThreadPoolExecutor(2) as pool:
        result = upload_payload(client, auth_headers(), b"video", extra_init={"extract_audio": False})
        assert poll_job(client, auth_headers(), result["job_id"])["status"] == "COMPLETED"
        url = "/api/spaces/" + result["space_id"]
        entered, release = threading.Event(), threading.Event()
        write = exporter.atomic_write_manifest

        def blocked(*args):
            entered.set()
            assert release.wait(5)
            write(*args)

        monkeypatch.setattr(exporter, "atomic_write_manifest", blocked)
        job = client.post(url + "/reconstruct", json={"preset": "fast"}).json()["job_id"]
        pin = {"id": "p", "title": "Desk", "position": [0, 1, 0], "created_at": "2026-12-23"}
        try:
            assert entered.wait(5)
            for response in (client.delete(url), client.post(url + "/reconstruct", json={})):
                assert response.status_code == 409
                assert response.json()["error"]["code"] == "ERR_SPACE_BUSY"
            patch = pool.submit(client.patch, url + "/pins", json={"pins": [pin]})
            delete = pool.submit(client.delete, "/api/jobs/" + job)
            with pytest.raises(TimeoutError):
                patch.result(0.1)
        finally:
            release.set()
        assert patch.result(5).status_code == 200
        assert delete.result(5).status_code == 422
        assert poll_job(client, auth_headers(), job)["status"] == "COMPLETED"
        detail = client.get(url).json()
        assert detail["pins"][0]["title"] == "Desk"
        assert detail["reconstruction"]["preset"] == "fast"


def test_legacy_wal_reopens_in_delete_mode(tmp_path):
    cfg = make_settings(tmp_path)
    cfg.db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(cfg.db_path)) as conn:
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    app = create_app(cfg)
    app.state.db.init_db()
    with closing(sqlite3.connect(cfg.db_path)) as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
    cfg.db_path.unlink()


def test_oversized_stream_rejected_before_storage(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    monkeypatch.setattr("app.api.uploads.MAX_CHUNK_SIZE", 1024)
    with worker_client(app, headers=auth_headers()) as client:
        uid = client.post("/api/uploads/init", json={
            "filename": "video.mp4", "total_size": 1025, "chunk_size": 2048
        }).json()["upload_id"]
        response = client.put(f"/api/uploads/{uid}/chunk/0", content=b"v" * 1025)
        assert response.status_code == 422
        assert app.state.upload_service.get_upload(uid).received_bytes == 0
