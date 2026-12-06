#!/usr/bin/env python3
"""Classify CI changes and prove narrowly scoped validation equivalence.

The workflow callers intentionally use this small standard-library module rather
than duplicating path rules or evidence comparisons in shell.  A failed or
ambiguous reuse probe is a successful fail-closed result: callers keep the full
validation path.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterable


REPOSITORY = "tonykslee/ClashCookies"
RUNTIME_WORKFLOW = ".github/workflows/runtime-artifact.yml"
STANDARD_WORKFLOW = ".github/workflows/ci.yml"
RUNTIME_PROFILE = "development-runtime-evidence"
RUNTIME_IMAGE = "node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5"
RUNTIME_PLATFORM = "linux/amd64"
DOCS_ONLY_PROFILE = "docs-only-pr"
ORDINARY_PROFILE = "ordinary-application"
HIGH_RISK_PROFILE = "high-risk-or-unknown"

_SHA = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)
_DOC = re.compile(r"^(?:docs/(?:.*/)?[^/]+\.(?:md|mdx)|README\.md|CHANGELOG\.md|CONTRIBUTING\.md)$")
_HIGH_RISK_PREFIXES = (
    ".github/",
    "scripts/",
    "tests/",
    "prisma/",
)
_HIGH_RISK_NAMES = {
    "package.json",
    "package-lock.json",
    "yarn.lock",
    "Dockerfile",
    "docker-compose.yml",
    "docker-compose.yaml",
    "tsconfig.json",
    "vitest.config.ts",
    ".eslintrc.json",
}
_HIGH_RISK_TOKENS = ("migration", "deploy", "runtime", "provenance", "startup", "schema")

STANDARD_REQUIRED_JOBS: dict[str, set[str]] = {
    "checks": {
        "Checkout code",
        "Classify changed files",
        "Setup Node.js",
        "Install dependencies",
        "Lint",
        "Test",
        "Build",
    },
    "Real Docker lifecycle": {
        "Checkout code",
        "Setup Node.js",
        "Install dependencies",
        "Run production wrapper lifecycle tests",
    },
}

RUNTIME_REQUIRED_JOBS: dict[str, set[str]] = {
    "Build SHA-bound runtime artifact": {
        "Build runtime artifact in pinned Linux environment",
        "Publish development validation artifact",
    },
    "Generate authenticated runtime artifact attestation": {
        "Download built artifact into the signer job",
        "Generate GitHub-native provenance attestation",
        "Publish attestation bundle for independent verification",
    },
    "Validate runtime artifact bytes and provenance": {
        "Checkout validation probe only",
        "Download published artifact into a fresh job",
        "Download authenticated attestation bundle into a fresh job",
        "Install pinned official GitHub CLI",
        "Require supported official GitHub CLI verifier",
        "Run Linux descriptor-boundary regressions",
        "Run provenance contract regressions",
        "Run trusted SSH delivery boundary regressions",
        "Run durable retention and readiness regressions",
        "Run durable activation transaction regressions",
        "Run production wrapper and singleton regressions",
        "Run immutable preparation and legacy custody regressions",
        "Run mandatory genuine immutable runtime lifecycle integration",
        "Acquire independently trusted offline verification root",
        "Select exact artifact-service ZIP and inner archive",
        "Exercise real API and ZIP negative mutations",
        "Validate retrieved bytes and safely extract",
        "Produce non-authoritative production-candidate evidence",
        "Publish non-authoritative production-candidate evidence",
        "Run candidate authorization and custody fixture regressions",
        "Start disposable PostgreSQL for runtime engine integration",
        "Verify synthetic policy output is explicitly non-authoritative",
        "Reject modified subject bytes with the official verifier",
        "Reject mismatched source expectations with the official verifier",
        "Exercise extracted runtime without install, compile, or Prisma regeneration",
    },
    "Public lifecycle integration": {
        "Checkout validation probe only",
        "Download exact runtime artifact",
        "Download exact authenticated attestation",
        "Install pinned official GitHub CLI",
        "Require supported official GitHub CLI verifier",
        "Run mandatory public lifecycle integration",
    },
    "Genuine SSH delivery and retained-artifact offline verification": {
        "Checkout validation probe only",
        "Download exact runtime artifact",
        "Download exact authenticated attestation",
        "Install pinned official GitHub CLI",
        "Require supported official GitHub CLI verifier",
        "Run mandatory genuine Linux/OpenSSH receiver integration",
        "Verify retained artifact offline after genuine delivery",
    },
    "Retrieve and validate runtime artifact": {"Require every validation group to succeed"},
}
for _group in ("A", "B", "C", "D"):
    RUNTIME_REQUIRED_JOBS[f"Coordinator integration group {_group}"] = {
        "Checkout validation probe only",
        "Download exact runtime artifact",
        "Download exact authenticated attestation",
        "Install pinned official GitHub CLI",
        "Require supported official GitHub CLI verifier",
        "Run required coordinator tests for this measured group",
    }


def _run(command: list[str], *, cwd: Path | None = None) -> str:
    result = subprocess.run(command, cwd=cwd, check=True, text=True, capture_output=True)
    return result.stdout.strip()


def _git(root: Path, *arguments: str) -> str:
    return _run(["git", *arguments], cwd=root)


def _path_risk(path: str) -> bool:
    normalized = path.replace("\\", "/")
    if normalized in _HIGH_RISK_NAMES or any(normalized.startswith(prefix) for prefix in _HIGH_RISK_PREFIXES):
        return True
    lower = normalized.lower()
    return any(token in lower for token in _HIGH_RISK_TOKENS)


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
    """Return a conservative profile; malformed ranges become full validation."""
    result: dict[str, Any] = {
        "contract": "clashcookies.ci-validation-classification",
        "version": 1,
        "event": event,
        "baseSha": base,
        "headSha": head,
        "classification": "unknown",
        "profile": HIGH_RISK_PROFILE,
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
        files = [path for _status, paths in entries for path in paths]
        result["changedFiles"] = files
        statuses = [status[0] for status, _paths in entries]
        if any(status in {"D", "R", "C"} for status in statuses):
            result["classification"] = "high-risk"
            result["reasons"] = ["deletions, renames, or copies require full validation"]
        elif all(_DOC.fullmatch(path) for path in files):
            result["classification"] = "docs-only"
            result["profile"] = DOCS_ONLY_PROFILE
            result["runFull"] = event != "pull_request"
            result["reasons"] = ["all changed paths are narrowly recognized documentation"]
        elif any(_path_risk(path) for path in files):
            result["classification"] = "high-risk"
            result["reasons"] = ["workflow, test, migration, dependency, runtime, or deployment input changed"]
        else:
            result["classification"] = "ordinary"
            result["profile"] = ORDINARY_PROFILE
            result["reasons"] = ["application paths changed without a recognized high-risk input"]
        return result
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        result["reasons"] = [f"classification unavailable; full validation required: {error}"]
        return result


def _require(condition: bool, message: str, errors: list[str]) -> None:
    if not condition:
        errors.append(message)


def validate_job_evidence(jobs: Iterable[dict[str, Any]], required: dict[str, set[str]]) -> list[str]:
    """Validate successful required jobs/steps without trusting job summaries."""
    errors: list[str] = []
    by_name: dict[str, dict[str, Any]] = {}
    for job in jobs:
        name = job.get("name") if isinstance(job, dict) else None
        if not isinstance(name, str) or name in by_name:
            errors.append("missing or duplicate job identity")
            continue
        by_name[name] = job
    for name, steps_required in required.items():
        job = by_name.get(name)
        _require(job is not None, f"required job missing: {name}", errors)
        if job is None:
            continue
        _require(job.get("status") == "completed" and job.get("conclusion") == "success", f"required job failed: {name}", errors)
        steps = {step.get("name"): step for step in job.get("steps", []) if isinstance(step, dict)}
        for step_name in steps_required:
            step = steps.get(step_name)
            _require(step is not None, f"required step missing: {name}/{step_name}", errors)
            if step is not None:
                _require(step.get("status") == "completed" and step.get("conclusion") == "success", f"required step failed: {name}/{step_name}", errors)
    return errors


def prove_equivalence(prior: dict[str, Any], current: dict[str, Any]) -> tuple[bool, str]:
    """Prove PR-to-dev reuse; every missing or conflicting fact refuses reuse."""
    errors: list[str] = []
    for value, label in ((prior, "prior evidence"), (current, "current evidence")):
        _require(isinstance(value, dict), f"{label} is missing", errors)
    if errors:
        return False, errors[0]
    _require(prior.get("event") == "pull_request" and current.get("event") == "push", "event mismatch", errors)
    _require(current.get("sourceRef") == "refs/heads/dev", "current source is not dev", errors)
    _require(str(prior.get("sourceRef", "")).startswith("refs/pull/"), "prior source is not a PR merge ref", errors)
    _require(prior.get("repository") == current.get("repository") == REPOSITORY, "repository mismatch", errors)
    for key in ("workflow", "workflowRevision", "baseSha", "testedTreeSha", "profile", "inputs"):
        _require(prior.get(key) == current.get(key), f"{key} mismatch", errors)
    _require(prior.get("profile") not in {None, HIGH_RISK_PROFILE}, "unknown profile cannot be reused", errors)
    _require(prior.get("pullRequestNumber") == current.get("pullRequestNumber"), "pull request identity mismatch", errors)
    prior_run = prior.get("run")
    _require(isinstance(prior_run, dict), "prior run evidence is missing", errors)
    if isinstance(prior_run, dict):
        _require(type(prior_run.get("id")) is int and prior_run.get("id", 0) > 0, "prior run ID is missing", errors)
        _require(type(prior_run.get("attempt")) is int and prior_run.get("attempt", 0) > 0, "prior run attempt is missing", errors)
        _require(prior_run.get("status") == "completed" and prior_run.get("conclusion") == "success", "prior run did not succeed", errors)
        _require(prior_run.get("headSha") == prior.get("pullRequestHeadSha"), "prior run is stale for the PR head", errors)
    errors.extend(validate_job_evidence(prior.get("jobs", []), prior.get("requiredJobs", {})))
    if errors:
        return False, errors[0]
    return True, "exact PR validation evidence is equivalent to the dev push tree"


def prove_promotion_equivalence(prior: dict[str, Any], current: dict[str, Any]) -> tuple[bool, str]:
    """Prove a dev-push Standard CI run covers an identical main promotion tree."""
    errors: list[str] = []
    _require(isinstance(prior, dict) and isinstance(current, dict), "promotion evidence is missing", errors)
    _require(prior.get("event") == "push" and current.get("event") == "pull_request", "promotion event mismatch", errors)
    _require(prior.get("sourceRef") == "refs/heads/dev", "promotion prior source is not dev", errors)
    _require(str(current.get("sourceRef", "")).startswith("refs/pull/"), "promotion source is not a PR merge ref", errors)
    _require(prior.get("repository") == current.get("repository") == REPOSITORY, "repository mismatch", errors)
    for key in ("workflow", "workflowRevision", "testedTreeSha", "profile", "inputs", "pullRequestNumber", "pullRequestHeadSha"):
        _require(prior.get(key) == current.get(key), f"promotion {key} mismatch", errors)
    prior_run = prior.get("run")
    _require(isinstance(prior_run, dict), "promotion prior run evidence is missing", errors)
    if isinstance(prior_run, dict):
        _require(type(prior_run.get("id")) is int and prior_run.get("id", 0) > 0, "promotion prior run ID is missing", errors)
        _require(type(prior_run.get("attempt")) is int and prior_run.get("attempt", 0) > 0, "promotion prior run attempt is missing", errors)
        _require(prior_run.get("status") == "completed" and prior_run.get("conclusion") == "success", "promotion prior run did not succeed", errors)
        _require(prior_run.get("headSha") == current.get("pullRequestHeadSha"), "promotion prior run is stale for the PR head", errors)
    errors.extend(validate_job_evidence(prior.get("jobs", []), prior.get("requiredJobs", {})))
    if errors:
        return False, errors[0]
    return True, "exact dev-push Standard CI evidence covers the promotion merge tree"


def _gh_json(path: str) -> Any:
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    environment = dict(os.environ)
    if token:
        environment["GH_TOKEN"] = token
    return json.loads(_run(["gh", "api", path, "-H", "Accept: application/vnd.github+json"]))


def _gh_download(run_id: int, attempt: int, destination: Path, artifact_prefix: str) -> None:
    name = f"{artifact_prefix}-{run_id}-{attempt}"
    _run(["gh", "run", "download", str(run_id), "-n", name, "-D", str(destination)])


def _single_pr(repository: str, current_sha: str, base_ref: str) -> dict[str, Any]:
    pulls = _gh_json(f"repos/{repository}/commits/{current_sha}/pulls")
    matches = [pull for pull in pulls if pull.get("base", {}).get("ref") == base_ref and pull.get("merge_commit_sha") == current_sha and pull.get("merged_at")]
    if len(matches) != 1:
        raise ValueError("merged PR evidence is missing or ambiguous")
    return matches[0]


def _single_successful_run(repository: str, workflow: str, *, head_sha: str, head_branch: str, event: str = "pull_request", branch: str = "dev") -> dict[str, Any]:
    data = _gh_json(f"repos/{repository}/actions/workflows/{workflow}/runs?event={event}&branch={branch}&per_page=100")
    runs = [run for run in data.get("workflow_runs", []) if run.get("head_sha") == head_sha and run.get("head_branch") == head_branch]
    if len(runs) != 1:
        raise ValueError("successful PR run is missing or ambiguous")
    run = runs[0]
    if run.get("path") not in (None, workflow) or run.get("event") not in (None, event):
        raise ValueError("workflow run identity is not exact")
    if run.get("status") != "completed" or run.get("conclusion") != "success":
        raise ValueError("the exact PR run failed or is incomplete")
    return run


def _jobs(repository: str, run: dict[str, Any]) -> list[dict[str, Any]]:
    data = _gh_json(f"repos/{repository}/actions/runs/{run['id']}/attempts/{run.get('run_attempt', 1)}/jobs?per_page=100")
    return data.get("jobs", [])


def _current_tree(root: Path, sha: str) -> str:
    return _git(root, "rev-parse", f"{sha}^{{tree}}")


def _current_workflow_blob(root: Path, sha: str, workflow: str) -> str:
    return _git(root, "rev-parse", f"{sha}:{workflow}")


def _workflow_blob(repository: str, sha: str, workflow: str) -> str:
    value = _gh_json(f"repos/{repository}/contents/{workflow}?ref={sha}")
    blob = value.get("sha") if isinstance(value, dict) else None
    if not isinstance(blob, str) or not blob:
        raise ValueError("workflow revision evidence is missing")
    return blob


def _runtime_prior_evidence(root: Path, repository: str, pull: dict[str, Any], run: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="clashcookies-2217-") as temporary:
        destination = Path(temporary)
        _gh_download(int(run["id"]), int(run.get("run_attempt", 1)), destination, "runtime-artifact")
        manifests = list(destination.rglob("*.manifest.json"))
        if len(manifests) != 1:
            raise ValueError("runtime artifact manifest is missing or ambiguous")
        manifest = json.loads(manifests[0].read_text(encoding="utf-8"))
    source = manifest.get("source", {})
    artifact = manifest.get("artifact", {})
    workflow = manifest.get("workflow", {})
    build = manifest.get("build", {})
    tested_sha = source.get("gitSha")
    if not isinstance(tested_sha, str) or not _SHA.fullmatch(tested_sha):
        raise ValueError("tested merge-tree SHA is missing")
    tested_tree = _gh_json(f"repos/{repository}/git/commits/{tested_sha}").get("tree", {}).get("sha")
    if not isinstance(tested_tree, str) or not tested_tree:
        raise ValueError("tested merge-tree evidence is missing")
    if (
        str(workflow.get("runId")) != str(run["id"])
        or str(workflow.get("runAttempt")) != str(run.get("run_attempt", 1))
        or workflow.get("event") != "pull_request"
        or workflow.get("workflowPath") != RUNTIME_WORKFLOW
        or artifact.get("profile") != RUNTIME_PROFILE
        or artifact.get("artifactClass") != RUNTIME_PROFILE
        or artifact.get("nonProductionEvidence") is not True
    ):
        raise ValueError("runtime artifact manifest is not bound to the exact successful PR attempt")
    return {
        "repository": repository,
        "workflow": RUNTIME_WORKFLOW,
        "event": "pull_request",
        "workflowRevision": _workflow_blob(repository, tested_sha, RUNTIME_WORKFLOW),
        "baseSha": pull.get("base", {}).get("sha"),
        "pullRequestNumber": pull.get("number"),
        "pullRequestHeadSha": pull.get("head", {}).get("sha"),
        "testedTreeSha": tested_tree,
        "sourceRef": workflow.get("sourceRef"),
        "profile": artifact.get("profile"),
        "inputs": {
            "artifactClass": artifact.get("artifactClass"),
            "image": build.get("baseImage"),
            "platform": build.get("platform"),
            "signerWorkflow": workflow.get("signerWorkflow"),
        },
        "run": {
            "id": int(run["id"]),
            "attempt": int(run.get("run_attempt", 1)),
            "status": run.get("status"),
            "conclusion": run.get("conclusion"),
            "headSha": pull.get("head", {}).get("sha"),
        },
        "jobs": _jobs(repository, run),
        "requiredJobs": {name: sorted(steps) for name, steps in RUNTIME_REQUIRED_JOBS.items()},
    }


def _standard_prior_evidence(root: Path, repository: str, pull: dict[str, Any], run: dict[str, Any], current_sha: str, current_tree: str) -> dict[str, Any]:
    base_sha = pull.get("base", {}).get("sha")
    return {
        "repository": repository,
        "workflow": STANDARD_WORKFLOW,
        "event": "pull_request",
        "workflowRevision": _current_workflow_blob(root, base_sha, STANDARD_WORKFLOW),
        "baseSha": base_sha,
        "pullRequestNumber": pull.get("number"),
        "pullRequestHeadSha": pull.get("head", {}).get("sha"),
        "testedTreeSha": current_tree,
        "sourceRef": f"refs/pull/{pull.get('number')}/merge",
        "profile": "standard-ci",
        "inputs": {"nodeVersion": "20", "testContract": "full-application"},
        "run": {
            "id": int(run["id"]),
            "attempt": int(run.get("run_attempt", 1)),
            "status": run.get("status"),
            "conclusion": run.get("conclusion"),
            "headSha": pull.get("head", {}).get("sha"),
        },
        "jobs": _jobs(repository, run),
        "requiredJobs": {name: sorted(steps) for name, steps in STANDARD_REQUIRED_JOBS.items()},
    }


def _current_evidence(*, repository: str, workflow: str, workflow_revision: str, base_sha: str, pull_number: int, tree_sha: str, profile: str, inputs: dict[str, Any], head_sha: str, run_id: int, run_attempt: int) -> dict[str, Any]:
    return {
        "repository": repository,
        "workflow": workflow,
        "event": "push",
        "workflowRevision": workflow_revision,
        "baseSha": base_sha,
        "pullRequestNumber": pull_number,
        "pullRequestHeadSha": None,
        "testedTreeSha": tree_sha,
        "sourceRef": "refs/heads/dev",
        "profile": profile,
        "inputs": inputs,
        "run": {"id": run_id, "attempt": run_attempt, "status": "in_progress", "conclusion": None, "headSha": None},
        "jobs": [],
        "requiredJobs": {},
        "headSha": head_sha,
    }


def _reuse(kind: str, root: Path) -> dict[str, Any]:
    result = {"reuse": False, "reason": "full validation required"}
    try:
        repository = os.environ.get("GITHUB_REPOSITORY", REPOSITORY)
        current_sha = os.environ["GITHUB_SHA"]
        if kind == "promotion":
            if os.environ.get("GITHUB_EVENT_NAME") != "pull_request" or os.environ.get("GITHUB_BASE_REF") != "main" or os.environ.get("GITHUB_HEAD_REF") != "dev":
                raise ValueError("event is not a dev-to-main promotion pull request")
            number = os.environ.get("PR_NUMBER")
            if not number:
                raise ValueError("promotion pull request number is missing")
            pull = _gh_json(f"repos/{repository}/pulls/{number}")
            if pull.get("base", {}).get("ref") != "main" or pull.get("head", {}).get("ref") != "dev":
                raise ValueError("promotion pull request branches are not exact")
            run = _single_successful_run(repository, STANDARD_WORKFLOW, head_sha=pull["head"]["sha"], head_branch="dev", event="push", branch="dev")
            tree_sha = _current_tree(root, current_sha)
            prior_tree = _gh_json(f"repos/{repository}/git/commits/{pull['head']['sha']}").get("tree", {}).get("sha")
            if prior_tree != tree_sha:
                raise ValueError("promotion merge tree differs from the tested dev tree")
            prior = {
                "repository": repository,
                "workflow": STANDARD_WORKFLOW,
                "event": "push",
                "workflowRevision": _workflow_blob(repository, pull["head"]["sha"], STANDARD_WORKFLOW),
                "baseSha": pull.get("base", {}).get("sha"),
                "pullRequestNumber": pull.get("number"),
                "pullRequestHeadSha": pull.get("head", {}).get("sha"),
                "testedTreeSha": prior_tree,
                "sourceRef": "refs/heads/dev",
                "profile": "standard-ci",
                "inputs": {"nodeVersion": "20", "testContract": "full-application"},
                "run": {"id": int(run["id"]), "attempt": int(run.get("run_attempt", 1)), "status": run.get("status"), "conclusion": run.get("conclusion"), "headSha": pull.get("head", {}).get("sha")},
                "jobs": _jobs(repository, run),
                "requiredJobs": {name: sorted(steps) for name, steps in STANDARD_REQUIRED_JOBS.items()},
            }
            current = {
                "repository": repository,
                "workflow": STANDARD_WORKFLOW,
                "event": "pull_request",
                "workflowRevision": _current_workflow_blob(root, current_sha, STANDARD_WORKFLOW),
                "baseSha": pull.get("base", {}).get("sha"),
                "pullRequestNumber": pull.get("number"),
                "pullRequestHeadSha": pull.get("head", {}).get("sha"),
                "testedTreeSha": tree_sha,
                "sourceRef": f"refs/pull/{pull.get('number')}/merge",
                "profile": "standard-ci",
                "inputs": {"nodeVersion": "20", "testContract": "full-application"},
                "run": {"id": int(os.environ.get("GITHUB_RUN_ID", "1")), "attempt": int(os.environ.get("GITHUB_RUN_ATTEMPT", "1")), "status": "in_progress", "conclusion": None, "headSha": None},
                "jobs": [],
                "requiredJobs": {},
            }
            ok, reason = prove_promotion_equivalence(prior, current)
            result = {"reuse": ok, "reason": reason, "priorRun": prior.get("run")}
            return result

        base_sha = os.environ.get("PUSH_BEFORE_SHA") or os.environ.get("GITHUB_EVENT_BEFORE", "")
        if not base_sha:
            raise ValueError("push base SHA is missing")
        if os.environ.get("GITHUB_EVENT_NAME") != "push" or os.environ.get("GITHUB_REF") != "refs/heads/dev":
            raise ValueError("event is not a development push")
        pull = _single_pr(repository, current_sha, "dev")
        if pull.get("base", {}).get("sha") != base_sha:
            raise ValueError("push base does not match merged PR base")
        classification = classify_changes(root=root, base=base_sha, head=current_sha, event="push")
        if classification.get("classification") == "unknown":
            raise ValueError("unknown change classification")
        workflow = RUNTIME_WORKFLOW if kind == "runtime" else STANDARD_WORKFLOW
        run = _single_successful_run(repository, workflow, head_sha=pull["head"]["sha"], head_branch=pull["head"]["ref"], event="pull_request", branch="dev")
        tree_sha = _current_tree(root, current_sha)
        if kind == "runtime":
            prior = _runtime_prior_evidence(root, repository, pull, run)
            current = _current_evidence(
                repository=repository,
                workflow=workflow,
                workflow_revision=_current_workflow_blob(root, current_sha, workflow),
                base_sha=base_sha,
                pull_number=int(pull["number"]),
                tree_sha=tree_sha,
                profile=RUNTIME_PROFILE,
                inputs={
                    "artifactClass": RUNTIME_PROFILE,
                    "image": RUNTIME_IMAGE,
                    "platform": RUNTIME_PLATFORM,
                    "signerWorkflow": RUNTIME_WORKFLOW,
                },
                head_sha=current_sha,
                run_id=int(os.environ.get("GITHUB_RUN_ID", "1")),
                run_attempt=int(os.environ.get("GITHUB_RUN_ATTEMPT", "1")),
            )
        else:
            current_revision = _current_workflow_blob(root, current_sha, workflow)
            if current_revision != _current_workflow_blob(root, base_sha, workflow):
                raise ValueError("workflow changed in the merged PR")
            prior = _standard_prior_evidence(root, repository, pull, run, current_sha, tree_sha)
            current = _current_evidence(
                repository=repository,
                workflow=workflow,
                workflow_revision=current_revision,
                base_sha=base_sha,
                pull_number=int(pull["number"]),
                tree_sha=tree_sha,
                profile="standard-ci",
                inputs=prior["inputs"],
                head_sha=current_sha,
                run_id=int(os.environ.get("GITHUB_RUN_ID", "1")),
                run_attempt=int(os.environ.get("GITHUB_RUN_ATTEMPT", "1")),
            )
        ok, reason = prove_equivalence(prior, current)
        result = {"reuse": ok, "reason": reason, "priorRun": prior.get("run"), "classification": classification}
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
        result["reason"] = str(error)
    return result


def _write_outputs(result: dict[str, Any]) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if not output_path:
        return
    with open(output_path, "a", encoding="utf-8") as output:
        output.write(f"reuse_integration={'true' if result.get('reuse') else 'false'}\n")
        output.write(f"reuse_reason={result.get('reason', 'full validation required')}\n")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("classify", "reuse-runtime", "reuse-standard", "reuse-promotion", "prove"))
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument("--event")
    parser.add_argument("--root", default=".")
    parser.add_argument("--prior")
    parser.add_argument("--current")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    if args.command == "classify":
        value = classify_changes(root=root, base=args.base, head=args.head or os.environ.get("GITHUB_SHA", ""), event=args.event or os.environ.get("GITHUB_EVENT_NAME", "unknown"))
        print(json.dumps(value, sort_keys=True))
        return 0
    if args.command == "prove":
        if not args.prior or not args.current:
            parser.error("prove requires --prior and --current")
        prior = json.loads(Path(args.prior).read_text(encoding="utf-8"))
        current = json.loads(Path(args.current).read_text(encoding="utf-8"))
        ok, reason = prove_equivalence(prior, current)
        print(json.dumps({"equivalent": ok, "reason": reason}, sort_keys=True))
        return 0 if ok else 1
    kind = "runtime" if args.command == "reuse-runtime" else "promotion" if args.command == "reuse-promotion" else "standard"
    result = _reuse(kind, root)
    _write_outputs(result)
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
