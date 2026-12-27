#!/usr/bin/env python3
"""Admit exact successful PR lifecycle checks for the matching dev merge tree."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode
import urllib.request


REPOSITORY = "tonykslee/ClashCookies"
TRUSTED_ACTOR = "tonykslee"
TRUSTED_ACTOR_ID = 18295450
TRUSTED_REPOSITORY_ID = 668452496
TRUSTED_OWNER_ID = 18295450
WORKFLOW_PATH = ".github/workflows/runtime-artifact.yml"
MAX_EVIDENCE_AGE = timedelta(days=7)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
FINGERPRINT_RE = re.compile(r"^[0-9a-f]{64}$")
MARKER_RE = re.compile(
    r"^Record runtime lifecycle evidence pr=([1-9][0-9]*) tested=([0-9a-f]{40}) "
    r"tree=([0-9a-f]{40}) base=([0-9a-f]{40}) head=([0-9a-f]{40}) "
    r"workflow=([0-9a-f]{40}) fingerprint=([0-9a-f]{64}) profile=([a-z-]+) context=([0-9a-f]{64})$"
)
PUSH_MARKER_RE = re.compile(
    r"^Record dev lifecycle evidence tested=([0-9a-f]{40}) tree=([0-9a-f]{40}) "
    r"parents=([0-9a-f]{40}),([0-9a-f]{40}) validation=([0-9a-f]{40}) "
    r"fingerprint=([0-9a-f]{64}) profile=([a-z-]+) workflow=([0-9a-f]{40}) "
    r"matrix=([0-9a-f]{64}) context=([0-9a-f]{64})$"
)
MERGE_PR_RE = re.compile(r"Merge pull request #([1-9][0-9]*) from ")
PUBLIC_LIFECYCLE_SCENARIOS = (
    "migration-activation",
    "migration-interruption",
    "partial-history-repair",
    "partial-history-roster",
    "signed-activation",
    "raid-noop",
    "host-transition",
    "interrupted-recovery",
    "interrupted-removal-recovery",
)
REQUIRED_SUCCESSFUL_JOBS = (
    "Build SHA-bound runtime artifact",
    "Generate authenticated runtime artifact attestation",
    "Validate runtime artifact bytes and provenance",
    "Genuine SSH delivery and retained-artifact offline verification",
    "Coordinator integration group A",
    "Coordinator integration group B",
    "Coordinator integration group C",
    "Coordinator integration group D",
    "Retrieve and validate runtime artifact",
)
LIFECYCLE_REQUIRED_STEPS = (
    "Checkout validation probe only",
    "Download exact runtime artifact",
    "Download exact authenticated attestation",
    "Install pinned official GitHub CLI",
    "Require supported official GitHub CLI verifier",
    "Prepare isolated integration runner",
    "Prepare isolated migration databases and runtime inputs",
    "Prepare mandatory migration rehearsal runtime",
    "Initialize verified existing-schema migration baselines",
    "Run mandatory public lifecycle integration",
    "Clean isolated integration services",
)
BASELINE_SCENARIOS = {"migration-interruption"}
WRAPPER_SCENARIOS = {
    "migration-activation", "migration-interruption", "partial-history-repair", "partial-history-roster"
}


def _fail(reason: str) -> dict[str, Any]:
    return {"reuse": False, "reason": reason}


def _valid_sha(value: Any) -> bool:
    return isinstance(value, str) and SHA_RE.fullmatch(value) is not None


def _valid_fingerprint(value: Any) -> bool:
    return isinstance(value, str) and FINGERPRINT_RE.fullmatch(value) is not None


def _parse_time(value: Any) -> datetime:
    if not isinstance(value, str):
        raise ValueError("timestamp is missing")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("timestamp has no timezone")
    return parsed.astimezone(timezone.utc)


def public_lifecycle_job_name(scenario: str) -> str:
    suffix = "" if scenario == "migration-activation" else f" ({scenario})"
    return f"Public lifecycle integration{suffix}"


def matrix_fingerprint() -> str:
    payload = json.dumps(PUBLIC_LIFECYCLE_SCENARIOS, separators=(",", ":")).encode("ascii")
    return hashlib.sha256(payload).hexdigest()


def push_evidence_step_name(*, tested_sha: str, tree_sha: str, parents: list[str],
                            validation_base_sha: str, fingerprint: str,
                            integration_profile: str, workflow_blob: str) -> str:
    """Provider-recorded exact dev-push identity; job head_sha is not trusted."""
    payload = {
        "repository": REPOSITORY, "tested": tested_sha, "tree": tree_sha,
        "parents": parents, "validationBase": validation_base_sha,
        "fingerprint": fingerprint, "integrationProfile": integration_profile,
        "workflowBlob": workflow_blob, "matrixFingerprint": matrix_fingerprint(),
    }
    context = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return (f"Record dev lifecycle evidence tested={tested_sha} tree={tree_sha} "
            f"parents={','.join(parents)} validation={validation_base_sha} "
            f"fingerprint={fingerprint} profile={integration_profile} "
            f"workflow={workflow_blob} matrix={matrix_fingerprint()} context={context}")


def evidence_step_name(*, pr_number: int, merge_base_sha: str, validation_base_sha: str,
                       head_sha: str, tested_sha: str, tree_sha: str, fingerprint: str, integration_profile: str,
                       workflow_blob: str) -> str:
    """Bind the provider step record to all source, tree, policy and profile inputs."""
    payload = {
        "repository": REPOSITORY,
        "pr": pr_number,
        "mergeBase": merge_base_sha,
        "validationBase": validation_base_sha,
        "head": head_sha,
        "tested": tested_sha,
        "tree": tree_sha,
        "fingerprint": fingerprint,
        "integrationProfile": integration_profile,
        "workflowBlob": workflow_blob,
        "matrixFingerprint": matrix_fingerprint(),
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    context = hashlib.sha256(encoded).hexdigest()
    # The REST workflow-job head_sha is not the pull_request test-merge SHA.
    # Put the actual GITHUB_SHA in the provider-recorded step name so lookup can
    # bind it without relying on that ambiguous job field.
    return (f"Record runtime lifecycle evidence pr={pr_number} tested={tested_sha} tree={tree_sha} "
            f"base={merge_base_sha} head={head_sha} workflow={workflow_blob} "
            f"fingerprint={fingerprint} profile={integration_profile} context={context}")


def lifecycle_steps(scenario: str) -> list[dict[str, str]]:
    """Small provider-shaped test fixture for the required scenario step profile."""
    skipped_baseline = scenario not in BASELINE_SCENARIOS
    skipped_wrapper = scenario not in WRAPPER_SCENARIOS
    return [
        {"name": name, "conclusion": "success"}
        for name in LIFECYCLE_REQUIRED_STEPS[:9]
    ] + [
        {"name": "Run mandatory existing-schema baseline migration rehearsal",
         "conclusion": "skipped" if skipped_baseline else "success"},
        {"name": "Run mandatory migration-bearing wrapper lifecycle rehearsal",
         "conclusion": "skipped" if skipped_wrapper else "success"},
        {"name": "Run mandatory public lifecycle integration", "conclusion": "success"},
        {"name": "Clean isolated integration services", "conclusion": "success"},
    ]


def _steps(job: dict[str, Any]) -> dict[str, str | None]:
    values: dict[str, str | None] = {}
    steps = job.get("steps")
    if not isinstance(steps, list):
        raise ValueError("job step metadata is missing")
    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("name"), str):
            raise ValueError("job step metadata is malformed")
        if step["name"] in values:
            raise ValueError("duplicate step metadata")
        values[step["name"]] = step.get("conclusion")
    return values


def admit_lifecycle_reuse(*, repository: str, actor: str, resulting_sha: str, resulting_tree: str,
                          resulting_parents: list[str], merge_base_sha: str, validation_base_sha: str,
                          head_sha: str, tested_tree: str, reconstructed_tree: str,
                          workflow_blob: str, integration_profile: str, fingerprint: str,
                          pull_request: dict[str, Any], run: dict[str, Any], jobs: list[dict[str, Any]],
                          now: datetime | None = None) -> dict[str, Any]:
    """Fail-closed exact-tree admission for the reusable public lifecycle matrix."""
    try:
        if repository != REPOSITORY or actor != TRUSTED_ACTOR:
            return _fail("consumer repository or push actor is not trusted")
        if not all(_valid_sha(value) for value in (resulting_sha, resulting_tree, merge_base_sha,
                                                   validation_base_sha, head_sha, tested_tree, workflow_blob)):
            return _fail("commit, tree or workflow identity is malformed")
        if not _valid_fingerprint(fingerprint) or integration_profile != "full":
            return _fail("current lifecycle validation inputs are unavailable or ineligible")
        if not isinstance(resulting_parents, list) or len(resulting_parents) != 2:
            return _fail("dev push is not one two-parent promotion merge")
        if resulting_parents != [merge_base_sha, head_sha]:
            return _fail("dev merge parents differ from exact validation base and PR head")
        if resulting_tree != tested_tree:
            return _fail("tested PR tree differs from the resulting dev tree")
        if reconstructed_tree != tested_tree:
            return _fail("tested tree does not match the exact PR base/head merge")

        number = pull_request.get("number")
        base = pull_request.get("base")
        head = pull_request.get("head")
        if (not isinstance(number, int) or number <= 0 or pull_request.get("state") != "closed"
                or pull_request.get("merged") is not True or pull_request.get("merge_commit_sha") != resulting_sha):
            return _fail("matching pull request is not the exact merged dev change")
        if not isinstance(base, dict) or not isinstance(head, dict):
            return _fail("pull request base or head metadata is missing")
        base_repo = base.get("repo") if isinstance(base.get("repo"), dict) else {}
        head_repo = head.get("repo") if isinstance(head.get("repo"), dict) else {}
        repo_id = base_repo.get("id")
        owner_id = (base_repo.get("owner") or {}).get("id") if isinstance(base_repo.get("owner"), dict) else None
        if (base.get("ref") != "dev" or head.get("ref", "").startswith("feature/") is False
                or base_repo.get("full_name") != repository or head_repo.get("full_name") != repository
                or repo_id != TRUSTED_REPOSITORY_ID or owner_id != TRUSTED_OWNER_ID
                or not isinstance(repo_id, int) or repo_id <= 0 or repo_id != head_repo.get("id")
                or not isinstance(owner_id, int) or owner_id <= 0
                or owner_id != (head_repo.get("owner") or {}).get("id")):
            return _fail("pull request is not trusted same-repository feature-to-dev work")
        if (pull_request.get("user", {}).get("login") != TRUSTED_ACTOR
                or pull_request.get("user", {}).get("id") != TRUSTED_ACTOR_ID):
            return _fail("pull request author is not trusted")
        if (pull_request.get("merged_by", {}).get("login") != TRUSTED_ACTOR
                or pull_request.get("merged_by", {}).get("id") != TRUSTED_ACTOR_ID):
            return _fail("pull request merge actor is not trusted")
        if head.get("sha") != head_sha:
            return _fail("pull request head revision differs from merge ancestry")
        merged_at = _parse_time(pull_request.get("merged_at"))

        if (run.get("name") != "Runtime Artifact Round Trip" or run.get("path") != WORKFLOW_PATH
                or run.get("event") != "pull_request"):
            return _fail("evidence is from another workflow or event")
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            return _fail("producer workflow run is incomplete or unsuccessful")
        if run.get("run_attempt") != 1 or not isinstance(run.get("id"), int) or run["id"] <= 0:
            return _fail("producer workflow was replayed or its identity is malformed")
        if any(run.get(key, {}).get("login") != TRUSTED_ACTOR
               or run.get(key, {}).get("id") != TRUSTED_ACTOR_ID for key in ("actor", "triggering_actor")):
            return _fail("producer workflow actor is not trusted")
        if (run.get("repository", {}).get("id") != repo_id
                or run.get("head_repository", {}).get("id") != repo_id
                or run.get("repository", {}).get("owner", {}).get("id") != owner_id
                or run.get("head_repository", {}).get("owner", {}).get("id") != owner_id):
            return _fail("producer workflow repository or source repository is not trusted")
        if run.get("head_branch") != head.get("ref") or run.get("head_sha") != head_sha:
            return _fail("producer workflow revision differs from the merged PR head")
        if not _valid_sha(run.get("tested_sha")):
            return _fail("exact tested workflow revision is missing")
        if _parse_time(run.get("created_at")) > merged_at or _parse_time(run.get("updated_at")) > merged_at:
            return _fail("producer run completed or changed after merge")
        current = now or datetime.now(timezone.utc)
        if current.tzinfo is None or current.astimezone(timezone.utc) - _parse_time(run.get("updated_at")) > MAX_EVIDENCE_AGE:
            return _fail("producer workflow evidence is stale")
        run_prs = run.get("pull_requests")
        if not isinstance(run_prs, list) or len(run_prs) > 1:
            return _fail("producer PR association is malformed or ambiguous")
        if run_prs and run_prs[0].get("number") != number:
            return _fail("producer workflow belongs to another pull request")

        by_name: dict[str, dict[str, Any]] = {}
        if not isinstance(jobs, list) or not jobs:
            return _fail("producer job metadata is missing")
        for job in jobs:
            if not isinstance(job, dict) or not isinstance(job.get("name"), str) or job["name"] in by_name:
                return _fail("producer job metadata is malformed or ambiguous")
            if (job.get("run_id") != run["id"] or job.get("run_attempt") != 1
                    or job.get("status") != "completed"):
                return _fail("job evidence is from another run, attempt or revision")
            by_name[job["name"]] = job
        expected_lifecycle = {public_lifecycle_job_name(scenario) for scenario in PUBLIC_LIFECYCLE_SCENARIOS}
        expected_jobs = set(REQUIRED_SUCCESSFUL_JOBS) | expected_lifecycle | {"Publish validated production candidate handoff"}
        if set(by_name) != expected_jobs:
            return _fail("producer job matrix is incomplete or has unexpected jobs")
        for name in REQUIRED_SUCCESSFUL_JOBS:
            if by_name[name].get("conclusion") != "success":
                return _fail(f"required producer job did not succeed: {name}")
        if by_name["Publish validated production candidate handoff"].get("conclusion") != "skipped":
            return _fail("development run unexpectedly published a candidate handoff")

        build_steps = _steps(by_name["Build SHA-bound runtime artifact"])
        expected_marker = evidence_step_name(
            pr_number=number, merge_base_sha=merge_base_sha, validation_base_sha=validation_base_sha,
            head_sha=head_sha, tested_sha=run["tested_sha"],
            tree_sha=tested_tree, fingerprint=fingerprint, integration_profile=integration_profile,
            workflow_blob=workflow_blob,
        )
        markers = [name for name in build_steps if name.startswith("Record runtime lifecycle evidence ")]
        if markers != [expected_marker] or build_steps.get(expected_marker) != "success":
            return _fail("exact tested tree, workflow or lifecycle input marker is missing")
        marker_parent = [merge_base_sha, head_sha]
        if not _valid_sha(run.get("tested_sha")) or run.get("tested_tree") != tested_tree:
            return _fail("provider marker tested merge identity differs from expected tree")
        if run.get("tested_parents") != marker_parent:
            return _fail("provider marker merge parents differ from exact base and PR head")

        for scenario in PUBLIC_LIFECYCLE_SCENARIOS:
            name = public_lifecycle_job_name(scenario)
            job = by_name[name]
            if job.get("conclusion") != "success":
                return _fail(f"public lifecycle scenario did not succeed: {scenario}")
            step_results = _steps(job)
            if any(step_results.get(step) != "success" for step in LIFECYCLE_REQUIRED_STEPS):
                return _fail(f"required public lifecycle step is missing or unsuccessful: {scenario}")
            baseline_expected = "success" if scenario in BASELINE_SCENARIOS else "skipped"
            wrapper_expected = "success" if scenario in WRAPPER_SCENARIOS else "skipped"
            if (step_results.get("Run mandatory existing-schema baseline migration rehearsal") != baseline_expected
                    or step_results.get("Run mandatory migration-bearing wrapper lifecycle rehearsal") != wrapper_expected):
                return _fail(f"public lifecycle scenario profile differs: {scenario}")
        return {"reuse": True, "reason": "exact successful full-profile PR lifecycle matrix matches the dev merge tree",
                "runId": run["id"], "runAttempt": 1, "pr": number}
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        return _fail(f"malformed lifecycle evidence: {error}")


def _request(url: str, token: str) -> Any:
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ClashCookies-runtime-lifecycle-evidence-reuse",
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def _git(*arguments: str) -> str:
    completed = subprocess.run(["git", *arguments], check=True, capture_output=True, text=True, timeout=20)
    return completed.stdout.strip()


def _reconstruct_pr_tree(base_sha: str, head_sha: str) -> str:
    """Recreate GitHub's tested PR merge tree from its immutable parents."""
    if not _valid_sha(base_sha) or not _valid_sha(head_sha):
        raise ValueError("pull request base/head is malformed")
    subprocess.run(["git", "fetch", "--no-tags", "origin", base_sha, head_sha], check=True,
                   capture_output=True, text=True, timeout=20)
    completed = subprocess.run(["git", "merge-tree", "--write-tree", base_sha, head_sha], check=True,
                               capture_output=True, text=True, timeout=20)
    tree = completed.stdout.splitlines()[0] if completed.stdout.splitlines() else ""
    if not _valid_sha(tree):
        raise ValueError("synthetic pull request merge tree is malformed")
    return tree


def _provider_test_merge_identity(repository: str, tested_sha: str, token: str) -> tuple[str, list[str]]:
    """Read the immutable PR test-merge commit; its short-lived ref may be gone."""
    if not _valid_sha(tested_sha):
        raise ValueError("provider-tested merge SHA is malformed")
    value = _request(f"https://api.github.com/repos/{repository}/git/commits/{tested_sha}", token)
    tree = value.get("tree") if isinstance(value.get("tree"), dict) else {}
    parents = value.get("parents")
    if value.get("sha") != tested_sha or not _valid_sha(tree.get("sha")) or not isinstance(parents, list):
        raise ValueError("provider-tested merge commit metadata is missing or malformed")
    parent_shas = [parent.get("sha") for parent in parents if isinstance(parent, dict)]
    if len(parent_shas) != len(parents) or any(not _valid_sha(parent) for parent in parent_shas):
        raise ValueError("provider-tested merge parent metadata is malformed")
    return tree["sha"], parent_shas


def _jobs_for_run(repository: str, run_id: int, token: str) -> list[dict[str, Any]]:
    api = f"https://api.github.com/repos/{repository}/actions/runs/{run_id}/jobs"
    values: list[dict[str, Any]] = []
    for page in range(1, 17):
        response = _request(f"{api}?{urlencode({'per_page': 100, 'page': page})}", token)
        rows = response.get("jobs")
        if not isinstance(rows, list):
            raise ValueError("producer job response is malformed")
        values.extend(rows)
        if len(rows) < 100:
            return values
    raise ValueError("producer job response exceeded the bounded page limit")


def find_lifecycle_reuse(*, repository: str, actor: str, resulting_sha: str, resulting_tree: str,
                         resulting_parents: list[str], merge_base_sha: str, validation_base_sha: str,
                         head_sha: str, tested_tree: str,
                         workflow_blob: str, integration_profile: str, fingerprint: str,
                         token: str, now: datetime | None = None) -> dict[str, Any]:
    """Use GitHub's run/job/step records; all unavailable or ambiguous evidence falls back."""
    if repository != REPOSITORY or actor != TRUSTED_ACTOR or not token:
        return _fail("trusted repository, actor or Actions read token is unavailable")
    try:
        if len(resulting_parents) != 2 or resulting_parents != [merge_base_sha, head_sha]:
            return _fail("dev merge ancestry does not identify one exact PR")
        if not _valid_sha(resulting_sha) or not _valid_sha(resulting_tree):
            return _fail("dev merge identity is malformed")
        tree = _git("rev-parse", f"{resulting_sha}^{{tree}}")
        parents = _git("log", "-1", "--format=%P", resulting_sha).split()
        if tree != resulting_tree or parents != resulting_parents:
            return _fail("local dev merge identity differs from supplied workflow context")
        message = _git("show", "-s", "--format=%B", resulting_sha)
        match = MERGE_PR_RE.search(message)
        if not match:
            return _fail("dev merge commit does not identify a canonical pull request")
        number = int(match.group(1))
        api = f"https://api.github.com/repos/{repository}"
        pr = _request(f"{api}/pulls/{number}", token)
        if pr.get("number") != number:
            return _fail("GitHub pull request identity differs from dev merge")
        listing_url = f"{api}/actions/workflows/runtime-artifact.yml/runs?" + urlencode({
            "branch": pr.get("head", {}).get("ref", ""), "event": "pull_request",
            "head_sha": head_sha, "per_page": 100,
        })
        listing = _request(listing_url, token)
        runs = listing.get("workflow_runs")
        if listing.get("total_count") != 1 or not isinstance(runs, list) or len(runs) != 1:
            return _fail("exact PR Runtime Artifact Round Trip run is missing or ambiguous")
        run = runs[0]
        if not isinstance(run.get("id"), int) or run.get("head_sha") != head_sha:
            return _fail("producer run revision or identity is malformed")
        jobs = _jobs_for_run(repository, run["id"], token)
        build_jobs = [job for job in jobs if job.get("name") == "Build SHA-bound runtime artifact"]
        if len(build_jobs) != 1:
            return _fail("producer build job is missing or ambiguous")
        build_steps = _steps(build_jobs[0])
        markers = [name for name in build_steps if name.startswith("Record runtime lifecycle evidence ")]
        if len(markers) != 1 or build_steps.get(markers[0]) != "success":
            return _fail("producer's exact tested-merge marker is missing or ambiguous")
        marker = MARKER_RE.fullmatch(markers[0])
        if not marker:
            return _fail("producer's tested-merge marker is malformed")
        pr_number, tested_sha, tested_tree, marker_base, marker_head, marker_blob, marker_fingerprint, marker_profile, _ = marker.groups()
        if int(pr_number) != number or marker_base != merge_base_sha or marker_head != head_sha:
            return _fail("producer marker does not bind the exact pull request ancestry")
        if marker_blob != workflow_blob or marker_fingerprint != fingerprint or marker_profile != integration_profile:
            return _fail("producer marker workflow or lifecycle inputs differ")
        tested_commit_tree, tested_parents = _provider_test_merge_identity(repository, tested_sha, token)
        if tested_parents != [marker_base, marker_head] or tested_commit_tree != tested_tree:
            return _fail("producer marker does not match immutable tested merge commit")
        run = {**run, "tested_sha": tested_sha, "tested_tree": tested_tree, "tested_parents": tested_parents}
        return admit_lifecycle_reuse(
            repository=repository, actor=actor, resulting_sha=resulting_sha, resulting_tree=resulting_tree,
            resulting_parents=resulting_parents, merge_base_sha=merge_base_sha,
            validation_base_sha=validation_base_sha, head_sha=head_sha, tested_tree=tested_tree,
            reconstructed_tree=_reconstruct_pr_tree(merge_base_sha, head_sha),
            workflow_blob=workflow_blob, integration_profile=integration_profile, fingerprint=fingerprint,
            pull_request=pr, run=run, jobs=jobs, now=now,
        )
    except Exception as error:  # provider failures and malformed payloads both keep full validation enabled
        return _fail(f"GitHub lifecycle evidence unavailable: {type(error).__name__}")


def admit_promotion_reuse(*, repository: str, actor: str, owner_id: int, main_base_sha: str,
                          dev_head_sha: str, test_merge_sha: str, tested_tree: str, workflow_blob: str,
                          integration_profile: str, fingerprint: str,
                          pull_request: dict[str, Any], run: dict[str, Any], jobs: list[dict[str, Any]],
                          now: datetime | None = None) -> dict[str, Any]:
    """Admit only independently completed full lifecycle evidence from exact dev push."""
    try:
        if (repository != REPOSITORY or actor != TRUSTED_ACTOR or owner_id != TRUSTED_OWNER_ID):
            return _fail("promotion repository, owner or actor is not trusted")
        if not all(_valid_sha(x) for x in (main_base_sha, dev_head_sha, test_merge_sha, tested_tree, workflow_blob)):
            return _fail("promotion commit, tree or workflow identity is malformed")
        if integration_profile != "full" or not _valid_fingerprint(fingerprint):
            return _fail("promotion lifecycle profile or inputs are ineligible")
        base, head = pull_request.get("base"), pull_request.get("head")
        if not isinstance(base, dict) or not isinstance(head, dict):
            return _fail("promotion pull request refs are missing")
        base_repo, head_repo = base.get("repo", {}), head.get("repo", {})
        if (pull_request.get("state") != "open" or base.get("ref") != "main" or head.get("ref") != "dev"
                or base.get("sha") != main_base_sha or head.get("sha") != dev_head_sha
                or base_repo.get("full_name") != repository or head_repo.get("full_name") != repository
                or base_repo.get("id") != TRUSTED_REPOSITORY_ID or base_repo.get("id") != head_repo.get("id")
                or base_repo.get("id") != run.get("repository", {}).get("id")
                or base_repo.get("owner", {}).get("id") != owner_id
                or head_repo.get("owner", {}).get("id") != owner_id
                or pull_request.get("user", {}).get("login") != TRUSTED_ACTOR
                or pull_request.get("user", {}).get("id") != TRUSTED_ACTOR_ID):
            return _fail("promotion PR ancestry or repository identity is not exact and trusted")
        merge_tree = _reconstruct_pr_tree(main_base_sha, dev_head_sha)
        dev_tree = _git("rev-parse", f"{dev_head_sha}^{{tree}}")
        test_parents = _git("log", "-1", "--format=%P", test_merge_sha).split()
        test_tree = _git("rev-parse", f"{test_merge_sha}^{{tree}}")
        if (merge_tree != tested_tree or dev_tree != tested_tree or test_tree != tested_tree
                or test_parents != [main_base_sha, dev_head_sha]):
            return _fail("promotion test-merge tree differs from exact dev source tree")
        if (run.get("name") != "Runtime Artifact Round Trip" or run.get("path") != WORKFLOW_PATH
                or run.get("event") != "push" or run.get("head_branch") != "dev"
                or run.get("head_sha") != dev_head_sha or run.get("status") != "completed"
                or run.get("conclusion") != "success" or run.get("run_attempt") != 1
                or not isinstance(run.get("id"), int) or run.get("id") <= 0):
            return _fail("producer is not one exact completed first-attempt dev push")
        if (run.get("actor", {}).get("login") != TRUSTED_ACTOR
                or run.get("actor", {}).get("id") != TRUSTED_ACTOR_ID
                or run.get("triggering_actor", {}).get("login") != TRUSTED_ACTOR
                or run.get("triggering_actor", {}).get("id") != TRUSTED_ACTOR_ID
                or run.get("repository", {}).get("id") != base_repo.get("id")
                or run.get("repository", {}).get("owner", {}).get("id") != owner_id
                or run.get("head_repository", {}).get("id") != base_repo.get("id")
                or run.get("head_repository", {}).get("owner", {}).get("id") != owner_id):
            return _fail("dev producer repository or actor is not trusted")
        current = now or datetime.now(timezone.utc)
        if current.tzinfo is None or current.astimezone(timezone.utc) - _parse_time(run.get("updated_at")) > MAX_EVIDENCE_AGE:
            return _fail("dev producer evidence is stale")
        if _parse_time(run.get("updated_at")) > current.astimezone(timezone.utc):
            return _fail("dev producer evidence timestamp is in the future")
        by_name: dict[str, dict[str, Any]] = {}
        if not isinstance(jobs, list) or not jobs:
            return _fail("dev producer job metadata is missing")
        for job in jobs:
            if not isinstance(job, dict) or not isinstance(job.get("name"), str) or job["name"] in by_name:
                return _fail("dev producer job metadata is malformed or ambiguous")
            if job.get("run_id") != run["id"] or job.get("run_attempt") != 1 or job.get("status") != "completed":
                return _fail("dev producer job belongs to another attempt or is incomplete")
            by_name[job["name"]] = job
        expected_lifecycle = {public_lifecycle_job_name(s) for s in PUBLIC_LIFECYCLE_SCENARIOS}
        expected = set(REQUIRED_SUCCESSFUL_JOBS) | expected_lifecycle | {"Publish validated production candidate handoff"}
        if set(by_name) != expected:
            return _fail("dev producer did not run the complete independent lifecycle matrix")
        if any(by_name[n].get("conclusion") != "success" for n in REQUIRED_SUCCESSFUL_JOBS):
            return _fail("dev producer required validation job failed")
        if by_name["Publish validated production candidate handoff"].get("conclusion") != "skipped":
            return _fail("development producer unexpectedly published production candidate")
        build_steps = _steps(by_name["Build SHA-bound runtime artifact"])
        markers = [n for n in build_steps if n.startswith("Record dev lifecycle evidence ")]
        if len(markers) != 1 or build_steps.get(markers[0]) != "success":
            return _fail("dev push did not record exact lifecycle inputs")
        marker = PUSH_MARKER_RE.fullmatch(markers[0])
        if not marker:
            return _fail("dev push lifecycle marker is malformed")
        tested, tree, parent1, parent2, validation, mark_fingerprint, profile, blob, matrix, _ = marker.groups()
        parents = _git("log", "-1", "--format=%P", tested).split()
        if (tested != dev_head_sha or tree != tested_tree or parents != [parent1, parent2]
                or _git("rev-parse", f"{tested}^{{tree}}") != tree
                or blob != workflow_blob or mark_fingerprint != fingerprint or profile != integration_profile
                or matrix != matrix_fingerprint() or validation != parent1 or validation != main_base_sha
                or blob != _git("rev-parse", f"{tested}:{WORKFLOW_PATH}")):
            return _fail("dev push marker differs from immutable source or promotion inputs")
        for scenario in PUBLIC_LIFECYCLE_SCENARIOS:
            job = by_name[public_lifecycle_job_name(scenario)]
            if job.get("conclusion") != "success":
                return _fail(f"dev producer lifecycle scenario failed: {scenario}")
            steps = _steps(job)
            if any(value not in {"success", "skipped"} for value in steps.values()):
                return _fail(f"dev producer lifecycle has unsuccessful recorded step: {scenario}")
            if any(steps.get(name) != "success" for name in LIFECYCLE_REQUIRED_STEPS):
                return _fail(f"dev producer lifecycle step missing or unsuccessful: {scenario}")
            if (steps.get("Run mandatory existing-schema baseline migration rehearsal")
                    != ("success" if scenario in BASELINE_SCENARIOS else "skipped")
                    or steps.get("Run mandatory migration-bearing wrapper lifecycle rehearsal")
                    != ("success" if scenario in WRAPPER_SCENARIOS else "skipped")):
                return _fail(f"dev producer lifecycle profile differs: {scenario}")
        return {"reuse": True, "reason": "exact independently successful dev lifecycle matrix matches promotion tree"}
    except Exception as error:
        return _fail(f"promotion evidence unavailable: {type(error).__name__}")


def find_promotion_reuse(*, repository: str, actor: str, owner_id: int, pr_number: int,
                         main_base_sha: str, dev_head_sha: str, test_merge_sha: str, tested_tree: str,
                         workflow_blob: str, integration_profile: str, fingerprint: str,
                         token: str, now: datetime | None = None) -> dict[str, Any]:
    """Fetch bounded exact dev push metadata and fail closed on any ambiguity."""
    if repository != REPOSITORY or actor != TRUSTED_ACTOR or owner_id != TRUSTED_OWNER_ID or not token:
        return _fail("trusted promotion repository, actor or Actions read token is unavailable")
    try:
        api = f"https://api.github.com/repos/{repository}"
        pr = _request(f"{api}/pulls/{pr_number}", token)
        if pr.get("number") != pr_number:
            return _fail("promotion pull request identity differs")
        listing_url = f"{api}/actions/workflows/runtime-artifact.yml/runs?" + urlencode({
            "branch": "dev", "event": "push", "head_sha": dev_head_sha, "per_page": 100,
        })
        listing = _request(listing_url, token)
        runs = listing.get("workflow_runs")
        if listing.get("total_count") != 1 or not isinstance(runs, list) or len(runs) != 1:
            return _fail("exact dev push workflow run is missing or ambiguous")
        run = runs[0]
        if not isinstance(run.get("id"), int):
            return _fail("dev push workflow run identity is malformed")
        jobs = _jobs_for_run(repository, run["id"], token)
        return admit_promotion_reuse(
            repository=repository, actor=actor, owner_id=owner_id, main_base_sha=main_base_sha,
            dev_head_sha=dev_head_sha, test_merge_sha=test_merge_sha, tested_tree=tested_tree, workflow_blob=workflow_blob,
            integration_profile=integration_profile, fingerprint=fingerprint,
            pull_request=pr, run=run, jobs=jobs, now=now,
        )
    except Exception as error:
        return _fail(f"promotion GitHub evidence unavailable: {type(error).__name__}")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--marker", action="store_true", help="print the successful PR evidence marker name")
    parser.add_argument("--push-marker", action="store_true", help="print the successful dev-push evidence marker name")
    parser.add_argument("--repository", required=True)
    parser.add_argument("--actor", required=True)
    parser.add_argument("--sha")
    parser.add_argument("--tree")
    parser.add_argument("--parents")
    parser.add_argument("--merge-base")
    parser.add_argument("--validation-base")
    parser.add_argument("--head")
    parser.add_argument("--tested-tree")
    parser.add_argument("--workflow-blob")
    parser.add_argument("--integration-profile")
    parser.add_argument("--fingerprint")
    parser.add_argument("--pr-number", type=int)
    parser.add_argument("--owner-id", type=int)
    parser.add_argument("--tested-sha")
    parser.add_argument("--token", default=os.environ.get("GITHUB_TOKEN", ""))
    args = parser.parse_args(argv)
    if args.marker:
        marker_values = (args.pr_number, args.merge_base, args.validation_base, args.head,
                         args.tested_sha, args.tree, args.fingerprint,
                         args.integration_profile, args.workflow_blob)
        if any(value is None for value in marker_values):
            parser.error("--marker requires PR, base, head, tested SHA, tree, profile, fingerprint and workflow blob")
        print(evidence_step_name(
            pr_number=args.pr_number, merge_base_sha=args.merge_base,
            validation_base_sha=args.validation_base, head_sha=args.head, tested_sha=args.tested_sha,
            tree_sha=args.tree, fingerprint=args.fingerprint, integration_profile=args.integration_profile,
            workflow_blob=args.workflow_blob,
        ))
        return 0
    if args.push_marker:
        if any(value is None for value in (args.sha, args.tree, args.parents, args.validation_base,
                                           args.fingerprint, args.integration_profile, args.workflow_blob)):
            parser.error("--push-marker requires tested SHA, tree, parents, validation base, profile, fingerprint and workflow blob")
        print(push_evidence_step_name(
            tested_sha=args.sha, tree_sha=args.tree, parents=args.parents.split(),
            validation_base_sha=args.validation_base, fingerprint=args.fingerprint,
            integration_profile=args.integration_profile, workflow_blob=args.workflow_blob,
        ))
        return 0
    if args.owner_id is not None:
        if any(value is None for value in (args.pr_number, args.sha, args.tree, args.merge_base,
                                           args.head, args.workflow_blob, args.integration_profile, args.fingerprint)):
            parser.error("promotion lookup requires owner, PR, base, dev head, tree, workflow, profile and fingerprint")
        result = find_promotion_reuse(
            repository=args.repository, actor=args.actor, owner_id=args.owner_id, pr_number=args.pr_number,
            main_base_sha=args.merge_base, dev_head_sha=args.head, test_merge_sha=args.sha, tested_tree=args.tree,
            workflow_blob=args.workflow_blob, integration_profile=args.integration_profile,
            fingerprint=args.fingerprint, token=args.token,
        )
        print(json.dumps(result, sort_keys=True))
        return 0
    if any(value is None for value in (args.sha, args.tree, args.parents, args.merge_base, args.validation_base,
                                       args.head, args.tested_tree, args.workflow_blob, args.integration_profile,
                                       args.fingerprint)):
        parser.error("evidence lookup requires SHA, tree, parents, base, head, profile, fingerprint and workflow blob")
    result = find_lifecycle_reuse(
        repository=args.repository, actor=args.actor, resulting_sha=args.sha, resulting_tree=args.tree,
        resulting_parents=args.parents.split(), merge_base_sha=args.merge_base,
        validation_base_sha=args.validation_base, head_sha=args.head,
        tested_tree=args.tested_tree, workflow_blob=args.workflow_blob,
        integration_profile=args.integration_profile, fingerprint=args.fingerprint, token=args.token,
    )
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
