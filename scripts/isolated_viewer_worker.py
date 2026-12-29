"""Local disposable Mock worker for the browser suite, stopped by its parent."""

import faulthandler
import os
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "apps/worker"


def main() -> None:
    scratch = ROOT / "tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch, prefix="viewer-worker-") as local, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        android = "--android" in sys.argv
        # Ignore both the source .env and the installed user profile.
        os.environ.update(
            KEEPSPACE_STANDALONE="1",
            KEEPSPACE_USER_DATA_DIR=local,
            KEEPSPACE_DEMO_DIR=str(ROOT / "samples/demo_scene"),
            DATA_DIR=str(Path(local) / "data"),
            VAULT_DIR=str(Path(local) / "vault"),
            SAMPLES_DIR=str(ROOT / "samples"),
            VIEWER_DIST_DIR=str(ROOT / "packages/viewer/dist"),
            PRINT_QR_ON_STARTUP="false",
            RECONSTRUCTION_ENGINE="mock",
            SEED_DEMO_SCENE="true",
            AUTO_START_TUNNEL="false",
            KEEP_AWAKE="false",
            COLAB_ENABLED="false",
            HOST="127.0.0.1",
            PORT=str(port),
            COLMAP_PATH="unavailable-test-colmap",
            PAIRING_TOKEN="",
            MOCK_STAGE_DELAY_SEC="0.02",
            KEEPSPACE_SHUTDOWN_SECRET="",
            ADVERTISED_HOST="127.0.0.1",
            ADVERTISED_PORT=str(port),
        )
        sys.path.insert(0, str(WORKER))
        import uvicorn
        from app.main import app

        cfg = app.state.settings
        if (
            cfg.resolved_vault_dir != Path(local) / "vault"
            or cfg.resolved_data_dir != Path(local) / "data"
            or cfg.reconstruction_engine != "mock"
            or cfg.colab_enabled
            or cfg.auto_start_tunnel
        ):
            raise RuntimeError("Expected isolated Mock worker")
        server = uvicorn.Server(
            uvicorn.Config(
                app, host="127.0.0.1", port=port, proxy_headers=False, log_level="error", access_log=False
            )
        )
        marker = Path(sys.argv[1])
        if marker.resolve().parent.parent != scratch or not marker.name == "test-running":
            raise RuntimeError("Missing test run directory")

        def watch_test():
            # A blocking stdin read can stall native imports on Windows.
            deadline = time.monotonic() + (1800 if android else 180)
            while marker.exists() and time.monotonic() < deadline:
                time.sleep(0.2)
            server.should_exit = True

        threading.Thread(target=watch_test, daemon=True).start()
        print(f"KS_TEST_PORT={port}", flush=True)
        if not android:
            faulthandler.dump_traceback_later(120)
        server.run(sockets=[sock])
        faulthandler.cancel_dump_traceback_later()
        if not server.started:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
