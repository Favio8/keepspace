"""Convenient local entry point for running the KeepSpace Worker."""

from __future__ import annotations

import logging
import os

# On a cold installation importing the application may take longer than the
# supervisor's first probe window. A single pulse grants the import phase its
# own deadline. Only the lifespan recovery loop can extend it again.
if __name__ == "__main__" and (progress_file := os.getenv("KEEPSPACE_STARTUP_PROGRESS")):
    try:
        with open(progress_file, "x", encoding="utf-8") as marker:
            marker.write("正在加载节点运行环境")
    except OSError:
        logging.getLogger(__name__).warning("Cannot announce Worker initialization")

import uvicorn  # noqa: E402

from app.main import app  # noqa: E402

_QUIET_POLL_PATHS = frozenset({
    "/api/health",
    "/api/jobs",
    "/api/pairing/info",
    "/api/spaces",
})


class _PollingAccessLogFilter(logging.Filter):
    """Drop repetitive 200 OK GET polling entries so launcher.log stays readable."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 5:
            method, full_path, status_code = args[1], args[2], args[4]
            if method == "GET" and status_code == 200 and isinstance(full_path, str):
                path = full_path.split("?", 1)[0].rstrip("/") or "/"
                if path in _QUIET_POLL_PATHS:
                    return False
        return True


def _install_access_log_filter() -> None:
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, _PollingAccessLogFilter) for f in access_logger.filters):
        access_logger.addFilter(_PollingAccessLogFilter())


def main() -> None:
    # create_app already captured this process-specific secret. Keep it out of child environments.
    os.environ.pop("KEEPSPACE_SHUTDOWN_SECRET", None)
    _install_access_log_filter()
    settings = app.state.settings
    config = uvicorn.Config(
        app,
        proxy_headers=False,  # Pairing and shutdown must see the actual TCP peer.
        timeout_graceful_shutdown=5,
        host=settings.host,
        port=settings.port,
        log_level="info",
    )
    server = uvicorn.Server(config)
    app.state.uvicorn_server = server
    server.run()
    if not server.started:
        raise SystemExit(3)


if __name__ == "__main__":
    main()
