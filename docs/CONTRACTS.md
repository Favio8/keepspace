# KeepSpace cross-boundary contracts

The original v1.0 field names remain readable. Current clients implement the additive recovery and revision fields below. Upgrade the Worker and clients together. Strict older readers that reject additional properties need an update before opening newly written archives.

---

## 1. Vault Archive Specification (`vault/{id}/manifest.json`)

### 1.1 Directory Layout (Vault-First, Zero DB Lock-In)

Every spatial memory is a self-contained folder under `vault/`:

```text
vault/
└── 2026-12_dorm-room_a1b2c3/
    ├── manifest.json          # Required: Single Source of Truth for this space
    ├── scene.ply              # Initial geometry or compatibility shortcut
    ├── versions/              # Immutable generations referenced by assets.splat
    ├── ambient.m4a            # Optional: 15-30s crossfaded ambient audio (AAC)
    ├── cover.jpg              # Recommended: 3:4 or 16:9 JPEG thumbnail
    ├── attachments/           # Optional: 2D photos attached to Memory Pins
    │   └── att_xxxxxxxx.jpg
    ├── raw/                   # Optional: Original uploaded video for future re-compute
    │   └── capture.mp4
    └── job.log                # Optional: Last reconstruction pipeline log
```

**Scanning Rules**:
- Worker MUST scan `vault/*/manifest.json` as the sole source of truth on startup and on `GET /api/spaces`.
- Subdirectories starting with `.` or `_` (e.g., `_tmp`) MUST be ignored by the Vault scanner.
- Newly generated space IDs follow `YYYY-MM_{slug}_{short6}` (lowercase ASCII slug, 6-char hex suffix), e.g., `2026-12_dorm-402_a1b2c3`. Any existing valid subdirectory containing a valid `manifest.json` (e.g., `demo_scene`) MUST also be accepted.
- Writes to `manifest.json` MUST be atomic (write to `manifest.json.tmp` in the same directory, fsync/close, then `os.replace`).
- Deleting SQLite (`keepspace.db`) and restarting Worker MUST result in **zero loss** of spaces, metadata, covers, or pins (AC-01).

### 1.2 `manifest.json` JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "KeepSpaceManifest",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "schema_version",
    "id",
    "title",
    "captured_at",
    "location",
    "assets",
    "reconstruction",
    "initial_camera",
    "pins"
  ],
  "properties": {
    "revision": {"type": "integer", "minimum": 0},
    "pin_receipts": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "required": ["pin_id", "outcome", "fingerprint"],
        "properties": {
          "pin_id": {"type": "string"},
          "outcome": {"enum": ["applied", "deleted", "kept_remote", "conflict"]},
          "fingerprint": {"type": "string"}
        }
      }
    },
    "model_version": {"type": ["string", "null"]},
    "coordinate_frame_id": {"type": ["string", "null"]},
    "publication": {"enum": ["preview", "final"]},
    "model_sha256": {"type": ["string", "null"]},
    "raw_sha256": {"type": ["string", "null"]},
    "capture_id": {"type": ["string", "null"]},
    "completed_job_id": {"type": ["string", "null"]},
    "unplaced_pins": {"type": "object", "additionalProperties": {"type": "string"}},
    "schema_version": {
      "type": "string",
      "const": "1.0"
    },
    "id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128,
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$"
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 60
    },
    "captured_at": {
      "type": "string",
      "format": "date-time",
      "description": "ISO-8601 timestamp with timezone offset"
    },
    "location": {
      "type": ["object", "null"],
      "additionalProperties": false,
      "properties": {
        "name": { "type": ["string", "null"], "maxLength": 120 },
        "lat": { "type": ["number", "null"], "minimum": -90, "maximum": 90 },
        "lng": { "type": ["number", "null"], "minimum": -180, "maximum": 180 }
      },
      "required": ["name", "lat", "lng"]
    },
    "assets": {
      "type": "object",
      "additionalProperties": false,
      "required": ["splat", "ambient_audio", "cover", "raw_video"],
      "properties": {
        "splat": { "type": "string", "minLength": 1 },
        "ambient_audio": { "type": ["string", "null"] },
        "cover": { "type": ["string", "null"] },
        "raw_video": { "type": ["string", "null"] }
      }
    },
    "reconstruction": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "engine",
        "preset",
        "frames_used",
        "splat_count",
        "psnr",
        "duration_sec",
        "created_at"
      ],
      "properties": {
        "engine": { "type": "string", "enum": ["mock", "brush", "gsplat"] },
        "preset": { "type": "string", "enum": ["fast", "balanced", "high", "custom"] },
        "partial": {"type": "boolean"},
        "registration_ratio": {"type": ["number", "null"]},
        "frames_used": { "type": "integer", "minimum": 0 },
        "splat_count": { "type": "integer", "minimum": 0 },
        "psnr": { "type": ["number", "null"] },
        "duration_sec": { "type": "number", "minimum": 0 },
        "created_at": { "type": "string", "format": "date-time" }
      }
    },
    "initial_camera": {
      "type": "object",
      "additionalProperties": false,
      "required": ["position", "target", "up", "fov"],
      "properties": {
        "position": {
          "type": "array",
          "items": { "type": "number" },
          "minItems": 3,
          "maxItems": 3
        },
        "target": {
          "type": "array",
          "items": { "type": "number" },
          "minItems": 3,
          "maxItems": 3
        },
        "up": {
          "type": "array",
          "items": { "type": "number" },
          "minItems": 3,
          "maxItems": 3
        },
        "fov": {
          "type": "number",
          "minimum": 20,
          "maximum": 120
        }
      }
    },
    "pins": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "position", "title", "note", "photos", "created_at"],
        "properties": {
          "id": { "type": "string", "minLength": 1, "maxLength": 64 },
          "position": {
            "type": "array",
            "items": { "type": "number" },
            "minItems": 3,
            "maxItems": 3
          },
          "title": { "type": "string", "minLength": 1, "maxLength": 100 },
          "note": { "type": "string", "maxLength": 2000 },
          "photos": {
            "type": "array",
            "maxItems": 5,
            "items": { "type": "string", "maxLength": 255, "description": "Relative image path under attachments/" }
          },
          "created_at": { "type": "string", "format": "date-time" }
        }
      }
    }
  }
}
```

### 1.3 Canonical Example (`manifest.json`)

```json
{
  "schema_version": "1.0",
  "id": "2026-12_dorm-402_a1b2c3",
  "title": "大四 402 寝室",
  "captured_at": "2026-12-23T14:30:00+08:00",
  "location": {
    "name": "东区宿舍 402",
    "lat": 31.2304,
    "lng": 121.4737
  },
  "assets": {
    "splat": "scene.ply",
    "ambient_audio": "ambient.m4a",
    "cover": "cover.jpg",
    "raw_video": "raw/capture.mp4"
  },
  "reconstruction": {
    "engine": "mock",
    "preset": "balanced",
    "frames_used": 80,
    "splat_count": 9200,
    "psnr": null,
    "duration_sec": 1.25,
    "created_at": "2026-12-23T14:31:00+08:00"
  },
  "initial_camera": {
    "position": [1.8, 1.65, 2.85],
    "target": [-0.15, 0.72, -0.35],
    "up": [0.0, 1.0, 0.0],
    "fov": 52
  },
  "pins": [
    {
      "id": "pin_01",
      "position": [-0.45, 0.85, -1.05],
      "title": "熬夜写论文的书桌",
      "note": "这里通宵改过三版开题报告，台灯一直亮到天亮。",
      "photos": ["attachments/desk_2026.jpg"],
      "created_at": "2026-12-23T15:00:00+08:00"
    }
  ]
}
```

---

## 2. HTTP API Specification (`apps/worker`)

- **Default Port**: `8787` (`http://0.0.0.0:8787`)
- **Content-Type**: `application/json; charset=utf-8` (except raw chunk uploads `application/octet-stream` and multipart attachments `multipart/form-data`)
- **Authentication Header**:
  - Primary: `X-KeepSpace-Token: <token>`
  - Alias accepted: `Authorization: Bearer <token>`
  - Unauthenticated routes:
    - `GET /api/health` (always public)
    - `GET /api/pairing/info` (allowed without token **only** from **direct** localhost `127.0.0.1` / `::1` / `testclient` with NO proxy headers such as `CF-Connecting-IP`, `CF-Ray`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `Forwarded` and a loopback `Host` header; proxied/remote/LAN clients MUST pass a valid `X-KeepSpace-Token` or receive `401`)
    - `GET /vault/*` (static asset serving with CORS enabled; path traversal strictly forbidden. Allowed without token from **direct** localhost when `REQUIRE_VAULT_AUTH=true`; all non-localhost or proxied requests MUST authenticate via any of: `X-KeepSpace-Token` / `Authorization: Bearer <token>` header, valid `ks_vault_session` HttpOnly cookie issued by `/api/pairing/info`, or valid time-limited HMAC-SHA256 query signature `?exp=<unix_sec>&sig=<hex>` where `sig = HMAC-SHA256(token, "{space_id}/{normalized_rel_path}:{exp}")` in lowercase hex)
  - `POST /api/internal/shutdown` requires its own per-process shutdown secret, independent of the pairing token.
  - All other `/api/*` routes MUST validate the token when `REQUIRE_AUTH=true` (default `true`). Invalid or missing token returns HTTP `401` with `ERR_UNAUTHORIZED`. After 20 failures in a rolling 60-second window, the Worker rejects further attempts from that IP with `429 ERR_RATE_LIMITED` before checking credentials. Direct localhost is exempt. The Worker trusts `CF-Connecting-IP` only from a loopback peer while the managed tunnel is running, or from a peer listed in `TRUSTED_PROXIES`.
  - Vault responses carry `Cache-Control: private, no-cache` and `X-Content-Type-Options: nosniff`. `Vary` includes `Cookie`, `Authorization` and `X-KeepSpace-Token`.
  - Local-only host control routes (`/api/remote/tunnel/*`, `/api/remote/cloudflared/install`, `PATCH /api/remote/settings`) require **direct** localhost access (no proxy headers); remote or proxied callers receive HTTP `403` with `ERR_FORBIDDEN`.

### 2.1 Standard Error Envelope

Every 4xx/5xx API error MUST return:

```json
{
  "error": {
    "code": "ERR_TOO_BLURRY",
    "message": "Human-readable description",
    "details": {}
  }
}
```

**Locked Error Codes**:
| Code | HTTP Status | Meaning |
| :--- | :---: | :--- |
| `ERR_UNAUTHORIZED` | 401 | Missing or invalid `X-KeepSpace-Token` |
| `ERR_FORBIDDEN` | 403 | Localhost-only host control endpoint called remotely or through a proxy |
| `ERR_RATE_LIMITED` | 429 | Too many failed authentication attempts from client IP |
| `ERR_NOT_FOUND` | 404 | Space, job, upload session, or file not found |
| `ERR_SPACE_BUSY` | 409 | An active reconstruction or filesystem lock prevents the operation |
| `ERR_INSUFFICIENT_DISK` | 507 | Available space after reservations is below the 3× shared or 2× separate filesystem threshold |
| `ERR_UPLOAD_EXPIRED` | 410 | Upload session has expired. Start a new upload |
| `ERR_VIDEO_TOO_LONG` | 400 | `duration_sec > 180` |
| `ERR_MISSING_CHUNKS` | 400 | Not all chunk indices received before `/complete` |
| `ERR_CHECKSUM_MISMATCH` | 400 | Merged file SHA-256 does not match expected hash |
| `ERR_NO_RAW_VIDEO` | 400 | `raw_video` missing on disk during `/reconstruct` |
| `ERR_PIN_LIMIT_EXCEEDED` | 400 | More than 100 pins on a single space |
| `ERR_INVALID_PAYLOAD` | 422 | Request validation error / bad file type / path traversal |
| `ERR_TOO_BLURRY` | (Job state) | Fewer than 20 sharp frames survived Laplacian filter |
| `ERR_SFM_LOW_REGISTRATION` | (Job state) | COLMAP image registration ratio `< 60%` |
| `ERR_ENGINE_BINARY_MISSING` | (Job state) | Required external binary (`colmap`/`brush`/`ffmpeg`) missing |
| `ERR_RECONSTRUCTION_FAILED` | (Job state) | Engine subprocess exited non-zero |

### 2.2 Health & Pairing Endpoints

Both health and pairing responses include a persistent `node_id` (32 hexadecimal characters). Pairing additionally reports effective `presets[engine][preset]`, and `cloud_cleanup_pending` while the node has a current or unconfirmed lease. A changed IP for the same ID is a new route. A changed ID requires fresh pairing.

#### `GET /api/health`
Response `200 OK`:
```json
{
  "status": "ok",
  "version": "1.0.0",
  "engine": "mock",
  "mock_mode": true
}
```

#### `POST /api/internal/shutdown`
Internal desktop control. Only a direct TCP peer at `127.0.0.1` or `::1` may call it. The Worker rejects any request carrying `CF-Connecting-IP`, `X-Forwarded-For` or `Forwarded`. `X-KeepSpace-Shutdown-Secret` must match the nonempty `KEEPSPACE_SHUTDOWN_SECRET` supplied by the launcher. Disabled, proxied, remote or unauthenticated requests receive `403 ERR_FORBIDDEN` even if pairing authentication is disabled.

No request body is needed. A successful request returns `202 Accepted` with `{"status":"shutting_down"}` and starts graceful shutdown. The job runner allows 30 seconds for active gsplat cleanup and 5 seconds otherwise.

#### `GET /api/pairing/info`
Also sets `Set-Cookie: ks_vault_session=<hmac>; HttpOnly; SameSite=Strict; Path=/vault` (plus `Secure` when served over HTTPS or the first `X-Forwarded-Proto` hop is `https`) so authenticated browser sessions can load `/vault/*` images, audio, and splats cleanly.

Response `200 OK` (additive backward-compatible fields `endpoints` and `remote`):
```json
{
  "node_name": "DESKTOP-KEEPSPACE",
  "lan_ip": "192.168.1.42",
  "port": 8787,
  "base_url": "http://192.168.1.42:8787",
  "token": "ks_xxxxxxxxxxxxxxxx",
  "qr_payload": "{\"type\":\"keepspace_pair\",\"version\":2,\"url\":\"http://192.168.1.42:8787\",\"endpoints\":[{\"kind\":\"lan\",\"url\":\"http://192.168.1.42:8787\"},{\"kind\":\"tailscale\",\"url\":\"http://100.88.12.34:8787\"}],\"token\":\"ks_xxxxxxxxxxxxxxxx\",\"node_name\":\"DESKTOP-KEEPSPACE\"}",
  "endpoints": [
    { "kind": "lan", "url": "http://192.168.1.42:8787", "label": "家庭局域网" },
    { "kind": "tailscale", "url": "http://100.88.12.34:8787", "label": "Tailscale 远程" },
    { "kind": "tunnel", "url": "https://warm-cedar-42.trycloudflare.com", "label": "Cloudflare 远程隧道" }
  ],
  "remote": {
    "tailscale_ip": "100.88.12.34",
    "tailscale_url": "http://100.88.12.34:8787",
    "tunnel_state": "stopped",
    "tunnel_mode": "quick",
    "tunnel_url": null,
    "custom_url": null,
    "cloudflared_available": false,
    "keep_awake": true,
    "vault_auth_enforced": true,
    "last_error": null
  },
  "engine": "mock",
  "mock_mode": true,
  "available_engines": ["mock", "brush"],
  "gpu_info": "Intel(R) Graphics",
  "cpu_percent": 15.2,
  "memory_percent": 42.0,
  "disk_free_bytes": 120000000000,
  "disk_total_bytes": 512000000000,
  "vault_path": "C:/.../vault",
  "version": "1.0.0"
}
```
- `NodeEndpoint.kind`: `"usb" | "lan" | "tailscale" | "tunnel" | "custom"`.
- `RemoteAccessStatus.tunnel_state`: `"stopped" | "starting" | "running" | "error"`.
- `RemoteAccessStatus.tunnel_mode`: `"quick" | "named"`.

#### Remote Access & Keep-Awake Control Endpoints (`/api/remote/*`)
- `GET /api/remote/status` (requires auth or direct localhost) → returns `RemoteAccessStatus`.
- `POST /api/remote/tunnel/start` (strict **direct localhost** only, else `403 ERR_FORBIDDEN`) → starts Cloudflare Tunnel (`quick` or `named` if `CLOUDFLARE_TUNNEL_TOKEN` + `REMOTE_PUBLIC_URL` configured) and returns updated `RemoteAccessStatus`.
- `POST /api/remote/tunnel/stop` (strict **direct localhost** only) → stops Cloudflare Tunnel and returns updated `RemoteAccessStatus`.
- `POST /api/remote/cloudflared/install` (strict **direct localhost** only) → downloads official `cloudflared` binary into `tools/cloudflared/` and returns updated `RemoteAccessStatus`.
- `PATCH /api/remote/settings` (strict **direct localhost** only) → body `{ "keep_awake"?: boolean, "auto_start_tunnel"?: boolean }` → applies immediately, persists to `data/remote_settings.json`, returns updated `RemoteAccessStatus`.

### 2.3 Chunked Resumable Upload Endpoints

The maximum number of chunks is 2048. Default chunk size is `5242880` bytes (5 MiB). Minimum allowed `chunk_size` is `1024` (1 KiB, for fast unit/E2E tests) and maximum is `20971520` (20 MiB). Max `total_size` is `2147483648` (2 GiB).

#### `POST /api/uploads/init`
Request JSON:
```json
{
  "filename": "capture.mp4",
  "total_size": 15728640,
  "chunk_size": 5242880,
  "sha256": null,
  "title": "大四 402 寝室",
  "captured_at": "2026-12-23T14:30:00+08:00",
  "location": { "name": "东区宿舍", "lat": 31.2304, "lng": 121.4737 },
  "extract_audio": true,
  "preset": "balanced",
  "engine": null,
  "duration_sec": 42.0
}
```
- Optional fields with defaults: `chunk_size = 5242880`, `sha256 = null`, `captured_at = now ISO-8601`, `location = null`, `extract_audio = true`, `preset = "balanced"`, `engine = null` (uses server default), `duration_sec = null`.
- The Worker takes the smaller free-space reading for `DATA_DIR` and `VAULT_DIR`, then subtracts bytes still outstanding across active uploads. It requires at least `3 * total_size` on a shared filesystem or `2 * total_size` on separate filesystems. Insufficient space returns `507 ERR_INSUFFICIENT_DISK`.
- At `expires_at`, status, chunk and completion requests return `410 ERR_UPLOAD_EXPIRED`. On completion, a measured ffprobe duration over 180 seconds returns `400 ERR_VIDEO_TOO_LONG` even when the client omitted or understated the duration.
- Checks `duration_sec <= 180` if provided (else `400 ERR_VIDEO_TOO_LONG`). If `duration_sec < 10`, includes `"VIDEO_TOO_SHORT"` in `warnings`.

Response `201 Created`:
```json
{
  "upload_id": "upl_a1b2c3d4e5f6",
  "chunk_size": 5242880,
  "total_chunks": 3,
  "received_chunks": [],
  "expires_at": "2026-12-24T14:30:00+08:00",
  "warnings": []
}
```

#### `GET /api/uploads/{upload_id}`
Response `200 OK`:
```json
{
  "upload_id": "upl_a1b2c3d4e5f6",
  "status": "uploading",
  "filename": "capture.mp4",
  "total_size": 15728640,
  "chunk_size": 5242880,
  "total_chunks": 3,
  "received_chunks": [0, 1],
  "received_bytes": 10485760
}
```

#### `PUT /api/uploads/{upload_id}/chunk/{index}`
- Raw binary body (`application/octet-stream`).
- Optional header: `X-Chunk-SHA256` (if provided, validated immediately; mismatch returns `400 ERR_CHECKSUM_MISMATCH`).
- Idempotent: re-uploading chunk `index` replaces it safely.
- `index` must be `0 <= index < total_chunks`.

Response `200 OK`:
```json
{
  "upload_id": "upl_a1b2c3d4e5f6",
  "index": 0,
  "size": 5242880,
  "received_chunks": [0],
  "total_chunks": 3
}
```

#### `POST /api/uploads/{upload_id}/complete`
Request JSON:
```json
{
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
}
```
- Verifies all chunks `0..total_chunks-1` exist (else `400 ERR_MISSING_CHUNKS` with `details.missing_chunks`).
- Merges chunks into raw video file, verifies byte size == `total_size` and SHA-256 == expected hash (else `400 ERR_CHECKSUM_MISMATCH`).
- Enqueues reconstruction job and returns `200 OK`:
```json
{
  "upload_id": "upl_a1b2c3d4e5f6",
  "archived": true,
  "job_id": "job_9f8e7d6c5b4a",
  "space_id": "2026-12_dorm-402_a1b2c3",
  "status": "QUEUED",
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
}
```

A completion receipt includes `archived`. Repeating completion with the original upload ID and whole-file digest returns the same job identity. The initial receipt is retained under `_receipts`. A replay verifies original bytes. The response status describes initial submission. Clients query the job for current progress. An affirmative receipt permits clearing the Web resume key. Phone cleanup additionally requires a matching final publication and verified original through the cache proof endpoint.

### 2.4 Jobs Endpoints

- `GET /api/captures` lists pending originals outside the volatile queue. The response has a `captures` array with `capture_id`, `space_id`, `title`, `captured_at`, `engine` and `has_preview`. A separate `recovery_folders` list identifies files retained for manual review.
- `POST /api/captures/{capture_id}/retry` accepts optional engine and preset overrides, verifies the saved recording and returns a new job receipt. Cloud execution requires explicit `engine=gsplat` and an enabled node.
- `DELETE /api/captures/{capture_id}` permanently removes a retained original without an active space. It expires an interrupted submission and clears verified staging files first. An active job, a published space or unknown files prevent completion.
- A system shutdown interrupting active training records `FAILED / ERR_WORKER_STOPPED`. Explicit cancellation records `CANCELLED`. Both retain original footage.


**Job State Machine (Locked)**:
`QUEUED` (0%) → `EXTRACTING` (0–10%) → `SFM` (10–40%) → `TRAINING` (40–95%) → `EXPORTING` (95–100%) → `COMPLETED` (100%)  
Terminal failure/abort states: `FAILED`, `CANCELLED`.

#### `GET /api/jobs`
Query params: optional `status`, `limit` (default 50).  
Response `200 OK`:
```json
{
  "jobs": [
    {
      "job_id": "job_9f8e7d6c5b4a",
      "space_id": "2026-12_dorm-402_a1b2c3",
      "title": "大四 402 寝室",
      "engine": "mock",
      "preset": "balanced",
      "status": "TRAINING",
      "stage_label": "3D 高斯训练",
      "progress": 62.5,
      "stage_progress": 40.9,
      "eta_sec": 120,
      "error_code": null,
      "error_message": null,
      "log_tail": ["[14:30:01] Extracting frames..."],
      "created_at": "2026-12-23T14:30:00+08:00",
      "updated_at": "2026-12-23T14:32:10+08:00"
    }
  ]
}
```

#### `GET /api/jobs/{job_id}`
Response `200 OK`: Single `JobStatus` object (same schema as items in `GET /api/jobs`).

#### `DELETE /api/jobs/{job_id}`
Cancels a `QUEUED` or running job, kills active subprocess tree, cleans incomplete temp artifacts.  
Response `200 OK`:
```json
{
  "job_id": "job_9f8e7d6c5b4a",
  "status": "CANCELLED",
  "message": "Job cancelled"
}
```

### 2.5 Spaces, Pins, Attachments & Reconstruct Endpoints

#### `GET /api/spaces`
Always rescans `vault/*/manifest.json` from disk (Vault-First), sorted by `captured_at` descending.  
Optional query params: `q` (case-insensitive substring match against `title` or `location.name`).  
Response `200 OK`:
```json
{
  "spaces": [
    {
      "id": "2026-12_dorm-402_a1b2c3",
      "title": "大四 402 寝室",
      "captured_at": "2026-12-23T14:30:00+08:00",
      "location": { "name": "东区宿舍 402", "lat": 31.2304, "lng": 121.4737 },
      "cover_url": "/vault/2026-12_dorm-402_a1b2c3/cover.jpg",
      "splat_url": "/vault/2026-12_dorm-402_a1b2c3/scene.ply",
      "ambient_audio_url": "/vault/2026-12_dorm-402_a1b2c3/ambient.m4a",
      "pin_count": 1,
      "has_raw_video": true,
      "reconstruction": {
        "engine": "mock",
        "preset": "balanced",
        "frames_used": 80,
        "splat_count": 9200,
        "psnr": null,
        "duration_sec": 1.25,
        "created_at": "2026-12-23T14:31:00+08:00"
      }
    }
  ],
  "total": 1
}
```

#### `GET /api/spaces/{id}`
Reads `vault/{id}/manifest.json` directly from disk.  
Response `200 OK` (all manifest fields + computed `urls` and `has_raw_video`):
```json
{
  "schema_version": "1.0",
  "id": "2026-12_dorm-402_a1b2c3",
  "title": "大四 402 寝室",
  "captured_at": "2026-12-23T14:30:00+08:00",
  "location": { "name": "东区宿舍 402", "lat": 31.2304, "lng": 121.4737 },
  "assets": {
    "splat": "scene.ply",
    "ambient_audio": "ambient.m4a",
    "cover": "cover.jpg",
    "raw_video": "raw/capture.mp4"
  },
  "reconstruction": {
    "engine": "mock",
    "preset": "balanced",
    "frames_used": 80,
    "splat_count": 9200,
    "psnr": null,
    "duration_sec": 1.25,
    "created_at": "2026-12-23T14:31:00+08:00"
  },
  "initial_camera": {
    "position": [1.8, 1.65, 2.85],
    "target": [-0.15, 0.72, -0.35],
    "up": [0.0, 1.0, 0.0],
    "fov": 52
  },
  "pins": [],
  "has_raw_video": true,
  "urls": {
    "splat": "/vault/2026-12_dorm-402_a1b2c3/scene.ply",
    "ambient_audio": "/vault/2026-12_dorm-402_a1b2c3/ambient.m4a",
    "cover": "/vault/2026-12_dorm-402_a1b2c3/cover.jpg",
    "raw_video": "/vault/2026-12_dorm-402_a1b2c3/raw/capture.mp4"
  }
}
```

#### `PATCH /api/spaces/{id}`
Supply `base_revision` from the last read. A stale revision returns `409 ERR_REVISION_CONFLICT` with the current revision. Updates mutable space metadata (`title`, `location`, `initial_camera`) atomically in `manifest.json`.

Request JSON (all fields optional):
```json
{
  "title": "毕业前的 402 寝室",
  "initial_camera": {
    "position": [1.5, 1.5, 2.5],
    "target": [0.0, 0.8, 0.0],
    "up": [0.0, 1.0, 0.0],
    "fov": 52
  }
}
```
Response `200 OK`: Updated `SpaceDetail` object.

#### Snapshot and cache verification

Summaries and details include `snapshot_id`, a content fingerprint of the manifest excluding the operation receipt map. A lower revision or different snapshot at the same revision calls for explicit recovery. Unchanged snapshots permit skipping repeated detail requests. The phone verifies cached assets on full refresh and periodically.

- `GET /api/spaces/{id}/cache-proof` verifies the active model and reports its digest, the optional audio digest, snapshot, publication, space ID and capture ID. Adding `?include_original=true` verifies and returns `raw_sha256` for a final publication. Missing or mismatching bytes prevent local cleanup.
- `GET /api/spaces/{id}/mobile-model?snapshot=...` returns a disposable derivative in the original format, or 409 if the snapshot changed. `X-Model-SHA256` and `X-Model-Count` accompany the file. Models are capped at 500,000 points and SPZ at SH2. Standard binary vertex-only PLY and fixed-row SPLAT are also supported. A phone share of a derivative records the derivative's count and digest.

#### `DELETE /api/spaces/{id}`
Removes the published space and its models, pins and photos after confirming no active job targets it. The default keeps a verified original in `_captures`. Only the explicitly confirmed `?purge_original=true` path also removes the associated original and staging copy. When applicable the response includes `capture_id` and `original` equal to `retained` or `purged`. Busy spaces return 409. A successful directory rename removes the space from the gallery. A marked deletion folder may be reclaimed at restart if files were locked.
Response `200 OK`:
```json
{
  "deleted": true,
  "space_id": "2026-12_dorm-402_a1b2c3"
}
```

#### `PATCH /api/spaces/{id}/pins`

New callers supply a unique `operation_id` on each change. The result's `applied_changes[operation_id]` gives `pin_id`, `outcome` and `fingerprint`. A retry with the same content can recover this mapping from the root manifest. A reused ID with different content fails with 409. Non-overlapping field edits merge. An actual conflict returns the destination copy's ID and subsequent edits follow that copy. An explicit `reposition=true` with the active `source_frame` clears pending placement even when the numeric position did not change. Pin IDs must be unique at import and publication as well as during edits.
Current clients submit `base_revision` and an array of `changes`. Each entry contains a unique `id`, `before` and `after` snapshots (null for absent), plus an optional `source_frame`. The Worker checks the revision under the space lock. Retry a conflict with a fresh revision and the original change set. Different IDs merge independently. Concurrent updates to one ID preserve a deterministic `conflict_` copy. A concurrent edit takes precedence over deletion. Unregistered positions are retained in `unplaced_pins` until repositioned. An over-limit merge leaves both sides unchanged.

The legacy form below atomically replaces the `pins` array in `vault/{id}/manifest.json` (max 100 pins; >100 returns `400 ERR_PIN_LIMIT_EXCEEDED`).
Request JSON:
```json
{
  "pins": [
    {
      "id": "pin_01",
      "position": [-0.45, 0.85, -1.05],
      "title": "熬夜写论文的书桌",
      "note": "这里通宵改过三版开题报告。",
      "photos": ["attachments/att_1234abcd.jpg"],
      "created_at": "2026-12-23T15:00:00+08:00"
    }
  ]
}
```
Response `200 OK`: Updated `SpaceDetail` object.

#### `POST /api/spaces/{id}/attachments`
`multipart/form-data` with field `file` (allowed extensions: `.jpg`, `.jpeg`, `.png`, `.webp`, max 20 MiB). Pillow verifies the image and checks the format against the extension. Saves under `vault/{id}/attachments/`.
Response `201 Created`:
```json
{
  "path": "attachments/att_1234abcd.jpg",
  "url": "/vault/2026-12_dorm-402_a1b2c3/attachments/att_1234abcd.jpg",
  "size": 102400,
  "content_type": "image/jpeg"
}
```

#### `POST /api/spaces/{id}/reconstruct`
Re-runs reconstruction from `vault/{id}/raw/capture.mp4`. Keeps old splat readable until new splat completes, then backs up old splat as `<splat>.bak` and replaces atomically while preserving `title`, `captured_at`, `location`, `pins`, and `attachments/`. A shared coordinate frame preserves the camera. If registration cannot be established, the new frame uses its own initial camera and pins from other frames require manual placement. Final publication after a progressive preview preserves live edits and creates no `.bak`.
Request JSON (all fields optional):
```json
{
  "engine": "brush",
  "preset": "high",
  "target_frames": 120,
  "max_splats": 800000,
  "iterations": 12000
}
```
Response `200 OK`:
```json
{
  "job_id": "job_112233445566",
  "space_id": "2026-12_dorm-402_a1b2c3",
  "status": "QUEUED"
}
```

#### Model versions

Restoring a version in the current coordinate frame keeps the user's current view. Set `?restore_camera=true` to opt into its historical camera. Changing frames restores the selected version's camera and re-evaluates unplaced pins.

`GET /api/spaces/{id}/versions` returns a `versions` array with version ID, active flag, publication state and reconstruction statistics. `POST /api/spaces/{id}/versions/{version}/restore` verifies geometry, switches the active manifest and returns updated space details. The live title, location, attachments and pin text survive a restore. Clients follow the manifest paths and invalidate cached geometry by model version.

#### `GET /vault/{space_id}/{file_path:path}`
Static file route serving files inside `vault/`. Must block `..` traversal, serve correct MIME types (`application/octet-stream` for `.ply`/`.spz`, `audio/mp4` for `.m4a`, `image/jpeg` for `.jpg`, `application/json` for `.json`), and support HTTP range requests for audio playback.

---

## 3. WebView ↔ Mobile Bridge Protocol (`packages/viewer` ↔ `apps/mobile`)

### 3.1 Transport

- **Protocol Version**: `"keepspace-bridge/v1"`
- **Embed Mode Trigger**: Loading viewer with `?embed=1` activates 100% full-bleed `#0B0B0C` embedded 3D canvas mode (hiding the desktop sidebar/console chrome).
- **Viewer → Mobile**:
  ```ts
  const raw = JSON.stringify({
    protocol: "keepspace-bridge/v1",
    type,
    payload,
    timestamp: Date.now(),
  });
  if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(raw);
  } else if (window.parent && window.parent !== window) {
    window.parent.postMessage(raw, "*");
  }
  ```
- **Mobile → Viewer**:
  Mobile sends JSON string via `webViewRef.current?.postMessage(raw)` (or `injectJavaScript` dispatching a `MessageEvent`).  
  Viewer MUST listen on **both** `window.addEventListener("message", handler)` and `document.addEventListener("message", handler)` (for Android WebView compatibility) and parse both string and object `event.data`.

### 3.2 Strongly Typed Message Definitions

```ts
export type BridgeProtocolVersion = "keepspace-bridge/v1";

export interface CameraPose {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
  fov: number;
}

export interface MemoryPin {
  id: string;
  position: [number, number, number];
  title: string;
  note: string;
  photos: string[];
  created_at: string;
}

export type ViewerMode = "orbit" | "pin" | "clean";

// --- Host (Mobile / Parent) -> Viewer ---

export interface LoadSpacePayload {
  requestId?: string;
  coordinateFrame?: string | null;
  spaceId: string;
  splatUrl: string;
  /** Optional base64-encoded splat binary for strict offline Android WebView environments */
  splatBase64?: string;
  splatFormat?: "ply" | "spz" | "splat";
  ambientAudioUrl?: string | null;
  ambientAudioBase64?: string | null;
  initialCamera: CameraPose;
  pins: MemoryPin[];
  autoPlayAudio?: boolean;
}

export interface ToggleAudioPayload {
  /** Omit to toggle current mute state; pass explicit boolean to force */
  muted?: boolean;
  /** Target gain 0.0 - 1.0 (default 0.8) */
  volume?: number;
}

export interface SetModePayload {
  mode: ViewerMode;
  /** If true, smoothly fly camera back to initialCamera */
  resetCamera?: boolean;
}

export interface CameraSaveDefaultRequestPayload {
  requestId?: string;
}

// --- Viewer -> Host (Mobile / Parent) ---

export interface ReadyPayload {
  version: string;
  embed: boolean;
  webgl2: boolean;
  formats: ("ply" | "spz" | "splat")[];
}

export interface PinPlacedPayload {
  spaceId: string;
  position: [number, number, number];
  screenPoint: { x: number; y: number };
}

export interface PinSelectedPayload {
  spaceId: string;
  pinId: string;
  pin: MemoryPin;
}

export interface CameraSaveDefaultEventPayload {
  spaceId: string;
  camera: CameraPose;
  requestId?: string;
}

export interface ErrorPayload {
  requestId?: string;
  code:
    | "ERR_NO_SURFACE_HIT"
    | "ERR_LOAD_FAILED"
    | "ERR_WEBGL_CONTEXT_LOST"
    | "ERR_AUDIO_PLAYBACK"
    | "ERR_INVALID_MESSAGE";
  message: string;
  recoverable: boolean;
}

export type HostToViewerMessage =
  | { protocol: BridgeProtocolVersion; type: "LOAD_SPACE"; payload: LoadSpacePayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "TOGGLE_AUDIO"; payload: ToggleAudioPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "SET_MODE"; payload: SetModePayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "CAMERA_SAVE_DEFAULT"; payload: CameraSaveDefaultRequestPayload; timestamp: number };

export type ViewerToHostMessage =
  | { protocol: BridgeProtocolVersion; type: "MODEL_LOADED"; payload: {spaceId: string; requestId: string}; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "FIRST_FRAME"; payload: {spaceId: string; requestId: string}; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "READY"; payload: ReadyPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "PIN_PLACED"; payload: PinPlacedPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "PIN_SELECTED"; payload: PinSelectedPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "CAMERA_SAVE_DEFAULT"; payload: CameraSaveDefaultEventPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "ERROR"; payload: ErrorPayload; timestamp: number };
```

### 3.3 Behavioral Invariants

For a correlated load, `MODEL_LOADED` confirms decoding and GPU setup. `FIRST_FRAME` follows a successful sorted draw. Transfer completion and watchdog expiry cannot signal success. The native host ignores stale request IDs and offers retry on timeout or failure.
1. On startup in `?embed=1` mode, Viewer emits `READY` once the WebGL2 context is initialized.
2. When `LOAD_SPACE` arrives with the **same** `spaceId` and `splatUrl` (and no new `splatBase64`), Viewer updates `pins` and `initialCamera` in-place without reloading the 3D splat geometry.
3. In `"pin"` mode, tapping a 3D surface raycasts/unprojects against the splat cloud and emits `PIN_PLACED` with the world `(x, y, z)` coordinates; tapping empty background with no splat hit emits `ERROR` with `code: "ERR_NO_SURFACE_HIT"`.
4. Clicking an existing 3D amber pin marker emits `PIN_SELECTED` with the full `MemoryPin`.
5. `TOGGLE_AUDIO` ramps audio gain smoothly over 300ms (`GainNode` or linear interpolation) to avoid clicks/pops. If no audio exists for the space, Viewer silently ignores without error.
6. `SET_MODE` with `mode: "clean"` hides all 3D pin overlays inside the viewer; `mode: "orbit"` restores them; `resetCamera: true` smoothly interpolates the camera back to `initialCamera`.

---

## 4. Shared Design Tokens (Warm Minimalist Gallery)

All UI surfaces across `packages/viewer` (Desktop Console) and `apps/mobile` MUST align on these exact tokens from `docs/PRD.md`:

| Token | Hex / Value | Usage |
| :--- | :--- | :--- |
| `bg.paper` | `#FAF9F6` | Light mode canvas / gallery background (Warm Paper White) |
| `bg.card` | `#FFFFFF` | Pure white cards & elevated surfaces |
| `bg.dark` | `#121212` | Dark mode UI background |
| `bg.viewport` | `#0B0B0C` | Forced deep charcoal background for 3D Canvas & Capture camera |
| `text.primary` | `#1C1917` | Charcoal primary text |
| `text.secondary` | `#78716C` | Warm stone secondary text |
| `accent.amber` | `#D97706` | Warm Amber Gold — CTA buttons, glowing 3D Memory Pins, active progress |
| `status.online` | `#10B981` | Node connected / Job completed |
| `status.warn` | `#F59E0B` | Gyro shake warning / Paused upload |
| `status.error` | `#EF4444` | Failed job / Destructive confirmation |
| `font.mono` | `JetBrains Mono, ui-monospace, monospace` | Timestamps, coordinates, splat counts, progress % (`tabular-nums`) |
