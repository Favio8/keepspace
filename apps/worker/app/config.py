"""Application configuration powered by pydantic-settings."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

WORKER_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = WORKER_ROOT.parent.parent

EngineName = Literal["mock", "brush", "gsplat"]
PresetName = Literal["fast", "balanced", "high", "custom"]


def _resolve_worker_path(raw: str | Path) -> Path:
    return (WORKER_ROOT / raw).resolve()


def _standalone_root() -> Path | None:
    directory = os.getenv("KEEPSPACE_USER_DATA_DIR")
    if os.getenv("KEEPSPACE_STANDALONE") == "1" and directory:
        return Path(directory).expanduser().resolve()
    return None


class Settings(BaseSettings):
    """Runtime settings read from repo-root .env, apps/worker/.env, and env vars."""

    _standalone: bool = False

    model_config = SettingsConfigDict(
        env_file=(str(REPO_ROOT / ".env"), str(WORKER_ROOT / ".env")),
        env_file_encoding="utf-8-sig",
        extra="ignore",
        case_sensitive=False,
    )

    def __init__(self, **values):
        root = _standalone_root()
        if root is not None:
            root.mkdir(parents=True, exist_ok=True)
            values.setdefault("_env_file", root / ".env")
        super().__init__(**values)
        self._standalone = root is not None
        if os.getenv("KEEPSPACE_STANDALONE") != "1":
            self.keepspace_demo_dir = None
        if root is not None:
            # A source-tree template must never redirect an installed album into the bundle.
            for field, default in (("data_dir", "data"), ("vault_dir", "vault")):
                value = getattr(self, field)
                if field not in self.model_fields_set or value == Path("../../vault"):
                    value = Path(default)
                if not value.is_absolute():
                    value = (root / value).resolve()
                    if not value.is_relative_to(root.resolve()):
                        raise ValueError(f"{field} must stay under the user folder or be an absolute path")
                if value.resolve().is_relative_to(WORKER_ROOT.parent.resolve()):
                    raise ValueError(f"{field} cannot be inside the installed runtime")
                setattr(self, field, value)

    # Storage & static directories
    keepspace_demo_dir: Path | None = None
    vault_dir: Path = Field(default=Path("../../vault"))
    data_dir: Path = Field(default=Path("./data"))
    samples_dir: Path = Field(default=Path("../../samples"))
    viewer_dist_dir: Path = Field(default=Path("../../packages/viewer/dist"))

    # Network & server
    host: str = Field(default="0.0.0.0")
    port: int = Field(default=8787, ge=1, le=65535)
    node_name: str | None = Field(default=None)
    advertised_host: str = ""
    advertised_port: int | None = Field(default=None, ge=1, le=65535)

    # Security & pairing
    require_auth: bool = Field(default=True)
    require_vault_auth: bool = True
    pairing_token: str | None = Field(default=None)

    # Comma-separated exact TCP peer addresses, empty by default.
    trusted_proxies: str = ""

    # Remote access and Windows power management
    cloudflared_path: str = "cloudflared"
    cloudflare_tunnel_token: str | None = Field(default=None, repr=False)
    remote_public_url: str | None = None
    auto_start_tunnel: bool = False
    keep_awake: bool = True

    # Demo seeding
    seed_demo_scene: bool = Field(default=True)

    # Reconstruction engine & external binaries
    reconstruction_engine: EngineName = Field(default="mock")
    ffmpeg_path: str = Field(default="ffmpeg")
    colmap_path: str = Field(default="colmap")
    brush_path: str = Field(default="brush")

    ffmpeg_timeout_sec: int = Field(default=300, gt=0)
    colmap_timeout_sec: int = Field(default=1800, gt=0)
    brush_timeout_sec: int = Field(default=7200, gt=0)

    colab_enabled: bool = False
    colab_gpu: Literal["T4", "L4", "G4", "A100", "H100"] = "A100"
    colab_wsl_distro: str = ""
    colab_timeout_sec: int = Field(default=1800, gt=0)
    colab_stall_timeout_sec: int = Field(default=300, gt=0)

    # Intel iGPU-friendly balanced defaults (PRD Section 3.3 & 5.4)
    default_preset: PresetName = Field(default="balanced")
    target_frames: int = Field(default=80, ge=30, le=200)
    max_image_edge: int = Field(default=1280, ge=320, le=4096)
    max_splats: int = Field(default=500_000, ge=100_000, le=1_500_000)
    brush_iterations: int = Field(default=7_000, ge=1_000, le=50_000)
    colmap_max_threads: int = Field(default=0, ge=0, le=64)
    sh_degree: int = Field(default=1, ge=0, le=3)
    progressive_preview: bool = Field(default=True)

    # Quality gate thresholds
    min_sharp_frames: int = Field(default=20, ge=1, le=200)
    blur_variance_threshold: float = Field(default=45.0, ge=0.0)
    sfm_allow_partial: bool = True
    sfm_cache_max_bytes: int = Field(default=4 * 1024**3, ge=0)
    sfm_min_registration_ratio: float = Field(default=0.60, ge=0.0, le=1.0)

    # Execution & mock timing
    mock_stage_delay_sec: float = Field(default=0.08, ge=0.0, le=10.0)
    upload_ttl_hours: int = Field(default=24, ge=1, le=168)
    print_qr_on_startup: bool = Field(default=True)

    @property
    def resolved_colmap_threads(self) -> int:
        return self.colmap_max_threads or max(4, min((os.cpu_count() or 4) - 2, 12))

    @property
    def resolved_vault_dir(self) -> Path:
        return _resolve_worker_path(self.vault_dir)

    @property
    def standalone(self) -> bool:
        return self._standalone

    @property
    def resolved_data_dir(self) -> Path:
        return _resolve_worker_path(self.data_dir)

    @property
    def resolved_samples_dir(self) -> Path:
        return _resolve_worker_path(self.samples_dir)

    @property
    def resolved_viewer_dist_dir(self) -> Path:
        return _resolve_worker_path(self.viewer_dist_dir)

    @property
    def db_path(self) -> Path:
        return self.resolved_data_dir / "keepspace.db"

    def check_engine_choice(self, engine: str | None) -> None:
        from app.errors import KeepSpaceError
        if (engine or self.reconstruction_engine) == "gsplat" and (not self.colab_enabled or engine != "gsplat"):
            raise KeepSpaceError("ERR_ENGINE_CHOICE", "请先启用 Colab 并明确选择云端训练，或改用本地引擎", 409)

    def preflight_engine(self, engine: str | None) -> None:
        """Reject unavailable tools before accepting an upload or a new reconstruction request."""
        from app.errors import KeepSpaceError
        from app.media import resolve_binary

        self.check_engine_choice(engine)
        selected = engine or self.reconstruction_engine
        if selected == "mock":
            return
        if selected not in ("brush", "gsplat"):
            raise KeepSpaceError("ERR_ENGINE_CHOICE", "请选择可用的重建引擎", 409)
        tools = {"ffmpeg": self.ffmpeg_path, "colmap": self.colmap_path}
        if selected == "brush":
            tools["brush"] = self.brush_path
        missing = [name for name, binary in tools.items() if not resolve_binary(binary)]
        if not missing and selected == "gsplat":
            from app.engines.base import EngineError
            from app.engines.colab_engine import check_colab_leases, colab_available

            if not colab_available(self.colab_wsl_distro):
                missing.append("Colab CLI (WSL)")
            else:
                try:
                    check_colab_leases(self)
                except EngineError as exc:
                    raise KeepSpaceError("ERR_ENGINE_CHOICE", exc.message, 409) from exc
        if missing:
            raise KeepSpaceError(
                "ERR_ENGINE_BINARY_MISSING", f"请先在电脑上安装或配置 {'、'.join(missing)}，再提交重建",
                409, {"engine": selected, "missing": missing},
            )

    def resolve_preset_params(
        self,
        preset: str | None = None,
        *,
        engine: str | None = None,
        target_frames: int | None = None,
        max_splats: int | None = None,
        iterations: int | None = None,
    ) -> dict[str, int]:
        """Resolve concrete reconstruction hyperparameters for a preset."""
        chosen = (preset or self.default_preset).lower()
        presets: dict[str, dict[str, int]] = {
            "fast": {
                "target_frames": 45,
                "max_image_edge": 960,
                "max_splats": 250_000,
                "iterations": 3_500,
                "sh_degree": 0,
            },
            "balanced": {
                "target_frames": self.target_frames,
                "max_image_edge": self.max_image_edge,
                "max_splats": self.max_splats,
                "iterations": self.brush_iterations,
                "sh_degree": self.sh_degree,
            },
            "high": {
                "target_frames": 120,
                "max_image_edge": 1600,
                "max_splats": 800_000,
                "iterations": 12_000,
                "sh_degree": 3,
            },
            "custom": {
                "target_frames": self.target_frames,
                "max_image_edge": self.max_image_edge,
                "max_splats": self.max_splats,
                "iterations": self.brush_iterations,
                "sh_degree": self.sh_degree,
            },
        }
        if (engine or self.reconstruction_engine) == "gsplat":
            keys = ("target_frames", "max_image_edge", "max_splats", "iterations", "sh_degree")
            budgets = {
                "fast": (60, 1280, 350_000, 5_000, 2),
                "balanced": (100, 1600, 600_000, 10_000, 3),
                "high": (150, 1920, 1_000_000, 18_000, 3),
            }
            if chosen == "custom":
                params = dict(zip(keys, budgets["balanced"], strict=True))
                field_map = {
                    "target_frames": "target_frames",
                    "max_image_edge": "max_image_edge",
                    "max_splats": "max_splats",
                    "iterations": "brush_iterations",
                    "sh_degree": "sh_degree",
                }
                for param_key, field_name in field_map.items():
                    if field_name in self.model_fields_set:
                        params[param_key] = getattr(self, field_name)
            else:
                params = dict(zip(keys, budgets.get(chosen, budgets["balanced"]), strict=True))
        else:
            params = dict(presets.get(chosen, presets["balanced"]))
        if target_frames is not None:
            params["target_frames"] = max(30, min(200, target_frames))
        if max_splats is not None:
            params["max_splats"] = max(100_000, min(1_500_000, max_splats))
        if iterations is not None:
            params["iterations"] = max(1_000, min(50_000, iterations))
        return params
