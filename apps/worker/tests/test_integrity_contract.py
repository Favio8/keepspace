"""Regression matrix for interrupted publishing, recovery and concurrent editing."""

import gzip
import hashlib
import json
import sqlite3
import struct
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from app.config import Settings
from app.engines import registration, sfm_cache
from app.engines.base import EngineError, FrameExtractionResult, PoseEstimationResult
from app.engines.brush_engine import BrushEngine, validate_spz
from app.engines.geometry import ColmapCameraPose, compute_canonical_alignment
from app.engines.spz import GaussianCloud, prune_and_canonicalize
from app.errors import KeepSpaceError
from app.main import create_app
from app.schemas import (
    ReconstructRequest,
    SpaceManifest,
    UploadCompleteRequest,
    UploadInitRequest,
)
from app.services import captures, upload_service
from app.storage import create_scratch
from app.vault import atomic_write_manifest
from pydantic import ValidationError

from tests.conftest import (
    auth_headers,
    make_settings,
    poll_job,
    upload_payload,
    worker_client,
)
from tests.test_pipeline_resilience import context
from tests.test_worker_transactions import seed


@pytest.mark.parametrize("child", ["jobs", "uploads", "recordings", ".", "jobs/album"])
def test_no_sweep_on_overlapping_roots(tmp_path, child):
    data = tmp_path / "data"
    vault = data / child
    sentinel = vault / "album" / "manifest.json"
    sentinel.parent.mkdir(parents=True)
    sentinel.write_bytes(b"preserve")
    cfg = make_settings(tmp_path, data_dir=data, vault_dir=vault)
    with pytest.raises(RuntimeError, match="non-nested"):
        with worker_client(create_app(cfg)):
            pytest.fail("Worker started with overlapping roots")
    assert sentinel.read_bytes() == b"preserve" and not cfg.db_path.exists()


def test_marked_scratch_with_foreign_files_is_reported(tmp_path):
    cfg = make_settings(tmp_path)
    for name, kind, item in (("jobs", "job", "manifest.json"), ("uploads", "upload", "unexpected.mov")):
        folder = cfg.resolved_data_dir / name / "unknown"
        create_scratch(folder, kind)
        (folder / item).write_bytes(b"only copy")
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        assert set(c.get("/api/captures").json()["recovery_folders"]) == {"jobs/unknown", "uploads/unknown"}


def test_standalone_defaults_override_source_template(tmp_path, monkeypatch):
    monkeypatch.setenv("KEEPSPACE_STANDALONE", "1")
    monkeypatch.setenv("KEEPSPACE_USER_DATA_DIR", str(tmp_path))
    cfg = Settings(_env_file=None, vault_dir="../../vault", data_dir="./data")
    assert cfg.resolved_vault_dir == tmp_path / "vault"
    assert cfg.resolved_data_dir == tmp_path / "data"
    with pytest.raises(ValueError, match="user folder"):
        Settings(_env_file=None, data_dir="../runtime")


def test_split_volume_reservations(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    svc = create_app(cfg).state.upload_service
    monkeypatch.setattr(upload_service, "_same_filesystem", lambda *_: False)
    monkeypatch.setattr(
        upload_service, "get_free_disk_bytes", lambda path: 2500 if path == cfg.resolved_vault_dir else 10000
    )
    req = UploadInitRequest(filename="v.mp4", total_size=1000)
    svc.init_upload(req)
    with pytest.raises(KeepSpaceError) as exc:
        svc.init_upload(req)
    assert exc.value.status_code == 507


def test_capture_replay_across_pre_and_post_commit_failures(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    app = create_app(cfg)
    svc = app.state.upload_service
    with worker_client(app, headers=auth_headers()) as client:
        uid = svc.init_upload(UploadInitRequest(filename="x.mov", total_size=3)).upload_id
        svc.put_chunk(uid, 0, b"one")
        with monkeypatch.context() as patch:
            patch.setattr(app.state.db, "create_job", Mock(side_effect=sqlite3.OperationalError("busy")))
            with pytest.raises(sqlite3.OperationalError):
                svc.complete_upload(uid, UploadCompleteRequest())
        [original] = list((cfg.resolved_vault_dir / "_captures").iterdir())
        # Simulate termination between the receipt write and the staging rename.
        stale = svc._upload_dir(uid) / f"{original.name}.merging.mov"
        stale.write_bytes(b"one")
        result = svc.complete_upload(uid, UploadCompleteRequest())
        assert not stale.exists()
        assert original.name == result.job_id
        assert poll_job(client, auth_headers(), result.job_id)["status"] == "COMPLETED"
        assert not list((cfg.resolved_vault_dir / "_captures").iterdir())
    cfg.db_path.unlink()
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        path = "/api/uploads/" + uid
        assert c.get(path).json()["status"] == "completed"
        assert result.status == "QUEUED" and result.active_job_id == result.job_id
        assert c.post(path + "/complete", json={"sha256": result.sha256}).json() == result.model_dump() | {
            "status": "COMPLETED", "active_job_id": None,
        }
        assert len(c.get("/api/spaces").json()["spaces"]) == 1
        assert c.get("/api/jobs").json()["jobs"] == []


def test_purge_after_failed_submission_cannot_recreate_the_recording(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    app = create_app(cfg)
    svc = app.state.upload_service
    with worker_client(app, headers=auth_headers()) as client:
        uid = svc.init_upload(UploadInitRequest(filename="v.mp4", total_size=3)).upload_id
        other = svc.init_upload(UploadInitRequest(filename="other.mp4", total_size=3)).upload_id
        svc.put_chunk(uid, 0, b"one")
        svc.put_chunk(other, 0, b"two")
        with monkeypatch.context() as patch:
            patch.setattr(app.state.db, "create_job", Mock(side_effect=sqlite3.OperationalError("busy")))
            with pytest.raises(sqlite3.OperationalError):
                svc.complete_upload(uid, UploadCompleteRequest())
        [item] = client.get("/api/captures").json()["captures"]
        route = "/api/captures/" + item["capture_id"]
        unexpected = svc._upload_dir(uid) / "personal.mov"
        unexpected.write_bytes(b"unrelated")
        assert client.delete(route).status_code == 409
        assert unexpected.read_bytes() == b"unrelated"
        assert captures.read_capture(cfg.resolved_vault_dir, item["capture_id"])[1].read_bytes() == b"one"
        unexpected.unlink()
        assert client.delete(route).is_success
        assert not svc._upload_dir(uid).exists()
        assert svc._chunk_path(other, 0).read_bytes() == b"two"
        assert not svc.complete_upload(uid, UploadCompleteRequest()).archived
        assert not client.get("/api/captures").json()["captures"]
        assert not client.get("/api/jobs").json()["jobs"]
        with pytest.raises(KeepSpaceError):
            svc.put_chunk(uid, 0, b"one")


def test_status_write_retried_and_failed_state_reconciled(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    app = create_app(cfg)
    update = app.state.db.update_job
    attempts = []

    def fail_once(jid, **kw):
        if kw.get("status") == "COMPLETED":
            attempts.append(jid)
            if len(attempts) == 1:
                raise sqlite3.OperationalError("transient")
        return update(jid, **kw)

    monkeypatch.setattr(app.state.db, "update_job", fail_once)
    with worker_client(app) as c:
        job = upload_payload(c, auth_headers(), b"test")["job_id"]
        assert poll_job(c, auth_headers(), job)["status"] == "COMPLETED"
    assert attempts == [job, job]
    db = sqlite3.connect(cfg.db_path)
    try:
        db.execute("UPDATE jobs SET status='FAILED',error_code='ERR_STORAGE'")
        db.commit()
    finally:
        db.close()
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        result = c.get("/api/jobs/" + job).json()
        assert result["status"] == "COMPLETED" and not result["error_code"]


def test_delete_preserves_original_until_explicit_purge(tmp_path):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        receipt = upload_payload(c, auth_headers(), b"remember")
        assert poll_job(c, auth_headers(), receipt["job_id"])["status"] == "COMPLETED"
        path = "/api/spaces/" + receipt["space_id"]
        assert c.delete(path).json()["original"] == "retained"
        [retained] = c.get("/api/captures").json()["captures"]
        cid = retained["capture_id"]
        assert captures.read_capture(cfg.resolved_vault_dir, cid)[1].read_bytes() == b"remember"
        retry = c.post("/api/captures/" + cid + "/retry", json={"engine": "mock"}).json()
        assert poll_job(c, auth_headers(), retry["job_id"])["status"] == "COMPLETED"
        assert c.delete(path + "?purge_original=true").json()["original"] == "purged"
        assert not c.get("/api/captures").json()["captures"]
        assert not c.post("/api/uploads/" + receipt["upload_id"] + "/complete", json={}).json()["archived"]


def test_preview_repair_and_cloud_choice(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, reconstruction_engine="brush", colab_enabled=True)
    app = create_app(cfg)
    r = app.state.job_runner
    original = tmp_path / "input.mov"
    original.write_bytes(b"sample")
    data = dict(
        capture_id="job_0123456789ab",
        space_id="room",
        title="desk",
        sha256=hashlib.sha256(b"sample").hexdigest(),
        captured_at="2026-12-29",
        engine="gsplat",
        preset="balanced",
        extract_audio=False,
    )
    captures.archive(cfg.resolved_vault_dir, original, data)
    with pytest.raises(KeepSpaceError, match="引擎"):
        r.retry_capture(data["capture_id"], ReconstructRequest())
    space = seed(cfg)
    m = r.vault.read_manifest("room")
    m.capture_id = data["capture_id"]
    m.raw_sha256 = data["sha256"]
    m.assets.raw_video = "raw/missing.mov"
    m.publication = "preview"
    atomic_write_manifest(space, m)
    monkeypatch.setattr(r, "start", lambda **_: None)
    r.retry_capture(m.capture_id, ReconstructRequest(engine="mock", iterations=2222))
    task = r._queue.get_nowait()
    assert task.params["iterations"] == 2222 and task.raw_video_path.read_bytes() == b"sample"
    assert task.engine_name == "mock"


def test_operation_lineage_field_merge_and_reposition(tmp_path):
    cfg = make_settings(tmp_path)
    folder = seed(cfg)
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        url = "/api/spaces/room"
        original = c.get(url).json()
        pin = original["pins"][0]
        with pytest.raises(ValidationError, match="Duplicate"):
            SpaceManifest.model_validate(
                {**json.loads((folder / "manifest.json").read_bytes()), "pins": [pin, pin]}
            )

        def submit(opid, before, after, **extra):
            rev = c.get(url).json()["revision"]
            return c.patch(
                url + "/pins",
                json={
                    "base_revision": rev,
                    "changes": [dict(id=pin["id"], operation_id=opid, before=before, after=after, **extra)],
                },
            )

        pc = {**pin, "note": "desktop"}
        submit("a", pin, pc)
        response = submit("b", pin, {**pin, "title": "mobile"})
        both = response.json()["pins"][0]
        assert both["note"] == "desktop" and both["title"] == "mobile"
        other = {**pin, "title": "new"}
        first = submit("c", pin, other).json()
        ack = first["applied_changes"]["c"]
        assert ack["outcome"] == "conflict" and ack["pin_id"].startswith("conflict_")
        assert submit("c", pin, other).json()["revision"] == first["revision"]
        assert submit("c", pin, pc).status_code == 409
        m = SpaceManifest.model_validate_json((folder / "manifest.json").read_bytes())
        m.unplaced_pins = {pin["id"]: "older"}
        atomic_write_manifest(folder, m)
        placed = submit("d", both, both, source_frame="legacy", reposition=True)
        assert placed.json()["unplaced_pins"] == {}


def test_corrupt_cache_replaced_and_budget_enforced(tmp_path):
    from tests.test_spz_and_geometry import write_sparse_fixture

    ctx = SimpleNamespace(settings=make_settings(tmp_path), space_id="room")
    src = tmp_path / "sparse"
    write_sparse_fixture(src, 10, 10)
    key = "a" * 64
    sfm_cache.save_sparse(ctx, key, src)
    folder = sfm_cache.cache_path(ctx, key)
    (folder / "images.bin").write_bytes(b"bad")
    assert not sfm_cache.restore_sparse(ctx, key, tmp_path / "miss", 10)
    sfm_cache.save_sparse(ctx, key, src)
    assert sfm_cache.restore_sparse(ctx, key, tmp_path / "hit", 10) == 10
    sfm_cache.trim_cache(folder.parent.parent, 1)
    assert not folder.exists()


def test_incomplete_output_is_never_final(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.params.update(iterations=7000)
    engine = BrushEngine()
    monkeypatch.setattr(engine, "_require_binary", lambda *_: "brush")
    monkeypatch.setattr(ctx, "run_subprocess", Mock(return_value=0))
    folder = ctx.work_dir / "export"
    folder.mkdir()
    (folder / "export_1750.ply").write_bytes(b"ply\nelement vertex 10\nend_header\n")
    with pytest.raises(EngineError, match="7000"):
        engine.train_splats(
            ctx, FrameExtractionResult(folder, [], None, None), PoseEstimationResult(folder, None, 1, 1)
        )
    header = struct.pack("<4sIIBBBB", b"NGSP", 3, 10, 0, 12, 0, 0)
    target = folder / "export_7000.spz"
    for content in (header, gzip.compress(header), gzip.compress(header + bytes(200))[:-3]):
        target.write_bytes(content)
        with pytest.raises(EngineError):
            validate_spz(target, 10)


def test_missing_sparse_points_register_after_normalization(tmp_path):
    ctx = context(tmp_path)
    ctx.is_reconstruct = True
    folder = seed(ctx.settings)
    m = SpaceManifest.model_validate_json((folder / "manifest.json").read_bytes())
    m.coordinate_frame_id = "original"
    atomic_write_manifest(folder, m)
    cams = [
        ColmapCameraPose(
            i,
            str(i),
            np.array([np.cos(t), np.sin(t), 0.0]),
            np.array([0.0, 1.0, 0.0]),
            np.array([0.0, 0.0, -1.0]),
            np.eye(3),
        )
        for i, t in enumerate(np.linspace(0, 2 * np.pi, 20, endpoint=False))
    ]
    frames = FrameExtractionResult(tmp_path, [], None, None, timestamps={str(i): float(i) for i in range(20)})
    poses = PoseEstimationResult(tmp_path, None, 20, 20, alignment=compute_canonical_alignment(cams))
    old = np.asarray(registration.trajectory(poses, frames))
    old[:, 1:] = old[:, 1:] * 1.2 + [1, 0, 0]
    (folder / "alignment.json").write_text(json.dumps(old.tolist()))
    registration.register_to_archive(ctx, frames, poses)
    assert not poses.registered_frame

    def register(alignment):
        poses.alignment = alignment
        registration.register_to_archive(ctx, frames, poses)
        return poses.alignment

    cloud = GaussianCloud(
        np.random.default_rng(51).normal(size=(100, 3)) + [0, 0, -3],
        np.zeros((100, 3)),
        np.ones(100),
        np.full((100, 3), -4.0),
        np.tile([1.0, 0.0, 0.0, 0.0], (100, 1)),
    )
    _, poses.alignment, _ = prune_and_canonicalize(cloud, alignment=poses.alignment, register=register)
    assert poses.registered_frame == "original"
    np.testing.assert_allclose(registration.trajectory(poses, frames), old, atol=1e-8)


def test_mobile_copy_proof_and_stale_snapshot(tmp_path):
    cfg = make_settings(tmp_path)
    folder = seed(cfg)
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        base = "/api/spaces/room"
        snap = client.get(base).json()["snapshot_id"]
        proof = client.get(base + "/cache-proof").json()
        assert proof["snapshot_id"] == snap
        assert proof["model_sha256"] == hashlib.sha256((folder / "scene.ply").read_bytes()).hexdigest()
        url = base + "/mobile-model?snapshot=" + snap
        transfer = client.get(url)
        assert transfer.status_code == 200, transfer.text[:200]
        assert hashlib.sha256(transfer.content).hexdigest() == transfer.headers["x-model-sha256"]
        assert int(transfer.headers["x-model-count"]) > 0
        assert not list(cfg.resolved_data_dir.glob(".mobile-*"))
        client.patch(base, json={"title": "changed"})
        assert client.get(url).status_code == 409


def test_phone_generated_archive_is_readable_but_not_a_worker_engine(tmp_path):
    cfg = make_settings(tmp_path, _env_file=None)
    folder = cfg.resolved_vault_dir / "device_112233445566778899aabbcc"
    folder.mkdir(parents=True)
    # A shared copy has the local prefix and take ID removed. The camera,
    # model and reconstruction provenance must survive extraction as-is.
    pixels = struct.pack("<6f8B", 0, 0, 0, .01, .02, .03, 180, 90, 60, 255, 255, 128, 128, 128)
    (folder / "scene.splat").write_bytes(pixels)
    stamp = "2026-12-30T10:21:02+08:00"
    meta = {
        "engine": "device", "preset": "balanced", "partial": True,
        "registration_ratio": .75, "frames_used": 15, "splat_count": 1,
        "psnr": 19.5, "duration_sec": 18, "created_at": stamp,
    }
    doc = {
        "schema_version": "1.0", "id": folder.name, "title": "手机生成", "captured_at": stamp,
        "revision": 0, "publication": "final", "location": None, "assets": {"splat": "scene.splat"},
        "model_version": "v1122334455667788", "coordinate_frame_id": "v1122334455667788",
        "model_sha256": hashlib.sha256(pixels).hexdigest(), "reconstruction": meta,
        "initial_camera": {"position": [0, 0, 1], "target": [0, 0, 0], "up": [0, 1, 0], "fov": 54},
        "pins": [], "unplaced_pins": {},
    }
    (folder / "manifest.json").write_text(json.dumps(doc), encoding="utf-8")
    base = f"/api/spaces/{folder.name}"
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        spaces = client.get("/api/spaces").json()["spaces"]
        assert len(spaces) == 1 and spaces[0]["reconstruction"] == meta
        detail = client.get(base).json()
        assert detail["reconstruction"] == meta and not detail["has_raw_video"]
        proof = client.get(base + "/cache-proof?include_original=true").json()
        assert proof["engine"] == "device" and proof["partial"] is True
        assert proof["model_sha256"] == doc["model_sha256"] and proof["raw_sha256"] is None
        assert proof["capture_id"] is None and proof["completed_job_id"] is None
        url = base + "/mobile-model?snapshot=" + detail["snapshot_id"]
        for limit in (250_000, 500_000):
            transfer = client.get(url + f"&max_points={limit}")
            assert transfer.status_code == 200 and transfer.content == pixels
        assert client.get(url + "&max_points=300000").status_code == 422
        assert client.post(base + "/reconstruct", json={"engine": "device"}).status_code == 422
        assert client.post("/api/uploads/init", json={
            "engine": "device", "filename": "take.mp4", "total_size": 3,
        }).status_code == 422
        assert client.patch(base, json={"title": "可离线查看", "base_revision": 0}).status_code == 200
        assert client.get(base).json()["reconstruction"] == meta


@pytest.mark.parametrize("version", [2, 3])
def test_mobile_copy_streams_the_same_rows_in_every_plane(tmp_path, version):
    from app.engines import mobile_model

    source, output = tmp_path / "scene.spz", tmp_path / "phone.spz"
    n = 500_007
    payload = struct.pack("<4sIIBBBB", b"NGSP", version, n, 3, 12, 1, 0)
    widths = [9, 1, 3, 3, 4 if version == 3 else 3, 45]
    pattern = np.arange(n, dtype=np.uint32).astype(np.uint8)
    with gzip.open(source, "wb", compresslevel=1) as handle:
        handle.write(payload)
        # Encode the full row index into the first coordinate. Other planes
        # carry a repeated byte so row order can be checked without assuming
        # the sampling strategy or relying on a modulo-256 row identity.
        xyz = np.repeat(pattern, 9).reshape(-1, 9)
        xyz[:, :3] = np.arange(n, dtype="<u4").view(np.uint8).reshape(-1, 4)[:, :3]
        handle.write(xyz.tobytes())
        for width in widths[1:]:
            handle.write(np.repeat(pattern, width).tobytes())
    assert mobile_model.derive_mobile_copy(source, output) == 500_000
    with gzip.open(output, "rb") as handle:
        assert struct.unpack("<4sIIBBBB", handle.read(16)) == (b"NGSP", version, 500_000, 2, 12, 1, 0)
        positions = np.frombuffer(handle.read(500_000 * 9), dtype=np.uint8).reshape(-1, 9)
        indices = positions[:, :3].astype(np.int64) @ np.array([1, 256, 65536])
        assert np.all(np.diff(indices) > 0) and indices[-1] < n
        expected = pattern[indices]
        np.testing.assert_array_equal(positions[:, -1], expected)
        for width in widths[1:-1] + [24]:
            actual = np.frombuffer(handle.read(500_000 * width), dtype=np.uint8).reshape(-1, width)
            np.testing.assert_array_equal(actual[:, 0], expected)
            np.testing.assert_array_equal(actual[:, -1], expected)
        assert not handle.read(1)


def test_cache_proof_requires_matching_published_original(tmp_path):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        receipt = upload_payload(client, auth_headers(), b"camera")
        assert poll_job(client, auth_headers(), receipt["job_id"])["status"] == "COMPLETED"
        url = "/api/spaces/" + receipt["space_id"] + "/cache-proof?include_original=true"
        proof = client.get(url).json()
        assert proof["capture_id"] == receipt["job_id"]
        assert proof["raw_sha256"] == receipt["sha256"] and proof["publication"] == "final"
        (cfg.resolved_vault_dir / receipt["space_id"] / "raw/capture.mp4").write_bytes(b"another")
        assert client.get(url).status_code == 409


def test_same_frame_restore_keeps_user_camera(tmp_path):
    cfg = make_settings(tmp_path, ffmpeg_path="missing")
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        receipt = upload_payload(client, auth_headers(), b"camera")
        assert poll_job(client, auth_headers(), receipt["job_id"])["status"] == "COMPLETED"
        url = "/api/spaces/" + receipt["space_id"]
        first = client.get(url).json()
        job = client.post(url + "/reconstruct", json={"engine": "mock"}).json()
        assert poll_job(client, auth_headers(), job["job_id"])["status"] == "COMPLETED"
        user = {**first["initial_camera"], "fov": 71}
        assert client.patch(url, json={"initial_camera": user}).is_success
        restored = client.post(url + "/versions/" + first["model_version"] + "/restore").json()
        assert restored["initial_camera"] == user
        snapshot = client.post(
            url + "/versions/" + first["model_version"] + "/restore?restore_camera=true"
        ).json()
        assert snapshot["initial_camera"] == first["initial_camera"]


def test_duplicate_pin_repair_keeps_every_field_and_original_bytes(tmp_path):
    from app.repair import repair_duplicate_pins

    folder = seed(make_settings(tmp_path))
    path = folder / "manifest.json"
    doc = json.loads(path.read_bytes())
    doc["pins"].append({**doc["pins"][0], "title": "second", "photos": ["attachments/p.jpg"]})
    doc["unplaced_pins"] = {doc["pins"][0]["id"]: "old"}
    raw = json.dumps(doc).encode()
    path.write_bytes(raw)
    assert len(repair_duplicate_pins(folder)) == 1 and path.read_bytes() == raw
    [(old, new)] = repair_duplicate_pins(folder, apply=True)
    m = SpaceManifest.model_validate_json(path.read_bytes())
    assert [p.id for p in m.pins] == [old, new]
    assert m.pins[1].photos == ["attachments/p.jpg"]
    assert m.unplaced_pins == {old: "old", new: "old"}
    assert next(folder.glob(".before-pin-repair-*")).read_bytes() == raw
