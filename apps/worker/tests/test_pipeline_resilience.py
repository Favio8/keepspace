import gzip
import json
import os
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import psutil
import pytest

from app import media
from app.engines import base
from app.engines.base import EngineError, JobCancelledError, JobContext, PoseEstimationResult
from app.engines.brush_engine import BrushEngine
from app.engines.filters import parse_colmap_registered_images, select_and_promote_best_colmap_model
from app.engines.geometry import parse_colmap_images
from tests.conftest import make_settings


def context(tmp_path):
    cfg = make_settings(tmp_path)
    return JobContext(job_id="job_worker", space_id="room", title="Room", captured_at="2026-12-23",
                      location=None, preset="balanced", engine_name="brush", extract_audio=False,
                      is_reconstruct=False, raw_video_path=tmp_path / "raw.mp4",
                      work_dir=tmp_path / "work", vault_dir=cfg.resolved_vault_dir,
                      samples_dir=cfg.resolved_samples_dir, params={}, settings=cfg)


def test_colmap_empty_observation_line_and_binary_priority(tmp_path):
    (tmp_path / "images.txt").write_text("1 1 0 0 0 0 0 0 1 a.jpg\n\n2 1 0 0 0 0 0 0 1 b.jpg\n\n")
    assert parse_colmap_registered_images(tmp_path) == 2
    assert [p.name for p in parse_colmap_images(tmp_path)] == ["a.jpg", "b.jpg"]
    (tmp_path / "images.bin").write_bytes(struct.pack("<Q", 10))
    assert parse_colmap_registered_images(tmp_path) == 10


@pytest.mark.parametrize("fail", [False, True])
def test_promotion_retains_unrelated_dirs_and_rolls_back(tmp_path, monkeypatch, fail):
    for folder, count in [("notes", 99), ("0", 1), ("2", 12)]:
        (tmp_path / folder).mkdir()
        (tmp_path / folder / "images.bin").write_bytes(struct.pack("<Q", count))
    rename = Path.rename
    attempts = []

    def locked(path, dest):
        if path.name == "2":
            attempts.append(True)
            if fail or len(attempts) <= 2:
                raise PermissionError
        return rename(path, dest)

    monkeypatch.setattr(Path, "rename", locked)
    if fail:
        with pytest.raises(PermissionError):
            select_and_promote_best_colmap_model(tmp_path)
        assert parse_colmap_registered_images(tmp_path / "0") == 1
        assert parse_colmap_registered_images(tmp_path / "2") == 12
    else:
        for _ in range(2):
            assert select_and_promote_best_colmap_model(tmp_path) == (tmp_path / "0", 12, 0)
        assert len(attempts) == 3
    assert parse_colmap_registered_images(tmp_path / "notes") == 99


def test_ffprobe_bad_tags_and_failures(tmp_path, monkeypatch):
    video = tmp_path / "video.mp4"
    video.touch()
    monkeypatch.setattr(media, "_resolve_ffprobe", lambda _: "ffprobe")
    run = Mock()
    monkeypatch.setattr(media.subprocess, "run", run)
    for payload in ([], {"format": []}, {"format": {"duration": "inf", "tags": [1]}}, {}):
        run.return_value = SimpleNamespace(returncode=0, stdout=json.dumps(payload))
        assert media.probe_video_metadata("", video) == media.VideoMetadata()
    tags = {"LOCATION": "bad", "Location-eng": "-34.1257-108.8238+412.5/"}
    run.return_value = SimpleNamespace(returncode=0, stdout=json.dumps({"format": {"tags": tags}}))
    assert media.probe_video_metadata("", video).location == {"lat": -34.1257, "lng": -108.8238, "name": None}
    assert run.call_args.kwargs["encoding"] == "utf-8"
    run.return_value = SimpleNamespace(returncode=1, stdout="bad")
    assert media.probe_video_metadata("", video) == media.VideoMetadata()
    run.side_effect = subprocess.TimeoutExpired("ffprobe", 10)
    assert media.probe_video_metadata("", video) == media.VideoMetadata()


@pytest.mark.parametrize("failure", [JobCancelledError, OSError])
def test_heartbeat_join_on_error(tmp_path, monkeypatch, failure):
    ctx = context(tmp_path)
    engine = BrushEngine()
    monkeypatch.setattr(engine, "_require_binary", lambda *args: "brush_app.exe")
    run = Mock(side_effect=failure)
    monkeypatch.setattr(ctx, "run_subprocess", run)
    with pytest.raises(failure):
        engine.train_splats(ctx, None, PoseEstimationResult(tmp_path, None, 1, 1))
    cmd = run.call_args.args[0]
    assert cmd[cmd.index("--sh-degree") + 1] == "0"
    assert not any(t.name == "brush-heartbeat-job_worker" for t in threading.enumerate())


def test_failed_taskkill_falls_back(monkeypatch):
    proc = Mock(pid=101)
    proc.poll.return_value = None
    monkeypatch.setattr(base.platform, "system", lambda: "Windows")
    run = Mock(return_value=SimpleNamespace(returncode=1))
    monkeypatch.setattr(base.subprocess, "run", run)
    parent, child = Mock(), Mock()
    parent.children.return_value = [child]
    monkeypatch.setattr(base.psutil, "Process", Mock(return_value=parent))
    base.kill_process_tree(proc)
    child.kill.assert_called_once()
    assert run.call_args.args[0] == ["taskkill", "/F", "/T", "/PID", "101"]
    proc.terminate.assert_called_once()


def test_cancel_during_process_registration_and_callback_failure(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    popen = subprocess.Popen
    children = []

    def launch(*args, **kwargs):
        proc = popen(*args, **kwargs)
        if args[0][0] == "taskkill":
            return proc
        children.append(proc)
        ctx.cancel()
        return proc

    with monkeypatch.context() as patch:
        patch.setattr(base.subprocess, "Popen", launch)
        with pytest.raises(JobCancelledError):
            ctx.run_subprocess([sys.executable, "-c", "import time; time.sleep(3)"])
    assert children[0].returncode is not None and children[0].stdout.closed
    ctx = context(tmp_path)
    with pytest.raises(ValueError):
        ctx.run_subprocess([sys.executable, "-u", "-c", "print('ready'); import time; time.sleep(3)"],
                           on_line=Mock(side_effect=ValueError))
    assert not ctx._active_procs


@pytest.mark.skipif(os.name != "nt", reason="Windows batch wrapper")
def test_batch_cancel_kills_live_child(tmp_path):
    ctx = context(tmp_path)
    wrapper = tmp_path / "wrapper.bat"
    wrapper.write_text(f'@echo off\n"{sys.executable}" -u -c "import os,time; print(os.getpid()); time.sleep(10)"\n')
    ready = threading.Event()
    pids = []

    def child(line):
        if line.isdecimal():
            pids.append(int(line))
            ready.set()

    with ThreadPoolExecutor(1) as pool:
        task = pool.submit(ctx.run_subprocess, [str(wrapper)], on_line=child)
        try:
            assert ready.wait(5)
        finally:
            ctx.cancel()
        with pytest.raises(JobCancelledError):
            task.result(5)
    # A terminated process can remain visible until Windows releases its handles.
    deadline = time.monotonic() + 2
    while psutil.pid_exists(pids[0]) and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not psutil.pid_exists(pids[0])


@pytest.mark.skipif(os.name != "nt", reason="Win32 Job Object")
@pytest.mark.parametrize("cancel", [False, True])
def test_exited_wrapper_leaves_inherited_stdout(tmp_path, cancel):
    ctx = context(tmp_path)
    # Use the base executable so the venv launcher cannot keep the wrapper alive.
    wrapper = (
        "import subprocess,sys,os; "
        "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)']); "
        "print(p.pid, flush=True); os._exit(0)"
    )
    ready = threading.Event()
    children = []

    def observe(line):
        children.append(psutil.Process(int(line)))
        proc = next(iter(ctx._active_procs))
        assert proc.wait(timeout=2) == 0 and proc.poll() == 0
        assert children[0].is_running()
        ready.set()

    with ThreadPoolExecutor(1) as pool:
        task = pool.submit(ctx.run_subprocess, [sys._base_executable, "-c", wrapper],
                           timeout=8 if cancel else 1.5, on_line=observe)
        try:
            assert ready.wait(3)
            if cancel:
                ctx.cancel()
            with pytest.raises(JobCancelledError if cancel else EngineError,
                               match="cancelled" if cancel else "time budget"):
                task.result(timeout=4)
            children[0].wait(timeout=2)
            assert not children[0].is_running() and not ctx._active_procs
        finally:
            for child in children:
                if child.is_running():
                    child.kill()


def test_brush_prefers_transformable_ply_and_reads_native_count(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    engine = BrushEngine()
    monkeypatch.setattr(engine, "_require_binary", lambda *args: "brush_app.exe")
    monkeypatch.setattr(ctx, "run_subprocess", Mock(return_value=0))
    poses = PoseEstimationResult(tmp_path, None, 1, 1)
    export = ctx.work_dir / "export"
    export.mkdir()
    native = export / "scene.spz"
    native.write_bytes(gzip.compress(struct.pack("<4sIIBBBB", b"NGSP", 3, 2, 0, 12, 0, 0) + bytes(40)))
    assert engine.train_splats(ctx, None, poses).splat_count == 2
    poses.alignment = object()
    with pytest.raises(EngineError, match="alignment"):
        engine.train_splats(ctx, None, poses)
    ply = export / "scene.ply"
    ply.write_bytes(b"ply\nelement vertex 5\nend_header\n")
    assert engine.train_splats(ctx, None, poses).splat_path == ply
