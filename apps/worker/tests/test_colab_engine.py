"""Exercise the complete local pipeline with an isolated fake WSL/Colab boundary."""

import gzip
import json
import struct
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image
from pydantic import ValidationError

from app import pairing
from app.config import Settings
from app.engines import brush_engine, colab_engine as cloud, get_engine
from app.engines import remote_gsplat_train as remote
from app.engines.base import EngineError, FrameExtractionResult, JobCancelledError, PoseEstimationResult
from app.engines.geometry import compute_colmap_canonical_alignment
from app.main import create_app
from app.media import VideoMetadata
from app.schemas import ReconstructRequest, UploadInitRequest
from tests.conftest import make_settings, worker_client
from tests.test_capture_and_sh import ply_values
from tests.test_pipeline_resilience import context
from tests.test_spz_and_geometry import _write_colmap_binary_model

EMPTY = "[colab] No active sessions found on server.\n"
OTHER = "[unrelated] other-endpoint | Hardware: GPU | Shape: standard | Variant: GPU\n"


def test_config_and_detection(tmp_path, monkeypatch):
    assert cloud.wsl_path(r"D:\中文 files\abc.jpg") == "/mnt/d/中文 files/abc.jpg"
    assert cloud.wsl_path("/tmp/a") == "/tmp/a"
    with pytest.raises(ValueError):
        cloud.wsl_path("../oops")
    with pytest.raises(ValidationError):
        Settings(_env_file=None, colab_gpu="A100;shutdown")
    assert ReconstructRequest(engine="gsplat").engine == "gsplat"
    assert UploadInitRequest(filename="a.mp4", total_size=10, engine="gsplat").engine == "gsplat"
    cfg = make_settings(tmp_path, colab_enabled=True, colab_wsl_distro="TestDistro")
    manager = pairing.PairingManager(cfg)
    monkeypatch.setattr(pairing, "resolve_binary", lambda name: name != cfg.brush_path)
    run = Mock(return_value=SimpleNamespace(returncode=0))
    monkeypatch.setattr(cloud.subprocess, "run", run)
    cloud.colab_available.cache_clear()
    assert manager.available_engines() == ["mock", "gsplat"]
    cmd = run.call_args.args[0]
    assert cmd[:3] == ["wsl.exe", "-d", "TestDistro"] and cmd[-1] == "version"
    cfg.colab_enabled = False
    assert manager.available_engines() == ["mock"]
    cfg.colab_enabled = True
    cloud.colab_available.cache_clear()
    run.side_effect = FileNotFoundError()
    assert manager.available_engines() == ["mock"]
    cloud.colab_available.cache_clear()
    for preset, expected in [
        ("fast", (60, 1280, 400000, 5000, 2)),
        ("balanced", (100, 1600, 800000, 12000, 3)),
        ("high", (150, 1920, 1200000, 20000, 3)),
    ]:
        assert tuple(cfg.resolve_preset_params(preset, engine="gsplat").values()) == expected


def model(root, n=13):
    cams = [(i+1, f"frame_{i:04d}.jpg", (1, 0, 0, 0), (-i/100, 0, 0)) for i in range(n)]
    points = np.array([[0, 0, 1], [0, 0, 2], [-1, 0, 3], [1, 0, 3]])
    sparse = root / "sparse/0"
    _write_colmap_binary_model(sparse, cams, points)
    (sparse / "cameras.bin").write_bytes(struct.pack("<QIiQQ4d", 1, 1, 1, 16, 16, 15, 16, 8, 8))
    (root / "images").mkdir(exist_ok=True)
    for _, name, *_ in cams:
        Image.new("RGB", (16, 16), (1, 2, 3)).save(root / "images" / name)
    (root / "images" / "private.jpg").touch()
    (root / "secret.mp4").touch()
    return sparse


@pytest.fixture
def job(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.settings.colab_enabled = True
    ctx.settings.colab_gpu = "A100"
    ctx.settings.colab_wsl_distro = "Ubuntu"
    ctx.job_id = "job_ab1234567890"
    ctx.engine_name = "gsplat"
    ctx.params = ctx.settings.resolve_preset_params(ctx.preset, engine="gsplat")
    ctx.settings.min_sharp_frames = 1
    ctx.settings.blur_variance_threshold = 0
    ctx.raw_video_path.write_bytes(b"raw")
    lease = ctx.settings.resolved_data_dir / "colab_leases.json"
    engine = get_engine(ctx.engine_name)
    monkeypatch.setattr(engine, "_require_binary", lambda name, *_: name)
    monkeypatch.setattr(cloud, "colab_available", lambda _: True)
    monkeypatch.setattr(cloud, "time", SimpleNamespace(monotonic=cloud.time.monotonic, sleep=lambda _: None))
    return ctx, engine, lease


def cleanup_mock(monkeypatch, outputs):
    commands = []

    def cleanup(cmd, **kwargs):
        assert "--all" not in cmd
        args = cmd[cmd.index("colab")+1:]
        commands.append(args)
        return SimpleNamespace(returncode=0, stdout=next(outputs) if args == ["sessions"] else "")

    monkeypatch.setattr(cloud.subprocess, "run", cleanup)
    return commands


@pytest.mark.parametrize("fallback,chunked", [("L4", False), ("T4", True)])
def test_all_stages_upload_allowlist_progress_publication(job, monkeypatch, fallback, chunked):
    ctx, engine, lease = job
    ctx.extract_audio = True
    ctx.settings.min_sharp_frames = 15
    reports = []
    ctx._on_progress = lambda *args: reports.append(args)
    monkeypatch.setattr(brush_engine, "probe_video_metadata", lambda *_: VideoMetadata(duration=10))
    monkeypatch.setattr(engine, "_detect_colmap_flag_prefixes", lambda _: ("Ext", "Match", "Ext"))
    monkeypatch.setattr(engine, "_supports_global_mapper", lambda _: True)
    monkeypatch.setattr(engine, "_supports_view_graph_calibrator", lambda _: True)
    cleanup = cleanup_mock(monkeypatch, iter([OTHER]))
    if chunked:
        monkeypatch.setattr(cloud, "_CHUNK", 2048)
    gpus, uploaded, stages = [], [], []
    vm = ctx.work_dir / "fake_vm"
    vm.mkdir()
    name = "ks-1234567890"

    def run(cmd, **kwargs):
        if cmd[0] == "ffmpeg":
            if "-q:v" in cmd:
                assert cmd[cmd.index("-q:v")+1] == "1" and "1600" in cmd[cmd.index("-vf")+1]
                for i in range(15):
                    Image.new("RGB", (16, 16), (10*i, 0, 0)).save(ctx.work_dir / f"candidates/cand_{i:05d}.jpg")
            else:
                (ctx.work_dir / "ambient.m4a").write_bytes(b"local audio")
            return 0
        if cmd[0] == "colmap":
            stages.append(cmd[1])
            if cmd[1] == "global_mapper":
                model(ctx.work_dir)
            if cmd[1] == "image_undistorter":
                model(ctx.work_dir / "undistorted")
            return 0
        assert json.loads(lease.read_text()) == {name: "Ubuntu"}
        assert kwargs["timeout"] > 0 and kwargs["log_output"] is False
        action, session, target, *args = cmd[cmd.index("colab")+1:]
        assert session == "-s" and target == name
        on_line = kwargs["on_line"]
        if action == "new":
            gpus.append(args[-1])
            if args[-1] != fallback:
                on_line("HTTP 400: rejected accelerator, no quota")
                return 1
        elif action == "upload":
            uploaded.append(args[-1])
            path = Path(args[-1]).name
            if path.startswith("dataset.zip"):
                (vm / path).write_bytes((ctx.work_dir / path).read_bytes())
            else:
                assert path == "remote_gsplat_train.py"
        elif action == "exec":
            assert {"KS_STEPS=12000", "KS_CAP=800000", "KS_SH=3"} <= set(args)
            remote.unpack_dataset(vm)
            with zipfile.ZipFile(vm / "dataset.zip") as archive:
                assert set(archive.namelist()) == {
                    *(f"images/frame_{i:04d}.jpg" for i in range(13)),
                    "sparse/0/cameras.bin", "sparse/0/images.bin", "sparse/0/points3D.bin",
                }
            views, xyz, rgb = remote.read_model(vm)
            assert len(views) == 13 and xyz.shape == rgb.shape == (4, 3)
            assert views[-1][1][0, 3] == pytest.approx(-0.12)
            train, held = remote.split_views(len(views))
            assert held == [0, 12] and set(train) == set(range(1, 12))
            on_line("STEP 6000/12000 splats=25 loss=0.15 psnr=35.25")
            on_line("EVAL_PSNR=27.5")
            remote.write_ply(vm / "scene.ply", ply_values(25, 15))
            parts = remote.split_ply(vm / "scene.ply", 2048 if chunked else 1_000_000)
            (vm / "metrics.json").write_text(json.dumps(dict(psnr=27.5, splats=25, parts=parts)))
        else:
            assert action == "download"
            filename = Path(args[0]).name
            (ctx.work_dir / filename).write_bytes((vm / filename).read_bytes())
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    result = engine.run(ctx)
    assert stages == ["feature_extractor", "sequential_matcher", "view_graph_calibrator",
                      "global_mapper", "image_undistorter"]
    assert gpus == (["A100", "L4"] if fallback == "L4" else ["A100", "L4", "T4"])
    assert uploaded[-1] == "content/remote_gsplat_train.py"
    assert cleanup == [["stop", "-s", name], ["sessions"]]
    assert json.loads(lease.read_text()) == {}
    assert any(a[0] == "TRAINING" and a[3] == 50 and a[4] >= 1 for a in reports)
    meta = result.manifest.reconstruction
    assert (meta.engine, meta.frames_used, meta.psnr, meta.splat_count) == ("gsplat", 13, 27.5, 25)
    space = ctx.vault_dir / ctx.space_id
    raw = gzip.decompress((space / "scene.spz").read_bytes())
    assert raw[12:16] == bytes([3, 12, 1, 0])
    assert (space / "raw/capture.mp4").read_bytes() == b"raw"
    assert (space / "ambient.m4a").read_bytes() == b"local audio"
    assert (space / "cover.jpg").exists()


@pytest.mark.parametrize("outcome", ["cancel", "failure", "quota", "timeout"])
def test_cleanup_on_errors(job, monkeypatch, outcome):
    ctx, engine, lease = job
    root = ctx.work_dir / "undistorted"
    sparse = model(root)
    alignment = compute_colmap_canonical_alignment(sparse)
    poses = PoseEstimationResult(root, sparse, 13, 13, alignment=alignment)
    frames = FrameExtractionResult(root, list((root / "images").glob("*.jpg")), None, None)
    calls = cleanup_mock(monkeypatch, iter([EMPTY]))
    attempted = []

    def run(cmd, **kwargs):
        attempted.append(cmd[-1])
        assert lease.exists()
        if outcome == "quota":
            kwargs["on_line"]("quota error")
            return 1
        if outcome == "failure":
            return 2
        if outcome == "timeout":
            raise EngineError("ERR_RECONSTRUCTION_FAILED", "Timeout")
        if "upload" in cmd:
            ctx.cancel()
            ctx.check_cancelled()
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", run)
    with pytest.raises(JobCancelledError if outcome == "cancel" else EngineError):
        engine.train_splats(ctx, frames, poses)
    assert calls == [["stop", "-s", "ks-1234567890"], ["sessions"]]
    assert json.loads(lease.read_text()) == {}
    if outcome == "quota":
        assert attempted == ["A100", "L4", "T4"]
    if outcome == "failure":
        assert attempted == ["A100"]


def test_orphan_recovery_verifies_and_retains_unconfirmed_lease(job, monkeypatch):
    ctx, _, path = job
    ctx.settings.colab_enabled = False
    cloud._update_lease(path, "ks-orphan", "Ubuntu")
    calls = cleanup_mock(monkeypatch, iter([
        OTHER.replace("unrelated", "ks-orphan"), "unrecognized output", OTHER.replace("unrelated", "?"), EMPTY,
    ]))
    with worker_client(create_app(ctx.settings)):
        assert json.loads(path.read_text()) == {"ks-orphan": "Ubuntu"}
    cloud.recover_colab_leases(ctx.settings)
    assert calls == [["stop", "-s", "ks-orphan"], ["sessions"]] * 4
    assert json.loads(path.read_text()) == {}


def test_timeout_kills_quiet_subprocess(tmp_path):
    ctx = context(tmp_path)
    with pytest.raises(EngineError, match="time budget"):
        ctx.run_subprocess([sys.executable, "-c", "import time; time.sleep(30)"], timeout=0.2)


def test_disabled_or_missing_undistortion_cannot_start_vm(job, monkeypatch):
    ctx, engine, path = job
    run = Mock()
    monkeypatch.setattr(ctx, "run_subprocess", run)
    frames = FrameExtractionResult(ctx.work_dir, [], None, None)
    poses = PoseEstimationResult(ctx.work_dir, None, 13, 15)
    with pytest.raises(EngineError, match="undistorted"):
        engine.train_splats(ctx, frames, poses)
    ctx.settings.colab_enabled = False
    with pytest.raises(EngineError, match="disabled"):
        engine.train_splats(ctx, frames, poses)
    assert not path.exists()
    run.assert_not_called()


def test_bad_lease_never_issues_broad_stop(job, monkeypatch):
    ctx, _, path = job
    path.parent.mkdir(exist_ok=True)
    path.write_text('{"--all":"Ubuntu"}')
    calls = cleanup_mock(monkeypatch, iter([]))
    cloud.recover_colab_leases(ctx.settings)
    assert calls == []
    assert path.read_text() == '{"--all":"Ubuntu"}'


def test_view_graph_calibrator_probe_cached(monkeypatch):
    probe = Mock(return_value=SimpleNamespace(returncode=0, stdout="--database_path", stderr=""))
    monkeypatch.setattr(brush_engine.subprocess, "run", probe)
    detect = brush_engine.BrushEngine._supports_view_graph_calibrator
    assert detect("test-colmap-4") and detect("test-colmap-4")
    assert probe.call_count == 1
    assert probe.call_args.args[0] == ["test-colmap-4", "view_graph_calibrator", "-h"]
    probe.return_value = SimpleNamespace(returncode=1, stdout="", stderr="unknown option")
    assert not detect("test-colmap-3")
