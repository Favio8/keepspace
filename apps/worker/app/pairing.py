"""Pairing token management, host telemetry, ASCII QR banner, and auth dependencies."""

from __future__ import annotations

import hmac
import io
import json
import logging
import platform
import secrets
import shutil
import socket
import subprocess
import threading
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network, IPv6Address, ip_address
from pathlib import Path
from time import monotonic

import psutil
import qrcode
from fastapi import Request

from app import __version__
from app.config import Settings
from app.engines.colab_engine import colab_available
from app.errors import KeepSpaceError
from app.media import resolve_binary
from app.schemas import PairingInfoResponse
from app.vault import atomic_write_bytes

logger = logging.getLogger("keepspace.pairing")

LOCALHOST_CLIENTS = frozenset({"127.0.0.1", "::1", "localhost", "testclient"})
VIRTUAL_GPU_KEYWORDS = (
    "idddesk",
    "gameviewer",
    "orayidd",
    "honor virtual",
    "virtual display",
    "microsoft basic",
    "parsec",
)

_cached_gpu_info: str | None = None


_PRIVATE = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
_BENCHMARK = IPv4Network("198.18.0.0/15")
_CGNAT = IPv4Network("100.64.0.0/10")
_VIRTUAL = (
    "vethernet", "wsl", "hyper-v", "vmware", "virtualbox", "clash", "mihomo", "meta",
    "utun", "tun", "tap", "tailscale", "zerotier", "et_", "bluetooth", "docker", "br-",
    "veth", "virbr", "vmnet", "vboxnet", "wireguard", "vpn",
)


def _normalize_ip(address: str) -> IPv4Address | IPv6Address | None:
    try:
        ip = ip_address(address.partition("%")[0])
    except ValueError:
        return None
    if isinstance(ip, IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def _active_addresses() -> list[tuple[str, IPv4Address | IPv6Address]]:
    try:
        stats = psutil.net_if_stats()
        addresses = psutil.net_if_addrs()
    except (OSError, psutil.Error):
        return []
    active = []
    for name, entries in addresses.items():
        if name not in stats or not stats[name].isup:
            continue
        for entry in entries:
            if entry.family in (socket.AF_INET, socket.AF_INET6):
                ip = _normalize_ip(entry.address)
                if ip and not (ip.is_unspecified or ip.is_multicast):
                    active.append((name.casefold(), ip))
    return active


def detect_lan_ip() -> str:
    """Choose an active LAN adapter without following a VPN's default route."""
    best = "127.0.0.1"
    best_score = -1
    for name, ip in _active_addresses():
        if not isinstance(ip, IPv4Address) or ip.is_loopback or ip.is_link_local:
            continue
        if ip in _BENCHMARK or ip in _CGNAT or any(tag in name for tag in _VIRTUAL):
            continue
        private = any(ip in network for network in _PRIVATE)
        if not private and not ip.is_global:
            continue
        physical = name.startswith(("eth", "en", "wl")) or any(
            tag in name for tag in ("wi-fi", "wifi", "wireless", "ethernet", "以太网", "无线")
        )
        score = 2 * private + physical
        if score > best_score:
            best, best_score = str(ip), score
    return best


def detect_tailscale_ip() -> str | None:
    for name, ip in _active_addresses():
        if isinstance(ip, IPv4Address) and ip in _CGNAT and "tailscale" in name:
            return str(ip)
    return None


def _windows_registry_gpus() -> list[str]:
    """Read display adapter names from Windows registry in <1ms (no subprocess)."""
    try:
        import winreg
    except ImportError:
        return []
    key_path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
    names: list[str] = []
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path) as root:
            idx = 0
            while True:
                try:
                    sub_name = winreg.EnumKey(root, idx)
                except OSError:
                    break
                idx += 1
                if not sub_name.isdigit():
                    continue
                try:
                    with winreg.OpenKey(root, sub_name) as sub:
                        val, _ = winreg.QueryValueEx(sub, "DriverDesc")
                        if isinstance(val, str) and val.strip():
                            names.append(val.strip())
                except OSError:
                    continue
    except OSError:
        return []
    return names


def detect_gpu_info() -> str:
    """Detect primary hardware GPU name safely (cached across calls)."""
    global _cached_gpu_info
    if _cached_gpu_info is not None:
        return _cached_gpu_info

    detected = "CPU / Unknown GPU"
    if platform.system() == "Windows":
        names = _windows_registry_gpus()
        if not names:
            try:
                res = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-Command",
                        "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=8,
                    check=False,
                )
                if res.returncode == 0:
                    names = [line.strip() for line in res.stdout.splitlines() if line.strip()]
            except (OSError, subprocess.SubprocessError):
                names = []
        physical = [
            name
            for name in names
            if not any(kw in name.lower() for kw in VIRTUAL_GPU_KEYWORDS)
        ]
        if physical:
            detected = physical[0]
        elif names:
            detected = names[0]
    else:
        nvidia = shutil.which("nvidia-smi")
        if nvidia:
            try:
                res = subprocess.run(
                    [nvidia, "--query-gpu=name", "--format=csv,noheader"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                if res.returncode == 0 and res.stdout.strip():
                    detected = res.stdout.splitlines()[0].strip()
            except (OSError, subprocess.SubprocessError):
                pass

    _cached_gpu_info = detected
    return detected


def render_ascii_qr(payload: str, *, plain: bool = False) -> str:
    """Render a compact terminal-safe ASCII QR code."""
    qr = qrcode.QRCode(border=1)
    qr.add_data(payload)
    qr.make(fit=True)
    if plain:
        return "\n".join("".join("##" if dark else "  " for dark in row) for row in qr.get_matrix())
    buf = io.StringIO()
    qr.print_ascii(out=buf, invert=True)
    return buf.getvalue()


@dataclass(frozen=True)
class _Telemetry:
    lan_ip: str
    cpu_percent: float
    memory_percent: float
    disk_free_bytes: int
    disk_total_bytes: int


class PairingManager:
    """Manages pairing token persistence, telemetry info, and auth checks."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._token: str | None = None
        self._telemetry_lock = threading.Lock()
        self._telemetry: _Telemetry | None = None
        self._refresh_at = 0.0
        psutil.cpu_percent(interval=None)
        self._cpu_thread = threading.get_ident()

    @property
    def token(self) -> str:
        if self._token is None:
            self._token = self._load_or_create_token()
        return self._token

    def _load_or_create_token(self) -> str:
        if self.settings.pairing_token and self.settings.pairing_token.strip():
            return self.settings.pairing_token.strip()

        token_file = self.settings.resolved_data_dir / "pairing_token.txt"
        if token_file.is_file():
            existing = token_file.read_text(encoding="utf-8").strip()
            if existing:
                return existing

        token = f"ks_{secrets.token_hex(12)}"
        atomic_write_bytes(token_file, (token + "\n").encode("utf-8"))
        return token

    @property
    def node_name(self) -> str:
        if self.settings.node_name and self.settings.node_name.strip():
            return self.settings.node_name.strip()
        return socket.gethostname() or "KEEPSPACE-WORKER"

    def available_engines(self) -> list[str]:
        cfg = self.settings
        engines = ["mock"]
        if resolve_binary(cfg.ffmpeg_path) and resolve_binary(cfg.colmap_path):
            if resolve_binary(cfg.brush_path):
                engines.append("brush")
            if cfg.colab_enabled and colab_available(cfg.colab_wsl_distro):
                engines.append("gsplat")
        return engines

    def _sample_telemetry(self) -> _Telemetry:
        with self._telemetry_lock:
            now = monotonic()
            if self._telemetry is None or now >= self._refresh_at:
                vault = self.settings.resolved_vault_dir
                probe = vault if vault.exists() else vault.parent
                disk = shutil.disk_usage(probe if probe.exists() else Path.cwd())
                # psutil's nonblocking baseline belongs to the thread that primed it.
                thread = threading.get_ident()
                cpu = psutil.cpu_percent(interval=None if thread == self._cpu_thread else 0.1)
                self._cpu_thread = thread
                self._telemetry = _Telemetry(
                    detect_lan_ip(), round(float(cpu), 1),
                    round(float(psutil.virtual_memory().percent), 1), disk.free, disk.total,
                )
                self._refresh_at = now + 2.0
            return self._telemetry

    def build_pairing_info(self) -> PairingInfoResponse:
        sample = self._sample_telemetry()
        lan_ip = sample.lan_ip
        port = self.settings.port
        base_url = f"http://{lan_ip}:{port}"
        node_name = self.node_name
        qr_obj = {
            "type": "keepspace_pair",
            "version": 1,
            "url": base_url,
            "token": self.token,
            "node_name": node_name,
        }
        qr_payload = json.dumps(qr_obj, separators=(",", ":"), ensure_ascii=False)

        vault_dir = self.settings.resolved_vault_dir

        return PairingInfoResponse(
            node_name=node_name,
            lan_ip=lan_ip,
            port=port,
            base_url=base_url,
            token=self.token,
            qr_payload=qr_payload,
            engine=self.settings.reconstruction_engine,
            mock_mode=self.settings.reconstruction_engine == "mock",
            available_engines=self.available_engines(),
            gpu_info=detect_gpu_info(),
            cpu_percent=sample.cpu_percent,
            memory_percent=sample.memory_percent,
            disk_free_bytes=sample.disk_free_bytes,
            disk_total_bytes=sample.disk_total_bytes,
            vault_path=vault_dir.as_posix(),
            version=__version__,
        )

    def print_startup_banner(self) -> None:
        info = self.build_pairing_info()
        tailscale_ip = detect_tailscale_ip()
        banner = [
            "",
            "=" * 60,
            f"  KeepSpace Worker v{info.version} ({info.node_name})",
            f"  Engine   : {info.engine.upper()} {'[MOCK MODE]' if info.mock_mode else ''}",
            f"  Local Console: http://127.0.0.1:{info.port}",
            f"  LAN URL: {info.base_url}",
            *([f"  Tailscale URL: http://{tailscale_ip}:{info.port}"] if tailscale_ip else []),
            f"  Token    : {info.token}",
            f"  Vault    : {info.vault_path}",
            f"  GPU      : {info.gpu_info}",
            "=" * 60,
        ]
        if not (self.settings.resolved_viewer_dist_dir / "index.html").is_file():
            banner.append("  WARNING: Desktop Console missing. Run start.bat or ./start.sh to build it.")
        message = "\n".join(banner)
        try:
            print(message)
        except UnicodeEncodeError:
            print(message.encode("ascii", "replace").decode("ascii"))
        if self.settings.print_qr_on_startup:
            try:
                print(render_ascii_qr(info.qr_payload))
            except UnicodeEncodeError:
                print(render_ascii_qr(info.qr_payload, plain=True))

    def verify_token(self, candidate: str | None) -> bool:
        if not candidate:
            return False
        return hmac.compare_digest(candidate.strip(), self.token)


def extract_request_token(request: Request) -> str | None:
    """Extract token from X-KeepSpace-Token or Authorization: Bearer <token>."""
    token = request.headers.get("X-KeepSpace-Token")
    if token:
        return token.strip()
    auth = request.headers.get("Authorization")
    if auth and auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return None


def is_localhost_request(request: Request) -> bool:
    host = request.client.host if request.client else ""
    if host in LOCALHOST_CLIENTS:
        return True
    client_ip = _normalize_ip(host)
    return client_ip is not None and any(client_ip == ip for _, ip in _active_addresses())


def require_auth(request: Request) -> None:
    """FastAPI dependency enforcing token auth when REQUIRE_AUTH=true."""
    pairing: PairingManager = request.app.state.pairing
    if not pairing.settings.require_auth:
        return
    token = extract_request_token(request)
    if not pairing.verify_token(token):
        raise KeepSpaceError(
            code="ERR_UNAUTHORIZED",
            message="Missing or invalid X-KeepSpace-Token",
            status_code=401,
        )


def require_pairing_access(request: Request) -> None:
    """Allow localhost access to /api/pairing/info without token; require token remotely."""
    pairing: PairingManager = request.app.state.pairing
    if not pairing.settings.require_auth:
        return
    if is_localhost_request(request):
        return
    token = extract_request_token(request)
    if not pairing.verify_token(token):
        raise KeepSpaceError(
            code="ERR_UNAUTHORIZED",
            message="Remote access to /api/pairing/info requires X-KeepSpace-Token",
            status_code=401,
        )
