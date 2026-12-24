#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$REPO_ROOT/apps/worker"
VIEWER_DIR="$REPO_ROOT/packages/viewer"
VENV_DIR="$WORKER_DIR/.venv"
ENV_FILE="$REPO_ROOT/.env"
REQ_FILE="$WORKER_DIR/requirements.txt"
REQ_STAMP="$VENV_DIR/.requirements.sha256"

NO_BROWSER=0
REBUILD_VIEWER=0
for arg in "$@"; do
  case "$arg" in
    --no-browser) NO_BROWSER=1 ;;
    --rebuild-viewer) REBUILD_VIEWER=1 ;;
  esac
done

echo ""
echo "============================================================"
echo "  KeepSpace - Local-First 3D Spatial Memory Album"
echo "============================================================"
echo ""

# 1. Locate Python 3.11+
PYTHON_BIN=""
for cand in python3.12 python3.11 python3 python; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then
      PYTHON_BIN="$(command -v "$cand")"
      break
    fi
  fi
done
if [ -z "$PYTHON_BIN" ]; then
  echo "[ERROR] Python 3.11+ is required. Install it and re-run ./start.sh." >&2
  exit 1
fi
echo "[1/5] Python ready ($PYTHON_BIN)"

# 2. Ensure .env exists
if [ ! -f "$ENV_FILE" ]; then
  cp "$REPO_ROOT/.env.example" "$ENV_FILE"
  echo "[2/5] Created .env from .env.example (MockEngine ready)."
else
  echo "[2/5] Using existing .env"
fi

PORT="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2 | tr -dc '0-9' || true)"
PORT="${PORT:-8787}"

# 3. Ensure .venv & Python dependencies
if [ ! -x "$VENV_DIR/bin/python" ]; then
  echo "[3/5] Creating Python virtual environment in apps/worker/.venv ..."
  "$PYTHON_BIN" -m venv "$VENV_DIR"
fi

REQ_HASH="$("$VENV_DIR/bin/python" -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$REQ_FILE")"
INSTALLED_HASH="$(cat "$REQ_STAMP" 2>/dev/null || true)"
if [ "$REQ_HASH" != "$INSTALLED_HASH" ]; then
  echo "[3/5] Installing Python dependencies..."
  if command -v uv >/dev/null 2>&1; then
    uv pip install --python "$VENV_DIR/bin/python" -r "$REQ_FILE"
  else
    "$VENV_DIR/bin/python" -m pip install --upgrade pip -q
    "$VENV_DIR/bin/python" -m pip install -r "$REQ_FILE"
  fi
  printf '%s' "$REQ_HASH" > "$REQ_STAMP"
fi
echo "[3/5] Worker Python environment ready."

# 4. Ensure Desktop Web Console is built
if [ "$REBUILD_VIEWER" = "1" ] || [ ! -f "$VIEWER_DIR/dist/index.html" ]; then
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    echo "[4/5] Building Desktop 3D Web Console (packages/viewer)..."
    (
      cd "$VIEWER_DIR"
      [ -d node_modules ] || npm install
      npm run build
    )
    echo "[4/5] Desktop 3D Web Console built."
  else
    echo "[WARN] Node.js 20+ not found; skipping Desktop Console build."
  fi
else
  echo "[4/5] Desktop 3D Web Console already built (--rebuild-viewer to force)."
fi

# 5. Open browser once healthy
LOCAL_URL="http://127.0.0.1:$PORT"
if [ "$NO_BROWSER" = "0" ]; then
  (
    for _ in $(seq 1 40); do
      sleep 0.5
      if curl -fsS "$LOCAL_URL/api/health" >/dev/null 2>&1; then
        if command -v open >/dev/null 2>&1; then
          open "$LOCAL_URL" >/dev/null 2>&1 || true
        elif command -v xdg-open >/dev/null 2>&1; then
          xdg-open "$LOCAL_URL" >/dev/null 2>&1 || true
        fi
        break
      fi
    done
  ) &
fi

echo "[5/5] Starting KeepSpace Compute Node at $LOCAL_URL ..."
echo "      Press Ctrl+C to stop."
echo ""
cd "$WORKER_DIR"
exec "$VENV_DIR/bin/python" run.py
