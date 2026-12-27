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
WORKFLOW_PATH = ".github/workflows/runtime-artifact.yml"
MAX_EVIDENCE_AGE = timedelta(days=7)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
FINGERPRINT_RE = re.compile(r"^[0-9a-f]{64}$")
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
    return f"Record runtime lifecycle evidence pr={pr_number} context={hashlib.sha256(encoded).hexdigest()}"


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
        if (base.get("ref") != "dev" or head.get("ref", "").startswith("feature/") is False
                or base_repo.get("full_name") != repository or head_repo.get("full_name") != repository
                or not isinstance(repo_id, int) or repo_id <= 0 or repo_id != head_repo.get("id")):
            return _fail("pull request is not trusted same-repository feature-to-dev work")
        if pull_request.get("user", {}).get("login") != TRUSTED_ACTOR:
            return _fail("pull request author is not trusted")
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
        if any(run.get(key, {}).get("login") != TRUSTED_ACTOR for key in ("actor", "triggering_actor")):
            return _fail("producer workflow actor is not trusted")
        if (run.get("repository", {}).get("id") != repo_id
                or run.get("head_repository", {}).get("id") != repo_id):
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
                    or job.get("head_sha") != run["tested_sha"] or job.get("status") != "completed"):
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
        tested_sha = next((job.get("head_sha") for job in jobs
                           if job.get("name") == "Build SHA-bound runtime artifact"), None)
        run = {**run, "tested_sha": tested_sha}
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


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--marker", action="store_true", help="print the successful PR evidence marker name")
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
