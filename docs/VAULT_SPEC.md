# KeepSpace Vault Archive Specification (`v1.0`)

KeepSpace is **Local-First & Zero Lock-In**. Every spatial memory is stored as an independent, human-inspectable folder inside `vault/`. No proprietary database is required to read, back up, move, or render your memories ten years from now.

## Folder Structure

```text
vault/
└── {id}/                       # e.g., 2026-12_dorm-402_a1b2c3
    ├── manifest.json           # Canonical metadata, camera, reconstruction stats, and pins
    ├── scene.ply | scene.spz   # Standard 3D Gaussian Splatting model
    ├── ambient.m4a             # Optional 15-30s crossfaded AAC ambient audio loop
    ├── cover.jpg               # Gallery thumbnail image
    ├── attachments/            # 2D photos linked from pins[].photos
    ├── raw/                    # Optional archived original capture video for future re-compute
    │   └── capture.mp4
    └── job.log                 # Reconstruction pipeline log
```

## Core Guarantees

1. **Filesystem as Single Source of Truth**: The Worker SQLite database only tracks volatile async upload/job queues. Deleting the database and restarting KeepSpace recovers 100% of spaces, thumbnails, audio, and Memory Pins directly from `vault/*/manifest.json`.
2. **Standard Open 3DGS Formats**: `scene.ply` uses standard binary little-endian 3DGS vertex attributes (`x, y, z, f_dc_0..2, opacity, scale_0..2, rot_0..3`). `scene.spz` uses compressed Gaussian splat encoding. Both can be opened in any third-party open-source 3DGS viewer (SuperSplat, Brush, Spark, GaussianSplats3D).
3. **Atomic Writes**: All edits to `manifest.json` are written to a temporary sibling file and atomically swapped (`os.replace`) so power loss never corrupts memories.
4. **Future Re-Compute Preservation**: When re-running reconstruction from `raw/capture.mp4`, the prior `scene.*` stays intact until the new export succeeds, then is backed up to `*.bak` while preserving `title`, `captured_at`, `location`, `initial_camera`, `pins`, and `attachments/`.

For the complete JSON Schema of `manifest.json`, see [CONTRACTS.md](./CONTRACTS.md#1-vault-archive-specification-vaultidmanifestjson).
