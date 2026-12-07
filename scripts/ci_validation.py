#!/usr/bin/env python3
"""Conservative CI classification and fail-closed aggregate decisions."""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import io
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote
from zipfile import BadZipFile, ZipFile
from pathlib import Path
from typing import Any


DOCS_ONLY_PROFILE = "docs-only-pr"
FULL_PUSH_PROFILE = "full-push"
ORDINARY_PROFILE = "ordinary-application"
HIGH_RISK_PROFILE = "high-risk-or-unknown"
ORDINARY_INTEGRATION_PROFILE = "ordinary-smoke"
FULL_INTEGRATION_PROFILE = "full"
VALIDATION_EVIDENCE_CONTRACT = "clashcookies.feature-validation-evidence"
VALIDATION_EVIDENCE_VERSION = 2
VALIDATION_EQUIVALENCE_PROFILE = "equivalent-feature-validation"
CI_WORKFLOW_PATH = ".github/workflows/ci.yml"
RUNTIME_WORKFLOW_PATH = ".github/workflows/runtime-artifact.yml"
EQUIVALENCE_ARTIFACT_PREFIX = "validation-equivalence-evidence"
CI_EVIDENCE_ARTIFACT_PREFIX = "ci-validation-evidence"
RUNTIME_EVIDENCE_ARTIFACT_PREFIX = "runtime-validation-evidence"

_SHA = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)
_DOC = re.compile(r"^(?:docs/(?:.*/)?[^/]+\.(?:md|mdx)|README\.md|CHANGELOG\.md|CONTRIBUTING\.md)$")
_TEST = re.compile(r"^tests/.+\.(?:test|spec)\.[cm]?[jt]sx?$")
_IMPORT = re.compile(r"(?:from|import|require)\s*(?:\(\s*)?['\"]([^'\"]+)['\"]")
# Literal import()/require() calls are followed like static imports. Any
# non-quoted expression, including a template literal, is ambiguous and must
# keep the full-validation fallback.
_DYNAMIC_IMPORT = re.compile(r"\b(?:import|require)\s*\(\s*(?!['\"])" )
_UNRESOLVED_IMPORT_SYNTAX = re.compile(r"\b(?:require|import)\s*\.")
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


def _valid_sha(value: Any) -> bool:
    return isinstance(value, str) and _SHA.fullmatch(value) is not None


def _valid_digest(value: Any) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value, re.IGNORECASE) is not None


def _valid_positive_int(value: Any) -> bool:
    return type(value) is int and value > 0


VALIDATION_INPUT_PATHS = {
    CI_WORKFLOW_PATH: (CI_WORKFLOW_PATH, "scripts/ci_validation.py"),
    RUNTIME_WORKFLOW_PATH: (
        RUNTIME_WORKFLOW_PATH,
        "scripts/ci_validation.py",
        "scripts/runtime_artifact_provenance.py",
        "scripts/build-runtime-artifact.sh",
        "scripts/validate-runtime-artifact.sh",
        "scripts/validate-runtime-artifact.py",
    ),
}


def _sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _validation_input_digest_from_bytes(workflow_path: str, files: dict[str, bytes]) -> str:
    expected = VALIDATION_INPUT_PATHS.get(workflow_path)
    if expected is None or set(files) != set(expected):
        raise ValueError("validation input set is incomplete or unexpected")
    entries = [{"path": path, "sha256": _sha256_bytes(files[path])} for path in sorted(files)]
    return _sha256_bytes(json.dumps(entries, separators=(",", ":"), sort_keys=True).encode("utf-8"))


def validation_input_digest(root: Path, workflow_path: str) -> str:
    files = {path: (root / path).read_bytes() for path in VALIDATION_INPUT_PATHS.get(workflow_path, ())}
    return _validation_input_digest_from_bytes(workflow_path, files)


def _validate_profile_consistency(event: str, classification: str, profile: str, integration_profile: str, run_full: bool) -> None:
    if event == "push":
        expected = (FULL_PUSH_PROFILE, FULL_INTEGRATION_PROFILE, True)
    elif classification == "docs-only":
        expected = (DOCS_ONLY_PROFILE, DOCS_ONLY_PROFILE, False)
    elif classification == "ordinary":
        expected = (ORDINARY_PROFILE, ORDINARY_INTEGRATION_PROFILE, True)
    else:
        expected = (HIGH_RISK_PROFILE, FULL_INTEGRATION_PROFILE, True)
    if (profile, integration_profile, run_full) != expected:
        raise ValueError("validation evidence has an incompatible validation profile")


def build_validation_evidence(
    *,
    repository: str,
    workflow_path: str,
    workflow_revision: str,
    workflow_inputs_sha256: str,
    run_id: int,
    run_attempt: int,
    event: str,
    source_head_sha: str,
    tested_sha: str,
    tested_tree_sha: str,
    source_ref: str,
    base_sha: str | None,
    base_ref: str | None,
    classification: str,
    profile: str,
    integration_profile: str,
    run_full: bool,
    origin: str = "feature-pr",
) -> dict[str, Any]:
    """Create bounded evidence for both the hosted PR identity and checkout identity."""
    if not repository or workflow_path not in VALIDATION_INPUT_PATHS:
        raise ValueError("validation evidence repository or workflow is unsupported")
    if not all(_valid_sha(value) for value in (workflow_revision, source_head_sha, tested_sha, tested_tree_sha)) or not _valid_digest(workflow_inputs_sha256):
        raise ValueError("validation evidence requires immutable Git SHAs and input digest")
    if not _valid_positive_int(run_id) or not _valid_positive_int(run_attempt):
        raise ValueError("validation evidence run identity is invalid")
    if event not in {"pull_request", "push"} or not source_ref:
        raise ValueError("validation evidence event or source ref is invalid")
    if classification not in {"docs-only", "ordinary", "high-risk", "unknown"}:
        raise ValueError("validation evidence classification is invalid")
    if profile not in {DOCS_ONLY_PROFILE, ORDINARY_PROFILE, HIGH_RISK_PROFILE, FULL_PUSH_PROFILE}:
        raise ValueError("validation evidence profile is invalid")
    if integration_profile not in {DOCS_ONLY_PROFILE, ORDINARY_INTEGRATION_PROFILE, FULL_INTEGRATION_PROFILE}:
        raise ValueError("validation evidence integration profile is invalid")
    if not isinstance(run_full, bool):
        raise ValueError("validation evidence run_full is invalid")
    _validate_profile_consistency(event, classification, profile, integration_profile, run_full)
    return {
        "contract": VALIDATION_EVIDENCE_CONTRACT,
        "version": VALIDATION_EVIDENCE_VERSION,
        "repository": repository,
        "workflow": {"path": workflow_path, "revision": workflow_revision.lower(), "inputsSha256": workflow_inputs_sha256.lower()},
        "run": {"id": run_id, "attempt": run_attempt, "event": event},
        "source": {
            "headSha": source_head_sha.lower(),
            "testedSha": tested_sha.lower(),
            "treeSha": tested_tree_sha.lower(),
            "ref": source_ref,
            "baseSha": base_sha.lower() if isinstance(base_sha, str) else None,
            "baseRef": base_ref,
        },
        "profile": {"classification": classification, "validation": profile, "integration": integration_profile, "runFull": run_full},
        "origin": origin,
    }


def validate_validation_evidence(
    evidence: Any,
    *,
    repository: str | None = None,
    workflow_path: str | None = None,
    workflow_revision: str | None = None,
    workflow_inputs_sha256: str | None = None,
    run_id: int | None = None,
    run_attempt: int | None = None,
    source_head_sha: str | None = None,
    tested_sha: str | None = None,
    source_tree_sha: str | None = None,
    event: str | None = None,
) -> dict[str, Any]:
    """Validate hosted evidence shape before any equivalence decision."""
    if not isinstance(evidence, dict) or set(evidence) != {"contract", "version", "repository", "workflow", "run", "source", "profile", "origin"}:
        raise ValueError("validation evidence is missing or has unexpected fields")
    if evidence["contract"] != VALIDATION_EVIDENCE_CONTRACT or evidence["version"] != VALIDATION_EVIDENCE_VERSION:
        raise ValueError("validation evidence contract is unsupported")
    if repository is not None and evidence["repository"] != repository:
        raise ValueError("validation evidence repository mismatch")
    workflow = evidence["workflow"]
    run = evidence["run"]
    source = evidence["source"]
    profile = evidence["profile"]
    if not isinstance(workflow, dict) or set(workflow) != {"path", "revision", "inputsSha256"} or not _valid_sha(workflow.get("revision")) or not _valid_digest(workflow.get("inputsSha256")):
        raise ValueError("validation evidence workflow identity is malformed")
    if workflow_path is not None and workflow.get("path") != workflow_path:
        raise ValueError("validation evidence workflow mismatch")
    if workflow_revision is not None and workflow.get("revision") != workflow_revision:
        raise ValueError("validation evidence workflow revision mismatch")
    if workflow_inputs_sha256 is not None and workflow.get("inputsSha256") != workflow_inputs_sha256:
        raise ValueError("validation evidence workflow input digest mismatch")
    if not isinstance(run, dict) or set(run) != {"id", "attempt", "event"}:
        raise ValueError("validation evidence run identity is malformed")
    if not _valid_positive_int(run.get("id")) or not _valid_positive_int(run.get("attempt")) or run.get("event") not in {"pull_request", "push"}:
        raise ValueError("validation evidence run identity is invalid")
    if not isinstance(source, dict) or set(source) != {"headSha", "testedSha", "treeSha", "ref", "baseSha", "baseRef"}:
        raise ValueError("validation evidence source identity is malformed")
    if not _valid_sha(source.get("headSha")) or not _valid_sha(source.get("testedSha")) or not _valid_sha(source.get("treeSha")):
        raise ValueError("validation evidence source SHA is inconsistent")
    if source.get("baseSha") is not None and not _valid_sha(source.get("baseSha")):
        raise ValueError("validation evidence base SHA is invalid")
    if not isinstance(source.get("ref"), str) or not source["ref"]:
        raise ValueError("validation evidence source ref is invalid")
    if source_head_sha is not None and source.get("headSha") != source_head_sha:
        raise ValueError("validation evidence PR head SHA mismatch")
    if tested_sha is not None and source.get("testedSha") != tested_sha:
        raise ValueError("validation evidence tested SHA mismatch")
    if source_tree_sha is not None and source.get("treeSha") != source_tree_sha:
        raise ValueError("validation evidence source tree mismatch")
    if event is not None and run.get("event") != event:
        raise ValueError("validation evidence event mismatch")
    if run_id is not None and run.get("id") != run_id:
        raise ValueError("validation evidence run ID mismatch")
    if run_attempt is not None and run.get("attempt") != run_attempt:
        raise ValueError("validation evidence run attempt mismatch")
    if not isinstance(profile, dict) or set(profile) != {"classification", "validation", "integration", "runFull"}:
        raise ValueError("validation evidence profile is malformed")
    if profile.get("classification") not in {"docs-only", "ordinary", "high-risk", "unknown"}:
        raise ValueError("validation evidence classification is invalid")
    if profile.get("validation") not in {DOCS_ONLY_PROFILE, ORDINARY_PROFILE, HIGH_RISK_PROFILE, FULL_PUSH_PROFILE}:
        raise ValueError("validation evidence profile is invalid")
    if profile.get("integration") not in {DOCS_ONLY_PROFILE, ORDINARY_INTEGRATION_PROFILE, FULL_INTEGRATION_PROFILE} or type(profile.get("runFull")) is not bool:
        raise ValueError("validation evidence integration profile is invalid")
    _validate_profile_consistency(run["event"], profile["classification"], profile["validation"], profile["integration"], profile["runFull"])
    if not isinstance(evidence["origin"], str) or not evidence["origin"]:
        raise ValueError("validation evidence origin is invalid")
    return evidence


def _run(command: list[str], *, cwd: Path | None = None) -> str:
    result = subprocess.run(command, cwd=cwd, check=True, text=True, capture_output=True)
    return result.stdout.strip()


def _git(root: Path, *arguments: str) -> str:
    return _run(["git", *arguments], cwd=root)


def _gh_json(endpoint: str) -> Any:
    result = subprocess.run(["gh", "api", endpoint], check=False, text=True, capture_output=True)
    if result.returncode != 0:
        raise ValueError(f"GitHub API request failed: {result.stderr.strip()[-300:]}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise ValueError(f"GitHub API response was not JSON: {error}") from error


def _git_tree(root: Path, sha: str) -> str:
    try:
        return _git(root, "rev-parse", f"{sha}^{{tree}}")
    except (subprocess.CalledProcessError, ValueError):
        value = _gh_json(f"repos/{os.environ.get('GITHUB_REPOSITORY', '')}/git/commits/{sha}")
        tree = value.get("tree", {}).get("sha") if isinstance(value, dict) else None
        if not _valid_sha(tree):
            raise ValueError("Git tree evidence is unavailable")
        return tree


def _remote_validation_input_digest(repository: str, workflow_path: str, revision: str) -> str:
    files: dict[str, bytes] = {}
    for path in VALIDATION_INPUT_PATHS.get(workflow_path, ()):
        response = _gh_json(f"repos/{repository}/contents/{quote(path, safe='/')}?ref={quote(revision, safe='')}")
        if not isinstance(response, dict) or response.get("path") != path or response.get("encoding") != "base64" or not isinstance(response.get("content"), str):
            raise ValueError(f"trusted validation input is unavailable: {path}")
        try:
            # The GitHub contents API may wrap base64 content across lines.
            # Whitespace is transport formatting, not part of the file.
            encoded = "".join(response["content"].split())
            files[path] = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error) as error:
            raise ValueError(f"trusted validation input is malformed: {path}") from error
    return _validation_input_digest_from_bytes(workflow_path, files)


def _verify_trusted_workflow_inputs(repository: str, workflow_path: str, evidence: dict[str, Any], trusted_revision: str) -> None:
    workflow = evidence["workflow"]
    if not _valid_sha(trusted_revision):
        raise ValueError("trusted validation input revision is not an immutable Git commit")
    if _remote_validation_input_digest(repository, workflow_path, trusted_revision) != workflow["inputsSha256"]:
        raise ValueError("validation workflow or validator inputs do not match the admitted Git tree")


def _run_jobs(repository: str, run_id: int, attempt: int) -> list[dict[str, Any]]:
    jobs: list[dict[str, Any]] = []
    expected_total: int | None = None
    for page in range(1, 17):
        response = _gh_json(f"repos/{repository}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100&page={page}")
        if not isinstance(response, dict) or not isinstance(response.get("jobs"), list) or not isinstance(response.get("total_count"), int):
            raise ValueError("exact validation job evidence is incomplete")
        if expected_total is None:
            expected_total = response["total_count"]
        if response["total_count"] != expected_total:
            raise ValueError("exact validation job evidence total changed")
        jobs.extend(response["jobs"])
        if len(jobs) == expected_total:
            return jobs
        if not response["jobs"]:
            break
    raise ValueError("exact validation job evidence is incomplete")


def _workflow_run(repository: str, workflow_path: str, event: str, branch: str, source_sha: str) -> dict[str, Any]:
    endpoint = f"repos/{repository}/actions/workflows/{quote(workflow_path, safe='')}/runs?event={quote(event)}&branch={quote(branch, safe='')}&per_page=100"
    response = _gh_json(endpoint)
    runs = response.get("workflow_runs") if isinstance(response, dict) else None
    if not isinstance(runs, list):
        raise ValueError("workflow run evidence is malformed")
    matches = [run for run in runs if isinstance(run, dict) and run.get("path") == workflow_path and run.get("head_sha") == source_sha]
    if not matches:
        raise ValueError(f"no exact {workflow_path} run exists for {source_sha}")
    matches.sort(key=lambda run: (str(run.get("created_at", "")), int(run.get("id", 0))))
    selected = matches[-1]
    if selected.get("status") != "completed" or selected.get("conclusion") != "success":
        raise ValueError(f"latest {workflow_path} run for {source_sha} did not succeed")
    return selected


def _download_artifact_json(repository: str, run_id: int, artifact_name: str, *, member_name: str = "validation-evidence.json") -> dict[str, Any]:
    response = _gh_json(f"repos/{repository}/actions/runs/{run_id}/artifacts?per_page=100")
    artifacts = response.get("artifacts") if isinstance(response, dict) else None
    if not isinstance(artifacts, list):
        raise ValueError("validation artifact listing is malformed")
    matching = [artifact for artifact in artifacts if isinstance(artifact, dict) and artifact.get("name") == artifact_name and artifact.get("expired") is False]
    if len(matching) != 1:
        raise ValueError("validation artifact is missing or ambiguous")
    artifact_id = matching[0].get("id")
    if not _valid_positive_int(artifact_id):
        raise ValueError("validation artifact identity is invalid")
    result = subprocess.run(["gh", "api", f"repos/{repository}/actions/artifacts/{artifact_id}/zip"], check=False, capture_output=True)
    if result.returncode != 0:
        raise ValueError("validation artifact download failed")
    try:
        with ZipFile(io.BytesIO(result.stdout)) as archive:
            names = [name for name in archive.namelist() if name.rsplit("/", 1)[-1] == member_name]
            if len(names) != 1:
                raise ValueError("validation artifact contents are missing or ambiguous")
            value = json.loads(archive.read(names[0]))
    except (BadZipFile, OSError, json.JSONDecodeError) as error:
        raise ValueError(f"validation artifact is malformed: {error}") from error
    return value


def _required_job(jobs: list[dict[str, Any]], name: str) -> dict[str, Any]:
    matching = [job for job in jobs if isinstance(job, dict) and job.get("name") == name]
    if len(matching) != 1:
        raise ValueError(f"required validation job is missing or ambiguous: {name}")
    job = matching[0]
    if job.get("status") != "completed" or job.get("conclusion") != "success":
        raise ValueError(f"required validation job did not succeed: {name}")
    return job


def _skipped_job(jobs: list[dict[str, Any]], name: str) -> dict[str, Any]:
    matching = [job for job in jobs if isinstance(job, dict) and job.get("name") == name]
    if len(matching) != 1:
        raise ValueError(f"required validation job is missing or ambiguous: {name}")
    job = matching[0]
    if job.get("status") != "completed" or job.get("conclusion") != "skipped":
        raise ValueError(f"development-only validation job was not skipped: {name}")
    return job


def _successful_step(job: dict[str, Any], name: str, *, skipped: bool = False) -> None:
    steps = job.get("steps")
    if not isinstance(steps, list):
        raise ValueError(f"validation job steps are missing: {job.get('name')}")
    matching = [step for step in steps if isinstance(step, dict) and step.get("name") == name]
    if len(matching) != 1:
        raise ValueError(f"validation step is missing or ambiguous: {job.get('name')}/{name}")
    expected = "skipped" if skipped else "success"
    if matching[0].get("status") != "completed" or matching[0].get("conclusion") != expected:
        raise ValueError(f"validation step did not have the required result: {job.get('name')}/{name}")


def _verify_feature_run(repository: str, workflow_path: str, run: dict[str, Any], evidence: dict[str, Any], *, trusted_workflow_revision: str) -> dict[str, Any]:
    source = evidence["source"]
    head_sha = source["headSha"]
    tested_sha = source["testedSha"]
    if run.get("id") != evidence["run"]["id"] or run.get("run_attempt") != evidence["run"]["attempt"] or run.get("event") != "pull_request" or run.get("head_sha") != head_sha:
        raise ValueError("feature validation run identity does not match its hosted evidence")
    if run.get("path") != workflow_path or run.get("status") != "completed" or run.get("conclusion") != "success":
        raise ValueError("feature validation run is not the exact successful workflow")
    run_repository = run.get("repository", {}).get("full_name") if isinstance(run.get("repository"), dict) else None
    if run_repository is not None and run_repository != repository:
        raise ValueError("feature validation run repository does not match")
    _verify_trusted_workflow_inputs(repository, workflow_path, evidence, trusted_workflow_revision)
    jobs = _run_jobs(repository, run["id"], run["run_attempt"])
    if workflow_path == CI_WORKFLOW_PATH:
        checks = _required_job(jobs, "checks")
        _successful_step(checks, "Classify changed files")
        profile = evidence["profile"]
        if profile["runFull"]:
            docker = _required_job(jobs, "Real Docker lifecycle")
            _successful_step(checks, "Lint")
            _successful_step(checks, "Test")
            _successful_step(checks, "Build")
            _successful_step(docker, "Run production wrapper lifecycle tests")
        else:
            docker = _skipped_job(jobs, "Real Docker lifecycle")
            _successful_step(checks, "Lint", skipped=True)
            _successful_step(checks, "Test", skipped=True)
            _successful_step(checks, "Build", skipped=True)
            _successful_step(docker, "Run production wrapper lifecycle tests", skipped=True)
        _successful_step(checks, "Publish validation evidence")
    else:
        build = _required_job(jobs, "Build SHA-bound runtime artifact")
        _successful_step(build, "Publish validation evidence")
        aggregate = _required_job(jobs, "Retrieve and validate runtime artifact")
        _successful_step(aggregate, "Require every validation group to succeed")
        if evidence["profile"]["runFull"]:
            _required_job(jobs, "Generate authenticated runtime artifact attestation")
            _required_job(jobs, "Validate runtime artifact bytes and provenance")
            for job_name in ("Public lifecycle integration", "Genuine SSH delivery and retained-artifact offline verification", "Coordinator integration group A", "Coordinator integration group B", "Coordinator integration group C", "Coordinator integration group D"):
                if evidence["profile"]["integration"] == FULL_INTEGRATION_PROFILE:
                    _required_job(jobs, job_name)
                else:
                    _skipped_job(jobs, job_name)
        else:
            for job_name in ("Generate authenticated runtime artifact attestation", "Validate runtime artifact bytes and provenance", "Public lifecycle integration", "Genuine SSH delivery and retained-artifact offline verification", "Coordinator integration group A", "Coordinator integration group B", "Coordinator integration group C", "Coordinator integration group D"):
                _skipped_job(jobs, job_name)
    return {
        "workflow": workflow_path,
        "runId": run["id"],
        "runAttempt": run["run_attempt"],
        "headSha": head_sha,
        "testedSha": tested_sha,
        "treeSha": source["treeSha"],
        # GitHub's workflow_sha may be absent or synthetic for PR runs. Keep
        # it as observed metadata, but make the independently admitted commit
        # explicit as the trust anchor for the workflow/validator bytes.
        "workflowRevision": trusted_workflow_revision,
        "observedWorkflowRevision": evidence["workflow"]["revision"],
        "profile": evidence["profile"],
    }


def _merged_pull_request(repository: str, target_sha: str, target_ref: str) -> dict[str, Any]:
    response = _gh_json(f"repos/{repository}/commits/{target_sha}/pulls?per_page=20")
    if not isinstance(response, list):
        raise ValueError("merged pull request evidence is malformed")
    matches = [item for item in response if isinstance(item, dict) and item.get("base", {}).get("ref") == target_ref and item.get("merge_commit_sha") == target_sha]
    if len(matches) != 1:
        raise ValueError("merged pull request is missing or ambiguous")
    return matches[0]


def _verify_feature_validation(repository: str, pull: dict[str, Any], root: Path, *, trusted_workflow_revision: str) -> dict[str, Any]:
    head = pull.get("head", {})
    base = pull.get("base", {})
    source_sha = head.get("sha")
    head_ref = head.get("ref")
    base_sha = base.get("sha")
    base_ref = base.get("ref")
    if not _valid_sha(source_sha) or not _valid_sha(base_sha) or not isinstance(head_ref, str) or not isinstance(base_ref, str):
        raise ValueError("pull request source identity is incomplete")
    ci_run = _workflow_run(repository, CI_WORKFLOW_PATH, "pull_request", head_ref, source_sha)
    runtime_run = _workflow_run(repository, RUNTIME_WORKFLOW_PATH, "pull_request", head_ref, source_sha)
    ci_evidence = validate_validation_evidence(_download_artifact_json(repository, ci_run["id"], f"{CI_EVIDENCE_ARTIFACT_PREFIX}-{ci_run['id']}-{ci_run['run_attempt']}"), repository=repository, workflow_path=CI_WORKFLOW_PATH, source_head_sha=source_sha, event="pull_request")
    runtime_evidence = validate_validation_evidence(_download_artifact_json(repository, runtime_run["id"], f"{RUNTIME_EVIDENCE_ARTIFACT_PREFIX}-{runtime_run['id']}-{runtime_run['run_attempt']}"), repository=repository, workflow_path=RUNTIME_WORKFLOW_PATH, source_head_sha=source_sha, event="pull_request")
    if ci_evidence["source"]["baseSha"] != base_sha or runtime_evidence["source"]["baseSha"] != base_sha or ci_evidence["source"]["baseRef"] != base_ref or runtime_evidence["source"]["baseRef"] != base_ref:
        raise ValueError("feature validation base evidence does not match the merged pull request")
    if ci_evidence["source"]["testedSha"] != runtime_evidence["source"]["testedSha"] or ci_evidence["source"]["treeSha"] != runtime_evidence["source"]["treeSha"]:
        raise ValueError("feature validation workflows tested different source identities")
    tested_sha = ci_evidence["source"]["testedSha"]
    tested_tree = ci_evidence["source"]["treeSha"]
    return {
        "pullRequest": {"number": pull.get("number"), "baseSha": base_sha, "baseRef": base_ref, "headSha": source_sha, "headRef": head_ref, "repository": head.get("repo", {}).get("full_name")},
        "testedSha": tested_sha,
        "testedTreeSha": tested_tree,
        "ci": _verify_feature_run(repository, CI_WORKFLOW_PATH, ci_run, ci_evidence, trusted_workflow_revision=trusted_workflow_revision),
        "runtime": _verify_feature_run(repository, RUNTIME_WORKFLOW_PATH, runtime_run, runtime_evidence, trusted_workflow_revision=trusted_workflow_revision),
    }


def _verify_equivalence_record(record: Any, *, repository: str, target_sha: str, target_ref: str, target_tree_sha: str, root: Path) -> dict[str, Any]:
    if not isinstance(record, dict) or set(record) != {"contract", "version", "repository", "target", "feature"}:
        raise ValueError("validation equivalence evidence is malformed")
    if record.get("contract") != "clashcookies.validation-equivalence" or record.get("version") != 1 or record.get("repository") != repository:
        raise ValueError("validation equivalence contract is unsupported")
    target = record.get("target")
    feature = record.get("feature")
    if not isinstance(target, dict) or set(target) != {"sha", "treeSha", "ref"} or target.get("sha") != target_sha or target.get("treeSha") != target_tree_sha or target.get("ref") != target_ref:
        raise ValueError("validation equivalence target identity does not match")
    if not isinstance(feature, dict) or not isinstance(feature.get("pullRequest"), dict):
        raise ValueError("validation equivalence feature evidence is missing")
    pull = feature["pullRequest"]
    if pull.get("baseRef") != target_ref.removeprefix("refs/heads/") or not _valid_sha(pull.get("headSha")):
        raise ValueError("validation equivalence pull request boundary is invalid")
    if feature.get("testedTreeSha") != target_tree_sha:
        raise ValueError("validated feature tree does not equal target tree")
    for key in ("ci", "runtime"):
        value = feature.get(key)
        if not isinstance(value, dict) or not _valid_positive_int(value.get("runId")) or not _valid_positive_int(value.get("runAttempt")) or not _valid_sha(value.get("headSha")) or not _valid_sha(value.get("testedSha")) or not _valid_sha(value.get("treeSha")) or value.get("workflowRevision") != target_sha or not _valid_sha(value.get("observedWorkflowRevision")):
            raise ValueError("validation equivalence run identity is malformed")
        metadata = _gh_json(f"repos/{repository}/actions/runs/{value['runId']}/attempts/{value['runAttempt']}")
        if metadata.get("path") != value.get("workflow") or metadata.get("event") != "pull_request" or metadata.get("head_sha") != value.get("headSha") or metadata.get("status") != "completed" or metadata.get("conclusion") != "success":
            raise ValueError("validation equivalence references a non-successful or mismatched run")
        if value.get("headSha") != pull.get("headSha") or value.get("testedSha") != feature.get("testedSha") or value.get("treeSha") != feature.get("testedTreeSha"):
            raise ValueError("validation equivalence run source does not match the pull request")
        evidence = _download_artifact_json(repository, value["runId"], f"{CI_EVIDENCE_ARTIFACT_PREFIX}-{value['runId']}-{value['runAttempt']}" if key == "ci" else f"{RUNTIME_EVIDENCE_ARTIFACT_PREFIX}-{value['runId']}-{value['runAttempt']}")
        evidence = validate_validation_evidence(evidence, repository=repository, workflow_path=value["workflow"], source_head_sha=value["headSha"], tested_sha=value["testedSha"], source_tree_sha=value["treeSha"], event="pull_request")
        _verify_feature_run(repository, value["workflow"], metadata, evidence, trusted_workflow_revision=target_sha)
    return record


def verify_equivalence(*, root: Path, repository: str, target_sha: str, target_ref: str, event: str, base_ref: str | None, head_sha: str | None, output: Path) -> dict[str, Any]:
    """Verify direct feature evidence for a post-merge or promotion tree."""
    target_tree = _git_tree(root, target_sha)
    if event == "push" and target_ref == "refs/heads/dev":
        pull = _merged_pull_request(repository, target_sha, "dev")
        feature = _verify_feature_validation(repository, pull, root, trusted_workflow_revision=target_sha)
        if feature["testedTreeSha"] != target_tree:
            raise ValueError("merged dev tree differs from the validated feature tree")
        record = {"contract": "clashcookies.validation-equivalence", "version": 1, "repository": repository, "target": {"sha": target_sha, "treeSha": target_tree, "ref": target_ref}, "feature": feature}
    else:
        source_sha = head_sha
        if event == "push" and target_ref == "refs/heads/main":
            pull = _merged_pull_request(repository, target_sha, "main")
            source_sha = pull.get("head", {}).get("sha")
        expected_base = "main" if target_ref == "refs/heads/main" or base_ref == "main" else None
        if not _valid_sha(source_sha) or expected_base is None:
            raise ValueError("promotion equivalence source is not an exact dev tree")
        dev_run = _workflow_run(repository, CI_WORKFLOW_PATH, "push", "dev", source_sha)
        evidence = _download_artifact_json(repository, dev_run["id"], f"{EQUIVALENCE_ARTIFACT_PREFIX}-{dev_run['id']}-{dev_run['run_attempt']}", member_name="validation-equivalence-evidence.json")
        record = _verify_equivalence_record(evidence, repository=repository, target_sha=source_sha, target_ref="refs/heads/dev", target_tree_sha=_git_tree(root, source_sha), root=root)
        if target_tree != record["target"]["treeSha"]:
            raise ValueError("promotion or main tree differs from the validated dev tree")
        record = {**record, "target": {"sha": target_sha, "treeSha": target_tree, "ref": target_ref}}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(record, sort_keys=True) + "\n", encoding="utf-8")
    return record


def _path_risk(path: str) -> bool:
    normalized = path.replace("\\", "/")
    if normalized in _HIGH_RISK_NAMES or any(normalized.startswith(prefix) for prefix in _HIGH_RISK_PREFIXES):
        return True
    return any(token in normalized.lower() for token in _HIGH_RISK_TOKENS)


def _resolve_import(root: Path, source: Path, imported: str) -> Path | None:
    if not imported.startswith("."):
        return None
    candidate = (source.parent / imported).resolve()
    extensions = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")
    candidates = (candidate, *(candidate.with_suffix(extension) for extension in extensions), *(candidate / f"index{extension}" for extension in extensions))
    for value in candidates:
        if value.is_file() and root.resolve() in value.parents:
            return value
    return None


def _has_shared_transitive_dependency(root: Path, files: list[str]) -> bool:
    pending = [root / path for path in files if path.startswith("src/")]
    seen: set[Path] = set()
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
        if _DYNAMIC_IMPORT.search(source_text) or _UNRESOLVED_IMPORT_SYNTAX.search(source_text):
            return True
        for imported in _IMPORT.findall(source_text):
            resolved = _resolve_import(root, source, imported)
            if resolved is None:
                return True
            pending.append(resolved)
    return False


def _has_unproven_shared_consumer(root: Path, changed_files: list[str]) -> bool:
    """Reject ordinary classification when an unchanged source consumer is ambiguous/shared."""
    changed = {Path(path).as_posix() for path in changed_files}
    targets = {(root / path).resolve() for path in changed_files if path.startswith("src/")}
    src_root = root / "src"
    if not targets or not src_root.is_dir():
        return False
    source_suffixes = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
    for source in src_root.rglob("*"):
        if not source.is_file() or source.suffix not in source_suffixes:
            continue
        if source.relative_to(root).as_posix() in changed:
            continue
        try:
            source_text = source.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return True
        if _DYNAMIC_IMPORT.search(source_text) or _UNRESOLVED_IMPORT_SYNTAX.search(source_text):
            return True
        for imported in _IMPORT.findall(source_text):
            resolved = _resolve_import(root, source, imported)
            if resolved is None:
                if imported.startswith("."):
                    return True
                continue
            if resolved in targets:
                return True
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
            elif safe_application and test_files and len(targeted_tests) == len(test_files) and not _has_shared_transitive_dependency(root, application_files) and not _has_unproven_shared_consumer(root, application_files):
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


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("classify", "emit-evidence", "verify-equivalence"))
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument("--event")
    parser.add_argument("--root", default=".")
    parser.add_argument("--repository")
    parser.add_argument("--target-sha")
    parser.add_argument("--target-ref")
    parser.add_argument("--base-ref")
    parser.add_argument("--head-sha")
    parser.add_argument("--workflow-path")
    parser.add_argument("--workflow-revision")
    parser.add_argument("--workflow-inputs-sha256")
    parser.add_argument("--run-id", type=int)
    parser.add_argument("--run-attempt", type=int)
    parser.add_argument("--source-ref")
    parser.add_argument("--source-head-sha")
    parser.add_argument("--tested-sha")
    parser.add_argument("--source-tree-sha")
    parser.add_argument("--classification")
    parser.add_argument("--profile")
    parser.add_argument("--integration-profile")
    parser.add_argument("--run-full")
    parser.add_argument("--output")
    args = parser.parse_args(argv)
    if args.command == "classify":
        value = classify_changes(root=Path(args.root).resolve(), base=args.base, head=args.head or os.environ.get("GITHUB_SHA", ""), event=args.event or os.environ.get("GITHUB_EVENT_NAME", "unknown"))
        print(json.dumps(value, sort_keys=True))
        return 0
    root = Path(args.root).resolve()
    if args.command == "emit-evidence":
        output = Path(args.output or os.environ.get("VALIDATION_EVIDENCE_OUTPUT", "validation-evidence.json"))
        repository = args.repository or os.environ.get("GITHUB_REPOSITORY", "")
        tested_sha = args.tested_sha or os.environ.get("TESTED_SHA") or args.head or os.environ.get("GITHUB_SHA", "")
        source_head_sha = args.source_head_sha or os.environ.get("SOURCE_HEAD_SHA") or tested_sha
        workflow_path = args.workflow_path or os.environ.get("VALIDATION_WORKFLOW_PATH", "")
        workflow_revision = args.workflow_revision or os.environ.get("VALIDATION_WORKFLOW_REVISION") or os.environ.get("GITHUB_WORKFLOW_SHA") or tested_sha
        source_ref = args.source_ref or os.environ.get("SOURCE_REF") or os.environ.get("GITHUB_REF", "")
        base_sha = args.base or os.environ.get("BASE_SHA")
        base_ref = args.base_ref or os.environ.get("BASE_REF")
        workflow_inputs_sha256 = args.workflow_inputs_sha256 or os.environ.get("VALIDATION_WORKFLOW_INPUTS_SHA256")
        if not workflow_inputs_sha256 and os.environ.get("GH_TOKEN") and repository:
            # Hosted evidence must record the bytes GitHub serves for the
            # workflow revision, not a digest of an arbitrary runner checkout.
            workflow_inputs_sha256 = _remote_validation_input_digest(repository, workflow_path, workflow_revision)
        if not workflow_inputs_sha256:
            workflow_inputs_sha256 = validation_input_digest(root, workflow_path)
        evidence = build_validation_evidence(
            repository=repository,
            workflow_path=workflow_path,
            workflow_revision=workflow_revision,
            workflow_inputs_sha256=workflow_inputs_sha256,
            run_id=args.run_id or int(os.environ.get("GITHUB_RUN_ID", "0")),
            run_attempt=args.run_attempt or int(os.environ.get("GITHUB_RUN_ATTEMPT", "0")),
            event=args.event or os.environ.get("GITHUB_EVENT_NAME", ""),
            source_head_sha=source_head_sha,
            tested_sha=tested_sha,
            tested_tree_sha=args.source_tree_sha or _git_tree(root, tested_sha),
            source_ref=source_ref,
            base_sha=base_sha,
            base_ref=base_ref,
            classification=args.classification or os.environ.get("VALIDATION_CLASSIFICATION", ""),
            profile=args.profile or os.environ.get("VALIDATION_PROFILE", ""),
            integration_profile=args.integration_profile or os.environ.get("VALIDATION_INTEGRATION_PROFILE", ""),
            run_full=(args.run_full or os.environ.get("VALIDATION_RUN_FULL", "")).lower() == "true",
            origin=os.environ.get("VALIDATION_ORIGIN", "feature-pr"),
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(evidence, sort_keys=True) + "\n", encoding="utf-8")
        print(json.dumps(evidence, sort_keys=True))
        return 0
    if args.command == "verify-equivalence":
        output = Path(args.output or os.environ.get("VALIDATION_EQUIVALENCE_OUTPUT", "validation-equivalence-evidence.json"))
        record = verify_equivalence(
            root=root,
            repository=args.repository or os.environ.get("GITHUB_REPOSITORY", ""),
            target_sha=args.target_sha or os.environ.get("GITHUB_SHA", ""),
            target_ref=args.target_ref or os.environ.get("GITHUB_REF", ""),
            event=args.event or os.environ.get("GITHUB_EVENT_NAME", ""),
            base_ref=args.base_ref or os.environ.get("GITHUB_BASE_REF") or None,
            head_sha=args.head_sha or os.environ.get("GITHUB_HEAD_SHA") or None,
            output=output,
        )
        print(json.dumps(record, sort_keys=True))
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
