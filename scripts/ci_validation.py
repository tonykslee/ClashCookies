#!/usr/bin/env python3
"""Conservative CI classification and fail-closed aggregate decisions."""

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

_SHA = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)
_DOC = re.compile(r"^(?:docs/(?:.*/)?[^/]+\.(?:md|mdx)|README\.md|CHANGELOG\.md|CONTRIBUTING\.md)$")
_TEST = re.compile(r"^tests/.+\.(?:test|spec)\.[cm]?[jt]sx?$")
_IMPORT = re.compile(r"(?:from|import|require)\s*(?:\(\s*)?['\"]([^'\"]+)['\"]")
_DYNAMIC_IMPORT = re.compile(r"\b(?:import|require)\s*\(\s*[^'\"`]")
_HIGH_RISK_PREFIXES = (".github/", "scripts/", "prisma/")
_HIGH_RISK_NAMES = {
    "package.json", "package-lock.json", "yarn.lock", "Dockerfile",
    "docker-compose.yml", "docker-compose.yaml", "tsconfig.json",
    "vitest.config.ts", ".eslintrc.json",
}
_HIGH_RISK_TOKENS = ("migration", "deploy", "runtime", "provenance", "startup", "schema")
# Only pure application/value areas are eligible. Shared services, listeners,
# database code and unresolved imports remain full validation below.
_ORDINARY_PREFIXES = ("src/helper/", "src/utils/", "src/commands/")


def _run(command: list[str], *, cwd: Path | None = None) -> str:
    result = subprocess.run(command, cwd=cwd, check=True, text=True, capture_output=True)
    return result.stdout.strip()


def _git(root: Path, *arguments: str) -> str:
    return _run(["git", *arguments], cwd=root)


def _path_risk(path: str) -> bool:
    normalized = path.replace("\\", "/")
    if normalized in _HIGH_RISK_NAMES or any(normalized.startswith(prefix) for prefix in _HIGH_RISK_PREFIXES):
        return True
    return any(token in normalized.lower() for token in _HIGH_RISK_TOKENS)


def _resolve_import(root: Path, source: Path, imported: str) -> Path | None:
    if not imported.startswith("."):
        return None
    candidate = (source.parent / imported).resolve()
    for value in (candidate, candidate.with_suffix(".ts"), candidate.with_suffix(".tsx"), candidate / "index.ts"):
        if value.is_file() and root.resolve() in value.parents:
            return value
    return None


def _has_shared_transitive_dependency(root: Path, files: list[str]) -> bool:
    pending = [root / path for path in files if path.startswith("src/")]
    seen: set[Path] = set()
    import_re = re.compile(r"(?:from|import)\s*['\"]([^'\"]+)['\"]")
    while pending:
        source = pending.pop()
        if source in seen:
            continue
        seen.add(source)
        normalized = source.relative_to(root).as_posix()
        if not any(normalized.startswith(prefix) for prefix in _ORDINARY_PREFIXES):
            return True
        try:
            source_text = source.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return True
        if _DYNAMIC_IMPORT.search(source_text):
            return True
        for imported in import_re.findall(source_text):
            resolved = _resolve_import(root, source, imported)
            if resolved is None:
                return True
            pending.append(resolved)
    return False


def _targeted_unit_test(root: Path, path: str, application_files: list[str]) -> bool:
    if not _TEST.fullmatch(path.replace("\\", "/")):
        return False
    try:
        test_source = (root / path).read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return False
    expected = {Path(application).as_posix() for application in application_files}
    for imported in _IMPORT.findall(test_source):
        resolved = _resolve_import(root, root / path, imported)
        if resolved is not None and resolved.relative_to(root).as_posix() in expected:
            return True
    return False


def _is_affected_integration_test(path: str) -> bool:
    normalized = path.replace("\\", "/").lower()
    return _TEST.fullmatch(normalized) is not None and any(token in normalized for token in ("integration", "e2e", "lifecycle", "migration", "coordinator", "docker"))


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


def classify_changes(*, root: Path, base: str | None, head: str, event: str) -> dict[str, Any]:
    result: dict[str, Any] = {
        "contract": "clashcookies.ci-validation-classification",
        "version": 2,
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
        if not base or not _SHA.fullmatch(base) or base == "0" * 40:
            raise ValueError("base SHA is missing or is an initial push")
        entries = _changed_entries(root, base, head)
        if not entries:
            raise ValueError("empty change range is ambiguous")
        files = [path.replace("\\", "/") for _status, paths in entries for path in paths]
        result["changedFiles"] = files
        statuses = [status[0] for status, _paths in entries]
        if any(status not in {"M", "A"} for status in statuses):
            result["classification"] = "high-risk"
            result["reasons"] = ["deletions, renames, or copies require full validation"]
        elif all(_DOC.fullmatch(path) for path in files):
            result["classification"] = "docs-only"
            if event == "pull_request":
                result["profile"] = DOCS_ONLY_PROFILE
                result["integrationProfile"] = DOCS_ONLY_PROFILE
                result["runFull"] = False
                result["reasons"] = ["all changed paths are narrowly recognized documentation"]
            else:
                result["profile"] = FULL_PUSH_PROFILE
                result["reasons"] = ["documentation push retains the complete push validation profile"]
        else:
            application_files = [path for path in files if not _TEST.fullmatch(path)]
            test_files = [path for path in files if _TEST.fullmatch(path)]
            targeted_tests = [path for path in test_files if _targeted_unit_test(root, path, application_files)]
            safe_application = all(any(path.startswith(prefix) for prefix in _ORDINARY_PREFIXES) for path in application_files)
            if any(_path_risk(path) for path in application_files) or any(_is_affected_integration_test(path) for path in test_files):
                result["classification"] = "high-risk"
                result["reasons"] = ["workflow, dependency, migration, runtime, deployment, or affected integration input changed"]
            elif safe_application and test_files and len(targeted_tests) == len(test_files) and not _has_shared_transitive_dependency(root, application_files):
                result["classification"] = "ordinary"
                if event == "pull_request":
                    result["profile"] = ORDINARY_PROFILE
                    result["integrationProfile"] = ORDINARY_INTEGRATION_PROFILE
                    result["reasons"] = ["representative application change has imported targeted unit coverage and a proven non-shared dependency closure"]
                else:
                    result["profile"] = FULL_PUSH_PROFILE
                    result["reasons"] = ["ordinary application push retains the complete push validation profile"]
            else:
                result["classification"] = "high-risk"
                result["reasons"] = ["missing targeted unit coverage, unknown application path, or shared/transitive dependency"]
        return result
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        result["reasons"] = [f"classification unavailable; full validation required: {error}"]
        return result


def aggregate_validation(*, event: str, ref_name: str, profile: str, build_result: str, attest_result: str, run_full: str, classification: str, integration_profile: str, artifact_result: str, public_result: str, ssh_result: str, coordinator_result: str) -> tuple[bool, str]:
    """Apply the same profile/event contract used by the aggregate workflow job."""
    if event not in {"pull_request", "push"} or not ref_name:
        return False, "event or ref is missing"
    if profile not in {DOCS_ONLY_PROFILE, ORDINARY_PROFILE, HIGH_RISK_PROFILE, FULL_PUSH_PROFILE}:
        return False, "validation profile is missing or invalid"
    if build_result != "success":
        return False, "build job did not succeed"
    if run_full not in {"true", "false"}:
        return False, "run_full output is missing or invalid"
    if classification not in {"docs-only", "ordinary", "high-risk", "unknown"}:
        return False, "classification output is missing or invalid"
    if integration_profile not in {DOCS_ONLY_PROFILE, ORDINARY_INTEGRATION_PROFILE, FULL_INTEGRATION_PROFILE}:
        return False, "integration profile is missing or invalid"
    extended = (public_result, ssh_result, coordinator_result)
    if event == "push":
        if profile != FULL_PUSH_PROFILE or run_full != "true" or integration_profile != FULL_INTEGRATION_PROFILE:
            return False, "every push requires the complete validation profile"
        if attest_result != "success" or artifact_result != "success" or any(value != "success" for value in extended):
            return False, "a required push validation job is missing or failed"
        return True, "complete push validation succeeded"
    if run_full == "false":
        expected = ("success", "skipped", "skipped", "skipped", "skipped")
        actual = (build_result, attest_result, artifact_result, public_result, ssh_result)
        if profile != DOCS_ONLY_PROFILE or classification != "docs-only" or integration_profile != DOCS_ONLY_PROFILE or actual != expected or coordinator_result != "skipped":
            return False, "docs-only PR outputs are missing, contradictory, or failed"
        return True, "docs-only PR validation contract succeeded"
    if attest_result != "success" or artifact_result != "success":
        return False, "required artifact validation is missing or failed"
    if integration_profile == ORDINARY_INTEGRATION_PROFILE:
        if profile != ORDINARY_PROFILE or classification != "ordinary" or any(value != "skipped" for value in extended):
            return False, "ordinary-smoke PR has contradictory integration results"
        return True, "ordinary-smoke PR validation contract succeeded"
    if profile not in {HIGH_RISK_PROFILE, ORDINARY_PROFILE} or classification == "docs-only" or any(value != "success" for value in extended):
        return False, "full PR validation is missing or failed"
    return True, "full PR validation contract succeeded"


def _aggregate_from_environment() -> tuple[bool, str]:
    env = os.environ
    return aggregate_validation(
        event=env.get("EVENT_NAME", ""),
        ref_name=env.get("REF_NAME", ""),
        profile=env.get("PROFILE", ""),
        build_result=env.get("BUILD_RESULT", ""),
        attest_result=env.get("ATTEST_RESULT", ""),
        run_full=env.get("VALIDATION_RUN_FULL", ""),
        classification=env.get("CLASSIFICATION", ""),
        integration_profile=env.get("INTEGRATION_PROFILE", ""),
        artifact_result=env.get("ARTIFACT_INTEGRITY_RESULT", ""),
        public_result=env.get("PUBLIC_LIFECYCLE_RESULT", ""),
        ssh_result=env.get("SSH_DELIVERY_RESULT", ""),
        coordinator_result=env.get("COORDINATOR_RESULT", ""),
    )


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("classify", "aggregate"))
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument("--event")
    parser.add_argument("--root", default=".")
    args = parser.parse_args(argv)
    if args.command == "classify":
        value = classify_changes(root=Path(args.root).resolve(), base=args.base, head=args.head or os.environ.get("GITHUB_SHA", ""), event=args.event or os.environ.get("GITHUB_EVENT_NAME", "unknown"))
        print(json.dumps(value, sort_keys=True))
        return 0
    valid, reason = _aggregate_from_environment()
    print(json.dumps({"valid": valid, "reason": reason}, sort_keys=True))
    return 0 if valid else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
