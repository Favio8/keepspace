"""Real local Brush integration with synthetic views. --cross-preset also verifies a new solve."""

import math
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/worker"))
from app.config import Settings
from app.engines.base import JobContext
from app.engines.brush_engine import BrushEngine
from app.vault import load_manifest


def main():
    (ROOT / "tmp").mkdir(exist_ok=True)
    run(cross_preset="--cross-preset" in sys.argv)


def run(*, scratch: Path | None = None, cross_preset: bool = False):
    with tempfile.TemporaryDirectory(
        prefix="ks-brush-", dir=scratch or ROOT / "tmp", ignore_cleanup_errors=True
    ) as workspace:
        root = Path(workspace)
        cfg = Settings(
            _env_file=None,
            data_dir=root / "data",
            vault_dir=root / "vault",
            colab_enabled=False,
            reconstruction_engine="brush",
            target_frames=30,
            max_image_edge=640,
            max_splats=100000,
            colmap_max_threads=4,
            brush_iterations=1000,
            ffmpeg_timeout_sec=90,
            colmap_timeout_sec=360,
            brush_timeout_sec=300,
        )
        cfg.resolved_data_dir.mkdir()
        raw = root / "test.mp4"
        rng = np.random.default_rng(18)
        layers = []
        for z, x, y, w, h in [
            (7, 0, 0, 14, 10),
            (5, -1.8, 0.25, 2.6, 2.8),
            (4, 1.25, -0.15, 1.7, 2.4),
            (3, -0.1, -0.8, 1, 1),
        ]:
            W = int(w * 110)
            H = int(h * 110)
            img = Image.new("RGB", (W, H), (175, 125, 90))
            d = ImageDraw.Draw(img)
            for i in range(W * H // 95):
                u, v = rng.integers(0, W), rng.integers(0, H)
                color = tuple(map(int, rng.integers(0, 255, 3)))
                d.rectangle((u, v, u + rng.integers(3, 22), v + rng.integers(3, 20)), fill=color)
            layers.append((z, x, y, w, h, img))
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            "640x448",
            "-r",
            "10",
            "-i",
            "-",
            "-an",
            "-vcodec",
            "libx264",
            "-threads",
            "2",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "13",
            str(raw),
        ]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE) as f:
            for step in range(105):
                a = step / 104 * 2 * math.pi
                cx, cy = math.cos(a) * 0.72, math.sin(a) * 0.42
                img = Image.new("RGB", (640, 448))
                for z, x, y, w, h, tex in layers:
                    ratio = 565 / z
                    resized = tex.resize((round(w * ratio), round(h * ratio)), Image.Resampling.BILINEAR)
                    img.paste(
                        resized,
                        (round(320 + (x - cx - w * 0.5) * ratio), round(224 + (y - cy - h * 0.5) * ratio)),
                    )
                f.stdin.write(img.tobytes())
            f.stdin.close()
            assert f.wait() == 0
        ctx = JobContext(
            job_id="test_local",
            space_id="test_space",
            title="synthetic",
            captured_at="2026-12-24T10:15:00+08:00",
            location=None,
            preset="balanced",
            engine_name="brush",
            extract_audio=False,
            is_reconstruct=False,
            raw_video_path=raw,
            work_dir=root / "data" / "jobs" / "sample",
            vault_dir=cfg.resolved_vault_dir,
            samples_dir=cfg.resolved_samples_dir,
            params=cfg.resolve_preset_params("balanced"),
            settings=cfg,
        )
        try:
            BrushEngine().run(ctx)
            m = load_manifest(cfg.resolved_vault_dir / "test_space")
            assert m.model_sha256 and m.reconstruction.splat_count > 0
            print("real synthetic reconstruction", m.reconstruction)
            from app.schemas import MemoryPin
            from app.vault import atomic_write_manifest

            m.pins = [MemoryPin(id="probe", title="test", position=[0, 0, 0], created_at=ctx.captured_at)]
            atomic_write_manifest(cfg.resolved_vault_dir / "test_space", m)
            second = JobContext(
                job_id="retry_local",
                space_id=ctx.space_id,
                title=ctx.title,
                captured_at=ctx.captured_at,
                location=None,
                preset="balanced",
                engine_name="brush",
                extract_audio=False,
                is_reconstruct=True,
                raw_video_path=cfg.resolved_vault_dir / "test_space" / m.assets.raw_video,
                work_dir=root / "data" / "jobs" / "second",
                vault_dir=cfg.resolved_vault_dir,
                samples_dir=cfg.resolved_samples_dir,
                params=ctx.params,
                settings=cfg,
            )
            BrushEngine().run(second)
            next_model = load_manifest(cfg.resolved_vault_dir / "test_space")
            cache_used = "Reused verified SfM" in second.log_path.read_text(encoding="utf8")
            print(
                "reused",
                cache_used,
                "kept frame",
                next_model.coordinate_frame_id == m.coordinate_frame_id,
                "unplaced",
                next_model.unplaced_pins,
                "model",
                next_model.assets.splat,
            )
            assert (
                cache_used
                and next_model.coordinate_frame_id == m.coordinate_frame_id
                and not next_model.unplaced_pins
                and m.model_version != next_model.model_version
            )
            if cross_preset:
                # The same original, but a different frame grid AND pixel scale.
                # Use a low training budget so this exercises the actual SfM path
                # without turning a local regression check into a production job.
                third = JobContext(
                    job_id="new_solve",
                    space_id=ctx.space_id,
                    title=ctx.title,
                    captured_at=ctx.captured_at,
                    location=None,
                    preset="fast",
                    engine_name="brush",
                    extract_audio=False,
                    is_reconstruct=True,
                    raw_video_path=second.raw_video_path,
                    work_dir=root / "data" / "jobs" / "third",
                    vault_dir=cfg.resolved_vault_dir,
                    samples_dir=cfg.resolved_samples_dir,
                    params=cfg.resolve_preset_params("fast", iterations=1000, max_splats=100000)
                    | {"max_image_edge": 576},
                    settings=cfg,
                )
                BrushEngine().run(third)
                updated = load_manifest(cfg.resolved_vault_dir / "test_space")
                print(
                    "cross-preset reconstruction", updated.reconstruction,
                    "kept frame", updated.coordinate_frame_id == m.coordinate_frame_id,
                    "unplaced", updated.unplaced_pins,
                )
                assert "Reused verified SfM" not in third.log_path.read_text(encoding="utf8")
                assert updated.coordinate_frame_id == m.coordinate_frame_id and not updated.unplaced_pins
                assert updated.pins == m.pins and updated.completed_job_id == third.job_id
                assert updated.model_version not in (m.model_version, next_model.model_version)
                assert updated.model_sha256 and updated.reconstruction.splat_count > 0
        finally:
            print("\n".join(ctx.log_tail()[-9:]))


if __name__ == "__main__":
    main()
