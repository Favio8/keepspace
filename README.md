<div align="center">

<img src="apps/desktop/src-tauri/icons/icon.png" width="108" height="108" alt="KeepSpace Logo" />

# KeepSpace

**Leave this place and moment for yourself ten years from now.**  
*An open-source, local-first 3D Gaussian Splatting spatial memory album built to outlive any cloud.*

English · **[简体中文](README.zh-CN.md)**

[![License](https://img.shields.io/badge/License-Apache--2.0-D97706?style=flat-square)](LICENSE)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri%20v2%20%7C%20Windows%20x64-1C1917?style=flat-square)](#windows-desktop-app-zero-dependency)
[![Mobile](https://img.shields.io/badge/Mobile-Expo%20%7C%20Android%20%26%20Tablet-57534E?style=flat-square)](#mobile-companion--remote-access)
[![3DGS](https://img.shields.io/badge/3DGS-SPZ%20v3%20%7C%20SH3%20%7C%20RGBA16F%20HDR-E07A12?style=flat-square)](#3dgs-reconstruction-engines)
[![Storage](https://img.shields.io/badge/Storage-Vault--First%20Zero%20Lock--In-292524?style=flat-square)](#vault-first-archive)

</div>

---

**KeepSpace** turns a short handheld phone video into a walk-through 3D memory you own forever — your college dorm before graduation, a lab before moving out, or a street corner from a trip. Your PC reconstructs and archives each space in an open folder format; your phone syncs compact `.spz` scenes for instant offline viewing, ambient soundscapes, and 3D Memory Pins.

## Download KeepSpace 1.0.0 Preview 1

| Platform | Download | Signing |
| --- | --- | --- |
| Windows x64 | [Windows installer (.exe, 25.25 MiB)][windows-installer] | Unsigned |
| Android | [Test APK (86.16 MiB)][android-apk] | Signed with an Android debug certificate |

[Release notes and SHA-256 checksums](https://github.com/Favio8/keepspace/releases/tag/v1.0.0-preview.1)

[windows-installer]: https://github.com/Favio8/keepspace/releases/download/v1.0.0-preview.1/KeepSpace_1.0.0_x64-setup.exe
[android-apk]: https://github.com/Favio8/keepspace/releases/download/v1.0.0-preview.1/KeepSpace_1.0.0_Android-test.apk

## Upgrading and recovery

These instructions describe the current source tree. The Preview 1 download links above still point to the earlier release. See the [30-item verification record (Chinese)](docs/INTEGRITY.zh-CN.md).

- The phone keeps its recording until the Worker verifies both a final model and the matching archived original. Cancelled or failed jobs leave an exportable recording on the phone.
- Removing a space retains the original by default. Permanent removal is a separate choice. Cleared phone caches stay cleared until you request a download.
- Pins above the 100-pin limit remain in the local draft list. Review legacy offline deletions in node settings. Export any newer local work before accepting a restored backup.
- Keep the data and Vault directories separate. The [installed desktop template](apps/desktop/standalone.env.example) uses paths relative to the user data directory.

Update the desktop and phone together. Existing albums remain readable. Strict older clients require an upgrade to accept the added metadata fields. Stop the Worker and back up the entire vault and data directory first. Pending recordings can live under `vault/_captures/` or the legacy `data/recordings/`.

The desktop sidebar lists recoverable captures. Open the reconstruction drawer for version history and the pin list to place unmatched pins. Long-press a phone gallery card to rename a space offline or export a portable ZIP without the raw video and precise location fields. Check photos and notes before sharing. Cloud training is opt-in and can use paid GPU quota.

[Archive and backup guide](docs/VAULT_SPEC.md) · [API contracts](docs/CONTRACTS.md) · [Reliability checks (中文)](docs/RELIABILITY.zh-CN.md)

## Why KeepSpace?

- **Built to Last a Decade (Vault-First, Zero Lock-In)** — Every memory lives in its own plain directory (`vault/{id}/`) containing `manifest.json`, standard Niantic **SPZ v3** / `.ply` splats, `ambient.m4a`, `cover.jpg`, `attachments/`, and original `raw/` footage. Delete the SQLite database and restart: 100% of your album is automatically rediscovered from disk.
- **Photorealistic 3DGS Without a $2,000 GPU** — Reconstructs natively on everyday Windows laptops with **Intel integrated graphics** via `BrushEngine` (WebGPU/DX12/Vulkan), or accelerates on optional **Colab GPU (`gsplat` A100/L4/T4)**. Full **SH0–SH3** view-dependent lighting, **RGBA16F HDR** WebGL2 rendering, progressive preview, and automatic blur/SfM circuit-breakers.
- **25 MB Zero-Dependency Windows Desktop App** — Powered by **Tauri v2 (Rust)** with a bundled, relocatable CPython 3.12 runtime, custom frameless Warm Gallery titlebar, system tray residence, unified `HKCU\...\Run` silent autostart, and graceful shutdown that safely cleans up active jobs.
- **Pocket Offline 3D Album + Smart Remote Access** — Android/Tablet companion app with guided capture (gyroscope shake indicator + ambient audio toggle), 5 MiB SHA-256 resumable chunked uploads, offline 3D walkthroughs with **Memory Pins** & volumetric sway, and automatic multi-endpoint failover across **USB / LAN / Tailscale / Cloudflare HTTPS Tunnel**.
- **Future-Proof Re-Reconstruction** — Original recordings are preserved in `raw/` (and kept safely on disk even if a reconstruction fails). Upgrade your hardware or algorithm years later and re-reconstruct any space in one click while keeping all your notes and photos intact.

---

## Architecture

```mermaid
flowchart LR
    subgraph Mobile["Android / Tablet App (Expo + React Native)"]
        M1["Guided Capture + Audio Toggle"]
        M2["5 MiB SHA-256 Resumable Queue"]
        M3["Offline Local Vault + Embedded 3DGS WebView"]
    end

    subgraph Transport["Authenticated Transport"]
        T1["USB ADB · Home LAN · Tailscale · Cloudflare HTTPS"]
        T2["Token Auth · Pre-Auth Rate Limit · HMAC-Signed /vault/*"]
    end

    subgraph Desktop["Windows Desktop App (Tauri v2 Rust + WebGL2 Console)"]
        D1["Warm Gallery UI + Custom Titlebar + Tray"]
        D2["Worker Supervisor + Watchdog + Graceful Shutdown"]
    end

    subgraph Worker["Local Compute Node (FastAPI + Python 3.12)"]
        W1["Vault-First Scanner & Volatile SQLite Queue"]
        W2["Pluggable Engines: Mock / Brush (iGPU) / gsplat (Colab)"]
    end

    subgraph Vault["vault/{space_id}/ (Single Source of Truth)"]
        V1["manifest.json · scene.spz · ambient.m4a · cover.jpg · attachments/ · raw/"]
    end

    Mobile <--> Transport <--> Worker
    Desktop <--> Worker
    Worker <--> Vault
```

---

## Quick Start

### Windows Desktop App (Zero Dependency)

[Download the Windows x64 installer][windows-installer] and run it. No Python, Node.js, Rust, or Git installation is required.

1. Launch **KeepSpace** from the Desktop shortcut or Start Menu.
2. On first run, KeepSpace automatically seeds an interactive demo 3D room so you can orbit, toggle ambient audio, and place 3D Memory Pins immediately.
3. Closing the window (`×`) minimizes KeepSpace to the **system tray** so your home compute node keeps serving your phone in the background. Right-click the tray icon to open **Phone Pairing & Remote Access**, restart the compute node, toggle silent autostart, open your Vault folder, or quit cleanly.

| Data Path | Standalone Installer Mode | Source / Repo Mode |
| --- | --- | --- |
| **Vault (Memories)** | `%LOCALAPPDATA%\KeepSpace\vault` | `<repo>\vault\` |
| **Config (`.env`)** | `%LOCALAPPDATA%\KeepSpace\.env` | `apps/worker/.env` → `<repo>\.env` |
| **Queue, Pairing Token & Tools** | `%LOCALAPPDATA%\KeepSpace\data` | `apps/worker/data/` |
| **Launcher Logs** | `%LOCALAPPDATA%\KeepSpace\launcher.log` | `apps/worker/data/launcher.log` |

> **Runtime discovery order:** `KEEPSPACE_ROOT` → repo checkout ancestors of executable/CWD → bundled standalone runtime (`resources/bundle/`) → `%APPDATA%\KeepSpace\workspace.txt`. The standalone installer ships with `MockEngine` for instant out-of-the-box preview; add local `BrushEngine` or optional `gsplat` anytime via `.env`.

### From Source (Windows / macOS / Linux)

Use **[Python 3.11+](https://www.python.org/downloads/)** and **[Node.js 22.13+](https://nodejs.org/)** for the complete test suite including in-memory SQLite.

```powershell
# Windows 11 — double-click start.bat or run:
.\start.bat
```

```bash
# macOS / Linux
chmod +x start.sh && ./start.sh
```

The bootstrap script automatically creates `.env`, sets up `apps/worker/.venv`, builds `packages/viewer/dist`, launches the compute node, prints your real LAN IP (filtering virtual/VPN adapters) + pairing QR code, and opens **`http://127.0.0.1:8787`**.

### Docker Self-Hosting (Linux / NAS)

```bash
# Set ADVERTISED_HOST to the host LAN address and PORT to the published port.
# Ensure KEEPSPACE_UID / KEEPSPACE_GID can write to both mounted directories.
docker compose up -d --build
docker compose logs -f keepspace-worker
```

---

## 3DGS Reconstruction Engines

KeepSpace isolates reconstruction behind a clean engine interface so you can start instantly and scale up whenever you want:

| Engine | Hardware | Typical Time | Visual Fidelity | Data Locality |
| --- | --- | --- | --- | --- |
| **`mock`** | Any CPU | **< 2 sec** | Bundled demo 3DGS room | 100% local |
| **`brush`** | Windows Intel iGPU / AMD / NVIDIA (WebGPU/DX12/Vulkan) | ~10–15 min (7,000 steps, 500k splats) | Real 3DGS, **SH1–SH3**, undistorted COLMAP, progressive step-1750 preview, **SPZ v3** (~4–10× smaller) | 100% local |
| **`gsplat`** *(optional)* | Google Colab Cloud GPU (**A100 / L4 / T4**) via WSL CLI | ~2–4 min (up to 30k steps) | Flagship MCMC regularization, affine exposure compensation, **SH3**, held-out PSNR eval | Local FFmpeg/COLMAP; uploads selected JPEGs + sparse SfM only *(never raw video/audio/vault)* |

### Enable Local 3DGS on Windows (`BrushEngine`, No NVIDIA CUDA Needed)

One-command automated installer (downloads FFmpeg, COLMAP no-CUDA CPU, and `ArthurBrussee/brush` WebGPU):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install_engines.ps1
```

Defaults for the balanced preset: **80 frames**, **1280 px** long edge, **500k max splats**, **7,000 iterations**, **SH1**, and auto-tuned `COLMAP_MAX_THREADS=0` (`cpu_count - 2`, clamped `4–12`). Severe motion blur (`< 20` sharp frames) or broken tracking automatically trips a fast circuit-breaker (`ERR_TOO_BLURRY` / `ERR_SFM_LOW_REGISTRATION`) instead of wasting compute.

### Enable Optional Cloud GPU (`gsplat` via Colab WSL)

1. Install local FFmpeg, COLMAP, and WSL 2 with `google-colab-cli` (`colab version` & `colab sessions`).
2. Set `RECONSTRUCTION_ENGINE=gsplat` and `COLAB_ENABLED=true` in `.env` (default `COLAB_GPU=A100`, auto-fallback to `L4`/`T4`, detached execution with automatic lease recovery and 32 s graceful stop on quit).
3. Always quit via tray **"退出 KeepSpace"** so active cloud sessions stop cleanly; if a machine loses power mid-job, run `colab sessions` in WSL or relaunch KeepSpace to trigger automatic lease recovery.

---

## Mobile Companion & Remote Access

[Download the Android test APK][android-apk] and install it on your phone or tablet. Open **Phone Pairing & Remote Access** on your PC, then scan the QR code in the Android app.

- **Guided 3D Capture** (`apps/mobile`): Real-time gyroscope speed/shake HUD, persistent **ambient audio recording toggle**, GPS auto-titling, and engine/quality preset selector.
- **Resumable Chunked Sync**: 5 MiB chunks with per-chunk & whole-file SHA-256 verification, automatic backoff recovery on transient drops or `410 ERR_UPLOAD_EXPIRED`, and optional Wi-Fi-only upload guard when away from home.
- **Offline 3DGS Viewer**: Single-file offline WebGL2 engine (`embed.html`) supporting **SPZ v3 / PLY / SPLAT**, **SH0–SH3**, **RGBA16F HDR**, chunked base64 streaming for large local files, ambient audio crossfade, volumetric figure-8 sway, and bidirectional **Memory Pins** (text + photos) protected by per-space locking.
- **Access Your Home PC Anywhere**:
  - **Cloudflare Tunnel (One-Click HTTPS)**: Open **Phone Pairing & Remote Access** inside KeepSpace to download `cloudflared` and start an instant Quick Tunnel (or configure a Named Tunnel via `CLOUDFLARE_TUNNEL_TOKEN` + `REMOTE_PUBLIC_URL` with optional Windows Keep-Awake). No router port-forwarding needed.
  - **Tailscale Mesh VPN**: Sign into the same [Tailscale](https://tailscale.com/) network on PC and phone; KeepSpace auto-detects your Tailscale IPv4 and embeds it in the v2 pairing QR code for seamless automatic failover.

---

## Vault-First Archive

Every reconstructed memory is stored as an open, self-describing directory under `vault/{space_id}/` (full schema in [docs/CONTRACTS.md](docs/CONTRACTS.md) and [docs/VAULT_SPEC.md](docs/VAULT_SPEC.md)):

```text
vault/
└── space_20261224_a1b2c3/
    ├── manifest.json          # Metadata, reconstruction stats, initial_camera, pins[]
    ├── scene.spz              # Niantic SPZ v3 quantized 3DGS model (or scene.ply)
    ├── cover.jpg              # Auto-framed hero thumbnail
    ├── ambient.m4a            # Optional 15–30 s seamless ambient soundscape
    ├── attachments/           # 2D photos attached to 3D Memory Pins
    └── raw/                   # Original capture video (preserved for future re-reconstruction)
```

---

## Security & Privacy Architecture

- **Pre-Auth Rate Limiting**: Failed token/signature probes are blocked **before** cryptographic verification (`429 ERR_RATE_LIMITED`) with bounded LRU tracking and trusted-proxy-only `CF-Connecting-IP` parsing.
- **HMAC-Signed Media & Private Caching**: Every `/vault/*` request requires a valid token, `HttpOnly; SameSite=Strict` session cookie, or short-lived HMAC-SHA256 `?exp=&sig=` URL, served with `Cache-Control: private, no-cache`, `Vary`, and `X-Content-Type-Options: nosniff`.
- **Loopback-Only Authenticated Shutdown**: The Tauri desktop supervisor injects a per-launch random `KEEPSPACE_SHUTDOWN_SECRET` to trigger clean FastAPI/Uvicorn drain and Colab GPU cleanup without exposing shutdown to LAN or remote tunnels.
- **Desktop & Mobile Hardening**: Strict Tauri v2 CSP + navigation guard (blocks drag-drop URL hijacks), Pillow image-header validation on attachment uploads, durable recording preservation on failed jobs, and `android:allowBackup="false"` on Android.

---

## Repository Structure

```text
keepspace/
├── start.bat / start.sh              # One-click bootstrap (Windows / macOS / Linux)
├── apps/
│   ├── desktop/                      # Tauri v2 Rust native app, tray, watchdog & NSIS bundle
│   ├── worker/                       # FastAPI + Python 3.12 compute node (Mock / Brush / gsplat)
│   └── mobile/                       # Expo React Native Android/Tablet companion app
├── packages/
│   └── viewer/                       # Shared Vite + TS + WebGL2 3DGS engine, Console & embed.html
├── samples/demo_scene/               # Built-in offline 3DGS demo room
├── scripts/
│   ├── stage_desktop_bundle.py       # Builds relocatable CPython 3.12 + Worker standalone bundle
│   ├── install_desktop_shortcut.ps1  # Desktop/Start Menu shortcuts + unified HKCU Run autostart
│   ├── install_engines.ps1           # One-click Windows FFmpeg + COLMAP + Brush installer
│   ├── start.ps1 / check_env.ps1     # Windows bootstrap & environment diagnostics
│   ├── start_usb_dev.ps1             # USB ADB reverse tunnel + Worker launcher
│   ├── generate_demo_splat.py        # Pure-Python 3DGS PLY generator
│   └── e2e_verify.py                 # Full end-to-end verification harness
├── docs/
│   ├── PRD.md                        # Product Requirements (Single Source of Truth)
│   ├── CONTRACTS.md                  # Frozen Vault / HTTP API / WebView Bridge contracts
│   └── VAULT_SPEC.md                 # Open archive specification
├── .env.example
└── docker-compose.yml
```

---

## Developer Build & Verification

### 1. Build the Standalone Windows NSIS Installer (Option 2)

```powershell
# Prepare clean Python 3.12 runtime
uv venv --python 3.12 apps/worker/.venv
uv pip install --python apps/worker/.venv/Scripts/python.exe -r apps/worker/requirements.txt

# Build Web Console & standalone NSIS installer (stages relocatable bundle automatically)
npm --prefix packages/viewer ci
npm --prefix packages/viewer run build
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build
```

Output: `apps/desktop/src-tauri/target/release/bundle/nsis/KeepSpace_1.0.0_x64-setup.exe` (~25 MB).

### 2. Sync Embedded 3D Viewer & Build Android App

```powershell
npm --prefix packages/viewer run build:embed
npm --prefix packages/viewer run sync:mobile

# Run on USB-connected Android device or build release APK
cd apps/mobile && npm install && npx expo start --android
```

### 3. Full Automated Verification Suite

```powershell
# Worker strict unit & regression suite (warnings treated as errors)
apps/worker/.venv/Scripts/pytest.exe apps/worker/tests -v -W error

# End-to-end API, resumable upload, pins & SQLite-loss recovery (6/6)
apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py

# Build both viewers and run WebGL2 checks in a disposable gallery
npm --prefix packages/viewer run build:all
npm --prefix packages/viewer run verify -- --with-worker

# Desktop Rust tests & formatting
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check

# Mobile TypeScript & Expo Doctor (18/18)
npm --prefix apps/mobile test
npm --prefix apps/mobile run typecheck
```

---

## Known Limitations & Roadmap

- **Reflective / Textureless Surfaces**: Large mirrors, glass facades, blank white walls, and moving crowds can still produce floaters in 3DGS (the capture screen includes live filming tips).
- **Relative Coordinate Scale**: V1 Android capture does not require ARCore depth; scenes are gravity-aligned and normalized for smooth exploration and pinning, not metric measurement.
- **V2 Roadmap**: Selective Gaussian eraser (privacy redaction for screens/labels), cross-year temporal slider comparisons for the same room, and macOS/iOS packaging.

---

## License

Released under the [Apache-2.0 License](LICENSE). Your memories stay in your own `vault/`. Optional cloud training (`gsplat`) and remote tunnels (`Cloudflare` / `Tailscale`) only transmit data when explicitly enabled.
