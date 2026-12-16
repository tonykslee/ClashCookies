#!/usr/bin/env python3
"""Run named unittest cases and fail if any requested case is skipped."""

from __future__ import annotations

import sys
from pathlib import Path
from types import ModuleType
import unittest


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
# The repository's tests directory is a namespace package (no __init__.py).
# Pin its search path so an unrelated installed `tests` package cannot shadow it.
test_namespace = ModuleType("tests")
test_namespace.__path__ = [str(ROOT / "tests")]
sys.modules["tests"] = test_namespace


def main(names: list[str]) -> int:
    if not names:
        print("at least one unittest name is required", file=sys.stderr)
        return 2
    suite = unittest.defaultTestLoader.loadTestsFromNames(names)
    expected = suite.countTestCases()
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.skipped:
        print("required deployment verification cases may not be skipped:", file=sys.stderr)
        for test, reason in result.skipped:
            print(f"  {test}: {reason}", file=sys.stderr)
        return 1
    if result.testsRun != expected or not result.wasSuccessful():
        print(f"required test count mismatch: expected {expected}, ran {result.testsRun}", file=sys.stderr)
        return 1
    print(f"Required unittest cases passed: {result.testsRun}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
