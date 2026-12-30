"""Upload receipts, explicit recovery, privacy and job admission use synthetic inputs only."""

import hashlib
import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock

import pytest

from app.engines import colab_engine
from app.errors import KeepSpaceError
from app.main import create_app
from app.media import VideoMetadata
from app.schemas import ReconstructRequest, UploadCompleteRequest, UploadInitRequest
from app.services import captures, upload_service
from app.vault import atomic_write_manifest
from tests.conftest import auth_headers, make_settings, poll_job, worker_client
from tests.test_worker_transactions import seed

VIDEO = b"synthetic test video"
SHA = hashlib.sha256(VIDEO).hexdigest()
COMPLETE = UploadCompleteRequest(sha256=SHA)


@pytest.fixture
def worker(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, _env_file=None, ffmpeg_path="missing-ffmpeg", mock_stage_delay_sec=0)
    monkeypatch.setattr(upload_service, "probe_video_metadata", lambda *_: VideoMetadata(duration=12))
    app = create_app(cfg)
    # Keep accepted tasks in memory for deterministic queue and DB assertions.
    monkeypatch.setattr(app.state.job_runner, "start", lambda **_: None)
    yield app.state
    app.state.db.close()


def receive(worker, **fields):
    service = worker.upload_service
    uid = service.init_upload(UploadInitRequest(
        filename="room.mp4", total_size=len(VIDEO), sha256=SHA, **fields,
    )).upload_id
    service.put_chunk(uid, 0, VIDEO)
    return uid


def interrupt_submission(worker, monkeypatch):
    uid = receive(worker)
    with monkeypatch.context() as patch:
        patch.setattr(worker.db, "create_job", Mock(side_effect=sqlite3.OperationalError("busy")))
        with pytest.raises(sqlite3.OperationalError):
            worker.upload_service.complete_upload(uid, COMPLETE)
    receipt = worker.upload_service._receipt(uid)
    assert not receipt.get("submitted") and not worker.db.get_upload_result(uid)
    assert worker.db.get_upload(uid)["status"] == "uploading"
    assert worker.upload_service._chunk_path(uid, 0).read_bytes() == VIDEO
    return uid, receipt["job_id"]


@pytest.mark.parametrize("consent", [None, True, False])
def test_embedded_location_choice_survives_restart(worker, monkeypatch, consent):
    coordinates = {"lat": 12.25, "lng": 34.5}
    probe = Mock(return_value=VideoMetadata(duration=12, location=coordinates))
    monkeypatch.setattr(upload_service, "probe_video_metadata", probe)
    fields = {} if consent is None else {"include_embedded_location": consent}
    uid = receive(worker, location={"name": "Room"}, **fields)
    worker.db.close()
    worker.db.init_db()
    assert worker.db.get_upload(uid)["include_embedded_location"] is (consent is not False)
    result = worker.upload_service.complete_upload(uid, COMPLETE)
    probe.assert_called_once()
    item, path = captures.read_capture(worker.vault.vault_dir, result.job_id)
    expected = coordinates if consent is not False else {"lat": None, "lng": None}
    assert item["location"] == {"name": "Room", **expected}
    assert worker.job_runner._queue.get_nowait().location == item["location"]
    assert path.read_bytes() == VIDEO


def test_explicit_location_preserved_and_duration_checked_with_gps_disabled(worker, monkeypatch):
    uid = receive(worker, location={"lat": 2, "lng": 3}, include_embedded_location=False)
    gps = {"lat": 4, "lng": 5}
    monkeypatch.setattr(upload_service, "probe_video_metadata", Mock(side_effect=[
        VideoMetadata(duration=181, location=gps), VideoMetadata(duration=11, location=gps),
    ]))
    with pytest.raises(KeepSpaceError) as error:
        worker.upload_service.complete_upload(uid, COMPLETE)
    assert error.value.code == "ERR_VIDEO_TOO_LONG" and not worker.db.list_jobs()
    worker.upload_service.complete_upload(uid, COMPLETE)
    assert worker.job_runner._queue.get_nowait().location == {"lat": 2, "lng": 3, "name": None}


def test_old_upload_schema_migrates_without_losing_chunks(worker):
    uid = receive(worker)
    worker.db.close()
    with closing(sqlite3.connect(worker.settings.db_path)) as conn:
        conn.execute("ALTER TABLE uploads DROP COLUMN include_embedded_location")
        conn.commit()
    worker.db.init_db()
    worker.db.init_db()
    record = worker.db.get_upload(uid)
    assert record["include_embedded_location"] is True and record["received_chunks"] == [0]
    assert worker.upload_service.complete_upload(uid, COMPLETE).archived


@pytest.mark.parametrize("loss", ["expired", "swept", "rebuilt"])
def test_saved_capture_without_job_never_requeues_on_replay(worker, monkeypatch, loss):
    uid, cid = interrupt_submission(worker, monkeypatch)
    svc = worker.upload_service
    if loss == "rebuilt":
        worker.db.close()
        worker.settings.db_path.unlink()
    else:
        with closing(sqlite3.connect(worker.settings.db_path)) as db:
            db.execute("UPDATE uploads SET expires_at='2001-01-01T00:00:00Z' WHERE upload_id=?", (uid,))
            db.commit()
        if loss == "swept":
            assert svc.cleanup_expired_uploads() == 1
    assert svc.get_upload(uid).status == "completed"
    result = svc.complete_upload(uid, COMPLETE)
    assert result.archived and result.job_id == cid and result.active_job_id is None
    assert result.status == "RECOVERY_REQUIRED"
    assert svc.complete_upload(uid, COMPLETE) == result
    assert not worker.db.list_jobs() and worker.job_runner._queue.empty()
    with pytest.raises(KeepSpaceError) as error:
        svc.complete_upload(uid, UploadCompleteRequest(sha256="wrong"))
    assert error.value.code == "ERR_CHECKSUM_MISMATCH"
    retry = worker.job_runner.retry_capture(cid, ReconstructRequest(engine="mock"))
    assert not svc._upload_dir(uid).exists() and svc._receipt(uid)["submitted"] is True
    replay = svc.complete_upload(uid, COMPLETE)
    assert replay.job_id == cid and replay.active_job_id == retry.job_id and replay.status == "QUEUED"
    assert worker.db.get_job(retry.job_id)["space_id"] == replay.space_id == result.space_id
    assert len(worker.db.list_jobs()) == worker.job_runner._queue.qsize() == 1
    assert captures.read_capture(worker.vault.vault_dir, cid)[1].read_bytes() == VIDEO


@pytest.mark.parametrize("first", ["complete", "retry"])
def test_recovery_and_completion_serialize_without_duplicate_jobs(worker, monkeypatch, first):
    uid, cid = interrupt_submission(worker, monkeypatch)
    svc = worker.upload_service
    entered, release, competing = (threading.Event() for _ in range(3))
    create = worker.db.create_job

    def block(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        return create(*args, **kwargs)

    def submit(operation):
        if operation != first:
            competing.set()
        if operation == "complete":
            return svc.complete_upload(uid, COMPLETE)
        return worker.job_runner.retry_capture(cid, ReconstructRequest(engine="mock"))

    monkeypatch.setattr(worker.db, "create_job", block)
    with ThreadPoolExecutor(2) as pool:
        winner = pool.submit(submit, first)
        try:
            assert entered.wait(5)
            other = pool.submit(submit, "retry" if first == "complete" else "complete")
            assert competing.wait(2)
            with pytest.raises(TimeoutError):
                other.result(0.1)
        finally:
            release.set()
        assert winner.result(5).job_id == cid
        if first == "complete":
            with pytest.raises(KeepSpaceError) as error:
                other.result(5)
            assert error.value.code == "ERR_SPACE_BUSY"
        else:
            assert other.result(5).active_job_id == cid
    assert len(worker.db.list_jobs()) == worker.job_runner._queue.qsize() == 1
    assert svc._receipt(uid)["submitted"] is True
    assert worker.db.get_upload(uid)["status"] == "completed"
    assert not svc._upload_dir(uid).exists()
    assert captures.read_capture(worker.vault.vault_dir, cid)[1].read_bytes() == VIDEO


@pytest.mark.parametrize("outcome", ["FAILED", "CANCELLED", "missing", "lost_db"])
def test_replay_reports_only_pollable_jobs_and_verified_originals(worker, outcome):
    uid = receive(worker)
    service = worker.upload_service
    ack = service.complete_upload(uid, COMPLETE)
    assert ack.job_id == ack.active_job_id and ack.status == "QUEUED"
    worker.db.update_job(ack.job_id, status="TRAINING")
    running = service.complete_upload(uid, COMPLETE)
    assert running.status == "TRAINING" and running.active_job_id == ack.job_id
    if outcome == "lost_db":
        worker.db.close()
        worker.settings.db_path.unlink()
    elif outcome == "missing":
        with closing(sqlite3.connect(worker.settings.db_path)) as db:
            db.execute("DELETE FROM jobs")
            db.commit()
    else:
        worker.db.update_job(ack.job_id, status=outcome)
    replay = service.complete_upload(uid, COMPLETE)
    assert replay.archived and replay.active_job_id is None and replay.job_id == ack.job_id
    assert replay.status == ("RECOVERY_REQUIRED" if outcome in ("missing", "lost_db") else outcome)
    if outcome == "lost_db":
        with pytest.raises(KeepSpaceError) as error:
            worker.job_runner.retry_capture(ack.job_id, ReconstructRequest(engine="mock"))
        assert error.value.code == "ERR_SPACE_BUSY"
    _, source = captures.read_capture(worker.vault.vault_dir, ack.job_id)
    source.write_bytes(b"x" * len(VIDEO))
    corrupt = service.complete_upload(uid, COMPLETE)
    assert not corrupt.archived and corrupt.status == "UNAVAILABLE" and corrupt.active_job_id is None
    assert worker.job_runner._queue.qsize() == 1


def test_post_commit_receipt_failure_and_database_rebuild_use_the_publication(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, _env_file=None, ffmpeg_path="missing-ffmpeg", mock_stage_delay_sec=0)
    app = create_app(cfg)
    original = upload_service.atomic_write_bytes

    def fail_marker(path, data):
        if json.loads(data).get("submitted"):
            raise OSError("interrupted after queue commit")
        original(path, data)

    monkeypatch.setattr(upload_service, "atomic_write_bytes", fail_marker)
    monkeypatch.setattr(upload_service, "probe_video_metadata", lambda *_: VideoMetadata(duration=11))
    with worker_client(app, headers=auth_headers()) as client:
        uid = receive(app.state)
        result = app.state.upload_service.complete_upload(uid, COMPLETE)
        assert poll_job(client, auth_headers(), result.job_id)["status"] == "COMPLETED"
        assert not app.state.upload_service._receipt(uid).get("submitted")
    cfg.db_path.unlink()
    restarted = create_app(cfg)
    with worker_client(restarted, headers=auth_headers()) as client:
        route = "/api/uploads/" + uid
        assert client.get(route).json()["status"] == "completed"
        assert client.post(route + "/complete").json() == result.model_dump() | {
            "active_job_id": None, "status": "COMPLETED",
        }
        vault = restarted.state.vault
        manifest = vault.read_manifest(result.space_id)
        space = vault.resolve_space_dir(result.space_id)
        manifest.publication = "preview"
        atomic_write_manifest(space, manifest)
        assert client.post(route + "/complete").json()["status"] == "RECOVERY_REQUIRED"
        manifest.publication = "final"
        manifest.capture_id = "job_aaaaaaaaaaaa"
        atomic_write_manifest(space, manifest)
        mismatch = client.post(route + "/complete").json()
        assert not mismatch["archived"] and mismatch["status"] == "UNAVAILABLE"
        assert not restarted.state.db.list_jobs()


def test_queue_failure_does_not_leave_a_phantom_job_or_lose_the_source(worker, monkeypatch):
    uid = receive(worker)
    monkeypatch.setattr(worker.job_runner._queue, "put", Mock(side_effect=RuntimeError("queue failed")))
    with pytest.raises(RuntimeError, match="queue failed"):
        worker.upload_service.complete_upload(uid, COMPLETE)
    result = worker.upload_service.complete_upload(uid, COMPLETE)
    assert result.archived and result.status == "FAILED" and result.active_job_id is None
    assert not worker.upload_service._receipt(uid).get("submitted")
    assert len(worker.db.list_jobs()) == 1 and not worker.db.has_active_job(result.space_id)
    assert captures.read_capture(worker.vault.vault_dir, result.job_id)[1].read_bytes() == VIDEO


def test_archive_rename_retries_a_temporary_windows_sharing_violation(worker, monkeypatch):
    uid = receive(worker)
    rename = Path.rename
    attempts = []

    def transient(src, dest):
        if src.name.startswith(".incoming-"):
            attempts.append(src)
            if len(attempts) == 1:
                raise PermissionError("temporary lock")
        return rename(src, dest)

    monkeypatch.setattr(Path, "rename", transient)
    result = worker.upload_service.complete_upload(uid, COMPLETE)
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    assert captures.read_capture(worker.vault.vault_dir, result.job_id)[1].read_bytes() == VIDEO


@pytest.mark.parametrize("engine,edge,frames,splats", [
    ("brush", 1600, 120, 800_000), ("gsplat", 1920, 150, 1_000_000),
])
def test_queue_applies_only_changed_fields_to_high_preset(worker, monkeypatch, engine, edge, frames, splats):
    worker.settings.colab_enabled = True
    monkeypatch.setattr("app.media.resolve_binary", lambda name: name)
    monkeypatch.setattr(colab_engine, "colab_available", lambda _: True)
    folder = seed(worker.settings)
    manifest = worker.vault.read_manifest(folder.name)
    manifest.assets.raw_video = "original.mp4"
    (folder / manifest.assets.raw_video).write_bytes(VIDEO)
    atomic_write_manifest(folder, manifest)
    req = ReconstructRequest(engine=engine, preset="high", iterations=13_000)
    result = worker.job_runner.submit_reconstruct_job(folder.name, req)
    row = worker.db.get_job(result.job_id)
    assert row["preset"] == "high"
    assert row["params"] == {
        "target_frames": frames, "max_image_edge": edge, "max_splats": splats,
        "iterations": 13_000, "sh_degree": 3,
    }


def test_preflight_rejects_missing_real_engines_without_creating_uploads(worker, monkeypatch):
    worker.settings.colab_enabled = True
    worker.settings.reconstruction_engine = "brush"
    monkeypatch.setattr("app.media.resolve_binary", lambda name: None if name == "brush" else name)
    monkeypatch.setattr(colab_engine, "colab_available", lambda _: False)
    for engine in (None, "brush", "gsplat"):
        with pytest.raises(KeepSpaceError) as error:
            receive(worker, engine=engine)
        assert error.value.code == "ERR_ENGINE_BINARY_MISSING" and error.value.status_code == 409
    assert not worker.db.list_uploads() and not (worker.settings.resolved_data_dir / "uploads").exists()
    assert receive(worker, engine="mock")


@pytest.mark.parametrize("source", ["device", "brush", "gsplat"])
def test_mock_default_and_explicit_requests_never_replace_a_real_scene(worker, source):
    folder = seed(worker.settings)
    manifest = worker.vault.read_manifest(folder.name)
    manifest.reconstruction.engine = source
    manifest.assets.raw_video = "capture.mp4"
    (folder / manifest.assets.raw_video).write_bytes(VIDEO)
    atomic_write_manifest(folder, manifest)
    for engine in (None, "mock"):
        with pytest.raises(KeepSpaceError) as refusal:
            worker.job_runner.submit_reconstruct_job(folder.name, ReconstructRequest(engine=engine))
        assert refusal.value.status_code == 409 and refusal.value.code == "ERR_ENGINE_CHOICE"
    assert not worker.db.list_jobs()
    assert worker.vault.read_manifest(folder.name) == manifest


def test_upload_cancellation_expires_uncommitted_chunks_and_rejects_late_writes(worker):
    svc = worker.upload_service
    uid = receive(worker)
    pending, size = svc.prepare_chunk_temp(uid, 0)
    pending.write_bytes(VIDEO)
    assert svc.cancel_upload(uid)
    assert not svc._upload_dir(uid).exists()
    assert not worker.db.list_uploads(status="uploading")
    assert svc.cancel_upload(uid)
    with pytest.raises(KeepSpaceError) as late:
        svc.commit_chunk_file(uid, 0, pending, size, SHA)
    assert late.value.status_code == 410
    with pytest.raises(KeepSpaceError) as complete:
        svc.complete_upload(uid, COMPLETE)
    assert complete.value.status_code == 410
    assert not worker.db.list_jobs() and not svc._upload_dir(uid).exists()


def test_cancel_preserves_unrecognized_files_and_unsubmitted_capture(worker, monkeypatch):
    svc = worker.upload_service
    uid = receive(worker)
    extra = svc._upload_dir(uid) / "other-user-file"
    extra.write_text("do not touch", encoding="ascii")
    assert not svc.cancel_upload(uid)
    assert extra.read_text(encoding="ascii") == "do not touch"
    assert worker.db.get_upload(uid)["status"] == "expired"
    uid, cid = interrupt_submission(worker, monkeypatch)
    with pytest.raises(KeepSpaceError) as conflict:
        svc.cancel_upload(uid)
    assert conflict.value.status_code == 409
    proof = svc.get_receipt(uid)
    assert proof.archived and proof.status == "RECOVERY_REQUIRED" and proof.job_id == cid
    assert svc._chunk_path(uid, 0).read_bytes() == VIDEO
    assert captures.read_capture(worker.vault.vault_dir, cid)[1].read_bytes() == VIDEO
    assert not worker.db.list_jobs()


def test_read_only_receipt_and_cancel_api_keep_published_models(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, _env_file=None, ffmpeg_path="missing-ffmpeg", mock_stage_delay_sec=0)
    app = create_app(cfg)
    monkeypatch.setattr(upload_service, "probe_video_metadata", lambda *_: VideoMetadata(duration=12))
    with worker_client(app, headers=auth_headers()) as client:
        uid = receive(app.state)
        route = "/api/uploads/" + uid
        assert client.get(route + "/receipt").status_code == 404
        assert not app.state.db.list_jobs()
        assert client.delete(route).json() == {"cancelled": True, "cleaned": True, "upload_id": uid}
        assert client.delete(route).status_code == 200
        assert client.delete("/api/uploads/upl_missing").status_code == 404
        uid = receive(app.state)
        route = "/api/uploads/" + uid
        result = client.post(route + "/complete", json={"sha256": SHA}).json()
        assert poll_job(client, auth_headers(), result["job_id"])["status"] == "COMPLETED"
        expected = result | {"status": "COMPLETED", "active_job_id": None}
        assert client.get(route + "/receipt").json() == expected
        assert client.delete(route).status_code == 409
        assert client.get(route + "/receipt").json() == expected
        assert len(app.state.db.list_jobs()) == 1
    cfg.db_path.unlink()
    restarted = create_app(cfg)
    with worker_client(restarted, headers=auth_headers()) as client:
        assert client.get(route + "/receipt").json() == expected
        assert client.delete(route).status_code == 409
        assert not restarted.state.db.list_jobs()
        assert client.get(route + "/receipt").json() == expected


def test_legacy_early_submission_marker_releases_only_verified_reservation(worker, monkeypatch):
    uid, cid = interrupt_submission(worker, monkeypatch)
    svc = worker.upload_service
    # Preview 2 wrote this marker before submitting the job. Its presence is
    # not sufficient proof of success, even while the DB session is active.
    legacy = svc._receipt(uid) | {"submitted": True}
    svc._receipt_path(uid).write_text(json.dumps(legacy), encoding="utf-8")
    result = svc.get_receipt(uid)
    assert result.archived and result.job_id == cid and result.status == "RECOVERY_REQUIRED"
    assert svc.get_upload(uid).status == "completed"
    assert worker.db.get_upload(uid)["status"] == "uploading"  # GET is read-only
    assert svc.complete_upload(uid, COMPLETE) == result
    assert not svc._upload_dir(uid).exists()
    assert not worker.db.list_uploads(status="uploading")
    assert svc.get_upload(uid).status == "completed"
    assert svc.complete_upload(uid, COMPLETE) == result
    assert not worker.db.list_jobs()


def test_receipt_does_not_accept_unrelated_legacy_album_at_same_path(worker, monkeypatch):
    from tests.test_vault_recovery import _seed_space

    uid, cid = interrupt_submission(worker, monkeypatch)
    svc = worker.upload_service
    sid = svc._receipt(uid)["space_id"]
    _seed_space(worker.vault.vault_dir, sid, "Older album", "2026-11-10", "Office", "Chair")
    previous = worker.vault.read_manifest(sid)
    previous.assets.raw_video = "raw/capture.mp4"
    raw = worker.vault.resolve_space_dir(sid) / previous.assets.raw_video
    raw.parent.mkdir()
    raw.write_bytes(b"different")
    worker.vault.write_manifest(previous)
    mismatch = svc.get_receipt(uid)
    assert mismatch.archived and mismatch.job_id == cid and mismatch.status == "RECOVERY_REQUIRED"
    raw.write_bytes(VIDEO)
    assert svc.get_receipt(uid).status == "COMPLETED"
    assert not worker.db.list_jobs()
