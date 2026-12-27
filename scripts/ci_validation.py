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
STATIC_WEBSITE_PROFILE = "static-website-pr"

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

# Exact static website inputs that have dedicated validation below. Caddy
# fragments, the research intake service, and new paths stay outside this
# allowlist so route, API, Docker, and unknown changes retain full CI.
_LEGAL_WEBSITE_FILES = {
    "ops/legal-pages/README.md", "ops/legal-pages/account.css", "ops/legal-pages/account.html",
    "ops/legal-pages/account.js", "ops/legal-pages/changelog.html", "ops/legal-pages/dusk.css",
    "ops/legal-pages/dusk.svg", "ops/legal-pages/favicon.svg", "ops/legal-pages/home.css",
    "ops/legal-pages/home.js", "ops/legal-pages/index.html", "ops/legal-pages/preview.py",
    "ops/legal-pages/privacy.html", "ops/legal-pages/site-config.js", "ops/legal-pages/site.js",
    "ops/legal-pages/terms.html", "ops/legal-pages/test_preview.py",
    "ops/legal-pages/fonts/LICENSE-anybody-OFL.txt", "ops/legal-pages/fonts/LICENSE-instrument-OFL.txt",
    "ops/legal-pages/fonts/anybody.woff2", "ops/legal-pages/fonts/instrument.woff2",
}
_WEIGHTS_WEBSITE_FILES = {
    "ops/weights/README.md", "ops/weights/active-build-art.mjs", "ops/weights/active-build-art.test.mjs",
    "ops/weights/active-build-format.mjs", "ops/weights/active-build-format.test.mjs", "ops/weights/app.mjs",
    "ops/weights/asset-map.mjs", "ops/weights/dusk.css", "ops/weights/favicon.svg",
    "ops/weights/import-core.mjs", "ops/weights/import.mjs", "ops/weights/import.test.mjs",
    "ops/weights/index.html", "ops/weights/inventory-weight-data.mjs", "ops/weights/lab.css",
    "ops/weights/level-art.mjs", "ops/weights/level-art.test.mjs", "ops/weights/measurement.mjs",
    "ops/weights/measurement.test.mjs", "ops/weights/model.mjs", "ops/weights/model.test.mjs",
    "ops/weights/preview.py", "ops/weights/recommend.mjs", "ops/weights/recommend.test.mjs",
    "ops/weights/styles.css", "ops/weights/test_preview.py", "ops/weights/weight-data.mjs",
    "ops/weights/weight-data.test.mjs",
    "ops/weights/local-assets/manifest.mjs", "ops/weights/local-assets/manifest.test.mjs",
    "ops/weights/local-assets/private-art.mjs", "ops/weights/local-assets/private-art.test.mjs",
    "ops/weights/local-assets/public-art.mjs", "ops/weights/local-assets/public-art.test.mjs",
    "ops/weights/local-assets/public-package.mjs", "ops/weights/local-assets/public-package.test.mjs",
    "ops/weights/local-assets/representative-manifest.mjs",
    "ops/weights/local-assets/representative-manifest.test.mjs",
    "ops/weights/fonts/LICENSE-anybody-OFL.txt", "ops/weights/fonts/LICENSE-instrument-OFL.txt",
    "ops/weights/fonts/anybody.woff2", "ops/weights/fonts/instrument.woff2",
    "ops/weights/assets/fankit/manifest.json",
    *(f"ops/weights/assets/fankit/{name}" for name in (
        "firecrackerTower-1.webp", "firecrackerTower-2.webp", "scattershot-1.webp", "scattershot-2.webp",
        "scattershot-3.webp", "scattershot-4.webp", "scattershot-5.webp", "scattershot-6.webp",
        "scattershot-7.webp", "spikyTower-1.webp", "spikyTower-2.webp", "xBow-13.webp", "xBow-14.webp",
    )),
    *(f"ops/weights/previews/{name}.png" for name in (
        "desktop-fastest", "desktop", "mobile", "storage-th10-desktop", "storage-th10-mobile",
    )),
}


def _static_website(path: str) -> str | None:
    """Return a dedicated static-site test scope for an exact safe path."""
    if path in _LEGAL_WEBSITE_FILES:
        return "legal-pages"
    if path in _WEIGHTS_WEBSITE_FILES:
        return "weights"
    return None


def _static_site_profile(entries: list[tuple[str, list[str]]]) -> str:
    """Return a stable site list only when every input is a safe add/modify."""
    if not entries or any(status not in {"A", "M"} for status, _paths in entries):
        return ""
    sites = set()
    for _status, paths in entries:
        for path in paths:
            site = _static_website(path)
            if site:
                sites.add(site)
            elif _DOC.fullmatch(path):
                continue
            else:
                return ""
    return ",".join(site for site in ("legal-pages", "weights") if site in sites)


def _static_site_tests(entries: list[tuple[str, list[str]]]) -> str:
    """Select site checks for positive website changes in a mixed full run."""
    if any(status not in {"A", "M"} for status, _paths in entries):
        return ""
    sites = {
        site
        for _status, paths in entries
        for path in paths
        if (site := _static_website(path)) is not None
    }
    return ",".join(site for site in ("legal-pages", "weights") if site in sites)


def _pr_test_merge(root: Path, base: str, head: str, pr_head_sha: str | None) -> bool:
    """Prove that the checkout is GitHub's exact base/head test merge."""
    if not _SHA.fullmatch(base) or pr_head_sha is not None and not _SHA.fullmatch(pr_head_sha):
        return False
    try:
        fields = _git(root, "rev-list", "--parents", "-n", "1", head).split()
    except (OSError, subprocess.CalledProcessError):
        return False
    return (
        len(fields) == 3 and fields[0] == head and fields[1] == base
        and (pr_head_sha is None or fields[2] == pr_head_sha)
    )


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
        "staticSiteProfile": "",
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
        pr_relative = event == "pull_request" and pr_base_ref == "dev"
        pr_entries: list[tuple[str, list[str]]] | None = None
        # PR execution uses only its exact base-to-tested-merge diff. The
        # cumulative main range remains a separate input for reuse evidence.
        if pr_relative:
            if not _pr_test_merge(root, base or "", head, pr_head_sha):
                raise ValueError("pull request checkout is not the exact base/head test merge")
            pr_entries = _changed_entries(root, base or "", head)
            if not pr_entries:
                raise ValueError("empty pull request range is ambiguous")

        if dev_push:
            base = _git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
            result["baseSha"] = base
            validation_base_proven = True
        elif pr_relative:
            try:
                cumulative_base = _git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
                if _SHA.fullmatch(cumulative_base):
                    result["validationBaseSha"] = cumulative_base
                    validation_base_proven = True
            except (OSError, subprocess.CalledProcessError):
                # Without cumulative main context the existing PR profile stays
                # intact, but no reuse fingerprint is emitted.
                pass
        if not pr_relative and (not base or not _SHA.fullmatch(base) or base == "0" * 40):
            raise ValueError("base SHA is missing or is an initial push")

        entries = pr_entries if pr_entries is not None else _changed_entries(root, base or "", head)
        if not entries:
            raise ValueError("empty change range is ambiguous")
        result["changedFiles"] = [path for _status, paths in entries for path in paths]
        classification, reason = _path_classification(entries)
        result["classification"] = classification
        result["reasons"] = [reason]

        static_sites = _static_site_profile(entries) if pr_relative else ""
        static_tests = _static_site_tests(entries)
        if static_tests:
            result["staticSiteProfile"] = static_tests

        validation_entries: list[tuple[str, list[str]]] | None = None
        validation_profile = FULL_INTEGRATION_PROFILE
        if dev_push:
            validation_entries = entries
        elif pr_relative and validation_base_proven:
            validation_entries = _changed_entries(root, result["validationBaseSha"], head)
        if validation_entries:
            cumulative_class, _cumulative_reason = _path_classification(validation_entries)
            if cumulative_class in {"docs-only", "ordinary"}:
                validation_profile = ORDINARY_INTEGRATION_PROFILE

        if pr_relative:
            result["integrationProfile"] = validation_profile
            if static_sites:
                result.update(
                    classification="static-website",
                    profile=STATIC_WEBSITE_PROFILE,
                    prIntegrationProfile=STATIC_WEBSITE_PROFILE,
                    runFull=False,
                    reasons=["exact PR-relative changes are limited to recognized static website inputs"],
                )
            elif classification == "docs-only":
                result.update(
                    profile=DOCS_ONLY_PROFILE,
                    prIntegrationProfile=DOCS_ONLY_PROFILE,
                    runFull=False,
                )
            elif classification == "ordinary":
                result.update(
                    profile=ORDINARY_PROFILE,
                    prIntegrationProfile=ORDINARY_INTEGRATION_PROFILE,
                )
            else:
                result["prIntegrationProfile"] = FULL_INTEGRATION_PROFILE
            if validation_base_proven and validation_entries:
                validation_tree = result["treeSha"]
                result["evidenceSha"] = _validation_evidence_sha(
                    result["validationBaseSha"], validation_tree, validation_entries, validation_profile
                )
        elif dev_push and classification in {"docs-only", "ordinary"}:
            result.update(profile=ORDINARY_PROFILE, integrationProfile=ORDINARY_INTEGRATION_PROFILE)
            result["reasons"] = [f"cumulative dev-against-main change: {reason}"]
        elif event == "pull_request":
            result["reasons"].append("only dev pull requests and dev promotions may reduce validation")
        else:
            result["reasons"].append("this push retains the complete validation profile")

        if dev_push and classification in {"docs-only", "ordinary", "high-risk"}:
            result["validationBaseSha"] = base
            result["evidenceSha"] = _validation_evidence_sha(
                base, result["treeSha"], entries, result["integrationProfile"]
            )

        # A PR's test selection follows its own relative changes; the existing
        # integrationProfile stays cumulative and is used only by the evidence
        # marker, so affected/static results can never be admitted as full.
        if pr_relative:
            result["runFull"] = result["classification"] not in {"docs-only", "static-website"}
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
