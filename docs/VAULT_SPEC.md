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

## Publishing, recovery and backups

1. Only a process holding the OS locks on both the data and vault directories may perform startup recovery. A lock file may exist while the process is stopped. Its presence alone does not indicate a live owner.
2. The upload service verifies the full recording, places it and a receipt in `vault/_captures/{capture_id}/` and only then acknowledges ownership. The desktop sidebar can retry retained originals after cancellation, failure or queue database loss. Older installations may also have recordings under `data/recordings/`. Preserve those directories during upgrades.
3. A new space is built in a sibling staging folder. Later publications keep model and cover files in `versions/{model_version}/`. The active root manifest is the commit point. Follow its relative paths. Root model shortcuts and the legacy `.bak` are best effort. Version files can share inodes, so treat all assets as immutable. Copy a model before editing it in external software.
4. Time-matched camera centers in `alignment.json` allow a subsequent reconstruction to use the existing coordinate frame. Sparse, nearly linear or inconsistent trajectories trigger a new frame. Pins which cannot be located retain their original position and text. Reposition them from the desktop pin list, or restore the previous version.
5. Keep the entire vault, including subfolders and pending captures, in an independent backup. Preserve the node identity, queue state, pending recordings, pairing configuration and any outstanding cloud lease in the data directory. Stop the Worker before copying or replacing its database. A rescan restores published manifests, not unfinished upload sessions. Missing files, physical disk failure and deleting the vault itself require a separate backup.
6. The phone's exported ZIP contains a single space with its cached model, media, pins and photos. It omits the raw video, synchronization baseline, node prefix and precise location fields. Photos may have embedded metadata. Extract the folder into a vault with no colliding ID.

See [CONTRACTS.md](./CONTRACTS.md) for the JSON and HTTP fields.

A verified sparse reconstruction may be reused from `data/sfm-cache/` only for identical ordered frame contents, tool fingerprint and registration settings. The cache is optional. A missing or damaged entry triggers a new solve. Back up the vault separately.
