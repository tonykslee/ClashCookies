#!/usr/bin/env python3
"""Check that named test declarations from reviewed refs remain in a candidate."""

from __future__ import annotations

import argparse
from collections import Counter
import re
import subprocess
import sys
from pathlib import Path


TEST_FILE = re.compile(r"^(?:tests/|.*(?:\.test|\.spec)\.)")
DIRECT_CASE = re.compile(r"\b(?:it|test)(?:\.only)?\s*\(\s*(['\"`])([^'\"`\n]+)\1")
SKIP_CASE = re.compile(r"\b(?:it|test)\.skip\s*\(\s*(['\"`])([^'\"`\n]+)\1")
SKIP_IF_CASE = re.compile(
    r"\b(?:it|test)\.skipIf\([\s\S]*?\)\s*\(\s*(['\"`])([^'\"`\n]+)\1"
)
EACH_CASE = re.compile(r"\b(?:it|test)\.each\([\s\S]*?\)\s*\(\s*(['\"`])([^'\"`\n]+)\1")
PYTHON_CASE = re.compile(r"\bdef\s+(test_[A-Za-z0-9_]+)\s*\(")


def git(*args: str, cwd: Path | None = None) -> str:
    """Run a read-only Git command and return trimmed stdout."""
    return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.PIPE).strip()


def test_declarations(text: str) -> Counter[tuple[str, str, str]]:
    """Count direct, parameterized and Python declarations by format and status."""
    declarations: Counter[tuple[str, str, str]] = Counter()
    declarations.update(("direct", match.group(2), "active") for match in DIRECT_CASE.finditer(text))
    declarations.update(("direct", match.group(2), "skipped") for match in SKIP_CASE.finditer(text))
    declarations.update(("direct", match.group(2), "conditional") for match in SKIP_IF_CASE.finditer(text))
    declarations.update(("each", match.group(2), "active") for match in EACH_CASE.finditer(text))
    declarations.update(("python", match.group(1), "active") for match in PYTHON_CASE.finditer(text))
    return declarations


def counts_by_case(
    declarations: Counter[tuple[str, str, str]], status: str | None = None
) -> Counter[tuple[str, str]]:
    """Aggregate declaration counts by format and label, optionally by execution status."""
    counts: Counter[tuple[str, str]] = Counter()
    for (kind, name, case_status), count in declarations.items():
        if status is None or case_status == status:
            counts[(kind, name)] += count
    return counts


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


def validate_refs(base: str, candidate: str, sources: list[str], cwd: Path | None = None) -> None:
    """Fail closed unless the base, candidate and every source ref resolve to commits."""
    refs = [("base", base), ("candidate", candidate)] + [("source", source) for source in sources]
    for label, ref in refs:
        result = subprocess.run(
            ["git", "rev-parse", "--verify", f"{ref}^{{commit}}"],
            cwd=cwd,
            text=True,
            capture_output=True,
            check=False,
        )
        if result.returncode != 0:
            raise ValueError(f"{label} ref does not resolve to a commit: {ref}")


def load_justifications(path: str | None) -> set[tuple[str, str, str]]:
    """Load nonempty TSV reasons for intentional missing declarations."""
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
    """Return test files or declaration counts from source refs not preserved by candidate."""
    validate_refs(base, candidate, sources, cwd)
    missing: list[str] = []
    for source in sources:
        for path in changed_test_files(base, source, cwd):
            base_text = read_at(base, path, cwd)
            source_text = read_at(source, path, cwd)
            candidate_text = read_at(candidate, path, cwd)
            base_declarations = test_declarations(base_text or "")
            source_declarations = test_declarations(source_text or "")
            if candidate_text is None:
                if (source, path, "*") not in justifications:
                    missing.append(f"{source}: {path} (test file missing)")
                continue

            candidate_declarations = test_declarations(candidate_text)
            base_totals = counts_by_case(base_declarations)
            source_totals = counts_by_case(source_declarations)
            candidate_totals = counts_by_case(candidate_declarations)
            source_active = counts_by_case(source_declarations, "active")
            source_skipped = counts_by_case(source_declarations, "skipped")
            candidate_active = counts_by_case(candidate_declarations, "active")
            candidate_skipped = counts_by_case(candidate_declarations, "skipped")

            def justified(name: str) -> bool:
                """Accept a case-specific reason or an explicit whole-file reason."""
                return (source, path, name) in justifications or (source, path, "*") in justifications

            case_keys = set(source_totals) | set(candidate_totals) | set(base_totals)
            for kind, name in sorted(case_keys):
                source_total = source_totals[(kind, name)]
                candidate_total = candidate_totals[(kind, name)]
                if candidate_total < source_total and not justified(name):
                    count = source_total - candidate_total
                    noun = "declaration" if count == 1 else "declarations"
                    missing.append(f"{source}: {path}: {name} ({count} {noun} missing)")

                converted = min(
                    max(0, source_active[(kind, name)] - candidate_active[(kind, name)]),
                    max(0, candidate_skipped[(kind, name)] - source_skipped[(kind, name)]),
                )
                if converted and not justified(name):
                    noun = "declaration" if converted == 1 else "declarations"
                    missing.append(
                        f"{source}: {path}: {name} "
                        f"({converted} active {noun} converted to skipped)"
                    )
                if (
                    candidate_total < base_totals[(kind, name)]
                    and source_total < base_totals[(kind, name)]
                    and not justified(name)
                ):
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
