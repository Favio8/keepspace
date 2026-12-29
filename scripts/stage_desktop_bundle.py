"""Stage the Windows Worker runtime using the repository's CPython 3.12 venv."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "apps/worker"
VENV = WORKER / ".venv"
TAURI = ROOT / "apps/desktop/src-tauri"
BUNDLE = TAURI / "resources/bundle"
CACHE = ("__pycache__", "*.pyc", "*.pyo")
DEV = ("pytest*", "_pytest*", "pluggy*", "iniconfig*", "pygments*", "pip*",
       "setuptools*", "wheel*", "py.py", "_distutils_hack", "*.pth", "*.egg-link")
STDLIB_SKIP = {"site-packages", "test", "tkinter", "idlelib", "ensurepip",
               "turtledemo", "pydoc_data", "unittest"}


def _is_package_test_suite(directory: Path, name: str) -> bool:
    if name != "tests":
        return False
    candidate = directory / name
    if not candidate.is_dir():
        return False
    return any(
        child.name == "conftest.py"
        or (child.suffix == ".py" and (child.name.startswith("test_") or child.name.endswith("_test.py")))
        for child in candidate.iterdir()
    )


def stage(destination: Path) -> None:
    base = Path(sys.base_prefix)
    python = destination / "python"
    python.mkdir(parents=True)
    for name in ("python.exe", "python312.dll", "python3.dll", "LICENSE.txt"):
        shutil.copy2(base / name, python)
    for dll in base.glob("vcruntime140*.dll"):
        shutil.copy2(dll, python)
    shutil.copytree(base / "DLLs", python / "DLLs",
                    ignore=shutil.ignore_patterns(*CACHE, "_tkinter.pyd", "tk*.dll", "tcl*.dll", "_test*.pyd"))

    def ignore_lib(directory: str, names: list[str]) -> set[str]:
        ignored = shutil.ignore_patterns(*CACHE)(directory, names)
        if Path(directory) == base / "Lib":
            ignored.update(STDLIB_SKIP)
        return ignored

    shutil.copytree(base / "Lib", python / "Lib", ignore=ignore_lib)
    packages = VENV / "Lib/site-packages"

    def ignore_packages(directory: str, names: list[str]) -> set[str]:
        dir_path = Path(directory)
        ignored = shutil.ignore_patterns(*CACHE)(directory, names)
        if dir_path == packages:
            ignored.update(shutil.ignore_patterns(*DEV)(directory, names))
        else:
            for name in names:
                if _is_package_test_suite(dir_path, name):
                    ignored.add(name)
        return ignored

    shutil.copytree(packages, python / "Lib/site-packages", ignore=ignore_packages)
    worker = destination / "worker"
    shutil.copytree(WORKER / "app", worker / "app", ignore=shutil.ignore_patterns(*CACHE, ".env"))
    for name in ("run.py", "requirements.txt"):
        shutil.copy2(WORKER / name, worker)
    demo = destination / "samples/demo_scene"
    demo.mkdir(parents=True)
    for name in ("scene.ply", "manifest.json"):
        shutil.copy2(ROOT / "samples/demo_scene" / name, demo)
    shutil.copy2(ROOT / "apps/desktop/standalone.env.example", destination / ".env.example")


# A ._pth would suppress PYTHONPATH. Check the normal Windows path calculation
# from outside the Worker directory, with no system/user packages available.
SMOKE = """
import os, sys, site
from pathlib import Path
root = Path(sys.executable).resolve().parents[1]
assert Path(sys.prefix).resolve() == root / 'python'
assert not site.ENABLE_USER_SITE
for entry in filter(None, sys.path):
    assert Path(entry).resolve().is_relative_to(root), entry
import fastapi, uvicorn, numpy, PIL, pydantic, app.main
from PIL import Image
for mod in (fastapi, uvicorn, numpy, PIL, pydantic, app.main):
    assert Path(mod.__file__).resolve().is_relative_to(root), mod
assert numpy.arange(3).sum() == 3 and Image.new('L', (1, 1)).size == (1, 1)
"""


def smoke(bundle: Path) -> None:
    with tempfile.TemporaryDirectory(dir=TAURI / "target", prefix="smoke ") as tmp:
        env = {key: os.environ[key] for key in ("SYSTEMROOT", "WINDIR") if key in os.environ}
        env.update(PATH="", TEMP=tmp, TMP=tmp, PYTHONNOUSERSITE="1",
                   PYTHONDONTWRITEBYTECODE="1", PYTHONPATH=str(bundle / "worker"),
                   KEEPSPACE_STANDALONE="1", KEEPSPACE_USER_DATA_DIR=tmp,
                   KEEPSPACE_DEMO_DIR=str(bundle / "samples/demo_scene"))
        subprocess.run([bundle / "python/python.exe", "-c", SMOKE], cwd=tmp,
                       env=env, check=True, timeout=60)


def _rename_retry(src: Path, dst: Path) -> None:
    """Retry directory rename on transient Windows Defender / handle-release locks."""
    for attempt in range(25):
        try:
            src.rename(dst)
            return
        except PermissionError:
            if attempt == 24:
                raise
            time.sleep(0.15)


def swap_bundle(staging: Path, target: Path, backup: Path) -> None:
    if backup.exists():
        shutil.rmtree(backup)
    had_target = target.exists()
    if had_target:
        _rename_retry(target, backup)
    try:
        _rename_retry(staging, target)
    except Exception:
        if had_target and backup.exists() and not target.exists():
            _rename_retry(backup, target)
        raise
    if backup.exists():
        shutil.rmtree(backup, ignore_errors=True)


def main() -> None:
    if (sys.platform != "win32" or sys.version_info[:2] != (3, 12)
            or sys.implementation.name != "cpython" or Path(sys.prefix).resolve() != VENV.resolve()):
        raise SystemExit(r"Use apps\worker\.venv\Scripts\python.exe (Windows CPython 3.12)")
    (TAURI / "target").mkdir(exist_ok=True)
    BUNDLE.parent.mkdir(exist_ok=True)
    if BUNDLE.resolve() != BUNDLE:
        raise SystemExit("Refusing to replace a redirected bundle directory")
    staging = BUNDLE.parent / ".bundle.tmp"
    backup = BUNDLE.parent / ".bundle.prev"
    if staging.exists():
        shutil.rmtree(staging)
    try:
        stage(staging)
        smoke(staging)
        swap_bundle(staging, BUNDLE, backup)
    except Exception:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        raise
    size = sum(p.stat().st_size for p in BUNDLE.rglob("*") if p.is_file())
    print(f"BUNDLE_SMOKE_OK {size / 1_000_000:.2f} MB ({size / 2**20:.2f} MiB) uncompressed")


if __name__ == "__main__":
    main()
