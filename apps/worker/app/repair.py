"""Offline, opt-in repair for imported archives with duplicate pin identities."""

import argparse
import json
import secrets
from pathlib import Path

from app.schemas import SpaceManifest
from app.storage import exclusive_directories
from app.vault import atomic_write_bytes, atomic_write_manifest, safe_asset_path


def repair_duplicate_pins(space: Path, *, apply: bool = False) -> list[tuple[str, str]]:
    space = space.resolve()
    path = safe_asset_path(space, "manifest.json")
    original = path.read_bytes()
    doc = json.loads(original)
    pins = doc["pins"]
    used = {pin["id"] for pin in pins}
    seen = set()
    reassigned = []
    pending = doc.get("unplaced_pins", {})
    for pin in pins:
        prior = pin["id"]
        if prior in seen:
            new = "repaired_" + secrets.token_hex(12)
            while new in used:
                new = "repaired_" + secrets.token_hex(12)
            used.add(new)
            pin["id"] = new
            reassigned.append((prior, new))
            if prior in pending:
                pending[new] = pending[prior]
        seen.add(prior)
    validated = SpaceManifest.model_validate(doc)
    if validated.id != space.name or path != space / "manifest.json":
        raise ValueError("Unexpected manifest location")
    for value in validated.assets.model_dump().values():
        if value:
            safe_asset_path(space, value)
    if apply and reassigned:
        with exclusive_directories(space.parent):
            if path.read_bytes() != original:
                raise RuntimeError("Manifest changed, inspect it again before applying repair")
            backup = space / (".before-pin-repair-" + secrets.token_hex(8) + ".json")
            atomic_write_bytes(backup, original)
            validated.revision += 1
            atomic_write_manifest(space, validated)
    return reassigned


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("space", type=Path, help="The individual space directory")
    parser.add_argument("--apply", action="store_true", help="Keep the old manifest and write repaired IDs")
    args = parser.parse_args()
    changed = repair_duplicate_pins(args.space, apply=args.apply)
    print(f"{len(changed)} duplicate pin IDs " + ("reassigned" if args.apply else "found (dry run)"))


if __name__ == "__main__":
    main()
