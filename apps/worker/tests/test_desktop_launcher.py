"""Exercise the .pyw entry point without launching a browser or using the user's shortcuts."""

from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
import uuid
from contextlib import nullcontext
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import psutil
import pytest

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "scripts/launch_keepspace.pyw"
loader = SourceFileLoader("desktop_launcher", str(SOURCE))
spec = importlib.util.spec_from_loader(loader.name, loader)
desktop = importlib.util.module_from_spec(spec)
loader.exec_module(desktop)

windows = pytest.mark.skipif(sys.platform != "win32", reason="Windows shell integration")


@pytest.mark.parametrize(("content", "expected"), [
    (None, 8787), ("# PORT=1234\n", 8787), ("PORT = 9123 # local\n", 9123),
    ('\ufeffPORT="9124"', 9124), ("PORT=abc", 8787), ("PORT=0", 8787),
    ("PORT=65536", 8787), ("PORT=42oops", 8787),
])
def test_port(tmp_path, content, expected):
    path = tmp_path / ".env"
    if content is not None:
        path.write_text(content, encoding="utf-8")
    assert desktop.read_configured_port(path) == expected


def test_window_preferences(tmp_path, monkeypatch):
    for key in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        monkeypatch.delenv(key, raising=False)
    chrome = str(tmp_path / "chrome.exe")
    monkeypatch.setattr(shutil, "which", lambda exe: chrome if exe == "chrome.exe" else None)
    url = "http://127.0.0.1:9111"
    assert desktop.find_app_browser() == chrome
    assert desktop.build_window_command(url) == [chrome, "--app=" + url]

    monkeypatch.setenv("ProgramFiles(x86)", str(tmp_path))
    edge = tmp_path / "Microsoft/Edge/Application/msedge.exe"
    edge.parent.mkdir(parents=True)
    edge.touch()
    assert desktop.find_app_browser() == str(edge)
    assert desktop.build_window_command(url) == [str(edge), "--app=" + url]
    assert desktop.build_window_command(url, browser=True) is None
    with monkeypatch.context() as patch:
        popen = Mock(side_effect=[OSError("unavailable"), Mock()])
        patch.setattr(subprocess, "Popen", popen)
        desktop.open_window(9111)
        assert [call.args[0] for call in popen.call_args_list] == [
            [str(edge), "--app=" + url], [chrome, "--app=" + url],
        ]
    default = Mock(return_value=True)
    monkeypatch.setattr(desktop.webbrowser, "open", default)
    desktop.open_window(9111, browser=True)
    default.assert_called_once_with(url)
    edge.unlink()
    monkeypatch.setattr(shutil, "which", lambda exe: None)
    assert desktop.build_window_command(url) is None
    desktop.open_window(9111)
    assert default.call_count == 2


@pytest.mark.parametrize(("payload", "expected"), [
    (b'{"status":"ok","version":"1.0","engine":"mock","mock_mode":true}', True),
    (b'{"status":"ok"}', False), (b'{"status":"error"}', False),
    (b"<html>hello</html>", False), (b"[]", False), (None, False),
])
def test_health(monkeypatch, payload, expected):
    connection = MagicMock()
    monkeypatch.setattr(desktop, "HTTPConnection", connection)
    client = connection.return_value
    if payload is None:
        client.request.side_effect = ConnectionRefusedError
    response = client.getresponse.return_value.__enter__.return_value
    response.status = 200
    response.read.return_value = payload
    assert desktop.is_worker_healthy(9012) is expected
    connection.assert_called_once_with("127.0.0.1", 9012, timeout=0.4)
    client.request.assert_called_once_with("GET", "/api/health")
    client.close.assert_called_once()


@windows
def test_mutex_releases(monkeypatch):
    monkeypatch.setattr(desktop, "MUTEX_NAME", rf"Local\KeepSpaceTest-{uuid.uuid4()}")
    with desktop.single_instance() as first, desktop.single_instance() as second:
        assert first and not second
    with desktop.single_instance() as first:
        assert first


@pytest.fixture
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(desktop, "LOG", tmp_path / "data/launcher.log")
    monkeypatch.setattr(desktop, "SCRIPTS", tmp_path)
    monkeypatch.setattr(desktop, "VIEWER", tmp_path / "index.html")
    (tmp_path / "pythonw.exe").touch()
    (tmp_path / "python.exe").touch()
    desktop.VIEWER.touch()
    for name in ("start_worker", "stop_child", "run_tray", "is_worker_healthy", "show_error", "open_window"):
        monkeypatch.setattr(desktop, name, Mock())
    monkeypatch.setattr(desktop, "read_configured_port", lambda: 9012)
    monkeypatch.setattr(desktop, "port_in_use", Mock(return_value=False))
    monkeypatch.setattr(desktop, "single_instance", lambda: nullcontext(True))
    return desktop


@pytest.mark.parametrize("background", [False, True])
def test_duplicate_does_not_start_worker_or_tray(isolated, monkeypatch, background):
    monkeypatch.setattr(isolated, "single_instance", lambda: nullcontext(False))
    assert isolated.main(["--background"] if background else ["--browser"]) == 0
    isolated.start_worker.assert_not_called()
    isolated.run_tray.assert_not_called()
    isolated.is_worker_healthy.assert_not_called()
    if background:
        isolated.open_window.assert_not_called()
    else:
        isolated.open_window.assert_called_once_with(9012, True)


def test_background_and_no_tray(isolated):
    isolated.is_worker_healthy.return_value = True
    assert isolated.main(["--background"]) == 0
    isolated.open_window.assert_not_called()
    isolated.run_tray.assert_called_once_with(9012, False, None)
    isolated.start_worker.assert_not_called()
    isolated.is_worker_healthy.side_effect = [False, True]
    isolated.start_worker.return_value.poll.return_value = None
    assert isolated.main(["--no-tray"]) == 0
    isolated.open_window.assert_called_once_with(9012, False)
    isolated.start_worker.assert_called_once_with(9012)
    isolated.run_tray.assert_called_once()
    isolated.stop_child.assert_not_called()


def test_first_setup_visible(isolated, monkeypatch):
    isolated.VIEWER.unlink()
    isolated.is_worker_healthy.return_value = False
    popen = Mock()
    monkeypatch.setattr(subprocess, "Popen", popen)
    monkeypatch.setattr(subprocess, "CREATE_NEW_CONSOLE", 16, raising=False)
    assert isolated.main(["--background"]) == 0
    popen.assert_called_once_with(["cmd.exe", "/d", "/c", "start.bat", "-NoBrowser"],
                                  cwd=ROOT, creationflags=16)
    isolated.run_tray.assert_not_called()


def test_slow_existing_worker_cannot_spawn_duplicate(isolated):
    isolated.is_worker_healthy.side_effect = [False, True]
    isolated.port_in_use.return_value = True
    assert isolated.main([]) == 0
    isolated.start_worker.assert_not_called()
    isolated.open_window.assert_called_once_with(9012, False)
    isolated.run_tray.assert_called_once_with(9012, False, None)


@pytest.mark.parametrize("progressing", [True, False])
def test_recovery_wait_needs_fresh_progress(tmp_path, monkeypatch, progressing):
    marker = tmp_path / "test.startup"
    marker.write_text("正在加载节点运行环境", encoding="utf-8")
    child = SimpleNamespace(keepspace_progress=marker, poll=lambda: None)
    ticks = [0, 1, 1, 65, 65, 120] if progressing else [0, 1, 1, 65, 92]

    def advance(_):
        if progressing:
            marker.write_text("正在恢复原片 1/2", encoding="utf-8")

    monkeypatch.setattr(desktop, "time", SimpleNamespace(monotonic=Mock(side_effect=ticks), sleep=advance))
    monkeypatch.setattr(desktop, "is_worker_healthy", Mock(side_effect=[False, False, True]))
    if progressing:
        desktop.wait_for_worker(child, 9012)
    else:
        with pytest.raises(RuntimeError, match="超时"):
            desktop.wait_for_worker(child, 9012)
    assert not marker.exists()


@pytest.mark.parametrize("early_exit", [True, False])
def test_startup_error_stops_child_and_reports(isolated, monkeypatch, early_exit):
    isolated.is_worker_healthy.return_value = False
    child = isolated.start_worker.return_value
    child.poll.return_value = 1 if early_exit else None
    clock = Mock(side_effect=[0, 1, 31])
    monkeypatch.setattr(isolated, "time", SimpleNamespace(monotonic=clock, sleep=Mock()))
    assert isolated.main([]) == 1
    isolated.show_error.assert_called_once()
    isolated.stop_child.assert_called_once_with(child)
    isolated.run_tray.assert_not_called()
    isolated.open_window.assert_not_called()
    if early_exit:
        isolated.time.sleep.assert_not_called()
    else:
        isolated.time.sleep.assert_called_once_with(0.25)


@pytest.mark.parametrize("valid", [True, False])
def test_existing_worker_identity(isolated, monkeypatch, tmp_path, valid):
    listener = SimpleNamespace(laddr=SimpleNamespace(ip="0.0.0.0", port=9012), pid=456, status=psutil.CONN_LISTEN)
    process = Mock(pid=456)
    process.name.return_value = "python.exe"
    process.cmdline.return_value = ["python.exe", "run.py"]
    process.cwd.return_value = str(desktop.WORKER if valid else tmp_path)
    process.parent.return_value = None
    monkeypatch.setattr(psutil, "net_connections", lambda kind: [listener])
    monkeypatch.setattr(psutil, "Process", lambda pid: process)
    signal = Mock()
    monkeypatch.setattr(desktop, "request_shutdown", signal)
    isolated.is_worker_healthy.return_value = True
    if valid:
        isolated.stop_existing_worker(9012)
        signal.assert_called_once_with(456)
        process.children.assert_called_once_with(recursive=True)
        process.wait.assert_called_once_with(timeout=desktop.SHUTDOWN_TIMEOUT)
    else:
        with pytest.raises(RuntimeError):
            isolated.stop_existing_worker(9012)
        signal.assert_not_called()
    process.terminate.assert_not_called()


@windows
def test_tray_menu(tmp_path, monkeypatch):
    import pystray

    monkeypatch.setattr(desktop, "ROOT", tmp_path)
    monkeypatch.setenv("APPDATA", str(tmp_path))
    child = Mock()
    icon = Mock()
    monkeypatch.setattr(pystray, "Icon", icon)
    for name in ("stop_child", "open_window", "set_autostart_enabled"):
        monkeypatch.setattr(desktop, name, Mock())
    desktop.run_tray(9012, True, child)
    _, image, title, menu = icon.call_args.args
    assert image.size == (64, 64) and title == "KeepSpace · 3D 空间相册"
    icon.return_value.run.assert_called_once()
    menu(icon)
    desktop.open_window.assert_called_once_with(9012, True)
    toggle = menu.items[1]
    assert toggle.text == "开机静默自启" and not toggle.checked
    toggle(icon)
    desktop.set_autostart_enabled.assert_called_once_with(True, True)
    link = desktop.autostart_shortcut_path()
    link.parent.mkdir(parents=True)
    link.touch()
    assert toggle.checked
    toggle(icon)
    desktop.set_autostart_enabled.assert_called_with(False, True)
    menu.items[-1](icon)
    desktop.stop_child.assert_called_once_with(child)
    icon.stop.assert_called_once()


def powershell(*args):
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", *args],
        capture_output=True, creationflags=desktop.NO_WINDOW, timeout=30,
    )
    if result.returncode:
        pytest.fail(result.stderr.decode("mbcs", errors="replace") or f"PowerShell exited {result.returncode}")
    return result.stdout


def shortcut_properties(directory):
    # Pass paths through the environment so quotes, spaces and Unicode survive PS 5.1.
    script = """
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
    $ErrorActionPreference = 'Stop'
    $shell = New-Object -ComObject Shell.Application
    $link = $shell.NameSpace($env:KS_LINK_TEST_DIR).ParseName('KeepSpace.lnk').GetLink
    $icon = ''
    $index = $link.GetIconLocation([ref]$icon)
    @{TargetPath=$link.Path; Arguments=$link.Arguments; WorkingDirectory=$link.WorkingDirectory;
      IconLocation="$icon,$index"; Description=$link.Description} | ConvertTo-Json -Compress
    """
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("KS_LINK_TEST_DIR", str(directory))
        return json.loads(powershell("-Command", script))


@windows
def test_install_and_remove_shortcuts(tmp_path, monkeypatch):
    from PIL import Image

    # Keep the transient template and every generated link inside the fixture.
    monkeypatch.setenv("TEMP", str(tmp_path))
    monkeypatch.setenv("TMP", str(tmp_path))
    # Mirror only the installer inputs. This also tests the icon before branding is built.
    # A single legacy Windows code page cannot encode all these characters.
    root = tmp_path / "测试 مكتب KeepSpace"
    target = root / "apps/worker/.venv/Scripts/pythonw.exe"
    target.parent.mkdir(parents=True)
    target.touch()
    icon = root / "assets/keepspace.ico"
    icon.parent.mkdir()
    Image.new("RGB", (32, 32), "orange").save(icon)
    installer = root / "scripts" / desktop.INSTALLER.name
    installer.parent.mkdir()
    shutil.copyfile(desktop.INSTALLER, installer)
    launch = installer.with_name(SOURCE.name)
    launch.touch()
    dirs = [tmp_path / name for name in ("Desktop 桌面 مكتب", "Start Menu", "Startup")]
    args = ["-File", str(installer), "-DesktopDir", str(dirs[0]), "-StartMenuDir", str(dirs[1]),
            "-StartupDir", str(dirs[2])]
    powershell(*args, "-AutoStart", "-BrowserMode")
    for i, directory in enumerate(dirs):
        assert (directory / "KeepSpace.lnk").is_file()
        props = shortcut_properties(directory)
        assert Path(props["TargetPath"]) == target
        assert props["Arguments"] == f'"{launch}" --browser' + (" --background" if i == 2 else "")
        assert Path(props["WorkingDirectory"]) == root
        assert props["IconLocation"].replace(", ", ",") == f"{icon},0"
        assert props["Description"] == "KeepSpace - 本地优先 3D 空间记忆相册"
    powershell(*args)
    assert shortcut_properties(dirs[0])["Arguments"] == f'"{launch}"'
    powershell(*args, "-Remove")
    assert all(not (d / "KeepSpace.lnk").exists() for d in dirs)
    assert not list(tmp_path.rglob(".keepspace-*.lnk"))


@windows
def test_autostart_only(isolated, tmp_path, monkeypatch):
    # Exercise the .pyw fallback independently of any native builds on the host.
    root = tmp_path / "tray"
    pythonw = root / "apps/worker/.venv/Scripts/pythonw.exe"
    pythonw.parent.mkdir(parents=True)
    pythonw.touch()
    installer = root / "scripts" / desktop.INSTALLER.name
    installer.parent.mkdir()
    shutil.copyfile(desktop.INSTALLER, installer)
    launch = installer.with_name(SOURCE.name)
    launch.touch()
    monkeypatch.setattr(isolated, "INSTALLER", installer)
    monkeypatch.setenv("APPDATA", str(tmp_path))
    link = isolated.autostart_shortcut_path()
    assert link == tmp_path / "Microsoft/Windows/Start Menu/Programs/Startup/KeepSpace.lnk"
    assert not isolated.is_autostart_enabled()
    isolated.set_autostart_enabled(True)
    assert isolated.is_autostart_enabled()
    assert list(tmp_path.rglob("*.lnk")) == [link]
    props = shortcut_properties(link.parent)
    assert Path(props["TargetPath"]) == pythonw
    assert props["Arguments"] == f'"{launch}" --background'
    isolated.set_autostart_enabled(False)
    assert not isolated.is_autostart_enabled()


def test_tray_grace_and_recursive_cleanup(monkeypatch):
    parent, child, descendant = Mock(), Mock(pid=11), Mock()
    child.poll.return_value = None
    child.wait.side_effect = [subprocess.TimeoutExpired("worker", 35), 0]
    parent.children.return_value = [descendant]
    descendant.terminate.side_effect = psutil.AccessDenied()
    monkeypatch.setattr(psutil, "Process", lambda _: parent)
    monkeypatch.setattr(desktop, "request_shutdown", Mock())
    desktop.stop_child(child)
    assert desktop.SHUTDOWN_TIMEOUT >= 30
    parent.children.assert_called_once_with(recursive=True)
    assert child.wait.call_args_list[0].kwargs["timeout"] == desktop.SHUTDOWN_TIMEOUT
    descendant.terminate.assert_called_once()
    child.terminate.assert_called_once()


def test_tray_shutdown_uses_owned_secret(monkeypatch):
    monkeypatch.setattr(desktop, "_owned_worker", (41, 9101, "private"))
    http = MagicMock()
    monkeypatch.setattr(desktop, "HTTPConnection", http)
    http.return_value.getresponse.return_value.__enter__.return_value.status = 202
    desktop.request_shutdown(41)
    http.assert_called_once_with("127.0.0.1", 9101, timeout=2)
    http.return_value.request.assert_called_once_with(
        "POST", "/api/internal/shutdown", headers={"X-KeepSpace-Shutdown-Secret": "private"},
    )
    http.return_value.close.assert_called_once()


@windows
def test_bootstrap_port_health_and_installer_escaping(tmp_path, monkeypatch):
    # Execute just the script functions with a stub health response. No installs or live requests.
    root = tmp_path / "bootstrap"
    worker = root / "apps/worker"
    worker.mkdir(parents=True)
    (root / ".env").write_text('PORT="9011" # root', encoding="utf-8-sig")
    (worker / ".env").write_text("PORT='9012' # worker", encoding="utf-8-sig")
    monkeypatch.setenv("KS_TEST_ROOT", str(root))
    monkeypatch.setenv("KS_SCRIPT_DIR", str(SOURCE.parent))
    powershell("-Command", r"""
    $ErrorActionPreference = "Stop"
    $EnvFile = Join-Path $env:KS_TEST_ROOT '.env'
    $WorkerDir = Join-Path $env:KS_TEST_ROOT 'apps\worker'
    foreach ($name in 'start.ps1','install_engines.ps1','check_env.ps1') {
        $parseErrors = $null
        $tree = [System.Management.Automation.Language.Parser]::ParseFile(
            (Join-Path $env:KS_SCRIPT_DIR $name), [ref]$null, [ref]$parseErrors)
        if ($parseErrors.Count) { throw $parseErrors[0] }
        foreach ($func in $tree.FindAll({param($node)
            $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $node.Name -in @('Get-KeepSpacePort','Test-KeepSpaceHealth','Set-EnvLine')
        }, $true)) { . ([scriptblock]::Create($func.Extent.Text)) }
    }
    $env:PORT = $null
    if ((Get-KeepSpacePort) -ne 9012) { throw 'worker file precedence' }
    $env:PORT = '"9013"'
    if ((Get-KeepSpacePort) -ne 9013) { throw 'environment precedence' }
    $value = 'C:\$1\$&\$$\brush.exe'
    if ((Set-EnvLine 'BIN=old' 'BIN' $value) -ne "BIN=$value") { throw 'dollar escaping' }
    function Invoke-RestMethod { return $mockResponse }
    $mockResponse = @{status='ok'}
    if (Test-KeepSpaceHealth 'http://test.invalid') { throw 'wrong service' }
    $mockResponse = @{status='ok'; version='1'; engine='mock'; mock_mode=$true}
    if (-not (Test-KeepSpaceHealth 'http://test.invalid')) { throw 'valid service' }
    $bootstrap = [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $env:KS_SCRIPT_DIR 'start.ps1'), [ref]$null, [ref]$parseErrors)
    $checks = @($bootstrap.EndBlock.Statements | Where-Object {
        $_ -is [System.Management.Automation.Language.IfStatementAst] -and
        $_.Clauses[0].Item1.Extent.Text -match 'Test-KeepSpaceHealth'
    })
    if ($checks.Count -ne 2) { throw 'expected early and late health checks' }
    $early = [scriptblock]::Create($checks[0].Clauses[0].Item1.Extent.Text)
    $late = [scriptblock]::Create($checks[1].Clauses[0].Item1.Extent.Text)
    foreach ($RebuildViewer in $true,$false) {
        foreach ($ReinstallDeps in $true,$false) {
            if ((& $early) -ne (-not ($RebuildViewer -or $ReinstallDeps))) { throw 'early exit' }
            if (-not (& $late)) { throw 'duplicate worker' }
        }
    }
    """)


def test_shell_hash_uses_argument_and_defaults_agree(tmp_path):
    import hashlib
    import shlex

    script = (ROOT / "start.sh").read_text(encoding="utf-8")
    line = next(line for line in script.splitlines() if line.startswith("REQ_HASH="))
    _, flag, code, filename = shlex.split(line.split("$(", 1)[1].rsplit(")", 1)[0])
    assert filename == "$REQ_FILE" and '"$REQ_FILE"' in line
    req = tmp_path / "someone's files.txt"
    req.write_bytes(b"example")
    actual = subprocess.check_output([sys.executable, flag, code, str(req)], text=True)
    assert actual.strip() == hashlib.sha256(b"example").hexdigest()
    compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    env = dict(line.split("=", 1) for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines()
               if line and not line.startswith("#"))
    for name in ("BRUSH_ITERATIONS", "COLMAP_MAX_THREADS", "REQUIRE_VAULT_AUTH", "SH_DEGREE",
                 "PROGRESSIVE_PREVIEW", "FFMPEG_TIMEOUT_SEC", "COLMAP_TIMEOUT_SEC", "BRUSH_TIMEOUT_SEC",
                 "REMOTE_PUBLIC_URL", "CLOUDFLARE_TUNNEL_TOKEN", "AUTO_START_TUNNEL"):
        assert name + ': "$' + '{' + name + ':-' + env[name] + '}"' in compose
