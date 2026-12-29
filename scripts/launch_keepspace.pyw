"""KeepSpace desktop entry point. Run with pythonw.exe on Windows."""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time
import traceback
import webbrowser
from contextlib import contextmanager, suppress
from ctypes import wintypes
from http.client import HTTPConnection, HTTPException
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "apps" / "worker"
SCRIPTS = WORKER / ".venv" / "Scripts"
VIEWER = ROOT / "packages" / "viewer" / "dist" / "index.html"
LOG = WORKER / "data" / "launcher.log"
INSTALLER = ROOT / "scripts" / "install_desktop_shortcut.ps1"
# JobRunner may spend 30 seconds releasing a paid VM after Uvicorn drains requests.
SHUTDOWN_TIMEOUT = 35
_owned_worker: tuple[int, int, str] | None = None
NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW
MUTEX_NAME = r"Local\KeepSpaceDesktopTray"


AUTOSTART_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
AUTOSTART_VALUE_NAME = "KeepSpace"


def _parse_port(raw: str | None) -> int | None:
    if raw is None:
        return None
    value = raw.lstrip("\ufeff").strip()
    match = re.fullmatch(r"""(['"]?)([0-9]{1,5})\1\s*(?:#.*)?""", value)
    if not match:
        return None
    port = int(match[2])
    return port if 1 <= port <= 65535 else None


def read_configured_port(env_file: Path | None = None) -> int:
    if env_file is None:
        env_port = _parse_port(os.environ.get("PORT"))
        if env_port is not None:
            return env_port
        candidates = (WORKER / ".env", ROOT / ".env")
    else:
        candidates = (env_file,)
    for path in candidates:
        if not path.is_file():
            continue
        for line in reversed(path.read_text(encoding="utf-8-sig").splitlines()):
            key, sep, value = line.partition("=")
            if not sep or key.strip().upper() != "PORT":
                continue
            port = _parse_port(value)
            if port is not None:
                return port
    return 8787


def is_worker_healthy(port: int) -> bool:
    # Connect directly to loopback. Never use system proxies or follow redirects.
    conn = HTTPConnection("127.0.0.1", port, timeout=0.4)
    try:
        conn.request("GET", "/api/health")
        with conn.getresponse() as response:
            if response.status != 200:
                return False
            data = json.loads(response.read(8192))
            return (
                isinstance(data, dict)
                and data.get("status") == "ok"
                and isinstance(data.get("version"), str)
                and isinstance(data.get("engine"), str)
                and isinstance(data.get("mock_mode"), bool)
            )
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        conn.close()


def app_browsers():
    for vendor, product, exe in (
        ("Microsoft", "Edge", "msedge.exe"),
        ("Google", "Chrome", "chrome.exe"),
    ):
        for key in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
            base = os.environ.get(key)
            if base:
                path = Path(base) / vendor / product / "Application" / exe
                if path.is_file():
                    yield str(path)
        found = shutil.which(exe)
        if found:
            yield found


def find_app_browser() -> str | None:
    return next(app_browsers(), None)


def build_window_command(url: str, browser: bool = False, *, exe: str | None = None) -> list[str] | None:
    if browser:
        return None
    exe = exe or find_app_browser()
    return [exe, f"--app={url}"] if exe else None


def open_window(port: int, browser: bool = False) -> None:
    url = f"http://127.0.0.1:{port}"
    if not browser:
        for exe in app_browsers():
            try:
                subprocess.Popen(build_window_command(url, exe=exe), creationflags=NO_WINDOW)
                return
            except OSError:
                continue
    if not webbrowser.open(url):
        raise RuntimeError(f"无法打开相册，请用浏览器访问 {url}")


def autostart_shortcut_path() -> Path:
    return Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs/Startup/KeepSpace.lnk"


def _read_registry_autostart() -> bool:
    try:
        import winreg
    except ImportError:
        return False
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, AUTOSTART_RUN_KEY) as key:
            value, _ = winreg.QueryValueEx(key, AUTOSTART_VALUE_NAME)
            return isinstance(value, str) and bool(value.strip())
    except OSError:
        return False


def is_autostart_enabled() -> bool:
    return _read_registry_autostart() or autostart_shortcut_path().is_file()


def set_autostart_enabled(enabled: bool, browser: bool = False) -> None:
    command = [
        "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", str(INSTALLER), "-StartupOnly", "-StartupDir", str(autostart_shortcut_path().parent),
        "-AutoStart" if enabled else "-Remove",
    ]
    if browser:
        command.append("-BrowserMode")
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("ab") as log:
        subprocess.run(command, check=True, creationflags=NO_WINDOW, timeout=15,
                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)


@contextmanager
def single_instance():
    kernel = ctypes.windll.kernel32
    create = kernel.CreateMutexW
    create.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
    create.restype = wintypes.HANDLE
    get_error = kernel.GetLastError
    handle = create(None, False, MUTEX_NAME)
    error = get_error()
    if not handle:
        raise ctypes.WinError(error)
    try:
        yield error != 183  # ERROR_ALREADY_EXISTS
    finally:
        # Existence of the object, not ownership, is the lock.
        kernel.CloseHandle(wintypes.HANDLE(handle))


def show_error(message: str) -> None:
    with suppress(OSError):
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as log:
            traceback.print_exc(file=log)
    ctypes.windll.user32.MessageBoxW(None, f"{message}\n\n运行日志\n{LOG}", "KeepSpace", 0x10)


def start_worker(port: int) -> subprocess.Popen:
    global _owned_worker
    secret = secrets.token_urlsafe(32)
    progress = LOG.parent / f".startup-{secrets.token_hex(8)}"
    with LOG.open("ab") as log:
        child = subprocess.Popen(
            [str(SCRIPTS / "python.exe"), "run.py"], cwd=WORKER,
            creationflags=NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
            stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            env={**os.environ, "PORT": str(port), "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1",
                 "KEEPSPACE_SHUTDOWN_SECRET": secret, "KEEPSPACE_STARTUP_PROGRESS": str(progress)},
        )
    child.keepspace_progress = progress
    _owned_worker = (child.pid, port, secret)
    return child


def port_in_use(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.4):
            return True
    except OSError:
        return False


def wait_for_worker(child: subprocess.Popen | None, port: int) -> None:
    start = time.monotonic()
    deadline = start + (30 if child else 15)
    marker = getattr(child, "keepspace_progress", None)
    previous = ""
    try:
        while time.monotonic() < deadline:
            if child is not None and child.poll() is not None:
                raise RuntimeError(f"相册启动时意外退出，请检查端口 {port} 是否已被占用。")
            if is_worker_healthy(port):
                return
            if isinstance(marker, Path):
                with suppress(OSError):
                    message = marker.read_text(encoding="utf-8")
                    if message and message != previous:
                        previous = message
                        deadline = min(start + 1800, time.monotonic() + 90)
            time.sleep(0.25)
    finally:
        if isinstance(marker, Path):
            with suppress(OSError):
                marker.unlink(missing_ok=True)
    if child is None:
        raise RuntimeError(f"端口 {port} 已被占用，无法连接 KeepSpace。请关闭占用该端口的程序后重试。")
    raise RuntimeError("相册启动或恢复超时，请检查磁盘和日志。")


def request_shutdown(group: int) -> None:
    if _owned_worker and _owned_worker[0] == group:
        _, port, secret = _owned_worker
        conn = HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            conn.request("POST", "/api/internal/shutdown", headers={"X-KeepSpace-Shutdown-Secret": secret})
            with conn.getresponse() as response:
                if response.status == 202:
                    return
        except (OSError, HTTPException):
            pass
        finally:
            conn.close()
    kernel = ctypes.windll.kernel32
    if group > 0 and kernel.AttachConsole(group):
        try:
            # Never broadcast to group 0, which could include the user's shell.
            kernel.GenerateConsoleCtrlEvent(1, group)  # CTRL_BREAK_EVENT
        finally:
            kernel.FreeConsole()


def stop_child(child: subprocess.Popen) -> None:
    if child.poll() is not None:
        return
    import psutil

    # On Windows the venv executable is often a redirector with a Python child.
    children = []
    with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
        children = psutil.Process(child.pid).children(recursive=True)
    with suppress(ProcessLookupError, PermissionError):
        request_shutdown(child.pid)
        try:
            child.wait(timeout=SHUTDOWN_TIMEOUT)
        except subprocess.TimeoutExpired:
            for process in reversed(children):
                with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                    process.terminate()
            child.terminate()
            child.wait(timeout=3)


def stop_existing_worker(port: int) -> None:
    import psutil

    if not is_worker_healthy(port):
        return
    try:
        connections = psutil.net_connections(kind="tcp4")
    except psutil.AccessDenied as exc:
        raise RuntimeError("权限不足，无法确认 KeepSpace 进程，已保留该程序。") from exc
    for conn in connections:
        if (conn.status != psutil.CONN_LISTEN or not conn.pid or conn.laddr.port != port
                or conn.laddr.ip not in ("127.0.0.1", "0.0.0.0")):
            continue
        with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
            process = psutil.Process(conn.pid)
            cmd = process.cmdline()
            if (process.name().lower() not in ("python.exe", "pythonw.exe") or len(cmd) != 2
                    or (Path(process.cwd()) / cmd[1]).resolve() != WORKER / "run.py"):
                continue
            if not process.is_running() or not is_worker_healthy(port):
                return
            parent = process.parent()
            group = process.pid
            if parent and Path(parent.exe()) == SCRIPTS / "python.exe" and parent.cmdline()[1:] == cmd[1:]:
                group = parent.pid
            children = process.children(recursive=True)
            request_shutdown(group)
            try:
                process.wait(timeout=SHUTDOWN_TIMEOUT)
            except psutil.TimeoutExpired:
                # An older console launcher may not have a dedicated group.
                if process.is_running() and is_worker_healthy(port):
                    for child in reversed(children):
                        with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                            child.terminate()
                    process.terminate()
                    process.wait(timeout=3)
            return
    raise RuntimeError("无法确认正在运行的相册来自此目录，已保留该程序。")


def tray_image():
    from PIL import Image, ImageDraw

    for path in (ROOT / "assets/keepspace.ico", ROOT / "apps/mobile/assets/icon.png"):
        try:
            with Image.open(path) as image:
                return image.convert("RGBA")
        except OSError:
            continue
    image = Image.new("RGBA", (64, 64))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((1, 1, 62, 62), radius=14, fill="#E49A32")
    draw.line((20, 14, 20, 50), fill="white", width=7)
    draw.line((45, 14, 21, 33, 46, 51), fill="white", width=7)
    return image


def run_tray(port: int, browser: bool, child: subprocess.Popen | None) -> None:
    import pystray

    def action(callback):
        def invoke(icon, item):
            try:
                callback()
            except Exception as exc:
                show_error(f"操作未完成，请重试。\n{exc}")
        return invoke

    def quit_app(icon, item):
        try:
            if child is None:
                stop_existing_worker(port)
            else:
                stop_child(child)
        except Exception as exc:
            show_error(f"无法关闭相册。\n{exc}")
        finally:
            icon.stop()

    def show_log():
        try:
            os.startfile(LOG)
        except OSError:
            subprocess.Popen(["notepad.exe", str(LOG)], creationflags=NO_WINDOW)

    menu = pystray.Menu(
        pystray.MenuItem("打开 KeepSpace", action(lambda: open_window(port, browser)), default=True),
        pystray.MenuItem("开机静默自启", action(lambda: set_autostart_enabled(not is_autostart_enabled(), browser)),
                         checked=lambda item: is_autostart_enabled()),
        pystray.MenuItem("打开工作目录", action(lambda: os.startfile(ROOT))),
        pystray.MenuItem("查看运行日志", action(show_log)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("退出 KeepSpace", quit_app),
    )
    pystray.Icon("KeepSpace", tray_image(), "KeepSpace · 3D 空间相册", menu).run()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="启动 KeepSpace 空间相册")
    parser.add_argument("--background", action="store_true", help="仅在后台运行")
    parser.add_argument("--browser", action="store_true", help="使用默认浏览器打开")
    parser.add_argument("--no-tray", action="store_true", help="不显示托盘图标")
    args = parser.parse_args(argv)

    child = None
    try:
        port = read_configured_port()
        with single_instance() as first:
            if not first:
                if not args.background:
                    open_window(port, args.browser)
                return 0

            LOG.parent.mkdir(parents=True, exist_ok=True)
            LOG.touch(exist_ok=True)
            if not is_worker_healthy(port):
                required = (SCRIPTS / "pythonw.exe", SCRIPTS / "python.exe", VIEWER)
                if not all(path.is_file() for path in required):
                    command = ["cmd.exe", "/d", "/c", "start.bat"]
                    if args.background:
                        command.append("-NoBrowser")
                    subprocess.Popen(command, cwd=ROOT, creationflags=subprocess.CREATE_NEW_CONSOLE)
                    return 0
                # A slow or still-starting instance can have a listener before health is ready.
                if not port_in_use(port):
                    child = start_worker(port)
                wait_for_worker(child, port)
            if not args.background:
                open_window(port, args.browser)
            if not args.no_tray:
                run_tray(port, args.browser, child)
        return 0
    except Exception as exc:
        if child is not None:
            with suppress(Exception):
                stop_child(child)
        show_error(f"KeepSpace 启动失败。\n{exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
