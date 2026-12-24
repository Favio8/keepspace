"""Targeted regression tests for Worker P0, P1, and P2 hardening & optimizations."""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import math
import os
import sqlite3
import struct
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image
from pydantic import ValidationError

from app import media, pairing, remote_access as remote
from app.config import Settings
from app.engines import brush_engine, colab_engine as cloud, exporter, filters, remote_gsplat_train as rtrain
from app.engines.base import EngineError, FrameExtractionResult, JobContext, PoseEstimationResult, TrainingResult
from app.engines.spz import (
    SPZ_MAGIC,
    GaussianCloud,
    convert_npz_to_spz,
    convert_ply_to_spz,
    prune_and_canonicalize,
    read_gaussian_npz,
    read_gaussian_ply,
)
from app.main import create_app
from app.schemas import CameraPose, UploadCompleteRequest, UploadInitRequest
from app.services import job_runner, upload_service
from tests.conftest import auth_headers, make_settings, poll_job, upload_payload, worker_client
from tests.test_pipeline_resilience import context
from tests.test_worker_transactions import seed


def test_sqlite_persistent_conn_normal_sync_and_external_delete_recovery(tmp_path: Path) -> None:
    """W-P0-1: Persistent connection uses DELETE + NORMAL and recovers if db_path is deleted/recreated."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    db = app.state.db
    db.init_db()
    db.create_job(dict(job_id="j1", space_id="s1", title="T", engine="mock", preset="fast"))
    conn1 = db._conn
    assert conn1 is not None
    assert conn1.execute("PRAGMA journal_mode").fetchone()[0].lower() == "delete"
    # synchronous=NORMAL is 1
    assert conn1.execute("PRAGMA synchronous").fetchone()[0] == 1
    # Second call reuses the exact same persistent connection
    assert db.get_job("j1") is not None
    assert db._conn is conn1
    # Close, delete DB (AC-01), and verify next call transparently recreates schema
    db.close()
    cfg.db_path.unlink()
    assert db.get_job("j1") is None
    assert cfg.db_path.is_file()
    db.close()


def test_on_progress_throttles_rapid_stage_progress_updates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """W-P0-1 & P1: Rapid same-stage progress updates throttle; ctx.log() right before report_stage() never drops progress/ETA."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    seed(cfg)
    folder = cfg.resolved_vault_dir / "room"
    manifest = app.state.vault.read_manifest("room")
    manifest.assets.raw_video = "capture.mp4"
    app.state.vault.write_manifest(manifest)
    (folder / "capture.mp4").write_bytes(b"raw")

    clock = Mock(return_value=10.0)
    monkeypatch.setattr(job_runner, "monotonic", clock)
    writes = Mock(wraps=app.state.db.update_job)
    monkeypatch.setattr(app.state.db, "update_job", writes)

    def run(ctx: JobContext) -> None:
        ctx.report_stage("TRAINING", 1.0, eta_sec=100)  # stage change -> flush (1)
        for step in range(2, 50):
            clock.return_value = 10.0 + step * 0.005  # total < 0.25s
            ctx.report_stage("TRAINING", float(step), eta_sec=100 - step)  # throttled!
        clock.return_value = 10.55
        ctx.report_stage("TRAINING", 60.0, eta_sec=40)  # >= 0.5s -> flush (2)
        clock.return_value = 11.10
        ctx.log("checkpoint log right before progress")  # >= 0.5s since last_flush -> flushes log (3)
        ctx.report_stage("TRAINING", 75.0, eta_sec=25)  # immediately after ctx.log() -> MUST flush (4)!
        clock.return_value = 11.11
        ctx.report_stage("TRAINING", 100.0, eta_sec=5)  # stage_progress >= 100 -> immediate flush (5)!
        clock.return_value = 11.12
        ctx.report_stage("EXPORTING", 10.0, eta_sec=5)  # stage change -> flush (6)
        clock.return_value = 11.13
        ctx.report_stage("COMPLETED", 100.0, eta_sec=0)  # terminal -> flush (7)

    monkeypatch.setattr(job_runner, "get_engine", lambda _: Mock(run=run))
    with worker_client(app, headers=auth_headers()) as client:
        client.post("/api/spaces/room/reconstruct", json={})
        app.state.job_runner._queue.join()

    flushes = [(c.kwargs["status"], c.kwargs["stage_progress"], c.kwargs["eta_sec"]) for c in writes.call_args_list]
    assert flushes == [
        ("TRAINING", 1.0, 100),
        ("TRAINING", 60.0, 40),
        ("TRAINING", 60.0, 40),    # ctx.log flush
        ("TRAINING", 75.0, 25),    # immediate report_stage after ctx.log NOT dropped!
        ("TRAINING", 100.0, 5),    # stage_progress >= 100 immediate flush
        ("EXPORTING", 10.0, 5),
        ("COMPLETED", 100.0, 0),
    ]


def test_same_engine_reconstruct_updates_camera_and_cover_while_preview_preserves_edit(tmp_path: Path) -> None:
    """W-P0-2: Same-engine real reconstruct updates camera & cover; progressive preview->final preserves user edit."""
    cfg = make_settings(tmp_path)
    vault_dir = cfg.resolved_vault_dir
    space_id = "2026-12_brush-same_123456"
    space_dir = vault_dir / space_id
    space_dir.mkdir(parents=True)
    (space_dir / "scene.spz").write_bytes(b"OLD_SPZ")
    (space_dir / "cover.jpg").write_bytes(b"OLD_COVER")
    manifest = {
        "schema_version": "1.0",
        "id": space_id,
        "title": "Same Engine Room",
        "captured_at": "2026-12-23T12:00:00+08:00",
        "location": None,
        "assets": {"splat": "scene.spz", "ambient_audio": None, "cover": "cover.jpg", "raw_video": "raw/capture.mp4"},
        "reconstruction": {
            "engine": "brush", "preset": "balanced", "frames_used": 60,
            "splat_count": 50000, "psnr": 25.0, "duration_sec": 100.0,
            "created_at": "2026-12-23T12:00:00+08:00",
        },
        "initial_camera": {"position": [1.0, 1.0, 1.0], "target": [0.0, 0.0, 0.0], "up": [0.0, 1.0, 0.0], "fov": 50.0},
        "pins": [],
    }
    (space_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    new_spz = work_dir / "scene.spz"
    new_spz.write_bytes(b"NEW_SPZ")
    new_cover = work_dir / "cover.jpg"
    new_cover.write_bytes(b"NEW_COVER")
    new_cam = CameraPose(position=[0.0, 0.5, 3.5], target=[0.0, 0.2, 0.0], up=[0.0, 1.0, 0.0], fov=48.0)

    # 1. Same-engine brush -> brush reconstruct MUST update initial_camera & cover.jpg
    ctx = JobContext(
        job_id="job_same_eng", space_id=space_id, title="Same Engine Room",
        captured_at="2026-12-23T12:00:00+08:00", location=None, preset="high",
        engine_name="brush", extract_audio=False, is_reconstruct=True,
        raw_video_path=space_dir / "raw/capture.mp4", work_dir=work_dir,
        vault_dir=vault_dir, samples_dir=cfg.resolved_samples_dir, params={}, settings=cfg,
    )
    res = exporter.finalize_space_export(
        ctx,
        frames=FrameExtractionResult(work_dir, [], new_cover, None),
        poses=PoseEstimationResult(work_dir, None, 80, 80, initial_camera=new_cam),
        training=TrainingResult(new_spz, 90000, 29.0),
        duration_sec=150.0,
    )
    assert res.manifest.initial_camera == new_cam
    assert (space_dir / "cover.jpg").read_bytes() == b"NEW_COVER"
    assert (space_dir / "scene.spz.bak").read_bytes() == b"OLD_SPZ"

    # 2. Progressive preview -> final MUST preserve user-edited initial_camera
    user_cam = CameraPose(position=[9.0, 2.0, 4.0], target=[1.0, 0.0, 0.0], up=[0.0, 1.0, 0.0], fov=60.0)
    m = json.loads((space_dir / "manifest.json").read_text(encoding="utf-8"))
    m["initial_camera"] = user_cam.model_dump()
    (space_dir / "manifest.json").write_text(json.dumps(m), encoding="utf-8")

    ctx_prog = JobContext(
        job_id="job_prog", space_id=space_id, title="Same Engine Room",
        captured_at="2026-12-23T12:00:00+08:00", location=None, preset="balanced",
        engine_name="brush", extract_audio=False, is_reconstruct=False,
        raw_video_path=space_dir / "raw/capture.mp4", work_dir=work_dir,
        vault_dir=vault_dir, samples_dir=cfg.resolved_samples_dir, params={}, settings=cfg,
    )
    ctx_prog.preview_published = True
    res2 = exporter.finalize_space_export(
        ctx_prog,
        frames=FrameExtractionResult(work_dir, [], new_cover, None),
        poses=PoseEstimationResult(work_dir, None, 80, 80, initial_camera=new_cam),
        training=TrainingResult(new_spz, 95000, 30.0),
        duration_sec=180.0,
    )
    assert res2.manifest.initial_camera == user_cam


def test_recordings_cleanup_on_submit_failure_and_startup_sweep(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """W-P0-3: Failed submit cleans recording; explicit startup sweeps CANCELLED & hash-matched COMPLETED, preserving FAILED, mismatched COMPLETED, untracked/AC-01, and lazy-start recordings."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    svc = app.state.upload_service
    uid = svc.init_upload(UploadInitRequest(filename="v.mp4", total_size=4)).upload_id
    svc.put_chunk(uid, 0, b"1234")
    monkeypatch.setattr(app.state.job_runner, "submit_upload_job", Mock(side_effect=RuntimeError("boom")))
    with pytest.raises(RuntimeError, match="boom"):
        svc.complete_upload(uid, UploadCompleteRequest())
    rec_root = cfg.resolved_data_dir / "recordings"
    assert not rec_root.exists() or list(rec_root.iterdir()) == []

    # 1. Lazy start MUST NOT sweep recordings/ (protects newly staged uploads before DB insert)
    app.state.db.init_db()
    app.state.db.create_job(dict(
        job_id="job_cancelled_lazy", space_id="s1", title="T", engine="mock", preset="fast", status="CANCELLED",
    ))
    for name, content in (("job_new_staged", b"fresh"), ("job_cancelled_lazy", b"cancel")):
        d = rec_root / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "input.mp4").write_bytes(content)
    app.state.job_runner.start(lazy=True)
    assert (rec_root / "job_new_staged" / "input.mp4").read_bytes() == b"fresh"
    assert (rec_root / "job_cancelled_lazy" / "input.mp4").read_bytes() == b"cancel"
    app.state.job_runner.shutdown()

    # 2. Explicit startup sweeps CANCELLED and verified COMPLETED, while keeping FAILED, mismatched COMPLETED, and untracked recordings
    for jid, sid, status in (
        ("job_cancelled", "s1", "CANCELLED"),
        ("job_failed", "s1", "FAILED"),
        ("job_done_match", "s_match", "COMPLETED"),
        ("job_done_mismatch", "s_mismatch", "COMPLETED"),
    ):
        app.state.db.create_job(dict(
            job_id=jid, space_id=sid, title="T", engine="mock", preset="fast", status=status,
        ))
        d = rec_root / jid
        d.mkdir(parents=True, exist_ok=True)
        (d / "input.mp4").write_bytes(b"real_video_bytes")

    # Matching archive for job_done_match
    match_raw = cfg.resolved_vault_dir / "s_match" / "raw"
    match_raw.mkdir(parents=True, exist_ok=True)
    (match_raw / "capture.mp4").write_bytes(b"real_video_bytes")

    # Corrupted/mismatched archive for job_done_mismatch (same length, different bytes)
    mismatch_raw = cfg.resolved_vault_dir / "s_mismatch" / "raw"
    mismatch_raw.mkdir(parents=True, exist_ok=True)
    (mismatch_raw / "capture.mp4").write_bytes(b"corrupted_bytes!")

    with worker_client(app):
        assert not (rec_root / "job_cancelled").exists()
        assert not (rec_root / "job_cancelled_lazy").exists()
        assert not (rec_root / "job_done_match").exists()
        assert (rec_root / "job_done_mismatch" / "input.mp4").read_bytes() == b"real_video_bytes"
        assert (rec_root / "job_failed" / "input.mp4").read_bytes() == b"real_video_bytes"
        assert (rec_root / "job_new_staged" / "input.mp4").read_bytes() == b"fresh"

    # 3. AC-01 DB deletion followed by fresh startup MUST preserve failed recording (row is None)
    cfg.db_path.unlink()
    app2 = create_app(cfg)
    with worker_client(app2):
        assert (rec_root / "job_failed" / "input.mp4").read_bytes() == b"real_video_bytes"


def test_cors_allow_headers_and_sec_fetch_site_cross_site_blocked(tmp_path: Path) -> None:
    """W-P0-4 & P0: Explicit CORS headers; Tauri/loopback Origin with Sec-Fetch-Site: cross-site allowed while no-Origin cross-site GET is rejected."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    with worker_client(app, client_host="127.0.0.1") as client:
        # Preflight requesting spoofed CF-Connecting-IP must NOT be echoed back as allowed
        preflight = client.options(
            "/api/spaces",
            headers={
                "Origin": "https://evil.example",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "CF-Connecting-IP",
            },
        )
        allow_hdrs = preflight.headers.get("access-control-allow-headers", "").lower()
        assert "cf-connecting-ip" not in allow_hdrs
        assert "*" not in allow_hdrs

        # Preflight with valid allowed header succeeds
        ok_pre = client.options(
            "/api/spaces",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "X-KeepSpace-Token",
            },
        )
        assert ok_pre.status_code == 200
        assert "x-keepspace-token" in ok_pre.headers.get("access-control-allow-headers", "").lower()

        # Cross-site localhost GET with NO Origin (e.g. <img>/<video>) is rejected with 401
        r_cross = client.get(
            "/api/pairing/info",
            headers={"Host": "127.0.0.1:8787", "Sec-Fetch-Site": "cross-site"},
        )
        assert r_cross.status_code == 401
        assert r_cross.json()["error"]["code"] == "ERR_UNAUTHORIZED"

        # Tauri desktop Origin with Chromium's Sec-Fetch-Site: cross-site is ALLOWED
        r_tauri = client.get(
            "/api/pairing/info",
            headers={
                "Host": "127.0.0.1:8787",
                "Origin": "http://tauri.localhost",
                "Sec-Fetch-Site": "cross-site",
            },
        )
        assert r_tauri.status_code == 200

        # Vite dev loopback Origin with Sec-Fetch-Site: cross-site is ALLOWED
        r_vite = client.get(
            "/api/pairing/info",
            headers={
                "Host": "127.0.0.1:8787",
                "Origin": "http://localhost:5173",
                "Sec-Fetch-Site": "cross-site",
            },
        )
        assert r_vite.status_code == 200

        # Evil Origin with Sec-Fetch-Site: cross-site is still REJECTED
        r_evil = client.get(
            "/api/pairing/info",
            headers={
                "Host": "127.0.0.1:8787",
                "Origin": "https://evil.example",
                "Sec-Fetch-Site": "cross-site",
            },
        )
        assert r_evil.status_code == 401

        # Same-origin localhost GET still succeeds
        r_same = client.get(
            "/api/pairing/info",
            headers={"Host": "127.0.0.1:8787", "Sec-Fetch-Site": "same-origin"},
        )
        assert r_same.status_code == 200


def test_static_dedup_preserved_when_pauses_drop_below_target_frames(monkeypatch: pytest.MonkeyPatch) -> None:
    """W-P1-2: Keep deduplicated frames whenever len(distinct) >= min_sharp_frames even if < target_frames."""
    # 90 frames: 50 static pause frames at level 0, then 40 distinct moving frames at levels 10..400
    paths = [Path(f"f_{i:03d}.jpg") for i in range(90)]
    thumbs = [np.full((48, 48), 0 if i < 50 else (i - 49) * 5, dtype=np.int16) for i in range(90)]
    monkeypatch.setattr(filters, "_score_frame", lambda p: (100.0, thumbs[int(p.stem.split("_")[1])]))
    selected, _ = filters.select_sharp_frames(paths, target_frames=80, min_sharp_frames=20)
    # 1 anchor from the 50-frame pause + 40 distinct moving frames = 41 frames (not 80 with 39 static duplicates!)
    assert len(selected) == 41
    pause_selected = [p for p in selected if int(p.stem.split("_")[1]) < 50]
    assert len(pause_selected) == 1


def test_colab_split_views_interior_eta_phase_and_abort_futures(tmp_path: Path) -> None:
    """W-P1-3: Interior split keeps frame 0 in training; poll logs phases & computes ETA from train_elapsed."""
    for count in (2, 6, 13, 25, 100):
        train_ids, val_ids = rtrain.split_views(count)
        assert 0 in train_ids
        assert len(val_ids) >= 1
        assert set(train_ids).isdisjoint(val_ids)
        assert set(train_ids) | set(val_ids) == set(range(count))
    assert rtrain.split_views(25)[1] == [6, 18]

    # Poll training: phase logs while step == 0, ETA uses train_elapsed
    ctx = context(tmp_path)
    reports: list[tuple] = []
    ctx._on_progress = lambda *args: reports.append(args)
    status_path = ctx.work_dir / "status.json"
    seq = iter([
        dict(state="running", phase="installing_deps", step=0, total=1000, splats=0, loss=None, psnr=None, train_elapsed=0.0),
        dict(state="running", phase="installing_deps", step=0, total=1000, splats=0, loss=None, psnr=None, train_elapsed=0.0),
        dict(state="running", phase="initializing_model", step=0, total=1000, splats=0, loss=None, psnr=None, train_elapsed=0.0),
        dict(state="running", phase="training", step=200, total=1000, splats=500, loss=0.05, psnr=28.0, train_elapsed=20.0),
        dict(state="done", phase="done", step=1000, total=1000, splats=500, loss=0.02, psnr=31.0, eval_psnr=29.5, train_elapsed=100.0),
    ])

    def fetch() -> Path:
        rtrain.write_status(ctx.work_dir, next(seq))
        return status_path

    ctx.sleep_cancellable = Mock()  # type: ignore[method-assign]
    score = cloud._poll_training(ctx, fetch, time.monotonic() + 60)
    assert score == 29.5
    logs = ctx.log_tail()
    assert sum("installing_deps" in line for line in logs) == 1  # deduplicated
    assert any("initializing_model" in line for line in logs)
    # At step 200/1000 with train_elapsed=20s -> ETA should be exact 80s!
    train_reports = [r for r in reports if r[0] == "TRAINING" and r[3] == pytest.approx(23.0)]
    assert train_reports and train_reports[0][4] == 80


def test_direct_npz_to_spz_and_dynamic_shn_scale(tmp_path: Path) -> None:
    """W-P1-4 & W-P1-3: NPZ -> SPZ skips intermediate PLY and preserves dynamically scaled shN."""
    rng = np.random.default_rng(7)
    n = 64
    means = rng.normal(0.0, 1.0, size=(n, 3)).astype(np.float32)
    sh0 = rng.uniform(-0.8, 0.8, size=(n, 3)).astype(np.float32)
    opac = np.full(n, 2.5, dtype=np.float32)
    scales = np.full((n, 3), -3.5, dtype=np.float32)
    quats = np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n, 1))
    shn = rng.uniform(-1.5, 1.5, size=(n, 15, 3)).astype(np.float32)
    shn_scale = max(float(np.percentile(np.abs(shn), 99.9)), 1.0) / 127.0
    shn_q = np.clip(np.rint(shn / shn_scale), -127, 127).astype(np.int8)

    npz_path = tmp_path / "scene.npz"
    np.savez_compressed(
        npz_path,
        means=means, sh0=sh0.astype(np.float16), opacities=opac.astype(np.float16),
        scales=scales.astype(np.float16), quats=quats.astype(np.float16),
        shN_q=shn_q, shN_scale=np.array(shn_scale, dtype=np.float32),
    )

    cloud_npz = read_gaussian_npz(npz_path)
    assert cloud_npz.count == n
    assert cloud_npz.sh_degree == 3
    assert float(np.max(np.abs(cloud_npz.sh_coeffs))) > 1.0  # unclipped before SO(3) rotation!

    spz_path = tmp_path / "scene.spz"
    stats, _ = convert_npz_to_spz(npz_path, spz_path, antialiased=True)
    assert stats.kept_splats == n
    assert spz_path.is_file() and stats.output_bytes == spz_path.stat().st_size
    raw = gzip.decompress(spz_path.read_bytes())
    magic, ver, count, deg, fbits, flags, _ = struct.unpack_from("<IIIBBBB", raw, 0)
    assert (magic, ver, count, deg, fbits, flags) == (SPZ_MAGIC, 3, n, 3, 12, 1)


def test_upload_2048_chunk_cap_missing_truncation_and_completed_ttl(tmp_path: Path) -> None:
    """W-P1-5 & W-P1-7: >2048 chunks rejected, missing_chunks truncated >64, completed upload survives TTL."""
    with pytest.raises(ValidationError, match="2048"):
        UploadInitRequest(filename="huge.mp4", total_size=2049 * 1024, chunk_size=1024)

    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    with worker_client(app, headers=auth_headers()) as client:
        # 100 chunks, upload 0, complete -> missing_chunks truncated to 64 with missing_count=99
        init_res = client.post("/api/uploads/init", json={
            "filename": "many.mp4", "total_size": 100 * 1024, "chunk_size": 1024,
        })
        assert init_res.status_code == 201
        uid = init_res.json()["upload_id"]
        assert client.put(f"/api/uploads/{uid}/chunk/0", content=b"a" * 1024).status_code == 200
        miss = client.post(f"/api/uploads/{uid}/complete", json={})
        assert miss.status_code == 400
        details = miss.json()["error"]["details"]
        assert len(details["missing_chunks"]) == 64
        assert details["missing_count"] == 99
        assert details["truncated"] is True

        # Completed upload remains queryable & replayable even after expires_at passes
        payload = b"completed_payload"
        comp = upload_payload(client, auth_headers(), payload, chunk_size=1024)
        comp_uid = comp["upload_id"]
        poll_job(client, auth_headers(), comp["job_id"])
        past = (datetime.now().astimezone() - timedelta(hours=48)).isoformat(timespec="seconds")
        with closing(sqlite3.connect(cfg.db_path)) as conn:
            conn.execute("UPDATE uploads SET expires_at = ? WHERE upload_id = ?", (past, comp_uid))
            conn.commit()
        st = client.get(f"/api/uploads/{comp_uid}")
        assert st.status_code == 200 and st.json()["status"] == "completed"
        replay = client.post(f"/api/uploads/{comp_uid}/complete", json={})
        assert replay.status_code == 200 and replay.json()["job_id"] == comp["job_id"]


def test_cancel_job_does_not_hold_runner_lock_and_idle_space_checks_active_contexts(tmp_path: Path) -> None:
    """W-P1-7: cancel_job releases runner lock during subprocess termination; idle_space checks _active_contexts."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    runner = app.state.job_runner
    app.state.db.init_db()
    app.state.db.create_job(dict(
        job_id="job_locktest", space_id="room", title="Room",
        engine="brush", preset="fast", status="TRAINING",
    ))
    ctx = context(tmp_path)
    ctx.job_id = "job_locktest"
    ctx.space_id = "room"

    entered = threading.Event()
    release = threading.Event()

    def slow_terminate() -> None:
        entered.set()
        release.wait(3)

    ctx._active_procs[Mock()] = slow_terminate  # type: ignore[index]
    runner._active_contexts["job_locktest"] = ctx

    with ThreadPoolExecutor(2) as pool:
        fut = pool.submit(runner.cancel_job, "job_locktest")
        try:
            assert entered.wait(2)
            # Runner lock MUST NOT be held while slow_terminate() runs!
            acquired = runner._lock.acquire(timeout=0.5)
            assert acquired, "JobRunner._lock stalled during subprocess termination!"
            runner._lock.release()
            # Even though DB status is now CANCELLED, ctx is still in _active_contexts -> idle_space rejects!
            with pytest.raises(Exception) as exc:
                with runner.idle_space("room"):
                    pass
            assert getattr(exc.value, "code", None) == "ERR_SPACE_BUSY"
        finally:
            release.set()
        res = fut.result(3)
        assert res.status == "CANCELLED"
    runner._active_contexts.pop("job_locktest", None)
    app.state.db.close()


def test_distance_weighted_max_splats_cap_and_gsplat_custom_defaults(tmp_path: Path) -> None:
    """W-P2-1 & W-P2-2: Distance weighting prefers foreground splats; gsplat custom bases on gsplat balanced."""
    # 12 foreground splats clustered around origin (median ~ 0) vs 8 far background splats at x=6.0
    pos = np.vstack([
        np.tile([0.2, 0.0, 0.0], (12, 1)),
        np.tile([6.0, 0.0, 0.0], (8, 1)),
    ]).astype(np.float32)
    cloud = GaussianCloud(
        positions=pos,
        f_dc=np.zeros((20, 3), dtype=np.float32),
        opacity=np.full(20, 2.0, dtype=np.float32),
        log_scales=np.full((20, 3), -3.0, dtype=np.float32),
        quats_wxyz=np.tile([1.0, 0.0, 0.0, 0.0], (20, 1)).astype(np.float32),
    )
    pruned, _, counts = prune_and_canonicalize(cloud, prune_floaters=False, max_splats=12)
    assert counts["pruned_cap"] == 8
    assert float(np.max(pruned.positions[:, 0])) == pytest.approx(0.2)

    # gsplat custom preset without .env overrides bases on gsplat balanced (100, 1600, 600k, 10k, 3)
    cfg = Settings(_env_file=None)
    custom_gsplat = cfg.resolve_preset_params("custom", engine="gsplat", iterations=14000)
    assert custom_gsplat == {
        "target_frames": 100,
        "max_image_edge": 1600,
        "max_splats": 600_000,
        "iterations": 14_000,
        "sh_degree": 3,
    }


def test_brush_cover_downscale_ply_pruning_and_polling_log_filter(tmp_path: Path) -> None:
    """W-P1-5 & W-P2-1 & W-P2-2: Cover thumbnail <=900px, superseded PLYs pruned, uvicorn polling filter."""
    # Cover downscale
    big = tmp_path / "big.jpg"
    Image.new("RGB", (1920, 1080), (120, 80, 40)).save(big, format="JPEG")
    out_cover = tmp_path / "cover.jpg"
    brush_engine._save_cover_thumbnail(big, out_cover)
    with Image.open(out_cover) as thumb:
        assert max(thumb.size) == 900
        assert thumb.size == (900, 506)

    # Superseded PLY pruning preserves preview step until published and always keeps newest
    export_dir = tmp_path / "export"
    export_dir.mkdir()
    for step in (2000, 4000, 6000):
        (export_dir / f"export_{step:05d}.ply").write_bytes(b"ply")
    brush_engine._prune_superseded_plys(export_dir, keep_preview_step=2000)
    assert sorted(p.name for p in export_dir.glob("*.ply")) == ["export_02000.ply", "export_06000.ply"]
    brush_engine._prune_superseded_plys(export_dir, keep_preview_step=None)
    assert [p.name for p in export_dir.glob("*.ply")] == ["export_06000.ply"]

    # Access log filter drops 200 OK polling endpoints, keeps mutations & errors
    import run

    flt = run._PollingAccessLogFilter()
    rec_drop = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                                 ("127.0.0.1:1", "GET", "/api/pairing/info?x=1", "1.1", 200), None)
    rec_keep_err = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                                     ("127.0.0.1:1", "GET", "/api/pairing/info", "1.1", 401), None)
    rec_keep_post = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                                      ("127.0.0.1:1", "POST", "/api/uploads/init", "1.1", 201), None)
    assert not flt.filter(rec_drop)
    assert flt.filter(rec_keep_err)
    assert flt.filter(rec_keep_post)


def test_stale_while_revalidate_probes_and_relative_cloudflared(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """W-P1-6 & W-P2-2: Stale-while-revalidate probes don't block; relative CLOUDFLARED_PATH resolves."""
    # Colab probe stale-while-revalidate
    clock = Mock(return_value=1.0)
    monkeypatch.setattr(cloud, "time", SimpleNamespace(monotonic=clock))
    probe = cloud._ColabProbe()
    bg_ran = threading.Event()

    def slow_probe(_cmd, **_kwargs):
        if clock.return_value > 10.0:
            bg_ran.set()
            return SimpleNamespace(returncode=0)
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(cloud.subprocess, "run", slow_probe)
    assert probe.get_cached("Ubuntu") is False  # cold -> sync
    clock.return_value = 30.0  # expired (> 15s)
    # Stale-while-revalidate returns previous cached False immediately and refreshes asynchronously
    assert probe.get_cached("Ubuntu") is False
    assert bg_ran.wait(2.0)
    # Wait briefly for _store to finish
    deadline = time.monotonic() + 2.0
    while probe.get_cached("Ubuntu") is False and time.monotonic() < deadline:
        time.sleep(0.01)
    assert probe.get_cached("Ubuntu") is True

    # Relative CLOUDFLARED_PATH resolution
    rel_dir = tmp_path / "rel_bin"
    rel_dir.mkdir()
    cf = rel_dir / "cloudflared.exe"
    cf.write_bytes(b"MZ")
    cf.chmod(0o755)
    monkeypatch.setattr(remote, "WORKER_ROOT", tmp_path)
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    mgr = remote.CloudflareTunnelManager(make_settings(tmp_path, cloudflared_path="rel_bin/cloudflared.exe"))
    assert mgr.resolve_binary() == str(cf.resolve())


def test_db_schema_id_replacement_expired_upload_release_and_terminal_create_job(tmp_path: Path) -> None:
    """P1 db.py: Replaced DB file re-initializes schema; expired uploads & terminal create_job release handle."""
    cfg = make_settings(tmp_path)
    app = create_app(cfg)
    db = app.state.db
    db.init_db()
    # Terminal create_job releases persistent handle immediately
    db.create_job(dict(job_id="j_done", space_id="s1", title="T", engine="mock", preset="fast", status="COMPLETED"))
    assert db._conn is None

    # Replace DB file with an empty file while idle -> _schema_id mismatch triggers init_db()
    cfg.db_path.unlink()
    cfg.db_path.write_bytes(b"")
    assert db.get_job("j_done") is None
    assert db._conn is None

    # Expired uploading row must NOT pin the persistent DB connection open
    past = (datetime.now().astimezone() - timedelta(hours=2)).isoformat(timespec="seconds")
    db.create_upload(dict(
        upload_id="upl_expired", status="uploading", filename="a.mp4", total_size=10,
        chunk_size=10, total_chunks=1, title="T", captured_at=past, preset="fast",
        engine="mock", expires_at=past,
    ))
    assert db.get_upload("upl_expired") is not None
    assert db._conn is None


def test_tailscale_probe_exception_recovery_and_banner_waits_for_initial_probe(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """P1 & P2 remote_access/pairing: _refresh_background resets _refreshing on error; banner waits for initial probe."""
    det = remote.TailscaleDetector(async_refresh=True)
    monkeypatch.setattr(det, "_probe", Mock(side_effect=RuntimeError("cli crash")))
    with pytest.raises(RuntimeError, match="cli crash"):
        det._refresh_background()
    assert det._refreshing is False
    assert det._initial_probe_done.is_set()

    # print_startup_banner waits for in-flight initial probe so Tailscale URL appears in banner
    mgr = pairing.PairingManager(make_settings(tmp_path, print_qr_on_startup=True, port=8787))
    allow = threading.Event()

    def slow_probe() -> str:
        allow.wait(2.0)
        return "100.64.9.9"

    monkeypatch.setattr(mgr.remote_access.tailscale, "_probe", slow_probe)
    monkeypatch.setattr(pairing, "detect_lan_ip", lambda: "192.168.1.10")
    monkeypatch.setattr(pairing, "detect_gpu_info", lambda: "CPU")
    lines: list[str] = []
    monkeypatch.setattr(pairing, "print", lambda msg: lines.append(str(msg)), raising=False)
    mgr.remote_access.tailscale.trigger_refresh()
    threading.Timer(0.05, allow.set).start()
    mgr.print_startup_banner()
    assert any("100.64.9.9:8787" in line for line in lines)


def test_spz_npz_validation_and_deterministic_gzip_header(tmp_path: Path) -> None:
    """P2 spz.py: read_gaussian_npz validates shapes & finite scale; SPZ gzip header leaks no filename."""
    # Invalid 1D positions
    bad1 = tmp_path / "bad1.npz"
    np.savez(bad1, means=np.zeros((3,), dtype=np.float32), sh0=np.zeros((1, 3)), opacities=np.zeros((1,)),
             scales=np.zeros((1, 3)), quats=np.zeros((1, 4)), shN_q=np.zeros((1, 0, 3), dtype=np.int8),
             shN_scale=np.array(1.0, dtype=np.float32))
    with pytest.raises(ValueError, match="positions"):
        read_gaussian_npz(bad1)

    # Non-finite shN_scale
    bad2 = tmp_path / "bad2.npz"
    np.savez(bad2, means=np.zeros((2, 3), dtype=np.float32), sh0=np.zeros((2, 3)), opacities=np.zeros((2,)),
             scales=np.zeros((2, 3)), quats=np.tile([1, 0, 0, 0], (2, 1)).astype(np.float32),
             shN_q=np.zeros((2, 3, 3), dtype=np.int8), shN_scale=np.array(float("nan"), dtype=np.float32))
    with pytest.raises(ValueError, match="Non-finite"):
        read_gaussian_npz(bad2)

    # Invalid shN_q degree (5 != 0|3|8|15)
    bad3 = tmp_path / "bad3.npz"
    np.savez(bad3, means=np.zeros((2, 3), dtype=np.float32), sh0=np.zeros((2, 3)), opacities=np.zeros((2,)),
             scales=np.zeros((2, 3)), quats=np.tile([1, 0, 0, 0], (2, 1)).astype(np.float32),
             shN_q=np.zeros((2, 5, 3), dtype=np.int8), shN_scale=np.array(0.01, dtype=np.float32))
    with pytest.raises(ValueError, match="shN_q"):
        read_gaussian_npz(bad3)

    # Deterministic gzip header: FNAME bit (0x08) unset and mtime == 0
    good = tmp_path / "good.npz"
    np.savez(good, means=np.array([[0, 0, 0], [1, 0, 0]], dtype=np.float32),
             sh0=np.zeros((2, 3), dtype=np.float16), opacities=np.full((2,), 3.0, dtype=np.float16),
             scales=np.full((2, 3), -3.0, dtype=np.float16),
             quats=np.tile([1, 0, 0, 0], (2, 1)).astype(np.float16),
             shN_q=np.zeros((2, 0, 3), dtype=np.int8), shN_scale=np.array(0.01, dtype=np.float32))
    out_spz = tmp_path / "secret_local_path.spz"
    convert_npz_to_spz(good, out_spz)
    header = out_spz.read_bytes()[:10]
    assert header[:2] == b"\x1f\x8b"
    assert (header[3] & 0x08) == 0  # FNAME flag unset -> no filename leaked
    assert struct.unpack_from("<I", header, 4)[0] == 0  # mtime == 0
