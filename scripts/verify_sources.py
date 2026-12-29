#!/usr/bin/env python3
"""Verify the upstream archives from the v1.0.0 source release attachments.

Usage:
  python scripts/verify_sources.py --assets /path/to/downloaded-attachments
  python scripts/verify_sources.py --sources /path/to/extracted/jiubao-linux-source-1.0.0

Uses only the Python standard library. --assets checks the two downloaded
tar.gz files. --sources checks the 73 raw upstream archives after extracting
both attachments into the same directory. Nothing is modified.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
BUFFER = 4 * 1024 * 1024


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(BUFFER):
            h.update(block)
    return h.hexdigest()


def check_file(path: Path, expected_bytes: int, expected_sha256: str) -> None:
    if not path.is_file():
        raise RuntimeError(f"missing file: {path}")
    size = path.stat().st_size
    if size != expected_bytes:
        raise RuntimeError(f"size mismatch: {path} ({size} != {expected_bytes})")
    actual = digest(path)
    if actual != expected_sha256:
        raise RuntimeError(f"SHA-256 mismatch: {path} ({actual} != {expected_sha256})")
    print(f"OK {actual} {size:>12} {path}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--assets", type=Path, help="directory containing the two downloaded tar.gz attachments")
    group.add_argument("--sources", type=Path, help="extracted jiubao-linux-source-1.0.0 directory")
    args = parser.parse_args()
    manifest = json.loads((ROOT / "ARCHIVES.json").read_text(encoding="utf-8"))

    if args.assets:
        for asset in manifest["assets"]:
            check_file(args.assets / asset["name"], asset["bytes"], asset["sha256"])
        print(f"Verified {len(manifest['assets'])} release attachments.")
    else:
        for archive in manifest["archives"]:
            check_file(args.sources / archive["path"], archive["bytes"], archive["sha256"])
        total = sum(a["bytes"] for a in manifest["archives"])
        print(f"Verified {len(manifest['archives'])} raw upstream archives, {total} bytes.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        sys.exit(1)
