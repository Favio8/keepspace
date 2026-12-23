"""AC-01: Vault-First zero lock-in recovery and demo scene seeding tests."""

from __future__ import annotations

import shutil
from pathlib import Path


from app.config import REPO_ROOT
from app.main import create_app
from app.schemas import (
    CameraPose,
    MemoryPin,
    ReconstructionMeta,
    SpaceAssets,
    SpaceLocation,
    SpaceManifest,
)
from app.vault import atomic_write_manifest, generate_warm_cover
from tests.conftest import auth_headers, make_settings, worker_client


def _seed_space(
    vault_dir: Path,
    space_id: str,
    title: str,
    captured_at: str,
    location_name: str,
    pin_title: str,
) -> None:
    space_dir = vault_dir / space_id
    space_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO_ROOT / "samples" / "demo_scene" / "scene.ply", space_dir / "scene.ply")
    generate_warm_cover(space_dir / "cover.jpg", width=320, height=400)
    manifest = SpaceManifest(
        schema_version="1.0",
        id=space_id,
        title=title,
        captured_at=captured_at,
        location=SpaceLocation(name=location_name, lat=31.23, lng=121.47),
        assets=SpaceAssets(
            splat="scene.ply",
            ambient_audio=None,
            cover="cover.jpg",
            raw_video=None,
        ),
        reconstruction=ReconstructionMeta(
            engine="mock",
            preset="balanced",
            frames_used=80,
            splat_count=9750,
            psnr=None,
            duration_sec=0.5,
            created_at=captured_at,
        ),
        initial_camera=CameraPose(
            position=[1.8, 1.6, 2.8],
            target=[0.0, 0.7, 0.0],
            up=[0.0, 1.0, 0.0],
            fov=50.0,
        ),
        pins=[
            MemoryPin(
                id=f"pin_{space_id}",
                position=[0.1, 0.8, -0.5],
                title=pin_title,
                note=f"Memory saved in {title}",
                photos=[],
                created_at=captured_at,
            )
        ],
    )
    atomic_write_manifest(space_dir, manifest)


def test_vault_recovery_after_deleting_sqlite_db(tmp_path: Path) -> None:
    """AC-01: Deleting keepspace.db and restarting preserves all 3 spaces, covers, and pins."""
    cfg = make_settings(tmp_path, seed_demo_scene=False)
    vault_dir = cfg.resolved_vault_dir

    _seed_space(vault_dir, "2024-06_lab-desk_111111", "Lab Workstation", "2024-06-10T10:00:00+08:00", "AI Lab 305", "Dual Monitors")
    _seed_space(vault_dir, "2026-12_dorm-402_222222", "Dorm Room 402", "2026-12-23T14:30:00+08:00", "East Dorm 402", "Thesis Desk")
    _seed_space(vault_dir, "2025-10_kyoto-alley_333333", "Kyoto Alley", "2025-10-02T17:15:00+08:00", "Gion Street", "Wooden Lantern")

    # Ignored helper/hidden directories must never break scanning
    (vault_dir / "_tmp_staging").mkdir(parents=True, exist_ok=True)
    (vault_dir / "_tmp_staging" / "manifest.json").write_text("{bad json", encoding="utf-8")
    (vault_dir / ".hidden_cache").mkdir(parents=True, exist_ok=True)

    headers = auth_headers()

    # Boot #1
    with worker_client(create_app(cfg)) as client:
        res = client.get("/api/spaces", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["total"] == 3
        assert [s["id"] for s in body["spaces"]] == [
            "2026-12_dorm-402_222222",
            "2025-10_kyoto-alley_333333",
            "2024-06_lab-desk_111111",
        ]
        assert cfg.db_path.is_file()

    # Delete SQLite DB completely!
    cfg.db_path.unlink()
    assert not cfg.db_path.exists()

    # Boot #2: DB auto-recreates and all 3 spaces + pins + covers return intact
    with worker_client(create_app(cfg)) as client:
        assert cfg.db_path.is_file()
        res = client.get("/api/spaces", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["total"] == 3
        for item in body["spaces"]:
            assert item["pin_count"] == 1
            assert item["cover_url"] == f"/vault/{item['id']}/cover.jpg"
            cover_res = client.get(item["cover_url"])
            assert cover_res.status_code == 200
            assert cover_res.headers["content-type"].startswith("image/jpeg")

        # Verify query search against title & location
        q_res = client.get("/api/spaces", params={"q": "gion"}, headers=headers)
        assert q_res.status_code == 200
        assert [s["id"] for s in q_res.json()["spaces"]] == ["2025-10_kyoto-alley_333333"]

        # Verify detail still has full pin payload
        detail = client.get("/api/spaces/2026-12_dorm-402_222222", headers=headers).json()
        assert len(detail["pins"]) == 1
        assert detail["pins"][0]["title"] == "Thesis Desk"


def test_seed_demo_scene_when_vault_empty(tmp_path: Path) -> None:
    """When SEED_DEMO_SCENE=true and vault is empty, demo_scene is auto-seeded with cover."""
    cfg = make_settings(tmp_path, seed_demo_scene=True)
    with worker_client(create_app(cfg)) as client:
        res = client.get("/api/spaces", headers=auth_headers())
        assert res.status_code == 200
        spaces = res.json()["spaces"]
        assert len(spaces) == 1
        demo = spaces[0]
        assert demo["id"] == "demo_scene"
        assert demo["cover_url"] == "/vault/demo_scene/cover.jpg"
        assert demo["splat_url"] == "/vault/demo_scene/scene.ply"
        assert demo["pin_count"] == 2

        ply_res = client.get(demo["splat_url"])
        assert ply_res.status_code == 200
        assert ply_res.content.startswith(b"ply\n")
