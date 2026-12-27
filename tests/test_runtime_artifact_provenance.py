"""Deterministic contract tests for authenticated runtime-artifact provenance."""

from __future__ import annotations

import copy
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import hashlib
import importlib.util
from io import StringIO
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from dataclasses import asdict, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "runtime_artifact_provenance.py"
sys.path.insert(0, str(SCRIPT.parent))
SPEC = importlib.util.spec_from_file_location("runtime_artifact_provenance", SCRIPT)
assert SPEC and SPEC.loader
provenance = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = provenance
SPEC.loader.exec_module(provenance)
import immutable_runtime_preparation as preparation


ARCHIVE_SHA = "a" * 64
SOURCE_SHA = "b" * 40
PR_HEAD_SHA = "d" * 40
PR_BASE_SHA = "e" * 40
SIGNER_SHA = "c" * 40
REPOSITORY = "tonykslee/ClashCookies"
REPOSITORY_ID = "123456789"
REPOSITORY_OWNER_ID = "987654321"
SIGNER_WORKFLOW = ".github/workflows/runtime-artifact.yml"
WORKFLOW_NAME = "Runtime Artifact Round Trip"
PR_SOURCE_REF = "refs/pull/2188/merge"
PUSH_SOURCE_REF = "refs/heads/dev"
RUN_ID = 45506759751
RUN_ATTEMPT = 2
STANDARD_CI_RUN_ID = 45506759752
STANDARD_CI_RUN_ATTEMPT = 1
MAIN_SOURCE_SHA = "1" * 40
CURRENT_MAIN_SOURCE_SHA = "512d1508fdbb05b269b5417536091b852b6b9e02"
CURRENT_MAIN_CANDIDATE_RUN_ID = 52088211241
HISTORICAL_MAIN_SOURCE_SHA = "7eded5c753d9d8f5f59352f11b6e65dd74a81bfc"
HISTORICAL_CANDIDATE_RUN_ID = 52059455040
HISTORICAL_CANDIDATE_RUN_ATTEMPT = 1
HISTORICAL_STANDARD_CI_RUN_ID = 52059454959
ROLLBACK_MAIN_SOURCE_SHA = "d9c0de09794d004f6a45136720e6b86d05ea7ce1"
ROLLBACK_CANDIDATE_RUN_ID = 51974261135
ROLLBACK_CANDIDATE_RUN_ATTEMPT = 1
ROLLBACK_STANDARD_CI_RUN_ID = 51974261140
ACTUAL_STANDARD_CI_SOURCE_SHA = "33a01086c4035d6d3039c815e371298e4dcca468"
ACTUAL_STANDARD_CI_RUN_ID = 47705880647
ARTIFACT_ID = 1234567890
ARTIFACT_ZIP_SHA = "9" * 64
ARTIFACT_ZIP_BYTES = 2048
ARCHIVE_NAME = f"clashcookies-runtime-{MAIN_SOURCE_SHA}.tar.gz"


def expected(event: str = "pull_request") -> dict[str, object]:
    """Return an explicit PR or dev-push verification context."""
    return {
        "repository": REPOSITORY,
        "repository_id": REPOSITORY_ID,
        "repository_owner_id": REPOSITORY_OWNER_ID,
        "repository_visibility": "public",
        "signer_workflow": SIGNER_WORKFLOW,
        "signer_revision": SIGNER_SHA,
        "source_ref": PR_SOURCE_REF if event == "pull_request" else PUSH_SOURCE_REF,
        "source_sha": SOURCE_SHA,
        "event": event,
        "workflow_name": WORKFLOW_NAME,
        "run_id": RUN_ID,
        "run_attempt": RUN_ATTEMPT,
        "pr_number": 2188 if event == "pull_request" else 0,
        "pr_head_sha": PR_HEAD_SHA,
        "pr_head_ref": "feature/trusted-artifact-provenance",
        "pr_base_sha": PR_BASE_SHA,
        "pr_base_ref": "dev",
        "artifact_class": provenance.DEVELOPMENT_ARTIFACT_CLASS,
        "platform": "linux/amd64",
        "image": "node:20-bookworm@sha256:" + "f" * 64,
        "image_digest": "sha256:" + "f" * 64,
    }


def verified_result(context: dict[str, object] | None = None) -> dict[str, object]:
    """Return the exact gh attestation verification-result shape observed in CI."""
    context = context or expected()
    source_ref = context["source_ref"]
    event = context["event"]
    run_uri = f"https://github.com/{REPOSITORY}/actions/runs/{RUN_ID}/attempts/{RUN_ATTEMPT}"
    workflow_uri = f"https://github.com/{REPOSITORY}/{SIGNER_WORKFLOW}"
    repository_uri = f"https://github.com/{REPOSITORY}"
    dependency_uri = f"git+{repository_uri}@{source_ref}"
    return {
        "_verifierVersion": provenance.SUPPORTED_GH_VERSION,
        "verificationResult": {
            "mediaType": "application/vnd.dev.sigstore.verificationresult+json;version=0.1",
            "signature": {
                "certificate": {
                    "certificateIssuer": "CN=sigstore-intermediate,O=sigstore.dev",
                    "sourceRepositoryIdentifier": REPOSITORY_ID,
                    "sourceRepositoryOwnerIdentifier": REPOSITORY_OWNER_ID,
                    "sourceRepositoryURI": repository_uri,
                    "sourceRepositoryOwnerURI": "https://github.com/tonykslee",
                    "sourceRepositoryRef": source_ref,
                    "sourceRepositoryDigest": SOURCE_SHA,
                    "githubWorkflowTrigger": event,
                    "githubWorkflowSHA": SIGNER_SHA,
                    "githubWorkflowName": WORKFLOW_NAME,
                    "githubWorkflowRepository": REPOSITORY,
                    "githubWorkflowRef": source_ref,
                    "buildTrigger": event,
                    "buildSignerURI": f"{workflow_uri}@{source_ref}",
                    "buildSignerDigest": SIGNER_SHA,
                    "buildConfigURI": f"{workflow_uri}@{source_ref}",
                    "buildConfigDigest": SIGNER_SHA,
                    "runInvocationURI": run_uri,
                    "runnerEnvironment": "github-hosted",
                    "issuer": provenance.GITHUB_OIDC_ISSUER,
                    "subjectAlternativeName": f"{workflow_uri}@{source_ref}",
                    "sourceRepositoryVisibilityAtSigning": "public",
                }
            },
            "verifiedTimestamps": [{"type": "Tlog"}],
            "statement": {
                "_type": "https://in-toto.io/Statement/v1",
                "predicateType": provenance.SLSA_PROVENANCE_V1,
                "subject": [{"name": f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", "digest": {"sha256": ARCHIVE_SHA}}],
                "predicate": {
                    "buildDefinition": {
                        "buildType": provenance.ACTIONS_WORKFLOW_BUILD_TYPE,
                        "externalParameters": {"workflow": {"path": SIGNER_WORKFLOW, "ref": source_ref, "repository": repository_uri}},
                        "internalParameters": {"github": {"event_name": event, "repository_id": REPOSITORY_ID, "repository_owner_id": REPOSITORY_OWNER_ID, "runner_environment": "github-hosted"}},
                        "resolvedDependencies": [{"uri": dependency_uri, "digest": {"gitCommit": SOURCE_SHA}}],
                    },
                    "runDetails": {"builder": {"id": f"{workflow_uri}@{source_ref}"}, "metadata": {"invocationId": run_uri}},
                },
            },
        },
    }


def run_metadata(context: dict[str, object] | None = None) -> dict[str, object]:
    """Return independent Actions API metadata for a PR or dev push."""
    context = context or expected()
    metadata: dict[str, object] = {
        "id": RUN_ID,
        "head_sha": PR_HEAD_SHA if context["event"] == "pull_request" else SOURCE_SHA,
        "event": context["event"],
        "run_attempt": RUN_ATTEMPT,
        "path": SIGNER_WORKFLOW,
        "head_branch": context["pr_head_ref"] if context["event"] == "pull_request" else "dev",
        "repository": {"full_name": REPOSITORY, "id": REPOSITORY_ID, "owner": {"id": REPOSITORY_OWNER_ID}},
        "head_repository": {"full_name": REPOSITORY, "id": REPOSITORY_ID, "owner": {"id": REPOSITORY_OWNER_ID}},
    }
    if context["event"] == "pull_request":
        metadata["pull_requests"] = [{
            "number": 2188,
            "head": {"sha": PR_HEAD_SHA, "ref": context["pr_head_ref"], "repo": {"id": REPOSITORY_ID}},
            "base": {"sha": PR_BASE_SHA, "ref": "dev", "repo": {"id": REPOSITORY_ID}},
        }]
    return metadata


def validate(context: dict[str, object] | None = None):
    """Validate a synthetic official-verifier result with independent run metadata."""
    context = context or expected()
    return provenance.validate_verified_result(
        verified_result(context),
        archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz",
        archive_digest=ARCHIVE_SHA,
        archive_bytes=101,
        expected=context,
        run_metadata=run_metadata(context),
    )


def trusted_identity() -> object:
    """Return a complete future main-push identity for selection/policy tests."""
    return provenance.TrustedReleaseIdentity(
        repository=provenance.RELEASE_REPOSITORY,
        repository_id=provenance.RELEASE_REPOSITORY_ID,
        repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        source_ref=provenance.RELEASE_SOURCE_REF,
        source_sha=MAIN_SOURCE_SHA,
        event=provenance.RELEASE_EVENT,
        producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW,
        producer_revision="a" * 40,
        signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
        signer_revision=SIGNER_SHA,
        run_id=RUN_ID,
        run_attempt=RUN_ATTEMPT,
        artifact_id=ARTIFACT_ID,
        artifact_name=provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT),
        artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        artifact_service_zip_sha256=ARTIFACT_ZIP_SHA,
        artifact_service_zip_bytes=ARTIFACT_ZIP_BYTES,
        archive_name=ARCHIVE_NAME,
        archive_sha256=ARCHIVE_SHA,
        archive_bytes=101,
        platform=provenance.RELEASE_PLATFORM,
        image=provenance.RELEASE_IMAGE,
        image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
        authorization_context="owner-approved-main-release",
    )


def authorization_allowlist() -> object:
    return provenance.AuthorizationRevisionAllowlist(
        producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW,
        producer_revisions=("a" * 40,),
        signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
        signer_revisions=(SIGNER_SHA,),
    )


def authorization_for(identity: object, *, scope: str = "forward-release", issued_at: str = "2026-11-25T12:00:00Z", expires_at: str = "2026-11-26T12:00:00Z", recovery_context: str | None = None, authorization_id: str = "auth-1") -> object:
    return provenance.IndependentReleaseAuthorization(
        authorization_id=authorization_id, context=identity.authorization_context, scope=scope,
        repository=identity.repository, repository_id=identity.repository_id, repository_owner_id=identity.repository_owner_id,
        source_ref=identity.source_ref, source_sha=identity.source_sha, event=identity.event,
        producer_workflow=identity.producer_workflow, producer_revision=identity.producer_revision,
        signer_workflow=identity.signer_workflow, signer_revision=identity.signer_revision, run_id=identity.run_id, run_attempt=identity.run_attempt,
        artifact_id=identity.artifact_id, artifact_name=identity.artifact_name, artifact_class=identity.artifact_class,
        artifact_service_zip_sha256=identity.artifact_service_zip_sha256, artifact_service_zip_bytes=identity.artifact_service_zip_bytes,
        archive_name=identity.archive_name, archive_sha256=identity.archive_sha256, archive_bytes=identity.archive_bytes,
        platform=identity.platform, image=identity.image, image_digest=identity.image_digest,
        issued_at=issued_at, expires_at=expires_at, retry_key=authorization_id, recovery_context=recovery_context,
        signing_key_id="test-key", verification=provenance.AuthorizationVerificationReceipt("test", "7" * 64, issued_at, "test-key", key_fingerprint="8" * 64),
    )


def selection_request() -> object:
    """Return a complete non-authoritative PR selection request."""
    return provenance.ArtifactSelectionRequest(
        repository=provenance.RELEASE_REPOSITORY,
        repository_id=provenance.RELEASE_REPOSITORY_ID,
        repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        source_ref="refs/pull/2190/merge",
        source_sha=MAIN_SOURCE_SHA,
        event="pull_request",
        signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
        signer_revision=SIGNER_SHA,
        run_id=RUN_ID,
        run_attempt=RUN_ATTEMPT,
        artifact_name=provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT),
        artifact_class=provenance.DEVELOPMENT_ARTIFACT_CLASS,
        archive_name=ARCHIVE_NAME,
        platform=provenance.RELEASE_PLATFORM,
        image=provenance.RELEASE_IMAGE,
        image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
        authorization_context="ci-selection-only",
        run_head_repository=provenance.RELEASE_REPOSITORY,
        run_head_repository_id=provenance.RELEASE_REPOSITORY_ID,
        run_head_repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        run_head_ref="refs/heads/feature/trusted-artifact-provenance",
        run_head_sha=PR_HEAD_SHA,
        pull_request_number=2190,
        pull_request_head_sha=PR_HEAD_SHA,
        pull_request_head_ref="refs/heads/feature/trusted-artifact-provenance",
        pull_request_base_sha="e" * 40,
        pull_request_base_ref="refs/heads/dev",
    )


def selection_run_metadata(request: object | None = None) -> dict[str, object]:
    """Return an exact-attempt API response shape for selection tests."""
    request = request or selection_request()
    return {
        "id": request.run_id,
        "run_attempt": request.run_attempt,
        "event": request.event,
        "path": request.signer_workflow,
        "created_at": "2026-11-25T19:45:14Z",
        "run_started_at": "2026-11-25T19:45:14Z",
        "updated_at": "2026-11-25T19:48:13Z",
        "head_sha": request.run_head_sha,
        "head_branch": request.run_head_ref.removeprefix("refs/heads/"),
        "repository": {"full_name": request.repository, "id": request.repository_id, "owner": {"id": request.repository_owner_id}},
        "head_repository": {"full_name": request.run_head_repository, "id": request.run_head_repository_id, "owner": {"id": request.run_head_repository_owner_id}},
        "pull_requests": [] if request.event == "push" else [{"number": request.pull_request_number, "head": {"sha": request.pull_request_head_sha, "ref": request.pull_request_head_ref.removeprefix("refs/heads/"), "repo": {"id": request.run_head_repository_id}}, "base": {"sha": request.pull_request_base_sha, "ref": request.pull_request_base_ref.removeprefix("refs/heads/"), "repo": {"id": request.repository_id}}}],
    }


def selection_artifact_metadata(request: object | None = None) -> dict[str, object]:
    """Return one exact artifact API entry correlated to the attempt."""
    request = request or selection_request()
    return {
        "id": ARTIFACT_ID,
        "name": request.artifact_name,
        "size_in_bytes": ARTIFACT_ZIP_BYTES,
        "digest": "sha256:" + ARTIFACT_ZIP_SHA,
        "expired": False,
        "created_at": "2026-11-25T19:47:00Z",
        "expires_at": "2026-11-28T19:46:58Z",
        "workflow_run": {"id": request.run_id, "repository_id": request.repository_id, "head_repository_id": request.run_head_repository_id, "head_branch": request.run_head_ref.removeprefix("refs/heads/"), "head_sha": request.run_head_sha},
    }


def main_selection_request() -> object:
    """Return the canonical main-push request used for independent identity verification."""
    return replace(
        selection_request(),
        source_ref=provenance.RELEASE_SOURCE_REF,
        event="push",
        artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        authorization_context=provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        artifact_name=provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT),
        archive_name=f"clashcookies-runtime-{MAIN_SOURCE_SHA}.tar.gz",
        run_head_ref=provenance.RELEASE_SOURCE_REF,
        run_head_sha=MAIN_SOURCE_SHA,
        pull_request_number=None,
        pull_request_head_sha=None,
        pull_request_head_ref=None,
        pull_request_base_sha=None,
        pull_request_base_ref=None,
        producer_revision=SIGNER_SHA,
        standard_ci_run_id=STANDARD_CI_RUN_ID,
        standard_ci_run_attempt=STANDARD_CI_RUN_ATTEMPT,
    )


def candidate_run_metadata(request: object | None = None) -> dict[str, object]:
    """Return a completed exact main-push attempt for independent intake tests."""
    request = request or main_selection_request()
    return {
        "id": request.run_id,
        "run_attempt": request.run_attempt,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "path": request.signer_workflow,
        "created_at": "2026-11-25T19:45:14Z",
        "run_started_at": "2026-11-25T19:45:15Z",
        "updated_at": "2026-11-25T19:48:13Z",
        "head_sha": request.run_head_sha,
        "head_branch": "main",
        "repository": {"full_name": request.repository, "id": request.repository_id, "owner": {"id": request.repository_owner_id}},
        "head_repository": {"full_name": request.repository, "id": request.repository_id, "owner": {"id": request.repository_owner_id}},
        "pull_requests": [],
    }


def actual_candidate_workflow_steps() -> dict[str, set[str]]:
    """Read candidate job/step names from the checked-in workflow definition."""
    workflow = (SCRIPT.parents[1] / ".github" / "workflows" / "runtime-artifact.yml").read_text(encoding="utf-8")
    definitions: dict[str, set[str]] = {}
    current_display: str | None = None
    current_steps: set[str] = set()

    def flush() -> None:
        nonlocal current_display, current_steps
        if current_display is not None:
            definitions[current_display] = set(current_steps)
        current_display = None
        current_steps = set()

    for line in workflow.splitlines():
        if re.fullmatch(r"  [A-Za-z0-9-]+:", line):
            flush()
        display = re.match(r"^    name: (.+)$", line)
        if display and current_display is None:
            current_display = display.group(1)
        step = re.match(r"^      - name: (.+)$", line)
        if step and current_display is not None:
            step_name = step.group(1)
            if step_name.startswith("${{ steps.build.outputs.lifecycle_evidence_marker || "):
                fallback = re.search(r"\|\| '([^']+)'", step_name)
                if fallback:
                    step_name = fallback.group(1)
            current_steps.add(step_name)
    flush()
    # A main push expands the lifecycle matrix to one entry with an empty suffix.
    definitions["Public lifecycle integration"] = definitions.pop("Public lifecycle integration${{ matrix.suffix }}")
    coordinator = definitions.pop("Coordinator integration group ${{ matrix.group }}")
    for group in ("A", "B", "C", "D"):
        definitions[f"Coordinator integration group {group}"] = set(coordinator)
    return definitions


def candidate_jobs(request: object | None = None) -> list[dict[str, object]]:
    """Return the exact current main workflow job/step evidence."""
    request = request or main_selection_request()
    required = provenance.CANDIDATE_REQUIRED_JOBS
    skipped = provenance.CANDIDATE_DEVELOPMENT_ONLY_SKIPPED_STEPS
    actual = actual_candidate_workflow_steps()
    if set(actual) != set(required):
        raise AssertionError(f"checked-in candidate workflow jobs drifted: {sorted(set(actual) ^ set(required))}")
    # These names mirror the GitHub job-response shape from the checked-in
    # workflow; they are intentionally not generated from validator optional
    # sets so housekeeping-step drift is visible in this fixture.
    platform_steps = {
        "Build SHA-bound runtime artifact": {"Set up job", "Post Checkout exact workflow revision", "Complete job"},
        "Generate authenticated runtime artifact attestation": {"Set up job", "Complete job"},
        "Validate runtime artifact bytes and provenance": {"Set up job", "Post Checkout validation probe only", "Complete job"},
        "Public lifecycle integration": {"Set up job", "Post Checkout validation probe only", "Complete job"},
        "Genuine SSH delivery and retained-artifact offline verification": {"Set up job", "Post Checkout validation probe only", "Complete job"},
        "Retrieve and validate runtime artifact": {"Set up job", "Complete job"},
        "Publish validated production candidate handoff": {"Set up job", "Post Checkout handoff validator", "Complete job"},
    }
    for group in ("A", "B", "C", "D"):
        platform_steps[f"Coordinator integration group {group}"] = {"Set up job", "Post Checkout validation probe only", "Complete job"}
    jobs: list[dict[str, object]] = []
    for index, (name, steps) in enumerate(actual.items(), 1):
        step_rows = [{"name": step, "status": "completed", "conclusion": "skipped" if step in skipped.get(name, set()) else "success"} for step in sorted(steps)]
        step_rows.extend({"name": step, "status": "completed", "conclusion": "success"} for step in sorted(platform_steps[name]))
        jobs.append({"id": index, "name": name, "status": "completed", "conclusion": "success", "run_id": request.run_id, "run_attempt": request.run_attempt, "head_sha": request.source_sha, "started_at": "2026-11-25T19:45:16Z", "completed_at": "2026-11-25T19:48:12Z", "steps": step_rows})
    return jobs


def standard_ci_run_metadata(request: object | None = None) -> dict[str, object]:
    request = request or main_selection_request()
    return {
        "id": STANDARD_CI_RUN_ID,
        "run_attempt": STANDARD_CI_RUN_ATTEMPT,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "path": provenance.STANDARD_CI_WORKFLOW,
        "created_at": "2026-11-25T19:40:14Z",
        "run_started_at": "2026-11-25T19:40:15Z",
        "updated_at": "2026-11-25T19:44:13Z",
        "head_sha": request.source_sha,
        "head_branch": "main",
        "pull_requests": [],
    }


def standard_ci_jobs(request: object | None = None) -> list[dict[str, object]]:
    request = request or main_selection_request()
    return [{
        "id": index,
        "name": name,
        "status": "completed",
        "conclusion": "success",
        "run_id": STANDARD_CI_RUN_ID,
        "run_attempt": STANDARD_CI_RUN_ATTEMPT,
        "head_sha": request.source_sha,
        "started_at": "2026-11-25T19:40:16Z",
        "completed_at": "2026-11-25T19:44:12Z",
        "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in sorted(steps)],
    } for index, (name, steps) in enumerate(provenance.STANDARD_CI_REQUIRED_JOBS.items(), 20)]


def actual_standard_ci_run_metadata(attempt: int) -> dict[str, object]:
    """Return the exact run-level API evidence from Standard CI run 47705880647."""
    timestamps = {
        2: ("2026-12-06T21:50:45Z", "2026-12-06T21:50:44Z", "2026-12-06T21:56:37Z"),
        3: ("2026-12-06T23:19:17Z", "2026-12-06T23:19:15Z", "2026-12-06T23:24:09Z"),
    }
    created_at, run_started_at, updated_at = timestamps[attempt]
    return {
        "id": ACTUAL_STANDARD_CI_RUN_ID,
        "run_attempt": attempt,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "path": provenance.STANDARD_CI_WORKFLOW,
        "created_at": created_at,
        "run_started_at": run_started_at,
        "updated_at": updated_at,
        "head_sha": ACTUAL_STANDARD_CI_SOURCE_SHA,
        "head_branch": "main",
        "pull_requests": [],
    }


def actual_standard_ci_jobs(attempt: int) -> list[dict[str, object]]:
    """Return required job identity/timing fields from the exact API attempts."""
    job_times = {
        2: {
            "checks": (146261791662, "2026-12-06T21:50:48Z", "2026-12-06T21:56:36Z"),
            "Real Docker lifecycle": (146261793686, "2026-12-06T21:45:46Z", "2026-12-06T21:47:55Z"),
        },
        3: {
            "checks": (146290665230, "2026-12-06T23:19:19Z", "2026-12-06T23:24:09Z"),
            "Real Docker lifecycle": (146290665598, "2026-12-06T23:19:19Z", "2026-12-06T23:21:23Z"),
        },
    }
    return [
        {
            "id": job_times[attempt][name][0],
            "name": name,
            "status": "completed",
            "conclusion": "success",
            "run_id": ACTUAL_STANDARD_CI_RUN_ID,
            "run_attempt": attempt,
            "head_sha": ACTUAL_STANDARD_CI_SOURCE_SHA,
            "started_at": job_times[attempt][name][1],
            "completed_at": job_times[attempt][name][2],
            "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in sorted(steps)],
        }
        for name, steps in provenance.STANDARD_CI_REQUIRED_JOBS.items()
    ]


class MainTreeReuseStandardCiTests(unittest.TestCase):
    """Release admission accepts skipped checks only in the one reviewed reuse shape."""

    def verify(self, overrides: dict[str, str | None] | None = None, *, reused: bool = True) -> dict[str, object]:
        request = main_selection_request()
        jobs = standard_ci_jobs(request)
        checks = next(job for job in jobs if job["name"] == "checks")
        conclusions = dict(provenance.STANDARD_CI_REUSE_CHECKS_STEPS) if reused else {step["name"]: "success" for step in checks["steps"]}
        conclusions.update(overrides or {})
        checks["steps"] = [{"name": name, "status": "completed", "conclusion": value} for name, value in conclusions.items() if value is not None]
        run = {"id": STANDARD_CI_RUN_ID, "run_attempt": STANDARD_CI_RUN_ATTEMPT, "path": provenance.STANDARD_CI_WORKFLOW,
               "event": "push", "status": "completed", "conclusion": "success", "head_sha": request.source_sha, "head_branch": "main",
               "created_at": "2026-11-25T19:40:00Z", "run_started_at": "2026-11-25T19:40:00Z", "updated_at": "2026-11-25T19:45:00Z"}
        return provenance.validate_standard_ci_run(request.source_sha, STANDARD_CI_RUN_ID, STANDARD_CI_RUN_ATTEMPT, run, jobs)

    def context_check(self, value: dict[str, object]) -> None:
        provenance._validate_standard_ci_context(value, SimpleNamespace(source_sha=value["sourceSha"]))

    def test_reuse_shape_is_accepted_and_retained_as_skipped(self) -> None:
        value = self.verify()
        checks = next(job for job in value["jobs"] if job["name"] == "checks")
        self.assertEqual({step["name"]: step["conclusion"] for step in checks["steps"]}, provenance.STANDARD_CI_REUSE_CHECKS_STEPS)
        self.context_check(json.loads(json.dumps(value)))

    def test_full_run_with_the_unused_marker_skipped_keeps_the_full_shape(self) -> None:
        value = self.verify({"Reuse exact dev tree validation": "skipped"}, reused=False)
        checks = next(job for job in value["jobs"] if job["name"] == "checks")
        self.assertEqual({step["name"] for step in checks["steps"]}, provenance.STANDARD_CI_REQUIRED_JOBS["checks"])
        self.context_check(value)

    def test_incomplete_or_mixed_reuse_evidence_is_rejected(self) -> None:
        for name, expected in provenance.STANDARD_CI_REUSE_CHECKS_STEPS.items():
            for conclusion in {"success", "skipped", "failure", None} - {expected}:
                with self.subTest(step=name, conclusion=conclusion), self.assertRaises(provenance.ProvenanceError):
                    self.verify({name: conclusion})

    def test_skipped_checks_without_the_marker_are_rejected(self) -> None:
        with self.assertRaises(provenance.ProvenanceError):
            self.verify({"Lint": "skipped", "Test": "skipped", "Build": "skipped"}, reused=False)

    def test_tampered_retained_reuse_context_is_rejected(self) -> None:
        for name, conclusion in (("Lint", "success"), ("Reuse exact dev tree validation", "skipped"), ("Checkout code", "skipped")):
            value = self.verify()
            checks = next(job for job in value["jobs"] if job["name"] == "checks")
            next(step for step in checks["steps"] if step["name"] == name)["conclusion"] = conclusion
            with self.subTest(step=name), self.assertRaises(provenance.ProvenanceError):
                self.context_check(value)
        value = self.verify()
        checks = next(job for job in value["jobs"] if job["name"] == "checks")
        checks["steps"] = [step for step in checks["steps"] if step["name"] != "Reuse exact dev tree validation"]
        with self.assertRaises(provenance.ProvenanceError):
            self.context_check(value)


def authoritative_evidence_for(identity: object) -> object:
    return replace(
        validate(),
        artifact_class=identity.artifact_class,
        archive_name=identity.archive_name,
        archive_sha256=identity.archive_sha256,
        archive_bytes=identity.archive_bytes,
        repository=identity.repository,
        repository_id=str(identity.repository_id),
        source_ref=identity.source_ref,
        source_sha=identity.source_sha,
        event=identity.event,
        signer_workflow=identity.signer_workflow,
        signer_revision=identity.signer_revision,
        run_id=identity.run_id,
        run_attempt=identity.run_attempt,
        platform=identity.platform,
        image=identity.image,
        image_digest=identity.image_digest,
        receipt=replace(validate().receipt, subject_digest=identity.archive_sha256, run_invocation_uri=f"https://github.com/{identity.repository}/actions/runs/{identity.run_id}/attempts/{identity.run_attempt}"),
    )


class RuntimeArtifactProvenanceTests(unittest.TestCase):
    """Exercise PR/push semantics, fail-closed verification, and policy boundaries."""

    def _historical_incumbent_context(
        self,
        source_sha: str = HISTORICAL_MAIN_SOURCE_SHA,
        run_id: int = HISTORICAL_CANDIDATE_RUN_ID,
        run_attempt: int = HISTORICAL_CANDIDATE_RUN_ATTEMPT,
        standard_ci_run_id: int = HISTORICAL_STANDARD_CI_RUN_ID,
    ) -> tuple[object, dict[str, object]]:
        """Rebuild one pinned retained context from its provider's old Build steps."""
        request = main_selection_request()
        context = provenance.validate_completed_candidate_run(
            request, candidate_run_metadata(request), candidate_jobs(),
            standard_ci_metadata=standard_ci_run_metadata(request),
            standard_ci_jobs=standard_ci_jobs(request),
            now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc),
        )
        identity = replace(
            trusted_identity(),
            source_sha=source_sha,
            producer_revision=source_sha,
            signer_revision=source_sha,
            run_id=run_id,
            run_attempt=run_attempt,
            artifact_name=provenance.expected_artifact_name(run_id, run_attempt),
            archive_name=f"clashcookies-runtime-{source_sha}.tar.gz",
        )
        context["sourceSha"] = identity.source_sha
        context["run"].update({"id": identity.run_id, "attempt": identity.run_attempt})
        for job in context["jobs"]:
            job.update({"runId": identity.run_id, "runAttempt": identity.run_attempt, "headSha": identity.source_sha})
        build = next(job for job in context["jobs"] if job["name"] == "Build SHA-bound runtime artifact")
        build["steps"] = [
            {"name": "Build runtime artifact in pinned Linux environment", "status": "completed", "conclusion": "success"},
            {"name": "Publish development validation artifact", "status": "completed", "conclusion": "success"},
        ]
        standard_ci = context["standardCi"]
        standard_ci.update({"runId": standard_ci_run_id, "runAttempt": 1, "sourceSha": identity.source_sha})
        for job in standard_ci["jobs"]:
            job.update({"runId": standard_ci_run_id, "runAttempt": 1, "headSha": identity.source_sha})
        context.update({
            "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "official-gh", "verifierVersion": provenance.SUPPORTED_GH_VERSION, "subjectDigest": identity.archive_sha256},
            "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True},
            "workflowIdentity": {"producerWorkflow": identity.producer_workflow, "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"},
            "verificationCompletedAt": "2026-11-25T20:01:00Z",
        })
        return identity, context

    def test_exact_historical_incumbent_context_is_accepted(self) -> None:
        cases = (
            (HISTORICAL_MAIN_SOURCE_SHA, HISTORICAL_CANDIDATE_RUN_ID, HISTORICAL_CANDIDATE_RUN_ATTEMPT, HISTORICAL_STANDARD_CI_RUN_ID),
            (ROLLBACK_MAIN_SOURCE_SHA, ROLLBACK_CANDIDATE_RUN_ID, ROLLBACK_CANDIDATE_RUN_ATTEMPT, ROLLBACK_STANDARD_CI_RUN_ID),
        )
        for source_sha, run_id, run_attempt, standard_ci_run_id in cases:
            with self.subTest(source_sha=source_sha):
                identity, context = self._historical_incumbent_context(source_sha, run_id, run_attempt, standard_ci_run_id)
                retained, _ = provenance.independent_candidate_verification_context(context, identity)
                self.assertEqual(identity.source_sha, source_sha)
                self.assertEqual(identity.run_id, run_id)
                self.assertEqual(len(next(job for job in retained["jobs"] if job["name"] == "Build SHA-bound runtime artifact")["steps"]), 2)
                provenance.validate_candidate_verification_context(retained, identity)
                with TemporaryDirectory() as directory:
                    path = Path(directory) / "independent-verification-context.json"
                    path.write_bytes(provenance._canonical_json(retained) + b"\n")
                    loaded, digest, _verified_at = provenance.load_owner_approval_context(path, identity)
                self.assertEqual(loaded, retained)
                self.assertEqual(len(digest), 64)

    @unittest.skipUnless(shutil.which("openssl"), "receiver authorization regression requires OpenSSL")
    def test_historical_context_passes_receiver_candidate_authorization_path(self) -> None:
        """Exercise the exact context check used before receiver authorization."""
        cases = (
            (HISTORICAL_MAIN_SOURCE_SHA, HISTORICAL_CANDIDATE_RUN_ID, HISTORICAL_CANDIDATE_RUN_ATTEMPT, HISTORICAL_STANDARD_CI_RUN_ID),
            (ROLLBACK_MAIN_SOURCE_SHA, ROLLBACK_CANDIDATE_RUN_ID, ROLLBACK_CANDIDATE_RUN_ATTEMPT, ROLLBACK_STANDARD_CI_RUN_ID),
        )
        for source_sha, run_id, run_attempt, standard_ci_run_id in cases:
            with self.subTest(source_sha=source_sha):
                identity, context = self._historical_incumbent_context(source_sha, run_id, run_attempt, standard_ci_run_id)
                retained, _ = provenance.independent_candidate_verification_context(context, identity)
                with TemporaryDirectory() as directory:
                    root = Path(directory)
                    release = root / "publication" / f"release-{provenance._identity_fingerprint(identity)}"
                    release.mkdir(mode=0o700, parents=True)
                    context_path = release / "independent-verification-context.json"
                    context_bytes = provenance._canonical_json(retained) + b"\n"
                    context_path.write_bytes(context_bytes)
                    context_path.chmod(0o600)
                    authorization = replace(
                        authorization_for(identity),
                        context=provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
                        issued_at="2026-11-25T20:15:00Z",
                        expires_at="2026-11-26T20:15:00Z",
                        verification_context_sha256=hashlib.sha256(context_bytes).hexdigest(),
                        delivery_destination=str(root / "publication"),
                    )
                    envelope, trust, _ = self._signed_envelope(root, authorization)
                    envelope_path = release / "authorization-envelope.json"
                    envelope_path.write_bytes(provenance._canonical_json(envelope) + b"\n")
                    envelope_path.chmod(0o600)
                    allowlist = provenance.AuthorizationRevisionAllowlist(
                        identity.producer_workflow, (identity.producer_revision,),
                        identity.signer_workflow, (identity.signer_revision,),
                    )
                    journal_root = root / "authorization-journal"
                    journal_root.mkdir(mode=0o700)
                    journal = provenance.AuthorizationReplayJournal(journal_root, repository_root=trust.repository_root, development_mode=(os.name == "nt"))
                    try:
                        journal.reserve(envelope, identity, allowlist, trust, operation="forward-release", now=datetime(2026, 11, 25, 20, 30, tzinfo=timezone.utc))
                    finally:
                        journal.close()
                    preparation._verify_current_candidate_authorization(
                        release, asdict(identity), trust, allowlist, journal_root, root / "publication",
                        now=datetime(2026, 11, 25, 20, 30, tzinfo=timezone.utc),
                    )

    def test_old_build_shape_is_never_admitted_as_a_new_candidate_run(self) -> None:
        request = replace(main_selection_request(), source_sha=CURRENT_MAIN_SOURCE_SHA, run_head_sha=CURRENT_MAIN_SOURCE_SHA,
                          run_id=CURRENT_MAIN_CANDIDATE_RUN_ID, run_attempt=1,
                          artifact_name=provenance.expected_artifact_name(CURRENT_MAIN_CANDIDATE_RUN_ID, 1),
                          archive_name=f"clashcookies-runtime-{CURRENT_MAIN_SOURCE_SHA}.tar.gz")
        jobs = candidate_jobs(request)
        build = next(job for job in jobs if job["name"] == "Build SHA-bound runtime artifact")
        build["steps"] = [step for step in build["steps"] if step["name"] not in {"Runtime lifecycle evidence not eligible", "Evaluate exact lifecycle evidence reuse"}]
        with self.assertRaisesRegex(provenance.ProvenanceError, "development-only step is missing or not skipped"):
            provenance.validate_completed_candidate_run(
                request, candidate_run_metadata(request), jobs,
                standard_ci_metadata=standard_ci_run_metadata(request),
                standard_ci_jobs=standard_ci_jobs(request),
                now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc),
            )

    def test_historical_shape_rejects_wrong_identity_missing_extra_or_failed_steps(self) -> None:
        mutations = (
            (lambda steps: steps.pop(), "steps are missing or unbounded"),
            (lambda steps: steps.append({"name": "Unexpected step", "status": "completed", "conclusion": "success"}), "steps are missing or unbounded"),
            (lambda steps: steps[0].update(conclusion="failure"), "step is contradictory"),
        )
        cases = (
            (HISTORICAL_MAIN_SOURCE_SHA, HISTORICAL_CANDIDATE_RUN_ID, HISTORICAL_CANDIDATE_RUN_ATTEMPT, HISTORICAL_STANDARD_CI_RUN_ID),
            (ROLLBACK_MAIN_SOURCE_SHA, ROLLBACK_CANDIDATE_RUN_ID, ROLLBACK_CANDIDATE_RUN_ATTEMPT, ROLLBACK_STANDARD_CI_RUN_ID),
        )
        for source_sha, run_id, run_attempt, standard_ci_run_id in cases:
            identity, context = self._historical_incumbent_context(source_sha, run_id, run_attempt, standard_ci_run_id)
            retained, _ = provenance.independent_candidate_verification_context(context, identity)
            wrong_identity = replace(identity, run_id=CURRENT_MAIN_CANDIDATE_RUN_ID, run_attempt=1,
                                     artifact_name=provenance.expected_artifact_name(CURRENT_MAIN_CANDIDATE_RUN_ID, 1))
            wrong_run = copy.deepcopy(retained)
            wrong_run["run"].update({"id": wrong_identity.run_id, "attempt": wrong_identity.run_attempt})
            wrong_run["identitySha256"] = provenance._identity_fingerprint(wrong_identity)
            with self.subTest(source_sha=source_sha, case="wrong-run"), self.assertRaisesRegex(provenance.ProvenanceError, "identity or completion is invalid"):
                provenance.validate_candidate_verification_context(wrong_run, wrong_identity)
            for mutate, message in mutations:
                changed = copy.deepcopy(retained)
                build = next(job for job in changed["jobs"] if job["name"] == "Build SHA-bound runtime artifact")
                mutate(build["steps"])
                with self.subTest(source_sha=source_sha, message=message), self.assertRaisesRegex(provenance.ProvenanceError, message):
                    provenance.validate_candidate_verification_context(changed, identity)

    def test_historical_shape_requires_exact_workflow_and_standard_ci_identity(self) -> None:
        cases = (
            (HISTORICAL_MAIN_SOURCE_SHA, HISTORICAL_CANDIDATE_RUN_ID, HISTORICAL_CANDIDATE_RUN_ATTEMPT, HISTORICAL_STANDARD_CI_RUN_ID),
            (ROLLBACK_MAIN_SOURCE_SHA, ROLLBACK_CANDIDATE_RUN_ID, ROLLBACK_CANDIDATE_RUN_ATTEMPT, ROLLBACK_STANDARD_CI_RUN_ID),
        )
        for source_sha, run_id, run_attempt, standard_ci_run_id in cases:
            with self.subTest(source_sha=source_sha):
                identity, context = self._historical_incumbent_context(source_sha, run_id, run_attempt, standard_ci_run_id)
                retained, _ = provenance.independent_candidate_verification_context(context, identity)
                changed = copy.deepcopy(retained)
                changed["standardCi"]["runId"] += 1
                for job in changed["standardCi"]["jobs"]:
                    job["runId"] += 1
                with self.assertRaisesRegex(provenance.ProvenanceError, "historical candidate Standard CI run identity"):
                    provenance.validate_candidate_verification_context(changed, identity)

                wrong_revision_identity = replace(identity, producer_revision="f" * 40, signer_revision="f" * 40)
                changed = copy.deepcopy(retained)
                changed["identitySha256"] = provenance._identity_fingerprint(wrong_revision_identity)
                changed["workflowIdentity"].update({"producerRevision": "f" * 40, "signerRevision": "f" * 40})
                with self.assertRaisesRegex(provenance.ProvenanceError, "historical candidate workflow revision"):
                    provenance.validate_candidate_verification_context(changed, wrong_revision_identity)

    def test_main_candidate_context_accepts_exact_skipped_workflow_steps_and_rejects_drift(self) -> None:
        """Replay current main job steps and reject altered Build evidence."""
        request = replace(main_selection_request(), source_sha=CURRENT_MAIN_SOURCE_SHA, run_head_sha=CURRENT_MAIN_SOURCE_SHA,
                          run_id=CURRENT_MAIN_CANDIDATE_RUN_ID, run_attempt=1,
                          artifact_name=provenance.expected_artifact_name(CURRENT_MAIN_CANDIDATE_RUN_ID, 1),
                          archive_name=f"clashcookies-runtime-{CURRENT_MAIN_SOURCE_SHA}.tar.gz")
        context = provenance.validate_completed_candidate_run(
            request, candidate_run_metadata(request), candidate_jobs(request),
            standard_ci_metadata=standard_ci_run_metadata(request),
            standard_ci_jobs=standard_ci_jobs(request),
            now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc),
        )
        identity = replace(trusted_identity(), source_sha=CURRENT_MAIN_SOURCE_SHA,
                           run_id=CURRENT_MAIN_CANDIDATE_RUN_ID, run_attempt=1,
                           artifact_name=provenance.expected_artifact_name(CURRENT_MAIN_CANDIDATE_RUN_ID, 1),
                           archive_name=f"clashcookies-runtime-{CURRENT_MAIN_SOURCE_SHA}.tar.gz")
        retained, _ = provenance.independent_candidate_verification_context(context, identity)
        build = next(job for job in retained["jobs"] if job["name"] == "Build SHA-bound runtime artifact")
        step_map = {step["name"]: step["conclusion"] for step in build["steps"]}
        self.assertEqual(step_map["Runtime lifecycle evidence not eligible"], "skipped")
        self.assertEqual(step_map["Evaluate exact lifecycle evidence reuse"], "skipped")
        self.assertEqual(step_map["Build runtime artifact in pinned Linux environment"], "success")
        self.assertEqual(step_map["Publish development validation artifact"], "success")
        provenance.validate_candidate_verification_context(retained, identity)

        for mutate, expected_message in (
            (lambda steps: steps.pop(), "steps are missing or unbounded"),
            (lambda steps: steps.append({"name": "Unexpected step", "status": "completed", "conclusion": "success"}), "steps are missing or unbounded"),
            (lambda steps: steps[0].update(conclusion="failure"), "step is contradictory"),
        ):
            changed = copy.deepcopy(retained)
            changed_build = next(job for job in changed["jobs"] if job["name"] == "Build SHA-bound runtime artifact")
            mutate(changed_build["steps"])
            with self.assertRaisesRegex(provenance.ProvenanceError, expected_message):
                provenance.validate_candidate_verification_context(changed, identity)

    def test_current_fixture_housekeeping_steps_match_checked_in_workflow(self) -> None:
        workflow = (SCRIPT.parents[1] / ".github" / "workflows" / "runtime-artifact.yml").read_text(encoding="utf-8")
        fixture_steps = {row["name"] for job in candidate_jobs() for row in job["steps"]}
        self.assertTrue({"Set up job", "Complete job"}.issubset(fixture_steps))
        for checkout_name in ("Checkout exact workflow revision", "Checkout validation probe only", "Checkout handoff validator"):
            self.assertIn(checkout_name, workflow)
            self.assertIn(f"Post {checkout_name}", fixture_steps)

    def test_authenticated_pr_merge_artifact_separates_head_base_and_test_merge(self) -> None:
        evidence = validate()
        diagnostic = evidence.diagnostic_json()
        self.assertTrue(diagnostic["authenticated"])
        self.assertEqual(diagnostic["source"]["testMergeSha"], SOURCE_SHA)
        self.assertEqual(diagnostic["source"]["pullRequest"]["headSha"], PR_HEAD_SHA)
        self.assertEqual(diagnostic["source"]["pullRequest"]["baseSha"], PR_BASE_SHA)

    def test_authenticated_dev_push_context_is_valid(self) -> None:
        context = expected("push")
        evidence = validate(context)
        self.assertEqual(evidence.source_ref, PUSH_SOURCE_REF)
        self.assertIsNone(evidence.pull_request)

    def test_wrong_pr_head_base_or_run_association_is_rejected(self) -> None:
        for field, value in (("head_sha", SOURCE_SHA), ("run_attempt", 99)):
            metadata = run_metadata()
            metadata[field] = value
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_verified_result(verified_result(), archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=expected(), run_metadata=metadata)
        metadata = run_metadata()
        metadata["pull_requests"][0]["base"]["sha"] = SOURCE_SHA
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_verified_result(verified_result(), archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=expected(), run_metadata=metadata)

    def test_missing_independent_run_correlation_is_rejected(self) -> None:
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_verified_result(verified_result(), archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=expected(), run_metadata=None)

    def test_relabelled_serialized_development_evidence_is_not_authoritative(self) -> None:
        evidence = validate()
        relabelled = evidence.diagnostic_json()
        relabelled["authenticated"] = True
        relabelled["subject"]["artifactClass"] = provenance.PRODUCTION_ARTIFACT_CLASS
        identity = trusted_identity()
        result = provenance.evaluate_production_eligibility(relabelled, identity, None)
        self.assertFalse(result.eligible)
        self.assertEqual(result.reason_code, "unverifiable-provenance")

    def test_missing_independent_authorization_is_rejected(self) -> None:
        evidence = replace(validate(), artifact_class=provenance.PRODUCTION_ARTIFACT_CLASS)
        identity = trusted_identity()
        result = provenance.evaluate_production_eligibility(evidence, identity, None)
        self.assertFalse(result.eligible)
        self.assertEqual(result.reason_code, "missing-independent-authorization")

    def test_production_remains_unavailable_even_with_mutable_positive_fields(self) -> None:
        identity = trusted_identity()
        evidence = replace(
            validate(),
            artifact_class=identity.artifact_class,
            archive_name=identity.archive_name,
            archive_sha256=identity.archive_sha256,
            archive_bytes=identity.archive_bytes,
            repository=identity.repository,
            repository_id=str(identity.repository_id),
            source_ref=identity.source_ref,
            source_sha=identity.source_sha,
            event=identity.event,
            signer_workflow=identity.signer_workflow,
            signer_revision=identity.signer_revision,
            run_id=identity.run_id,
            run_attempt=identity.run_attempt,
            platform=identity.platform,
            image=identity.image,
            image_digest=identity.image_digest,
            receipt=replace(validate().receipt, subject_digest=identity.archive_sha256, run_invocation_uri=f"https://github.com/{identity.repository}/actions/runs/{identity.run_id}/attempts/{identity.run_attempt}"),
        )
        authorization = authorization_for(identity, issued_at="2026-11-25T00:00:00Z", expires_at="2026-11-26T00:00:00Z")
        result = provenance.evaluate_production_eligibility(evidence, identity, authorization, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, tzinfo=timezone.utc))
        self.assertFalse(result.eligible)
        self.assertEqual(result.reason_code, "production-eligibility-disabled")

    def test_authenticated_provenance_identity_conflict_is_rejected_before_production(self) -> None:
        identity = trusted_identity()
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_authenticated_provenance_binding(validate(), identity)

    def test_canonical_selection_binds_run_attempt_and_verifies_independent_identity(self) -> None:
        request = main_selection_request()
        identity = trusted_identity()
        with TemporaryDirectory() as directory:
            service_zip = Path(directory) / "artifact.zip"
            with ZipFile(service_zip, "w") as archive:
                archive.writestr(identity.archive_name, b"runtime-bytes")
            archive_bytes = service_zip.read_bytes()
            outer_digest = hashlib.sha256(archive_bytes).hexdigest()
            inner_digest = hashlib.sha256(b"runtime-bytes").hexdigest()
            request = replace(request, archive_name=identity.archive_name)
            metadata = selection_artifact_metadata(request)
            metadata.update({"digest": "sha256:" + outer_digest, "size_in_bytes": len(archive_bytes)})
            run = selection_run_metadata(request)
            with patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value={"total_count": 1, "artifacts": [metadata]}):
                selected = provenance.select_artifact_request(request, service_zip=service_zip, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
            identity = replace(identity, artifact_service_zip_sha256=outer_digest, artifact_service_zip_bytes=len(archive_bytes), archive_sha256=inner_digest, archive_bytes=len(b"runtime-bytes"))
            self.assertEqual(selected.artifact_id, identity.artifact_id)
            self.assertEqual(selected.archive_sha256, identity.archive_sha256)
            provenance.verify_artifact_selection_against_identity(selected, identity)

    def test_canonical_selection_rejects_expiry_wrong_attempt_and_duplicate_ids(self) -> None:
        request = main_selection_request()
        run = selection_run_metadata(request)
        metadata = selection_artifact_metadata(request)
        for mutation in (
            {"expired": True},
            {"name": provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT + 1)},
            {"size_in_bytes": provenance.MAX_ARTIFACT_BYTES + 1},
        ):
            candidate = copy.deepcopy(metadata)
            candidate.update(mutation)
            with self.subTest(mutation=mutation), patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value={"total_count": 1, "artifacts": [candidate]}), self.assertRaises(provenance.ProvenanceError):
                provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
        duplicate = copy.deepcopy(metadata)
        duplicate["name"] = "other-artifact-name"
        with self.assertRaisesRegex(provenance.ProvenanceError, "duplicate artifact ID"):
            provenance.validate_artifact_api_response({"total_count": 2, "artifacts": [metadata, duplicate]})

    def test_main_push_candidate_selection_and_handoff_evidence_bind_exact_bytes(self) -> None:
        request = main_selection_request()
        identity = trusted_identity()
        selection = provenance.ExactArtifactSelection(
            artifact_id=identity.artifact_id,
            artifact_name=identity.artifact_name,
            artifact_service_zip_sha256=identity.artifact_service_zip_sha256,
            artifact_service_zip_bytes=identity.artifact_service_zip_bytes,
            archive_name=identity.archive_name,
            archive_sha256=identity.archive_sha256,
            archive_bytes=identity.archive_bytes,
            byte_verified=True,
        )
        diagnostic = authoritative_evidence_for(identity).diagnostic_json()
        diagnostic["productionEligibility"] = {"eligible": False, "authoritative": False, "reasonCode": "missing-trusted-release-identity", "detail": "candidate evidence only"}
        record = provenance.build_candidate_evidence(
            request,
            selection,
            diagnostic,
            {"sha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "sourceSha": identity.source_sha, "extractedFootprintBytes": 1, "authenticatedProvenance": diagnostic, "measurements": {"elapsedMs": 1}},
        )
        self.assertFalse(record["authoritative"])
        self.assertFalse(record["productionEligible"])
        self.assertTrue(record["selection"]["byteVerified"])
        self.assertEqual(record["identity"]["sourceRef"], provenance.RELEASE_SOURCE_REF)
        tampered = copy.deepcopy(diagnostic)
        tampered["subject"]["artifactClass"] = provenance.DEVELOPMENT_ARTIFACT_CLASS
        with self.assertRaisesRegex(provenance.ProvenanceError, "subject identity"):
            provenance.build_candidate_evidence(
                request,
                selection,
                tampered,
                {"sha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "sourceSha": identity.source_sha, "authenticatedProvenance": diagnostic, "measurements": {}},
            )

    def test_main_push_development_classification_is_rejected(self) -> None:
        with self.assertRaisesRegex(provenance.ProvenanceError, "main push cannot"):
            provenance.validate_selection_request(replace(main_selection_request(), artifact_class=provenance.DEVELOPMENT_ARTIFACT_CLASS, authorization_context="ci-selection-only"))

    def test_candidate_classification_rejects_pr_and_local_contexts(self) -> None:
        candidate_pr = replace(selection_request(), artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, authorization_context=provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT)
        with self.assertRaisesRegex(provenance.ProvenanceError, "event must be push"):
            provenance.validate_selection_request(candidate_pr)
        candidate_local = replace(candidate_pr, event="local")
        with self.assertRaisesRegex(provenance.ProvenanceError, "event is unsupported"):
            provenance.validate_selection_request(candidate_local)

    def test_shared_attestation_verification_rejects_candidate_context_reclassification(self) -> None:
        candidate_pr = expected()
        candidate_pr["artifact_class"] = provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS
        candidate_pr["source_ref"] = PR_SOURCE_REF
        with self.assertRaisesRegex(provenance.ProvenanceError, "event must be push"):
            provenance.validate_verified_result(verified_result(candidate_pr), archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=candidate_pr, run_metadata=run_metadata(candidate_pr))
        development_main = expected("push")
        development_main["source_ref"] = provenance.RELEASE_SOURCE_REF
        with self.assertRaisesRegex(provenance.ProvenanceError, "main push cannot"):
            provenance.validate_verified_result(verified_result(development_main), archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=development_main, run_metadata=run_metadata(development_main))

    def test_candidate_handoff_consumes_actual_selector_cli_shape_and_requires_true_boolean(self) -> None:
        request = main_selection_request()
        identity = trusted_identity()
        diagnostic = authoritative_evidence_for(identity).diagnostic_json()
        diagnostic["productionEligibility"] = {"eligible": False, "authoritative": False, "reasonCode": "missing-trusted-release-identity", "detail": "candidate evidence only"}
        with TemporaryDirectory() as directory:
            root = Path(directory)
            request_path = root / "selection-request.json"
            service_zip = root / "artifact-service.zip"
            request_path.write_text(json.dumps(request.__dict__), encoding="utf-8")
            with ZipFile(service_zip, "w") as archive:
                archive.writestr(request.archive_name, b"runtime-bytes")
            outer_digest = hashlib.sha256(service_zip.read_bytes()).hexdigest()
            metadata = selection_artifact_metadata(request)
            metadata.update({"digest": "sha256:" + outer_digest, "size_in_bytes": service_zip.stat().st_size})
            with patch.object(provenance, "fetch_run_metadata", return_value=selection_run_metadata(request)), patch.object(provenance, "fetch_run_artifacts", return_value={"total_count": 1, "artifacts": [metadata]}), patch.object(provenance, "_now_utc", return_value=datetime(2026, 11, 25, 20, tzinfo=timezone.utc)), patch.object(sys, "argv", [str(SCRIPT), "--selection-request", str(request_path), "--selection-service-zip", str(service_zip)]):
                output = StringIO()
                with redirect_stdout(output):
                    self.assertEqual(provenance.main(), 0)
            selector_output = json.loads(output.getvalue())
            self.assertIs(type(selector_output["byteVerified"]), bool)
            self.assertTrue(selector_output["byteVerified"])
            selected = dict(selector_output["selection"], byteVerified=selector_output["byteVerified"])
            selection_request = json.loads(request_path.read_text(encoding="utf-8"))
            parsed = provenance.candidate_evidence_request_from_json({"selectionRequest": selection_request, "selection": selected, "provenance": diagnostic, "validation": {"sha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "sourceSha": identity.source_sha, "authenticatedProvenance": diagnostic, "measurements": {}}})
            self.assertTrue(parsed["selection"].byte_verified)
            for value in (None, False, 1, "true"):
                malformed = {"selectionRequest": selection_request, "selection": dict(selected), "provenance": diagnostic, "validation": {"sha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "sourceSha": identity.source_sha, "authenticatedProvenance": diagnostic, "measurements": {}}}
                if value is None:
                    malformed["selection"].pop("byteVerified")
                else:
                    malformed["selection"]["byteVerified"] = value
                with self.subTest(byteVerified=value), self.assertRaisesRegex(provenance.ProvenanceError, "byteVerified"):
                    provenance.candidate_evidence_request_from_json(malformed)

    def test_shared_cli_selection_validates_complete_pr_attempt_and_metadata_response(self) -> None:
        request = selection_request()
        run = selection_run_metadata(request)
        response = {"total_count": 1, "artifacts": [selection_artifact_metadata(request)]}
        with patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value=response):
            selected = provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
        self.assertFalse(selected.byte_verified)
        self.assertIsNone(selected.archive_sha256)
        self.assertEqual(selected.artifact_id, ARTIFACT_ID)

    def test_attempt_and_artifact_correlation_rejects_source_branch_owner_repo_and_head_mutations(self) -> None:
        request = selection_request()
        base = selection_run_metadata(request)
        mutations = (
            ("head_sha", "0" * 40),
            ("head_branch", "wrong"),
            ("repository", {"full_name": "evil/repo", "id": request.repository_id, "owner": {"id": request.repository_owner_id}}),
            ("head_repository", {"full_name": request.repository, "id": request.repository_id, "owner_id": 999}),
        )
        for field, value in mutations:
            candidate = copy.deepcopy(base)
            candidate[field] = value
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_exact_run_attempt_request_metadata(candidate, request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
        artifact = selection_artifact_metadata(request)
        for field, value in (("head_sha", "0" * 40), ("head_branch", "wrong"), ("head_repository_id", 999), ("repository_id", 999)):
            candidate = copy.deepcopy(artifact)
            candidate["workflow_run"][field] = value
            response = {"total_count": 1, "artifacts": [candidate]}
            with self.subTest(artifact_field=field), patch.object(provenance, "fetch_run_metadata", return_value=base), patch.object(provenance, "fetch_run_artifacts", return_value=response), self.assertRaises(provenance.ProvenanceError):
                provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))

    def test_run_attempt_creation_start_tolerance_is_exactly_five_seconds(self) -> None:
        request = selection_request()
        now = datetime(2026, 11, 25, 20, tzinfo=timezone.utc)
        normal = selection_run_metadata(request)
        provenance.validate_exact_run_attempt_request_metadata(normal, request, now=now)

        equal = copy.deepcopy(normal)
        equal["created_at"] = equal["run_started_at"]
        provenance.validate_exact_run_attempt_request_metadata(equal, request, now=now)

        for created_at in ("2026-11-25T19:45:15Z", "2026-11-25T19:45:16Z", "2026-11-25T19:45:19Z"):
            with self.subTest(accepted=created_at):
                inverted = copy.deepcopy(normal)
                inverted["created_at"] = created_at
                inverted["run_started_at"] = "2026-11-25T19:45:14Z"
                provenance.validate_exact_run_attempt_request_metadata(inverted, request, now=now)

        for created_at in ("2026-11-25T19:45:19.000001Z", "2026-11-25T19:45:20Z", "2026-11-25T19:46:14Z"):
            with self.subTest(rejected=created_at):
                larger = copy.deepcopy(normal)
                larger["created_at"] = created_at
                larger["run_started_at"] = "2026-11-25T19:45:14Z"
                with self.assertRaisesRegex(provenance.ProvenanceError, "creation/start"):
                    provenance.validate_exact_run_attempt_request_metadata(larger, request, now=now)

        future = copy.deepcopy(normal)
        future["updated_at"] = "2026-11-25T20:00:01Z"
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_exact_run_attempt_request_metadata(future, request, now=now)

        contradictory = copy.deepcopy(normal)
        contradictory["updated_at"] = "2026-11-25T19:45:13Z"
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_exact_run_attempt_request_metadata(contradictory, request, now=now)

    def test_observed_two_second_rerun_inversion_is_accepted(self) -> None:
        """Replay the timestamps GitHub reported for run 48764922645, attempt 3."""
        request = selection_request()
        metadata = selection_run_metadata(request)
        metadata.update({
            "created_at": "2026-12-11T15:59:09Z",
            "run_started_at": "2026-12-11T15:59:07Z",
            "updated_at": "2026-12-11T16:01:37Z",
        })
        provenance.validate_exact_run_attempt_request_metadata(metadata, request, now=datetime(2026, 12, 11, 17, tzinfo=timezone.utc))

    def test_one_second_creation_start_inversion_survives_candidate_and_context_round_trip(self) -> None:
        request = main_selection_request()
        candidate_metadata = candidate_run_metadata(request)
        candidate_metadata["created_at"] = "2026-11-25T19:45:16Z"
        candidate_metadata["run_started_at"] = "2026-11-25T19:45:15Z"
        standard_metadata = standard_ci_run_metadata(request)
        standard_metadata["created_at"] = "2026-11-25T19:40:16Z"
        standard_metadata["run_started_at"] = "2026-11-25T19:40:15Z"

        context = provenance.validate_completed_candidate_run(
            request,
            candidate_metadata,
            candidate_jobs(),
            standard_ci_metadata=standard_metadata,
            standard_ci_jobs=standard_ci_jobs(request),
            now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc),
        )
        identity = trusted_identity()
        context.update({
            "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "official-gh", "verifierVersion": provenance.SUPPORTED_GH_VERSION, "subjectDigest": identity.archive_sha256},
            "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True},
            "workflowIdentity": {"producerWorkflow": identity.producer_workflow, "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"},
            "verificationCompletedAt": "2026-11-25T19:50:00Z",
        })
        retained, _ = provenance.independent_candidate_verification_context(context, identity)
        with TemporaryDirectory() as directory:
            context_path = Path(directory) / "independent-verification-context.json"
            context_path.write_bytes(provenance._canonical_json(retained) + b"\n")
            loaded, _digest, _verified_at = provenance.load_owner_approval_context(context_path, identity)
        self.assertEqual(loaded["standardCi"]["createdAt"], "2026-11-25T19:40:16Z")
        self.assertEqual(loaded["run"]["createdAt"], "2026-11-25T19:45:16Z")
        self.assertEqual(loaded["standardCi"]["jobs"][0]["startedAt"], "2026-11-25T19:40:16Z")
        self.assertEqual(loaded["jobs"][0]["startedAt"], "2026-11-25T19:45:16Z")

    def test_actual_standard_ci_partial_and_full_reruns_ignore_timestamp_ordering(self) -> None:
        identity = replace(trusted_identity(), source_sha=ACTUAL_STANDARD_CI_SOURCE_SHA, archive_name=f"clashcookies-runtime-{ACTUAL_STANDARD_CI_SOURCE_SHA}.tar.gz")
        for attempt in (2, 3):
            with self.subTest(attempt=attempt):
                metadata = actual_standard_ci_run_metadata(attempt)
                jobs = actual_standard_ci_jobs(attempt)
                result = provenance.validate_standard_ci_run(
                    ACTUAL_STANDARD_CI_SOURCE_SHA,
                    ACTUAL_STANDARD_CI_RUN_ID,
                    attempt,
                    metadata,
                    jobs,
                    now=datetime(2026, 12, 7, tzinfo=timezone.utc),
                )
                retained = {
                    "workflow": result["workflow"],
                    "runId": result["runId"],
                    "runAttempt": result["runAttempt"],
                    "sourceSha": result["sourceSha"],
                    "status": result["status"],
                    "conclusion": result["conclusion"],
                    "createdAt": result["createdAt"],
                    "startedAt": result["startedAt"],
                    "updatedAt": result["updatedAt"],
                    "jobs": result["jobs"],
                }
                provenance._validate_standard_ci_context(retained, identity)

    def test_standard_ci_still_rejects_identity_and_incomplete_success_evidence(self) -> None:
        metadata = actual_standard_ci_run_metadata(3)
        jobs = actual_standard_ci_jobs(3)
        cases = []

        wrong_source = copy.deepcopy(metadata)
        wrong_source["head_sha"] = "4" * 40
        cases.append((wrong_source, jobs, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "source"))

        wrong_run = copy.deepcopy(metadata)
        wrong_run["id"] += 1
        cases.append((wrong_run, jobs, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "run identity"))

        wrong_attempt = copy.deepcopy(metadata)
        wrong_attempt["run_attempt"] = 2
        cases.append((wrong_attempt, jobs, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "run identity"))

        wrong_workflow = copy.deepcopy(metadata)
        wrong_workflow["path"] = ".github/workflows/other.yml"
        cases.append((wrong_workflow, jobs, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "workflow"))

        failed_job = copy.deepcopy(jobs)
        failed_job[0]["conclusion"] = "failure"
        cases.append((metadata, failed_job, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "did not succeed"))

        missing_step = copy.deepcopy(jobs)
        missing_step[0]["steps"] = [step for step in missing_step[0]["steps"] if step["name"] != "Build"]
        cases.append((metadata, missing_step, ACTUAL_STANDARD_CI_SOURCE_SHA, ACTUAL_STANDARD_CI_RUN_ID, 3, "mandatory step"))

        for case_metadata, case_jobs, source_sha, run_id, attempt, message in cases:
            with self.subTest(message=message):
                with self.assertRaisesRegex(provenance.ProvenanceError, message):
                    provenance.validate_standard_ci_run(source_sha, run_id, attempt, case_metadata, case_jobs)

    def test_job_start_must_follow_both_run_boundaries_and_creation_inversion_tolerance(self) -> None:
        request = main_selection_request()
        candidate_metadata = candidate_run_metadata(request)
        candidate_metadata["created_at"] = "2026-11-25T19:45:16Z"
        candidate_metadata["run_started_at"] = "2026-11-25T19:45:15Z"
        early_job = candidate_jobs()
        early_job[0]["started_at"] = "2026-11-25T19:45:15Z"
        with self.assertRaisesRegex(provenance.ProvenanceError, "job chronology"):
            provenance.validate_completed_candidate_run(request, candidate_metadata, early_job, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))

        # Even at the full tolerance, a job may not start before the later timestamp.
        widest = copy.deepcopy(candidate_metadata)
        widest["created_at"] = "2026-11-25T19:45:20Z"
        before_created = candidate_jobs()
        before_created[0]["started_at"] = "2026-11-25T19:45:19Z"
        with self.assertRaisesRegex(provenance.ProvenanceError, "job chronology"):
            provenance.validate_completed_candidate_run(request, widest, before_created, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))

        excessive = copy.deepcopy(candidate_metadata)
        excessive["created_at"] = "2026-11-25T19:45:21Z"
        with self.assertRaisesRegex(provenance.ProvenanceError, "creation/start"):
            provenance.validate_completed_candidate_run(request, excessive, candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))

    def test_selection_rejects_incomplete_api_pages_future_artifacts_and_contradictory_time(self) -> None:
        request = selection_request()
        run = selection_run_metadata(request)
        for response in ({"total_count": 2, "artifacts": [selection_artifact_metadata(request)]}, {"total_count": 1, "artifacts": [selection_artifact_metadata(request), selection_artifact_metadata(request)]}):
            with self.subTest(response=response), patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value=response), self.assertRaises(provenance.ProvenanceError):
                provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
        future = selection_artifact_metadata(request)
        future["created_at"] = "2026-11-25T21:00:00Z"
        with patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value={"total_count": 1, "artifacts": [future]}), self.assertRaises(provenance.ProvenanceError):
            provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))
        previous_attempt = selection_artifact_metadata(request)
        previous_attempt["created_at"] = "2026-11-25T19:45:13Z"
        with patch.object(provenance, "fetch_run_metadata", return_value=run), patch.object(provenance, "fetch_run_artifacts", return_value={"total_count": 1, "artifacts": [previous_attempt]}), self.assertRaisesRegex(provenance.ProvenanceError, "outside the exact attempt window"):
            provenance.select_artifact_request(request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))

    def test_zip_hash_and_parser_use_one_snapshot_and_reject_independent_digest_mutations(self) -> None:
        identity = trusted_identity()
        with TemporaryDirectory() as directory:
            source = Path(directory) / "artifact.zip"
            with ZipFile(source, "w") as archive:
                archive.writestr(identity.archive_name, b"runtime-bytes")
            valid_bytes = source.read_bytes()
            valid_outer_digest = hashlib.sha256(valid_bytes).hexdigest()
            snapshot = provenance.open_zip_snapshot(source)
            try:
                source.write_bytes(b"substituted-after-snapshot")
                digest, size = provenance.inspect_artifact_service_zip_snapshot(snapshot, identity.archive_name)
                self.assertEqual(digest, hashlib.sha256(b"runtime-bytes").hexdigest())
                self.assertEqual(size, len(b"runtime-bytes"))
                with self.assertRaisesRegex(provenance.ProvenanceError, "inner runtime archive digest mismatch"):
                    provenance.inspect_artifact_service_zip_snapshot(snapshot, identity.archive_name, "0" * 64, len(b"runtime-bytes"))
            finally:
                provenance.close_zip_snapshot(snapshot)
            source.write_bytes(valid_bytes)
            identity = replace(identity, artifact_service_zip_sha256="0" * 64, artifact_service_zip_bytes=len(valid_bytes), archive_sha256=hashlib.sha256(b"runtime-bytes").hexdigest(), archive_bytes=len(b"runtime-bytes"))
            with self.assertRaisesRegex(provenance.ProvenanceError, "artifact service ZIP digest mismatch"):
                self.assertEqual(valid_outer_digest, hashlib.sha256(source.read_bytes()).hexdigest())
                provenance.inspect_artifact_service_zip(source, identity)

    def test_zip_metadata_limits_and_nonregular_inputs_fail_closed(self) -> None:
        identity = trusted_identity()
        with TemporaryDirectory() as directory:
            source = Path(directory) / "artifact.zip"
            with ZipFile(source, "w") as archive:
                archive.comment = b"x" * (provenance.MAX_ZIP_COMMENT_BYTES + 1)
                archive.writestr(identity.archive_name, b"runtime-bytes")
            with self.assertRaises(provenance.ProvenanceError):
                provenance.inspect_artifact_service_zip(source, identity)
            directory_path = Path(directory) / "not-a-file"
            directory_path.mkdir()
            with self.assertRaises(provenance.ProvenanceError):
                provenance.open_zip_snapshot(directory_path)

    def test_zip64_and_contradictory_header_count_reject_before_zipfile_parser(self) -> None:
        identity = trusted_identity()
        with TemporaryDirectory() as directory:
            source = Path(directory) / "valid.zip"
            with ZipFile(source, "w") as archive:
                archive.writestr(identity.archive_name, b"runtime-bytes")
            valid = source.read_bytes()
            eocd = valid[-provenance.ZIP_EOCD_BYTES:]
            zip64_locator = struct.pack("<4sLQL", b"PK\x06\x07", 0, 0, 1)
            zip64_path = Path(directory) / "zip64-locator.zip"
            zip64_path.write_bytes(valid[:-provenance.ZIP_EOCD_BYTES] + zip64_locator + eocd)
            zip64_snapshot = provenance.open_zip_snapshot(zip64_path)
            try:
                with patch.object(provenance, "ZipFile", side_effect=AssertionError("ZipFile parser must not be reached")):
                    with self.assertRaisesRegex(provenance.ProvenanceError, "ZIP64 records"):
                        provenance.inspect_artifact_service_zip_snapshot(zip64_snapshot, identity.archive_name)
            finally:
                provenance.close_zip_snapshot(zip64_snapshot)
            contradictory = bytearray(valid)
            eocd_offset = len(contradictory) - provenance.ZIP_EOCD_BYTES
            contradictory[eocd_offset + 8:eocd_offset + 10] = (2).to_bytes(2, "little")
            contradictory[eocd_offset + 10:eocd_offset + 12] = (2).to_bytes(2, "little")
            contradictory_path = Path(directory) / "contradictory-count.zip"
            contradictory_path.write_bytes(contradictory)
            contradictory_snapshot = provenance.open_zip_snapshot(contradictory_path)
            try:
                with patch.object(provenance, "ZipFile", side_effect=AssertionError("ZipFile parser must not be reached")):
                    with self.assertRaisesRegex(provenance.ProvenanceError, "central directory"):
                        provenance.inspect_artifact_service_zip_snapshot(contradictory_snapshot, identity.archive_name)
            finally:
                provenance.close_zip_snapshot(contradictory_snapshot)
            displaced_path = Path(directory) / "displaced-central-directory.zip"
            displaced_path.write_bytes(valid[:-provenance.ZIP_EOCD_BYTES] + b"gap" + valid[-provenance.ZIP_EOCD_BYTES:])
            displaced_snapshot = provenance.open_zip_snapshot(displaced_path)
            try:
                with patch.object(provenance, "ZipFile", side_effect=AssertionError("ZipFile parser must not be reached")):
                    with self.assertRaisesRegex(provenance.ProvenanceError, "placement"):
                        provenance.inspect_artifact_service_zip_snapshot(displaced_snapshot, identity.archive_name)
            finally:
                provenance.close_zip_snapshot(displaced_snapshot)

    def test_attempt_source_sha_rejection_reason_is_event_aware(self) -> None:
        for request, reason in ((selection_request(), "exact PR run head mismatch"), (main_selection_request(), "main/development push source SHA mismatch")):
            candidate = selection_run_metadata(request)
            candidate["head_sha"] = "0" * 40
            with self.subTest(event=request.event), self.assertRaisesRegex(provenance.ProvenanceError, reason):
                provenance.validate_exact_run_attempt_request_metadata(candidate, request, now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc))

    def test_dev_push_accepts_incidental_promotion_pr_association(self) -> None:
        """Run 48664218207: GitHub listed open dev-to-main PR 2312 on a dev push."""
        source_sha = "75a8a4a68e0e7a5252883bf13c82648131fd562f"
        run_id = 48664218207
        request = replace(
            selection_request(),
            source_ref=PUSH_SOURCE_REF,
            source_sha=source_sha,
            event="push",
            run_id=run_id,
            run_attempt=1,
            artifact_name=provenance.expected_artifact_name(run_id, 1),
            archive_name=f"clashcookies-runtime-{source_sha}.tar.gz",
            run_head_ref=PUSH_SOURCE_REF,
            run_head_sha=source_sha,
            pull_request_number=None,
            pull_request_head_sha=None,
            pull_request_head_ref=None,
            pull_request_base_sha=None,
            pull_request_base_ref=None,
        )
        metadata = selection_run_metadata(request)
        metadata.update({
            "created_at": "2026-12-10T22:37:20Z",
            "run_started_at": "2026-12-10T22:37:20Z",
            "updated_at": "2026-12-10T22:41:05Z",
            "pull_requests": [{
                "number": 2312,
                "head": {"ref": "dev", "sha": source_sha, "repo": {"id": request.repository_id}},
                "base": {"ref": "main", "sha": "647295f98c94bab590deabbc83501e7994e53c93", "repo": {"id": request.repository_id}},
            }],
        })
        now = datetime(2026, 12, 10, 23, tzinfo=timezone.utc)
        provenance.validate_exact_run_attempt_request_metadata(metadata, request, now=now)

        mutations = (
            ("id", run_id + 1),
            ("run_attempt", 2),
            ("event", "pull_request"),
            ("path", ".github/workflows/other.yml"),
            ("head_sha", "0" * 40),
            ("head_branch", "main"),
            ("repository", {"full_name": "evil/repo", "id": request.repository_id, "owner": {"id": request.repository_owner_id}}),
            ("head_repository", {"full_name": "evil/repo", "id": 1, "owner": {"id": 1}}),
        )
        for field, value in mutations:
            candidate = copy.deepcopy(metadata)
            candidate[field] = value
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_exact_run_attempt_request_metadata(candidate, request, now=now)

        with self.assertRaisesRegex(provenance.ProvenanceError, "push selection must not carry PR correlation"):
            provenance.validate_exact_run_attempt_request_metadata(metadata, replace(request, pull_request_number=2312), now=now)

    def test_main_push_candidate_and_standard_ci_accept_incidental_pr_association(self) -> None:
        request = main_selection_request()
        association = [{
            "number": 2312,
            "head": {"ref": "main", "sha": request.source_sha, "repo": {"id": request.repository_id}},
            "base": {"ref": "dev", "sha": PR_BASE_SHA, "repo": {"id": request.repository_id}},
        }]
        candidate_metadata = {**candidate_run_metadata(request), "pull_requests": association}
        standard_metadata = {**standard_ci_run_metadata(request), "pull_requests": association}
        context = provenance.validate_completed_candidate_run(
            request,
            candidate_metadata,
            candidate_jobs(),
            standard_ci_metadata=standard_metadata,
            standard_ci_jobs=standard_ci_jobs(request),
            now=datetime(2026, 11, 25, 20, tzinfo=timezone.utc),
        )
        self.assertEqual(context["standardCi"]["sourceSha"], request.source_sha)

        for field, value in (("event", "pull_request"), ("head_sha", "0" * 40), ("head_branch", "dev")):
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_standard_ci_run(request.source_sha, STANDARD_CI_RUN_ID, STANDARD_CI_RUN_ATTEMPT, {**standard_metadata, field: value}, standard_ci_jobs(request))

    def test_authorization_lifecycle_is_deterministic_and_recovery_is_not_forward_authority(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        provenance.validate_independent_authorization(authorization, identity, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
        self.assertFalse(provenance.evaluate_production_eligibility("not-authenticated", identity, authorization, now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)).authoritative)
        for field, value in (("expires_at", "2026-11-25T12:00:00Z"), ("issued_at", "2026-11-25T14:00:00Z"), ("retry_key", "other")):
            candidate = replace(authorization, **{field: value})
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_independent_authorization(candidate, identity, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))

    def _signed_envelope(self, directory: Path, authorization: object) -> tuple[dict[str, object], provenance.AuthorizationTrustConfig, Path]:
        openssl = shutil.which("openssl")
        self.assertIsNotNone(openssl)
        private_key = directory / "test-private.pem"
        public_key = directory / "test-public.pem"
        record_path = directory / "record.json"
        signature_path = directory / "record.sig"
        checkout = directory / "mutable-checkout"
        checkout.mkdir()
        directory.chmod(0o700)
        checkout.chmod(0o700)
        subprocess.run([openssl, "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
        subprocess.run([openssl, "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
        public_key.chmod(0o600)
        record_path.write_bytes(provenance.canonical_authorization_record(authorization))
        subprocess.run([openssl, "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
        der_path = directory / "expected-public-key.der"
        subprocess.run([openssl, "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_path)], check=True, capture_output=True)
        trust = provenance.AuthorizationTrustConfig(public_key, "test-key", hashlib.sha256(der_path.read_bytes()).hexdigest(), checkout)
        return provenance.authorization_record_envelope(authorization, signature_path.read_bytes()), trust, private_key

    def test_signed_authorization_verifies_with_complete_identity_and_rejects_mutations(self) -> None:
        self.assertIsNotNone(shutil.which("openssl"))
        identity = trusted_identity()
        authorization = authorization_for(identity)
        with TemporaryDirectory() as directory:
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            verified = provenance.verify_signed_authorization_record(envelope, trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertEqual(verified.authorization_id, authorization.authorization_id)
            self.assertEqual(verified.verification.algorithm, "ed25519")
            mutated = copy.deepcopy(envelope)
            mutated["record"]["release"]["archive_sha256"] = "0" * 64
            with self.assertRaisesRegex(provenance.ProvenanceError, "signature is invalid"):
                provenance.verify_signed_authorization_record(mutated, trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            bad_signature = copy.deepcopy(envelope)
            bad_signature["signature"]["value"] = base64.b64encode(b"x" * 64).decode("ascii")
            with self.assertRaisesRegex(provenance.ProvenanceError, "signature is invalid"):
                provenance.verify_signed_authorization_record(bad_signature, trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))

    def test_verifier_returns_private_verified_snapshot_when_caller_record_mutates(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="snapshot-1")
        with TemporaryDirectory() as directory:
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            real_run_bounded = provenance.run_bounded

            def mutate_during_verification(command: list[str], **kwargs: object):
                if "pkeyutl" in command:
                    envelope["record"]["authorization"]["scope"] = "recovery-release"
                    envelope["record"]["authorization"]["recovery_context"] = "unsigned-mutation"
                return real_run_bounded(command, **kwargs)

            with patch.object(provenance, "run_bounded", side_effect=mutate_during_verification):
                verified = provenance.verify_signed_authorization_record(envelope, trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertEqual(verified.scope, "forward-release")
            self.assertIsNone(verified.recovery_context)
            journal_authorization = authorization_for(identity, authorization_id="snapshot-journal-1")
            material = Path(directory) / "journal-material"
            material.mkdir()
            material.chmod(0o700)
            journal_envelope, journal_trust, _ = self._signed_envelope(material, journal_authorization)
            journal_root = Path(directory) / "journal"
            journal_root.mkdir()
            journal_root.chmod(0o700)
            journal = provenance.AuthorizationReplayJournal(journal_root, repository_root=material / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            real_run_bounded = provenance.run_bounded

            def mutate_journal_record(command: list[str], **kwargs: object):
                if "pkeyutl" in command:
                    journal_envelope["record"]["authorization"]["scope"] = "recovery-release"
                    journal_envelope["record"]["authorization"]["recovery_context"] = "unsigned-journal-mutation"
                return real_run_bounded(command, **kwargs)

            with patch.object(provenance, "run_bounded", side_effect=mutate_journal_record):
                journal.reserve(journal_envelope, identity, authorization_allowlist(), journal_trust, operation="forward-release", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            state_files = [path for path in journal_root.iterdir() if path.suffix == ".json"]
            self.assertEqual(len(state_files), 1)
            state = json.loads(state_files[0].read_text(encoding="utf-8"))
            self.assertEqual(state["scope"], "forward-release")
            self.assertIsNone(state["recovery_context"])

    def test_trust_configuration_rejects_non_ed25519_keys_substitution_and_checkout_local_roots(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        with TemporaryDirectory() as directory:
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            openssl = shutil.which("openssl")
            rsa_private = Path(directory) / "rsa-private.pem"
            rsa_public = Path(directory) / "rsa-public.pem"
            rsa_der = Path(directory) / "rsa-public.der"
            subprocess.run([openssl, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:512", "-out", str(rsa_private)], check=True, capture_output=True)
            subprocess.run([openssl, "pkey", "-in", str(rsa_private), "-pubout", "-out", str(rsa_public)], check=True, capture_output=True)
            rsa_public.chmod(0o600)
            subprocess.run([openssl, "pkey", "-pubin", "-in", str(rsa_public), "-outform", "DER", "-out", str(rsa_der)], check=True, capture_output=True)
            rsa_trust = provenance.AuthorizationTrustConfig(rsa_public, "test-key", hashlib.sha256(rsa_der.read_bytes()).hexdigest(), trust.repository_root)
            with self.assertRaisesRegex(provenance.ProvenanceError, "not an Ed25519"):
                provenance.verify_signed_authorization_record(envelope, rsa_trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            second_private = Path(directory) / "second-private.pem"
            second_public = Path(directory) / "second-public.pem"
            subprocess.run([openssl, "genpkey", "-algorithm", "ED25519", "-out", str(second_private)], check=True, capture_output=True)
            subprocess.run([openssl, "pkey", "-in", str(second_private), "-pubout", "-out", str(second_public)], check=True, capture_output=True)
            second_public.chmod(0o600)
            substituted = Path(directory) / "substituted-public.pem"
            substituted.write_bytes(second_public.read_bytes())
            substituted.chmod(0o600)
            substituted_trust = replace(trust, public_key_path=substituted)
            with self.assertRaisesRegex(provenance.ProvenanceError, "fingerprint"):
                provenance.verify_signed_authorization_record(envelope, substituted_trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            with self.assertRaisesRegex(provenance.ProvenanceError, "fingerprint"):
                provenance.verify_signed_authorization_record(envelope, replace(trust, expected_public_key_sha256="0" * 64), identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            local_key = trust.repository_root / "local-public.pem"
            local_key.write_bytes(trust.public_key_path.read_bytes())
            local_key.chmod(0o600)
            with self.assertRaisesRegex(provenance.ProvenanceError, "outside the mutable checkout"):
                provenance.verify_signed_authorization_record(envelope, replace(trust, public_key_path=local_key), identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            with self.assertRaisesRegex(provenance.ProvenanceError, "trust configuration"):
                provenance.verify_signed_authorization_record(envelope, None, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            with self.assertRaisesRegex(provenance.ProvenanceError, "trusted key"):
                provenance.verify_signed_authorization_record(envelope, replace(trust, expected_key_id="other-key"), identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))

    def test_authorization_allowlists_expiry_and_retry_identity_are_enforced(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        with self.assertRaisesRegex(provenance.ProvenanceError, "allowlisted"):
            provenance.validate_independent_authorization(authorization, identity, revision_allowlist=replace(authorization_allowlist(), producer_revisions=("b" * 40,)), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
        with self.assertRaisesRegex(provenance.ProvenanceError, "exactly 24 hours"):
            provenance.validate_independent_authorization(replace(authorization, expires_at="2026-11-25T13:00:00Z"), identity, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
        with self.assertRaises(provenance.ProvenanceError):
            provenance.validate_independent_authorization(replace(authorization, retry_key="other"), identity, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
        with self.assertRaisesRegex(provenance.ProvenanceError, "stale"):
            provenance.validate_independent_authorization(authorization, identity, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 26, 12, tzinfo=timezone.utc))

    def test_routine_key_authorizes_only_ordinary_forward_release(self) -> None:
        identity = trusted_identity()
        now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
        forward = authorization_for(identity)
        forward = replace(forward, signing_key_id="routine-key")
        recovery = replace(authorization_for(identity, scope="recovery-release", recovery_context="operator-recovery", authorization_id="recovery-1"), signing_key_id="routine-key")
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "owner").mkdir()
            (root / "routine").mkdir()
            _envelope, owner, _key = self._signed_envelope(root / "owner", authorization_for(identity))
            envelope, routine, private_key = self._signed_envelope(root / "routine", forward)
            trust = replace(owner, routine_public_key_path=routine.public_key_path, routine_key_id="routine-key", routine_public_key_sha256=routine.expected_public_key_sha256)
            verified = provenance.verify_signed_authorization_record(envelope, trust, identity, authorization_allowlist(), now=now)
            self.assertEqual(verified.signing_key_id, "routine-key")
            self.assertTrue(provenance.routine_key_signed(envelope, trust))
            # A receiver that has not provisioned the routine key refuses it.
            with self.assertRaisesRegex(provenance.ProvenanceError, "independently trusted key"):
                provenance.verify_signed_authorization_record(envelope, owner, identity, authorization_allowlist(), now=now)
            record, signature = root / "recovery.json", root / "recovery.sig"
            record.write_bytes(provenance.canonical_authorization_record(recovery))
            subprocess.run([shutil.which("openssl"), "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record), "-out", str(signature)], check=True, capture_output=True)
            with self.assertRaisesRegex(provenance.ProvenanceError, "cannot authorize this scope"):
                provenance.verify_signed_authorization_record(provenance.authorization_record_envelope(recovery, signature.read_bytes()), trust, identity, authorization_allowlist(), now=now)
            with self.assertRaisesRegex(provenance.ProvenanceError, "must differ from the owner key"):
                provenance.verify_signed_authorization_record(envelope, replace(trust, routine_public_key_sha256=owner.expected_public_key_sha256), identity, authorization_allowlist(), now=now)

    def test_recovery_authorization_is_signed_separately_and_not_forward_authority(self) -> None:
        identity = trusted_identity()
        recovery = authorization_for(identity, scope="recovery-release", recovery_context="operator-recovery-2026-11-25", authorization_id="recovery-1")
        with TemporaryDirectory() as directory:
            envelope, trust, _ = self._signed_envelope(Path(directory), recovery)
            verified = provenance.verify_signed_authorization_record(envelope, trust, identity, authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertEqual(verified.scope, "recovery-release")
            result = provenance.evaluate_production_eligibility(authoritative_evidence_for(identity), identity, verified, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertFalse(result.eligible)
            self.assertEqual(result.reason_code, "recovery-authorization-required")

    def test_replay_journal_allows_same_identity_retry_and_rejects_replay_or_mismatch(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, private_key = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
            journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            mismatched = replace(authorization, issued_at="2026-11-25T11:00:00Z", expires_at="2026-11-26T11:00:00Z")
            altered_record = Path(directory) / "altered-record.json"
            altered_signature = Path(directory) / "altered-record.sig"
            altered_record.write_bytes(provenance.canonical_authorization_record(mismatched))
            subprocess.run([shutil.which("openssl"), "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(altered_record), "-out", str(altered_signature)], check=True, capture_output=True)
            altered_envelope = provenance.authorization_record_envelope(mismatched, altered_signature.read_bytes())
            with self.assertRaises(provenance.ProvenanceError):
                journal.reserve(altered_envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            with self.assertRaises(provenance.ProvenanceError):
                journal.reserve(authorization, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            journal.consume(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            with self.assertRaisesRegex(provenance.ProvenanceError, "replay"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)

    def test_replay_journal_recovers_from_interrupted_consume_without_losing_reservation(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
            journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            with patch.object(provenance.os, "replace", side_effect=OSError("simulated interruption")), self.assertRaisesRegex(provenance.ProvenanceError, "commit failed"):
                journal.consume(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)

    def test_replay_journal_serializes_consumers_and_survives_process_restart(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="concurrent-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
            journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [executor.submit(journal.consume, envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now) for _ in range(2)]
                outcomes = [future.exception() for future in futures]
            self.assertEqual(sum(outcome is None for outcome in outcomes), 1)
            self.assertEqual(sum(isinstance(outcome, provenance.ProvenanceError) for outcome in outcomes), 1)
            restarted = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            with self.assertRaisesRegex(provenance.ProvenanceError, "replay"):
                restarted.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)

    def test_replay_journal_interrupted_creation_preserves_other_writer_temp_and_propagates_fsync_failure(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="creation-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            foreign_temp = root / ".authorization-reservation-foreign.tmp"
            foreign_temp.write_bytes(b"foreign-writer")
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
            with patch.object(provenance.os, "link", side_effect=OSError("simulated interrupted creation")), self.assertRaisesRegex(provenance.ProvenanceError, "publication"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            self.assertTrue(foreign_temp.exists())
            self.assertFalse(any(path.suffix == ".json" for path in root.iterdir()))
            with patch.object(provenance, "_fsync_directory", side_effect=provenance.ProvenanceError("simulated fsync failure")), self.assertRaisesRegex(provenance.ProvenanceError, "fsync"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)

    def test_identical_reservation_retry_reestablishes_durability_after_initial_fsync_failure_and_restart(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="durability-retry-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            now = datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc)
            with patch.object(provenance, "_fsync_directory", side_effect=provenance.ProvenanceError("durability unavailable")), self.assertRaisesRegex(provenance.ProvenanceError, "durability"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            with patch.object(provenance, "_fsync_directory", side_effect=provenance.ProvenanceError("durability still unavailable")), self.assertRaisesRegex(provenance.ProvenanceError, "still unavailable"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            restarted = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            with patch.object(provenance, "_fsync_directory", side_effect=provenance.ProvenanceError("durability after restart unavailable")), self.assertRaisesRegex(provenance.ProvenanceError, "after restart"):
                restarted.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)
            restarted.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=now)

    def test_replay_journal_rejects_malformed_state_and_requires_operation_context(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="malformed-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout", development_mode=(provenance.os.name == "nt"))
            path = journal._path(authorization)
            path.write_bytes(b"not-json")
            path.chmod(0o600)
            with self.assertRaisesRegex(provenance.ProvenanceError, "malformed"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            path.unlink()
            with self.assertRaisesRegex(provenance.ProvenanceError, "operation context"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))

    @unittest.skipUnless(provenance.os.name == "posix", "Linux ownership and permission regression")
    def test_replay_journal_rejects_non_private_directory(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o755)
            checkout = Path(directory) / "mutable-checkout"
            checkout.mkdir()
            with self.assertRaisesRegex(provenance.ProvenanceError, "not private"):
                provenance.AuthorizationReplayJournal(root, repository_root=checkout)

    @unittest.skipUnless(provenance.os.name == "posix", "Linux lock identity regression")
    def test_replay_journal_unsafe_lock_symlink_and_hardlink_are_untouched(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="unsafe-lock-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            target = Path(directory) / "lock-target"
            target.write_bytes(b"sentinel")
            target.chmod(0o600)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout")
            (root / ".journal.lock").symlink_to(target)
            with self.assertRaises(provenance.ProvenanceError):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertEqual(target.read_bytes(), b"sentinel")
            (root / ".journal.lock").unlink()
            os_link = provenance.os.link
            os_link(target, root / ".journal.lock")
            with self.assertRaises(provenance.ProvenanceError):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertEqual(target.read_bytes(), b"sentinel")

    @unittest.skipUnless(provenance.os.name == "posix", "Linux directory identity regression")
    def test_replay_journal_rejects_substituted_directory_without_writing_new_root(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity, authorization_id="substituted-root-1")
        with TemporaryDirectory() as directory:
            root = Path(directory) / "replay"
            root.mkdir()
            root.chmod(0o700)
            envelope, trust, _ = self._signed_envelope(Path(directory), authorization)
            journal = provenance.AuthorizationReplayJournal(root, repository_root=Path(directory) / "mutable-checkout")
            original = Path(directory) / "original-replay"
            root.rename(original)
            root.mkdir()
            root.chmod(0o700)
            with self.assertRaisesRegex(provenance.ProvenanceError, "identity changed|substituted"):
                journal.reserve(envelope, identity, authorization_allowlist(), trust, operation="forward-release", now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
            self.assertFalse(any(path.suffix == ".json" for path in root.iterdir()))
            self.assertFalse((root / ".journal.lock").exists())

    def test_production_eligibility_is_disabled_even_for_valid_forward_authorization(self) -> None:
        identity = trusted_identity()
        authorization = authorization_for(identity)
        result = provenance.evaluate_production_eligibility(authoritative_evidence_for(identity), identity, authorization, revision_allowlist=authorization_allowlist(), now=datetime(2026, 11, 25, 12, 30, tzinfo=timezone.utc))
        self.assertFalse(result.eligible)
        self.assertEqual(result.reason_code, "production-eligibility-disabled")

    def test_exact_run_attempt_api_route_is_used(self) -> None:
        response = provenance.subprocess.CompletedProcess([], 0, '{"id": 45506759751, "run_attempt": 2}', "")
        with patch.object(provenance, "run_bounded", return_value=response) as run:
            metadata = provenance.fetch_run_metadata(REPOSITORY, RUN_ID, RUN_ATTEMPT)
        self.assertEqual(metadata["run_attempt"], RUN_ATTEMPT)
        self.assertIn(f"/actions/runs/{RUN_ID}/attempts/{RUN_ATTEMPT}", run.call_args.args[0][2])

    def test_synthetic_positive_policy_fixture_is_non_authoritative(self) -> None:
        result = provenance.evaluate_synthetic_production_policy_fixture({"fixtureKind": "synthetic-production-policy", "synthetic": True})
        self.assertTrue(result.eligible)
        self.assertFalse(result.authoritative)

    def test_missing_or_conflicting_identity_is_rejected(self) -> None:
        for field in ("sourceRepositoryIdentifier", "sourceRepositoryRef", "buildSignerDigest", "runInvocationURI", "runnerEnvironment"):
            result = copy.deepcopy(verified_result())
            result["verificationResult"]["signature"]["certificate"].pop(field)
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_verified_result(result, archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=expected(), run_metadata=run_metadata())

    def test_wrong_source_signer_run_and_subject_are_rejected(self) -> None:
        mutations = (("sourceRepositoryDigest", "0" * 40), ("buildSignerDigest", "0" * 40), ("runInvocationURI", "wrong"), ("subject", "0" * 64))
        for field, value in mutations:
            result = copy.deepcopy(verified_result())
            if field == "subject":
                result["verificationResult"]["statement"]["subject"][0]["digest"]["sha256"] = value
            else:
                result["verificationResult"]["signature"]["certificate"][field] = value
            with self.subTest(field=field), self.assertRaises(provenance.ProvenanceError):
                provenance.validate_verified_result(result, archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz", archive_digest=ARCHIVE_SHA, archive_bytes=101, expected=expected(), run_metadata=run_metadata())

    def test_official_verifier_command_is_required_and_bounded(self) -> None:
        with patch.object(provenance, "run_bounded", side_effect=FileNotFoundError("gh")):
            with self.assertRaises(provenance.ProvenanceError):
                provenance.run_gh_attestation_verify(Path(__file__), bundle=None, repository=REPOSITORY, signer_workflow=SIGNER_WORKFLOW, signer_revision=SIGNER_SHA, source_ref=PR_SOURCE_REF, source_sha=SOURCE_SHA)

    def test_missing_malformed_or_ambiguous_official_result_is_rejected(self) -> None:
        for stdout in ("not-json", "[]", "[{}, {}]"):
            version = provenance.subprocess.CompletedProcess([], 0, "gh version 2.89.0 (test)\n", "")
            verification = provenance.subprocess.CompletedProcess([], 0, stdout, "")
            with self.subTest(stdout=stdout), patch.object(provenance, "run_bounded", side_effect=[version, verification]):
                with self.assertRaises(provenance.ProvenanceError):
                    provenance.run_gh_attestation_verify(Path(__file__), bundle=None, repository=REPOSITORY, signer_workflow=SIGNER_WORKFLOW, signer_revision=SIGNER_SHA, source_ref=PR_SOURCE_REF, source_sha=SOURCE_SHA)

    def test_subprocess_output_is_bounded_during_execution(self) -> None:
        command = [sys.executable, "-c", "import sys; sys.stdout.write('x' * 10000000)"]
        with self.assertRaises(provenance.ProvenanceError):
            provenance.run_bounded(command, timeout_seconds=5, max_output_bytes=1024, label="test command")

    def test_subprocess_waits_for_delayed_success_after_both_streams_close(self) -> None:
        command = [sys.executable, "-c", "import os,time; os.close(1); os.close(2); time.sleep(.1); os._exit(0)"]
        result = provenance.run_bounded(command, timeout_seconds=2, max_output_bytes=1024, label="delayed success")
        self.assertEqual(result.returncode, 0)
        self.assertFalse(any(thread.name.startswith("runtime-artifact-reader-") and thread.is_alive() for thread in provenance.threading.enumerate()))

    def test_subprocess_returns_delayed_nonzero_exit_after_both_streams_close(self) -> None:
        command = [sys.executable, "-c", "import os,time; os.close(1); os.close(2); time.sleep(.1); os._exit(7)"]
        result = provenance.run_bounded(command, timeout_seconds=2, max_output_bytes=1024, label="delayed nonzero")
        self.assertEqual(result.returncode, 7)

    def test_subprocess_timeout_kills_child_and_reader_threads(self) -> None:
        command = [sys.executable, "-c", "import os,time; os.close(1); os.close(2); time.sleep(5)"]
        with self.assertRaises(provenance.subprocess.TimeoutExpired):
            provenance.run_bounded(command, timeout_seconds=0.1, max_output_bytes=1024, label="timeout")
        self.assertFalse(any(thread.name.startswith("runtime-artifact-reader-") and thread.is_alive() for thread in provenance.threading.enumerate()))

    def test_subprocess_overflow_is_rejected_on_each_stream(self) -> None:
        for stream in ("stdout", "stderr"):
            with self.subTest(stream=stream):
                command = [sys.executable, "-c", f"import sys; sys.{stream}.write('x' * 10000000); sys.{stream}.flush()"]
                with self.assertRaises(provenance.ProvenanceError):
                    provenance.run_bounded(command, timeout_seconds=5, max_output_bytes=1024, label=f"{stream} overflow")
                self.assertFalse(any(thread.name.startswith("runtime-artifact-reader-") and thread.is_alive() for thread in provenance.threading.enumerate()))

    def test_unsupported_contract_is_rejected(self) -> None:
        result = provenance.evaluate_synthetic_production_policy_fixture({"fixtureKind": "wrong", "synthetic": True})
        self.assertFalse(result.eligible)
        self.assertEqual(result.reason_code, "invalid-synthetic-fixture")

    def test_completed_candidate_requires_exact_successful_jobs_and_steps(self) -> None:
        request = main_selection_request()
        context = provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request), now=datetime(2026, 11, 25, 20, 0, tzinfo=timezone.utc))
        self.assertFalse(context["authoritative"])
        self.assertTrue(context["independentlyCompleted"])
        failed = candidate_jobs()
        failed[1]["conclusion"] = "failure"
        with self.assertRaisesRegex(provenance.ProvenanceError, "did not succeed"):
            provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), failed, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))
        missing = candidate_jobs()
        missing[2]["steps"] = [step for step in missing[2]["steps"] if step["name"] != "Validate retrieved bytes and safely extract"]
        with self.assertRaisesRegex(provenance.ProvenanceError, "mandatory step"):
            provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), missing, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))
        unsupported_run_field = candidate_run_metadata(request)
        unsupported_run_field["completed_at"] = unsupported_run_field["updated_at"]
        with self.assertRaisesRegex(provenance.ProvenanceError, "run-level completed_at"):
            provenance.validate_completed_candidate_run(request, unsupported_run_field, candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))
        duplicate_job_id = candidate_jobs()
        duplicate_job_id[1]["id"] = duplicate_job_id[0]["id"]
        with self.assertRaisesRegex(provenance.ProvenanceError, "job ID is duplicated"):
            provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), duplicate_job_id, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))
        wrong_job_attempt = candidate_jobs()
        wrong_job_attempt[0]["run_attempt"] = RUN_ATTEMPT + 1
        with self.assertRaisesRegex(provenance.ProvenanceError, "exact run attempt"):
            provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), wrong_job_attempt, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request))

    def test_pre_change_candidate_step_profile_still_validates_and_requires_existing_evidence(self) -> None:
        request = main_selection_request()
        jobs = candidate_jobs()
        lifecycle = next(job for job in jobs if job["name"] == "Public lifecycle integration")
        lifecycle_steps = {step["name"] for step in lifecycle["steps"]}
        self.assertIn("Prepare isolated integration runner", lifecycle_steps)
        self.assertNotIn("Acquire pinned lifecycle runtime image", lifecycle_steps)
        context = provenance.validate_completed_candidate_run(
            request,
            candidate_run_metadata(request),
            jobs,
            standard_ci_metadata=standard_ci_run_metadata(request),
            standard_ci_jobs=standard_ci_jobs(request),
        )
        self.assertTrue(context["independentlyCompleted"])

        missing_required = candidate_jobs()
        missing_required[2]["steps"] = [step for step in missing_required[2]["steps"] if step["name"] != "Validate retrieved bytes and safely extract"]
        with self.assertRaisesRegex(provenance.ProvenanceError, "mandatory step"):
            provenance.validate_completed_candidate_run(
                request,
                candidate_run_metadata(request),
                missing_required,
                standard_ci_metadata=standard_ci_run_metadata(request),
                standard_ci_jobs=standard_ci_jobs(request),
            )

    def test_completed_candidate_rejects_development_lifecycle_shard_jobs(self) -> None:
        request = main_selection_request()
        lifecycle = next(job for job in candidate_jobs() if job["name"] == "Public lifecycle integration")
        renamed = [dict(job, name="Public lifecycle integration (raid-noop)") if job["name"] == lifecycle["name"] else job for job in candidate_jobs()]
        added = candidate_jobs() + [dict(lifecycle, id=999, name="Public lifecycle integration (raid-noop)")]
        for jobs in (renamed, added):
            with self.assertRaisesRegex(provenance.ProvenanceError, "unexpected or ambiguous candidate job"):
                provenance.validate_completed_candidate_run(request, candidate_run_metadata(request), jobs, standard_ci_metadata=standard_ci_run_metadata(request), standard_ci_jobs=standard_ci_jobs(request), now=datetime(2026, 11, 25, 20, 0, tzinfo=timezone.utc))

    def test_retained_verification_context_rejects_duplicate_chronology_boundary_and_workflow_drift(self) -> None:
        identity = trusted_identity()
        base, _ = provenance.independent_candidate_verification_context(
            provenance.validate_completed_candidate_run(main_selection_request(), candidate_run_metadata(), candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(), standard_ci_jobs=standard_ci_jobs()),
            identity,
        )
        cases = []

        duplicate_job_id = copy.deepcopy(base)
        duplicate_job_id["jobs"][1]["id"] = duplicate_job_id["jobs"][0]["id"]
        cases.append((duplicate_job_id, "job ID is duplicated"))

        duplicate_step = copy.deepcopy(base)
        duplicate_step["jobs"][0]["steps"][1]["name"] = duplicate_step["jobs"][0]["steps"][0]["name"]
        cases.append((duplicate_step, "step is duplicated"))

        contradictory_job_time = copy.deepcopy(base)
        contradictory_job_time["jobs"][0]["completedAt"] = "2026-11-25T19:45:15Z"
        cases.append((contradictory_job_time, "timestamp chronology is contradictory"))

        incorrect_boundary = copy.deepcopy(base)
        incorrect_boundary["run"]["jobCompletionBoundary"] = "2026-11-25T19:48:11Z"
        cases.append((incorrect_boundary, "completion boundary is not the exact maximum"))

        early_verification = copy.deepcopy(base)
        early_verification["verificationCompletedAt"] = "2026-11-25T19:48:11Z"
        cases.append((early_verification, "verification completion is before mandatory job completion"))

        contradictory_workflow = copy.deepcopy(base)
        contradictory_workflow["workflowIdentity"] = {"producerWorkflow": "wrong.yml", "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"}
        cases.append((contradictory_workflow, "workflow path is contradictory"))

        for candidate, message in cases:
            with self.subTest(message=message), self.assertRaisesRegex(provenance.ProvenanceError, message):
                provenance.validate_candidate_verification_context(candidate, identity)

        missing_owner_evidence = copy.deepcopy(base)
        missing_owner_evidence.update({
            "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "official-gh", "verifierVersion": provenance.SUPPORTED_GH_VERSION, "subjectDigest": identity.archive_sha256},
            "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True},
            "verificationCompletedAt": "2026-11-25T19:50:00Z",
        })
        with TemporaryDirectory() as directory:
            context_path = Path(directory) / "independent-verification-context.json"
            context_path.write_bytes(provenance._canonical_json(missing_owner_evidence) + b"\n")
            with self.assertRaisesRegex(provenance.ProvenanceError, "missing or unexpected evidence"):
                provenance.load_owner_approval_context(context_path, identity)

    def test_exact_attempt_job_pagination_is_bounded_and_complete(self) -> None:
        responses = [{"total_count": len(candidate_jobs()), "jobs": candidate_jobs()[:5]}, {"total_count": len(candidate_jobs()), "jobs": candidate_jobs()[5:]}]
        with patch.object(provenance, "_run_gh_api_json", side_effect=responses) as api:
            jobs = provenance.fetch_exact_run_attempt_jobs(REPOSITORY, RUN_ID, RUN_ATTEMPT)
        self.assertEqual(len(jobs), len(candidate_jobs()))
        self.assertIn("/attempts/2/jobs?per_page=100&page=1", api.call_args_list[0].args[0])
        with patch.object(provenance, "_run_gh_api_json", return_value={"total_count": 257, "jobs": []}), self.assertRaisesRegex(provenance.ProvenanceError, "unbounded"):
            provenance.fetch_exact_run_attempt_jobs(REPOSITORY, RUN_ID, RUN_ATTEMPT)

    def test_owner_candidate_authorization_is_separate_from_selection_context(self) -> None:
        identity = trusted_identity()
        context, context_digest = provenance.independent_candidate_verification_context(
            provenance.validate_completed_candidate_run(main_selection_request(), candidate_run_metadata(), candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(), standard_ci_jobs=standard_ci_jobs()), identity
        )
        record = provenance.prepare_owner_authorization_record(identity, authorization_id="candidate-auth", issued_at="2026-11-25T20:00:00Z", expires_at="2026-11-26T20:00:00Z", signing_key_id="owner-key", verification_context_sha256=context_digest, delivery_destination="/srv/candidate", verification_completed_at="2026-11-25T19:48:13Z")
        self.assertEqual(record["authorization"]["context"], provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT)
        self.assertEqual(record["release"]["authorization_context"], provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT)
        self.assertEqual(hashlib.sha256(provenance._canonical_json(context) + b"\n").hexdigest(), context_digest)
        with self.assertRaises(provenance.ProvenanceError):
            provenance.prepare_owner_authorization_record(identity, authorization_id="candidate-auth", issued_at="2026-11-25T20:00:00Z", expires_at="2026-11-26T20:00:00Z", signing_key_id="owner-key", delivery_destination="/srv/candidate", verification_completed_at="2026-11-25T19:48:13Z")

    @unittest.skipUnless(shutil.which("openssl"), "OpenSSL Ed25519 regression requires OpenSSL")
    def test_cli_prepare_openssl_sign_assemble_and_verify_binds_exact_record_bytes(self) -> None:
        identity = trusted_identity()
        with TemporaryDirectory() as directory_name:
            root = Path(directory_name)
            checkout = root / "checkout"
            custody = root / "custody"
            checkout.mkdir(mode=0o700)
            custody.mkdir(mode=0o700)
            identity_path = checkout / "candidate-identity.json"
            identity_path.write_bytes(provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n")
            record_path = custody / "authorization-record.json"
            context_path = custody / "independent-verification-context.json"
            signature_path = custody / "authorization-record.sig"
            envelope_path = custody / "authorization-envelope.json"
            private_key = custody / "owner-private.pem"
            public_key = custody / "owner-public.pem"
            der_key = custody / "owner-public.der"
            allowlist_path = custody / "revision-allowlist.json"
            allowlist_path.write_bytes(provenance._canonical_json({"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": [identity.producer_revision], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": [identity.signer_revision]}) + b"\n")
            context, _ = provenance.independent_candidate_verification_context(provenance.validate_completed_candidate_run(main_selection_request(), candidate_run_metadata(), candidate_jobs(), standard_ci_metadata=standard_ci_run_metadata(), standard_ci_jobs=standard_ci_jobs()), identity)
            context.update({"attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "official-gh", "verifierVersion": provenance.SUPPORTED_GH_VERSION, "subjectDigest": identity.archive_sha256}, "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True}, "workflowIdentity": {"producerWorkflow": identity.producer_workflow, "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"}, "verificationCompletedAt": "2026-11-25T19:50:00Z"})
            context_path.write_bytes(provenance._canonical_json(context) + b"\n")
            now = datetime.now(timezone.utc).replace(microsecond=0)
            issued = now - timedelta(minutes=1)
            expires = issued + timedelta(hours=24)
            base = [sys.executable, str(SCRIPT), "--authorization-identity", str(identity_path), "--authorization-id", "cli-auth-1", "--authorization-issued-at", issued.isoformat().replace("+00:00", "Z"), "--authorization-expires-at", expires.isoformat().replace("+00:00", "Z"), "--authorization-key-id", "owner-key", "--authorization-verification-context", str(context_path), "--authorization-destination", "/srv/candidate"]
            prepared = subprocess.run([*base, "--prepare-authorization", "--authorization-output", str(record_path)], check=False, capture_output=True, text=True)
            self.assertEqual(prepared.returncode, 0, prepared.stderr or prepared.stdout)
            record_bytes = record_path.read_bytes()
            self.assertEqual(record_bytes, provenance._canonical_json(json.loads(record_bytes)))
            self.assertFalse(record_bytes.endswith(b"\n"))
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
            public_key.chmod(0o600)
            subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_key)], check=True, capture_output=True)
            fingerprint = hashlib.sha256(der_key.read_bytes()).hexdigest()
            assembled = subprocess.run([sys.executable, str(SCRIPT), "--assemble-authorization", "--authorization-record", str(record_path), "--authorization-signature", str(signature_path), "--authorization-output", str(envelope_path), "--authorization-identity", str(identity_path), "--authorization-public-key", str(public_key), "--authorization-repository-root", str(checkout), "--authorization-key-id", "owner-key", "--authorization-key-fingerprint", fingerprint, "--authorization-allowlist", str(allowlist_path)], check=False, capture_output=True, text=True)
            self.assertEqual(assembled.returncode, 0, assembled.stderr or assembled.stdout)
            self.assertTrue(envelope_path.read_bytes().endswith(b"\n"))
            envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
            self.assertEqual(envelope["record"]["authorization"]["verification_context_sha256"], hashlib.sha256(context_path.read_bytes()).hexdigest())
            self.assertEqual(envelope["record"]["authorization"]["destination"], "/srv/candidate")


if __name__ == "__main__":
    unittest.main()
