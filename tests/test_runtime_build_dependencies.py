from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from scripts import verify_runtime_build_dependencies as dependencies


class RuntimeBuildDependencyTests(unittest.TestCase):
    def prepare(self, root: Path) -> None:
        modules = root / "node_modules"
        (modules / ".prisma/client").mkdir(parents=True)
        (modules / "@prisma/engines").mkdir(parents=True)
        (modules / ".yarn-integrity").write_text(json.dumps({"lockfileEntries": {}}), encoding="utf-8")
        for package in dependencies.PRISMA_PACKAGES:
            manifest = modules / package / "package.json"
            manifest.parent.mkdir(parents=True, exist_ok=True)
            manifest.write_text(json.dumps({"version": "5.22.0"}), encoding="utf-8")
        for relative in dependencies.REQUIRED_FILES[1:]:
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"verified engine fixture")

    def test_accepts_integrity_metadata_and_matching_platform_engines(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            self.assertEqual(dependencies.validate(root), "5.22.0")

    def test_rejects_missing_or_empty_platform_engine(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            (root / dependencies.REQUIRED_FILES[2]).unlink()
            with self.assertRaisesRegex(ValueError, "Prisma engine is missing"):
                dependencies.validate(root)

    def test_rejects_mismatched_prisma_package_versions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            manifest = root / "node_modules/@prisma/engines/package.json"
            manifest.write_text(json.dumps({"version": "5.23.0"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "versions do not agree"):
                dependencies.validate(root)


if __name__ == "__main__":
    unittest.main()
