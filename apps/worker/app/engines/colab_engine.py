"""Local FFmpeg/COLMAP and Vault publication around one leased Colab GPU."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import logging
import math
import re
import shutil
import subprocess
import threading
import time
import zipfile
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PureWindowsPath

import numpy as np
from PIL import Image, UnidentifiedImageError

from app.config import Settings
from app.engines.base import (
    EngineError, FrameExtractionResult, JobCancelledError, JobContext, PoseEstimationResult, TrainingResult,
)
from app.engines.brush_engine import BrushEngine
from app.engines.filters import count_ply_vertices
from app.storage import storage_lock
from app.vault import atomic_write_bytes

logger = logging.getLogger(__name__)
_SESSION = re.compile(r"ks-[a-zA-Z0-9_-]{1,10}")
_TIMEOUT = re.compile(r"timeout|timed out|time budget", re.I)
_TRANSIENT = re.compile(r"ssl|eof|connection|reset|timeout|timed out|time budget|websocket", re.I)
_CACHE = re.compile(r"gsplat_cuda_py\d{2,3}_cu\d{2,3}_(sm\d{2,3})\.so\.gz")
_LAUNCH = """import subprocess, sys
with open("/content/train.log", "ab", buffering=0) as log:
    process = subprocess.Popen(
        [sys.executable, "-u", "/content/remote_gsplat_train.py", "--supervise"],
        cwd="/content", stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
        start_new_session=True, close_fds=True,
    )
    print("KeepSpace supervisor", process.pid)
"""
_QUOTA = re.compile(
    r"\b(?:400|503)\b|quota|allocation refused|rejected accelerator|temporarily unavailable",
    re.I,
)
_FAILED = "ERR_RECONSTRUCTION_FAILED"
_CHUNK = 1_500_000  # 1.5 MB raw -> 2.0 MB base64 JSON (fast & immune to 30s proxy write timeout).


def wsl_path(path: Path | str) -> str:
    win = PureWindowsPath(path)
    if win.is_absolute() and re.fullmatch("[A-Za-z]:", win.drive):
        return f"/mnt/{win.drive[0].lower()}/{win.as_posix()[3:]}"
    if str(path).startswith("/"):
        return str(path)
    raise ValueError(f"Expected an absolute local drive path: {path}")


def _command(distro: str, *args: str) -> list[str]:
    # Login PATH includes pipx/uv's ~/.local/bin and mirrored WSL proxy. Never interpolate user paths into shell code.
    prefix = ["wsl.exe", *(["-d", distro] if distro else []), "-e", "bash", "-lc"]
    return [*prefix, 'export PATH="$HOME/.local/bin:$PATH"; export PYTHONUNBUFFERED=1; exec colab "$@"', "colab", *args]


class _ColabProbe:
    """Coalesce concurrent WSL probes and support stale-while-revalidate refresh."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, bool]] = {}
        self._refreshing: set[str] = set()

    def cache_clear(self) -> None:
        with self._lock:
            self._cache.clear()
            self._refreshing.clear()

    @staticmethod
    def _run_probe(distro: str) -> bool:
        try:
            result = subprocess.run(_command(distro, "version"), capture_output=True, timeout=8)
            return result.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    def _store(self, distro: str, available: bool) -> None:
        with self._lock:
            if len(self._cache) >= 8 and distro not in self._cache:
                self._cache.pop(next(iter(self._cache)))
            self._cache[distro] = (time.monotonic() + (60 if available else 15), available)
            self._refreshing.discard(distro)

    def _refresh_background(self, distro: str) -> None:
        available = False
        try:
            available = self._run_probe(distro)
        finally:
            self._store(distro, available)

    def get_cached(self, distro: str) -> bool:
        """Stale-while-revalidate lookup for latency-sensitive endpoints like /api/pairing/info."""
        with self._lock:
            cached = self._cache.get(distro)
            if cached is not None:
                if time.monotonic() < cached[0]:
                    return cached[1]
                if distro not in self._refreshing:
                    self._refreshing.add(distro)
                    threading.Thread(
                        target=self._refresh_background,
                        args=(distro,),
                        name="colab-probe",
                        daemon=True,
                    ).start()
                return cached[1]
        return self(distro)

    def __call__(self, distro: str) -> bool:
        with self._lock:
            cached = self._cache.get(distro)
            if cached and time.monotonic() < cached[0]:
                return cached[1]
            available = self._run_probe(distro)
            if len(self._cache) >= 8 and distro not in self._cache:
                self._cache.pop(next(iter(self._cache)))
            self._cache[distro] = (time.monotonic() + (60 if available else 15), available)
            return available


colab_available = _ColabProbe()


def _leases(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not all(
        _SESSION.fullmatch(name) and isinstance(distro, str) for name, distro in data.items()
    ):
        raise ValueError("Invalid Colab lease file")
    return data


def _update_lease(path: Path, name: str, distro: str | None) -> None:
    with storage_lock(path):
        leases = _leases(path)
        if distro is not None:
            if leases:
                raise EngineError(_FAILED, "Unresolved Colab lease. Check colab sessions and restart the Worker.")
            if not _SESSION.fullmatch(name):
                raise EngineError(_FAILED, "Cannot reserve Colab session name")
            leases[name] = distro
        else:
            leases.pop(name, None)
        atomic_write_bytes(path, json.dumps(leases, sort_keys=True).encode())


def _confirmed_absent(name: str, output: str) -> bool:
    lines = output.strip().splitlines()
    if lines == ["[colab] No active sessions found on server."]:
        return True
    # An unknown [?] assignment may be an interrupted allocation with lost
    # CLI metadata. Never stop it or claim successful cleanup.
    for line in lines:
        session = re.match(r"^\[([^]]+)\] \S+ \| Hardware:", line)
        if not session or session[1] in ("?", name):
            return False
    return bool(lines)


def _check_allocation_timeout(name: str, distro: str) -> None:
    """A timed-out CLI may already have created a billable VM without local metadata."""
    try:
        listing = subprocess.run(
            _command(distro, "sessions"), capture_output=True, timeout=15,
            encoding="utf-8", errors="replace", check=False,
        )
        if listing.returncode == 0 and _confirmed_absent(name, listing.stdout):
            return
    except (OSError, subprocess.SubprocessError):
        logger.warning("Unable to inspect Colab sessions after allocation timeout")
    raise EngineError(
        _FAILED, "Colab allocation timed out and a paid session may still exist. "
        "GPU fallback cancelled. Run 'colab sessions' in WSL and check for an untracked [?] "
        "or active session. Stop it in Colab before retrying.",
    )


def _stop(path: Path, name: str, distro: str) -> bool:
    """Cleanup deliberately bypasses the cancelled JobContext and expired job timer."""
    deadline = time.monotonic() + 22.0

    def run(*args: str) -> subprocess.CompletedProcess:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(args, 0)
        return subprocess.run(
            _command(distro, *args), capture_output=True, timeout=min(remaining, 7.0),
            encoding="utf-8", errors="replace", check=False,
        )

    for attempt in range(3):
        try:
            # Idempotent recovery: a crash after stop but before lease removal
            # means the CLI will return "not found". Verify with the server.
            run("stop", "-s", name)
            listing = run("sessions")
            if listing.returncode == 0 and _confirmed_absent(name, listing.stdout):
                _update_lease(path, name, None)
                return True
        except (OSError, ValueError, subprocess.SubprocessError):
            logger.exception("Colab cleanup error for %s", name)
        if attempt < 2:
            time.sleep(max(0, min(1 + attempt, deadline - time.monotonic())))
    logger.error("Could not confirm termination of %s. Retaining lease for recovery.", name)
    return False


def recover_colab_leases(settings: Settings) -> None:
    path = settings.resolved_data_dir / "colab_leases.json"
    try:
        leases = _leases(path)
    except (OSError, ValueError):
        logger.exception("Unable to read Colab leases. Preserving %s", path)
        return
    for name, distro in leases.items():
        _stop(path, name, distro)


def _dataset(ctx: JobContext, frames: FrameExtractionResult, poses: PoseEstimationResult) -> Path:
    root = ctx.work_dir.resolve() / "undistorted"
    if poses.dataset_dir.resolve() != root or poses.alignment is None or not poses.alignment.cameras:
        raise EngineError(_FAILED, "gsplat requires a valid undistorted COLMAP model")
    names = {f.name for f in frames.selected_frames}
    files = [Path("sparse/0") / f"{part}.bin" for part in ("cameras", "images", "points3D")]
    for camera in poses.alignment.cameras:
        if camera.name not in names or not re.fullmatch(r"frame_\d+\.jpg", camera.name):
            raise EngineError(_FAILED, "Unexpected registered image name")
        files.append(Path("images") / camera.name)
    archive = ctx.work_dir / "dataset.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as output:
        for relative in files:
            ctx.check_cancelled()
            source = root / relative
            if source.resolve() != source or not source.is_file():
                raise EngineError(_FAILED, f"Missing or redirected dataset file: {relative}")
            if source.suffix.lower() in {".jpg", ".jpeg"} and source.stat().st_size > 160_000:
                try:
                    with Image.open(source) as img:
                        buf = io.BytesIO()
                        img.convert("RGB").save(buf, format="JPEG", quality=88, optimize=True)
                    raw_jpg = buf.getvalue()
                    if len(raw_jpg) < source.stat().st_size:
                        output.writestr(relative.as_posix(), raw_jpg, compress_type=zipfile.ZIP_STORED)
                        continue
                except (OSError, UnidentifiedImageError):
                    pass
            compress = zipfile.ZIP_STORED if source.suffix.lower() in {".jpg", ".jpeg"} else zipfile.ZIP_DEFLATED
            output.write(source, relative.as_posix(), compress_type=compress)
    ctx.log(f"Packaged dataset.zip ({archive.stat().st_size / (1024 * 1024):.1f} MiB)")
    return archive


def _write_ply_from_npz(npz_path: Path, ply_path: Path) -> None:
    """Reconstruct standard binary INRIA PLY locally from compact float16/int8 NPZ transfer."""
    with np.load(npz_path) as data:
        means = data["means"].astype(np.float32, copy=False)
        sh0 = data["sh0"].astype(np.float32, copy=False)
        opacities = data["opacities"].astype(np.float32, copy=False)
        scales = data["scales"].astype(np.float32, copy=False)
        quats = data["quats"].astype(np.float32, copy=False)
        shn_q = data["shN_q"]
        shn_scale = float(data["shN_scale"])
        shn = (shn_q.astype(np.float32) * shn_scale) if shn_q.size else np.zeros((len(means), 0, 3), dtype=np.float32)
    n = len(means)
    rest = shn.transpose(0, 2, 1).reshape(n, -1)
    fields = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2"]
    fields += [f"f_rest_{i}" for i in range(rest.shape[1])]
    fields += ["opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
    header = ["ply", "format binary_little_endian 1.0", f"element vertex {n}"]
    header.extend(f"property float {name}" for name in fields)
    with ply_path.open("wb") as f:
        f.write(("\n".join(header) + "\nend_header\n").encode("ascii"))
        for start in range(0, n, 65536):
            s = slice(start, start + 65536)
            xyz = means[s]
            rows = np.column_stack((
                xyz, np.zeros_like(xyz), sh0[s], rest[s],
                opacities[s], scales[s], quats[s],
            ))
            rows.astype("<f4", copy=False).tofile(f)


_GPU_SM = {"T4": "sm75", "L4": "sm89", "A100": "sm80", "H100": "sm90", "G4": "sm89"}


def _poll_training(ctx: JobContext, fetch: Callable[[], Path], deadline: float) -> float | None:
    first_step_time: float | None = None
    first_step_num = 0
    failures = last_step = 0
    last_phase: str | None = None
    while True:
        ctx.check_cancelled()
        if time.monotonic() >= deadline:
            raise EngineError(_FAILED, "Colab job timed out")
        try:
            status = json.loads(fetch().read_text(encoding="utf-8"))
            if not isinstance(status, dict) or status.get("state") not in ("running", "done", "failed"):
                raise ValueError("Invalid Colab status")
            step, total = int(status.get("step", 0)), int(status.get("total", 0))
            phase = status.get("phase")
            if step == 0 and isinstance(phase, str) and phase and phase != last_phase:
                ctx.log(f"Colab setup phase: {phase}")
                last_phase = phase
            if step > last_step and step <= total and status.get("loss") is not None:
                ctx.log(f"STEP {step}/{total} splats={int(status['splats'])} "
                        f"loss={float(status['loss']):.6f} psnr={float(status['psnr']):.3f}")
                raw_elapsed = status.get("train_elapsed")
                eta: int | None
                if isinstance(raw_elapsed, (int, float)) and math.isfinite(raw_elapsed) and raw_elapsed > 0:
                    eta = max(1, round(float(raw_elapsed) * (total - step) / step))
                else:
                    now = time.monotonic()
                    if first_step_time is None:
                        first_step_time = now
                        first_step_num = step
                        eta = None
                    else:
                        step_delta = max(1, step - first_step_num)
                        eta = max(1, round(max(0.1, now - first_step_time) * (total - step) / step_delta))
                ctx.report_stage("TRAINING", 5 + 90 * step / total, eta)
                last_step = step
        except (EngineError, OSError, EOFError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError) as exc:
            failures += 1
            if failures > 5:
                raise EngineError(_FAILED, f"Colab status unavailable after {failures} polls: {exc}") from exc
            ctx.log(f"WARNING: Colab status poll interrupted ({failures}/5), retrying: {exc}")
        else:
            failures = 0
            if status["state"] == "failed":
                raise EngineError(_FAILED, f"Colab training failed: {status.get('error')}")
            if status["state"] == "done":
                score = status.get("eval_psnr")
                if score is not None:
                    ctx.log(f"EVAL_PSNR={score}")
                return score
        ctx.sleep_cancellable(min(7., max(0., deadline - time.monotonic())))


def _save_cuda_cache(ctx: JobContext, metrics: dict, download: Callable[[str], Path]) -> None:
    name = metrics.get("cuda_cache_name")
    if not name:
        return
    try:
        parts = int(metrics["cuda_cache_parts"])
        if not _CACHE.fullmatch(name) or not 1 <= parts <= 64:
            raise ValueError("Invalid CUDA cache metadata")
        data = bytearray()
        for i in range(parts):
            piece = download(f"new_cuda_cache.so.gz.{i:04d}")
            if not 0 < piece.stat().st_size <= 1_500_000:
                raise ValueError("Invalid CUDA cache chunk size")
            data.extend(piece.read_bytes())
            piece.unlink()
        digest = metrics.get("cuda_cache_sha256")
        if digest and hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("CUDA cache checksum mismatch")
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as archive:
            size = 0
            while chunk := archive.read(1024 * 1024):
                size += len(chunk)
                if size > 512 * 1024 * 1024:
                    raise ValueError("Oversized CUDA cache")
            if not size:
                raise ValueError("Empty CUDA cache")
        atomic_write_bytes(ctx.settings.resolved_data_dir / "colab_cache" / name, bytes(data))
        ctx.log(f"Saved compiled CUDA kernel {name}")
    except JobCancelledError:
        raise
    except Exception as exc:
        ctx.log(f"WARNING: Skipping optional CUDA cache download: {exc}")


def _split_for_upload(path: Path) -> list[tuple[Path, bool]]:
    """Return list of (local_file, should_unlink) chunks for parallel upload."""
    if path.stat().st_size <= _CHUNK:
        return [(path, False)]
    pieces: list[tuple[Path, bool]] = []
    with path.open("rb") as src:
        index = 0
        while part := src.read(_CHUNK):
            piece = Path(f"{path}.{index:04d}")
            piece.write_bytes(part)
            pieces.append((piece, True))
            index += 1
    return pieces


class ColabEngine(BrushEngine):
    """Share the local stages with Brush, replacing only its trainer and preflight."""

    name = "gsplat"
    antialiased = True

    def _check_trainer(self, ctx: JobContext) -> None:
        if not ctx.settings.colab_enabled or not colab_available(ctx.settings.colab_wsl_distro):
            raise EngineError("ERR_ENGINE_BINARY_MISSING", "Enable Colab and install its CLI in WSL")

    def train_splats(
        self, ctx: JobContext, frames: FrameExtractionResult, poses: PoseEstimationResult,
    ) -> TrainingResult:
        cfg = ctx.settings
        if not cfg.colab_enabled:
            raise EngineError("ERR_ENGINE_BINARY_MISSING", "Colab is disabled")
        ctx.report_stage("TRAINING", 0.)
        dataset = _dataset(ctx, frames, poses)
        script = Path(__file__).with_name("remote_gsplat_train.py")
        launcher = ctx.work_dir / "launch.py"
        launcher.write_text(_LAUNCH, encoding="utf-8")
        params = cfg.resolve_preset_params(ctx.preset, engine=self.name) | ctx.params
        name = f"ks-{ctx.job_id[-10:]}"
        path = cfg.resolved_data_dir / "colab_leases.json"
        distro = cfg.colab_wsl_distro
        deadline = time.monotonic() + cfg.colab_timeout_sec

        def command(action: str, *args: str, attempt_timeout: float | None = None) -> bool:
            quota = False
            tail: list[str] = []

            def line(text: str) -> None:
                nonlocal quota
                stripped = text.strip()
                if stripped:
                    tail.append(stripped)
                    if len(tail) > 5:
                        tail.pop(0)
                if action == "new" and _QUOTA.search(text):
                    quota = True

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise EngineError(_FAILED, "Colab job timed out")
            limit = min(remaining, attempt_timeout) if attempt_timeout is not None else remaining
            if action != "download" or args[0] != "content/status.json":
                ctx.log(f"Colab {action} ({name})")
            rc = ctx.run_subprocess(
                _command(distro, action, "-s", name, *args),
                timeout=limit, on_line=line, log_output=False,
            )
            if rc and not quota:
                detail = f" ({tail[-1][:200]})" if tail else ""
                raise EngineError(_FAILED, f"Colab {action} failed (exit {rc}){detail}. Check WSL Colab CLI logs.")
            return rc == 0

        def transfer(
            action: str, *args: str, attempt_timeout: float = 90., abort: threading.Event | None = None
        ) -> None:
            for attempt in range(3):
                if abort is not None and abort.is_set():
                    raise EngineError(_FAILED, f"Colab {action} aborted")
                try:
                    command(action, *args, attempt_timeout=attempt_timeout)
                    return
                except (EngineError, OSError, EOFError, subprocess.TimeoutExpired):
                    if attempt == 2 or time.monotonic() >= deadline or (abort is not None and abort.is_set()):
                        raise
                    ctx.check_cancelled()
                    ctx.log(f"Retrying Colab {action} (attempt {attempt + 2}/3)")
                    ctx.sleep_cancellable(2 * (attempt + 1))

        def download(filename: str, *, abort: threading.Event | None = None) -> Path:
            dest = ctx.work_dir / filename
            transfer("download", "content/" + filename, wsl_path(dest), abort=abort)
            return dest

        def fetch_once(filename: str) -> Path:
            dest = ctx.work_dir / filename
            dest.unlink(missing_ok=True)
            command("download", "content/" + filename, wsl_path(dest), attempt_timeout=20.)
            return dest

        ctx.check_cancelled()
        _update_lease(path, name, distro)
        try:
            gpus = [cfg.colab_gpu]
            if cfg.colab_gpu not in ("L4", "T4"):
                gpus.append("L4")
            if cfg.colab_gpu != "T4":
                gpus.append("T4")
            allocated_gpu = ""
            for gpu in gpus:
                last = gpu == gpus[-1]
                for attempt in range(3):
                    try:
                        if command("new", "--gpu", gpu, attempt_timeout=None if last else 45.):
                            allocated_gpu = gpu
                            ctx.log(f"Allocated {gpu}")
                            break
                        ctx.log(f"Colab refused {gpu} quota")
                        break
                    except (EngineError, TimeoutError, subprocess.TimeoutExpired) as exc:
                        timed_out = isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)) or _TIMEOUT.search(str(exc))
                        if timed_out or _QUOTA.search(str(exc)):
                            if last:
                                raise
                            if timed_out:
                                _check_allocation_timeout(name, distro)
                            ctx.log(f"Colab {gpu} allocation failed: {exc}")
                            break
                        if attempt == 2 or not _TRANSIENT.search(str(exc)):
                            raise
                        ctx.check_cancelled()
                        ctx.log(f"Retrying Colab new --gpu {gpu} after transient error (attempt {attempt + 2}/3)")
                        ctx.sleep_cancellable(2 * (attempt + 1))
                if allocated_gpu:
                    break
                if not last:
                    # Keep the lease until the final verified shutdown.
                    try:
                        command("stop", attempt_timeout=8.)
                    except (EngineError, OSError, subprocess.TimeoutExpired) as exc:
                        ctx.log(f"WARNING: Quick Colab cleanup for {gpu} failed: {exc}")
            else:
                raise EngineError(_FAILED, "No requested Colab GPU available")

            def upload_parts(source: Path, *, cache: bool = False) -> None:
                pieces = _split_for_upload(source)
                abort = threading.Event()

                def _upload_one(piece: Path) -> None:
                    if abort.is_set():
                        return
                    try:
                        transfer(
                            "upload", wsl_path(piece), "content/" + piece.name,
                            attempt_timeout=25. if cache else 90., abort=abort,
                        )
                    except BaseException:
                        abort.set()
                        raise

                pool = ThreadPoolExecutor(max_workers=min(4, len(pieces)))
                try:
                    futures = [pool.submit(_upload_one, piece) for piece, _ in pieces]
                    for future in futures:
                        future.result()
                except BaseException:
                    abort.set()
                    raise
                finally:
                    pool.shutdown(wait=True, cancel_futures=True)
                    for piece, temporary in pieces:
                        if temporary:
                            piece.unlink(missing_ok=True)

            upload_parts(dataset)
            cache_name = ""
            sm_tag = _GPU_SM.get(allocated_gpu.upper())
            cache_dir = cfg.resolved_data_dir.resolve() / "colab_cache"
            if sm_tag and cache_dir.is_dir():
                try:
                    matches = [p for p in cache_dir.glob(f"gsplat_cuda_*_{sm_tag}.so.gz")
                               if _CACHE.fullmatch(p.name) and p.is_file() and p.resolve() == p.absolute()]
                    if matches:
                        cache_file = max(matches, key=lambda p: p.stat().st_mtime_ns)
                        ctx.log(f"Uploading cached CUDA kernel {cache_file.name}")
                        # Do not share temporary chunks between concurrent jobs.
                        source = ctx.work_dir / "gsplat_cache.so.gz"
                        shutil.copyfile(cache_file, source)
                        upload_parts(source, cache=True)
                        cache_name = cache_file.name
                except (EngineError, OSError, subprocess.TimeoutExpired) as exc:
                    ctx.log(f"WARNING: Skipping optional CUDA cache upload: {exc}")
            transfer("upload", wsl_path(script), "content/" + script.name)
            exec_args = [
                "-f", wsl_path(launcher), "--timeout", "30",
                "--env", f"KS_STEPS={params['iterations']}",
                "--env", f"KS_CAP={params['max_splats']}",
                "--env", f"KS_SH={params['sh_degree']}",
            ]
            if cache_name:
                exec_args.extend(["--env", f"KS_CACHE_NAME={cache_name}"])
            # The remote lock makes launch retries safe if the proxy loses
            # the acknowledgement after Popen already returned.
            try:
                transfer("exec", *exec_args, attempt_timeout=45.)
            except (EngineError, OSError, EOFError, subprocess.TimeoutExpired) as exc:
                # A broken WebSocket does not imply the VM failed to start.
                # The independent contents API can still confirm the launch.
                ctx.check_cancelled()
                ctx.log(f"WARNING: No launch acknowledgement ({exc}), checking remote status")
            eval_psnr = _poll_training(ctx, lambda: fetch_once("status.json"), deadline)
            ctx.report_stage("TRAINING", 96.)
            metrics = json.loads(download("metrics.json").read_text(encoding="utf-8"))
            parts = int(metrics.get("parts", 0))
            if not 0 <= parts <= 256:
                raise EngineError(_FAILED, "Invalid PLY part count")
            fmt = str(metrics.get("format", "")).lower()
            gz = bool(metrics.get("gzip", False))
            if fmt == "npz":
                remote_base = "scene.npz"
            elif gz:
                remote_base = "scene.ply.gz"
            else:
                remote_base = "scene.ply"
            if parts:
                part_names = [f"{remote_base}.{i:04d}" for i in range(parts)]
                if parts > 1:
                    abort = threading.Event()

                    def _download_one(part_name: str) -> Path:
                        if abort.is_set():
                            raise EngineError(_FAILED, "Colab download aborted")
                        try:
                            return download(part_name, abort=abort)
                        except BaseException:
                            abort.set()
                            raise

                    pool = ThreadPoolExecutor(max_workers=min(4, parts))
                    try:
                        futures = [pool.submit(_download_one, part_name) for part_name in part_names]
                        downloaded = [future.result() for future in futures]
                    except BaseException:
                        abort.set()
                        raise
                    finally:
                        pool.shutdown(wait=True, cancel_futures=True)
                else:
                    downloaded = [download(part_names[0])]
                assembled = ctx.work_dir / remote_base
                with assembled.open("wb") as out:
                    for part in downloaded:
                        out.write(part.read_bytes())
                        part.unlink()
            else:
                assembled = download(remote_base)
            if fmt == "npz":
                # Keep compact scene.npz directly; compress_export converts NPZ -> SPZ without intermediate PLY.
                splat_output = assembled
            elif gz:
                splat_output = ctx.work_dir / "scene.ply"
                with gzip.open(assembled, "rb") as src, splat_output.open("wb") as dst:
                    while chunk := src.read(1024 * 1024):
                        dst.write(chunk)
                assembled.unlink(missing_ok=True)
            else:
                splat_output = assembled
            _save_cuda_cache(ctx, metrics, fetch_once)
        finally:
            if not _stop(path, name, distro):
                ctx.log(f"WARNING: Unable to verify Colab shutdown of {name}. Lease retained.")

        ctx.check_cancelled()
        if splat_output.suffix.lower() == ".npz":
            try:
                with np.load(splat_output) as data:
                    count = int(data["means"].shape[0])
            except (OSError, ValueError, KeyError) as exc:
                raise EngineError(_FAILED, f"Invalid Colab NPZ payload: {exc}") from exc
        else:
            count = count_ply_vertices(splat_output)
        psnr = metrics.get("psnr", eval_psnr)
        if type(psnr) not in (float, int):
            raise EngineError(_FAILED, "Missing held-out Colab PSNR")
        if not math.isfinite(psnr) or count <= 0 or count != metrics.get("splats"):
            raise EngineError(_FAILED, "Invalid Colab metrics or incomplete PLY")
        ctx.report_stage("TRAINING", 100.)
        return TrainingResult(splat_output, count, psnr)
