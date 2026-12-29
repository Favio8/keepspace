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

## Recovery boundaries

The upload identity and whole-file digest are recorded in `vault/_receipts/{upload_id}.json` before the reconstruction enters the queue. An interrupted submission keeps its identity. A receipt records an upload, and bytes are verified separately. An interrupted job may still need an explicit local retry.

Removing a space retains its verified recording in `_captures` unless permanent removal is explicitly selected. Retained footage supports a new reconstruction. The deleted notes, photos, model history and other gallery metadata can only be recovered from a separate backup. Permanent removal targets that node's copies. Independent backups and other devices have their own lifetimes.

The Worker rejects nested storage roots and checks ownership before sweeping scratch files. A review entry means the directory was retained. Back it up before deciding whether to move or discard anything. Never place an album in a task, upload or cache directory.

For imported duplicates, stop the Worker and open a terminal under `apps/worker` with its Python environment active. Run `python -m app.repair "<space-directory>"` to inspect one space. Add `--apply` to assign new IDs to repeated occurrences and save the original bytes in a hidden sibling backup. The first occurrence keeps its ID. Other validation failures require separate review.

Mobile SQLite schema 5 journals each document together with its local operations, retains in-flight payloads and remembers explicit evictions. Preserve app data while changes or drafts are pending. ZIP export omits synchronization metadata. A ZIP made from a mobile derivative contains the reduced model. Use the full desktop Vault for long-term backup.
