#!/usr/bin/env python3
"""Check that test cases from reviewed source refs remain in an integration candidate."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path


TEST_FILE = re.compile(r"^(?:tests/|.*(?:\.test|\.spec)\.)")
TEST_NAME = re.compile(
    r"(?:\b(?:it|test)\s*\(\s*(['\"`])([^'\"`\n]+)\1|\bdef\s+(test_[A-Za-z0-9_]+)\s*\()"
)
MODIFIER_TEST_NAME = re.compile(
    r"\b(?:it|test)\.(?:skipIf|only|skip)\([\s\S]*?\)\s*\(\s*(['\"`])([^'\"`\n]+)\1"
)
EACH_TEST_NAME = re.compile(
    r"\b(?:it|test)\.each\([\s\S]*?\)\s*\(\s*(['\"`])([^'\"`\n]+)\1"
)


def git(*args: str, cwd: Path | None = None) -> str:
    """Run a read-only Git command and return trimmed stdout."""
    return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.PIPE).strip()


def test_names(text: str) -> set[str]:
    """Extract direct, modified, parameterized and Python unittest case names."""
    names: set[str] = set()
    for match in TEST_NAME.finditer(text):
        names.add(match.group(2) or match.group(3))
    for pattern in (MODIFIER_TEST_NAME, EACH_TEST_NAME):
        names.update(match.group(2) for match in pattern.finditer(text))
    return names


def changed_test_files(base: str, source: str, cwd: Path | None = None) -> list[str]:
    """List test files changed between the common base and a reviewed source ref."""
    paths = git("diff", "--name-only", "--diff-filter=ACMRTD", f"{base}...{source}", cwd=cwd).splitlines()
    return [path for path in paths if TEST_FILE.search(path)]


def read_at(ref: str, path: str, cwd: Path | None = None) -> str | None:
    """Read a path from a Git ref, returning None when that ref deleted the path."""
    result = subprocess.run(
        ["git", "show", f"{ref}:{path}"], cwd=cwd, text=True, capture_output=True, check=False
    )
    return result.stdout if result.returncode == 0 else None


def load_justifications(path: str | None) -> set[tuple[str, str, str]]:
    """Load nonempty, reviewer-authored TSV reasons for intentional missing tests."""
    if path is None:
        return set()
    entries: set[tuple[str, str, str]] = set()
    for number, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = line.split("\t", 3)
        if len(parts) != 4 or not all(part.strip() for part in parts):
            raise ValueError(f"{path}:{number}: expected source<TAB>test-path<TAB>test-name-or-*<TAB>reason")
        entries.add((parts[0].strip(), parts[1].strip(), parts[2].strip()))
    return entries


def check(
    base: str,
    candidate: str,
    sources: list[str],
    justifications: set[tuple[str, str, str]],
    cwd: Path | None = None,
) -> list[str]:
    """Return missing test files or case names from source refs not preserved by candidate."""
    missing: list[str] = []
    for source in sources:
        for path in changed_test_files(base, source, cwd):
            base_text = read_at(base, path, cwd)
            source_text = read_at(source, path, cwd)
            candidate_text = read_at(candidate, path, cwd)
            source_names = test_names(source_text or "")
            base_names = test_names(base_text or "")
            if candidate_text is None:
                key = (source, path, "*")
                if key not in justifications:
                    missing.append(f"{source}: {path} (test file missing)")
                continue
            candidate_names = test_names(candidate_text)

            def justified(name: str) -> bool:
                """Accept a case-specific reason or an explicit whole-file reason."""
                return (source, path, name) in justifications or (source, path, "*") in justifications

            for name in sorted(source_names):
                if name not in candidate_names and not justified(name):
                    missing.append(f"{source}: {path}: {name}")
            for name in sorted(base_names - source_names):
                if name not in candidate_names and not justified(name):
                    missing.append(f"{source}: {path}: removed test {name} needs justification")
    return missing


def main() -> int:
    """Run the preservation check and return a distinct pass, fail or error status."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="common integration base commit")
    parser.add_argument("--candidate", default="HEAD", help="exact integrated candidate ref")
    parser.add_argument("--source", action="append", required=True, help="reviewed source ref; repeat per slice")
    parser.add_argument("--justifications", help="reviewed TSV entries for intentionally removed/replaced tests")
    args = parser.parse_args()
    try:
        justifications = load_justifications(args.justifications)
        missing = check(args.base, args.candidate, args.source, justifications)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Integration test preservation check could not complete: {error}", file=sys.stderr)
        return 2
    if missing:
        print("Missing reviewed source tests in integration candidate:", file=sys.stderr)
        print("\n".join(f"- {item}" for item in missing), file=sys.stderr)
        print("Add a reviewed TSV justification only for intentional removals or replacements.", file=sys.stderr)
        return 1
    print(f"Integration test preservation passed for {len(args.source)} source ref(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
