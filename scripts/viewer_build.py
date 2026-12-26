"""Content-based rebuild decision shared by the source launchers."""

import hashlib
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "packages/viewer"


def fingerprint(root: Path = ROOT) -> str:
    viewer = root / "packages/viewer"
    paths = [p for p in viewer.iterdir() if p.suffix in {".html", ".ts", ".json"}]
    for directory in (viewer / "src", viewer / "public", root / "samples/demo_scene"):
        paths.extend(p for p in directory.rglob("*") if p.is_file())
    digest = hashlib.sha256()
    for p in sorted(paths):
        digest.update(p.relative_to(root).as_posix().encode() + b"\0")
        digest.update(hashlib.sha256(p.read_bytes()).digest())
    return digest.hexdigest()


def build(force=False) -> None:
    stamp = VIEWER / "dist/.source-hash"
    wanted = fingerprint()
    if (
        not force
        and stamp.exists()
        and stamp.read_text().strip() == wanted
        and (VIEWER / "dist/index.html").exists()
    ):
        return
    npm = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm:
        print("Node.js 20+ and npm are needed to refresh the viewer.", file=sys.stderr)
        return
    lock = hashlib.sha256((VIEWER / "package-lock.json").read_bytes()).hexdigest()
    installed = VIEWER / "node_modules/.keepspace-lock"
    if not installed.exists() or installed.read_text().strip() != lock:
        subprocess.run([npm, "ci", "--no-audit", "--no-fund"], cwd=VIEWER, check=True)
        installed.write_text(lock)
    subprocess.run([npm, "run", "build"], cwd=VIEWER, check=True)
    stamp.write_text(wanted)


if __name__ == "__main__":
    if "--port" in sys.argv:
        sys.path.insert(0, str(ROOT / "apps/worker"))
        from app.config import Settings

        print(Settings().port)
    else:
        build("--force" in sys.argv)
