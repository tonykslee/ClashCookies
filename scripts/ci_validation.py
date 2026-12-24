#!/usr/bin/env python3
"""Conservative path-based CI classification."""

from __future__ import annotations

import argparse
import hashlib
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
    # NUL delimiters preserve spaces, tabs, Unicode and newlines in Git paths.
    raw = subprocess.run(
        ["git", "diff", "--name-status", "-z", "--find-renames", "--find-copies", base, head],
        cwd=root, check=True, capture_output=True,
    ).stdout
    if not raw:
        return []
    if not raw.endswith(b"\0"):
        raise ValueError("unterminated git diff output")
    fields = iter(raw[:-1].decode("utf-8").split("\0"))
    entries = []
    for status in fields:
        if not re.fullmatch(r"(?:[AMDTUXB](?:[0-9]{1,3})?|[RC][0-9]{1,3})", status):
            raise ValueError("ambiguous git diff status")
        paths = [next(fields, "") for _ in range(2 if status[0] in "RC" else 1)]
        if not all(paths):
            raise ValueError("missing git diff path")
        entries.append((status, paths))
    return entries


def _path_classification(entries: list[tuple[str, list[str]]]) -> tuple[str, str]:
    files = [path for _status, paths in entries for path in paths]
    if any(status[0] not in {"M", "A"} for status, _paths in entries):
        return "high-risk", "deletions, renames, copies or type changes require full validation"
    if all(_DOC.fullmatch(path) for path in files):
        return "docs-only", "all changed paths are narrowly recognized documentation"
    risky = [path for path in files if not _DOC.fullmatch(path) and not _is_ordinary_path(path)]
    if risky:
        return "high-risk", f"high-risk or unknown path: {risky[0]}"
    return "ordinary", "only ordinary application, unit test and documentation paths changed"


def _validation_evidence_sha(base: str, tree: str, entries: list[tuple[str, list[str]]], profile: str) -> str:
    """Fingerprint the exact tree, cumulative inputs and integration profile tested."""
    payload = {
        "baseSha": base.lower(),
        "treeSha": tree.lower(),
        "changedEntries": sorted((status, tuple(paths)) for status, paths in entries),
        "integrationProfile": profile,
    }
    encoded = json.dumps(payload, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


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
        "version": 4,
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

        validation_base_proven = False
        # PRs targeting dev and dev pushes use the same cumulative main input
        # range. This keeps the profile and evidence fingerprint equivalent.
        if dev_push:
            base = _git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
            result["baseSha"] = base
            validation_base_proven = True
        elif event == "pull_request" and pr_base_ref == "dev":
            try:
                cumulative_base = _git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
                if _SHA.fullmatch(cumulative_base):
                    base = cumulative_base
                    result["baseSha"] = base
                    validation_base_proven = True
            except (OSError, subprocess.CalledProcessError):
                # Without cumulative main context the existing PR profile stays
                # intact, but no reuse fingerprint is emitted.
                pass
        if not base or not _SHA.fullmatch(base) or base == "0" * 40:
            raise ValueError("base SHA is missing or is an initial push")
        entries = _changed_entries(root, base, head)
        if not entries:
            raise ValueError("empty change range is ambiguous")
        result["changedFiles"] = [path for _status, paths in entries for path in paths]
        classification, reason = _path_classification(entries)
        result["classification"] = classification
        result["reasons"] = [reason]

        if event == "pull_request" and pr_base_ref == "dev" and _SHA.fullmatch(base):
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
        if event == "pull_request" and pr_base_ref == "dev" and validation_base_proven:
            # The range already uses main as its base. Docs-only PRs keep their
            # established lightweight check, but cannot prove dev push coverage.
            result["validationBaseSha"] = base
            result["evidenceSha"] = _validation_evidence_sha(
                base, result["treeSha"], entries, result["integrationProfile"]
            )
        elif dev_push and classification in {"docs-only", "ordinary", "high-risk"}:
            result["validationBaseSha"] = base
            result["evidenceSha"] = _validation_evidence_sha(
                base, result["treeSha"], entries, result["integrationProfile"]
            )
        return result
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        result["reasons"] = [f"classification unavailable; full validation required: {error}"]
        return result


def dev_validation_inputs(root: Path, base: str, head: str) -> tuple[str, str]:
    """Recompute the profile and fingerprint a dev revision was validated under.

    ``base`` is the main commit that was current then. Mirrors the dev push branch
    of ``classify_changes``; anything unclassifiable raises.
    """
    if not _SHA.fullmatch(base) or not _SHA.fullmatch(head):
        raise ValueError("base and head must be immutable commits")
    tree = _git(root, "rev-parse", f"{head}^{{tree}}")
    entries = _changed_entries(root, base, head)
    if not entries:
        raise ValueError("empty change range is ambiguous")
    classification, _reason = _path_classification(entries)
    profile = ORDINARY_INTEGRATION_PROFILE if classification in {"docs-only", "ordinary"} else FULL_INTEGRATION_PROFILE
    return profile, _validation_evidence_sha(base, tree, entries, profile)


# Markdown read by tests is an executable validation input.
_DOCUMENTATION_INPUTS = {"docs/ticket-shortcuts-and-search.md"}
# The CI/CD plan defines mandatory validation and release gates; changes to it
# receive the complete GitLab profile even when the changed file is Markdown.
_FULL_VALIDATION_INPUTS = {"docs/ci-cd-plan.md"}
_OBSERVABILITY_INPUTS = {
    "src/helper/logRedaction.ts",
    "src/listeners/interactionCreate.ts",
    "tests/victorialogsObservability.test.ts",
    "tests/interactionCreate.test.ts",
}
_DEPLOYMENT_FIXTURE = "tests/fixtures/deploy-prod-readiness-harness.sh"
_DATABASE_PATH = re.compile(r"^(?:prisma/|src/.*(?:database|prisma|migration|schema)|tests/.*(?:postgres|migration|database))")
_VERIFY_CONTEXTS = ("feature", "integration", "promotion", "release", "scheduled")
_DEPLOYMENT_LIFECYCLE_PATHS = {
    "scripts/deploy_prod.py",
    "scripts/durable_activation_transaction.py",
    "scripts/durable_artifact_retention.py",
    "scripts/immutable_runtime_lifecycle.py",
    "scripts/production_wrapper_immutable_runtime.py",
    "scripts/migration_compatibility.py",
    "scripts/build-runtime-artifact.sh",
    "scripts/ci_validation.py",
    "scripts/prepare-deployment-lifecycle-fixture.py",
    "scripts/verify-deployment-lifecycle.sh",
    "scripts/prepare-lifecycle-test-images.sh",
    "scripts/gitlab-lifecycle-select.sh",
    "scripts/gitlab-lifecycle-artifact.sh",
    "scripts/verify_runtime_build_dependencies.py",
    "scripts/verify-ci.sh",
    "scripts/run_required_unittest.py",
    ".gitlab-ci.yml",
    "tests/test_durable_activation_transaction.py",
    "tests/test_durable_activation_transaction_integration.py",
    "tests/test_durable_artifact_retention.py",
    "tests/test_immutable_runtime_lifecycle.py",
    "tests/test_migration_compatibility.py",
    "tests/test_production_wrapper_immutable_runtime.py",
    "tests/test_host_transition_integration.py",
    "tests/test_runtime_build_dependencies.py",
    "docs/ci-cd-plan.md",
}


def deployment_lifecycle_path(path: str) -> bool:
    """Return whether a changed path requires named deployment scenarios."""
    return path in _DEPLOYMENT_LIFECYCLE_PATHS


def verification_profile(root: Path, context: str, base: str, head: str) -> str:
    """Select GitLab coverage without changing the historical GitHub contract."""
    if context not in _VERIFY_CONTEXTS:
        raise ValueError("unknown validation context")
    if not _SHA.fullmatch(head):
        raise ValueError("head must be an immutable commit")
    _git(root, "rev-parse", "--verify", f"{head}^{{commit}}")
    if context in {"promotion", "release", "scheduled"}:
        return "full"
    try:
        if not _SHA.fullmatch(base) or base == "0" * 40:
            return "full"
        _git(root, "merge-base", "--is-ancestor", base, head)
        entries = _changed_entries(root, base, head)
        if not entries:
            return "full"
        paths = [path for _status, changed_paths in entries for path in changed_paths]
        if any(status[0] not in {"A", "M"} for status, _paths in entries):
            return "full"
        if any(path in _FULL_VALIDATION_INPUTS for path in paths):
            return "full"
        scopes = set()
        for path in paths:
            if path == _DEPLOYMENT_FIXTURE:
                scopes.add("deployment")
            elif path in _OBSERVABILITY_INPUTS or path.startswith(("ops/observability/", "ops/ingress/")):
                scopes.add("observability")
            elif _DATABASE_PATH.search(path):
                scopes.add("database")
            elif _DOC.fullmatch(path) and path in _DOCUMENTATION_INPUTS:
                scopes.add("application")
            elif _DOC.fullmatch(path) and path not in _DOCUMENTATION_INPUTS:
                continue
            elif _is_ordinary_path(path):
                scopes.add("application")
            else:
                return "full"
        if scopes and scopes <= {"deployment", "application", "database", "observability"}:
            if scopes == {"deployment"}:
                return "deployment"
            if scopes == {"application"}:
                return "application"
            return "full"
        classification, _ = _path_classification(entries)
        if classification not in {"docs-only", "ordinary"}:
            return "full"
        paths = [paths[0] for _status, paths in entries]
        if any(any(ord(char) < 32 for char in path) for path in paths):
            return "full"
        tree = _git(root, "--literal-pathspecs", "ls-tree", "-r", "-z", head, "--", *paths)
        blobs = tree.split("\0")[:-1]
        if len(blobs) != len(paths) or any(
            not entry.startswith(("100644 blob ", "100755 blob ")) for entry in blobs
        ):
            return "full"
        if (
            classification == "docs-only"
            and all(entry.startswith("100644 blob ") for entry in blobs)
            and all(path.endswith(".md") and path not in _DOCUMENTATION_INPUTS for path in paths)
        ):
            return "docs"
        return "application"
    except (OSError, subprocess.CalledProcessError, ValueError):
        return "full"


def requires_deployment_lifecycle_integration(root: Path, base: str, head: str) -> bool:
    """Select named Linux deployment scenarios only for lifecycle-sensitive changes."""
    if not _SHA.fullmatch(head) or not _SHA.fullmatch(base) or base == "0" * 40:
        return True
    try:
        _git(root, "merge-base", "--is-ancestor", base, head)
        entries = _changed_entries(root, base, head)
        if not entries:
            return True
        if any(status[0] not in {"A", "M"} for status, _ in entries):
            return True
        return any(path in _DEPLOYMENT_LIFECYCLE_PATHS for _status, paths in entries for path in paths)
    except (OSError, subprocess.CalledProcessError, ValueError):
        # An unknown range must not silently omit the mandatory lifecycle gate.
        return True


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("classify", "verify-profile", "requires-deployment-lifecycle"))
    parser.add_argument("--context", choices=_VERIFY_CONTEXTS)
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
    if args.command == "verify-profile":
        print(verification_profile(Path(args.root).resolve(), args.context, args.base or "", args.head or ""))
        return 0
    if args.command == "requires-deployment-lifecycle":
        print(str(requires_deployment_lifecycle_integration(Path(args.root).resolve(), args.base or "", args.head or "")).lower())
        return 0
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
