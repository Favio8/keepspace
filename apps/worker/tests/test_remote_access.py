"""Remote access security, lifecycle and subprocess tests without a real public tunnel."""

import hmac
import io
import json
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app import pairing, remote_access as remote
from app.main import create_app
from tests.conftest import TEST_TOKEN, auth_headers, make_settings, worker_client

PROXY = {"CF-Connecting-IP": "203.0.113.1"}
ASSET = "/vault/alpha/attachments/照片.jpg"
CONTROLS = [
    ("POST", "/api/remote/tunnel/start"),
    ("POST", "/api/remote/tunnel/stop"),
    ("POST", "/api/remote/cloudflared/install"),
    ("PATCH", "/api/remote/settings"),
]


@pytest.fixture
def app(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path)
    for name in ("alpha", "beta"):
        folder = cfg.resolved_vault_dir / name
        (folder / "attachments").mkdir(parents=True)
        (folder / "manifest.json").write_text("{}")
        (folder / "attachments" / "照片.jpg").write_bytes(b"image")
    application = create_app(cfg)
    monkeypatch.setattr(application.state.remote_access.tailscale, "detect", lambda: None)
    monkeypatch.setattr(application.state.remote_access.tailscale, "trigger_refresh", lambda: None)
    monkeypatch.setattr(application.state.remote_access.sleep_guard, "_apply", lambda flags: None)
    monkeypatch.setattr(application.state.pairing, "available_engines", lambda: ["mock"])
    monkeypatch.setattr(pairing, "detect_lan_ip", lambda: "192.168.0.3")
    monkeypatch.setattr(pairing, "detect_gpu_info", lambda: "CPU")
    return application


def test_tauri_loopback_origins_allowed_on_direct_localhost(app):
    with worker_client(app) as client:
        assert client.get("/api/pairing/info", headers={"Origin": "https://evil.example"}).status_code == 401
        assert client.post("/api/remote/tunnel/start", headers={"Origin": "https://evil.example"}).status_code == 403
        for origin in ("http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"):
            assert client.get("/api/pairing/info", headers={"Origin": origin}).status_code == 200
            assert client.get(ASSET, headers={"Origin": origin}).status_code == 200
            assert client.patch("/api/remote/settings", headers={"Origin": origin}, json={"keep_awake": True}).status_code == 200
            # Proxied request spoofing tauri.localhost MUST still be rejected!
            assert client.get("/api/pairing/info", headers={"Origin": origin, **PROXY}).status_code == 401


@pytest.mark.parametrize("client_host,headers", [
    ("127.0.0.1", {"CF-Connecting-IP": "127.0.0.1"}),
    ("127.0.0.1", {"cf-RAY": ""}),
    ("127.0.0.1", {"X-Forwarded-For": "127.0.0.1"}),
    ("127.0.0.1", {"X-Forwarded-Host": "localhost"}),
    ("127.0.0.1", {"X-Forwarded-Proto": "http"}),
    ("127.0.0.1", {"X-Real-IP": "127.0.0.1"}),
    ("::1", {"Forwarded": "for=127.0.0.1"}),
    ("::1", {"Host": "outside.example:8787"}),
    ("127.0.0.1", {"Host": "localhost@outside.example"}),
    ("127.0.0.1", {"Origin": "https://outside.example"}),
    ("192.168.2.12", {}),
    ("::ffff:127.0.0.1", {}),
])
def test_remote_boundary(app, client_host, headers, monkeypatch):
    tunnel = app.state.remote_access.tunnel
    monkeypatch.setattr(tunnel, "install_cloudflared", Mock())
    monkeypatch.setattr(tunnel, "start", Mock())
    with worker_client(app, client_host=client_host, headers={"Host": "localhost:8787", **headers}) as client:
        for path in ("/api/pairing/info", ASSET, "/api/remote/status"):
            response = client.get(path)
            assert response.status_code == 401
            assert response.json()["error"]["code"] == "ERR_UNAUTHORIZED"
            assert "set-cookie" not in response.headers
        assert client.get("/api/remote/status", headers=auth_headers()).status_code == 200
        for method, path in CONTROLS:
            response = client.request(method, path, json={}, headers=auth_headers())
            assert response.status_code == 403
            assert response.json()["error"] == {
                "code": "ERR_FORBIDDEN",
                "message": "This control endpoint is restricted to direct localhost access",
                "details": {},
            }
        tunnel.install_cloudflared.assert_not_called()
        tunnel.start.assert_not_called()


@pytest.mark.parametrize("host", ["127.0.0.1:8787", "LOCALHOST", "[::1]:8787", "::1"])
def test_loopback_hosts(app, host):
    with worker_client(app, client_host="::1", headers={"Host": host}) as client:
        assert client.get(ASSET).content == b"image"
        assert client.get("/api/pairing/info").status_code == 200
        assert client.get("/api/remote/status").status_code == 200
        assert client.get("/api/spaces").status_code == 401


def test_vault_header_cookie_and_head(app):
    with worker_client(app, headers=PROXY) as client:
        assert client.head(ASSET).status_code == 401
        for headers in (auth_headers(), {"Authorization": f"Bearer {TEST_TOKEN}"}):
            assert client.get(ASSET, headers=headers).content == b"image"
        assert client.get(ASSET, headers={"Cookie": "ks_vault_session=bad"}).status_code == 401
        response = client.get("/api/pairing/info", headers=auth_headers())
        cookie = response.headers["set-cookie"]
        digest = hmac.new(TEST_TOKEN.encode(), b"keepspace-vault-session-v1", "sha256").hexdigest()
        assert f"ks_vault_session={digest}" in cookie
        assert all(key in cookie.lower() for key in ("httponly", "samesite=strict", "path=/vault"))
        assert "secure" not in cookie.lower()
        assert response.headers["cache-control"] == "no-store"
        assert client.get(ASSET).content == b"image"
        assert client.head(ASSET).status_code == 200
        assert client.get(ASSET, headers={"Range": "bytes=0-1"}).content == b"im"
        assert client.get("/api/pairing/info").status_code == 401
        assert client.get("/api/spaces").status_code == 401
        app.state.pairing._token = "rotated"
        assert client.get(ASSET).status_code == 401


@pytest.mark.parametrize("url,headers", [
    ("https://testserver/api/pairing/info", {}),
    ("/api/pairing/info", {"X-Forwarded-Proto": "HTTPS"}),
    ("/api/pairing/info", {"X-Forwarded-Proto": " HTTPS , http"}),
])
def test_secure_cookie(app, url, headers):
    with worker_client(app, headers=PROXY) as client:
        response = client.get(url, headers={**auth_headers(), **headers})
        assert "Secure" in response.headers["set-cookie"]


def test_vault_signature_scope_bounds_and_malformed_input(app, monkeypatch):
    now = 1800000000
    monkeypatch.setattr(pairing, "time", SimpleNamespace(time=lambda: now))

    def sign(exp):
        msg = f"alpha/attachments/照片.jpg:{exp}".encode()
        return {"exp": exp, "sig": hmac.new(TEST_TOKEN.encode(), msg, "sha256").hexdigest()}

    with worker_client(app, headers=PROXY) as client:
        for exp in (now - 30, now, now + 604800):
            assert client.get(ASSET, params=sign(exp)).content == b"image"
        valid = sign(now)
        assert client.get(ASSET.replace("attachments/", "attachments%5C"), params=valid).status_code == 200
        for target in ("/vault/alpha/manifest.json", ASSET.replace("alpha", "beta")):
            assert client.get(target, params=valid).status_code == 401
        for params in (
            sign(now - 31), sign(now + 604801), sign("1.2"), sign("9" * 5000),
            {**valid, "exp": now + 1}, {**valid, "sig": "a" * 64}, {**valid, "sig": "无效"},
            {"sig": valid["sig"]}, {"exp": now},
        ):
            assert client.get(ASSET, params=params).status_code == 401


@pytest.mark.parametrize("flag", ["require_auth", "require_vault_auth"])
def test_auth_opt_out_keeps_controls_local(app, flag):
    setattr(app.state.settings, flag, False)
    with worker_client(app, headers=PROXY) as client:
        assert client.get(ASSET).status_code == 200
        assert not client.get("/api/remote/status", headers=auth_headers()).json()["vault_auth_enforced"]
        assert client.post("/api/remote/tunnel/stop").status_code == 403


def test_shared_rate_limit_per_ip_reset_and_expiry(app, monkeypatch):
    clock = Mock(return_value=5)
    monkeypatch.setattr(pairing, "monotonic", clock)
    with worker_client(app, headers=PROXY) as client:
        paths = [ASSET, "/api/pairing/info", "/api/spaces", "/api/remote/status"]
        for _ in range(2):
            for path in paths * 5:
                assert client.get(path, headers=auth_headers("wrong")).status_code == 401
            response = client.get(ASSET)
            assert response.status_code == 429
            assert response.json()["error"]["code"] == "ERR_RATE_LIMITED"
            assert client.get(ASSET, headers={"CF-Connecting-IP": "203.0.113.2"}).status_code == 429
            assert client.get("/api/health").status_code == 200
            assert client.get(ASSET, headers=auth_headers()).status_code == 429
            clock.return_value += 60
            assert client.get(ASSET, headers=auth_headers()).status_code == 200
        assert client.get(ASSET).status_code == 401


def test_local_controls_persistence_and_startup(app, monkeypatch):
    manager = app.state.remote_access
    tunnel = manager.tunnel
    for method in ("start", "stop", "install_cloudflared"):
        monkeypatch.setattr(tunnel, method, Mock())
    monkeypatch.setattr(manager.sleep_guard, "set_enabled", Mock())
    with worker_client(app) as client:
        for method, path in CONTROLS:
            response = client.request(method, path, json={"keep_awake": True})
            assert response.status_code == 200
            assert response.json() == manager.status().model_dump()
        tunnel.start.assert_called_once()
        tunnel.stop.assert_called_once()
        tunnel.install_cloudflared.assert_called_once()
        manager.sleep_guard.set_enabled.assert_called_with(True)
        assert client.patch("/api/remote/settings", json={"auto_start_tunnel": True}).status_code == 200
        for body in ({"keep_awake": None}, {"keep_awake": "false"}, {"require_auth": False}):
            assert client.patch("/api/remote/settings", json=body).status_code == 422
        path = manager.settings.resolved_data_dir / "remote_settings.json"
        assert json.loads(path.read_bytes()) == {"keep_awake": True, "auto_start_tunnel": True}
    manager.settings.keep_awake = manager.settings.auto_start_tunnel = False
    with worker_client(app):
        assert manager.settings.keep_awake and manager.settings.auto_start_tunnel
        tunnel.start.assert_called_with(wait=False)
    path.write_text('{"keep_awake": "true", "auto_start_tunnel": null}')
    manager.settings.keep_awake = manager.settings.auto_start_tunnel = False
    manager.store.load()
    assert not manager.settings.keep_awake and not manager.settings.auto_start_tunnel


@pytest.mark.parametrize("advertised_port", [None, 19876])
def test_pairing_v2_order_labels_and_dedup(app, monkeypatch, advertised_port):
    manager = app.state.remote_access
    manager.settings.port = 8787
    manager.settings.advertised_port = advertised_port
    monkeypatch.setattr(manager.tailscale, "detect", lambda: "100.70.0.2")
    manager.tunnel.custom_url = "https://example.com"
    manager.tunnel._state("running", "https://one.trycloudflare.com")
    info = app.state.pairing.build_pairing_info()
    assert [e.kind for e in info.endpoints] == ["lan", "tailscale", "tunnel", "custom"]
    assert [e.label for e in info.endpoints] == [
        "家庭局域网", "Tailscale 远程", "Cloudflare 远程隧道", "自定义远程地址",
    ]
    assert info.remote == manager.status()
    port = advertised_port or 8787
    assert info.port == port and info.base_url == f"http://192.168.0.3:{port}"
    assert info.remote.tailscale_url == info.endpoints[1].url == f"http://100.70.0.2:{port}"
    assert json.loads(info.qr_payload) == {
        "type": "keepspace_pair", "version": 2, "url": info.base_url, "token": TEST_TOKEN,
        "node_name": info.node_name, "endpoints": [{"kind": e.kind, "url": e.url} for e in info.endpoints],
    }
    manager.tunnel.custom_url = "https://ONE.trycloudflare.com:443/"
    assert [e.kind for e in app.state.pairing.build_pairing_info().endpoints] == ["lan", "tailscale", "tunnel"]


def test_windows_guard_balances_thread_scoped_calls(monkeypatch):
    calls = []

    def apply(flags):
        calls.append((threading.get_ident(), flags))

    kernel = SimpleNamespace(SetThreadExecutionState=apply)
    monkeypatch.setattr(remote.ctypes, "windll", SimpleNamespace(kernel32=kernel), raising=False)
    monkeypatch.setattr(remote.platform, "system", lambda: "Windows")
    guard = remote.SleepGuard()
    guard.set_enabled(True)
    guard.set_enabled(True)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pool.submit(guard.set_enabled, False).result()
    guard.set_enabled(True)
    guard.shutdown()
    guard.shutdown()
    assert [flags for _, flags in calls] == [0x80000001, 0x80000000] * 2
    assert calls[0][0] == calls[1][0] != threading.get_ident()
    assert calls[2][0] == calls[3][0]
    kernel.SetThreadExecutionState = Mock(side_effect=OSError)
    guard.set_enabled(True)
    guard.shutdown()
    monkeypatch.setattr(remote.platform, "system", lambda: "Linux")
    guard.set_enabled(True)
    guard.shutdown()
    assert kernel.SetThreadExecutionState.call_count == 2


def test_tailscale_cli_cache_and_stopped(monkeypatch):
    clock = Mock(return_value=10)
    monkeypatch.setattr(remote, "time", SimpleNamespace(monotonic=clock))
    monkeypatch.setattr(remote.shutil, "which", lambda _: "tailscale.exe")
    output = {
        "BackendState": "Running",
        "Self": {"TailscaleIPs": ["::1", "100.63.1.2", "100.128.2.1", "100.70.0.1", "100.70.0.2"]},
    }
    run = Mock(return_value=SimpleNamespace(stdout=json.dumps(output)))
    monkeypatch.setattr(remote.subprocess, "run", run)
    monkeypatch.setattr(pairing, "detect_tailscale_ip", Mock(return_value="100.90.0.5"))
    monkeypatch.setattr(remote, "_default_detector", remote.TailscaleDetector())
    assert remote.detect_tailscale_status() == "100.70.0.1"
    output["BackendState"] = "Stopped"
    run.return_value.stdout = json.dumps(output)
    clock.return_value = 19.99
    assert remote.detect_tailscale_status() == "100.70.0.1"
    run.assert_called_once_with(["tailscale.exe", "status", "--json"], capture_output=True, timeout=2, check=True)
    clock.return_value = 20
    assert remote.detect_tailscale_status() is None
    pairing.detect_tailscale_ip.assert_not_called()


@pytest.mark.parametrize("binary", [None, "tailscale"])
def test_tailscale_adapter_fallback(monkeypatch, binary):
    monkeypatch.setattr(remote.shutil, "which", lambda _: binary)
    monkeypatch.setattr(remote.platform, "system", lambda: "Linux")
    monkeypatch.setattr(remote.subprocess, "run", Mock(side_effect=subprocess.TimeoutExpired("tailscale", 2)))
    monkeypatch.setattr(pairing, "detect_tailscale_ip", lambda: "100.70.0.2")
    assert remote.TailscaleDetector().detect() == "100.70.0.2"


@pytest.fixture
def tunnel(tmp_path, monkeypatch):
    monkeypatch.setattr(remote, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    manager = remote.CloudflareTunnelManager(make_settings(tmp_path, port=12345))
    yield manager
    manager.stop()


@pytest.mark.parametrize("system,header,asset", [
    ("Windows", b"MZ", "cloudflared-windows-amd64.exe"),
    ("Linux", b"\x7fELF", "cloudflared-linux-amd64"),
])
def test_missing_and_serialized_atomic_install(tunnel, monkeypatch, system, header, asset):
    monkeypatch.setattr(remote.platform, "system", lambda: system)
    monkeypatch.setattr(remote.platform, "machine", lambda: "AMD64")
    assert tunnel.start()["tunnel_state"] == "error"
    assert tunnel.last_error == "cloudflared 未安装，请先点击一键安装或手动安装 cloudflared"
    payload = header + bytes(200)
    response = io.BytesIO(payload)
    response.headers = {"Content-Length": str(len(payload))}
    download = Mock(return_value=response)
    monkeypatch.setattr(remote, "urlopen", download)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: tunnel.install_cloudflared(), range(4)))
    assert all(result["cloudflared_available"] and result["last_error"] is None for result in results)
    assert tunnel._bundled.read_bytes() == payload
    download.assert_called_once_with(
        f"https://github.com/cloudflare/cloudflared/releases/latest/download/{asset}", timeout=60,
    )


@pytest.mark.parametrize("standalone", [True, False])
@pytest.mark.parametrize("system", ["Windows", "Linux"])
def test_cloudflared_install_and_rediscovery(tmp_path, monkeypatch, standalone, system):
    repo = tmp_path / "bundle"
    monkeypatch.setattr(remote, "REPO_ROOT", repo)
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    monkeypatch.setattr(remote.platform, "system", lambda: system)
    monkeypatch.setenv("KEEPSPACE_STANDALONE", "1" if standalone else "0")
    monkeypatch.setenv("KEEPSPACE_USER_DATA_DIR", str(tmp_path / "user"))
    settings = make_settings(tmp_path, data_dir=tmp_path / "store", cloudflared_path="cloudflared")
    use_data = standalone or system == "Linux"
    root = settings.resolved_data_dir if use_data else repo
    binary = "cloudflared.exe" if system == "Windows" else "cloudflared"
    expected = root / "tools" / "cloudflared" / binary

    def install(target):
        assert target == expected
        target.parent.mkdir(parents=True)
        target.write_bytes(b"MZ")
        target.chmod(0o755)

    monkeypatch.setattr(remote, "_download_cloudflared", install)
    assert remote.CloudflareTunnelManager(settings).install_cloudflared()["cloudflared_available"]
    assert remote.CloudflareTunnelManager(settings).resolve_binary() == str(expected)
    assert repo.exists() != use_data


@pytest.mark.parametrize("standalone", [True, False])
def test_legacy_cloudflared_stays_in_place_outside_standalone(tmp_path, monkeypatch, standalone):
    repo = tmp_path / "repo"
    monkeypatch.setattr(remote, "REPO_ROOT", repo)
    monkeypatch.setattr(remote.platform, "system", lambda: "Linux")
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    monkeypatch.setattr(remote, "_download_cloudflared", Mock())
    monkeypatch.setenv("KEEPSPACE_STANDALONE", "1" if standalone else "0")
    monkeypatch.setenv("KEEPSPACE_USER_DATA_DIR", str(tmp_path / "user"))
    manager = remote.CloudflareTunnelManager(make_settings(tmp_path))
    legacy = repo / "tools" / "cloudflared" / manager._bundled.name
    legacy.parent.mkdir(parents=True)
    legacy.write_bytes(b"existing")
    legacy.chmod(0o755)
    if standalone:
        assert manager.resolve_binary() is None
    else:
        assert manager.install_cloudflared()["cloudflared_available"]
        assert manager.resolve_binary() == str(legacy)
    remote._download_cloudflared.assert_not_called()
    assert legacy.read_bytes() == b"existing"
    assert not manager._bundled.exists()


@pytest.mark.parametrize("payload,length", [(b"", "0"), (b"<html>" * 20, "120"), (b"MZ" + bytes(98), "200")])
def test_bad_download_never_published(tunnel, monkeypatch, payload, length):
    monkeypatch.setattr(remote.platform, "system", lambda: "Windows")
    monkeypatch.setattr(remote.platform, "machine", lambda: "AMD64")
    response = io.BytesIO(payload)
    response.headers = {"Content-Length": length}
    monkeypatch.setattr(remote, "urlopen", Mock(return_value=response))
    assert tunnel.install_cloudflared()["tunnel_state"] == "error"
    assert not tunnel._bundled.exists()
    assert not list(tunnel._bundled.parent.iterdir())


def fake_process(output="| https://sample-42.trycloudflare.com    |\n"):
    proc = Mock()
    proc.stderr = io.StringIO(output)
    proc.poll.return_value = None
    proc.terminate.side_effect = lambda: setattr(proc.poll, "return_value", 0)
    return proc


@pytest.fixture
def processes(monkeypatch):
    monkeypatch.setattr(remote.CloudflareTunnelManager, "resolve_binary", lambda self: "cf")
    monkeypatch.setattr(remote.CloudflareTunnelManager, "NAMED_DELAY", 0.01)
    monkeypatch.setattr(remote.CloudflareTunnelManager, "RETRY_DELAY", 0.01)
    monkeypatch.setattr(remote.subprocess, "run", Mock())
    monkeypatch.setattr(remote.os, "killpg", Mock(), raising=False)
    popen = Mock(return_value=fake_process())
    monkeypatch.setattr(remote.subprocess, "Popen", popen)
    return popen


def test_quick_start_idempotent_and_stop(tunnel, processes):
    tunnel.settings.advertised_port = 19876
    result = tunnel.start()
    assert result["tunnel_state"] == "running" and result["tunnel_mode"] == "quick"
    assert result["tunnel_url"] == "https://sample-42.trycloudflare.com"
    assert tunnel.start() == result
    assert processes.call_count == 1
    assert processes.call_args.args[0] == [
        "cf", "tunnel", "--no-autoupdate", "--protocol", "http2", "--url", "http://127.0.0.1:12345",
    ]
    result = tunnel.stop()
    assert result["tunnel_state"] == "stopped" and result["tunnel_url"] is None
    processes.return_value.terminate.assert_called_once()
    processes.return_value.wait.assert_called_once_with(timeout=3)
    assert processes.return_value.stderr.closed


def test_executable_resolution_order(tunnel, tmp_path, monkeypatch):
    configured = tmp_path / "custom.exe"
    tunnel.settings.cloudflared_path = str(configured)
    for path in (configured, tunnel._bundled):
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(b"binary")
        path.chmod(0o755)
    monkeypatch.setattr(remote.shutil, "which", lambda name: "from-path" if name == "cloudflared" else None)
    assert tunnel.resolve_binary() == str(configured)
    configured.unlink()
    assert tunnel.resolve_binary() == "from-path"
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    assert tunnel.resolve_binary() == str(tunnel._bundled)
    assert os.access(tunnel._bundled, os.X_OK)


def test_restart_replaces_stale_quick_url(tunnel, processes):
    first = fake_process()
    second = fake_process("https://new.trycloudflare.com")
    processes.side_effect = [first, second]
    assert tunnel.start()["tunnel_url"] == "https://sample-42.trycloudflare.com"
    first.poll.return_value = 1
    deadline = time.monotonic() + 2
    while tunnel.tunnel_url != "https://new.trycloudflare.com" and time.monotonic() < deadline:
        time.sleep(0.01)
    assert tunnel.status()["tunnel_url"] == "https://new.trycloudflare.com"
    assert processes.call_count == 2
    tunnel.stop()
    second.terminate.assert_called_once()


def test_windows_tree_cleanup_fallback(monkeypatch):
    proc = fake_process()
    proc.pid = 123
    proc.wait.side_effect = [subprocess.TimeoutExpired("cf", 3), 0]
    monkeypatch.setattr(remote.platform, "system", lambda: "Windows")
    monkeypatch.setattr(remote.subprocess, "run", Mock(side_effect=OSError))
    remote._terminate_tree(proc)
    assert remote.subprocess.run.call_args.args[0] == ["taskkill", "/F", "/T", "/PID", "123"]
    proc.terminate.assert_called_once()
    proc.kill.assert_called_once()
    assert proc.wait.call_count == 2


def test_named_start_and_no_token_in_diagnostics(tmp_path, processes, caplog):
    cfg = make_settings(tmp_path, cloudflare_tunnel_token="secret-value", remote_public_url=" https://NODE.Example/ ")
    tunnel = remote.CloudflareTunnelManager(cfg)
    try:
        result = tunnel.start()
        assert result["tunnel_state"] == "running" and result["tunnel_mode"] == "named"
        assert result["tunnel_url"] == "https://node.example"
        assert processes.call_args.args[0] == ["cf", "tunnel", "--no-autoupdate", "run"]
        assert processes.call_args.kwargs["env"]["TUNNEL_TOKEN"] == "secret-value"
        assert processes.call_args.kwargs["stderr"] == subprocess.PIPE
        tunnel.stop()
        processes.side_effect = OSError("secret-value")
        error = tunnel.start()
        assert error["tunnel_state"] == "error"
        assert "secret-value" not in repr((cfg, result, error, caplog.text))
    finally:
        tunnel.stop()


def test_timeout_and_cancel_while_starting(tunnel, processes, monkeypatch):
    processes.return_value = fake_process("https://not.trycloudflare.com.example\n")
    monkeypatch.setattr(tunnel, "QUICK_TIMEOUT", 0.05)
    assert tunnel.start()["tunnel_state"] == "error"
    processes.return_value.terminate.assert_called_once()
    monkeypatch.setattr(tunnel, "QUICK_TIMEOUT", 20)
    processes.return_value = fake_process("")
    spawned = threading.Event()

    def launch(*args, **kwargs):
        spawned.set()
        return processes.return_value

    processes.side_effect = launch
    assert tunnel.start(wait=False)["tunnel_state"] == "starting"
    assert spawned.wait(timeout=2)
    assert tunnel.start()["tunnel_state"] == "starting"
    assert tunnel.stop()["tunnel_state"] == "stopped"
    assert processes.call_count == 2


def test_unexpected_exit_restarts_up_to_three_times(tunnel, processes):
    first = fake_process()
    retries = [fake_process() for _ in range(3)]
    for proc in retries:
        proc.poll.return_value = 1
    processes.side_effect = [first, *retries]
    assert tunnel.start()["tunnel_state"] == "running"
    first.poll.return_value = 1
    tunnel._supervisor.join(timeout=3)
    assert tunnel.status()["tunnel_state"] == "error"
    assert tunnel.tunnel_url is None
    assert processes.call_count == 4


def test_stop_during_backoff_prevents_restart(tunnel, processes, monkeypatch):
    first = fake_process()
    processes.return_value = first
    monkeypatch.setattr(tunnel, "RETRY_DELAY", 10)
    assert tunnel.start()["tunnel_state"] == "running"
    first.poll.return_value = 1
    deadline = time.monotonic() + 2
    while tunnel.tunnel_state == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
    assert tunnel.tunnel_state == "starting"
    assert tunnel.stop()["tunnel_state"] == "stopped"
    assert processes.call_count == 1


def test_named_tunnel_failed_start_redacts_diagnostics(tmp_path, processes):
    cfg = make_settings(tmp_path, cloudflare_tunnel_token="private-value", remote_public_url="https://ks.example")
    tunnel = remote.CloudflareTunnelManager(cfg)
    proc = fake_process("Unauthorized invalid token private-value")
    proc.poll.return_value = 1
    processes.return_value = proc
    result = tunnel.start()
    assert result["tunnel_state"] == "error" and result["tunnel_url"] is None
    assert "Token" in result["last_error"] and "private-value" not in result["last_error"]
    assert proc.stderr.closed
    tunnel.stop()


def test_shutdown_closes_pipe_before_reader_join(tunnel, processes, monkeypatch):
    released = threading.Event()

    class BlockingStream(io.StringIO):
        def __iter__(self):
            yield "https://demo.trycloudflare.com"
            released.wait(3)

    processes.return_value.stderr = BlockingStream()
    monkeypatch.setattr(remote, "_terminate_tree", lambda _: released.set())
    assert tunnel.start()["tunnel_state"] == "running"
    started = time.monotonic()
    tunnel.stop()
    assert time.monotonic() - started < 0.9
    assert released.is_set() and processes.return_value.stderr.closed
