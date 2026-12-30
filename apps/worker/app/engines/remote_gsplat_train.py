"""Standalone Colab entry point. No Worker, repository checkout or local paths required."""

import gzip
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import time
import traceback
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image


def write_status(root, status):
    tmp = root / "status.json.tmp"
    if os.environ.get("KS_JOB_ID"):
        status = dict(status, job_id=os.environ["KS_JOB_ID"])
    tmp.write_text(json.dumps(status, allow_nan=False), encoding="utf-8")
    tmp.replace(root / "status.json")


def update_status_phase(root, phase, *, steps=None):
    path = root / "status.json"
    try:
        status = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(status, dict):
            raise ValueError("Invalid status")
    except (OSError, ValueError):
        total = int(steps if steps is not None else os.environ.get("KS_STEPS", "0"))
        status = dict(
            state="running", phase=phase, step=0, total=total,
            splats=0, loss=None, psnr=None, eval_psnr=None, error=None, train_elapsed=0.0,
        )
    else:
        status["phase"] = phase
    write_status(root, status)


def supervise(root):
    """One supervisor per fresh VM, even if the launch acknowledgement is lost."""
    import fcntl

    with (root / "train.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        path = root / "status.json"
        if path.exists():
            return
        status = dict(state="running", phase="setup", step=0, total=int(os.environ["KS_STEPS"]),
                      splats=0, loss=None, psnr=None, eval_psnr=None, error=None, train_elapsed=0.0)
        write_status(root, status)
        try:
            # A separate child lets us report OOM/SIGKILL as a terminal state.
            budget = max(1, int(os.environ.get("KS_TIMEOUT_SEC", "1800")))
            result = subprocess.run([sys.executable, "-u", __file__], cwd=root, timeout=budget)
            status = json.loads(path.read_text(encoding="utf-8"))
            if result.returncode:
                with (root / "train.log").open("rb") as log:
                    log.seek(max(0, os.fstat(log.fileno()).st_size - 1024))
                    tail = log.read().decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"Training exited {result.returncode}: {tail[-500:]}")
            metrics = json.loads((root / "metrics.json").read_text(encoding="utf-8"))
            status.update(state="done", phase="done", eval_psnr=metrics["psnr"], splats=metrics["splats"])
        except Exception as exc:
            traceback.print_exc()
            status.update(state="failed", phase="failed", error=str(exc))
        write_status(root, status)


def assemble_parts(archive):
    """Reject gaps and remove transferred fragments only after closing their file handles."""
    if archive.exists():
        return
    parts = sorted(archive.parent.glob(archive.name + ".[0-9][0-9][0-9][0-9]"))
    if not parts:
        return
    try:
        with archive.open("xb") as output:
            for i, part in enumerate(parts):
                if part.name != f"{archive.name}.{i:04d}" or not part.stat().st_size:
                    raise ValueError("Missing or empty transfer chunk")
                with part.open("rb") as src:
                    shutil.copyfileobj(src, output)
    except BaseException:
        archive.unlink(missing_ok=True)
        raise
    finally:
        for part in parts:
            part.unlink(missing_ok=True)


def unpack_dataset(root):
    archive = root / "dataset.zip"
    assemble_parts(archive)
    expected = os.environ.get("KS_DATASET_SHA256")
    if expected:
        with archive.open("rb") as src:
            if hashlib.file_digest(src, "sha256").hexdigest() != expected:
                raise ValueError("Dataset checksum mismatch")
    with zipfile.ZipFile(archive) as dataset:
        dataset.extractall(root)


def read_model(root):
    """Read undistorted COLMAP cameras, world-to-camera transforms and sparse RGB."""
    sparse = root / "sparse/0"
    cameras = {}
    with (sparse / "cameras.bin").open("rb") as f:
        for _ in range(struct.unpack("<Q", f.read(8))[0]):
            cid, model, w, h = struct.unpack("<IiQQ", f.read(24))
            if model == 0:
                fx, cx, cy = struct.unpack("<3d", f.read(24))
                fy = fx
            elif model == 1:
                fx, fy, cx, cy = struct.unpack("<4d", f.read(32))
            else:
                raise ValueError("Expected undistorted PINHOLE intrinsics")
            k = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], dtype=np.float32)
            if not np.isfinite(k).all() or min(fx, fy, w, h) <= 0:
                raise ValueError("Invalid intrinsics")
            cameras[cid] = (k, (w, h))

    views = []
    with (sparse / "images.bin").open("rb") as f:
        for _ in range(struct.unpack("<Q", f.read(8))[0]):
            _, *qt, cid = struct.unpack("<I7dI", f.read(64))
            name = bytearray()
            while (c := f.read(1)) != b"\0":
                if not c or len(name) >= 256:
                    raise ValueError("Invalid image record")
                name.extend(c)
            filename = name.decode("utf-8")
            if Path(filename).name != filename:
                raise ValueError("Unexpected image path")
            f.seek(24 * struct.unpack("<Q", f.read(8))[0], 1)
            w, x, y, z = np.array(qt[:4]) / np.linalg.norm(qt[:4])
            view = np.eye(4, dtype=np.float32)
            view[:3, :3] = [
                [1-2*(y*y+z*z), 2*(x*y-w*z), 2*(x*z+w*y)],
                [2*(x*y+w*z), 1-2*(x*x+z*z), 2*(y*z-w*x)],
                [2*(x*z-w*y), 2*(y*z+w*x), 1-2*(x*x+y*y)],
            ]
            view[:3, 3] = qt[4:]
            k, size = cameras[cid]
            with Image.open(root / "images" / filename) as image:
                if image.size != size:
                    raise ValueError("Undistorted image dimensions disagree with COLMAP")
                views.append((filename, view, k, np.array(image.convert("RGB"))))
    views.sort(key=lambda v: v[0])
    with (sparse / "points3D.bin").open("rb") as f:
        points = []
        for _ in range(struct.unpack("<Q", f.read(8))[0]):
            _, x, y, z, r, g, b, _, tracks = struct.unpack("<Q3d3BdQ", f.read(51))
            f.seek(8 * tracks, 1)
            points.append((x, y, z, r, g, b))
    if len(views) < 2 or len(points) < 4:
        raise ValueError("Insufficient registered views or sparse points")
    data = np.array(points, dtype=np.float32)
    if not np.isfinite(data).all():
        raise ValueError("Invalid sparse points")
    return views, data[:, :3], data[:, 3:] / 255.


def split_views(count):
    if count < 2:
        return list(range(count)), []
    validation = list(range(min(6, count - 1), count, 12))
    val_set = set(validation)
    return [i for i in range(count) if i not in val_set], validation


def write_ply(path, values):
    """Binary little-endian INRIA fields, including channel-major non-DC SH."""
    n = len(values["means"])
    rest = values["shN"].transpose(0, 2, 1).reshape(n, -1)
    fields = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2"]
    fields += [f"f_rest_{i}" for i in range(rest.shape[1])]
    fields += ["opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
    header = ["ply", "format binary_little_endian 1.0", f"element vertex {n}"]
    header.extend(f"property float {name}" for name in fields)
    with path.open("wb") as f:
        f.write(("\n".join(header) + "\nend_header\n").encode("ascii"))
        for start in range(0, n, 65536):
            s = slice(start, start + 65536)
            xyz = values["means"][s]
            rows = np.column_stack((
                xyz, np.zeros_like(xyz), values["sh0"][s, 0], rest[s],
                values["opacities"][s], values["scales"][s], values["quats"][s],
            ))
            if not np.isfinite(rows).all():
                raise ValueError("Non-finite trained Gaussian")
            rows.astype("<f4", copy=False).tofile(f)


def split_file(path, chunk=1_500_000):
    if path.stat().st_size <= chunk:
        return 0
    count = 0
    with path.open("rb") as src:
        while data := src.read(chunk):
            Path(f"{path}.{count:04d}").write_bytes(data)
            count += 1
    return count


split_ply = split_file


def make_ssim(device):
    """Native differentiable 11x11 Gaussian SSIM, valid window and RGB data range 1."""
    import torch
    from torch.nn.functional import conv2d

    x = torch.arange(-5, 6, device=device, dtype=torch.float32)
    window = torch.softmax(-x.square() / 4.5, dim=0).reshape(1, 1, 1, 11)

    def ssim(a, b):
        batch = torch.cat([a, b, a*a, b*b, a*b], dim=2).permute(2, 0, 1).unsqueeze(1)
        stats = conv2d(conv2d(batch, window), window.transpose(2, 3))
        ma, mb, aa, bb, ab = stats.chunk(5)
        luminance = (2*ma*mb + 0.0001) / (ma.square() + mb.square() + 0.0001)
        contrast = (2*(ab-ma*mb) + 0.0009) / (aa+bb-ma.square()-mb.square()+0.0009)
        return (luminance * contrast).mean()

    return ssim


def learning_rates(rates, step, steps):
    progress = step / max(steps - 1, 1)
    return {key: rates[key] * factor ** (-progress)
            for key, factor in (("means", 100), ("scales", 3), ("shN", 2))}


def active_sh_degree(step, steps, degree):
    """Keep the usual 1k-step ramp, but give every requested band training time on short jobs."""
    interval = max(1, min(1000, steps // (degree + 1)))
    return min(degree, step // interval)


def transfer_mask(values):
    """Drop invalid or invisible rows before narrowing them for the phone/desktop transfer."""
    opac = values["opacities"]
    alpha = 1.0 / (1.0 + np.exp(-np.clip(opac.astype(np.float64), -40.0, 40.0)))
    # A finite float32 value can overflow to infinity when saved as float16.
    # Test against the final wire representation, without a lossy trial cast.
    limit = float(np.finfo(np.float16).max)
    keep = (
        (alpha >= 0.008)
        & np.all(np.isfinite(values["means"]), axis=1)
        & np.all(np.abs(values["sh0"]) <= limit, axis=(1, 2))
        & (np.abs(opac) <= limit)
        & np.all(np.abs(values["scales"]) <= limit, axis=1)
        & np.all(np.abs(values["quats"]) <= limit, axis=1)
    )
    if values["shN"].size:
        keep &= np.all(np.isfinite(values["shN"]), axis=(1, 2))
    if not np.any(keep):
        raise ValueError("No visible, representable trained Gaussians")
    return keep


def train(root, steps, cap, degree, device="cuda"):
    import torch
    from gsplat import rasterization
    from gsplat.strategy import MCMCStrategy
    from scipy.spatial import cKDTree
    from torch import nn

    rng = np.random.default_rng(42)
    torch.manual_seed(42)
    views, xyz, rgb = read_model(root)
    train_ids, test_ids = split_views(len(views))
    if len(xyz) > cap:
        idx = rng.choice(len(xyz), cap, replace=False)
        xyz, rgb = xyz[idx], rgb[idx]
    # Normalize lengths so the means LR, MCMC noise and scale penalty have
    # consistent units. Undo exactly once before returning to local COLMAP.
    center = np.median(xyz, axis=0)
    radius = max(float(np.percentile(np.linalg.norm(xyz - center, axis=1), 80)), 1e-6)
    xyz = (xyz - center) / radius
    distances = cKDTree(xyz).query(xyz, k=4)[0][:, 1:]
    sizes = np.sqrt(np.mean(distances**2, axis=1)).clip(1e-5, 0.1)
    n = len(xyz)
    frames = []
    for _, view, k, pixels in views:
        view[:3, 3] = (view[:3, 3] + view[:3, :3] @ center) / radius
        frames.append((torch.as_tensor(view[None], device=device),
                       torch.as_tensor(k[None], device=device),
                       torch.as_tensor(pixels, device=device)))
    del views
    initial = {
        "means": torch.as_tensor(xyz, dtype=torch.float32),
        "scales": torch.tensor(np.log(sizes), dtype=torch.float32)[:, None].repeat(1, 3),
        "quats": nn.functional.normalize(torch.randn(n, 4), dim=-1),
        "opacities": torch.full((n,), math.log(0.1 / 0.9)),
        "sh0": torch.tensor((rgb[:, None] - 0.5) / 0.28209479177387814, dtype=torch.float32),
        "shN": torch.zeros(n, (degree+1)**2 - 1, 3),
    }
    params = nn.ParameterDict({key: nn.Parameter(t.to(device)) for key, t in initial.items()})
    rates = dict(means=1.6e-4, scales=5e-3, quats=1e-3, opacities=5e-2, sh0=2.5e-3, shN=1.25e-4)
    optimizers = {k: torch.optim.Adam([p], lr=rates[k], eps=1e-15) for k, p in params.items()}
    strategy = MCMCStrategy(cap_max=cap, noise_lr=5e5, refine_stop_iter=int(steps * 0.85))
    strategy.check_sanity(params, optimizers)
    state = strategy.initialize_state()
    # Residual affine about identity. Held-out images never receive appearance corrections.
    affine = nn.Parameter(torch.zeros(len(frames), 3, 4, device=device))
    train_idx = torch.as_tensor(train_ids, device=device, dtype=torch.long)
    exposure = torch.optim.Adam([affine], lr=1e-3)
    ssim = make_ssim(device)

    def render(index, active_degree):
        view, k, pixels = frames[index]
        image, _, info = rasterization(
            means=params["means"], quats=params["quats"], scales=params["scales"].exp(),
            opacities=params["opacities"].sigmoid(),
            colors=torch.cat((params["sh0"], params["shN"]), 1),
            viewmats=view, Ks=k, width=pixels.shape[1], height=pixels.shape[0],
            sh_degree=active_degree, packed=False, rasterize_mode="antialiased",
        )
        return image[0], pixels.float() / 255., info

    def psnr(a, b):
        return -10 * (a.clamp(0, 1) - b).square().mean().clamp_min(1e-12).log10()

    update_status_phase(root, "initializing_model", steps=steps)
    start = time.monotonic()
    for step in range(steps):
        if step % len(train_ids) == 0:
            rng.shuffle(train_ids)
        i = train_ids[step % len(train_ids)]
        current = learning_rates(rates, step, steps)
        for key, lr in current.items():
            optimizers[key].param_groups[0]["lr"] = lr
        pred, gt, info = render(i, active_sh_degree(step, steps, degree))
        delta = affine[i]
        corrected = pred + nn.functional.linear(pred, delta[:, :3], delta[:, 3])
        scales = params["scales"].exp()
        ratio = scales.amax(dim=-1) / scales.amin(dim=-1).clamp_min(1e-12)
        loss = (0.8 * (corrected - gt).abs().mean() + 0.2 * (1 - ssim(corrected, gt))
                + 0.01 * params["opacities"].sigmoid().mean()
                + 0.01 * scales.mean() + 0.01 * delta.square().mean()
                + 0.01 * affine.index_select(0, train_idx).mean(dim=0).square().mean()
                + 1e-3 * nn.functional.relu(ratio - 10.).mean())
        loss.backward()
        for optimizer in [*optimizers.values(), exposure]:
            optimizer.step()
            optimizer.zero_grad(set_to_none=True)
        # gsplat 1.5.3 injects position noise even past refine_stop_iter.
        if step < strategy.refine_stop_iter:
            strategy.step_post_backward(params, optimizers, state, step, info, lr=current["means"])
        if step == 0 or (step + 1) % 50 == 0 or step + 1 == steps:
            value = loss.item()
            if not math.isfinite(value):
                raise ValueError("Training diverged")
            quality = psnr(corrected.detach(), gt).item()
            train_elapsed = round(time.monotonic() - start, 3)
            write_status(root, dict(state="running", phase="training", step=step+1, total=steps,
                                    splats=len(params["means"]), loss=value, psnr=quality,
                                    eval_psnr=None, error=None, train_elapsed=train_elapsed))
            print(f"STEP {step+1}/{steps} splats={len(params['means'])} loss={value:.6f} "
                  f"psnr={quality:.3f}", flush=True)

    update_status_phase(root, "evaluating_and_exporting", steps=steps)
    with torch.no_grad():
        scores = []
        for i in test_ids:
            pred, gt, _ = render(i, degree)
            scores.append(psnr(pred, gt))
        score = torch.stack(scores).mean().item()
        print(f"EVAL_PSNR={score:.6f}", flush=True)
        elapsed = time.monotonic() - start
        values = {key: p.detach().cpu().numpy() for key, p in params.items()}
        values["means"] = values["means"] * radius + center
        values["scales"] = values["scales"] + math.log(radius)
        values["quats"] = nn.functional.normalize(params["quats"], dim=-1).cpu().numpy()
    keep = transfer_mask(values)
    shn = values["shN"][keep]
    # Scale shN dynamically so SO(3) rotation runs cleanly before SPZ [-1, 1] quantization.
    if shn.size:
        shn_max = max(float(np.percentile(np.abs(shn), 99.9)), 1.0)
        shn_scale = shn_max / 127.0
        shn_q = np.clip(np.rint(shn / shn_scale), -127, 127).astype(np.int8)
    else:
        shn_scale = 1.0 / 127.0
        shn_q = np.zeros(shn.shape, dtype=np.int8)
    npz_path = root / "scene.npz"
    np.savez_compressed(
        npz_path,
        means=values["means"][keep].astype(np.float32),
        sh0=values["sh0"][keep, 0].astype(np.float16),
        opacities=values["opacities"][keep].astype(np.float16),
        scales=values["scales"][keep].astype(np.float16),
        quats=values["quats"][keep].astype(np.float16),
        shN_q=shn_q,
        shN_scale=np.array(shn_scale, dtype=np.float32),
    )
    with npz_path.open("rb") as output:
        digest = hashlib.file_digest(output, "sha256").hexdigest()
    metrics = dict(psnr=score, splats=int(np.count_nonzero(keep)), train_sec=elapsed,
                   gpu_name=torch.cuda.get_device_name() if device == "cuda" else device,
                   format="npz", model_sha256=digest, parts=split_file(npz_path))
    return metrics


def cache_filename(major, minor):
    import torch

    py_tag = f"py{sys.version_info.major}{sys.version_info.minor}"
    cu_tag = f"cu{(torch.version.cuda or '').replace('.', '')}"
    return f"gsplat_cuda_{py_tag}_{cu_tag}_sm{major}{minor}.so.gz"


def package_cuda_cache(root, kernel, name):
    archive = root / "new_cuda_cache.so.gz"
    with kernel.open("rb") as src, gzip.open(archive, "wb", compresslevel=3) as out:
        shutil.copyfileobj(src, out)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    parts = split_file(archive)
    if not parts:
        archive.replace(root / "new_cuda_cache.so.gz.0000")
        parts = 1
    return dict(cuda_cache_name=name, cuda_cache_parts=parts, cuda_cache_sha256=digest)


def restore_cuda_cache(root, major, minor):
    """Restore precompiled gsplat_cuda.so and preload as gsplat.csrc (skips ninja/nvcc completely)."""
    import importlib.util

    started = time.monotonic()
    cache_name = os.environ.get("KS_CACHE_NAME", "")
    expected = cache_filename(major, minor)
    if not cache_name:
        return False
    if cache_name != expected:
        print(f"Skipping mismatched CUDA cache {cache_name} (need {expected})", flush=True)
        return False
    archive = root / "gsplat_cache.so.gz"
    assemble_parts(archive)
    if not archive.is_file():
        return False
    # Keep a rejected binary outside torch's JIT directory.
    target = root / "gsplat_cuda.so"
    with gzip.open(archive, "rb") as src, target.open("wb") as dst:
        shutil.copyfileobj(src, dst, length=1024 * 1024)
    os.chmod(target, 0o755)
    try:
        spec = importlib.util.spec_from_file_location("gsplat_cuda", str(target))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            sys.modules["gsplat.csrc"] = mod
            elapsed = time.monotonic() - started
            print(f"Preloaded cached gsplat CUDA kernel ({expected}) in {elapsed:.3f}s", flush=True)
            return True
    except Exception as exc:
        print(f"Cached CUDA preload failed ({exc}); falling back to JIT", flush=True)
    return False


def main():
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("The allocated VM has no CUDA device")
    # Pin CUDA JIT target to the exact allocated GPU SM (avoids compiling 5+ unused archs).
    major, minor = torch.cuda.get_device_capability(0)
    os.environ.setdefault("TORCH_CUDA_ARCH_LIST", f"{major}.{minor}")
    # Retain Colab's matched torch/CUDA rather than replacing its runtime.
    # PyPI gsplat provides JIT kernels where no compatible binary wheel exists.
    os.environ.setdefault("MAX_JOBS", str(max(2, min(os.cpu_count() or 4, 4))))
    os.environ.setdefault("FAST_COMPILE", "1")
    root = Path("/content")
    update_status_phase(root, "checking_dataset")
    unpack_dataset(root)
    update_status_phase(root, "installing_deps")
    subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
                    "gsplat==1.5.3", "ninja", "scipy"], check=True)
    update_status_phase(root, "preparing_cuda_and_dataset")
    restored = False
    try:
        restored = restore_cuda_cache(root, major, minor)
    except Exception as exc:
        print(f"Skipping unreadable CUDA cache: {exc}", flush=True)
    metrics = train(root, int(os.environ["KS_STEPS"]), int(os.environ["KS_CAP"]), int(os.environ["KS_SH"]))
    if os.environ.get("KS_JOB_ID"):
        metrics["job_id"] = os.environ["KS_JOB_ID"]
    if not restored:
        try:
            from torch.utils.cpp_extension import _get_build_directory

            kernel = Path(_get_build_directory("gsplat_cuda", verbose=False)) / "gsplat_cuda.so"
            if kernel.is_file():
                metrics.update(package_cuda_cache(root, kernel, cache_filename(major, minor)))
        except Exception as exc:
            print(f"Could not package CUDA cache: {exc}", flush=True)
    (root / "metrics.json").write_text(json.dumps(metrics, allow_nan=False), encoding="utf-8")


if __name__ == "__main__":
    if "--supervise" in sys.argv:
        supervise(Path("/content"))
    else:
        main()
