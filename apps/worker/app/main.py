"""FastAPI application factory, Vault static asset serving, and lifecycle management."""

from __future__ import annotations

import asyncio
import hmac
import logging
import mimetypes
import os
import signal
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import unquote

from fastapi import BackgroundTasks, Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import __version__
from app.api import health, jobs, remote, spaces, uploads
from app.config import Settings
from app.db import WorkerDB
from app.errors import KeepSpaceError, register_exception_handlers
from app.pairing import PairingManager, require_vault_access
from app.remote_access import RemoteAccessManager
from app.services.job_runner import JobRunner
from app.services.upload_service import UploadService
from app.storage import exclusive_directories, validate_layout
from app.startup import StartupProgress
from app.vault import VaultService

logger = logging.getLogger("keepspace.main")

ONBOARDING_HTML = """<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KeepSpace · 启动桌面控制台</title>
<style>
body {margin:0;background:#FAF9F6;color:#1C1917;font:1rem/1.65 system-ui,sans-serif}
main {max-width:42rem;margin:9vh auto;padding:1.5rem}
strong {color:#92400e;border-left:4px solid #D97706;padding-left:.7rem}
h1 {font-size:clamp(1.6rem,5vw,2.3rem);line-height:1.25}
span {display:block;color:#655e59}
code,pre {background:white;border:1px solid #e7e1d9;border-radius:.4rem;padding:.15rem .4rem}
pre {padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere}
nav {display:flex;flex-wrap:wrap;gap:1.25rem;margin-top:2rem}
a {color:#92400e;text-underline-offset:.25rem}
</style>
<main><strong>KeepSpace · Worker 在线 / Online</strong>
<h1>启动桌面控制台</h1>
<p>服务已就绪，桌面控制台尚未构建。
<span lang="en">The Worker is running. Build the Desktop Console to open your gallery.</span></p>
<p>在项目根目录运行 <code>start.bat</code>（Windows）或 <code>./start.sh</code>（macOS / Linux）。
<span lang="en">Run the startup script from the project root, or build manually below.</span></p>
<pre>cd packages/viewer &amp;&amp; npm install &amp;&amp; npm run build</pre>
<p>构建完成后，重启 Worker 并刷新本页。
<span lang="en">Restart the Worker after building, then reload this page.</span></p>
<nav><a href="/api/health">健康检查 / Health</a><a href="/api/pairing/info">配对 / Pairing</a>
<a href="/docs">接口文档 / API docs</a></nav></main></html>"""

VAULT_MIME_TYPES: dict[str, str] = {
    ".ply": "application/octet-stream",
    ".spz": "application/octet-stream",
    ".splat": "application/octet-stream",
    ".m4a": "audio/mp4",
    ".mp4": "video/mp4",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".json": "application/json",
    ".log": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


class VaultHeaders:
    """Apply the same policy to assets, ranges, conditional requests and errors."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith("/vault/"):
            await self.app(scope, receive, send)
            return

        async def send_response(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "private, no-cache"
                headers.add_vary_header("Cookie, Authorization, X-KeepSpace-Token")
                headers["X-Content-Type-Options"] = "nosniff"
            await send(message)

        await self.app(scope, receive, send_response)


def _detect_vault_media_type(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext in VAULT_MIME_TYPES:
        return VAULT_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(file_path))
    return guessed or "application/octet-stream"


def _has_raw_traversal(request: Request) -> bool:
    raw_path = request.scope.get("raw_path")
    if isinstance(raw_path, (bytes, bytearray)):
        decoded = unquote(raw_path.decode("latin-1", errors="ignore")).replace("\\", "/")
        segments = [seg for seg in decoded.split("/") if seg]
        if any(seg in {"..", "."} for seg in segments):
            return True
    return False


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create a configured KeepSpace Worker FastAPI application."""
    cfg = settings or Settings()

    async def seed_demo() -> None:
        try:
            await asyncio.to_thread(application.state.vault.seed_demo_if_empty)
        except (OSError, ValueError, KeepSpaceError):
            logger.exception("Unable to seed the optional demo scene")

    async def wait_for_demo() -> None:
        # Only gallery and vault reads/writes need to wait for first-run media generation.
        task = getattr(application.state, "demo_task", None)
        if task is not None:
            await asyncio.shield(task)

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        validate_layout(cfg.resolved_data_dir, cfg.resolved_vault_dir)
        with exclusive_directories(cfg.resolved_data_dir, cfg.resolved_vault_dir):
            async with run_services(application):
                yield

    @asynccontextmanager
    async def run_services(application: FastAPI) -> AsyncIterator[None]:
        from tempfile import TemporaryFile
        for directory in (cfg.resolved_data_dir, cfg.resolved_vault_dir):
            try:
                with TemporaryFile(dir=directory) as probe:
                    probe.write(b"ks")
                    probe.flush()
                    os.fsync(probe.fileno())
            except OSError as exc:
                raise RuntimeError(f"Storage is not writable: {directory}. Check mount UID/GID and free space.") from exc
        with StartupProgress() as progress:
            progress.message = "正在检查任务数据库和临时文件"
            application.state.db.init_db()
            application.state.vault.sweep_temporary_directories()
            application.state.upload_service.cleanup_expired_uploads()
            _ = application.state.pairing.node_id
            _ = application.state.pairing.token
            progress.message = "正在核对已发布的模型"
            application.state.job_runner.start(progress=progress)
        try:
            application.state.remote_access.startup()
            if cfg.seed_demo_scene:
                application.state.demo_task = asyncio.create_task(seed_demo())
            if cfg.print_qr_on_startup:
                threading.Thread(
                    target=application.state.pairing.print_startup_banner,
                    daemon=True, name="keepspace-banner",
                ).start()
            yield
        finally:
            try:
                await asyncio.to_thread(application.state.remote_access.shutdown)
            finally:
                await asyncio.to_thread(application.state.job_runner.shutdown)
                await wait_for_demo()
                application.state.db.close()

    application = FastAPI(
        title="KeepSpace Worker API",
        version=__version__,
        description="Local-first 3D Gaussian Splatting memory vault and compute node",
        lifespan=lifespan,
    )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=[
            "Authorization",
            "Content-Type",
            "X-KeepSpace-Token",
            "X-Chunk-SHA256",
            "Range",
        ],
        expose_headers=["Content-Range", "Accept-Ranges", "Content-Length"],
    )

    application.add_middleware(VaultHeaders)

    # Wire state dependencies eagerly so both lifespan and direct ASGI tests work seamlessly.
    db = WorkerDB(cfg.db_path)
    vault = VaultService(
        vault_dir=cfg.resolved_vault_dir,
        samples_dir=cfg.resolved_samples_dir,
        ffmpeg_path=cfg.ffmpeg_path,
        demo_dir=cfg.keepspace_demo_dir,
    )
    remote_access = RemoteAccessManager(cfg)
    pairing = PairingManager(cfg, remote_access)
    job_runner = JobRunner(cfg, db, vault)
    upload_service = UploadService(cfg, db, job_runner)

    application.state.settings = cfg
    application.state.db = db
    application.state.vault = vault
    application.state.pairing = pairing
    application.state.remote_access = remote_access
    application.state.job_runner = job_runner
    application.state.upload_service = upload_service

    register_exception_handlers(application)

    application.include_router(health.router)
    application.include_router(remote.router)
    application.include_router(uploads.router)
    application.include_router(jobs.router)
    application.include_router(jobs.capture_router)
    application.include_router(spaces.router, dependencies=[Depends(wait_for_demo)])

    shutdown_secret = os.environ.get("KEEPSPACE_SHUTDOWN_SECRET", "")

    @application.post("/api/internal/shutdown", status_code=202, include_in_schema=False)
    async def shutdown(request: Request, background: BackgroundTasks) -> dict[str, str]:
        if (
            not shutdown_secret or not request.client or request.client.host not in {"127.0.0.1", "::1"}
            or any(h in request.headers for h in ("cf-connecting-ip", "x-forwarded-for", "forwarded"))
            or not hmac.compare_digest(
                request.headers.get("x-keepspace-shutdown-secret", "").encode(), shutdown_secret.encode()
            )
        ):
            raise KeepSpaceError("ERR_FORBIDDEN", "Shutdown denied", 403)
        application.state.job_runner.cancel_active_for_shutdown()
        server = getattr(application.state, "uvicorn_server", None)
        if server is not None:
            server.should_exit = True
        else:
            background.add_task(signal.raise_signal, signal.SIGINT)
        return {"status": "shutting_down"}

    @application.api_route(
        "/vault/{space_id}/{file_path:path}", methods=["GET", "HEAD"], tags=["vault"],
        dependencies=[Depends(require_vault_access), Depends(wait_for_demo)],
    )
    def serve_vault_file(space_id: str, file_path: str, request: Request) -> FileResponse:
        if _has_raw_traversal(request):
            raise KeepSpaceError(
                code="ERR_INVALID_PAYLOAD",
                message="Path traversal rejected",
                status_code=422,
            )
        target = application.state.vault.resolve_vault_file(space_id, file_path)
        return FileResponse(
            path=target,
            media_type=_detect_vault_media_type(target),
        )

    # Optional Desktop Web Console static mount when packages/viewer/dist is built.
    viewer_dist = cfg.resolved_viewer_dist_dir
    if viewer_dist.is_dir() and (viewer_dist / "index.html").is_file():
        application.mount(
            "/",
            StaticFiles(directory=str(viewer_dist), html=True),
            name="viewer-dist",
        )
    else:
        @application.get("/", response_class=HTMLResponse, include_in_schema=False)
        def onboarding() -> str:
            return ONBOARDING_HTML

    return application


app = create_app()
