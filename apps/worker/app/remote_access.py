"""Local host controls, remote endpoint discovery and cloudflared supervision."""

from __future__ import annotations

import ctypes
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import tarfile
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from urllib.request import urlopen

from pydantic import AnyHttpUrl

from app.config import REPO_ROOT, WORKER_ROOT, Settings
from app.schemas import RemoteAccessStatus
from app.storage import replace_file
from app.vault import atomic_write_bytes

if os.name == "nt":
    from app.engines.windows_job import CREATE_SUSPENDED, WindowsJob


class SleepGuard:
    """Both SetThreadExecutionState calls must run on the same OS thread."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._worker: ThreadPoolExecutor | None = None

    @staticmethod
    def _apply(flags: int) -> None:
        try:
            ctypes.windll.kernel32.SetThreadExecutionState(flags)
        except (AttributeError, OSError, ValueError, ctypes.ArgumentError):
            pass

    def set_enabled(self, enabled: bool) -> None:
        with self._lock:
            if enabled and self._worker is None and platform.system() == "Windows":
                self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sleep-guard")
                self._worker.submit(self._apply, 0x80000001).result()
            elif not enabled and self._worker is not None:
                self._worker.submit(self._apply, 0x80000000).result()
                self._worker.shutdown()
                self._worker = None

    def shutdown(self) -> None:
        self.set_enabled(False)


class TailscaleDetector:
    """Cache both positive and negative probes to avoid spawning a CLI per request."""

    def __init__(self, *, async_refresh: bool = False) -> None:
        self._lock = threading.Lock()
        self._expires = 0.0
        self._ip: str | None = None
        self._has_value = False
        self._refreshing = False
        self._async_refresh = async_refresh
        self._initial_probe_started = False
        self._initial_probe_done = threading.Event()

    def _refresh_background(self) -> None:
        ip: str | None = self._ip
        try:
            ip = self._probe()
        finally:
            with self._lock:
                self._ip = ip
                self._has_value = True
                self._expires = time.monotonic() + 10
                self._refreshing = False
            self._initial_probe_done.set()

    def trigger_refresh(self) -> None:
        """Start a non-blocking background probe if none is currently running."""
        with self._lock:
            if self._refreshing:
                return
            self._refreshing = True
            self._initial_probe_started = True
        threading.Thread(
            target=self._refresh_background,
            name="tailscale-probe",
            daemon=True,
        ).start()

    def wait_initial_probe(self, timeout: float = 2.5) -> bool:
        """Wait up to `timeout` seconds for an in-flight initial background probe."""
        with self._lock:
            started = self._initial_probe_started
        if not started:
            return False
        return self._initial_probe_done.wait(timeout=timeout)

    def detect(self) -> str | None:
        with self._lock:
            now = time.monotonic()
            if self._has_value and now < self._expires:
                return self._ip
            if self._async_refresh:
                if self._has_value or self._refreshing:
                    if not self._refreshing:
                        self._refreshing = True
                        threading.Thread(
                            target=self._refresh_background,
                            name="tailscale-probe",
                            daemon=True,
                        ).start()
                    return self._ip
            ip = self._probe()
            self._ip = ip
            self._has_value = True
            self._expires = time.monotonic() + 10
            self._initial_probe_done.set()
            return self._ip

    @staticmethod
    def _probe() -> str | None:
        binary = shutil.which("tailscale")
        if not binary and platform.system() == "Windows":
            installed = Path(r"C:\Program Files\Tailscale\tailscale.exe")
            if installed.is_file():
                binary = str(installed)
        if binary:
            try:
                result = subprocess.run(
                    [binary, "status", "--json"], capture_output=True, timeout=2, check=True,
                )
                status = json.loads(result.stdout)
                if status["BackendState"] != "Running":
                    return None
                network = IPv4Network("100.64.0.0/10")
                for address in status["Self"]["TailscaleIPs"]:
                    try:
                        ip = IPv4Address(address)
                    except ValueError:
                        continue
                    if ip in network:
                        return str(ip)
                return None
            except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
                pass
        # Reuse the adapter scan from pairing without importing it during app setup.
        from app.pairing import detect_tailscale_ip

        return detect_tailscale_ip()


_default_detector = TailscaleDetector()


def detect_tailscale_status() -> str | None:
    return _default_detector.detect()


def normalize_url(value: str | None) -> str | None:
    if not value or not value.strip():
        return None
    try:
        url = AnyHttpUrl(value.strip())
    except ValueError:
        return None
    if url.username or url.password or url.query is not None or url.fragment is not None:
        return None
    return str(url).rstrip("/")


def _download_cloudflared(target: Path) -> None:
    system = platform.system()
    os_name = {"Windows": "windows", "Linux": "linux", "Darwin": "darwin"}.get(system)
    arch = {
        "x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64",
        "i386": "386", "i686": "386", "x86": "386", "armv7l": "arm",
    }.get(platform.machine().lower())
    if not os_name or not arch:
        raise ValueError("Unsupported platform")
    suffix = {"Windows": ".exe", "Darwin": ".tgz"}.get(system, "")
    asset = f"cloudflared-{os_name}-{arch}{suffix}"
    url = f"https://github.com/cloudflare/cloudflared/releases/latest/download/{asset}"
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        staged = Path(directory) / target.name
        with urlopen(url, timeout=60) as response, staged.open("wb") as output:
            if system == "Darwin":
                with tarfile.open(fileobj=response, mode="r|gz") as archive:
                    found_entry = False
                    for entry in archive:
                        if entry.isfile() and Path(entry.name).name == "cloudflared":
                            extracted = archive.extractfile(entry)
                            if extracted is None:
                                raise ValueError("Unable to extract cloudflared binary")
                            with extracted as source:
                                shutil.copyfileobj(source, output)
                            found_entry = True
                            break
                    if not found_entry:
                        raise ValueError("cloudflared binary not found in archive")
            else:
                shutil.copyfileobj(response, output)
                length = response.headers.get("Content-Length")
                if length and output.tell() != int(length):
                    raise ValueError("Incomplete download")
        magic = {
            "Windows": (b"MZ",), "Linux": (b"\x7fELF",),
            "Darwin": (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"),
        }
        with staged.open("rb") as handle:
            header = handle.read(64)
        if len(header) < 64 or not header.startswith(magic[system]):
            raise ValueError("Invalid executable")
        if os.name == "posix":
            staged.chmod(0o755)
        replace_file(staged, target)


def _terminate_tree(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if platform.system() == "Windows":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True, timeout=3, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        if platform.system() != "Windows":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        proc.kill()
        proc.wait(timeout=3)


class CloudflareTunnelManager:
    """One supervisor owns each process, including cleanup and bounded restarts."""

    QUICK_URL = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com(?=[\s/|]|$)")
    QUICK_TIMEOUT = 20.0
    NAMED_DELAY = 0.5
    RETRY_DELAY = 0.5
    _install_lock = threading.Lock()

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.custom_url = normalize_url(settings.remote_public_url)
        self._token = (settings.cloudflare_tunnel_token or "").strip()
        self.tunnel_mode = "named" if self._token and self.custom_url else "quick"
        self.tunnel_state = "stopped"
        self.tunnel_url: str | None = None
        self.last_error: str | None = None
        self._lock = threading.RLock()
        self._lifecycle = threading.Lock()
        self._stop = threading.Event()
        self._supervisor: threading.Thread | None = None

    @property
    def _bundled(self) -> Path:
        system = platform.system()
        filename = "cloudflared.exe" if system == "Windows" else "cloudflared"
        # The Linux container only persists a writable data mount for tools.
        # Keep the source desktop path used by the Windows environment check.
        use_data = self.settings.standalone or system == "Linux"
        root = self.settings.resolved_data_dir if use_data else REPO_ROOT
        return root / "tools" / "cloudflared" / filename

    def resolve_binary(self) -> str | None:
        configured = self.settings.cloudflared_path.strip()
        if configured:
            path = Path(configured)
            candidates: list[Path] = []
            if path.is_absolute():
                candidates.append(path)
            elif len(path.parts) > 1 or path.drive:
                candidates.append(path)
                candidates.append(WORKER_ROOT / path)
            for candidate in candidates:
                if candidate.is_file() and os.access(candidate, os.X_OK):
                    return str(candidate.resolve())
        for name in dict.fromkeys((configured, "cloudflared")):
            if name and (found := shutil.which(name)):
                return found
        bundled = self._bundled
        if bundled.is_file() and os.access(bundled, os.X_OK):
            return str(bundled)
        if not self.settings.standalone and platform.system() == "Linux":
            # Existing source installs stay in place. In an installed app,
            # REPO_ROOT can point outside the bundle and is not a tools root.
            legacy = REPO_ROOT / "tools" / "cloudflared" / bundled.name
            if legacy.is_file() and os.access(legacy, os.X_OK):
                return str(legacy)
        return None

    def status(self) -> dict:
        with self._lock:
            return dict(
                tunnel_mode=self.tunnel_mode, tunnel_state=self.tunnel_state,
                tunnel_url=self.tunnel_url, last_error=self.last_error,
                cloudflared_available=bool(self.resolve_binary()), custom_url=self.custom_url,
            )

    def _state(self, state: str, url: str | None = None, error: str | None = None) -> None:
        with self._lock:
            self.tunnel_state, self.tunnel_url, self.last_error = state, url, error

    def install_cloudflared(self) -> dict:
        with self._install_lock:
            if self.resolve_binary():
                return self.status()
            try:
                _download_cloudflared(self._bundled)
            except (OSError, ValueError, EOFError, HTTPException, tarfile.TarError):
                self._state("error", error="cloudflared 安装失败，请检查网络或手动安装 cloudflared")
            else:
                with self._lock:
                    if self.tunnel_state == "error":
                        self._state("stopped")
            return self.status()

    def start(self, *, wait: bool = True) -> dict:
        with self._lifecycle:
            if self.tunnel_state in ("starting", "running"):
                return self.status()
            binary = self.resolve_binary()
            if not binary:
                self._state("error", error="cloudflared 未安装，请先点击一键安装或手动安装 cloudflared")
                return self.status()
            self._state("starting")
            self._stop.clear()
            ready = threading.Event()
            self._supervisor = threading.Thread(
                target=self._supervise, args=(binary, ready), daemon=True, name="cloudflared",
            )
            self._supervisor.start()
        if wait:
            ready.wait(self.QUICK_TIMEOUT + 0.5)
        return self.status()

    def stop(self) -> dict:
        with self._lifecycle:
            self._stop.set()
            if self._supervisor:
                self._supervisor.join()
                self._supervisor = None
            self._state("stopped")
            return self.status()

    def _supervise(self, binary: str, ready: threading.Event) -> None:
        try:
            for attempt in range(4):
                if self._stop.is_set():
                    return
                reason = self._run_once(binary, ready)
                if self._stop.is_set():
                    return
                if reason or attempt == 3:
                    self._state("error", error=reason or "cloudflared 多次意外退出，请检查隧道配置")
                    return
                self._state("starting")
                self._stop.wait(self.RETRY_DELAY * (2 ** attempt))
        except (OSError, subprocess.SubprocessError, ValueError):
            # Subprocess exceptions may include the full command and the named token.
            self._state("error", error="cloudflared 启动或运行失败，请检查可执行文件和隧道配置")
        finally:
            ready.set()

    def _run_once(self, binary: str, ready: threading.Event) -> str | None:
        named = self.tunnel_mode == "named"
        env = os.environ.copy()
        env.pop("KEEPSPACE_SHUTDOWN_SECRET", None)
        env.pop("CLOUDFLARE_TUNNEL_TOKEN", None)
        if named:
            env["TUNNEL_TOKEN"] = self._token
        else:
            env.pop("TUNNEL_TOKEN", None)
        args = ["run"] if named else [
            "--protocol", "http2",
            "--url", f"http://127.0.0.1:{self.settings.port}",
        ]
        proc = subprocess.Popen(
            [binary, "tunnel", "--no-autoupdate", *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, env=env,
            text=True, encoding="utf-8", errors="replace",
            start_new_session=os.name != "nt",
            creationflags=CREATE_SUSPENDED if os.name == "nt" else 0,
        )
        win_job = None
        if os.name == "nt" and isinstance(getattr(proc, "_handle", None), int):
            try:
                win_job = WindowsJob(proc)
            except BaseException:
                proc.kill()
                if proc.stderr is not None:
                    proc.stderr.close()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
                raise
        found = threading.Event()
        url = self.custom_url if named else None
        fatal_reason: str | None = None

        def drain() -> None:
            nonlocal url, fatal_reason
            with proc.stderr as stream:
                for line in stream:
                    if named:
                        # Never expose raw stderr (it can contain credentials).
                        if any(word in line.lower() for word in ("invalid token", "token is not valid", "unauthorized")):
                            fatal_reason = "cloudflared 拒绝隧道凭证，请检查 Cloudflare Tunnel Token"
                            found.set()
                    elif url is None and (match := self.QUICK_URL.search(line)):
                        url = match.group()
                        found.set()
                    elif url is None and fatal_reason is None and ("429" in line or "rate limit" in line.lower()):
                        fatal_reason = (
                            "Cloudflare 免费临时隧道当前出口限流（429），请稍后再试、切换网络出口，"
                            "或使用 Tailscale 获得永不限流的固定远程地址"
                        )

        reader = threading.Thread(target=drain, daemon=True, name="cloudflared-stderr")
        try:
            reader.start()
            deadline = time.monotonic() + (self.NAMED_DELAY if named else self.QUICK_TIMEOUT)
            while not self._stop.is_set() and proc.poll() is None:
                if found.is_set() or time.monotonic() >= deadline:
                    if named and fatal_reason:
                        return fatal_reason
                    if not url:
                        return fatal_reason or "cloudflared 未在限时内返回隧道地址"
                    if proc.poll() is not None or self._stop.is_set():
                        break
                    self._state("running", url=url)
                    ready.set()
                    while not self._stop.wait(0.2) and proc.poll() is None:
                        pass
                    break
                found.wait(0.05)
        finally:
            if win_job is not None:
                win_job.close(terminate=True)
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
            else:
                _terminate_tree(proc)
            if reader.ident is not None:
                reader.join(timeout=1)
            elif proc.stderr is not None:
                proc.stderr.close()
        return fatal_reason


class RemoteSettingsStore:
    KEYS = ("keep_awake", "auto_start_tunnel")

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._path = settings.resolved_data_dir / "remote_settings.json"
        self._lock = threading.Lock()

    def load(self) -> None:
        with self._lock:
            try:
                data = json.loads(self._path.read_bytes())
            except (OSError, ValueError):
                return
            if isinstance(data, dict):
                for key in self.KEYS:
                    if isinstance(data.get(key), bool):
                        setattr(self._settings, key, data[key])

    def update(self, changes: dict[str, bool]) -> None:
        with self._lock:
            values = {key: changes.get(key, getattr(self._settings, key)) for key in self.KEYS}
            atomic_write_bytes(self._path, json.dumps(values).encode("utf-8"))
            for key, value in values.items():
                setattr(self._settings, key, value)


class RemoteAccessManager:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.store = RemoteSettingsStore(settings)
        self.sleep_guard = SleepGuard()
        self.tailscale = TailscaleDetector(async_refresh=True)
        self.tunnel = CloudflareTunnelManager(settings)
        self._lock = threading.Lock()

    def status(self) -> RemoteAccessStatus:
        ip = self.tailscale.detect()
        port = self.settings.advertised_port or self.settings.port
        return RemoteAccessStatus(
            tailscale_ip=ip,
            tailscale_url=f"http://{ip}:{port}" if ip else None,
            keep_awake=self.settings.keep_awake,
            vault_auth_enforced=self.settings.require_auth and self.settings.require_vault_auth,
            **self.tunnel.status(),
        )

    def startup(self) -> None:
        with self._lock:
            self.store.load()
            self.sleep_guard.set_enabled(self.settings.keep_awake)
            self.tailscale.trigger_refresh()
            if self.settings.auto_start_tunnel:
                self.tunnel.start(wait=False)

    def update_settings(self, changes: dict[str, bool]) -> RemoteAccessStatus:
        with self._lock:
            self.store.update(changes)
            self.sleep_guard.set_enabled(self.settings.keep_awake)
        return self.status()

    def shutdown(self) -> None:
        with self._lock:
            self.tunnel.stop()
            self.sleep_guard.shutdown()
