"""Convenient local entry point for running the KeepSpace Worker."""

from __future__ import annotations

import os

import uvicorn

from app.main import app


def main() -> None:
    # create_app already captured this process-specific secret. Keep it out of child environments.
    os.environ.pop("KEEPSPACE_SHUTDOWN_SECRET", None)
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
