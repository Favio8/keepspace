"""No WSL, network or GPU: exercise ambiguous replies, cleanup and deadlines at a fake CLI boundary."""

import hashlib
import io
import json
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest

from app.engines import colab_engine as cloud, remote_gsplat_train as remote
from app.engines.base import EngineError, JobCancelledError, JobContext
from app.errors import KeepSpaceError
from tests.conftest import make_settings

EMPTY = "[colab] No active sessions found on server.\n"
UNKNOWN = "[?] unknown-endpoint | Hardware: GPU | Shape: standard | Variant: GPU\n"
NAME = "ks-1234567890"


@pytest.mark.parametrize("degree", [0, 1, 2, 3])
def test_low_iteration_budget_trains_all_requested_sh_bands(degree):
    for steps in (1000, 2200, 3000, 5000, 18000):
        schedule = [remote.active_sh_degree(i, steps, degree) for i in range(steps)]
        assert schedule == sorted(schedule)
        assert set(schedule) == set(range(degree + 1))
        assert schedule.count(degree) >= steps // (degree + 1)
        if steps >= 5000:
            assert schedule == [min(degree, i // 1000) for i in range(steps)]


def test_remote_output_filters_nonrepresentable_half_precision_and_invisible_rows():
    values = {
        "means": np.zeros((8, 3), np.float32), "sh0": np.zeros((8, 1, 3), np.float32),
        "opacities": np.zeros(8, np.float32), "scales": np.zeros((8, 3), np.float32),
        "quats": np.ones((8, 4), np.float32), "shN": np.zeros((8, 15, 3), np.float32),
    }
    values["means"][0, 0] = 70_000  # full precision channel
    values["means"][1, 0] = np.nan
    values["sh0"][2, 0, 2] = 70_000
    values["opacities"][3] = 70_000
    values["scales"][4, 1] = -70_000
    values["quats"][5, 0] = np.inf
    values["shN"][6, 1, 0] = np.nan
    values["opacities"][7] = -50
    np.testing.assert_array_equal(remote.transfer_mask(values), [True] + [False] * 7)
    values["opacities"][0] = -50
    with pytest.raises(ValueError, match="visible"):
        remote.transfer_mask(values)


@pytest.fixture
def job(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, _env_file=None, colab_enabled=True, colab_wsl_distro="TestWSL")
    ctx = JobContext(
        job_id="job_ab1234567890", space_id="room", title="Room", captured_at="2026-12-23",
        location=None, preset="high", engine_name="gsplat", extract_audio=False, is_reconstruct=False,
        raw_video_path=tmp_path / "original.mp4", work_dir=tmp_path / "work", vault_dir=cfg.resolved_vault_dir,
        samples_dir=cfg.resolved_samples_dir, params={"iterations": 13_000}, settings=cfg,
    )
    dataset = ctx.work_dir / "dataset.zip"
    dataset.write_bytes(b"synthetic dataset")
    monkeypatch.setattr(cloud, "_dataset", lambda *_: dataset)
    monkeypatch.setattr(cloud, "time", SimpleNamespace(monotonic=cloud.time.monotonic, sleep=lambda _: None))
    monkeypatch.setattr(ctx, "sleep_cancellable", lambda _: ctx.check_cancelled())
    monkeypatch.setattr(ctx, "run_subprocess", Mock(side_effect=AssertionError("Unexpected command")))
    monkeypatch.setattr(cloud.subprocess, "run", Mock(side_effect=AssertionError("Unexpected CLI call")))
    return ctx, cfg.resolved_data_dir / "colab_leases.json"


def cleanup_boundary(monkeypatch, replies, events, *, lost_stop=False):
    responses = iter(replies)

    def run(cmd, **kwargs):
        args = cmd[cmd.index("colab") + 1:]
        assert args in (["sessions"], ["stop", "-s", NAME])
        events.append(args[0])
        assert 0 < kwargs["timeout"] <= 15
        if args[0] == "stop" and lost_stop:
            raise subprocess.TimeoutExpired("stop", 1)
        return SimpleNamespace(returncode=0, stdout=next(responses) if args == ["sessions"] else "")

    monkeypatch.setattr(cloud.subprocess, "run", run)


@pytest.mark.parametrize("problem", ["eof", "reset", "websocket", "503", "mixed"])
def test_ambiguous_new_must_reconcile_before_retrying(job, monkeypatch, problem):
    ctx, lease = job
    events = []
    cleanup_boundary(monkeypatch, [UNKNOWN] * 4, events)

    def new(cmd, **kwargs):
        events.append(cmd[-1])
        if problem == "eof":
            raise EOFError()
        if problem == "reset":
            raise ConnectionResetError()
        if problem == "websocket":
            raise EngineError("ERR_RECONSTRUCTION_FAILED", "WebSocket dropped")
        kwargs["on_line"]("HTTP 503" if problem == "503" else "quota check lost connection")
        kwargs["on_line"]("unexpected error")
        return 1

    monkeypatch.setattr(ctx, "run_subprocess", new)
    with pytest.raises(EngineError, match="colab sessions"):
        cloud.ColabEngine().train_splats(ctx, None, None)
    assert events == ["A100", "sessions"] + ["stop", "sessions"] * 3
    assert json.loads(lease.read_text()) == {NAME: "TestWSL"}


def test_transient_retry_only_after_server_proves_absence(job, monkeypatch):
    ctx, lease = job
    events = []
    cleanup_boundary(monkeypatch, [EMPTY, EMPTY], events)

    def run(cmd, **kwargs):
        action = cmd[cmd.index("colab") + 1]
        events.append(cmd[-1] if action == "new" else action)
        if len(events) == 1:
            kwargs["on_line"]("SSL EOF")
            return 1
        if action == "upload":
            ctx.cancel()
            ctx.check_cancelled()
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    with pytest.raises(JobCancelledError):
        cloud.ColabEngine().train_splats(ctx, None, None)
    assert events == ["A100", "sessions", "A100", "upload", "stop", "sessions"]
    assert json.loads(lease.read_text()) == {}


def test_orphan_retry_does_not_stop_live_sessions_and_accepts_lost_stop_ack(job, monkeypatch):
    ctx, lease = job
    events = []
    cleanup_boundary(monkeypatch, [EMPTY], events, lost_stop=True)
    with cloud._session(ctx, lease, NAME, "TestWSL"):
        cloud.recover_colab_leases(ctx.settings)
        cloud.check_colab_leases(ctx.settings)
        assert json.loads(lease.read_text()) == {NAME: "TestWSL"} and not events
    assert events == ["stop", "sessions"] and json.loads(lease.read_text()) == {}


def test_unverified_lease_blocks_new_admission_and_can_be_recovered_on_retry(job, monkeypatch):
    ctx, lease = job
    events = []
    monkeypatch.setattr("app.media.resolve_binary", lambda name: name)
    monkeypatch.setattr(cloud, "colab_available", lambda _: True)
    cloud._update_lease(lease, NAME, "TestWSL")
    cleanup_boundary(monkeypatch, [UNKNOWN, "malformed", UNKNOWN, EMPTY], events)
    with pytest.raises(KeepSpaceError) as error:
        ctx.settings.preflight_engine("gsplat")
    assert error.value.status_code == 409 and error.value.code == "ERR_ENGINE_CHOICE"
    assert json.loads(lease.read_text()) == {NAME: "TestWSL"}
    ctx.settings.preflight_engine("gsplat")
    assert events == ["stop", "sessions"] * 4 and json.loads(lease.read_text()) == {}
    ctx.run_subprocess.assert_not_called()


@pytest.mark.parametrize("step", [0, 50])
def test_valid_but_unchanged_status_stalls_without_spending_entire_budget(job, monkeypatch, step):
    ctx, _ = job
    ctx.settings.colab_stall_timeout_sec = 11
    clock = SimpleNamespace(now=0.)
    monkeypatch.setattr(cloud.time, "monotonic", lambda: clock.now)
    monkeypatch.setattr(ctx, "sleep_cancellable", lambda seconds: setattr(clock, "now", clock.now + seconds))
    calls = []

    def fetch():
        calls.append(clock.now)
        remote.write_status(ctx.work_dir, dict(
            state="running", phase="training" if step else "setup", step=step, total=1000,
            splats=42, loss=0.01, psnr=27., train_elapsed=clock.now, job_id=ctx.job_id,
        ))
        return ctx.work_dir / "status.json"

    with pytest.raises(EngineError, match="stalled"):
        cloud._poll_training(ctx, fetch, deadline=1800.)
    assert calls == [0., 7.] and clock.now == 11.


def test_lost_launch_ack_uses_status_and_retries_download_with_clean_destination(job, monkeypatch):
    ctx, lease = job
    events = []
    cleanup_boundary(monkeypatch, [EMPTY], events)
    raw = io.BytesIO()
    np.savez(raw, means=np.zeros((10, 3), dtype=np.float32))
    data = raw.getvalue()
    split = len(data) // 2
    model = {f"scene.npz.{i:04d}": part for i, part in enumerate((data[:split], data[split:]))}
    metrics = dict(format="npz", parts=2, job_id=ctx.job_id, psnr=30., splats=10,
                   model_sha256=hashlib.sha256(data).hexdigest())
    status = dict(state="done", job_id=ctx.job_id, step=13_000, total=13_000, eval_psnr=30.)

    def run(cmd, **kwargs):
        action, _, session, *args = cmd[cmd.index("colab") + 1:]
        assert session == NAME
        if action == "exec":
            assert {"KS_STEPS=13000", "KS_SH=3", "KS_JOB_ID=" + ctx.job_id} <= set(args)
            assert "KS_DATASET_SHA256=" + hashlib.sha256(b"synthetic dataset").hexdigest() in args
            events.append("exec")
            raise EOFError("launch reply lost")
        if action == "download":
            filename = Path(args[0]).name
            dest = ctx.work_dir / filename
            events.append(filename)
            assert not dest.exists()
            if filename == "status.json":
                dest.write_text(json.dumps(status))
            elif filename == "metrics.json":
                dest.write_text(json.dumps(metrics))
            elif filename.endswith(".0000") and events.count(filename) == 1:
                dest.write_bytes(b"partial")
                raise ConnectionResetError()
            else:
                dest.write_bytes(model[filename])
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    result = cloud.ColabEngine().train_splats(ctx, None, None)
    assert events[:3] == ["exec", "status.json", "metrics.json"]
    assert events.count("exec") == events.count("status.json") == 1 and events.count("scene.npz.0000") == 2
    assert events[-2:] == ["stop", "sessions"] and json.loads(lease.read_text()) == {}
    assert result.splat_path.read_bytes() == data and result.splat_count == 10
    assert not list(ctx.work_dir.glob("scene.npz.*"))


def test_failed_local_split_cleans_only_its_own_files_before_reserving_a_vm(job, monkeypatch):
    ctx, lease = job
    monkeypatch.setattr(cloud, "_CHUNK", 3)
    existing = ctx.work_dir / "dataset.zip.0001"
    existing.write_bytes(b"unrelated")
    with pytest.raises(FileExistsError):
        cloud.ColabEngine().train_splats(ctx, None, None)
    assert existing.read_bytes() == b"unrelated" and not (ctx.work_dir / "dataset.zip.0000").exists()
    assert (ctx.work_dir / "dataset.zip").read_bytes() == b"synthetic dataset"
    assert not lease.exists()
    ctx.run_subprocess.assert_not_called()


@pytest.mark.parametrize("failure", ["failed", "checksum", "empty"])
def test_failed_model_download_cleans_partial_output_and_joins_siblings(job, monkeypatch, failure):
    ctx, _ = job
    started = threading.Barrier(2)
    terminated = threading.Event()
    monkeypatch.setattr(ctx, "terminate_active_processes", terminated.set)

    def download(filename, *, abort):
        path = ctx.work_dir / filename
        path.write_bytes(b"partial")
        started.wait(5)
        if filename.endswith(".0000"):
            if failure == "failed":
                raise OSError("transfer failed")
            if failure == "empty":
                path.write_bytes(b"")
        elif failure != "checksum":
            assert terminated.wait(5) and abort.is_set()
        return path

    with pytest.raises((OSError, EngineError), match="transfer failed|checksum|chunk size"):
        cloud._download_model(ctx, {"format": "npz", "parts": 2, "model_sha256": "bad"}, download)
    assert not list(ctx.work_dir.glob("scene.npz*"))


def test_remote_rejects_missing_or_wrong_dataset_chunks_and_bounds_training(job, monkeypatch):
    ctx, _ = job
    root = ctx.work_dir
    archive = root / "dataset.zip"
    archive.unlink()
    for index in (0, 2):
        (root / f"dataset.zip.{index:04d}").write_bytes(b"part")
    with pytest.raises(ValueError, match="Missing"):
        remote.unpack_dataset(root)
    assert not list(root.glob("dataset.zip*"))
    archive.write_bytes(b"wrong")
    monkeypatch.setenv("KS_DATASET_SHA256", "not-the-original")
    with pytest.raises(ValueError, match="checksum"):
        remote.unpack_dataset(root)
    monkeypatch.setitem(sys.modules, "fcntl", SimpleNamespace(flock=Mock(), LOCK_EX=1, LOCK_NB=2))
    monkeypatch.setenv("KS_STEPS", "12000")
    monkeypatch.setenv("KS_JOB_ID", ctx.job_id)
    monkeypatch.setenv("KS_TIMEOUT_SEC", "123")
    child = Mock(side_effect=subprocess.TimeoutExpired("trainer", 123))
    monkeypatch.setattr(remote.subprocess, "run", child)
    remote.supervise(root)
    remote.supervise(root)
    child.assert_called_once()
    assert child.call_args.kwargs["timeout"] == 123
    status = json.loads((root / "status.json").read_text())
    assert status["state"] == "failed" and status["job_id"] == ctx.job_id and "123" in status["error"]
