#!/usr/bin/env python3
"""Fail-closed admission of earlier exact-tree validation evidence on dev and main pushes."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
import urllib.request
from typing import Any

try:
    from scripts import ci_validation
except ImportError:  # run as a script from the scripts directory
    import ci_validation


WORKFLOW_PATH = ".github/workflows/ci.yml"
TRUSTED_ACTOR = "tonykslee"
EVIDENCE_PREFIX = "Record tested tree evidence "
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
EVIDENCE_RE = re.compile(r"^[0-9a-f]{64}$")
REPOSITORY = "tonykslee/ClashCookies"
# A promotion that changes any of these is validated in full: evidence produced
# under one definition of the checks never satisfies another.
POLICY_PATHS = (
    WORKFLOW_PATH,
    "scripts/ci_validation.py",
    "scripts/ci_tested_tree_admission.py",
    "scripts/ci-test-selection.cjs",
    "scripts/related-tests.cjs",
    "scripts/verify-postgres-suites.sh",
    "scripts/check-postgres-suite-results.cjs",
    "vitest.config.ts",
    "vitest.row-lock-control.config.ts",
)
# Matches the runtime artifact retention period's order of magnitude; older
# evidence ran against runner images and dependencies too far from today's.
MAX_EVIDENCE_AGE = timedelta(days=7)
ADMISSION_STEP = "Check exact merged PR validation evidence"
CORE_STEPS = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")


def _fail(reason: str) -> dict[str, Any]:
    """Return a visible decision that leaves all CI work enabled."""
    return {"reuse": False, "reason": reason}


def _valid_sha(value: Any, pattern: re.Pattern[str]) -> bool:
    """Require a lowercase immutable Git identity with the requested width."""
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def evidence_step_name(evidence_sha: str, integration_profile: str, pr_number: int,
                       base_sha: str, head_sha: str, tree_sha: str, unit_test_scope: str) -> str:
    """Return the marker a PR run must have recorded: its inputs and the checkout it tested.

    GitHub empties a run's `pull_requests` once the PR merges, so ci.yml writes
    the PR and its test-merge parents and tree into this step name.
    """
    if unit_test_scope not in {"full", "affected"}:
        raise ValueError("unit-test scope marker is missing or invalid")
    return (f"{EVIDENCE_PREFIX}{evidence_sha} profile={integration_profile} unit_tests={unit_test_scope}"
            f" pr={pr_number} base={base_sha} head={head_sha} tree={tree_sha}")


def _steps(job: dict[str, Any]) -> dict[str, str | None]:
    """Index exact provider step names and conclusions, rejecting ambiguity."""
    steps = job.get("steps")
    if not isinstance(steps, list):
        raise ValueError("job steps are missing")
    values: dict[str, str] = {}
    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("name"), str):
            raise ValueError("malformed step metadata")
        if step["name"] in values:
            raise ValueError("duplicate step identity")
        values[step["name"]] = step.get("conclusion")
    return values


def _reconstruct_pr_tree(base_sha: str, head_sha: str, repository_root: Path | None = None) -> str:
    """Recreate GitHub's PR merge tree from immutable base/head commits."""
    if not _valid_sha(base_sha, SHA_RE) or not _valid_sha(head_sha, SHA_RE):
        raise ValueError("pull request base/head commit is malformed")
    environment = os.environ.copy()
    environment["GIT_TERMINAL_PROMPT"] = "0"
    subprocess.run(["git", "fetch", "--no-tags", "origin", base_sha, head_sha], cwd=repository_root,
                   check=True, capture_output=True, text=True, timeout=20, env=environment)
    result = subprocess.run(["git", "merge-tree", "--write-tree", base_sha, head_sha], cwd=repository_root,
                            check=True, capture_output=True, text=True, timeout=20, env=environment)
    tree = result.stdout.splitlines()[0] if result.stdout.splitlines() else ""
    if not _valid_sha(tree, SHA_RE):
        raise ValueError("synthetic merge tree could not be reconstructed")
    return tree


def admit_tested_tree(
    *, repository: str, actor: str, resulting_sha: str, resulting_tree: str,
    resulting_parents: list[str], evidence_sha: str, integration_profile: str,
    merged_pr: dict[str, Any], run: dict[str, Any], jobs_attempt: int,
    reconstructed_tree: str, jobs: list[dict[str, Any]],
) -> dict[str, Any]:
    """Admit only one trusted, completed run whose exact CI evidence matches."""
    try:
        if repository != "tonykslee/ClashCookies" or actor != TRUSTED_ACTOR:
            return _fail("repository or push actor is not trusted")
        if not _valid_sha(resulting_sha, SHA_RE) or not _valid_sha(resulting_tree, SHA_RE):
            return _fail("resulting commit identity is malformed")
        if not _valid_sha(evidence_sha, EVIDENCE_RE):
            return _fail("current validation inputs are unavailable")
        if integration_profile not in {"ordinary-smoke", "full"}:
            return _fail("integration profile is not eligible for reuse")
        if merged_pr.get("state") != "closed" or merged_pr.get("merged") is not True:
            return _fail("matching pull request is not merged")
        if merged_pr.get("merge_commit_sha", "").lower() != resulting_sha.lower():
            return _fail("pull request merge commit does not match dev push")
        base = merged_pr.get("base")
        head = merged_pr.get("head")
        if not isinstance(base, dict) or not isinstance(head, dict):
            return _fail("pull request base or head metadata is missing")
        repo_id = base.get("repo", {}).get("id")
        if (base.get("ref") != "dev" or head.get("repo", {}).get("full_name") != repository
                or not isinstance(repo_id, int) or head.get("repo", {}).get("id") != repo_id):
            return _fail("pull request did not originate from trusted dev context")
        if not isinstance(head.get("ref"), str) or not head["ref"].startswith("feature/"):
            return _fail("pull request source branch is outside the trusted feature namespace")
        if merged_pr.get("user", {}).get("login") != TRUSTED_ACTOR:
            return _fail("pull request author is not trusted")
        if not _valid_sha(head.get("sha"), SHA_RE):
            return _fail("merged pull request head identity is malformed")
        if len(resulting_parents) != 2 or not all(_valid_sha(parent, SHA_RE) for parent in resulting_parents):
            return _fail("resulting commit is not a two-parent merge")
        base_sha, head_sha = resulting_parents
        if head_sha != head["sha"]:
            return _fail("resulting merge commit did not merge the pull request head")
        number = merged_pr.get("number")
        if not isinstance(number, int) or number <= 0:
            return _fail("pull request number is malformed")

        if run.get("name") != "CI" or run.get("path") != WORKFLOW_PATH or run.get("event") != "pull_request":
            return _fail("evidence is from another workflow or event")
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            return _fail("pull request workflow attempt is incomplete or unsuccessful")
        if any(run.get(key, {}).get("login") != TRUSTED_ACTOR for key in ("actor", "triggering_actor")):
            return _fail("workflow run actor is not trusted")
        if any(run.get(key, {}).get("id") != repo_id for key in ("repository", "head_repository")):
            return _fail("workflow run base or source repository is not trusted")
        if run.get("head_branch") != head.get("ref"):
            return _fail("workflow run source branch differs from merged pull request")
        merged_at = merged_pr.get("merged_at")
        created_at = run.get("created_at")
        updated_at = run.get("updated_at")
        if not all(isinstance(value, str) for value in (merged_at, created_at, updated_at)):
            return _fail("workflow or merge timestamps are missing")
        if datetime.fromisoformat(created_at.replace("Z", "+00:00")) > datetime.fromisoformat(merged_at.replace("Z", "+00:00")):
            return _fail("validation run started after the pull request merge")
        if datetime.fromisoformat(updated_at.replace("Z", "+00:00")) > datetime.fromisoformat(merged_at.replace("Z", "+00:00")):
            return _fail("validation run was superseded after the pull request merge")
        if not isinstance(run.get("id"), int) or run["id"] <= 0:
            return _fail("workflow run identity is malformed")
        if not isinstance(run.get("run_attempt"), int) or run["run_attempt"] < 1:
            return _fail("workflow run attempt is malformed")
        if jobs_attempt != run["run_attempt"]:
            return _fail("job metadata is from another workflow attempt")
        if run.get("head_sha") != head_sha:
            return _fail("workflow run source revision differs from merged pull request")
        # The live view is normally empty after the merge. If GitHub does list
        # anything, it must be exactly this pull request.
        pull_requests = run.get("pull_requests")
        if not isinstance(pull_requests, list) or len(pull_requests) > 1:
            return _fail("workflow run pull request association is missing or ambiguous")
        for run_pr in pull_requests:
            if run_pr.get("number") != number:
                return _fail("workflow run belongs to another pull request")
            if (run_pr.get("base", {}).get("ref") != "dev"
                    or run_pr.get("base", {}).get("repo", {}).get("id") != repo_id
                    or run_pr.get("head", {}).get("repo", {}).get("id") != repo_id):
                return _fail("workflow run base or source repository is not trusted")
            if run_pr.get("head", {}).get("sha") != head_sha:
                return _fail("workflow run source revision differs from merged pull request")
        if reconstructed_tree.lower() != resulting_tree.lower():
            return _fail("reconstructed synthetic merge tree differs from resulting dev tree")

        by_name = {job.get("name"): job for job in jobs if isinstance(job, dict)}
        if len(by_name) != len(jobs):
            return _fail("job identities are malformed or duplicated")
        if any(job.get("run_attempt") != run["run_attempt"] for job in jobs):
            return _fail("job result is from another workflow attempt")
        if any(job.get("run_id") != run["id"] or job.get("head_sha") != head_sha for job in jobs):
            return _fail("job result is from another workflow run or revision")
        checks = by_name.get("checks")
        if not checks or checks.get("status") != "completed" or checks.get("conclusion") != "success":
            return _fail("Standard CI job is missing or unsuccessful")

        check_steps = _steps(checks)
        marker = evidence_step_name(evidence_sha, integration_profile, number, base_sha, head_sha, resulting_tree, "full")
        if ([name for name in check_steps if name.startswith(EVIDENCE_PREFIX)] != [marker]
                or check_steps[marker] != "success"):
            return _fail("exact validation input marker is missing or unsuccessful")
        required = ("Checkout code", "Classify changed files", "Setup Node.js", "Install dependencies", "Lint, test and build in parallel", "Select PostgreSQL scenarios")
        if any(check_steps.get(name) != "success" for name in required):
            return _fail("one or more required application validation steps did not succeed")
        postgres_markers = [
            name for name, conclusion in check_steps.items()
            if name.startswith("Record PostgreSQL selection required=") and conclusion == "success"
        ]
        if len(postgres_markers) != 1 or postgres_markers[0].rsplit("=", 1)[1] not in {"true", "false"}:
            return _fail("actual PostgreSQL scenario selection is missing or ambiguous")
        postgres_required = postgres_markers[0].endswith("=true")
        if check_steps.get("Run PostgreSQL scenarios") != ("success" if postgres_required else "skipped"):
            return _fail("PostgreSQL validation result is missing or unsuccessful")
        if integration_profile == "full" and not postgres_required:
            return _fail("full integration evidence skipped PostgreSQL scenarios")
        return {"reuse": True, "reason": "trusted completed PR run proves exact dev tree and coverage", "runId": run["id"], "runAttempt": run["run_attempt"],
                "postgresRan": postgres_required}
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        return _fail(f"malformed evidence: {error}")


def _request(url: str, token: str) -> Any:
    """Read one GitHub REST resource with the workflow's read-only token."""
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ClashCookies-CI-tested-tree-admission",
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def _find_pull_number(commit_message: str) -> int | None:
    """Extract the conventional PR number from a GitHub merge message."""
    match = re.search(r"(?:pull request #|\(#)([1-9][0-9]*)", commit_message, re.IGNORECASE)
    return int(match.group(1)) if match else None


def find_evidence(*, repository: str, actor: str, resulting_sha: str, resulting_tree: str, evidence_sha: str,
                  integration_profile: str, token: str) -> dict[str, Any]:
    """Read immutable GitHub run/job metadata and fail closed on ambiguity."""
    if repository != "tonykslee/ClashCookies" or actor != TRUSTED_ACTOR:
        return _fail("repository or push actor is not trusted")
    if not _valid_sha(resulting_sha, SHA_RE) or not _valid_sha(resulting_tree, SHA_RE):
        return _fail("resulting commit identity is malformed")
    if not token:
        return _fail("GitHub Actions read token is unavailable")
    api = "https://api.github.com/repos/" + repository
    try:
        commit = _request(f"{api}/commits/{resulting_sha}", token)
        pr_number = _find_pull_number(commit["commit"]["message"])
        if pr_number is None:
            return _fail("dev commit does not identify a merged pull request")
        merged_pr = _request(f"{api}/pulls/{pr_number}", token)
        parents = [parent["sha"] for parent in commit["parents"]]
        if len(parents) != 2 or not all(_valid_sha(parent, SHA_RE) for parent in parents):
            return _fail("resulting commit is not a two-parent merge")
        if commit["commit"]["tree"]["sha"] != resulting_tree:
            return _fail("provider tree differs from the checked-out dev tree")
        head_sha = merged_pr["head"]["sha"]
        if not _valid_sha(head_sha, SHA_RE):
            return _fail("merged pull request head identity is malformed")
        # Look runs up by immutable head revision, not by the run's live
        # pull_requests view. More than one run for it is ambiguous.
        listing = _request(f"{api}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={head_sha}&per_page=100", token)
        runs = listing["workflow_runs"]
        if not isinstance(runs, list) or len(runs) != 1 or listing["total_count"] != 1:
            return _fail("exact tested-tree PR workflow run is missing or ambiguous")
        run = runs[0]
        if not all(isinstance(run.get(key), int) and run[key] > 0 for key in ("id", "run_attempt")):
            return _fail("workflow run identity is malformed")
        jobs_payload = _request(f"{api}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100", token)
        jobs = jobs_payload.get("jobs")
        if not isinstance(jobs, list) or jobs_payload.get("total_count") != len(jobs):
            return _fail("attempt job metadata is malformed or incomplete")
        return admit_tested_tree(
            repository=repository, actor=actor, resulting_sha=resulting_sha, resulting_tree=resulting_tree,
            resulting_parents=parents, evidence_sha=evidence_sha, integration_profile=integration_profile,
            merged_pr=merged_pr, run=run, reconstructed_tree=_reconstruct_pr_tree(*parents), jobs=jobs,
            jobs_attempt=run["run_attempt"],
        )
    except Exception as error:  # malformed provider payloads also require the full fallback
        return _fail(f"GitHub evidence unavailable: {type(error).__name__}")


def _local_git(root: Path | None, *arguments: str) -> str:
    return subprocess.run(["git", *arguments], cwd=root, check=True, capture_output=True, text=True, timeout=20).stdout.strip()


def find_main_evidence(*, repository: str, actor: str, resulting_sha: str, resulting_tree: str, before_sha: str,
                       token: str, root: Path | None = None, now: datetime | None = None) -> dict[str, Any]:
    """Admit dev evidence for a main push only when the promoted tree is identical.

    A reuse decision also says which checks the earlier evidence left out, so the
    main run executes them: main never ends up with less coverage than a full run.
    """
    if repository != REPOSITORY or actor != TRUSTED_ACTOR:
        return _fail("repository or push actor is not trusted")
    if not all(_valid_sha(value, SHA_RE) for value in (resulting_sha, resulting_tree, before_sha)):
        return _fail("resulting commit identity is malformed")
    if not token:
        return _fail("GitHub Actions read token is unavailable")
    try:
        parents = _local_git(root, "log", "-1", "--format=%P", resulting_sha).split()
        if len(parents) != 2 or parents[0] != before_sha or not _valid_sha(parents[1], SHA_RE):
            return _fail("main push is not a single promotion merge onto the previous main")
        dev_sha = parents[1]
        if _local_git(root, "rev-parse", f"{dev_sha}^{{tree}}") != resulting_tree:
            return _fail("promoted main tree differs from the tested dev tree")
        if _local_git(root, "diff", "--name-only", "--no-renames", before_sha, resulting_sha, "--", *POLICY_PATHS):
            return _fail("this promotion changes the validation policy")

        api = "https://api.github.com/repos/" + repository
        listing = _request(f"{api}/actions/workflows/ci.yml/runs?branch=dev&event=push&head_sha={dev_sha}&per_page=100", token)
        runs = listing["workflow_runs"]
        if not isinstance(runs, list) or len(runs) != 1 or listing["total_count"] != 1:
            return _fail("dev push workflow run is missing or ambiguous")
        run = runs[0]
        if (run.get("path") != WORKFLOW_PATH or run.get("event") != "push" or run.get("head_branch") != "dev"
                or run.get("head_sha") != dev_sha):
            return _fail("evidence is from another workflow, event, branch or revision")
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            return _fail("dev push workflow run is incomplete or unsuccessful")
        if run.get("run_attempt") != 1 or not isinstance(run.get("id"), int) or run["id"] <= 0:
            return _fail("dev push workflow run was re-run or its identity is malformed")
        if any(run.get(key, {}).get("login") != TRUSTED_ACTOR for key in ("actor", "triggering_actor")):
            return _fail("workflow run actor is not trusted")
        if any(run.get(key, {}).get("full_name") != repository for key in ("repository", "head_repository")):
            return _fail("workflow run repository is not trusted")
        age = (now or datetime.now(timezone.utc)) - datetime.fromisoformat(run["updated_at"].replace("Z", "+00:00"))
        if age > MAX_EVIDENCE_AGE:
            return _fail("dev push evidence is stale")

        payload = _request(f"{api}/actions/runs/{run['id']}/attempts/1/jobs?per_page=100", token)
        jobs = payload["jobs"]
        if not isinstance(jobs, list) or payload["total_count"] != len(jobs):
            return _fail("attempt job metadata is malformed or incomplete")
        by_name = {job["name"]: job for job in jobs}
        if len(jobs) != 2 or set(by_name) != {"checks", "Real Docker lifecycle"}:
            return _fail("required jobs are missing or unexpected")
        for job in jobs:
            if job.get("run_id") != run["id"] or job.get("run_attempt") != 1 or job.get("head_sha") != dev_sha:
                return _fail("job result is from another run, attempt or revision")
            if job.get("status") != "completed" or job.get("conclusion") != "success":
                return _fail("a required job did not succeed")
        if _steps(by_name["Real Docker lifecycle"]).get("Run production wrapper lifecycle tests") != "success":
            return _fail("Docker lifecycle tests did not succeed")

        steps = _steps(by_name["checks"])
        core = {steps.get(name) for name in CORE_STEPS}
        if core == {"success"}:
            postgres = steps.get("Run PostgreSQL scenarios")
            if postgres not in {"success", "skipped"}:
                return _fail("PostgreSQL validation result is missing or unsuccessful")
            # The dev push Test step is the one main runs, readiness suite included.
            run_postgres, run_readiness = postgres != "success", False
        elif core == {"skipped"}:
            if steps.get(ADMISSION_STEP) != "success":
                return _fail("skipped dev checks lack a successful evidence admission")
            profile, evidence_sha = ci_validation.dev_validation_inputs(root or Path.cwd(), before_sha, dev_sha)
            earlier = find_evidence(repository=repository, actor=TRUSTED_ACTOR, resulting_sha=dev_sha,
                                    resulting_tree=resulting_tree, evidence_sha=evidence_sha,
                                    integration_profile=profile, token=token)
            if earlier.get("reuse") is not True:
                return _fail(f"pull request evidence was rejected: {earlier.get('reason')}")
            run_postgres = earlier.get("postgresRan") is not True
            run_readiness = profile != ci_validation.FULL_INTEGRATION_PROFILE
        else:
            return _fail("dev checks are partial, failed or missing")
        return {"reuse": True, "reason": "completed dev evidence proves the identical promoted tree",
                "devRunId": run["id"], "runPostgres": run_postgres, "runReadiness": run_readiness}
    except Exception as error:  # any unreadable evidence requires the full checks
        return _fail(f"promotion evidence unavailable: {type(error).__name__}")


def main() -> int:
    """Run the fail-closed push admission check and print its decision."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--actor", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--tree", required=True)
    parser.add_argument("--evidence-sha", default="")
    parser.add_argument("--integration-profile", default="")
    parser.add_argument("--ref-name", default="dev", choices=("dev", "main"))
    parser.add_argument("--before", default="")
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN", "")
    if args.ref_name == "main":
        result = find_main_evidence(repository=args.repository, actor=args.actor, resulting_sha=args.sha,
                                    resulting_tree=args.tree, before_sha=args.before, token=token)
    else:
        result = find_evidence(repository=args.repository, actor=args.actor, resulting_sha=args.sha,
                               resulting_tree=args.tree, evidence_sha=args.evidence_sha,
                               integration_profile=args.integration_profile, token=token)
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
