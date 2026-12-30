"""Host, network and reconstruction tool checks without real LAN or GPU access."""

import json
import socket
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image

from app import media, pairing
from app.engines import brush_engine
from app.engines.base import EngineError, PoseEstimationResult
from app.engines.brush_engine import BrushEngine
from tests.conftest import make_settings
from tests.test_pipeline_resilience import context


def interfaces(monkeypatch, adapters):
    stats = {name: SimpleNamespace(isup=up) for name, (up, _) in adapters.items()}
    addrs = {
        name: [SimpleNamespace(address=ip, family=socket.AF_INET6 if ":" in ip else socket.AF_INET)
               for ip in ips]
        for name, (_, ips) in adapters.items()
    }
    monkeypatch.setattr(pairing.psutil, "net_if_stats", lambda: stats)
    monkeypatch.setattr(pairing.psutil, "net_if_addrs", lambda: addrs)


def test_lan_ip_skips_vpn_and_virtual_adapters(monkeypatch):
    virtual = ("vEthernet", "WSL", "Hyper-V", "VMware", "VirtualBox", "Clash", "Mihomo",
               "Meta", "utun0", "tun0", "tap1", "ZeroTier", "et_1", "Bluetooth", "Docker", "br-42")
    adapters = {name: (True, ["10.1.2.3"]) for name in virtual}
    adapters.update({
        "Tailscale": (True, ["100.99.10.20"]),
        "Ethernet": (False, ["192.168.0.5"]),
        "other": (True, ["127.0.1.1", "169.254.1.1", "198.18.0.1", "198.19.2.3", "100.64.1.2"]),
    })
    interfaces(monkeypatch, adapters)
    assert pairing.detect_lan_ip() == "127.0.0.1"
    assert pairing.detect_tailscale_ip() == "100.99.10.20"
    adapters["unknown"] = (True, ["10.99.9.1"])
    adapters["Wi-Fi"] = (True, ["192.168.7.42", "fe80::abc%5"])
    interfaces(monkeypatch, adapters)
    assert pairing.detect_lan_ip() == "192.168.7.42"

    def local(host):
        return pairing.is_localhost_request(SimpleNamespace(client=SimpleNamespace(host=host), headers={}))

    assert local("127.0.0.1") and local("::1")
    assert not local("192.168.7.42") and not local("::ffff:192.168.7.42") and not local("fe80::abc")
    assert not local("192.168.7.43") and not local("192.168.0.5")


def test_telemetry_prime_cache_and_ascii_banner(tmp_path, monkeypatch):
    clock = Mock(return_value=1)
    cpu = Mock(side_effect=[0.0, 15.0, 24.0])
    lan = Mock(return_value="192.168.2.3")
    monkeypatch.setattr(pairing, "monotonic", clock)
    monkeypatch.setattr(pairing.psutil, "cpu_percent", cpu)
    monkeypatch.setattr(pairing, "detect_lan_ip", lan)
    monkeypatch.setattr(pairing, "detect_gpu_info", lambda: "CPU")
    manager = pairing.PairingManager(make_settings(tmp_path, print_qr_on_startup=True, port=8765))
    monkeypatch.setattr(manager.remote_access.tailscale, "detect", lambda: "100.64.1.2")
    assert cpu.call_count == 1
    first = manager.build_pairing_info()
    assert first.cpu_percent == 15.0
    clock.return_value = 2.99
    assert first == manager.build_pairing_info() and lan.call_count == 1
    clock.return_value = 3
    assert manager.build_pairing_info().cpu_percent == 24.0 and lan.call_count == 2
    lines = []

    def ascii_print(message):
        lines.append(message.encode("ascii").decode())

    monkeypatch.setattr(pairing, "print", ascii_print, raising=False)
    manager.print_startup_banner()
    banner, qr = lines
    assert "Local Console: http://127.0.0.1:8765" in banner
    assert "LAN URL: http://192.168.2.3:8765" in banner
    assert "Tailscale URL: http://100.64.1.2:8765" in banner
    assert "WARNING" in banner and "Desktop Console" in banner
    assert "##" in qr and set(qr) <= {"#", " ", "\n"}


def test_bundled_tools_and_accurate_engine_list(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(media.shutil, "which", lambda _: None)
    manager = pairing.PairingManager(make_settings(
        tmp_path, ffmpeg_path="ffmpeg", colmap_path="colmap", brush_path="brush",
        reconstruction_engine="brush", colab_enabled=False,
    ))

    def install(name):
        path = tmp_path / "tools" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        path.chmod(0o755)
        return path

    bat = install("colmap/COLMAP.bat")
    assert media.resolve_binary("colmap") == str(bat)
    exe = install("colmap/bin/colmap.exe")
    assert media.resolve_binary("colmap") == media.resolve_binary(str(bat)) == str(exe)
    assert not media.resolve_binary("missing_colmap")
    install("ffmpeg/bin/ffmpeg.exe")
    assert manager.available_engines() == ["mock"]
    install("brush/brush_app.exe")
    assert manager.available_engines() == ["mock", "brush"]
    manager.settings.ffmpeg_path = "absent_tool"
    assert manager.available_engines() == ["mock"]


def test_preflight_missing_brush_before_video_probe(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.settings.brush_path = "no-brush"
    monkeypatch.setattr(brush_engine, "resolve_binary", lambda name: None if name == "no-brush" else name)
    probe = Mock(side_effect=AssertionError("probe ran before preflight"))
    monkeypatch.setattr(brush_engine, "probe_video_metadata", probe)
    with pytest.raises(EngineError) as exc:
        BrushEngine().extract_frames(ctx)
    assert exc.value.code == "ERR_ENGINE_BINARY_MISSING"
    assert exc.value.details["binary"] == "brush"
    assert not (ctx.work_dir / "candidates").exists()
    probe.assert_not_called()


def test_native_fps_and_candidate_cleanup(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    ctx.settings.min_sharp_frames = 1
    ctx.settings.blur_variance_threshold = 0
    ctx.raw_video_path.touch()
    monkeypatch.setattr(brush_engine, "resolve_binary", lambda name: name)
    monkeypatch.setattr(media, "_resolve_ffprobe", lambda _: "custom-probe")
    metadata = {"format": {"duration": "0.3"}, "streams": [{"avg_frame_rate": "24000/1001"}]}
    run = Mock(return_value=SimpleNamespace(returncode=0, stdout=json.dumps(metadata)))
    monkeypatch.setattr(media.subprocess, "run", run)

    def extract(cmd, *, timeout):
        assert timeout == ctx.settings.ffmpeg_timeout_sec
        # Temporal selection cannot duplicate source frames when the requested
        # rate exceeds the video's native rate. Keep the original VFR timestamps.
        vf = cmd[cmd.index("-vf") + 1]
        assert "select=" in vf and "fps=" not in vf
        assert cmd[cmd.index("-fps_mode") + 1] == "vfr"
        assert cmd[cmd.index("-frame_pts") + 1] == "1"
        assert cmd[cmd.index("-enc_time_base") + 1] == "1:1000000"
        Image.new("L", (4, 4)).save(ctx.work_dir / "candidates/cand_00001.jpg")
        return 0

    monkeypatch.setattr(ctx, "run_subprocess", extract)
    result = BrushEngine().extract_frames(ctx)
    assert result.selected_frames[0].is_file() and result.cover_path.is_file()
    assert not (ctx.work_dir / "candidates").exists()
    run.return_value.stdout = "1.5"
    assert media.probe_video_duration("ffmpeg", ctx.raw_video_path) == 1.5
    assert run.call_args.args[0][0] == "custom-probe"


def test_colmap_help_cached_and_brush_cwd_isolated(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    binary = str(tmp_path / "colmap")
    help_text = "--FeatureExtraction.use_gpu --SiftExtraction.max_num_features"
    help_run = Mock(return_value=SimpleNamespace(stdout=help_text, stderr=""))
    monkeypatch.setattr(brush_engine.subprocess, "run", help_run)
    for _ in range(2):
        assert BrushEngine()._detect_colmap_flag_prefixes(binary) == (
            "FeatureExtraction", "FeatureMatching", "SiftExtraction"
        )
    help_run.assert_called_once()
    monkeypatch.setattr(brush_engine, "resolve_binary", lambda name: binary)
    run = Mock(return_value=1)
    monkeypatch.setattr(ctx, "run_subprocess", run)
    engine = BrushEngine()
    with pytest.raises(EngineError, match="feature_extractor"):
        engine.estimate_poses(ctx, SimpleNamespace(frames_dir=tmp_path, selected_frames=[]))
    cmd = run.call_args.args[0]
    assert cmd[cmd.index("--SiftExtraction.max_num_features") + 1] == "6144"
    with pytest.raises(EngineError, match="Brush training"):
        engine.train_splats(ctx, None, PoseEstimationResult(tmp_path, None, 1, 1))
    cwd = run.call_args.kwargs["cwd"]
    assert cwd == ctx.settings.resolved_data_dir / "brush_cache" and cwd.is_dir()
