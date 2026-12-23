"""Standalone Colab entry point. No Worker, repository checkout or local paths required."""

import gzip
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image


def unpack_dataset(root):
    archive = root / "dataset.zip"
    if not archive.exists():
        with archive.open("wb") as output:
            for part in sorted(root.glob("dataset.zip.*")):
                with part.open("rb") as src:
                    shutil.copyfileobj(src, output)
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
    validation = list(range(0, count, 12))
    return [i for i in range(count) if i % 12], validation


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
    strategy = MCMCStrategy(cap_max=cap, noise_lr=5e5, refine_stop_iter=int(steps * 0.9))
    strategy.check_sanity(params, optimizers)
    state = strategy.initialize_state()
    # Residual affine about identity. Held-out images never receive appearance corrections.
    affine = nn.Parameter(torch.zeros(len(frames), 3, 4, device=device))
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

    start = time.monotonic()
    for step in range(steps):
        if step % len(train_ids) == 0:
            rng.shuffle(train_ids)
        i = train_ids[step % len(train_ids)]
        lr = rates["means"] * 0.01 ** (step / steps)
        optimizers["means"].param_groups[0]["lr"] = lr
        pred, gt, info = render(i, min(degree, step // 1000))
        delta = affine[i]
        corrected = pred + nn.functional.linear(pred, delta[:, :3], delta[:, 3])
        loss = (0.8 * (corrected - gt).abs().mean() + 0.2 * (1 - ssim(corrected, gt))
                + 0.01 * params["opacities"].sigmoid().mean()
                + 0.01 * params["scales"].exp().mean() + 0.01 * delta.square().mean())
        loss.backward()
        for optimizer in [*optimizers.values(), exposure]:
            optimizer.step()
            optimizer.zero_grad(set_to_none=True)
        strategy.step_post_backward(params, optimizers, state, step, info, lr=lr)
        if step == 0 or (step + 1) % 50 == 0 or step + 1 == steps:
            value = loss.item()
            if not math.isfinite(value):
                raise ValueError("Training diverged")
            print(f"STEP {step+1}/{steps} splats={len(params['means'])} loss={value:.6f} "
                  f"psnr={psnr(corrected.detach(), gt).item():.3f}", flush=True)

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
    # Prune ultra-faint splats (<0.008) before transfer and pack compact float16/int8 NPZ (~10x smaller than PLY).
    opac = values["opacities"]
    alpha = 1.0 / (1.0 + np.exp(-np.clip(opac.astype(np.float64), -40.0, 40.0)))
    keep = (alpha >= 0.008) & np.all(np.isfinite(values["means"]), axis=1)
    if not np.any(keep):
        keep = np.ones(len(opac), dtype=bool)
    shn = values["shN"][keep]
    # SPZ v3 clips SH to [-1, 1] and quantizes to 4-5 bits; int8 over [-1, 1] preserves 7+ bits with 4x smaller size.
    shn_scale = 1.0 / 127.0
    shn_q = np.clip(np.rint(np.clip(shn, -1.0, 1.0) * 127.0), -127, 127).astype(np.int8)
    npz_path = root / "scene.npz"
    np.savez_compressed(
        npz_path,
        means=values["means"][keep].astype(np.float32),
        sh0=values["sh0"][keep, 0].astype(np.float16),
        opacities=opac[keep].astype(np.float16),
        scales=values["scales"][keep].astype(np.float16),
        quats=values["quats"][keep].astype(np.float16),
        shN_q=shn_q,
        shN_scale=np.array(shn_scale, dtype=np.float32),
    )
    metrics = dict(psnr=score, splats=int(np.count_nonzero(keep)), train_sec=elapsed,
                   gpu_name=torch.cuda.get_device_name() if device == "cuda" else device,
                   format="npz", parts=split_file(npz_path))
    (root / "metrics.json").write_text(json.dumps(metrics, allow_nan=False), encoding="utf-8")


def restore_cuda_cache(root, major, minor):
    """Restore precompiled gsplat_cuda.so and preload as gsplat.csrc (skips ninja/nvcc completely)."""
    import importlib.util
    import torch

    cache_name = os.environ.get("KS_CACHE_NAME", "")
    py_tag = f"py{sys.version_info.major}{sys.version_info.minor}"
    cu_tag = f"cu{(torch.version.cuda or '').replace('.', '')}"
    sm_tag = f"sm{major}{minor}"
    expected = f"gsplat_cuda_{py_tag}_{cu_tag}_{sm_tag}.so.gz"
    if cache_name and cache_name != expected:
        print(f"Skipping mismatched CUDA cache {cache_name} (need {expected})", flush=True)
        return
    archive = root / "gsplat_cache.so.gz"
    parts = sorted(root.glob("gsplat_cache.so.gz.*"))
    if not archive.exists() and parts:
        with archive.open("wb") as out:
            for part in parts:
                with part.open("rb") as src:
                    shutil.copyfileobj(src, out)
    if not archive.is_file():
        return
    target_dir = Path.home() / ".cache" / "torch_extensions" / f"{py_tag}_{cu_tag}" / "gsplat_cuda"
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / "gsplat_cuda.so"
    with gzip.open(archive, "rb") as src, target.open("wb") as dst:
        shutil.copyfileobj(src, dst, length=1024 * 1024)
    os.chmod(target, 0o755)
    try:
        spec = importlib.util.spec_from_file_location("gsplat_cuda", str(target))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            sys.modules["gsplat.csrc"] = mod
            print(f"Preloaded cached gsplat CUDA kernel ({expected}) in 0s", flush=True)
    except Exception as exc:
        print(f"Cached CUDA preload failed ({exc}); falling back to JIT", flush=True)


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
    subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
                    "gsplat==1.5.3", "ninja", "scipy"], check=True)
    root = Path("/content")
    restore_cuda_cache(root, major, minor)
    unpack_dataset(root)
    train(root, int(os.environ["KS_STEPS"]), int(os.environ["KS_CAP"]), int(os.environ["KS_SH"]))


if __name__ == "__main__":
    main()
