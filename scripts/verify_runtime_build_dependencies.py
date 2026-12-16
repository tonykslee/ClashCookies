"""Fail closed unless the pinned Linux artifact build inputs are preinstalled."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys


PRISMA_PACKAGES = (
    "prisma",
    "@prisma/client",
    "@prisma/engines",
)
REQUIRED_FILES = (
    "node_modules/.yarn-integrity",
    "node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node",
    "node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x",
)


def validate(root: Path) -> str:
    integrity_path = root / REQUIRED_FILES[0]
    try:
        integrity = json.loads(integrity_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("Yarn install integrity metadata is missing or invalid") from error
    if not isinstance(integrity, dict):
        raise ValueError("Yarn install integrity metadata must be an object")

    versions = {}
    for package in PRISMA_PACKAGES:
        manifest = root / "node_modules" / package / "package.json"
        try:
            metadata = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise ValueError(f"installed {package} package metadata is missing or invalid") from error
        version = metadata.get("version") if isinstance(metadata, dict) else None
        if not isinstance(version, str) or not version:
            raise ValueError(f"installed {package} version is missing")
        versions[package] = version
    if len(set(versions.values())) != 1:
        raise ValueError(f"Prisma package versions do not agree: {versions}")

    for relative in REQUIRED_FILES[1:]:
        path = root / relative
        if not path.is_file() or path.stat().st_size == 0:
            raise ValueError(f"required pinned-platform Prisma engine is missing or empty: {relative}")
    return next(iter(versions.values()))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args(argv)
    try:
        version = validate(args.root.resolve())
    except (OSError, ValueError) as error:
        print(f"runtime build dependency validation failed: {error}", file=sys.stderr)
        return 2
    print(f"runtime build dependencies ready: Prisma {version}; debian-openssl-3.0.x")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
