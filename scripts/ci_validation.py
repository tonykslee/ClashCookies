#!/usr/bin/env python3
"""Conservative path-based CI classification."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any


DOCS_ONLY_PROFILE = "docs-only-pr"
FULL_PUSH_PROFILE = "full-push"
ORDINARY_PROFILE = "ordinary-application"
HIGH_RISK_PROFILE = "high-risk-or-unknown"
ORDINARY_INTEGRATION_PROFILE = "ordinary-smoke"
FULL_INTEGRATION_PROFILE = "full"
PROMOTION_PROFILE = "promotion-pr"

_SHA = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)
_DOC = re.compile(r"^(?:docs/(?:.*/)?[^/]+\.(?:md|mdx)|README\.md|CHANGELOG\.md|CONTRIBUTING\.md)$")
# Only these shapes can be ordinary. Every other path is unknown and receives
# full validation, so new areas are covered until deliberately listed here.
_ORDINARY = re.compile(
    r"^(?:src/(?:commands|helper|listeners|services|utils)/.+\.ts"
    r"|src/Commands?\.ts"
    r"|tests/.+\.(?:test|spec)\.[cm]?[jt]sx?)$"
)
# Individually verified files outside the ordinary shapes: no runtime, startup,
# deployment or migration code imports them, and the lifecycle rehearsals never
# run them. List exact paths only, never a directory.
_ISOLATED_FILES = {
    "ops/backup/README.md",
    "scripts/backup-freshness-monitor.js",
    "src/scripts/diagnoseNativeHeatMapRef.ts",
    "src/scripts/importHistoricalWars.ts",
    "src/scripts/recoverUnarchivedWars.ts",
    "tests/helpers/fakeRetainedObservationDb.ts",
}
# Startup/shutdown, database initialization, migration and deployment inputs
# that live inside otherwise ordinary directories.
_HIGH_RISK_FILES = {"src/listeners/ready.ts"}
_HIGH_RISK_TOKENS = (
    "bootstrap", "database", "deploy", "healthcheck", "migration", "mirrorsync",
    "prisma", "provenance", "runtime", "schema", "shutdown", "startup",
)
_HIGH_RISK_TEST_TOKENS = ("docker", "e2e", "integration")


def _run(command: list[str], *, cwd: Path | None = None) -> str:
    result = subprocess.run(command, cwd=cwd, check=True, text=True, capture_output=True)
    return result.stdout.strip()


def _git(root: Path, *arguments: str) -> str:
    return _run(["git", *arguments], cwd=root)


def _is_ordinary_path(path: str) -> bool:
    if path in _ISOLATED_FILES:
        return True
    if path in _HIGH_RISK_FILES or not _ORDINARY.fullmatch(path):
        return False
    lowered = path.lower()
    tokens = _HIGH_RISK_TOKENS + (_HIGH_RISK_TEST_TOKENS if lowered.startswith("tests/") else ())
    return not any(token in lowered for token in tokens)


def _changed_entries(root: Path, base: str, head: str) -> list[tuple[str, list[str]]]:
    raw = _git(root, "diff", "--name-status", "--find-renames", "--find-copies", base, head)
    entries: list[tuple[str, list[str]]] = []
    for line in raw.splitlines():
        if not line:
            continue
        fields = line.split("\t")
        if len(fields) < 2:
            raise ValueError("git diff returned an ambiguous change entry")
        entries.append((fields[0], fields[1:]))
    return entries


def _path_classification(entries: list[tuple[str, list[str]]]) -> tuple[str, str]:
    files = [path.replace("\\", "/") for _status, paths in entries for path in paths]
    if any(status[0] not in {"M", "A"} for status, _paths in entries):
        return "high-risk", "deletions, renames, copies or type changes require full validation"
    if all(_DOC.fullmatch(path) for path in files):
        return "docs-only", "all changed paths are narrowly recognized documentation"
    risky = [path for path in files if not _DOC.fullmatch(path) and not _is_ordinary_path(path)]
    if risky:
        return "high-risk", f"high-risk or unknown path: {risky[0]}"
    return "ordinary", "only ordinary application, unit test and documentation paths changed"


def classify_changes(
    *,
    root: Path,
    base: str | None,
    head: str,
    event: str,
    ref_name: str | None = None,
    pr_base_ref: str | None = None,
    pr_head_ref: str | None = None,
    pr_head_sha: str | None = None,
    pr_head_repository: str | None = None,
    repository: str | None = None,
) -> dict[str, Any]:
    dev_push = event == "push" and ref_name == "dev"
    result: dict[str, Any] = {
        "contract": "clashcookies.ci-validation-classification",
        "version": 3,
        "event": event,
        "baseSha": base,
        "headSha": head,
        "classification": "unknown",
        "profile": FULL_PUSH_PROFILE if event == "push" else HIGH_RISK_PROFILE,
        "integrationProfile": FULL_INTEGRATION_PROFILE,
        "runFull": True,
        "changedFiles": [],
        "reasons": [],
    }
    try:
        if not _SHA.fullmatch(head):
            raise ValueError("head SHA is not immutable")
        result["treeSha"] = _git(root, "rev-parse", f"{head}^{{tree}}")

        # A same-repository dev -> main promotion adds nothing to dev only when
        # the tested merge tree is the dev head tree. This proves nothing about
        # dev's own validation; the main push runs fresh CI before candidate use.
        if (
            event == "pull_request"
            and pr_base_ref == "main"
            and pr_head_ref == "dev"
            and repository
            and pr_head_repository == repository
            and pr_head_sha
            and _SHA.fullmatch(pr_head_sha)
            and _git(root, "rev-parse", f"{pr_head_sha}^{{tree}}") == result["treeSha"]
        ):
            result.update(classification="promotion", profile=PROMOTION_PROFILE, integrationProfile=PROMOTION_PROFILE, runFull=False)
            result["reasons"] = ["same-repository dev to main promotion whose merge tree equals the dev head tree"]
            return result

        # A dev push carries every unreleased change, so its risk is measured
        # against main rather than against the previous dev push.
        if dev_push:
            base = _git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
            result["baseSha"] = base
        if not base or not _SHA.fullmatch(base) or base == "0" * 40:
            raise ValueError("base SHA is missing or is an initial push")
        entries = _changed_entries(root, base, head)
        if not entries:
            raise ValueError("empty change range is ambiguous")
        result["changedFiles"] = [path.replace("\\", "/") for _status, paths in entries for path in paths]
        classification, reason = _path_classification(entries)
        result["classification"] = classification
        result["reasons"] = [reason]

        if event == "pull_request" and pr_base_ref == "dev":
            if classification == "docs-only":
                result.update(profile=DOCS_ONLY_PROFILE, integrationProfile=DOCS_ONLY_PROFILE, runFull=False)
            elif classification == "ordinary":
                result.update(profile=ORDINARY_PROFILE, integrationProfile=ORDINARY_INTEGRATION_PROFILE)
        elif dev_push and classification in {"docs-only", "ordinary"}:
            result.update(profile=ORDINARY_PROFILE, integrationProfile=ORDINARY_INTEGRATION_PROFILE)
            result["reasons"] = [f"cumulative dev-against-main change: {reason}"]
        elif event == "pull_request":
            result["reasons"].append("only dev pull requests and dev promotions may reduce validation")
        else:
            result["reasons"].append("this push retains the complete validation profile")
        return result
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        result["reasons"] = [f"classification unavailable; full validation required: {error}"]
        return result


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("classify",))
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument("--event")
    parser.add_argument("--ref-name")
    parser.add_argument("--pr-base-ref")
    parser.add_argument("--pr-head-ref")
    parser.add_argument("--pr-head-sha")
    parser.add_argument("--pr-head-repository")
    parser.add_argument("--repository")
    parser.add_argument("--root", default=".")
    args = parser.parse_args(argv)
    value = classify_changes(
        root=Path(args.root).resolve(),
        base=args.base,
        head=args.head or os.environ.get("GITHUB_SHA", ""),
        event=args.event or os.environ.get("GITHUB_EVENT_NAME", "unknown"),
        ref_name=args.ref_name,
        pr_base_ref=args.pr_base_ref,
        pr_head_ref=args.pr_head_ref,
        pr_head_sha=args.pr_head_sha,
        pr_head_repository=args.pr_head_repository,
        repository=args.repository,
    )
    print(json.dumps(value, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
