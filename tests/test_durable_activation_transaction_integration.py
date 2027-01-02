from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from dataclasses import replace
import hashlib
import importlib.util
from io import BytesIO
import json
import os
import re
from collections.abc import Callable
from pathlib import Path
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import time
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


import deploy_prod
import durable_artifact_retention as retention
import runtime_artifact_provenance as provenance
import immutable_runtime_preparation as preparation
import durable_activation_transaction as activation
import immutable_runtime_lifecycle as lifecycle
import production_wrapper_immutable_runtime as production_wrapper
import migration_compatibility as migrations
import verify_fresh_bootstrap as bootstrap

# The incumbent release that preceded the #2216 sequence: its schema, and the first migration it lacks.
PARTIAL_INCUMBENT_SCHEMA = "08e8c0c87687255e5ca7fa7bd95db719090d921e"
NORMALIZE, REPAIR, ROSTER_WEIGHT = bootstrap.SEQUENCE


_DELIVERY_SPEC = importlib.util.spec_from_file_location("activation_integration_delivery_tests", ROOT / "tests" / "test_trusted_ssh_artifact_delivery.py")
assert _DELIVERY_SPEC and _DELIVERY_SPEC.loader
DELIVERY_TESTS = importlib.util.module_from_spec(_DELIVERY_SPEC)
sys.modules[_DELIVERY_SPEC.name] = DELIVERY_TESTS
_DELIVERY_SPEC.loader.exec_module(DELIVERY_TESTS)


def _stamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _retained_context_with_standard_ci(identity: provenance.TrustedReleaseIdentity, archive_validation: dict[str, object], completed_at: datetime) -> dict[str, object]:
    """Retained evidence in the current profile, which a production activation request requires."""
    context = DELIVERY_TESTS.retained_candidate_context(identity, archive_validation, completed_at)
    run = context["run"]
    started, finished = run["startedAt"], run["jobCompletionBoundary"]
    result = lambda name, conclusion="success": {"name": name, "status": "completed", "conclusion": conclusion}
    candidate_jobs = [
        {"id": index, "runId": identity.run_id, "runAttempt": identity.run_attempt, "headSha": identity.source_sha, "name": name, "status": "completed", "conclusion": "success", "startedAt": started, "completedAt": finished,
         "steps": [result(step) for step in sorted(steps)] + [result(step, "skipped") for step in sorted(provenance.CANDIDATE_DEVELOPMENT_ONLY_SKIPPED_STEPS.get(name, set()))]}
        for index, (name, steps) in enumerate(sorted(provenance.CANDIDATE_REQUIRED_JOBS.items()), 1)
    ]
    standard_run_id = identity.run_id + 1
    metadata = {"id": standard_run_id, "run_attempt": 1, "path": provenance.STANDARD_CI_WORKFLOW, "event": provenance.RELEASE_EVENT, "status": "completed", "conclusion": "success", "head_sha": identity.source_sha, "head_branch": "main", "created_at": run["createdAt"], "run_started_at": started, "updated_at": run["updatedAt"]}
    standard_jobs = [
        {"id": index, "run_id": standard_run_id, "run_attempt": 1, "head_sha": identity.source_sha, "name": name, "status": "completed", "conclusion": "success", "started_at": started, "completed_at": finished, "steps": [result(step) for step in sorted(steps)]}
        for index, (name, steps) in enumerate(sorted(provenance.STANDARD_CI_REQUIRED_JOBS.items()), 1)
    ]
    standard_ci = provenance.validate_standard_ci_run(identity.source_sha, standard_run_id, 1, metadata, standard_jobs)
    context.update({"workflowProfile": provenance.PRODUCTION_CANDIDATE_PROFILE, "standardCi": standard_ci, "jobs": candidate_jobs})
    return context


def _write_receiver_activation_request(config: deploy_prod.DeployConfig, *, identity: provenance.TrustedReleaseIdentity, identity_digest: str, metadata_digest: str, operation_id: str, retry_key: str, binding: dict[str, object], delivery_envelope: dict[str, object], activation_envelope: dict[str, object]) -> None:
    """Publish a receiver request built and checked by the production launcher, as a deploy does."""
    context_bytes = (Path(config.receiver["publication_root"]) / f"release-{identity_digest}" / "independent-verification-context.json").read_bytes()
    standard_ci = json.loads(context_bytes)["standardCi"]
    candidate = {"identity": identity, "identityDigest": identity_digest, "contextDigest": hashlib.sha256(context_bytes).hexdigest(), "preparationMetadataSha256": metadata_digest, "standardCiRun": {"id": standard_ci["runId"], "attempt": standard_ci["runAttempt"]}, "candidateRun": {"id": identity.run_id, "attempt": identity.run_attempt}}
    request_root = Path(config.receiver["activation_request_root"])
    request_dir = request_root / operation_id
    for path in (request_root, request_dir):
        path.mkdir(mode=0o700)

    def write_private(path: Path, value: dict[str, object]) -> Path:
        path.write_bytes(provenance._canonical_json(value) + b"\n")
        path.chmod(0o600)
        return path

    delivery_path = write_private(request_root.parent / f"{operation_id}-delivery-authorization.json", delivery_envelope)
    activation_path = write_private(request_dir / "activation-authorization.json", activation_envelope)
    request = deploy_prod._build_request(config, candidate, delivery_path, activation_path, operation_id, retry_key, binding)
    deploy_prod._validate_activation_request_binding(request, candidate, operation_id, retry_key, binding, delivery_envelope=delivery_envelope, activation_envelope=activation_envelope, config=config)
    write_private(request_dir / "request.json", request)


def _sanitized_wrapper_diagnostic(stdout: str | None, stderr: str | None) -> str:
    """Keep interruption evidence bounded and free of credentials or raw paths."""
    messages: list[str] = []
    for raw in (stdout or "").splitlines() + (stderr or "").splitlines():
        line = re.sub(r"(?i)(?:postgres(?:ql)?://)\S+", "<database-url>", raw)
        line = re.sub(r"(?i)(password|token|secret|authorization|cookie)=\S+", r"\1=<redacted>", line)
        line = re.sub(r"(?:[A-Za-z]:\\|/)[^\s]+", "<path>", line)
        line = re.sub(r"\s+", " ", line).strip()
        lowered = line.lower()
        if any(marker in lowered for marker in ("result=failed", "migration", "phase", "error", "refus")):
            messages.append(line[:240])
    return " | ".join(messages[-4:]) or "no-sanitized-wrapper-diagnostic"


_FIXTURE_CONTAINER_START_TIMEOUT_SECONDS = 120
_FIXTURE_CONTAINER_START_ATTEMPTS = 2


def _fixture_runner_resources() -> str:
    """Summarize only bounded host capacity values useful after fixture startup failures."""
    try:
        memory_mb = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // (1024 * 1024)
    except (AttributeError, OSError, ValueError):
        memory_mb = -1
    try:
        free_disk_mb = shutil.disk_usage(ROOT).free // (1024 * 1024)
    except OSError:
        free_disk_mb = -1
    return f"runner_cpu_count={os.cpu_count() or -1} runner_memory_mb={memory_mb} workspace_free_disk_mb={free_disk_mb}"


def _ensure_fixture_docker_ready() -> str:
    """Require a responsive Docker daemon and return sanitized readiness/resource facts."""
    try:
        result = subprocess.run(
            ["docker", "info", "--format", "{{.ServerVersion}}|{{.NCPU}}|{{.MemTotal}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        reason = "timeout" if isinstance(error, subprocess.TimeoutExpired) else "unavailable"
        raise AssertionError(f"Docker daemon readiness check {reason}; {_fixture_runner_resources()}") from None
    if result.returncode != 0:
        raise AssertionError(f"Docker daemon readiness check failed (exit={result.returncode}); {_fixture_runner_resources()}")
    daemon = re.sub(r"[^A-Za-z0-9|._-]", "?", (result.stdout or "").strip())[:100] or "ready"
    return f"docker_daemon={daemon} {_fixture_runner_resources()}"


def _remove_timed_out_fixture_container(name: str, expected_labels: dict[str, str], image: str) -> str | None:
    """Inspect one exact fixture name, remove a verified partial, or return its verified full ID."""
    listed = subprocess.run(
        ["docker", "ps", "-a", "--filter", f"name=^/{name}$", "--format", "{{.ID}}|{{.Names}}"],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if listed.returncode != 0:
        raise AssertionError(f"could not safely inspect timed-out fixture container (exit={listed.returncode})")
    lines = [line for line in (listed.stdout or "").splitlines() if line]
    if any("|" not in line for line in lines):
        raise AssertionError("timed-out fixture container listing was invalid; refusing cleanup and retry")
    matches = [line.split("|", 1) for line in lines]
    matches = [parts for parts in matches if len(parts) == 2 and parts[1] == name]
    if not matches:
        return None
    if len(matches) != 1 or not matches[0][0]:
        raise AssertionError("timed-out fixture container name is ambiguous; refusing cleanup and retry")
    container_id = matches[0][0]
    inspected = subprocess.run(
        ["docker", "inspect", "--format", "{{json .}}", container_id],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if inspected.returncode != 0:
        raise AssertionError(f"could not verify timed-out fixture container ownership (exit={inspected.returncode})")
    try:
        details = json.loads(inspected.stdout)
    except (TypeError, json.JSONDecodeError):
        raise AssertionError("timed-out fixture container ownership data was invalid; refusing cleanup and retry") from None
    if not isinstance(details, dict):
        raise AssertionError("timed-out fixture container ownership data was invalid; refusing cleanup and retry")
    listed_id = matches[0][0]
    verified_id = details.get("Id")
    if (
        re.fullmatch(r"[0-9a-f]{12,64}", listed_id) is None
        or not isinstance(verified_id, str)
        or re.fullmatch(r"[0-9a-f]{64}", verified_id) is None
        or not verified_id.startswith(listed_id)
    ):
        raise AssertionError("timed-out fixture container ID did not match the exact listed container; refusing cleanup and retry")
    actual_name = str(details.get("Name", "")).lstrip("/")
    config = details.get("Config") if isinstance(details.get("Config"), dict) else {}
    actual_labels = config.get("Labels") if isinstance(config.get("Labels"), dict) else {}
    if actual_name != name or config.get("Image") != image or any(actual_labels.get(key) != value for key, value in expected_labels.items()):
        raise AssertionError("timed-out container did not match this fixture's exact name, image, and ownership labels; refusing cleanup and retry")
    state = details.get("State") if isinstance(details.get("State"), dict) else {}
    if state.get("Running") is True:
        return verified_id
    removed = subprocess.run(["docker", "rm", "-f", verified_id], capture_output=True, text=True, check=False, timeout=15)
    if removed.returncode != 0:
        raise AssertionError(f"could not remove exact timed-out fixture container (exit={removed.returncode}); refusing retry")
    return None


def _run_fixture_container_with_bounded_retry(name: str, expected_labels: dict[str, str], image: str, docker_readiness: str) -> subprocess.CompletedProcess[str]:
    """Start only the disposable legacy-incumbent fixture with one bounded timeout retry."""
    started_at = time.monotonic()
    command = ["docker", "run", "--detach", "--name", name]
    for key, value in expected_labels.items():
        command.extend(("--label", f"{key}={value}"))
    command.extend(("--entrypoint", "/bin/sh", image, "-c", "sleep 3600"))
    for attempt in range(1, _FIXTURE_CONTAINER_START_ATTEMPTS + 1):
        try:
            return subprocess.run(command, capture_output=True, text=True, check=False, timeout=_FIXTURE_CONTAINER_START_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired as error:
            try:
                running_container_id = _remove_timed_out_fixture_container(name, expected_labels, image)
            except (OSError, subprocess.TimeoutExpired, AssertionError) as inspection_error:
                elapsed = time.monotonic() - started_at
                raise AssertionError(
                    f"fixture container startup timed out on attempt {attempt}; safe inspection/cleanup failed; "
                    f"elapsed_seconds={elapsed:.1f} {docker_readiness}"
                ) from inspection_error
            if running_container_id is not None:
                return subprocess.CompletedProcess(command, 0, running_container_id + "\n", "")
            if attempt < _FIXTURE_CONTAINER_START_ATTEMPTS:
                continue
            elapsed = time.monotonic() - started_at
            raise AssertionError(
                f"fixture container startup timed out after {attempt} attempts; "
                f"elapsed_seconds={elapsed:.1f} {docker_readiness}"
            ) from error
    raise AssertionError("fixture container startup attempts exhausted")


def _start_fixture_legacy_incumbent(
    test_case: unittest.TestCase,
    name: str,
    expected_labels: dict[str, str],
    image: str,
    docker_readiness: str,
) -> subprocess.CompletedProcess[str]:
    """Run the fixture setup and preserve its post-start safety assertion outside retry handling."""
    incumbent = _run_fixture_container_with_bounded_retry(name, expected_labels, image, docker_readiness)
    test_case.assertEqual(incumbent.returncode, 0, f"{incumbent.stderr}; {docker_readiness}")
    return incumbent


def _make_application_ready_test_candidate(candidate: dict[str, object]) -> dict[str, object]:
    """Use the real health handler with test-only database and Discord dependencies."""
    identity = candidate["identity"]
    assert isinstance(identity, provenance.TrustedReleaseIdentity)
    service_zip = Path(candidate["service_zip"])
    with ZipFile(service_zip) as source_service:
        source_archive = source_service.read(identity.archive_name)
        manifest = json.loads(source_service.read(f"{identity.archive_name}.manifest.json"))
    health_runtime = (
        "const {PrismaClient}=require('@prisma/client');\n"
        "const {startHealthcheckServer}=require('./services/HealthcheckServer');\n"
        "const prisma=new PrismaClient();\n"
        "startHealthcheckServer({checkDatabase:async()=>{await prisma.$queryRaw`SELECT 1`;},"
        "isDiscordReady:()=>true});\n"
    ).encode("utf-8")
    with tarfile.open(fileobj=BytesIO(source_archive), mode="r:gz") as source_tar:
        members: list[tuple[tarfile.TarInfo, bytes | None]] = []
        for member in source_tar.getmembers():
            payload = source_tar.extractfile(member).read() if member.isfile() else None
            if member.name == "dist/ClashCookies.js":
                payload = health_runtime
                member.size = len(payload)
            member.pax_headers = {}
            members.append((member, payload))
    archive_buffer = BytesIO()
    with tarfile.open(fileobj=archive_buffer, mode="w:gz", format=tarfile.GNU_FORMAT) as output_tar:
        for member, payload in members:
            output_tar.addfile(member, BytesIO(payload) if payload is not None else None)
    archive_bytes = archive_buffer.getvalue()
    archive_digest = hashlib.sha256(archive_bytes).hexdigest()
    manifest = json.loads(json.dumps(manifest))
    manifest["artifact"].update({"archiveSha256": archive_digest, "archiveBytes": len(archive_bytes)})
    manifest["integrity"]["sha256"] = archive_digest
    manifest["measurements"].update({"archiveBytes": len(archive_bytes), "extractedFootprintBytes": sum(member.size for member, _ in members if member.isfile() and (member.name in {"package.json", "yarn.lock", "runtime-artifact-manifest.json"} or member.name.startswith(("dist/", "node_modules/", "prisma/"))))})
    updated_zip = service_zip.with_name("application-ready-test-artifact-service.zip")
    with ZipFile(updated_zip, "w") as output_service:
        output_service.writestr(identity.archive_name, archive_bytes)
        output_service.writestr(f"{identity.archive_name}.sha256", f"{archive_digest}  {identity.archive_name}\n")
        output_service.writestr(f"{identity.archive_name}.manifest.json", json.dumps(manifest, ensure_ascii=True, sort_keys=True, separators=(",", ":")))
    updated_identity = replace(identity, archive_sha256=archive_digest, archive_bytes=len(archive_bytes), artifact_service_zip_sha256=hashlib.sha256(updated_zip.read_bytes()).hexdigest(), artifact_service_zip_bytes=updated_zip.stat().st_size)
    candidate.update({"identity": updated_identity, "service_zip": updated_zip, "archive_digest": archive_digest, "archive_bytes": len(archive_bytes), "external_manifest": manifest, "context": DELIVERY_TESTS.candidate_run_metadata(updated_identity), "receiver_context": {"repository": updated_identity.repository, "workflow_name": DELIVERY_TESTS.CANDIDATE_WORKFLOW_DISPLAY_NAME, "run_id": updated_identity.run_id, "run_attempt": updated_identity.run_attempt, "event": updated_identity.event, "source_ref": updated_identity.source_ref}})
    return candidate


def _phase_selective_retention_fsync_fault(
    real_fsync_directory: Callable[..., None],
    retention_root: Path,
    state_path: Path,
    operation_id: str,
) -> tuple[Callable[..., None], dict[str, object]]:
    """Inject one directory-fsync failure only after the target phase is published."""
    observed_phases: list[str] = []
    delegated_calls: list[tuple[Path, bool]] = []
    state: dict[str, object] = {
        "fault_triggered": 0,
        "observed_phases": observed_phases,
        "delegated_calls": delegated_calls,
    }
    expected_root = retention_root.resolve()

    def phase_selective_fsync(path: Path, *, required: bool = True) -> None:
        if Path(path).resolve() == expected_root and state_path.exists():
            persisted = json.loads(state_path.read_text(encoding="utf-8"))
            operations = persisted.get("activation_operations")
            operation = operations.get(operation_id) if isinstance(operations, dict) else None
            phase = operation.get("phase") if isinstance(operation, dict) else None
            if isinstance(phase, str):
                observed_phases.append(phase)
                if phase == "authorization-consumed" and not state["fault_triggered"]:
                    state["fault_triggered"] = int(state["fault_triggered"]) + 1
                    raise retention.RetentionError("authorization-consumed rename-before-directory-fsync")
        real_fsync_directory(path, required=required)
        delegated_calls.append((Path(path), required))

    return phase_selective_fsync, state


def _sign_record(root: Path, record: dict[str, object], key_id: str, *, repository_root: Path) -> tuple[dict[str, object], provenance.AuthorizationTrustConfig]:
    private_key = root / f"{key_id}-private.pem"
    public_key = root / f"{key_id}-public.pem"
    record_path = root / f"{key_id}-record.json"
    signature_path = root / f"{key_id}-record.sig"
    der_path = root / f"{key_id}-public.der"
    if not private_key.exists():
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
        public_key.chmod(0o600)
    record_path.write_bytes(provenance._canonical_json(record))
    subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
    subprocess.run(["openssl", "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_path)], check=True, capture_output=True)
    trust = provenance.AuthorizationTrustConfig(public_key, key_id, hashlib.sha256(der_path.read_bytes()).hexdigest(), repository_root)
    return provenance.assemble_owner_authorization_envelope(record, signature_path.read_bytes(), key_id), trust


def _attestation_result(identity: provenance.TrustedReleaseIdentity, expectation: dict[str, object], verified_at: datetime) -> dict[str, object]:
    repository_uri = f"https://github.com/{identity.repository}"
    owner_uri = f"https://github.com/{identity.repository.split('/', 1)[0]}"
    workflow_uri = f"{repository_uri}/{identity.signer_workflow}"
    run_uri = f"{repository_uri}/actions/runs/{identity.run_id}/attempts/{identity.run_attempt}"
    return {"verificationResult": {
        "mediaType": "application/vnd.dev.sigstore.verificationresult+json;version=0.1",
        "statement": {
            "_type": "https://in-toto.io/Statement/v1",
            "predicateType": provenance.SLSA_PROVENANCE_V1,
            "subject": [{"name": identity.archive_name, "digest": {"sha256": identity.archive_sha256}}],
            "predicate": {
                "buildDefinition": {
                    "buildType": provenance.ACTIONS_WORKFLOW_BUILD_TYPE,
                    "externalParameters": {"workflow": {"path": identity.signer_workflow, "ref": identity.source_ref, "repository": repository_uri}},
                    "internalParameters": {"github": {"event_name": identity.event, "repository_id": identity.repository_id, "repository_owner_id": identity.repository_owner_id, "runner_environment": provenance.GITHUB_HOSTED_RUNNER}},
                    "resolvedDependencies": [{"uri": f"git+{repository_uri}@{identity.source_ref}", "digest": {"gitCommit": identity.source_sha}}],
                },
                "runDetails": {"builder": {"id": f"{workflow_uri}@{identity.source_ref}"}, "metadata": {"invocationId": run_uri}},
            },
        },
        "signature": {"certificate": {
            "certificateIssuer": "CN=sigstore-intermediate,O=sigstore.dev",
            "sourceRepositoryURI": repository_uri,
            "sourceRepositoryIdentifier": str(identity.repository_id),
            "sourceRepositoryOwnerIdentifier": str(identity.repository_owner_id),
            "sourceRepositoryOwnerURI": owner_uri,
            "sourceRepositoryRef": identity.source_ref,
            "sourceRepositoryDigest": identity.source_sha,
            "githubWorkflowTrigger": identity.event,
            "githubWorkflowSHA": identity.signer_revision,
            "githubWorkflowName": expectation["workflow_name"],
            "githubWorkflowRepository": identity.repository,
            "githubWorkflowRef": identity.source_ref,
            "buildTrigger": identity.event,
            "buildSignerURI": f"{workflow_uri}@{identity.source_ref}",
            "buildSignerDigest": identity.signer_revision,
            "buildConfigURI": f"{workflow_uri}@{identity.source_ref}",
            "buildConfigDigest": identity.signer_revision,
            "runInvocationURI": run_uri,
            "runnerEnvironment": provenance.GITHUB_HOSTED_RUNNER,
            "issuer": provenance.GITHUB_OIDC_ISSUER,
            "sourceRepositoryVisibilityAtSigning": expectation["repository_visibility"],
            "subjectAlternativeName": f"{workflow_uri}@{identity.source_ref}",
        }},
        "verifiedTimestamps": [_stamp(verified_at)],
    }, "_verifierVersion": provenance.SUPPORTED_GH_VERSION}


def _extend_test_authorization_allowlist(allowlist: provenance.AuthorizationRevisionAllowlist, identity: provenance.TrustedReleaseIdentity) -> provenance.AuthorizationRevisionAllowlist:
    """Add one explicitly intended candidate revision to shared test policy."""
    if identity.producer_workflow != allowlist.producer_workflow or identity.signer_workflow != allowlist.signer_workflow:
        raise AssertionError("test candidate workflow does not match shared authorization policy")
    extended = provenance.AuthorizationRevisionAllowlist(
        producer_workflow=allowlist.producer_workflow,
        producer_revisions=tuple(dict.fromkeys((*allowlist.producer_revisions, identity.producer_revision))),
        signer_workflow=allowlist.signer_workflow,
        signer_revisions=tuple(dict.fromkeys((*allowlist.signer_revisions, identity.signer_revision))),
    )
    provenance.validate_authorization_revision_allowlist(extended)
    return extended


def _write_test_authorization_allowlist(path: Path, allowlist: provenance.AuthorizationRevisionAllowlist) -> None:
    path.write_bytes(provenance._canonical_json({
        "producer_workflow": allowlist.producer_workflow,
        "producer_revisions": list(allowlist.producer_revisions),
        "signer_workflow": allowlist.signer_workflow,
        "signer_revisions": list(allowlist.signer_revisions),
    }) + b"\n")
    path.chmod(0o600)


def _write_test_verifier_wrapper(path: Path, fixtures: list[dict[str, object]]) -> None:
    lines = [
        "#!/bin/sh",
        "set -eu",
        'if [ "${1:-}" = version ]; then echo "gh version 2.89.0"; exit 0; fi',
        'case "${3:-}" in',
    ]
    for fixture in fixtures:
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        verifier_output = Path(fixture["verifier_output"])
        lines.append(f"  *{identity.archive_name}) printf '[%s]\\n' \"$(cat {shlex.quote(str(verifier_output))})\" ;;")
    lines.extend([
        '  *) printf \'[%s]\\n\' "$(cat "$CC_SYNTHETIC_VERIFIER_OUTPUT")" ;;',
        "esac",
        "",
    ])
    path.write_text("\n".join(lines), encoding="utf-8")
    path.chmod(0o700)


def _write_docker_fault_shim(directory: Path) -> Path:
    """Wrap the real Docker CLI so one matching command fails or kills its caller."""
    real = shutil.which("docker")
    assert real is not None
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    shim = directory / "docker"
    shim.write_text(
        f"#!{sys.executable}\n"
        "import os, signal, subprocess, sys\n"
        f"real = {real!r}\n"
        "match = os.environ.get('CC_TEST_DOCKER_FAULT_MATCH')\n"
        "marker = os.environ.get('CC_TEST_DOCKER_FAULT_MARKER')\n"
        "if match and marker and match in ' '.join(sys.argv[1:]) + ' ' and not os.path.exists(marker):\n"
        "    open(marker, 'w').close()\n"
        "    mode = os.environ['CC_TEST_DOCKER_FAULT_MODE']\n"
        "    if mode != 'error-before':\n"
        "        subprocess.run([real, *sys.argv[1:]], capture_output=True, check=True)\n"
        "    if mode == 'kill-after':\n"
        "        os.kill(os.getppid(), signal.SIGKILL)\n"
        "    sys.exit(1)\n"
        "os.execv(real, [real, *sys.argv[1:]])\n",
        encoding="utf-8",
    )
    shim.chmod(0o700)
    return shim


class PhaseSelectiveRetentionFsyncTests(unittest.TestCase):
    def test_shared_candidate_revision_allowlist_round_trips_without_docker(self) -> None:
        base = provenance.TrustedReleaseIdentity(
            repository="tonykslee/ClashCookies", repository_id=668452496, repository_owner_id=18295450,
            source_ref="refs/heads/dev", source_sha="a" * 40, event="push",
            producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW, producer_revision="b" * 40,
            signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW, signer_revision="c" * 40,
            run_id=1, run_attempt=1, artifact_id=1, artifact_name="candidate-1", artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
            artifact_service_zip_sha256="d" * 64, artifact_service_zip_bytes=1, archive_name="candidate.tar.gz", archive_sha256="e" * 64, archive_bytes=1,
            platform="linux/amd64", image="node:20-bookworm", image_digest="f" * 64, authorization_context=provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
        )
        candidate = replace(base, source_sha="1" * 40, archive_name=f"clashcookies-runtime-{'1' * 40}.tar.gz", producer_revision="1" * 40, signer_revision="2" * 40)
        initial = provenance.AuthorizationRevisionAllowlist(provenance.RELEASE_PRODUCER_WORKFLOW, (base.producer_revision,), provenance.RELEASE_SIGNER_WORKFLOW, (base.signer_revision,))
        extended = _extend_test_authorization_allowlist(initial, candidate)
        self.assertEqual(extended.producer_revisions, (base.producer_revision, candidate.producer_revision))
        self.assertEqual(extended.signer_revisions, (base.signer_revision, candidate.signer_revision))
        with TemporaryDirectory() as directory_name:
            path = Path(directory_name) / "revision-allowlist.json"
            _write_test_authorization_allowlist(path, extended)
            parsed = provenance.authorization_revision_allowlist_from_json(json.loads(path.read_text(encoding="utf-8")))
            self.assertEqual(parsed, extended)
            if shutil.which("sh") is not None:
                base_output = Path(directory_name) / "base-verifier.json"
                candidate_output = Path(directory_name) / "candidate-verifier.json"
                base_output.write_text("base-attestation", encoding="utf-8")
                candidate_output.write_text("candidate-attestation", encoding="utf-8")
                wrapper = Path(directory_name) / "gh-wrapper"
                _write_test_verifier_wrapper(wrapper, [{"identity": base, "verifier_output": base_output}, {"identity": candidate, "verifier_output": candidate_output}])
                environment = dict(os.environ)
                environment["CC_SYNTHETIC_VERIFIER_OUTPUT"] = str(base_output)
                for identity, expected in ((base, "base-attestation"), (candidate, "candidate-attestation")):
                    result = subprocess.run(["sh", str(wrapper), "attestation", "verify", f"/tmp/{identity.archive_name}"], capture_output=True, text=True, check=True, env=environment)
                    self.assertEqual(result.stdout, f"[{expected}]\n")


    def test_phase_selective_retention_fsync_fault_only_interrupts_target_phase(self) -> None:
        with TemporaryDirectory() as directory_name:
            retention_root = Path(directory_name) / "publication"
            retention_root.mkdir()
            other_root = Path(directory_name) / "other"
            other_root.mkdir()
            state_path = retention_root / retention.STATE_FILENAME
            operation_id = "phase-selective-test"
            state_path.write_text(json.dumps({"activation_operations": {operation_id: {"phase": "authorization-consumption-pending"}}}), encoding="utf-8")

            def real_fsync_directory(path: Path, *, required: bool = True) -> None:
                return None

            fault, state = _phase_selective_retention_fsync_fault(real_fsync_directory, retention_root, state_path, operation_id)
            fault(retention_root, required=True)
            fault(other_root, required=True)
            self.assertEqual(state["fault_triggered"], 0)
            self.assertEqual(state["observed_phases"], ["authorization-consumption-pending"])
            self.assertEqual(len(state["delegated_calls"]), 2)

            state_path.write_text(json.dumps({"activation_operations": {"other-operation": {"phase": "authorization-consumed"}}}), encoding="utf-8")
            fault(retention_root, required=True)
            self.assertEqual(state["fault_triggered"], 0)
            self.assertEqual(len(state["delegated_calls"]), 3)

            state_path.write_text(json.dumps({"activation_operations": {operation_id: {"phase": "authorization-consumed"}}}), encoding="utf-8")
            with self.assertRaisesRegex(retention.RetentionError, "^authorization-consumed rename-before-directory-fsync$"):
                fault(retention_root, required=True)
            self.assertEqual(state["fault_triggered"], 1)
            self.assertEqual(len(state["delegated_calls"]), 3)

            # The callback is one-shot; subsequent calls still delegate and do
            # not create a second simulated interruption.
            fault(retention_root, required=True)
            self.assertEqual(state["fault_triggered"], 1)
            self.assertEqual(len(state["delegated_calls"]), 4)


def _prune_historical_migration_directories(migrations_root: Path, cutoff: str) -> list[str]:
    """Remove only migration directories at/after the supported cutoff."""
    removed: list[str] = []
    for entry in sorted(migrations_root.iterdir(), key=lambda item: item.name):
        if entry.is_dir() and not entry.is_symlink() and entry.name >= cutoff:
            shutil.rmtree(entry)
            removed.append(entry.name)
    return removed


class MigrationFixturePreparationTests(unittest.TestCase):
    def test_historical_pruning_preserves_migration_lock_and_only_removes_directories(self) -> None:
        with TemporaryDirectory() as directory_name:
            migrations_root = Path(directory_name) / "prisma" / "migrations"
            migrations_root.mkdir(parents=True)
            (migrations_root / "migration_lock.toml").write_text('provider = "postgresql"\n', encoding="utf-8")
            (migrations_root / "20261115120000_supported_baseline").mkdir()
            (migrations_root / "20261121120000_add_heatmapref_bucket_targets").mkdir()
            removed = _prune_historical_migration_directories(migrations_root, migrations.SUPPORTED_BASELINE_FIRST_DELTA)
            self.assertEqual(removed, ["20261121120000_add_heatmapref_bucket_targets"])
            self.assertTrue((migrations_root / "migration_lock.toml").is_file())
            self.assertTrue((migrations_root / "20261115120000_supported_baseline").is_dir())


class LegacyFixtureContainerStartupTests(unittest.TestCase):
    readiness = "docker_daemon=27.0.3|4|8589934592 runner_cpu_count=4 runner_memory_mb=8192 workspace_free_disk_mb=4096"

    def test_timeout_inspects_and_removes_only_exact_owned_partial_container_then_retries(self) -> None:
        """A matching stopped partial is removed before the single setup retry."""
        name = "cc-legacy-incumbent-fixture-token"
        container_id = "a" * 64
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        inspected = {"Id": container_id, "Name": f"/{name}", "Config": {"Image": "node:test", "Labels": labels}, "State": {"Status": "created"}}
        timed_out = subprocess.TimeoutExpired(["docker", "run"], 120)
        completed = subprocess.CompletedProcess(["docker", "run"], 0, container_id + "\n", "")

        def run(command, **kwargs):
            if command[:2] == ["docker", "run"]:
                outcome = next(startup_results)
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome
            if command[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(command, 0, container_id + "|" + name + "\n", "")
            if command[:2] == ["docker", "inspect"]:
                return subprocess.CompletedProcess(command, 0, json.dumps(inspected), "")
            if command[:2] == ["docker", "rm"]:
                return subprocess.CompletedProcess(command, 0, "", "")
            self.fail(f"unexpected Docker command: {command}")

        startup_results = iter((timed_out, completed))
        with patch.object(subprocess, "run", side_effect=run) as run_mock:
            result = _run_fixture_container_with_bounded_retry(name, labels, "node:test", self.readiness)

        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), container_id)
        startup_calls = [call.args[0] for call in run_mock.call_args_list if call.args[0][:2] == ["docker", "run"]]
        cleanup_calls = [call.args[0] for call in run_mock.call_args_list if call.args[0][:2] == ["docker", "rm"]]
        self.assertEqual(len(startup_calls), 2)
        self.assertEqual(cleanup_calls, [["docker", "rm", "-f", container_id]])
        self.assertIn("com.clashcookies.fixture=fixture-token", startup_calls[0])

    def test_retry_exhaustion_stops_after_two_start_attempts(self) -> None:
        """Two startup timeouts exhaust the bounded setup retry."""
        name = "cc-legacy-incumbent-fixture-token"
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        timed_out = subprocess.TimeoutExpired(["docker", "run"], 120)

        def run(command, **kwargs):
            if command[:2] == ["docker", "run"]:
                raise timed_out
            if command[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(command, 0, "", "")
            self.fail(f"unexpected Docker command: {command}")

        with patch.object(subprocess, "run", side_effect=run) as run_mock:
            with self.assertRaisesRegex(AssertionError, "timed out after 2 attempts") as failure:
                _run_fixture_container_with_bounded_retry(name, labels, "node:test", self.readiness)

        self.assertIn("docker_daemon=27.0.3", str(failure.exception))
        self.assertEqual(sum(call.args[0][:2] == ["docker", "run"] for call in run_mock.call_args_list), 2)

    def test_foreign_partial_container_is_never_removed_or_retried(self) -> None:
        """A same-name container with different ownership labels blocks cleanup and retry."""
        name = "cc-legacy-incumbent-fixture-token"
        container_id = "b" * 64
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        foreign = {"Id": container_id, "Name": f"/{name}", "Config": {"Image": "node:test", "Labels": {**labels, "com.clashcookies.runtime": "unrelated"}}, "State": {"Status": "created"}}
        timed_out = subprocess.TimeoutExpired(["docker", "run"], 120)

        def run(command, **kwargs):
            if command[:2] == ["docker", "run"]:
                raise timed_out
            if command[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(command, 0, container_id + "|" + name + "\n", "")
            if command[:2] == ["docker", "inspect"]:
                return subprocess.CompletedProcess(command, 0, json.dumps(foreign), "")
            self.fail(f"unexpected Docker command: {command}")

        with patch.object(subprocess, "run", side_effect=run) as run_mock:
            with self.assertRaisesRegex(AssertionError, "safe inspection/cleanup failed"):
                _run_fixture_container_with_bounded_retry(name, labels, "node:test", self.readiness)

        self.assertEqual(sum(call.args[0][:2] == ["docker", "run"] for call in run_mock.call_args_list), 1)
        self.assertFalse(any(call.args[0][:2] == ["docker", "rm"] for call in run_mock.call_args_list))

    def test_fixture_safety_assertion_failure_is_not_retried(self) -> None:
        """The fixture's real post-start safety assertion propagates after one Docker run."""
        name = "cc-legacy-incumbent-fixture-token"
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        failure = subprocess.CompletedProcess(["docker", "run"], 1, "", "safety assertion fixture failure")
        with patch.object(subprocess, "run", return_value=failure) as run_mock:
            with self.assertRaisesRegex(AssertionError, "1 != 0"):
                _start_fixture_legacy_incumbent(self, name, labels, "node:test", self.readiness)

        run_mock.assert_called_once()

    def test_timeout_recovers_already_running_fixture_using_verified_full_id(self) -> None:
        """A timed-out but running fixture is returned by immutable ID without a second lookup."""
        name = "cc-legacy-incumbent-fixture-token"
        short_id = "c" * 12
        full_id = short_id + "d" * 52
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        inspected = {"Id": full_id, "Name": f"/{name}", "Config": {"Image": "node:test", "Labels": labels}, "State": {"Running": True}}

        def run(command, **kwargs):
            if command[:2] == ["docker", "run"]:
                raise subprocess.TimeoutExpired(command, 120)
            if command[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(command, 0, short_id + "|" + name + "\n", "")
            if command[:2] == ["docker", "inspect"]:
                self.assertEqual(command[-1], short_id)
                return subprocess.CompletedProcess(command, 0, json.dumps(inspected), "")
            self.fail(f"unexpected Docker command: {command}")

        with patch.object(subprocess, "run", side_effect=run) as run_mock:
            result = _run_fixture_container_with_bounded_retry(name, labels, "node:test", self.readiness)

        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), full_id)
        self.assertEqual(sum(call.args[0][:2] == ["docker", "run"] for call in run_mock.call_args_list), 1)
        inspect_calls = [call.args[0] for call in run_mock.call_args_list if call.args[0][:2] == ["docker", "inspect"]]
        self.assertEqual(inspect_calls, [["docker", "inspect", "--format", "{{json .}}", short_id]])
        self.assertFalse(any(call.args[0][:2] == ["docker", "rm"] for call in run_mock.call_args_list))

    def test_inspect_full_id_must_match_listed_container_prefix(self) -> None:
        """A same-name inspect result with a different ID is never treated as fixture-owned."""
        name = "cc-legacy-incumbent-fixture-token"
        listed_id = "e" * 12
        labels = {"com.clashcookies.runtime": "legacy", "com.clashcookies.release": "legacy-runtime-baseline", "com.clashcookies.fixture": "fixture-token"}
        inspected = {"Id": "f" * 64, "Name": f"/{name}", "Config": {"Image": "node:test", "Labels": labels}, "State": {"Status": "created"}}

        def run(command, **kwargs):
            if command[:2] == ["docker", "run"]:
                raise subprocess.TimeoutExpired(command, 120)
            if command[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(command, 0, listed_id + "|" + name + "\n", "")
            if command[:2] == ["docker", "inspect"]:
                return subprocess.CompletedProcess(command, 0, json.dumps(inspected), "")
            self.fail(f"unexpected Docker command: {command}")

        with patch.object(subprocess, "run", side_effect=run) as run_mock:
            with self.assertRaisesRegex(AssertionError, "safe inspection/cleanup failed") as failure:
                _run_fixture_container_with_bounded_retry(name, labels, "node:test", self.readiness)

        self.assertRegex(str(failure.exception.__cause__), "ID did not match")
        self.assertEqual(sum(call.args[0][:2] == ["docker", "run"] for call in run_mock.call_args_list), 1)
        self.assertFalse(any(call.args[0][:2] == ["docker", "rm"] for call in run_mock.call_args_list))

    def test_docker_readiness_reports_bounded_runner_resources(self) -> None:
        """Successful daemon readiness includes bounded capacity facts."""
        ready = subprocess.CompletedProcess(["docker", "info"], 0, "27.0.3|4|8589934592\n", "")
        with patch.object(subprocess, "run", return_value=ready) as run_mock:
            summary = _ensure_fixture_docker_ready()

        self.assertIn("docker_daemon=27.0.3|4|8589934592", summary)
        self.assertIn("runner_cpu_count=", summary)
        self.assertIn("workspace_free_disk_mb=", summary)
        run_mock.assert_called_once()

    def test_docker_readiness_failure_does_not_expose_raw_stderr(self) -> None:
        """Daemon errors report status without forwarding potentially sensitive stderr."""
        failed = subprocess.CompletedProcess(["docker", "info"], 1, "", "private path /home/runner/private or credential detail")
        with patch.object(subprocess, "run", return_value=failed):
            with self.assertRaisesRegex(AssertionError, "Docker daemon readiness check failed") as error:
                _ensure_fixture_docker_ready()

        self.assertNotIn("private path", str(error.exception))


class DurableActivationIntegrationTests(unittest.TestCase):
    """Real coordinator integration; Linux CI is authoritative.

    Ed25519 authorization, replay journals, retained archives, preparation
    material, retention publication, locks, and process boundaries are real.
    The GitHub attestation verifier is intentionally a synthetic seam here;
    the separate runtime-artifact workflow remains the evidence for genuine
    GitHub-native attestation verification.
    """

    @classmethod
    def setUpClass(cls) -> None:
        if os.name != "posix" or os.environ.get("CC_REAL_RECEIVER") != "1":
            raise unittest.SkipTest("real activation integration requires the mandatory Linux 3b/3c fixture")
        if shutil.which("openssl") is None:
            raise unittest.SkipTest("OpenSSL Ed25519 is required")

    def _fixture(self, root: Path, *, candidate_nonce: str = "default", legacy_baseline: dict[str, object] | None = None, historical_legacy: bool = False, historical_raid_incumbent: bool = False, standard_ci: bool = False, partial_incumbent: bool = False, automatic_migration_baseline: bool = False) -> dict[str, object]:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        checkout = root / "checkout"
        publication = root / "publication"
        prepared = root / "prepared"
        receiving = root / "receiving"
        delivery_journal_root = root / "delivery-journal"
        activation_journal_root = root / "activation-journal"
        custody = root / "custody"
        legacy_root = root / "legacy-runtime"
        for path in (checkout, publication, prepared, receiving, delivery_journal_root, activation_journal_root, custody, legacy_root):
            path.mkdir(mode=0o700)
        source_zip = Path(os.environ["CC_RECEIVER_SERVICE_ZIP"])
        source_identity = provenance.TrustedReleaseIdentity(**json.loads(Path(os.environ["CC_RECEIVER_EXPECTED_IDENTITY"]).read_text(encoding="utf-8")))
        candidate_source = root / "candidate-source"
        candidate_source.mkdir(mode=0o700)
        candidate = _make_application_ready_test_candidate(DELIVERY_TESTS.build_candidate_validator_fixture(candidate_source, source_zip, source_identity, candidate_nonce=candidate_nonce))
        identity = candidate["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        candidate["service_zip"].chmod(0o600)
        validation_workspace = root / "archive-validation"
        validation_workspace.mkdir(mode=0o700)
        archive_validation = provenance.validate_candidate_archive_contents(candidate["service_zip"], identity, candidate["context"], workspace=validation_workspace)
        now = datetime.now(timezone.utc).replace(microsecond=0)
        build_context = _retained_context_with_standard_ci if standard_ci else DELIVERY_TESTS.retained_candidate_context
        context, context_digest = provenance.independent_candidate_verification_context(build_context(identity, archive_validation, now - timedelta(minutes=5)), identity)
        context_path = custody / "independent-verification-context.json"
        context_path.write_bytes(provenance._canonical_json(context) + b"\n")
        context_path.chmod(0o600)

        trusted_root = custody / "trusted-root.jsonl"
        trusted_root.write_text("integration trusted root\n", encoding="utf-8")
        trusted_root.chmod(0o600)
        trusted_root_digest, trusted_root_bytes = provenance._sha256_file(trusted_root, provenance.MAX_BUNDLE_BYTES, "integration trusted root")
        expectation = {
            "contract": "clashcookies.retained-verification-expectation", "version": 1,
            "identity_sha256": retention.identity_digest(identity.__dict__), "repository": identity.repository,
            "repository_id": str(identity.repository_id), "repository_owner_id": str(identity.repository_owner_id),
            "source_ref": identity.source_ref, "source_sha": identity.source_sha, "event": identity.event,
            "producer_workflow": identity.producer_workflow, "producer_revision": identity.producer_revision,
            "signer_workflow": identity.signer_workflow, "signer_revision": identity.signer_revision,
            "workflow_name": DELIVERY_TESTS.CANDIDATE_WORKFLOW_DISPLAY_NAME, "repository_visibility": "public",
            "run_id": identity.run_id, "run_attempt": identity.run_attempt, "artifact_class": identity.artifact_class,
            "platform": identity.platform, "image": identity.image, "image_digest": identity.image_digest,
            "archive_name": identity.archive_name, "archive_sha256": identity.archive_sha256, "archive_bytes": identity.archive_bytes,
            "trusted_root_sha256": trusted_root_digest, "trusted_root_bytes": trusted_root_bytes,
            "trusted_root_version": trusted_root_digest[:16], "verifier_version": provenance.SUPPORTED_GH_VERSION,
        }
        verifier_output = _attestation_result(identity, expectation, now)
        authenticated = provenance.validate_verified_result(verifier_output, archive_name=identity.archive_name, archive_digest=identity.archive_sha256, archive_bytes=identity.archive_bytes, expected=expectation, run_metadata=None, require_run_metadata=False)
        verifier_output_path = custody / "verifier-output.json"
        verifier_output_path.write_bytes(provenance._canonical_json(verifier_output) + b"\n")
        gh_wrapper = custody / "gh-integration-wrapper"
        gh_wrapper.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = version ]; then echo "gh version 2.89.0"; '
            'else printf "[%s]\\n" "$(cat "$CC_SYNTHETIC_VERIFIER_OUTPUT")"; fi\n',
            encoding="utf-8",
        )
        gh_wrapper.chmod(0o700)

        allowlist_path = custody / "revision-allowlist.json"
        allowlist = provenance.AuthorizationRevisionAllowlist(identity.producer_workflow, (identity.producer_revision,), identity.signer_workflow, (identity.signer_revision,))
        _write_test_authorization_allowlist(allowlist_path, allowlist)
        delivery_record = provenance.prepare_owner_authorization_record(identity, authorization_id="integration-delivery", issued_at=_stamp(now - timedelta(minutes=4)), expires_at=_stamp(now + timedelta(hours=23, minutes=56)), signing_key_id="integration-key", verification_context_sha256=context_digest, delivery_destination=str(publication), verification_completed_at=context["verificationCompletedAt"])
        delivery_envelope, trust = _sign_record(custody, delivery_record, "integration-key", repository_root=checkout)
        policy_path = custody / "receiver-authorization-policy.json"
        policy_path.write_bytes(provenance._canonical_json({
            "contract": "clashcookies.receiver-authorization-policy", "version": 1,
            "repository": identity.repository, "destination": str(publication),
            "artifact_class": identity.artifact_class,
            "authorization_context": provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
            "public_key_path": str(trust.public_key_path), "key_id": trust.expected_key_id,
            "key_fingerprint": trust.expected_public_key_sha256,
            "allowlist_path": str(allowlist_path), "journal_path": str(delivery_journal_root),
        }) + b"\n")
        policy_path.chmod(0o600)
        delivery_journal = provenance.AuthorizationReplayJournal(delivery_journal_root, repository_root=checkout)
        bundle = custody / "attestation-bundle.json"
        bundle.write_text("{\"integration\":true}\n", encoding="utf-8")
        bundle.chmod(0o600)
        DELIVERY_TESTS.delivery.publish_synthetic_authorized_delivery_for_test(service_zip=candidate["service_zip"], expected_identity=identity, authorization_envelope=delivery_envelope, trust=trust, revision_allowlist=allowlist, journal=delivery_journal, repository_root=checkout, receiving_root=receiving, publication_root=publication, now=now, attestation_bundle=bundle, candidate_verification_context=context_path, verification_expectation=expectation, verification_receipt=authenticated.diagnostic_json(), trusted_root=trusted_root, trusted_root_expected=(trusted_root_digest, trusted_root_bytes))

        store = retention.RetentionStore(publication, repository_root=checkout, require_durable=True)
        prepared_candidate = prepared / f"candidate-{retention.identity_digest(identity.__dict__)}"
        prepared_candidate.mkdir(mode=0o700)
        shutil.copytree(validation_workspace / "extracted-runtime", prepared_candidate / "runtime", symlinks=True)
        fixture_token = secrets.token_hex(8)
        lifecycle_container_name = f"cc-public-lifecycle-{fixture_token}"
        lifecycle_network = os.environ.get("CC_PREPARED_CANDIDATE_DOCKER_NETWORK", "bridge")
        database_url = os.environ.get("CC_PREPARED_CANDIDATE_DATABASE_URL", "").strip()
        self.assertTrue(database_url, "mandatory application-readiness fixture requires disposable PostgreSQL")
        # Keep the disposable test binding outside the prepared runtime.  The
        # lifecycle's production safety check rejects configuration files under
        # the prepared tree, and this file is never part of the artifact.
        self.assertNotIn("\n", database_url)
        self.assertNotIn("\r", database_url)
        runtime_env = root / "application-runtime.env"
        runtime_env.write_text(f"DATABASE_URL={database_url}\n", encoding="utf-8")
        runtime_env.chmod(0o600)
        if legacy_baseline is None:
            legacy_runtime = legacy_root / "runtime"
            shutil.copytree(validation_workspace / "extracted-runtime", legacy_runtime, symlinks=True)
            if historical_legacy:
                historical_schema = subprocess.run(["git", "show", "14a4f1b88c60ba657f4e5e0202c3d8c8b5591e09^:prisma/schema.prisma"], cwd=ROOT, capture_output=True, text=True, check=True, timeout=30).stdout
                (legacy_runtime / "prisma" / "schema.prisma").write_text(historical_schema, encoding="utf-8")
                migrations_root = legacy_runtime / "prisma" / "migrations"
                _prune_historical_migration_directories(migrations_root, migrations.SUPPORTED_BASELINE_FIRST_DELTA)
            if automatic_migration_baseline:
                # The incumbent is the exact pre-release dev schema. Remove
                # the migrations introduced after that incumbent, but keep
                # migrations already present there (including the CWL delta).
                target_migration = "20261228020000_add_developer_api_access"
                feature_migration = "20261228030000_release_note_verified_activation_intake"
                collections_migration = "20261228040000_add_layout_collections"
                admin_migration = "20261228050000_add_layout_admin"
                alerts_migration = "20261228070000_add_layout_alert_defaults"
                weight_mode_migration = "20261228090000_persist_weight_measurement_mode"
                guild_setup_migration = "20261229000000_add_guild_setup"
                platform_policy_migration = "20261229120000_add_platform_policy"
                member_ties_migration = "20261229220000_add_blacklist_member_ties"
                policy_guild_migration = "20261230010000_add_platform_policy_guild"
                linked_health_migration = "20261230020000_add_linked_clan_health"
                war_stars_migration = "20270101220000_add_war_star_standings"
                roster_weight_migration = "20270101230000_add_roster_top_weight_display"
                deferment_date_migration = "20270102040000_add_deferment_weight_entered_at"
                roster_continuation_migration = "20270102050000_add_roster_continuation_message_ids"
                migrations_root = legacy_runtime / "prisma" / "migrations"
                self.assertTrue((migrations_root / target_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / feature_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / weight_mode_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / platform_policy_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / guild_setup_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / member_ties_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / policy_guild_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / linked_health_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / war_stars_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / roster_weight_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / deferment_date_migration / "migration.sql").is_file())
                self.assertTrue((migrations_root / roster_continuation_migration / "migration.sql").is_file())
                shutil.rmtree(migrations_root / target_migration)
                shutil.rmtree(migrations_root / feature_migration)
                shutil.rmtree(migrations_root / collections_migration)
                shutil.rmtree(migrations_root / admin_migration)
                shutil.rmtree(migrations_root / alerts_migration)
                shutil.rmtree(migrations_root / weight_mode_migration)
                shutil.rmtree(migrations_root / platform_policy_migration)
                shutil.rmtree(migrations_root / guild_setup_migration)
                shutil.rmtree(migrations_root / member_ties_migration)
                shutil.rmtree(migrations_root / policy_guild_migration)
                shutil.rmtree(migrations_root / linked_health_migration)
                shutil.rmtree(migrations_root / war_stars_migration)
                shutil.rmtree(migrations_root / roster_weight_migration)
                shutil.rmtree(migrations_root / deferment_date_migration)
                shutil.rmtree(migrations_root / roster_continuation_migration)
                schema_path = legacy_runtime / "prisma" / "schema.prisma"
                previous_schema = subprocess.run(["git", "show", "ff81d1a039235226baea4bc66cca14f69991053c:prisma/schema.prisma"], cwd=ROOT, capture_output=True, text=True, check=True, timeout=30).stdout
                self.assertTrue(previous_schema)
                schema_path.write_text(previous_schema, encoding="utf-8")
            if partial_incumbent:
                (legacy_runtime / "prisma" / "schema.prisma").write_bytes(subprocess.check_output(["git", "show", f"{PARTIAL_INCUMBENT_SCHEMA}:prisma/schema.prisma"], cwd=ROOT, timeout=30))
                _prune_historical_migration_directories(legacy_runtime / "prisma" / "migrations", NORMALIZE)
            if historical_raid_incumbent:
                incumbent_raid_sql = subprocess.check_output(["git", "show", "5bdba1e41a661d9166359eea7e0c8e818ed1e144:prisma/migrations/20260508110000_add_raid_intel_layout_marks/migration.sql"], cwd=ROOT, timeout=30)
                (legacy_runtime / "prisma" / "migrations" / migrations.HISTORICAL_RAID / "migration.sql").write_bytes(incumbent_raid_sql)
            legacy_integrity = preparation._integrity(legacy_runtime, maximum_bytes=preparation.MAX_LEGACY_BYTES, maximum_entries=preparation.MAX_LEGACY_ENTRIES)
            image_inspection = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", identity.image], capture_output=True, text=True, check=False, timeout=30)
            self.assertEqual(image_inspection.returncode, 0, image_inspection.stderr)
            image_observation = json.loads(image_inspection.stdout)
            docker_readiness = _ensure_fixture_docker_ready()
            custody_name = f"cc-legacy-custody-{fixture_token}"
            incumbent_name = f"cc-legacy-incumbent-{fixture_token}"
            # The first container after an image pull; a loaded runner has needed more than 30 seconds.
            legacy_anchor = subprocess.run(["docker", "create", "--name", custody_name, "--label", "com.clashcookies.runtime=legacy-custody", "--entrypoint", "/bin/sh", identity.image, "-c", "sleep 3600"], capture_output=True, text=True, check=False, timeout=120)
            self.assertEqual(legacy_anchor.returncode, 0, legacy_anchor.stderr)
            custody_id = legacy_anchor.stdout.strip()
            self.addCleanup(subprocess.run, ["docker", "rm", "-f", custody_id], capture_output=True, check=False)
            incumbent_labels = {
                "com.clashcookies.runtime": "legacy",
                "com.clashcookies.release": retention.LEGACY_BASELINE_ID,
                "com.clashcookies.fixture": fixture_token,
            }
            incumbent = _start_fixture_legacy_incumbent(self, incumbent_name, incumbent_labels, identity.image, docker_readiness)
            incumbent_id = incumbent.stdout.strip()
            self.addCleanup(subprocess.run, ["docker", "rm", "-f", incumbent_id], capture_output=True, check=False)
            legacy_identity = {"source_sha": identity.source_sha, "image": identity.image, "image_digest": identity.image_digest, "platform": identity.platform, "image_observation": {"protected_image_ref": identity.image, "image_id": image_observation["Id"], "protected_container_id": custody_id, "protected_container_name": custody_name}, "container_observation": {"container_id": incumbent_id, "container_name": incumbent_name, "image_id": image_observation["Id"]}}
        else:
            legacy_runtime = Path(legacy_baseline["legacy_runtime"])
            legacy_integrity = legacy_baseline["legacy_integrity"]
            legacy_identity = json.loads(json.dumps(legacy_baseline["legacy_identity"]))
        store.register_legacy_baseline({"contract": "clashcookies.legacy-runtime-baseline", "version": 1, "id": retention.LEGACY_BASELINE_ID, "authenticated": False, "protected": True, "status": "preserved-verified", "runtime_path": str(legacy_runtime), "integrity": legacy_integrity, "identity": legacy_identity})
        candidate_integrity = preparation._integrity(prepared_candidate / "runtime")
        metadata = {"contract": preparation.PREPARATION_CONTRACT, "version": preparation.PREPARATION_VERSION, "status": "prepared-not-activated", "candidate": {"identity_sha256": retention.identity_digest(identity.__dict__), "identity": identity.__dict__, "runtime_integrity": candidate_integrity, "runtime_layout": "runtime", "runtime_path": str(prepared_candidate / "runtime"), "image": identity.image, "image_digest": identity.image_digest, "platform": identity.platform, "archive_validation": archive_validation}, "legacy": {"status": "preserved-verified", "authenticated": False, "baseline_id": retention.LEGACY_BASELINE_ID, "runtime_layout": "legacy-runtime-baseline", "identity": legacy_identity, "integrity": legacy_integrity, "runtime_path": str(legacy_runtime)}, "retention": {"publication": str(publication / f"release-{retention.identity_digest(identity.__dict__)}"), "operation_id": f"prepare-{retention.identity_digest(identity.__dict__)}", "registered": True, "active_pointer_changed": False, "previous_pointer_changed": False}, "recovery": {"state": "none", "protected": True}, "resource_measurements": {"fixture": "real-activation-integration"}}
        metadata_path = prepared_candidate / "preparation.json"
        metadata_path.write_bytes(preparation._canonical(metadata) + b"\n")
        metadata_path.chmod(0o600)
        metadata_digest = hashlib.sha256(metadata_path.read_bytes()).hexdigest()
        identity_digest = retention.identity_digest(identity.__dict__)
        store.mark_operation(f"prepare-{identity_digest}", identity_digest, kind="immutable-runtime-preparation", phase="admission-approved")
        store.update_operation(f"prepare-{identity_digest}", phase="completed", metadata_sha256=metadata_digest)
        activation_journal = provenance.AuthorizationReplayJournal(activation_journal_root, repository_root=checkout)
        deployment_lock = root / "fb027-deploy.lock.flock"
        os.environ["DEPLOY_LOCK_FILE"] = str(deployment_lock)
        fixture = {"root": root, "checkout": checkout, "publication": publication, "prepared": prepared, "custody": custody, "trusted_root": trusted_root, "policy_path": policy_path, "allowlist_path": allowlist_path, "allowlist": allowlist, "trust": trust, "delivery_envelope": delivery_envelope, "delivery_journal": delivery_journal, "activation_journal": activation_journal, "identity": identity, "identity_digest": identity_digest, "metadata_digest": metadata_digest, "run_metadata": candidate["context"], "deployment_lock": deployment_lock, "gh_wrapper": gh_wrapper, "verifier_output": verifier_output_path, "legacy_runtime": legacy_runtime, "legacy_integrity": legacy_integrity, "legacy_identity": legacy_identity, "lifecycle_container_name": lifecycle_container_name, "lifecycle_network": lifecycle_network, "runtime_env": runtime_env, "application_readiness_simulated": True}
        fixture["_shared_allowlist_fixtures"] = [fixture]
        _write_test_verifier_wrapper(gh_wrapper, [fixture])
        return fixture

    def _activation_authorization(self, fixture: dict[str, object], operation_id: str, retry_key: str, generation: int, rollback_target: str | None, recovery_kind: str | None, scope: str, execution_mode: str = "isolated-test", migration: dict[str, object] | None = None, automatic_migration_backup: dict[str, object] | None = None, signing_key_id: str = "integration-key", age: timedelta = timedelta(0)) -> tuple[dict[str, object], provenance.IndependentReleaseAuthorization]:
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        binding = activation.activation_binding(operation_id=operation_id, retry_key=fixture.get("forward_retry_key", retry_key) if recovery_kind else retry_key, candidate_release=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], incumbent_release=fixture.get("incumbent_release"), previous_known_good_release=fixture.get("previous_known_good_release", retention.LEGACY_BASELINE_ID), rollback_target=rollback_target, expected_pointer_generation=generation, destination=str(fixture["prepared"]), recovery_kind=recovery_kind, authorization_retry_key=retry_key, execution_mode=execution_mode, migration=migration, automatic_migration_backup=automatic_migration_backup)
        now = datetime.now(timezone.utc).replace(microsecond=0) - age
        record = provenance.prepare_owner_authorization_record(identity, authorization_id=retry_key, issued_at=_stamp(now - timedelta(minutes=1)), expires_at=_stamp(now + timedelta(hours=23, minutes=59)), signing_key_id=signing_key_id, scope=scope, recovery_context=("integration-recovery" if recovery_kind else None), verification_context_sha256=activation.activation_binding_digest(binding))
        envelope, _ = _sign_record(fixture["custody"], record, signing_key_id, repository_root=fixture["checkout"])
        verified = provenance.verify_signed_authorization_record(envelope, fixture["trust"], identity, fixture["allowlist"], now=now)
        return envelope, verified

    @staticmethod
    def _install_fixture_routine_key(fixture: dict[str, object]) -> None:
        """Add a disposable routine key to this isolated receiver fixture only."""
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        now = datetime.now(timezone.utc).replace(microsecond=0)
        record = provenance.prepare_owner_authorization_record(identity, authorization_id="routine-fixture-bootstrap", issued_at=_stamp(now - timedelta(minutes=1)), expires_at=_stamp(now + timedelta(hours=23, minutes=59)), signing_key_id="integration-routine-key", scope="activation-forward", verification_context_sha256="f" * 64)
        _envelope, routine_trust = _sign_record(fixture["custody"], record, "integration-routine-key", repository_root=fixture["checkout"])
        policy_path = Path(fixture["policy_path"])
        policy = json.loads(policy_path.read_text(encoding="utf-8"))
        # The receiver admits routine-key fields only in policy version 2.
        policy["version"] = 2
        policy.update({"routine_public_key_path": str(routine_trust.public_key_path), "routine_key_id": "integration-routine-key", "routine_key_fingerprint": routine_trust.expected_public_key_sha256})
        policy_path.write_bytes(provenance._canonical_json(policy) + b"\n")
        policy_path.chmod(0o600)
        fixture["trust"] = replace(fixture["trust"], routine_public_key_path=routine_trust.public_key_path, routine_key_id="integration-routine-key", routine_public_key_sha256=routine_trust.expected_public_key_sha256)

    def _automatic_migration_receipt_fixture(self, fixture: dict[str, object], operation_id: str, migration_plan: dict[str, object], *, age: timedelta = timedelta(0)) -> tuple[dict[str, object], Path]:
        """Create a protected-file receipt fixture at the receiver's fixed-path seam."""
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        created = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(seconds=2) - age
        completed = created + timedelta(seconds=1)
        verified = completed + timedelta(seconds=1)
        backup_id = created.strftime("%Y%m%dT%H%M%S") + "000Z-integration"
        receipt_id = hashlib.sha256(f"receipt:{operation_id}".encode()).hexdigest()[:32]
        invocation_id = hashlib.sha256(f"invocation:{operation_id}".encode()).hexdigest()[:32]
        backup_sha256 = hashlib.sha256(f"backup:{operation_id}".encode()).hexdigest()
        object_key = f"clashcookies-prod/daily/{created:%Y/%m/%d}/clashcookies-prod-{backup_id}.dump.age"
        proof = {"contract": "clashcookies.automatic-migration-backup-proof", "version": 1, "target_sha": identity.source_sha, "operation_id": operation_id, "preparation_metadata_sha256": fixture["metadata_digest"], "candidate_inventory_sha256": migration_plan["candidate_inventory_sha256"], "candidate_schema_sha256": migration_plan["candidate_schema_sha256"], "database_identity_sha256": migration_plan["database_identity_sha256"], "database_observation_sha256": migration_plan["database_observation_sha256"], "receipt_id": receipt_id, "backup_id": backup_id, "invocation_id": invocation_id, "backup_sha256": backup_sha256, "bytes": 12345, "created_at": _stamp(created), "completed_at": _stamp(completed), "verified_at": _stamp(verified), "daily_object_key": object_key}
        receipt = {"contract": "clashcookies.backup-success-receipt", "version": 1, "receiptId": receipt_id, "completedAt": _stamp(completed), "backupId": backup_id, "createdAt": _stamp(created), "bytes": 12345, "sha256": backup_sha256, "databaseIdentitySha256": migration_plan["database_observation_sha256"], "invocationId": invocation_id, "objects": [{"key": object_key, "retentionClass": "daily", "bytes": 12345, "sha256": backup_sha256}]}
        receipt_path = Path(fixture["root"]) / "protected-backup-receipts" / "deploy-success.json"
        receipt_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        receipt_path.write_bytes(provenance._canonical_json(receipt) + b"\n")
        receipt_path.chmod(0o640)
        return proof, receipt_path

    def _assert_routine_migration_begin_refused(self, fixture: dict[str, object], migration_plan: dict[str, object], operation_id: str, retry_key: str, proof_to_pass: dict[str, object] | None, receipt_path: Path, *, proof_to_sign: dict[str, object] | None = None, receipt_bytes: bytes | None = None, consume_authorization: bool = False, expected_exception: type[Exception] = activation.ActivationError, expected: str) -> None:
        tx = self._transaction(fixture)
        state = tx.store.load()
        signed_proof = proof_to_sign if proof_to_sign is not None else proof_to_pass
        if proof_to_pass is not None:
            self.assertEqual(proof_to_pass.get("operation_id"), operation_id)
            self.assertEqual(proof_to_pass.get("preparation_metadata_sha256"), fixture["metadata_digest"])
        envelope, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=migration_plan, automatic_migration_backup=signed_proof, signing_key_id="integration-routine-key")
        tx.journal.reserve(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
        if consume_authorization:
            tx.journal.consume(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
        if receipt_bytes is None:
            receipt_path.unlink(missing_ok=True)
        else:
            receipt_path.write_bytes(receipt_bytes)
            receipt_path.chmod(0o640)
        with patch.object(activation, "AUTOMATIC_BACKUP_RECEIPT_PATH", receipt_path), self.assertRaisesRegex(expected_exception, expected):
            tx.begin(operation_id=operation_id, retry_key=retry_key, identity_sha256=str(fixture["identity_digest"]), preparation_metadata_sha256=str(fixture["metadata_digest"]), envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=migration_plan, automatic_migration_backup=proof_to_pass, database_observation_sha256=str(migration_plan["database_observation_sha256"]))
        self.assertNotIn(operation_id, tx.store.load()["activation_operations"])

    def _receiver_request_config(self, fixture: dict[str, object], *, port: int, request_root: Path) -> deploy_prod.DeployConfig:
        return deploy_prod.DeployConfig({"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "receiver": {"adapter_script": str(ROOT / "scripts" / "production_wrapper_immutable_runtime.py"), "receiver_python_executable": sys.executable, "activation_request_root": str(request_root), "publication_root": str(fixture["publication"]), "prepared_root": str(fixture["prepared"]), "repository_root": str(fixture["checkout"]), "trusted_root": str(fixture["trusted_root"]), "trusted_root_version": hashlib.sha256(Path(fixture["trusted_root"]).read_bytes()).hexdigest()[:16], "activation_journal": str(fixture["activation_journal"].root), "authorization_policy": str(fixture["policy_path"]), "legacy_source": str(fixture["legacy_runtime"]), "deployment_lock_file": str(fixture["deployment_lock"]), "runtime_env_file": str(fixture["runtime_env"]), "container_name": str(fixture["lifecycle_container_name"]), "network": str(fixture["lifecycle_network"]), "host_port": port, "health_path": "/healthz"}}, Path(fixture["root"]) / "unused-config.json", ROOT)

    def _run_automatic_wrapper_in_process(self, fixture: dict[str, object], *, operation_id: str, retry_key: str, port: int, binding: dict[str, object], envelope: dict[str, object], receipt_path: Path) -> int:
        """Run the real immutable receiver entrypoint with isolated fixed-receipt custody."""
        import fcntl
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        request_root = Path(fixture["root"]) / "automatic-receiver-requests"
        config = self._receiver_request_config(fixture, port=port, request_root=request_root)
        _write_receiver_activation_request(config, identity=identity, identity_digest=str(fixture["identity_digest"]), metadata_digest=str(fixture["metadata_digest"]), operation_id=operation_id, retry_key=retry_key, binding=binding, delivery_envelope=fixture["delivery_envelope"], activation_envelope=envelope)
        app_dir = Path(fixture["root"]) / "automatic-wrapper-app"
        lock_path = Path(fixture["deployment_lock"])
        lock_descriptor = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.set_inheritable(lock_descriptor, True)
            request_env = {"APP_DIR": str(app_dir), "DEPLOY_LOCK_FILE": str(lock_path), "DEPLOY_LOCK_FD": str(lock_descriptor), "DEPLOY_RUNTIME_ENV_FILE": str(fixture["runtime_env"]), "CC_IMMUTABLE_RUNTIME_ADAPTER": str(ROOT / "scripts" / "production_wrapper_immutable_runtime.py"), "CC_RECEIVER_AUTHORIZATION_POLICY": str(fixture["policy_path"]), "CC_IMMUTABLE_RUNTIME_MODE": "activate", "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": str(fixture["identity_digest"]), "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": str(fixture["metadata_digest"]), "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_RETRY_KEY": retry_key, "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": str(fixture["activation_journal"].root), "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": str(fixture["publication"]), "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": str(fixture["prepared"]), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": str(fixture["checkout"]), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": str(fixture["trusted_root"]), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": hashlib.sha256(Path(fixture["trusted_root"]).read_bytes()).hexdigest()[:16], "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(fixture["lifecycle_container_name"]), "CC_IMMUTABLE_RUNTIME_NETWORK": str(fixture["lifecycle_network"]), "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(port), "CC_IMMUTABLE_RUNTIME_REQUEST_ID": operation_id, "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": str(request_root), "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": identity.source_sha, "CC_RECEIVER_TRUSTED_ROOT": str(fixture["trusted_root"]), "CC_RECEIVER_ACTIVATION_JOURNAL": str(fixture["activation_journal"].root)}
            with patch.dict(os.environ, request_env), patch.object(activation, "AUTOMATIC_BACKUP_RECEIPT_PATH", receipt_path):
                return production_wrapper.run("activate")
        finally:
            fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
            os.close(lock_descriptor)

    def _transaction(self, fixture: dict[str, object]) -> activation.ActivationTransaction:
        os.environ["GH_ATTESTATION_CLI"] = str(fixture["gh_wrapper"])
        os.environ["CC_SYNTHETIC_VERIFIER_OUTPUT"] = str(fixture["verifier_output"])
        os.environ["DEPLOY_LOCK_FILE"] = str(fixture["deployment_lock"])
        return activation.ActivationTransaction(retention.RetentionStore(fixture["publication"], repository_root=fixture["checkout"], require_durable=True), prepared_root=fixture["prepared"], deployment_lock_file=fixture["deployment_lock"], journal=fixture["activation_journal"], delivery_journal=fixture["delivery_journal"], delivery_envelope=fixture["delivery_envelope"], trust=fixture["trust"], revision_allowlist=fixture["allowlist"], authorization_allowlist_path=fixture["allowlist_path"], trusted_root=fixture["trusted_root"], trusted_root_version=hashlib.sha256(fixture["trusted_root"].read_bytes()).hexdigest()[:16], run_metadata=fixture["run_metadata"])

    def _prepare_fixture_database(self, fixture: dict[str, object], runtime_root: Path | None = None) -> dict[str, object]:
        """Verify the prebuilt disposable schema/history baseline without replaying history."""
        root = runtime_root or Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime"
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        docker = lifecycle.DockerClient()
        _runner, inspector = migrations.docker_command_runner(docker_run=docker.run, image=identity.image, network=str(fixture["lifecycle_network"]), runtime_root=root, env_file=Path(fixture["runtime_env"]), operation_id=f"fixture-db-{fixture['identity_digest'][:12]}")
        observed = migrations.inspect_database(root, Path(fixture["runtime_env"]), inspector=inspector)
        expected = migrations.migration_inventory(root)
        try:
            migrations.validate_exact_history(list(observed.applied), expected, compatibility=observed.compatibility)
        except migrations.MigrationCompatibilityError as error:
            expected_by_name = {item["name"]: item["sha256"] for item in expected}
            observed_by_name = {item["name"]: item["checksum"] for item in observed.applied}
            missing = sorted(set(expected_by_name) - set(observed_by_name))[:5]
            unexpected = sorted(set(observed_by_name) - set(expected_by_name))[:5]
            mismatched = sorted(name for name in set(expected_by_name) & set(observed_by_name) if expected_by_name[name] != observed_by_name[name])[:5]
            self.fail(f"disposable database history differs from exact incumbent inventory (expected={len(expected)} observed={len(observed.applied)} missing={missing} unexpected={unexpected} checksum_mismatch={mismatched}): {error}")
        fixture["database_migration_result"] = {"status": "existing-schema-baseline", "observed_history_count": len(observed.applied), "database_identity_sha256": observed.identity_sha256}
        return fixture

    def _run_production_wrapper(self, fixture: dict[str, object], *, mode: str, operation_id: str, retry_key: str, port: int, envelope: dict[str, object] | None = None, wait: bool = True) -> subprocess.CompletedProcess[str] | subprocess.Popen[str]:
        app_dir = Path(fixture["root"]) / "wrapper-app"
        app_dir.mkdir(exist_ok=True)
        authorization_path = Path(fixture["custody"]) / f"{operation_id}-{mode}-authorization.json"
        environment = dict(os.environ)
        environment.update({
            "APP_DIR": str(app_dir),
            "DEPLOY_LOCK_FILE": str(fixture["deployment_lock"]),
            "DEPLOY_RUNTIME_ENV_FILE": str(fixture["runtime_env"]),
            "CC_IMMUTABLE_RUNTIME_ADAPTER": str(ROOT / "scripts" / "production_wrapper_immutable_runtime.py"),
            "CC_RECEIVER_AUTHORIZATION_POLICY": str(fixture["policy_path"]),
            "CC_IMMUTABLE_RUNTIME_MODE": mode,
            "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": str(fixture["identity_digest"]),
            "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": str(fixture["metadata_digest"]),
            "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id,
            "CC_IMMUTABLE_RUNTIME_RETRY_KEY": retry_key,
            "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": str(fixture["activation_journal"].root),
            "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": str(fixture["publication"]),
            "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": str(fixture["prepared"]),
            "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": str(fixture["checkout"]),
            "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": str(fixture["trusted_root"]),
            "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": hashlib.sha256(Path(fixture["trusted_root"]).read_bytes()).hexdigest()[:16],
            "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(fixture["lifecycle_container_name"]),
            "CC_IMMUTABLE_RUNTIME_NETWORK": str(fixture["lifecycle_network"]),
            "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(port),
        })
        if envelope is not None:
            authorization_path.write_bytes(provenance._canonical_json(envelope) + b"\n")
            authorization_path.chmod(0o600)
            environment["CC_IMMUTABLE_RUNTIME_AUTHORIZATION_FILE"] = str(authorization_path)
        else:
            environment.pop("CC_IMMUTABLE_RUNTIME_AUTHORIZATION_FILE", None)
        command = ["bash", str(ROOT / "ops" / "deploy" / "deploy-prod.sh")]
        if not wait:
            return subprocess.Popen(command, cwd=ROOT, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        return subprocess.run(command, cwd=ROOT, env=environment, capture_output=True, text=True, timeout=360, check=False)

    def _run_launcher_final_verification(self, fixture: dict[str, object], *, operation_id: str, port: int, envelope: dict[str, object]) -> dict[str, object]:
        """Run the launcher's real final verifier, executing the receiver probe locally instead of over SSH."""
        identity = fixture["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        tx = self._transaction(fixture)
        operation = tx.store.load()["activation_operations"][operation_id]
        binding = tx._operation_binding(operation)
        request_root = Path(fixture["root"]) / "receiver-requests"
        config = deploy_prod.DeployConfig({"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "receiver": {"adapter_script": str(ROOT / "scripts" / "production_wrapper_immutable_runtime.py"), "receiver_python_executable": sys.executable, "activation_request_root": str(request_root), "publication_root": str(fixture["publication"]), "prepared_root": str(fixture["prepared"]), "repository_root": str(fixture["checkout"]), "trusted_root": str(fixture["trusted_root"]), "trusted_root_version": hashlib.sha256(Path(fixture["trusted_root"]).read_bytes()).hexdigest()[:16], "activation_journal": str(fixture["activation_journal"].root), "authorization_policy": str(fixture["policy_path"]), "legacy_source": str(fixture["legacy_runtime"]), "deployment_lock_file": str(fixture["deployment_lock"]), "runtime_env_file": str(fixture["runtime_env"]), "container_name": str(fixture["lifecycle_container_name"]), "network": str(fixture["lifecycle_network"]), "host_port": port, "health_path": "/healthz"}}, Path(fixture["root"]) / "unused-config.json", ROOT)
        _write_receiver_activation_request(config, identity=identity, identity_digest=str(fixture["identity_digest"]), metadata_digest=str(fixture["metadata_digest"]), operation_id=operation_id, retry_key=operation["retry_key"], binding=binding, delivery_envelope=fixture["delivery_envelope"], activation_envelope=envelope)
        candidate = {"targetSha": identity.source_sha, "identityDigest": fixture["identity_digest"], "preparationMetadataSha256": fixture["metadata_digest"], "binding": binding, "bindingDigest": activation.activation_binding_digest(binding)}

        def run_locally(_config, command, _runner, *, timeout, input_text, describe_failure):
            completed = subprocess.run(list(command), input=input_text, capture_output=True, text=True, timeout=timeout, check=False)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            return deploy_prod.CommandResult(completed.returncode, completed.stdout, completed.stderr)

        with patch.object(deploy_prod, "_remote", side_effect=run_locally):
            return deploy_prod._verify_final(config, candidate, operation_id, {"status": "success"}, deploy_prod._run)

    def _import_candidate_into_store(self, base: dict[str, object], candidate: dict[str, object]) -> dict[str, object]:
        identity = candidate["identity"]
        assert isinstance(identity, provenance.TrustedReleaseIdentity)
        digest = candidate["identity_digest"]
        release_name = f"release-{digest}"
        release_path = Path(base["publication"]) / release_name
        shutil.copytree(Path(candidate["publication"]) / release_name, release_path)
        candidate_prepared = Path(base["prepared"]) / f"candidate-{digest}"
        shutil.copytree(Path(candidate["prepared"]) / f"candidate-{digest}", candidate_prepared, symlinks=True)
        metadata_path = candidate_prepared / "preparation.json"
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        metadata["candidate"]["runtime_path"] = str(candidate_prepared / "runtime")
        metadata["legacy"] = {"status": "preserved-verified", "authenticated": False, "baseline_id": retention.LEGACY_BASELINE_ID, "runtime_layout": "legacy-runtime-baseline", "identity": base["legacy_identity"], "integrity": base["legacy_integrity"], "runtime_path": str(base["legacy_runtime"])}
        metadata["retention"]["publication"] = str(Path(base["publication"]) / release_name)
        metadata_path.write_bytes(preparation._canonical(metadata) + b"\n")
        metadata_path.chmod(0o600)
        metadata_digest = hashlib.sha256(metadata_path.read_bytes()).hexdigest()
        context_path = release_path / "independent-verification-context.json"
        context_digest = hashlib.sha256(context_path.read_bytes()).hexdigest()
        context = json.loads(context_path.read_text(encoding="utf-8"))
        now = datetime.now(timezone.utc).replace(microsecond=0)
        delivery_record = provenance.prepare_owner_authorization_record(identity, authorization_id=f"integration-delivery-{digest[:12]}", issued_at=_stamp(now - timedelta(minutes=4)), expires_at=_stamp(now + timedelta(hours=23, minutes=56)), signing_key_id="integration-key", verification_context_sha256=context_digest, delivery_destination=str(base["publication"]), verification_completed_at=context["verificationCompletedAt"])
        allowlist = _extend_test_authorization_allowlist(base["allowlist"], identity)
        allowlist_path = Path(base["allowlist_path"])
        _write_test_authorization_allowlist(allowlist_path, allowlist)
        self.assertEqual(provenance.authorization_revision_allowlist_from_json(json.loads(allowlist_path.read_text(encoding="utf-8"))), allowlist)
        self.assertIn(identity.producer_revision, allowlist.producer_revisions)
        self.assertIn(identity.signer_revision, allowlist.signer_revisions)
        shared_fixtures = base.get("_shared_allowlist_fixtures")
        if not isinstance(shared_fixtures, list):
            shared_fixtures = [base]
        # Successive candidates share the existing owner authorization custody
        # and replay journal so the coordinator can verify both the new
        # candidate and the retained incumbent rollback target with one
        # explicitly bound trust configuration.
        delivery_envelope, trust = _sign_record(Path(base["custody"]), delivery_record, "integration-key", repository_root=Path(base["checkout"]))
        (release_path / "authorization-envelope.json").write_bytes(provenance._canonical_json(delivery_envelope) + b"\n")
        (release_path / "authorization-envelope.json").chmod(0o600)
        delivery_journal = base["delivery_journal"]
        assert isinstance(delivery_journal, provenance.AuthorizationReplayJournal)
        delivery_journal.reserve(delivery_envelope, identity, allowlist, trust, operation="forward-release")
        store = retention.RetentionStore(base["publication"], repository_root=base["checkout"], require_durable=True)
        store.register_delivery(identity.__dict__, release_path, authorization_envelope=delivery_envelope, authorization_journal=delivery_journal, authorization_revision_allowlist=allowlist, authorization_trust=trust, authorization_operation="forward-release")
        store.mark_operation(f"prepare-{digest}", digest, kind="immutable-runtime-preparation", phase="admission-approved")
        store.update_operation(f"prepare-{digest}", phase="completed", metadata_sha256=metadata_digest)
        merged = dict(candidate)
        shared_fixtures.append(merged)
        for fixture in shared_fixtures:
            fixture.update({"allowlist": allowlist, "allowlist_path": allowlist_path, "gh_wrapper": base["gh_wrapper"]})
        _write_test_verifier_wrapper(Path(base["gh_wrapper"]), shared_fixtures)
        merged.update({"delivery_envelope": delivery_envelope, "delivery_journal": delivery_journal, "trust": trust, "custody": base["custody"], "policy_path": base["policy_path"], "metadata_digest": metadata_digest, "legacy_runtime": base["legacy_runtime"], "legacy_integrity": base["legacy_integrity"], "legacy_identity": base["legacy_identity"], "lifecycle_container_name": base["lifecycle_container_name"], "lifecycle_network": base["lifecycle_network"], "runtime_env": base["runtime_env"], "application_readiness_simulated": True, "_shared_allowlist_fixtures": shared_fixtures})
        for key in ("publication", "prepared", "checkout", "deployment_lock", "activation_journal"):
            merged[key] = base[key]
        return merged

    def _forward_to_health(self, tx: activation.ActivationTransaction, fixture: dict[str, object], operation_id: str, retry_key: str, *, health_outcome: str = "healthy", stop_outcome: str = "stopped", start_outcome: str = "started", consume_forward: bool = True, execution_mode: str = "isolated-test") -> dict[str, object]:
        state = tx.store.load()
        fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
        target = state["active_release"] or retention.LEGACY_BASELINE_ID
        envelope, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], target, None, "activation-forward", execution_mode=execution_mode)
        fixture["activation_journal"].reserve(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
        tx.begin(operation_id=operation_id, retry_key=retry_key, identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=target, execution_mode=execution_mode)
        if not consume_forward:
            return {"envelope": envelope, "operation": tx.store.load()["activation_operations"][operation_id]}
        tx.consume(operation_id, envelope)
        tx.advance(operation_id, "incumbent-stop-intent")
        tx.observe(operation_id, phase="incumbent-stop-observed", outcome=stop_outcome, details={"subject": "incumbent", "subject_release": target})
        if stop_outcome != "stopped":
            return {"envelope": envelope, "operation": tx.store.load()["activation_operations"][operation_id]}
        tx.advance(operation_id, "candidate-start-intent")
        tx.observe(operation_id, phase="candidate-start-observed", outcome=start_outcome, details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
        if start_outcome != "started":
            return {"envelope": envelope, "operation": tx.store.load()["activation_operations"][operation_id]}
        tx.observe(operation_id, phase="candidate-health-verified", outcome=health_outcome, details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
        return {"envelope": envelope, "operation": tx.store.load()["activation_operations"][operation_id]}

    def test_revalidate_after_consumed_delivery_uses_the_historical_delivery_proof(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-consumed-delivery-revalidation", "integration-consumed-delivery-revalidation-forward")
            operation = result["operation"]
            self.assertIsNotNone(operation["delivery_consumption"])
            revalidated = tx.revalidate_lifecycle_boundary(operation["operation_id"], expected_phase="candidate-health-verified")
            self.assertEqual(revalidated["phase"], "candidate-health-verified")

    def test_recovery_resumption_reuses_persisted_observation_through_retention_transition(self) -> None:
        """Resume the exact observed phase without fabricating runtime evidence."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "recovery-resumption")
            tx = self._transaction(fixture)
            operation_id = "integration-recovery-resumption"
            retry_key = "integration-recovery-resumption-forward"
            result = self._forward_to_health(tx, fixture, operation_id, retry_key, consume_forward=False)
            tx.consume(operation_id, result["envelope"])
            tx.advance(operation_id, "incumbent-stop-intent")
            tx.observe(operation_id, phase="incumbent-stop-observed", outcome="stopped", details={"subject": "incumbent", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "recovery-required")
            before = tx.store.load()["activation_operations"][operation_id]
            persisted = before["observations"]["incumbent-stop-observed"]
            self.assertEqual(before["intent"]["recovery_phase"], "incumbent-stop-observed")

            resumed = tx.resume_recovery(operation_id, "incumbent-stop-observed")

            self.assertEqual(resumed["phase"], "incumbent-stop-observed")
            self.assertEqual(resumed["observations"]["incumbent-stop-observed"], persisted)
            self.assertNotIn("recovery_phase", resumed["intent"])
            with self.assertRaisesRegex(activation.ActivationError, "durable recovery boundary"):
                tx.resume_recovery(operation_id, "incumbent-stop-observed")

    def test_operational_recovery_resumption_reuses_trusted_observation_token(self) -> None:
        """Operational recovery reuses, but cannot fabricate, trusted evidence."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "operational-recovery-resumption")
            tx = self._transaction(fixture)
            operation_id = "integration-operational-recovery-resumption"
            retry_key = "integration-operational-recovery-resumption-forward"
            result = self._forward_to_health(tx, fixture, operation_id, retry_key, consume_forward=False, execution_mode="operational")
            tx.consume(operation_id, result["envelope"])
            tx.advance(operation_id, "incumbent-stop-intent")
            operation = tx.store.load()["activation_operations"][operation_id]
            evidence = {
                "contract": "clashcookies.immutable-runtime-observation",
                "version": 1,
                "operation_id": operation_id,
                "phase": "incumbent-stop-observed",
                "candidate_release": operation["candidate_release"],
                "subject": "incumbent",
                "subject_release": retention.LEGACY_BASELINE_ID,
                "preparation_metadata_sha256": operation["preparation_metadata_sha256"],
                "target_preparation_metadata_sha256": None,
                "runtime_integrity": {"tree_sha256": "a" * 64, "bytes": 0, "entries": 1},
                "container_id": "none",
                "image_id": "none",
                "image_digest": "none",
                "platform": "linux/amd64",
                "process_incarnation": {"pid": 0, "started_at": _stamp(datetime.now(timezone.utc))},
                "mounts": [],
                "configuration_sha256": "b" * 64,
                "health": {"provenance": "docker-inspection", "status": "stopped"},
                "observed_at": _stamp(datetime.now(timezone.utc)),
            }
            ticket = tx._issue_runtime_observation_ticket(operation_id, "incumbent-stop-observed", evidence, "stopped")
            tx.observe_runtime(operation_id, phase="incumbent-stop-observed", outcome="stopped", evidence=evidence, ticket=ticket)
            tx.advance(operation_id, "recovery-required")

            resumed = tx.resume_recovery(operation_id, "incumbent-stop-observed")

            self.assertEqual(resumed["phase"], "incumbent-stop-observed")
            self.assertEqual(resumed["observations"]["incumbent-stop-observed"]["source"], retention.OPERATIONAL_OBSERVATION_SOURCE)
            self.assertNotIn("recovery_phase", resumed["intent"])

    def test_migration_intent_consumes_delivery_before_disruption_and_retries_safely(self) -> None:
        migration = retention._default_migration_state()
        migration.update({
            "required": True,
            "candidate_inventory_sha256": "a" * 64,
            "incumbent_inventory_sha256": "b" * 64,
            "candidate_schema_sha256": "c" * 64,
            "incumbent_schema_sha256": "d" * 64,
            "incumbent_runtime_integrity_sha256": "e" * 64,
            "database_identity_sha256": "f" * 64,
        })

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "success")
            tx = self._transaction(fixture)
            state = tx.store.load()
            operation_id = "integration-migration-intent-delivery"
            retry_key = "integration-migration-intent-delivery-forward"
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            envelope, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", migration=migration)
            fixture["activation_journal"].reserve(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
            tx.begin(operation_id=operation_id, retry_key=retry_key, identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID, migration=migration)
            tx.consume(operation_id, envelope)
            self.assertIsNone(tx.store.load()["activation_operations"][operation_id]["delivery_consumption"])
            advanced = tx.advance(operation_id, "migration-intent")
            self.assertEqual(advanced["phase"], "migration-intent")
            self.assertIsNotNone(advanced["delivery_consumption"])
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release")["state"], "consumed")
            self.assertEqual(retention._activation_observation_limit("migration-intent", None), 0)
            retried = self._transaction(fixture).advance(operation_id, "migration-intent")
            self.assertEqual(retried["phase"], "migration-intent")

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "interrupted")
            tx = self._transaction(fixture)
            state = tx.store.load()
            operation_id = "integration-migration-intent-delivery-retry"
            retry_key = "integration-migration-intent-delivery-retry-forward"
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            envelope, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", migration=migration)
            fixture["activation_journal"].reserve(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
            tx.begin(operation_id=operation_id, retry_key=retry_key, identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID, migration=migration)
            tx.consume(operation_id, envelope)
            with patch.object(tx.store, "record_delivery_consumption", side_effect=activation.ActivationError("interrupted after delivery journal consumption")):
                with self.assertRaises(activation.ActivationError):
                    tx.advance(operation_id, "migration-intent")
            interrupted = tx.store.load()["activation_operations"][operation_id]
            self.assertEqual(interrupted["phase"], "authorization-consumed")
            self.assertIsNone(interrupted["delivery_consumption"])
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release", allow_consumed=True)["state"], "consumed")
            recovered = self._transaction(fixture).advance(operation_id, "migration-intent")
            self.assertEqual(recovered["phase"], "migration-intent")
            self.assertIsNotNone(recovered["delivery_consumption"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_first_activation_and_first_rollback(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            identity = fixture["identity"]
            assert isinstance(identity, provenance.TrustedReleaseIdentity)
            tx = self._transaction(fixture)
            operation_id = "integration-first-activation"
            generation = tx.store.load()["pointer_generation"]
            fixture.update({"forward_retry_key": "integration-forward", "incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            forward, _ = self._activation_authorization(fixture, operation_id, "integration-forward", generation, retention.LEGACY_BASELINE_ID, None, "activation-forward")
            fixture["activation_journal"].reserve(forward, identity, fixture["allowlist"], fixture["trust"], operation="activation-forward")
            tx.begin(operation_id=operation_id, retry_key="integration-forward", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=forward, rollback_target=retention.LEGACY_BASELINE_ID)
            tx.consume(operation_id, forward)
            tx.advance(operation_id, "incumbent-stop-intent")
            tx.observe(operation_id, phase="incumbent-stop-observed", outcome="stopped", details={"subject": "incumbent", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "candidate-start-intent")
            tx.observe(operation_id, phase="candidate-start-observed", outcome="started", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.observe(operation_id, phase="candidate-health-verified", outcome="healthy", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.advance(operation_id, "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, operation_id, "integration-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, identity, fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback(operation_id, recovery)
            tx.consume_rollback(operation_id, recovery)
            tx.observe(operation_id, phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "successful-rollback")
            final = tx.store.load()
            self.assertIsNone(final["active_release"])
            self.assertEqual(final["previous_known_good_release"], retention.LEGACY_BASELINE_ID)
            self.assertEqual(final["releases"][fixture["identity_digest"]]["roles"], ["retired"])

    def _run_wrapper_with_docker_fault(self, fixture: dict[str, object], *, match: str, fault: str, **kwargs: object) -> subprocess.CompletedProcess[str]:
        shim = _write_docker_fault_shim(Path(fixture["root"]) / "fault-bin")
        marker = Path(fixture["root"]) / f"docker-fault-{secrets.token_hex(4)}"
        with patch.dict(os.environ, {"PATH": f"{shim.parent}{os.pathsep}{os.environ['PATH']}", "CC_TEST_DOCKER_FAULT_MATCH": match, "CC_TEST_DOCKER_FAULT_MODE": fault, "CC_TEST_DOCKER_FAULT_MARKER": str(marker)}):
            completed = self._run_production_wrapper(fixture, **kwargs)
        self.assertTrue(marker.exists(), f"Docker fault was never reached: {completed.stderr}")
        self.assertNotEqual(completed.returncode, 0, completed.stdout)
        return completed

    def _signed_forward(self, fixture: dict[str, object], operation_id: str, *, migration: bool = False) -> dict[str, object]:
        """Sign an operational forward activation, code-only by default, against current pointers."""
        tx = self._transaction(fixture)
        state = tx.store.load()
        retry_key = f"{operation_id}-forward"
        fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
        plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=lifecycle.DockerClient(), network=str(fixture["lifecycle_network"]))
        self.assertEqual(plan["required"], migration)
        envelope, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], state["active_release"] or retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=plan)
        return {"tx": tx, "plan": plan, "envelope": envelope, "operation_id": operation_id, "retry_key": retry_key}

    def _signed_recovery(self, fixture: dict[str, object], forward: dict[str, object], recovery_kind: str) -> tuple[dict[str, object], str]:
        state = forward["tx"].store.load()
        operation = state["activation_operations"][forward["operation_id"]]
        fixture.update({"forward_retry_key": forward["retry_key"], "incumbent_release": operation["incumbent_release"], "previous_known_good_release": operation["previous_known_good_release"]})
        recovery_id = f"{forward['operation_id']}-recovery"
        envelope, _ = self._activation_authorization(fixture, forward["operation_id"], recovery_id, state["pointer_generation"], operation["rollback_target"], recovery_kind, "activation-recovery", execution_mode="operational", migration=forward["plan"])
        return envelope, recovery_id

    def _history_sql(self, fixture: dict[str, object], statement: str) -> str:
        """Run one statement against the disposable database the fixture deploys to."""
        url = next(line.split("=", 1)[1] for line in Path(fixture["runtime_env"]).read_text(encoding="utf-8").splitlines() if line.startswith("DATABASE_URL="))
        completed = subprocess.run(["docker", "exec", "-e", "PGPASSWORD=artifact-test-password", os.environ["CC_RUNTIME_ARTIFACT_POSTGRES"], "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", urlsplit(url).path.lstrip("/"), "-v", "ON_ERROR_STOP=1", "-At", "-c", statement], capture_output=True, text=True, check=False, timeout=30)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return completed.stdout

    def _durable_snapshot(self, fixture: dict[str, object]) -> dict[str, object]:
        """Everything a recovery attempt could change: state, journals, containers, history."""
        files = [Path(fixture["publication"]) / "retention-state.json"]
        for journal in (fixture["activation_journal"], fixture["delivery_journal"]):
            files.extend(sorted(path for path in journal.root.rglob("*") if path.is_file() and "lock" not in path.name))
        containers = subprocess.run(["docker", "container", "ls", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}} {{.State}} {{.CreatedAt}}"], capture_output=True, text=True, check=True, timeout=30).stdout
        return {
            "files": {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in files},
            "containers": sorted(containers.splitlines()),
            "history": self._history_sql(fixture, 'SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY 1, 2'),
        }

    def _assert_refused_without_change(self, fixture: dict[str, object], label: str, expected: str, **kwargs: object) -> None:
        before = self._durable_snapshot(fixture)
        refused = self._run_production_wrapper(fixture, **kwargs)
        self.assertNotEqual(refused.returncode, 0, f"{label}: {refused.stdout}")
        self.assertIn(expected, refused.stderr, label)
        self.assertEqual(self._durable_snapshot(fixture), before, label)
        print(f"recovery-evidence: refused without change: {label}", flush=True)

    def _remove_runtime_containers(self, fixture: dict[str, object]) -> None:
        names = [str(fixture["lifecycle_container_name"])]
        identity = fixture["legacy_identity"]
        names.append(identity["container_observation"]["container_id"])
        names.append(identity["image_observation"]["protected_container_id"])
        subprocess.run(["docker", "rm", "-f", *names], check=False, capture_output=True)

    @contextmanager
    def _recovery_harness(self):
        """Shared port, directory and wrapper calls for the interrupted-recovery cases."""
        docker = lifecycle.DockerClient()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = int(probe.getsockname()[1])
        with TemporaryDirectory() as directory_name:
            root = Path(directory_name)

            def phase(forward: dict[str, object]) -> str:
                return forward["tx"].store.load()["activation_operations"][forward["operation_id"]]["phase"]

            def names(fixture: dict[str, object]) -> list[str]:
                return docker.container_ids(name=str(fixture["lifecycle_container_name"]), timeout=30)

            def activate(fixture: dict[str, object], forward: dict[str, object]) -> subprocess.CompletedProcess[str]:
                return self._run_production_wrapper(fixture, mode="activate", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])

            def rollback(fixture: dict[str, object], forward: dict[str, object], envelope: dict[str, object], recovery_id: str) -> subprocess.CompletedProcess[str]:
                return self._run_production_wrapper(fixture, mode="rollback", operation_id=forward["operation_id"], retry_key=recovery_id, port=port, envelope=envelope)

            def incumbent_of(fixture: dict[str, object]) -> str:
                return fixture["legacy_identity"]["container_observation"]["container_id"]

            yield root, port, docker, phase, names, activate, rollback, incumbent_of

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux Docker lifecycle integration")
    def test_real_public_lifecycle_interrupted_activation_recovery(self) -> None:
        """Recover activations and rollbacks interrupted around incumbent removal and target start."""
        with self._recovery_harness() as (root, port, docker, phase, names, activate, rollback, incumbent_of):
            with self.subTest("process dies after the incumbent is removed; owner restores it"):
                fixture = self._fixture(root / "removed-rollback", candidate_nonce="removed-rollback")
                try:
                    self._prepare_fixture_database(fixture)
                    forward = self._signed_forward(fixture, "integration-removed-rollback")
                    incumbent = incumbent_of(fixture)
                    self._run_wrapper_with_docker_fault(fixture, match=f"container rm {incumbent} ", fault="kill-after", mode="activate", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                    self.assertEqual(phase(forward), "incumbent-stop-intent")
                    self.assertEqual(names(fixture), [])
                    envelope, recovery_id = self._signed_recovery(fixture, forward, "compensation")
                    attempt = {"mode": "rollback", "operation_id": forward["operation_id"], "retry_key": recovery_id, "port": port, "envelope": envelope}
                    generation = forward["tx"].store.load()["pointer_generation"]
                    target = forward["tx"].store.load()["activation_operations"][forward["operation_id"]]["rollback_target"]

                    def signed(stale_generation: int = 0, age: timedelta = timedelta(0)) -> dict[str, object]:
                        record, _ = self._activation_authorization(fixture, forward["operation_id"], recovery_id, generation + stale_generation, target, "compensation", "activation-recovery", execution_mode="operational", migration=forward["plan"], age=age)
                        return record

                    self._assert_refused_without_change(fixture, "forward authority used as recovery", "scope", **{**attempt, "envelope": forward["envelope"]})
                    self._assert_refused_without_change(fixture, "signature for another pointer generation", "not bound to the exact operation", **{**attempt, "envelope": signed(stale_generation=1)})
                    self._assert_refused_without_change(fixture, "expired recovery signature", "stale or not yet valid", **{**attempt, "envelope": signed(age=timedelta(hours=48))})
                    envelope = signed()
                    attempt["envelope"] = envelope

                    row = "INSERT INTO \"_prisma_migrations\" (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES ('cc-recovery-probe', repeat('0', 64), '99999999999999_recovery_probe', now(), {finished}, 0)"
                    for label, finished, expected in (("unfinished migration", "NULL", "unfinished migration"), ("unknown applied migration", "now()", "not compatible with the actual migrated database state")):
                        self._history_sql(fixture, row.format(finished=finished))
                        try:
                            self._assert_refused_without_change(fixture, f"rollback with {label}", expected, **attempt)
                            self._assert_refused_without_change(fixture, f"resume with {label}", "migration", mode="reconcile", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                        finally:
                            self._history_sql(fixture, "DELETE FROM \"_prisma_migrations\" WHERE id = 'cc-recovery-probe'")

                    foreign = f"cc-recovery-foreign-{secrets.token_hex(4)}"
                    subprocess.run(["docker", "create", "--name", foreign, "--label", "com.clashcookies.runtime=immutable", fixture["identity"].image, "true"], capture_output=True, check=True, timeout=30)
                    try:
                        self._assert_refused_without_change(fixture, "unknown application container present", "runtime singleton is not empty", **attempt)
                    finally:
                        subprocess.run(["docker", "rm", "-f", foreign], capture_output=True, check=False)

                    restored = rollback(fixture, forward, envelope, recovery_id)
                    self.assertEqual(restored.returncode, 0, restored.stderr)
                    self.assertEqual(phase(forward), "successful-rollback")
                    self.assertEqual(len(names(fixture)), 1)
                    self.assertIsNone(forward["tx"].store.load()["active_release"])
                    print("recovery-evidence: removed legacy incumbent (process killed) restored by owner rollback", flush=True)
                finally:
                    self._remove_runtime_containers(fixture)

            with self.subTest("process dies after the incumbent is removed; resume, then survive an interrupted rollback"):
                fixture = self._fixture(root / "removed-resume", candidate_nonce="removed-resume")
                try:
                    forward = self._signed_forward(fixture, "integration-removed-resume")
                    self._run_wrapper_with_docker_fault(fixture, match=f"container rm {incumbent_of(fixture)} ", fault="kill-after", mode="activate", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                    resumed = self._run_production_wrapper(fixture, mode="reconcile", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                    self.assertEqual(resumed.returncode, 0, resumed.stderr)
                    self.assertEqual(phase(forward), "successful-activation")

                    envelope, recovery_id = self._signed_recovery(fixture, forward, "post-activation")
                    self._run_wrapper_with_docker_fault(fixture, match=f"--name {fixture['lifecycle_container_name']} ", fault="kill-after", mode="rollback", operation_id=forward["operation_id"], retry_key=recovery_id, port=port, envelope=envelope)
                    self.assertEqual(phase(forward), "rollback-intent")
                    [started_target] = names(fixture)
                    print("recovery-evidence: removed incumbent resumed forward; rollback killed after target start", flush=True)

                    # The first retry cannot inspect the started target and fails
                    # closed. The next must adopt that exact container.
                    interrupted = self._run_wrapper_with_docker_fault(fixture, match=f"container inspect --format {{{{json .}}}} {started_target} ", fault="error-before", mode="rollback", operation_id=forward["operation_id"], retry_key=recovery_id, port=port, envelope=envelope)
                    self.assertIn("occupied by an unknown container", interrupted.stderr)
                    self.assertEqual(phase(forward), "recovery-required")
                    self.assertEqual(names(fixture), [started_target])
                    retried = rollback(fixture, forward, envelope, recovery_id)
                    self.assertEqual(retried.returncode, 0, retried.stderr)
                    self.assertEqual(phase(forward), "successful-rollback")
                    self.assertEqual(names(fixture), [started_target])
                    print("recovery-evidence: unrecorded rollback target adopted without replacement", flush=True)
                finally:
                    self._remove_runtime_containers(fixture)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux Docker lifecycle integration")
    def test_real_public_lifecycle_interrupted_incumbent_removal_recovery(self) -> None:
        """Recover after a Docker removal error, and keep recovery authority unused when refused."""
        with self._recovery_harness() as (root, port, docker, phase, names, activate, rollback, incumbent_of):
            with self.subTest("Docker reports an error after removing an immutable incumbent"):
                fixture = self._fixture(root / "removed-error", candidate_nonce="removed-error-first")
                try:
                    first = self._signed_forward(fixture, "integration-removed-error-first")
                    committed = activate(fixture, first)
                    self.assertEqual(committed.returncode, 0, committed.stderr)
                    second_fixture = self._import_candidate_into_store(fixture, self._fixture(root / "removed-error-second", candidate_nonce="removed-error-second", legacy_baseline=fixture))
                    second = self._signed_forward(second_fixture, "integration-removed-error-second")
                    [incumbent] = names(fixture)
                    self._run_wrapper_with_docker_fault(second_fixture, match=f"container rm {incumbent} ", fault="error-after", mode="activate", operation_id=second["operation_id"], retry_key=second["retry_key"], port=port, envelope=second["envelope"])
                    self.assertEqual(phase(second), "recovery-required")
                    self.assertEqual(names(second_fixture), [])
                    envelope, recovery_id = self._signed_recovery(second_fixture, second, "compensation")
                    restored = rollback(second_fixture, second, envelope, recovery_id)
                    self.assertEqual(restored.returncode, 0, restored.stderr)
                    self.assertEqual(phase(second), "successful-rollback")
                    self.assertEqual(second["tx"].store.load()["active_release"], fixture["identity_digest"])
                    self.assertEqual(len(names(second_fixture)), 1)
                    print("recovery-evidence: removed immutable incumbent (Docker error) restored by owner rollback", flush=True)
                finally:
                    self._remove_runtime_containers(fixture)

            with self.subTest("a refused rollback leaves recovery authority unused and resume available"):
                fixture = self._fixture(root / "stop-failed", candidate_nonce="stop-failed")
                try:
                    forward = self._signed_forward(fixture, "integration-stop-failed")
                    self._run_wrapper_with_docker_fault(fixture, match="container stop ", fault="error-before", mode="activate", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                    self.assertEqual(phase(forward), "recovery-required")
                    envelope, recovery_id = self._signed_recovery(fixture, forward, "compensation")
                    self._assert_refused_without_change(fixture, "incumbent still running", "runtime singleton is not empty", mode="rollback", operation_id=forward["operation_id"], retry_key=recovery_id, port=port, envelope=envelope)
                    operation = forward["tx"].store.load()["activation_operations"][forward["operation_id"]]
                    self.assertEqual(operation["phase"], "recovery-required")
                    self.assertIsNone(operation["rollback_authorization_record_sha256"])
                    resumed = self._run_production_wrapper(fixture, mode="reconcile", operation_id=forward["operation_id"], retry_key=forward["retry_key"], port=port, envelope=forward["envelope"])
                    self.assertEqual(resumed.returncode, 0, resumed.stderr)
                    self.assertEqual(phase(forward), "successful-activation")
                finally:
                    self._remove_runtime_containers(fixture)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux Docker lifecycle integration")
    def test_real_public_lifecycle_historical_raid_noop_restart_and_legacy_rollback(self) -> None:
        """Exercise the observed Raid compatibility path through wrapper and durable lifecycle."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "raid-noop", candidate_nonce="raid-noop", historical_raid_incumbent=True)

            tx = self._transaction(fixture)
            operation_id = "integration-raid-noop"
            retry_key = "integration-raid-noop-forward"
            state = tx.store.load()
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            docker = lifecycle.DockerClient()
            plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=docker, network=str(fixture["lifecycle_network"]))
            self.assertFalse(plan["required"])
            self.assertEqual(plan["compatibility"]["database_checksum"], migrations.RAID_CANDIDATE_CHECKSUM)
            self.assertFalse(plan["compatibility"]["database_migration_required"])
            forward, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=plan)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            try:
                activated = self._run_production_wrapper(fixture, mode="activate", operation_id=operation_id, retry_key=retry_key, port=port, envelope=forward)
                self.assertEqual(activated.returncode, 0, activated.stderr)
                committed = tx.store.load()
                self.assertEqual(committed["activation_operations"][operation_id]["phase"], "successful-activation")
                self.assertEqual(committed["activation_operations"][operation_id]["migration"]["compatibility"], plan["compatibility"])
                self.assertEqual(committed["activation_operations"][operation_id]["migration"]["phase"], "not-required")
                self.assertIsNone(committed["activation_operations"][operation_id]["migration"]["outcome"])
                restarted = self._run_production_wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
                self.assertEqual(restarted.returncode, 0, restarted.stderr)
                self.assertEqual(tx.store.load()["activation_operations"][operation_id]["restart"]["phase"], "complete")
                state = tx.store.load()
                fixture.update({"incumbent_release": state["activation_operations"][operation_id]["incumbent_release"], "previous_known_good_release": state["activation_operations"][operation_id]["previous_known_good_release"]})
                recovery, _ = self._activation_authorization(fixture, operation_id, "integration-raid-noop-recovery", state["pointer_generation"], state["activation_operations"][operation_id]["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=plan)
                rolled_back = self._run_production_wrapper(fixture, mode="rollback", operation_id=operation_id, retry_key="integration-raid-noop-recovery", port=port, envelope=recovery)
                self.assertEqual(rolled_back.returncode, 0, rolled_back.stderr)
                final = tx.store.load()
                self.assertEqual(final["activation_operations"][operation_id]["phase"], "successful-rollback")
                self.assertIsNone(final["active_release"])
                self.assertEqual(final["previous_known_good_release"], retention.LEGACY_BASELINE_ID)
            finally:
                subprocess.run(["docker", "rm", "-f", str(fixture["lifecycle_container_name"])], check=False, capture_output=True)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux Docker lifecycle integration")
    def test_real_public_lifecycle_activate_and_restart_with_signed_fixture(self) -> None:
        """Exercise public lifecycle methods against the existing signed fixture."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            self._prepare_fixture_database(fixture)
            second = self._import_candidate_into_store(fixture, self._fixture(Path(directory_name) / "second", candidate_nonce="public-second", legacy_baseline=fixture))
            tx = self._transaction(fixture)
            state = tx.store.load()
            operation_id = "integration-public-lifecycle"
            retry_key = "integration-public-lifecycle-forward"
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            docker = lifecycle.DockerClient()
            code_only_plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=docker, network=str(fixture["lifecycle_network"]))
            self.assertFalse(code_only_plan["required"])
            self.assertIsNotNone(code_only_plan["database_identity_sha256"])
            forward, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=code_only_plan)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            try:
                wrapper_activation = self._run_production_wrapper(fixture, mode="activate", operation_id=operation_id, retry_key=retry_key, port=port, envelope=forward)
                self.assertEqual(wrapper_activation.returncode, 0, wrapper_activation.stderr)
                committed = tx.store.load()
                activated = committed["activation_operations"][operation_id]
                self.assertEqual(activated["phase"], "successful-activation")
                self.assertEqual(committed["active_release"], fixture["identity_digest"])
                self.assertEqual(committed["activation_operations"][operation_id]["forward_consumption"]["state"], "consumed")
                first_observation = committed["activation_operations"][operation_id]["observations"]["candidate-health-verified"]["evidence"]
                self.assertTrue(first_observation["container_id"])
                self.assertTrue(first_observation["image_id"].startswith("sha256:"))
                self.assertEqual(first_observation["health"]["provenance"], "application")
                self.assertEqual(fixture["activation_journal"].inspect(forward, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward", allow_consumed=True)["state"], "consumed")
                first_generation = committed["pointer_generation"]
                wrapper_restart = self._run_production_wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
                self.assertEqual(wrapper_restart.returncode, 0, wrapper_restart.stderr)
                restarted = tx.store.load()["activation_operations"][operation_id]
                self.assertEqual(restarted["phase"], "successful-activation")
                self.assertEqual(tx.store.load()["activation_operations"][operation_id]["restart"]["phase"], "complete")
                self.assertEqual(tx.store.load()["pointer_generation"], first_generation)
                self.assertGreater(len(tx.store.load()["activation_operations"][operation_id]["observation_history"]["candidate-health-verified"]), 0)
                wrapper_restart_again = self._run_production_wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
                self.assertEqual(wrapper_restart_again.returncode, 0, wrapper_restart_again.stderr)
                restarted_again = tx.store.load()["activation_operations"][operation_id]
                self.assertEqual(restarted_again["restart"]["phase"], "complete")
                self.assertEqual(tx.store.load()["pointer_generation"], first_generation)

                # A subsequent signed candidate exercises incumbent
                # containment, authenticated target custody, and the public
                # rollback method against the same real Docker runtime.
                tx2 = self._transaction(second)
                state = tx2.store.load()
                second_operation_id = "integration-public-lifecycle-second"
                second_retry_key = "integration-public-lifecycle-second-forward"
                second.update({"forward_retry_key": second_retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
                second_plan = production_wrapper._migration_plan(tx2, second["identity_digest"], second["metadata_digest"], env_file=Path(second["runtime_env"]), docker=docker, network=str(second["lifecycle_network"]))
                self.assertFalse(second_plan["required"])
                second_forward, _ = self._activation_authorization(second, second_operation_id, second_retry_key, state["pointer_generation"], state["active_release"], None, "activation-forward", execution_mode="operational", migration=second_plan)
                wrapper_second_activation = self._run_production_wrapper(second, mode="activate", operation_id=second_operation_id, retry_key=second_retry_key, port=port, envelope=second_forward)
                self.assertEqual(wrapper_second_activation.returncode, 0, wrapper_second_activation.stderr)
                activated_second = tx2.store.load()["activation_operations"][second_operation_id]
                self.assertEqual(activated_second["phase"], "successful-activation")
                state = tx2.store.load()
                second.update({"incumbent_release": state["activation_operations"][second_operation_id]["incumbent_release"], "previous_known_good_release": state["activation_operations"][second_operation_id]["previous_known_good_release"]})
                recovery, _ = self._activation_authorization(second, second_operation_id, "integration-public-lifecycle-second-recovery", state["pointer_generation"], state["activation_operations"][second_operation_id]["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=second_plan)
                wrapper_rollback = self._run_production_wrapper(second, mode="rollback", operation_id=second_operation_id, retry_key="integration-public-lifecycle-second-recovery", port=port, envelope=recovery)
                self.assertEqual(wrapper_rollback.returncode, 0, wrapper_rollback.stderr)
                final = tx2.store.load()
                rolled_back = final["activation_operations"][second_operation_id]
                self.assertEqual(rolled_back["phase"], "successful-rollback")
                self.assertEqual(final["active_release"], fixture["identity_digest"])
                self.assertEqual(final["pointer_generation"], 3)
                rollback_progress = final["activation_operations"][second_operation_id]["rollback_progress"]
                self.assertEqual(rollback_progress["phase"], "complete")
                self.assertEqual(final["activation_operations"][second_operation_id]["rollback_consumption"]["state"], "consumed")
                self.assertTrue(final["activation_operations"][second_operation_id]["observations"]["rollback-observed"]["evidence"]["container_id"])
            finally:
                subprocess.run(["docker", "rm", "-f", str(fixture["lifecycle_container_name"])], check=False, capture_output=True)
                subprocess.run(["docker", "rm", "-f", str(second["lifecycle_container_name"])], check=False, capture_output=True)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux migration lifecycle integration")
    def test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback(self) -> None:
        """Exercise the wrapper across a real migrated database and recovery path."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "migration-first", candidate_nonce="migration-first", standard_ci=True, automatic_migration_baseline=True)
            self._install_fixture_routine_key(fixture)
            legacy_root = Path(fixture["legacy_runtime"])
            self.assertNotEqual(migrations.schema_digest(legacy_root), migrations.schema_digest(Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime"))
            self._prepare_fixture_database(fixture, Path(fixture["legacy_runtime"]))
            tx = self._transaction(fixture)
            operation_id = "integration-migration-first"
            retry_key = "integration-migration-first-forward"
            state = tx.store.load()
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            docker = lifecycle.DockerClient()
            config = lifecycle.LifecycleConfig(container_name=str(fixture["lifecycle_container_name"]), network=str(fixture["lifecycle_network"]), host_port=18081, env_file=Path(fixture["runtime_env"]), health_provenance="application")
            migration_plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=docker, network=config.network)
            self.assertTrue(migration_plan["required"])
            self.assertEqual(
                len(migrations.migration_inventory(Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime")),
                len(migrations.migration_inventory(legacy_root)) + 15,
            )
            incumbent_migrations = {item["name"] for item in migrations.migration_inventory(legacy_root)}
            candidate_migrations = {item["name"] for item in migrations.migration_inventory(Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime")}
            self.assertIn("20261228010000_add_cwl_defender_position", incumbent_migrations)
            self.assertNotIn("20261228030000_release_note_verified_activation_intake", incumbent_migrations)
            self.assertNotIn("20261228020000_add_developer_api_access", incumbent_migrations)
            self.assertNotIn("20261228040000_add_layout_collections", incumbent_migrations)
            self.assertNotIn("20261228050000_add_layout_admin", incumbent_migrations)
            self.assertNotIn("20261228070000_add_layout_alert_defaults", incumbent_migrations)
            self.assertNotIn("20261228090000_persist_weight_measurement_mode", incumbent_migrations)
            self.assertNotIn("20261229000000_add_guild_setup", incumbent_migrations)
            self.assertNotIn("20261229120000_add_platform_policy", incumbent_migrations)
            self.assertNotIn("20261229220000_add_blacklist_member_ties", incumbent_migrations)
            self.assertNotIn("20261230010000_add_platform_policy_guild", incumbent_migrations)
            self.assertNotIn("20261230020000_add_linked_clan_health", incumbent_migrations)
            self.assertNotIn("20270101220000_add_war_star_standings", incumbent_migrations)
            self.assertNotIn("20270101230000_add_roster_top_weight_display", incumbent_migrations)
            self.assertNotIn("20270102040000_add_deferment_weight_entered_at", incumbent_migrations)
            self.assertNotIn("20270102050000_add_roster_continuation_message_ids", incumbent_migrations)
            self.assertEqual(candidate_migrations - incumbent_migrations, {
                "20261228030000_release_note_verified_activation_intake",
                "20261228020000_add_developer_api_access",
                "20261228040000_add_layout_collections",
                "20261228050000_add_layout_admin",
                "20261228070000_add_layout_alert_defaults",
                "20261228090000_persist_weight_measurement_mode",
                "20261229000000_add_guild_setup",
                "20261229120000_add_platform_policy",
                "20261229220000_add_blacklist_member_ties",
                "20261230010000_add_platform_policy_guild",
                "20261230020000_add_linked_clan_health",
                "20270101220000_add_war_star_standings",
                "20270101230000_add_roster_top_weight_display",
                "20270102040000_add_deferment_weight_entered_at",
                "20270102050000_add_roster_continuation_message_ids",
            })
            self.assertNotEqual(migration_plan["database_identity_sha256"], migration_plan["database_observation_sha256"])
            wrong_candidate_id = "integration-migration-wrong-candidate"
            wrong_candidate_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, wrong_candidate_id, migration_plan)
            wrong_candidate = dict(wrong_candidate_proof, target_sha="f" * 40)
            self._assert_routine_migration_begin_refused(fixture, migration_plan, wrong_candidate_id, f"{wrong_candidate_id}-forward", wrong_candidate, receipt_path, receipt_bytes=receipt_path.read_bytes(), expected="different candidate, operation, or preparation")

            wrong_database_id = "integration-migration-wrong-database"
            wrong_database_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, wrong_database_id, migration_plan)
            wrong_database = dict(wrong_database_proof, database_identity_sha256="f" * 64)
            self._assert_routine_migration_begin_refused(fixture, migration_plan, wrong_database_id, f"{wrong_database_id}-forward", wrong_database, receipt_path, receipt_bytes=receipt_path.read_bytes(), expected="database_identity_sha256 does not match")

            missing_receipt_id = "integration-migration-missing-receipt"
            missing_receipt_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, missing_receipt_id, migration_plan)
            self._assert_routine_migration_begin_refused(fixture, migration_plan, missing_receipt_id, f"{missing_receipt_id}-forward", missing_receipt_proof, receipt_path, receipt_bytes=None, expected="protected backup receipt cannot be opened")

            stale_proof, stale_path = self._automatic_migration_receipt_fixture(fixture, "integration-migration-stale", migration_plan, age=timedelta(days=2))
            self._assert_routine_migration_begin_refused(fixture, migration_plan, "integration-migration-stale", "integration-migration-stale-forward", stale_proof, stale_path, receipt_bytes=stale_path.read_bytes(), expected="stale or from the future")

            receipt_identity_id = "integration-migration-receipt-identity"
            receipt_identity_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, receipt_identity_id, migration_plan)
            changed_receipt = json.loads(receipt_path.read_bytes())
            changed_receipt["databaseIdentitySha256"] = "f" * 64
            self._assert_routine_migration_begin_refused(fixture, migration_plan, receipt_identity_id, f"{receipt_identity_id}-forward", receipt_identity_proof, receipt_path, receipt_bytes=provenance._canonical_json(changed_receipt) + b"\n", expected="does not match the fixed receiver-owned receipt")

            changed_binding_id = "integration-migration-changed-binding"
            changed_binding_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, changed_binding_id, migration_plan)
            verified_at = datetime.fromisoformat(str(changed_binding_proof["verified_at"]).replace("Z", "+00:00"))
            changed_proof = dict(changed_binding_proof, verified_at=_stamp(verified_at + timedelta(seconds=1)))
            self._assert_routine_migration_begin_refused(fixture, migration_plan, changed_binding_id, f"{changed_binding_id}-forward", changed_proof, receipt_path, proof_to_sign=changed_binding_proof, receipt_bytes=receipt_path.read_bytes(), expected="not bound to the exact operation")

            replay_id = "integration-migration-replay"
            replay_proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, replay_id, migration_plan)
            self._assert_routine_migration_begin_refused(fixture, migration_plan, replay_id, f"{replay_id}-forward", replay_proof, receipt_path, receipt_bytes=receipt_path.read_bytes(), consume_authorization=True, expected_exception=provenance.ProvenanceError, expected="authorization replay entry has an invalid state")

            no_proof_id = "integration-migration-no-proof"
            _no_proof_receipt, receipt_path = self._automatic_migration_receipt_fixture(fixture, no_proof_id, migration_plan)
            no_proof_receipt_bytes = receipt_path.read_bytes()
            self._assert_routine_migration_begin_refused(fixture, migration_plan, no_proof_id, f"{no_proof_id}-forward", None, receipt_path, receipt_bytes=no_proof_receipt_bytes, expected="cannot activate a database migration without exact backup evidence")

            # The successful operation gets its own exact candidate/operation/proof and receipt.
            proof, receipt_path = self._automatic_migration_receipt_fixture(fixture, operation_id, migration_plan)
            valid_receipt_bytes = receipt_path.read_bytes()
            receipt_path.write_bytes(valid_receipt_bytes)
            receipt_path.chmod(0o640)
            binding = activation.activation_binding(operation_id=operation_id, retry_key=retry_key, candidate_release=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], incumbent_release=state["active_release"], previous_known_good_release=state["previous_known_good_release"], rollback_target=retention.LEGACY_BASELINE_ID, expected_pointer_generation=state["pointer_generation"], destination=str(fixture["prepared"]), execution_mode="operational", migration=migration_plan, automatic_migration_backup=proof)
            forward, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=migration_plan, automatic_migration_backup=proof, signing_key_id="integration-routine-key")
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            try:
                result = self._run_automatic_wrapper_in_process(fixture, operation_id=operation_id, retry_key=retry_key, port=port, binding=binding, envelope=forward, receipt_path=receipt_path)
                self.assertEqual(result, 0)
                committed = tx.store.load()
                self.assertEqual(committed["activation_operations"][operation_id]["phase"], "successful-activation")
                self.assertEqual(committed["activation_operations"][operation_id]["migration"]["outcome"], "applied")
                verified = self._run_launcher_final_verification(fixture, operation_id=operation_id, port=port, envelope=forward)
                self.assertEqual(verified["status"], "PASS")
                self.assertEqual((verified["result"]["migration"]["phase"], verified["result"]["migration"]["outcome"]), ("observed", "applied"))
                after_apply = tx.store.load()
                applied = after_apply["activation_operations"][operation_id]
                fixture.update({"incumbent_release": applied["incumbent_release"], "previous_known_good_release": applied["previous_known_good_release"]})
                incompatible, _ = self._activation_authorization(fixture, operation_id, "integration-migration-first-recovery", after_apply["pointer_generation"], applied["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=migration_plan, automatic_migration_backup=applied["automatic_migration_backup"])
                self._assert_refused_without_change(fixture, "applied migration", "rollback target is not compatible with the actual migrated database state", mode="rollback", operation_id=operation_id, retry_key="integration-migration-first-recovery", port=port, envelope=incompatible)
                untouched = tx.store.load()["activation_operations"][operation_id]
                self.assertEqual(untouched["phase"], "successful-activation")
                self.assertIsNone(untouched["rollback_authorization_record_sha256"])
                ids = docker.container_ids(name=str(fixture["lifecycle_container_name"]), timeout=30)
                self.assertEqual(len(ids), 1)
                killed = docker.run(["container", "kill", ids[0]], timeout=30)
                self.assertEqual(killed.returncode, 0, killed.stderr)
                restarted = self._run_production_wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
                self.assertEqual(restarted.returncode, 0, restarted.stderr)
                self.assertEqual(tx.store.load()["activation_operations"][operation_id]["restart"]["phase"], "complete")

                second = self._import_candidate_into_store(fixture, self._fixture(Path(directory_name) / "migration-second", candidate_nonce="migration-second", legacy_baseline=fixture))
                tx2 = self._transaction(second)
                state = tx2.store.load()
                second_id = "integration-migration-code-only"
                second_retry = "integration-migration-code-only-forward"
                second.update({"forward_retry_key": second_retry, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
                second_plan = production_wrapper._migration_plan(tx2, second["identity_digest"], second["metadata_digest"], env_file=Path(second["runtime_env"]), docker=docker, network=config.network)
                self.assertFalse(second_plan["required"])
                second_forward, _ = self._activation_authorization(second, second_id, second_retry, state["pointer_generation"], state["active_release"], None, "activation-forward", execution_mode="operational", migration=second_plan)
                second_result = self._run_production_wrapper(second, mode="activate", operation_id=second_id, retry_key=second_retry, port=port, envelope=second_forward)
                self.assertEqual(second_result.returncode, 0, second_result.stderr)
                self.assertEqual(tx2.store.load()["activation_operations"][second_id]["migration"]["phase"], "not-required")
                recovery, _ = self._activation_authorization(second, second_id, "integration-migration-rollback", tx2.store.load()["pointer_generation"], tx2.store.load()["activation_operations"][second_id]["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=second_plan)
                rollback = self._run_production_wrapper(second, mode="rollback", operation_id=second_id, retry_key="integration-migration-rollback", port=port, envelope=recovery)
                self.assertEqual(rollback.returncode, 0, rollback.stderr)
                self.assertEqual(tx2.store.load()["activation_operations"][second_id]["phase"], "successful-rollback")
            finally:
                subprocess.run(["docker", "rm", "-f", str(fixture["lifecycle_container_name"])], check=False, capture_output=True)
                subprocess.run(["docker", "rm", "-f", str(second["lifecycle_container_name"])], check=False, capture_output=True) if "second" in locals() else None

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux migration lifecycle integration")
    def test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary(self) -> None:
        """Reject a rollback at migration compatibility, not an unrelated generation gate."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "migration-incompatible", candidate_nonce="migration-incompatible", historical_legacy=True)
            self._prepare_fixture_database(fixture, Path(fixture["legacy_runtime"]))
            tx = self._transaction(fixture)
            operation_id = "integration-migration-incompatible-rollback"
            retry_key = "integration-migration-incompatible-forward"
            state = tx.store.load()
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            docker = lifecycle.DockerClient()
            config = lifecycle.LifecycleConfig(container_name=str(fixture["lifecycle_container_name"]), network=str(fixture["lifecycle_network"]), host_port=18082, env_file=Path(fixture["runtime_env"]), health_provenance="application")
            migration_plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=docker, network=config.network)
            self.assertTrue(migration_plan["required"])
            forward, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=migration_plan)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            try:
                activated = self._run_production_wrapper(fixture, mode="activate", operation_id=operation_id, retry_key=retry_key, port=port, envelope=forward)
                self.assertEqual(activated.returncode, 0, activated.stderr)
                state = tx.store.load()
                fixture.update({"incumbent_release": state["activation_operations"][operation_id]["incumbent_release"], "previous_known_good_release": state["activation_operations"][operation_id]["previous_known_good_release"]})
                recovery, _ = self._activation_authorization(fixture, operation_id, "integration-migration-incompatible-recovery", state["pointer_generation"], state["activation_operations"][operation_id]["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=migration_plan)
                refused = self._run_production_wrapper(fixture, mode="rollback", operation_id=operation_id, retry_key="integration-migration-incompatible-recovery", port=port, envelope=recovery)
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn("rollback target is not compatible with the actual migrated database state", refused.stderr)
            finally:
                subprocess.run(["docker", "rm", "-f", str(fixture["lifecycle_container_name"])], check=False, capture_output=True)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux migration interruption integration")
    def test_real_public_lifecycle_migration_interruption_reconciles(self) -> None:
        """Kill the real pinned migrator while a disposable DDL lock holds it, then reconcile."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "migration-interrupted", candidate_nonce="migration-interrupted", historical_legacy=True)
            self._prepare_fixture_database(fixture, Path(fixture["legacy_runtime"]))
            tx = self._transaction(fixture)
            state = tx.store.load()
            initial_pointer_generation = state["pointer_generation"]
            initial_active_release = state["active_release"]
            initial_previous_known_good_release = state["previous_known_good_release"]
            operation_id = "integration-migration-interrupted"
            retry_key = "integration-migration-interrupted-forward"
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            docker = lifecycle.DockerClient()
            config = lifecycle.LifecycleConfig(container_name=str(fixture["lifecycle_container_name"]), network=str(fixture["lifecycle_network"]), host_port=18082, env_file=Path(fixture["runtime_env"]), health_provenance="application")
            migration_plan = production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=docker, network=config.network)
            self.assertTrue(migration_plan["required"])
            incumbent_inventory = migrations.migration_inventory(Path(fixture["legacy_runtime"]))
            candidate_inventory = migrations.migration_inventory(Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime")
            forward, _ = self._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=migration_plan)
            database_url = next(line.split("=", 1)[1] for line in Path(fixture["runtime_env"]).read_text(encoding="utf-8").splitlines() if line.startswith("DATABASE_URL="))
            database_name = urlsplit(database_url).path.lstrip("/")
            postgres = os.environ["CC_RUNTIME_ARTIFACT_POSTGRES"]
            lock_application = "clashcookies-interruption-lock"
            # HeatMapRef is the parent touched by the first supported delta;
            # holding an exclusive lock here blocks that real FK/backfill
            # boundary instead of the deferred historical CurrentWar chain.
            # ROW EXCLUSIVE permits the wrapper's authenticated catalog/data
            # inspection but conflicts with the supported delta's
            # ShareRowExclusive ALTER TABLE lock for the parent FK.  This
            # therefore blocks the actual mutating migration container rather
            # than a pre-mutation inspection query.
            # Keep the exact session alive beyond the diagnostic and migration
            # wait budgets. Cleanup below terminates this named session
            # explicitly; it does not rely on sleep expiration or query text.
            lock_sql = f"SET application_name = '{lock_application}'; BEGIN; LOCK TABLE \"HeatMapRef\" IN ROW EXCLUSIVE MODE; SELECT pg_sleep(900);"
            lock = subprocess.run(["docker", "exec", "-d", "-e", "PGPASSWORD=artifact-test-password", postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", database_name, "-v", "ON_ERROR_STOP=1", "-c", lock_sql], capture_output=True, text=True, check=False, timeout=30)
            self.assertEqual(lock.returncode, 0, lock.stderr)

            lock_snapshot_sql = f"""
SELECT json_build_object(
  'owner_pid', (SELECT min(l.pid) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'HeatMapRef' AND a.application_name = '{lock_application}' AND l.mode = 'RowExclusiveLock' AND l.granted),
  'owner_lock_count', (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'HeatMapRef' AND a.application_name = '{lock_application}' AND l.mode = 'RowExclusiveLock' AND l.granted),
  'waiter_count', (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'HeatMapRef' AND NOT l.granted),
  'blocked_sql_classes', COALESCE((SELECT string_agg(DISTINCT CASE WHEN a.query ~* 'alter[[:space:]]+table' THEN 'alter-table' WHEN a.query ~* 'create[[:space:]]+(table|index)' THEN 'create-object' ELSE 'other' END, ',' ORDER BY CASE WHEN a.query ~* 'alter[[:space:]]+table' THEN 'alter-table' WHEN a.query ~* 'create[[:space:]]+(table|index)' THEN 'create-object' ELSE 'other' END) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'HeatMapRef' AND NOT l.granted), 'none')
)::text;
"""

            def lock_snapshot() -> dict[str, object]:
                result = subprocess.run(["docker", "exec", "-e", "PGPASSWORD=artifact-test-password", postgres, "psql", "-h", "127.0.0.1", "-At", "-U", "postgres", "-d", database_name, "-c", lock_snapshot_sql], capture_output=True, text=True, check=False, timeout=10)
                if result.returncode != 0:
                    return {"returncode": result.returncode, "owner_pid": None, "owner_lock_count": 0, "waiter_count": 0, "blocked_sql_classes": "unknown"}
                try:
                    value = json.loads(result.stdout.strip())
                except (TypeError, json.JSONDecodeError):
                    value = {}
                if not isinstance(value, dict):
                    value = {}
                value["returncode"] = result.returncode
                return value

            def phase_snapshot() -> str:
                try:
                    operation = tx.store.load()["activation_operations"].get(operation_id) or {}
                    phase = operation.get("phase")
                    return phase if isinstance(phase, str) else "unknown"
                except Exception:
                    return "unreadable"

            process: subprocess.Popen[str] | None = None
            process_output = ("", "")
            try:
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    locked = lock_snapshot()
                    if locked.get("returncode") == 0 and int(locked.get("owner_lock_count", 0)) == 1:
                        break
                    time.sleep(0.5)
                else:
                    self.fail(f"disposable DDL lock was not acquired; lock={lock_snapshot()}")
                process = self._run_production_wrapper(fixture, mode="activate", operation_id=operation_id, retry_key=retry_key, port=18082, envelope=forward, wait=False)
                assert isinstance(process, subprocess.Popen)
                migrator_id = None
                phase_history: list[tuple[float, str]] = []
                started = time.monotonic()
                overall_deadline = started + 420
                sql_boundary_deadline: float | None = None
                last_list_returncode = 0
                last_list_count = 0
                while time.monotonic() < overall_deadline:
                    elapsed = round(time.monotonic() - started, 1)
                    phase = phase_snapshot()
                    if not phase_history or phase_history[-1][1] != phase:
                        phase_history.append((elapsed, phase))
                    if phase == "incumbent-stop-observed" and sql_boundary_deadline is None:
                        sql_boundary_deadline = time.monotonic() + 120
                    if process.poll() is not None:
                        process_output = process.communicate(timeout=30)
                        self.fail(f"wrapper exited before owned migrator; elapsed={elapsed}s phase={phase} returncode={process.returncode} phases={phase_history[-12:]} docker_rc={last_list_returncode} docker_count={last_list_count} lock={lock_snapshot()} output={_sanitized_wrapper_diagnostic(*process_output)}")
                    listed = subprocess.run(["docker", "container", "ls", "-q", "--no-trunc", "--filter", f"label=com.clashcookies.migration-operation={operation_id}", "--filter", "label=com.clashcookies.migration-purpose=mutating"], capture_output=True, text=True, check=False, timeout=10)
                    last_list_returncode = listed.returncode
                    ids = [line.strip() for line in listed.stdout.splitlines() if line.strip()]
                    last_list_count = len(ids)
                    if len(ids) == 1:
                        migrator_id = ids[0]
                        break
                    if len(ids) > 1:
                        self.fail(f"owned mutator discovery was ambiguous; elapsed={elapsed}s phase={phase} phases={phase_history[-12:]} docker_rc={listed.returncode} docker_count={len(ids)} lock={lock_snapshot()}")
                    if sql_boundary_deadline is not None and time.monotonic() >= sql_boundary_deadline:
                        self.fail(f"real migrator did not reach SQL boundary after phase transition; elapsed={elapsed}s phase={phase} phases={phase_history[-12:]} docker_rc={listed.returncode} docker_count={len(ids)} lock={lock_snapshot()}")
                    time.sleep(0.5)
                self.assertIsNotNone(migrator_id, "migration wrapper never reached its owned migrator boundary")
                assert migrator_id is not None
                inspected = docker.inspect_container(migrator_id, timeout=30)
                labels = ((inspected.get("Config") or {}).get("Labels") or {})
                self.assertEqual(labels.get("com.clashcookies.migration-operation"), operation_id)
                self.assertEqual(labels.get("com.clashcookies.migration-purpose"), "mutating")
                self.assertTrue((inspected.get("State") or {}).get("Running"), "owned mutator is not running")
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    waiting = lock_snapshot()
                    if waiting.get("returncode") == 0 and int(waiting.get("waiter_count", 0)) == 1 and "alter-table" in str(waiting.get("blocked_sql_classes", "")):
                        break
                    if process.poll() is not None:
                        process_output = process.communicate(timeout=30)
                        self.fail(f"wrapper exited before blocked SQL; phase={phase_snapshot()} returncode={process.returncode} lock={waiting} output={_sanitized_wrapper_diagnostic(*process_output)}")
                    time.sleep(0.5)
                else:
                    self.fail(f"real migrator did not reach the HeatMapRef SQL lock boundary; phase={phase_snapshot()} lock={lock_snapshot()}")
                killed = docker.run(["container", "kill", str(migrator_id)], timeout=30)
                self.assertEqual(killed.returncode, 0, killed.stderr)
                try:
                    process_output = process.communicate(timeout=360)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process_output = process.communicate(timeout=30)
                    self.fail(f"wrapper did not reconcile after mutator interruption; phase={phase_snapshot()} returncode={process.returncode} lock={lock_snapshot()} output={_sanitized_wrapper_diagnostic(*process_output)}")
                stdout, stderr = process_output
                self.assertNotEqual(process.returncode, 0, _sanitized_wrapper_diagnostic(stdout, stderr))
                self.assertIn("migration", _sanitized_wrapper_diagnostic(stdout, stderr).lower())
                self.assertEqual(tx.store.load()["activation_operations"][operation_id]["phase"], "recovery-required")
                candidate_root = Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime"
                _inspection_runner, inspection = migrations.docker_command_runner(docker_run=docker.run, image=fixture["identity"].image, network=str(fixture["lifecycle_network"]), runtime_root=candidate_root, env_file=Path(fixture["runtime_env"]), operation_id=f"migration-reconcile-inspection-{operation_id}")
                observed = migrations.inspect_database(candidate_root, Path(fixture["runtime_env"]), inspector=inspection, allow_unfinished=True)
                observed_history = list(observed.applied)
                try:
                    migrations.validate_exact_history(observed_history, incumbent_inventory, compatibility=observed.compatibility)
                    observed_state = "incumbent" if not observed.unfinished_history else "partial-or-uncertain"
                except migrations.MigrationCompatibilityError:
                    try:
                        migrations.validate_exact_history(observed_history, candidate_inventory, compatibility=observed.compatibility)
                        observed_state = "candidate" if not observed.unfinished_history else "partial-or-uncertain"
                    except migrations.MigrationCompatibilityError:
                        observed_state = "partial-or-uncertain"
            finally:
                if process is not None and process.poll() is None:
                    process.kill()
                    try:
                        process_output = process.communicate(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process_output = process.communicate(timeout=30)
                subprocess.run(["docker", "exec", "-e", "PGPASSWORD=artifact-test-password", postgres, "psql", "-h", "127.0.0.1", "-At", "-U", "postgres", "-d", database_name, "-c", f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND application_name = '{lock_application}';"], capture_output=True, text=True, check=False, timeout=30)
            reconciled = self._run_production_wrapper(fixture, mode="reconcile", operation_id=operation_id, retry_key=retry_key, port=18082, envelope=forward)
            if observed_state == "partial-or-uncertain":
                self.assertNotEqual(reconciled.returncode, 0)
                self.assertIn("unfinished migration", reconciled.stderr.lower())
                after_refusal = tx.store.load()
                self.assertEqual(after_refusal["activation_operations"][operation_id]["phase"], "recovery-required")
                self.assertEqual(after_refusal["pointer_generation"], initial_pointer_generation)
                self.assertEqual(after_refusal["active_release"], initial_active_release)
                self.assertEqual(after_refusal["previous_known_good_release"], initial_previous_known_good_release)
            else:
                self.assertEqual(reconciled.returncode, 0, reconciled.stderr)
                final = tx.store.load()["activation_operations"][operation_id]
                self.assertEqual(final["phase"], "successful-activation")
                self.assertIn(final["migration"]["outcome"], {"applied", "already-applied"})

    APPLIED_ROWS = 'SELECT id, checksum, migration_name, started_at, finished_at, applied_steps_count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY started_at, id'

    def _partial_history_scenario(self, root: Path, nonce: str) -> tuple[dict[str, object], dict[str, object], dict[str, object]]:
        """(fixture, forward, run): the incumbent before #2216, with production's catalog drift and applied order."""
        fixture = self._fixture(root / nonce, candidate_nonce=nonce, partial_incumbent=True)
        self._prepare_fixture_database(fixture, Path(fixture["legacy_runtime"]))
        self._history_sql(fixture, 'DROP TABLE "ClanNotifyConfig";' + bootstrap.LEGACY_NOTIFY + 'ALTER TABLE "HomeAwaySyncAlertDelivery" DROP CONSTRAINT "HomeAwaySyncAlertDelivery_alertScheduleId_fkey"; DROP INDEX "DuskLedgerSourceEvent_createdAt_idx";')
        names = [row.split("|")[2] for row in self._history_sql(fixture, self.APPLIED_ROWS).splitlines()]
        self.assertNotEqual(names, sorted(names), "the fixture must apply history in a different order than the inventory")
        self.assertEqual(sorted(names), [item["name"] for item in migrations.migration_inventory(Path(fixture["legacy_runtime"]))])
        forward = self._signed_forward(fixture, f"integration-{nonce}", migration=True)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = int(probe.getsockname()[1])
        return fixture, forward, {"operation_id": forward["operation_id"], "retry_key": forward["retry_key"], "port": port, "envelope": forward["envelope"]}

    def _interrupt_migration(self, fixture: dict[str, object], run: dict[str, object], *, mode: str, table: str, kill: str) -> None:
        """Hold a lock the target migration needs, then kill the real migrator container or the whole wrapper."""
        application = f"cc-partial-lock-{secrets.token_hex(4)}"
        database = urlsplit(Path(fixture["runtime_env"]).read_text(encoding="utf-8").split("=", 1)[1].strip()).path.lstrip("/")
        waiting = f"""SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = '{table}' AND NOT l.granted"""

        def wait_for(statement: str, expected: str, seconds: int, process: subprocess.Popen[str] | None = None) -> None:
            deadline = time.monotonic() + seconds
            while (observed := self._history_sql(fixture, statement).strip()) != expected:
                if process is not None and process.poll() is not None:
                    self.fail(f"wrapper exited before the {table} boundary: {_sanitized_wrapper_diagnostic(*process.communicate(timeout=30))}")
                self.assertLess(time.monotonic(), deadline, f"{table} boundary not reached: {observed!r} != {expected!r}")
                time.sleep(0.5)

        lock = subprocess.run(["docker", "exec", "-d", "-e", "PGPASSWORD=artifact-test-password", os.environ["CC_RUNTIME_ARTIFACT_POSTGRES"], "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-c", f"SET application_name = '{application}'; BEGIN; LOCK TABLE \"{table}\" IN ROW EXCLUSIVE MODE; SELECT pg_sleep(900);"], capture_output=True, text=True, check=False, timeout=30)
        self.assertEqual(lock.returncode, 0, lock.stderr)
        process: subprocess.Popen[str] | None = None
        try:
            wait_for(f"SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_stat_activity a ON a.pid = l.pid WHERE c.relname = '{table}' AND l.granted AND a.application_name = '{application}' AND l.mode = 'RowExclusiveLock'", "1", 30)
            process = self._run_production_wrapper(fixture, mode=mode, wait=False, **run)
            assert isinstance(process, subprocess.Popen)
            wait_for(waiting, "1", 240, process)
            if kill == "migrator":
                migrator = subprocess.run(["docker", "container", "ls", "-q", "--no-trunc", "--filter", f"label=com.clashcookies.migration-operation={run['operation_id']}", "--filter", "label=com.clashcookies.migration-purpose=mutating"], capture_output=True, text=True, check=True, timeout=30).stdout.split()
                self.assertEqual(len(migrator), 1)
                subprocess.run(["docker", "kill", migrator[0]], capture_output=True, check=True, timeout=30)
            else:
                family = [process.pid]
                for parent in family:
                    family.extend(int(pid) for pid in subprocess.run(["ps", "-o", "pid=", "--ppid", str(parent)], capture_output=True, text=True, check=False, timeout=10).stdout.split())
                for pid in family:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            # A killed client leaves its server session waiting, and that session
            # would still apply the migration once the lock clears. End it first.
            self._history_sql(fixture, f"SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = '{table}' AND NOT l.granted")
            wait_for(waiting, "0", 30)
            stdout, stderr = process.communicate(timeout=120)
            self.assertNotEqual(process.returncode, 0, _sanitized_wrapper_diagnostic(stdout, stderr))
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.communicate(timeout=30)
            self._history_sql(fixture, f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '{application}'")

    def _assert_partial_history(self, fixture: dict[str, object], forward: dict[str, object], applied: list[str], unfinished: list[str]) -> None:
        incumbent = {item["name"] for item in migrations.migration_inventory(Path(fixture["legacy_runtime"]))}
        rows = self._history_sql(fixture, 'SELECT migration_name, finished_at IS NOT NULL FROM "_prisma_migrations" WHERE rolled_back_at IS NULL ORDER BY migration_name').split()
        self.assertEqual({row.split("|")[0] for row in rows if row.endswith("|t")}, incumbent | set(applied))
        self.assertEqual([row.split("|")[0] for row in rows if row.endswith("|f")], unfinished)
        state = forward["tx"].store.load()
        self.assertIsNone(state["active_release"])
        self.assertEqual(lifecycle.DockerClient().container_ids(name=str(fixture["lifecycle_container_name"]), timeout=30), [])

    def _assert_recovery_refused(self, fixture: dict[str, object], forward: dict[str, object], label: str, expected: str, **kwargs: object) -> None:
        """A refusal leaves history, both replay journals, pointers and recovery authority unchanged."""
        def observed() -> tuple[object, ...]:
            snapshot = self._durable_snapshot(fixture)
            state = forward["tx"].store.load()
            operation = state["activation_operations"][forward["operation_id"]]
            return ({path: digest for path, digest in snapshot["files"].items() if not path.endswith("retention-state.json")}, snapshot["history"], state["active_release"], state["previous_known_good_release"], state["pointer_generation"], operation["authorization_record_sha256"], operation["rollback_authorization_record_sha256"])

        before = observed()
        refused = self._run_production_wrapper(fixture, **kwargs)
        self.assertNotEqual(refused.returncode, 0, f"{label}: {refused.stdout}")
        self.assertIn(expected, refused.stderr, label)
        self.assertEqual(observed(), before, label)
        self.assertEqual(forward["tx"].store.load()["activation_operations"][forward["operation_id"]]["phase"], "recovery-required", label)
        print(f"partial-history-evidence: refused: {label}", flush=True)

    def _resolve_rolled_back(self, fixture: dict[str, object], migration: str) -> None:
        """The operator's supported Prisma resolution, from the candidate's own retained runtime."""
        root = Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime"
        command, _ = migrations.docker_command_runner(docker_run=lifecycle.DockerClient().run, image=fixture["identity"].image, network=str(fixture["lifecycle_network"]), runtime_root=root, env_file=Path(fixture["runtime_env"]), operation_id=f"resolve-{fixture['identity_digest'][:12]}")
        resolved = command(["migrate", "resolve", "--rolled-back", migration, "--schema", "prisma/schema.prisma"], None, root, 120)
        self.assertEqual(resolved.returncode, 0, resolved.stderr)

    def _assert_partial_history_recovered(self, fixture: dict[str, object], forward: dict[str, object], run: dict[str, object], applied_before: list[str], notify_before: str) -> None:
        reconciled = self._run_production_wrapper(fixture, mode="reconcile", **run)
        self.assertEqual(reconciled.returncode, 0, reconciled.stderr)
        candidate_root = Path(fixture["prepared"]) / f"candidate-{fixture['identity_digest']}" / "runtime"
        inventory = migrations.migration_inventory(candidate_root)
        applied = self._history_sql(fixture, self.APPLIED_ROWS).splitlines()
        self.assertEqual(applied[:len(applied_before)], applied_before, "already-applied history changed")
        self.assertEqual([row.split("|")[2] for row in applied[len(applied_before):]], [item["name"] for item in inventory[len(applied_before):]])
        self.assertEqual({row.split("|")[2]: row.split("|")[1] for row in applied}, {item["name"]: item["sha256"] for item in inventory})
        self.assertEqual(self._history_sql(fixture, bootstrap.STORED), notify_before)
        self.assertEqual(self._history_sql(fixture, """SELECT count(*) FROM information_schema.columns WHERE table_name = 'Roster' AND column_name = 'maximumWeight'""").strip(), "1")
        self.assertEqual(self._history_sql(fixture, """SELECT count(*) FROM pg_constraint WHERE conname = 'HomeAwaySyncAlertDelivery_alertScheduleId_fkey'""").strip(), "1")

        state = forward["tx"].store.load()
        operation = state["activation_operations"][forward["operation_id"]]
        self.assertEqual((operation["phase"], operation["migration"]["outcome"]), ("successful-activation", "applied"))
        self.assertEqual(state["active_release"], fixture["identity_digest"])
        self.assertIsNone(operation["rollback_authorization_record_sha256"])
        [container] = lifecycle.DockerClient().container_ids(name=str(fixture["lifecycle_container_name"]), timeout=30)
        # Both runtimes stay retained, so later operations can still authenticate them.
        self.assertTrue((Path(fixture["publication"]) / f"release-{fixture['identity_digest']}").is_dir())
        self.assertEqual(preparation._integrity(Path(fixture["legacy_runtime"]), maximum_bytes=preparation.MAX_LEGACY_BYTES, maximum_entries=preparation.MAX_LEGACY_ENTRIES), fixture["legacy_integrity"])

        repeated = self._run_production_wrapper(fixture, mode="reconcile", **run)
        self.assertNotEqual(repeated.returncode, 0)
        self.assertIn("not at a resumable lifecycle phase", repeated.stderr)
        after = forward["tx"].store.load()
        self.assertEqual((after["pointer_generation"], after["active_release"]), (state["pointer_generation"], state["active_release"]))
        self.assertEqual(lifecycle.DockerClient().container_ids(name=str(fixture["lifecycle_container_name"]), timeout=30), [container])
        self.assertEqual(self._history_sql(fixture, self.APPLIED_ROWS).splitlines(), applied)
        replayed = self._run_production_wrapper(fixture, mode="activate", **{**run, "operation_id": f"{run['operation_id']}-replay"})
        self.assertNotEqual(replayed.returncode, 0)
        self.assertIn("authorization replay detected", replayed.stderr)
        self.assertNotIn(f"{run['operation_id']}-replay", forward["tx"].store.load()["activation_operations"])
        print("partial-history-evidence: recovered by the same authorized operation; completed operation and replay refused", flush=True)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux partial migration recovery integration")
    def test_real_public_lifecycle_partial_history_after_normalization_recovers(self) -> None:
        """The wrapper dies inside the repair migration, then its recovery is itself interrupted one migration later."""
        with TemporaryDirectory() as directory_name:
            fixture, forward, run = self._partial_history_scenario(Path(directory_name), "partial-repair")
            try:
                notify = self._history_sql(fixture, bootstrap.UTC_MILLISECONDS)
                self._interrupt_migration(fixture, run, mode="activate", table="HomeAwaySyncAlertDelivery", kill="wrapper")
                self._assert_partial_history(fixture, forward, [NORMALIZE], [REPAIR])
                self.assertEqual(forward["tx"].store.load()["activation_operations"][forward["operation_id"]]["phase"], "incumbent-stop-observed")
                self._assert_recovery_refused(fixture, forward, "resume with an unfinished migration", "unfinished migration", mode="reconcile", **run)
                self._resolve_rolled_back(fixture, REPAIR)
                self._assert_partial_history(fixture, forward, [NORMALIZE], [])

                expected = "not the complete authenticated incumbent"
                checksum = self._history_sql(fixture, f"SELECT checksum FROM \"_prisma_migrations\" WHERE migration_name = '{NORMALIZE}'").strip()
                self._history_sql(fixture, f"UPDATE \"_prisma_migrations\" SET checksum = repeat('0', 64) WHERE migration_name = '{NORMALIZE}'")
                self._assert_recovery_refused(fixture, forward, "wrong checksum", expected, mode="reconcile", **run)
                self._history_sql(fixture, f"UPDATE \"_prisma_migrations\" SET checksum = '{checksum}', migration_name = '20261223005001_unknown' WHERE migration_name = '{NORMALIZE}'")
                self._assert_recovery_refused(fixture, forward, "unknown migration", expected, mode="reconcile", **run)
                self._history_sql(fixture, f"UPDATE \"_prisma_migrations\" SET migration_name = '{NORMALIZE}' WHERE migration_name = '20261223005001_unknown'")

                self._interrupt_migration(fixture, run, mode="reconcile", table="Roster", kill="migrator")
                self._assert_partial_history(fixture, forward, [NORMALIZE, REPAIR], [ROSTER_WEIGHT])
                self._assert_recovery_refused(fixture, forward, "second interruption left an unfinished migration", "unfinished migration", mode="reconcile", **run)
                self._resolve_rolled_back(fixture, ROSTER_WEIGHT)
                applied = self._history_sql(fixture, self.APPLIED_ROWS).splitlines()
                self._assert_partial_history_recovered(fixture, forward, run, applied, notify)
            finally:
                self._remove_runtime_containers(fixture)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux partial migration recovery integration")
    def test_real_public_lifecycle_partial_history_after_schema_repair_recovers(self) -> None:
        """The migrator dies in the last migration; signed rollback stays refused and forward recovery completes."""
        with TemporaryDirectory() as directory_name:
            fixture, forward, run = self._partial_history_scenario(Path(directory_name), "partial-roster")
            try:
                notify = self._history_sql(fixture, bootstrap.UTC_MILLISECONDS)
                self._interrupt_migration(fixture, run, mode="activate", table="Roster", kill="migrator")
                self._assert_partial_history(fixture, forward, [NORMALIZE, REPAIR], [ROSTER_WEIGHT])
                self.assertEqual(forward["tx"].store.load()["activation_operations"][forward["operation_id"]]["phase"], "recovery-required")
                self._assert_recovery_refused(fixture, forward, "resume with an unfinished migration", "unfinished migration", mode="reconcile", **run)
                self._resolve_rolled_back(fixture, ROSTER_WEIGHT)
                applied = self._history_sql(fixture, self.APPLIED_ROWS).splitlines()

                envelope, recovery_id = self._signed_recovery(fixture, forward, "compensation")
                self._assert_recovery_refused(fixture, forward, "signed rollback from partial history", "not compatible with the actual migrated database state", mode="rollback", **{**run, "retry_key": recovery_id, "envelope": envelope})

                expected = "not the complete authenticated incumbent"
                last_incumbent = migrations.migration_inventory(Path(fixture["legacy_runtime"]))[-1]["name"]
                for label, missing in (("gap before an applied migration", NORMALIZE), ("missing incumbent migration", last_incumbent)):
                    self._history_sql(fixture, f"UPDATE \"_prisma_migrations\" SET rolled_back_at = now() WHERE migration_name = '{missing}'")
                    self._assert_recovery_refused(fixture, forward, label, expected, mode="reconcile", **run)
                    self._history_sql(fixture, f"UPDATE \"_prisma_migrations\" SET rolled_back_at = NULL WHERE migration_name = '{missing}'")
                self.assertEqual(self._history_sql(fixture, self.APPLIED_ROWS).splitlines(), applied)
                self._assert_partial_history_recovered(fixture, forward, run, applied, notify)
            finally:
                self._remove_runtime_containers(fixture)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_three_successive_activations_and_subsequent_rollback(self) -> None:
        """Drive three generations, then rollback the authenticated incumbent."""
        with TemporaryDirectory() as directory_name:
            base = self._fixture(Path(directory_name) / "successive-0", candidate_nonce="successive-0")
            fixture = base
            candidates = [base]
            for index in (1, 2):
                imported = self._import_candidate_into_store(base, self._fixture(Path(directory_name) / f"successive-{index}", candidate_nonce=f"successive-{index}", legacy_baseline=base))
                candidates.append(imported)
            for index, fixture in enumerate(candidates):
                tx = self._transaction(fixture)
                result = self._forward_to_health(tx, fixture, f"integration-successive-{index}", f"integration-successive-retry-{index}")
                tx.advance(f"integration-successive-{index}", "successful-activation")
                self.assertEqual(tx.store.load()["active_release"], fixture["identity_digest"])
                self.assertEqual(result["operation"]["candidate_release"], fixture["identity_digest"])
            state = tx.store.load()
            self.assertEqual(state["active_release"], candidates[-1]["identity_digest"])
            self.assertEqual(state["previous_known_good_release"], candidates[-2]["identity_digest"])
            self.assertEqual(state["releases"][candidates[0]["identity_digest"]]["roles"], ["retired"])
            operation = state["activation_operations"]["integration-successive-2"]
            fixture.update({"incumbent_release": operation["incumbent_release"], "previous_known_good_release": operation["previous_known_good_release"]})
            recovery, _ = self._activation_authorization(fixture, "integration-successive-2", "integration-successive-recovery", state["pointer_generation"], operation["rollback_target"], "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback("integration-successive-2", recovery)
            tx.consume_rollback("integration-successive-2", recovery)
            tx.observe("integration-successive-2", phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": operation["rollback_target"]})
            tx.advance("integration-successive-2", "successful-rollback")
            final = tx.store.load()
            self.assertEqual(final["active_release"], operation["rollback_target"])
            self.assertEqual(final["releases"][candidates[-1]["identity_digest"]]["roles"], ["retired"])
            inventory = tx.store.inventory()
            retired = next(item for item in inventory["known"] if item["identity_sha256"] == candidates[-1]["identity_digest"])
            self.assertFalse(retired["eligible"])
            gc = tx.store.garbage_collect(execute=True)
            self.assertNotIn(candidates[-1]["identity_digest"], gc["deleted"])
            self.assertIn(candidates[-1]["identity_digest"], gc["protected"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_failed_runtime_observations_compensate(self) -> None:
        """Compensate both failed incumbent stop and failed candidate health."""
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            operation_id = "integration-failed-start"
            result = self._forward_to_health(tx, fixture, operation_id, "integration-failed-forward", stop_outcome="failed")
            operation = result["operation"]
            state = tx.store.load()
            fixture.update({"incumbent_release": operation["incumbent_release"], "previous_known_good_release": operation["previous_known_good_release"]})
            recovery, _ = self._activation_authorization(fixture, operation_id, "integration-failed-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "compensation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback(operation_id, recovery)
            tx.consume_rollback(operation_id, recovery)
            tx.observe(operation_id, phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "successful-rollback")
            final = tx.store.load()
            self.assertIsNone(final["active_release"])
            self.assertEqual(final["releases"][fixture["identity_digest"]]["roles"], ["retired"])

            health_base = self._fixture(Path(directory_name) / "failed-health-incumbent", candidate_nonce="failed-health-incumbent")
            health_tx = self._transaction(health_base)
            self._forward_to_health(health_tx, health_base, "integration-authenticated-incumbent", "integration-authenticated-incumbent-forward")
            health_tx.advance("integration-authenticated-incumbent", "successful-activation")
            health_fixture = self._import_candidate_into_store(health_base, self._fixture(Path(directory_name) / "failed-health-candidate", candidate_nonce="failed-health-candidate", legacy_baseline=health_base))
            health_tx = self._transaction(health_fixture)
            health_operation_id = "integration-failed-health"
            health_result = self._forward_to_health(health_tx, health_fixture, health_operation_id, "integration-failed-health-forward", health_outcome="failed")
            health_operation = health_result["operation"]
            health_state = health_tx.store.load()
            health_fixture.update({"incumbent_release": health_operation["incumbent_release"], "previous_known_good_release": health_operation["previous_known_good_release"]})
            health_tx.advance(health_operation_id, "recovery-required")
            health_recovery, _ = self._activation_authorization(health_fixture, health_operation_id, "integration-failed-health-recovery", health_state["pointer_generation"], health_operation["rollback_target"], "compensation", "activation-recovery")
            health_fixture["activation_journal"].reserve(health_recovery, health_fixture["identity"], health_fixture["allowlist"], health_fixture["trust"], operation="activation-recovery")
            health_tx.begin_rollback(health_operation_id, health_recovery)
            health_tx.consume_rollback(health_operation_id, health_recovery)
            health_tx.observe(health_operation_id, phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": health_operation["rollback_target"]})
            health_tx.advance(health_operation_id, "successful-rollback")
            self.assertEqual(health_tx.store.load()["active_release"], health_operation["rollback_target"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_reconciliation_and_interrupted_rollback(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            operation_id = "integration-reconcile-forward"
            result = self._forward_to_health(tx, fixture, operation_id, "integration-reconcile-forward", consume_forward=False)
            envelope = result["envelope"]
            # Kill the actual coordinator after its replay-journal commit but
            # before retention transition publication.
            read_fd, write_fd = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read_fd)
                original_transition = tx.store.transition_activation
                def kill_after_journal(*args, **kwargs):
                    if kwargs.get("phase") == "authorization-consumed":
                        os.kill(os.getpid(), 9)
                    return original_transition(*args, **kwargs)
                tx.store.transition_activation = kill_after_journal  # type: ignore[method-assign]
                try:
                    tx.consume(operation_id, envelope)
                except BaseException:
                    os._exit(6)
            os.close(write_fd)
            _, status = os.waitpid(child, 0)
            os.close(read_fd)
            self.assertEqual(os.waitstatus_to_exitcode(status), -9)
            tx.reconcile(operation_id, envelope, now=datetime.now(timezone.utc) + timedelta(days=2))
            self.assertEqual(tx.store.load()["activation_operations"][operation_id]["phase"], "authorization-consumed")
            tx.advance(operation_id, "incumbent-stop-intent")
            tx.observe(operation_id, phase="incumbent-stop-observed", outcome="stopped", details={"subject": "incumbent", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "candidate-start-intent")
            tx.observe(operation_id, phase="candidate-start-observed", outcome="started", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.observe(operation_id, phase="candidate-health-verified", outcome="healthy", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.advance(operation_id, "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, operation_id, "integration-reconcile-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback(operation_id, recovery)
            read_fd, write_fd = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read_fd)
                tx.store.transition_activation = lambda *args, **kwargs: os.kill(os.getpid(), 9)  # type: ignore[method-assign]
                try:
                    tx.consume_rollback(operation_id, recovery)
                except BaseException:
                    os._exit(7)
            os.close(write_fd)
            _, status = os.waitpid(child, 0)
            os.close(read_fd)
            self.assertEqual(os.waitstatus_to_exitcode(status), -9)
            tx.reconcile_rollback(operation_id, recovery, now=datetime.now(timezone.utc) + timedelta(days=2))
            tx.observe(operation_id, phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "successful-rollback")
            self.assertIsNone(tx.store.load()["active_release"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_forward_authority_failure_leaves_delivery_reserved(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-ordering", "integration-ordering", consume_forward=False)
            envelope = result["envelope"]
            tx.consume("integration-ordering", envelope)
            activation_entries = [path for path in fixture["activation_journal"].root.glob("*.json")]
            self.assertEqual(len(activation_entries), 1)
            activation_entries[0].unlink()

            with self.assertRaisesRegex(provenance.ProvenanceError, "authorization replay entry is missing"):
                tx.advance("integration-ordering", "incumbent-stop-intent")

            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release")["state"], "reserved")
            self.assertIsNone(tx.store.load()["activation_operations"]["integration-ordering"]["delivery_consumption"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_terminal_rollback_reconciliation_requires_durable_retry(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-terminal-retry", "integration-terminal-forward")
            tx.advance("integration-terminal-retry", "successful-activation")
            state = tx.store.load()
            pointer_generation = state["pointer_generation"]
            delivery_evidence = state["activation_operations"]["integration-terminal-retry"]["delivery_consumption"]
            retried_activation = tx.advance("integration-terminal-retry", "successful-activation")
            self.assertEqual(retried_activation["phase"], "successful-activation")
            self.assertEqual(tx.store.load()["pointer_generation"], pointer_generation)
            self.assertEqual(tx.store.load()["activation_operations"]["integration-terminal-retry"]["delivery_consumption"], delivery_evidence)
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-terminal-retry", "integration-terminal-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback("integration-terminal-retry", recovery)
            tx.consume_rollback("integration-terminal-retry", recovery)
            tx.observe("integration-terminal-retry", phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance("integration-terminal-retry", "successful-rollback")

            with patch.object(tx.store, "_fsync_state_file", side_effect=retention.RetentionError("persistent state-file fsync failure")) as state_fsync:
                with self.assertRaises(retention.RetentionError):
                    tx.reconcile_rollback("integration-terminal-retry", recovery)
                state_fsync.assert_called_once_with()
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent state-directory fsync failure")) as directory_fsync:
                with self.assertRaises(retention.RetentionError):
                    tx.reconcile_rollback("integration-terminal-retry", recovery)
                directory_fsync.assert_called_once_with(tx.store.root, required=True)

            fresh = self._transaction(fixture)
            fresh.reconcile_rollback("integration-terminal-retry", recovery)
            with patch.object(fresh.store, "_fsync_state_file", side_effect=retention.RetentionError("persistent terminal retry fsync failure")) as state_fsync:
                with self.assertRaises(retention.RetentionError):
                    fresh.advance("integration-terminal-retry", "successful-rollback")
                state_fsync.assert_called_once_with()
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent terminal retry directory failure")) as directory_fsync:
                with self.assertRaises(retention.RetentionError):
                    fresh.advance("integration-terminal-retry", "successful-rollback")
                directory_fsync.assert_called_once_with(fresh.store.root, required=True)
            self._transaction(fixture).advance("integration-terminal-retry", "successful-rollback")

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_pending_rollback_authorization_retries_durably_after_rename(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-pending-rollback", "integration-pending-forward")
            tx.advance("integration-pending-rollback", "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-pending-rollback", "integration-pending-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")

            # os.replace has already published the pending authorization when
            # the directory durability boundary fails.  The exact retry must
            # re-fsync that existing record without rebinding authority.
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("rename-before-directory-fsync interruption")):
                with self.assertRaises(retention.RetentionError):
                    tx.begin_rollback("integration-pending-rollback", recovery)
            pending = tx.store.load()["activation_operations"]["integration-pending-rollback"]
            self.assertEqual(pending["phase"], "compensation-authorization-consumption-pending")
            bound_retry = pending["rollback_retry_key"]
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent pending rollback directory failure")):
                with self.assertRaises(retention.RetentionError):
                    tx.begin_rollback("integration-pending-rollback", recovery)
            retried = self._transaction(fixture).begin_rollback("integration-pending-rollback", recovery)
            self.assertEqual(retried["phase"], "compensation-authorization-consumption-pending")
            self.assertEqual(retried["rollback_retry_key"], bound_retry)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_failed_rollback_recovers_with_same_authority(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-failed-rollback", "integration-failed-forward")
            tx.advance("integration-failed-rollback", "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-failed-rollback", "integration-failed-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback("integration-failed-rollback", recovery)
            tx.consume_rollback("integration-failed-rollback", recovery)
            tx.observe("integration-failed-rollback", phase="rollback-observed", outcome="failed", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance("integration-failed-rollback", "recovery-required")
            failed = tx.store.load()["activation_operations"]["integration-failed-rollback"]
            self.assertEqual(failed["phase"], "recovery-required")
            self.assertEqual(failed["intent"]["recovery_phase"], "rollback-observed")

            resumed = tx.begin_rollback("integration-failed-rollback", recovery)
            self.assertEqual(resumed["phase"], "rollback-intent")
            self.assertEqual(resumed["rollback_authorization_id"], failed["rollback_authorization_id"])
            tx.observe("integration-failed-rollback", phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance("integration-failed-rollback", "successful-rollback")
            self.assertIsNone(tx.store.load()["active_release"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_direct_consumption_requires_durable_intent_and_reconciles_delivery(self) -> None:
        # A visible intent after os.replace is not enough for a fresh
        # coordinator to burn replay authority while its directory fsync is
        # still failing.
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "forward")
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-direct-forward", "integration-direct-forward", consume_forward=False)
            envelope = result["envelope"]
            before = tx.store.load()
            pointers = (before["active_release"], before["previous_known_good_release"], before["pointer_generation"])
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("forward intent rename-before-directory-fsync")):
                with self.assertRaises(retention.RetentionError):
                    tx.consume("integration-direct-forward", envelope)
            self.assertEqual(tx.store.load()["activation_operations"]["integration-direct-forward"]["phase"], "authorization-consumption-pending")
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent forward intent durability failure")):
                with self.assertRaises(retention.RetentionError):
                    self._transaction(fixture).consume("integration-direct-forward", envelope)
            self.assertEqual(fixture["activation_journal"].inspect(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")["state"], "reserved")
            state = tx.store.load()
            self.assertEqual((state["active_release"], state["previous_known_good_release"], state["pointer_generation"]), pointers)
            consumed = self._transaction(fixture).consume("integration-direct-forward", envelope)
            self.assertEqual(consumed["phase"], "authorization-consumed")

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "rollback")
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-direct-rollback", "integration-direct-rollback-forward")
            tx.advance("integration-direct-rollback", "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-direct-rollback", "integration-direct-rollback-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("rollback intent rename-before-directory-fsync")):
                with self.assertRaises(retention.RetentionError):
                    tx.begin_rollback("integration-direct-rollback", recovery)
            pending = tx.store.load()["activation_operations"]["integration-direct-rollback"]
            self.assertEqual(pending["phase"], "compensation-authorization-consumption-pending")
            pointers = (tx.store.load()["active_release"], tx.store.load()["previous_known_good_release"], tx.store.load()["pointer_generation"])
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent rollback intent durability failure")):
                with self.assertRaises(retention.RetentionError):
                    self._transaction(fixture).consume_rollback("integration-direct-rollback", recovery)
            self.assertEqual(fixture["activation_journal"].inspect(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")["state"], "reserved")
            state = tx.store.load()
            self.assertEqual((state["active_release"], state["previous_known_good_release"], state["pointer_generation"]), pointers)
            consumed = self._transaction(fixture).consume_rollback("integration-direct-rollback", recovery)
            self.assertEqual(consumed["phase"], "rollback-intent")

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "delivery")
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-direct-delivery", "integration-direct-delivery-forward", consume_forward=False)
            envelope = result["envelope"]
            before = tx.store.load()
            pointers = (before["active_release"], before["previous_known_good_release"], before["pointer_generation"])
            # The original authorization-consumed publication is visible
            # after os.replace, but its parent-directory fsync fails.  A
            # fresh coordinator must not use that visible record to consume
            # delivery authority while the fault persists.
            real_fsync_directory = retention._fsync_directory
            state_path = fixture["publication"] / retention.STATE_FILENAME
            phase_fault, phase_fault_state = _phase_selective_retention_fsync_fault(real_fsync_directory, fixture["publication"], state_path, "integration-direct-delivery")
            with patch.object(retention, "_fsync_directory", side_effect=phase_fault):
                with self.assertRaises(retention.RetentionError):
                    tx.consume("integration-direct-delivery", envelope)
            interrupted_activation = tx.store.load()["activation_operations"]["integration-direct-delivery"]
            self.assertEqual(phase_fault_state["fault_triggered"], 1)
            self.assertIn("authorization-consumption-pending", phase_fault_state["observed_phases"])
            self.assertIn("authorization-consumed", phase_fault_state["observed_phases"])
            self.assertEqual(interrupted_activation["phase"], "authorization-consumed")
            self.assertEqual(fixture["activation_journal"].inspect(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward", allow_consumed=True)["state"], "consumed")
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release")["state"], "reserved")
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent delivery intent durability failure")):
                with self.assertRaises(retention.RetentionError):
                    self._transaction(fixture).advance("integration-direct-delivery", "incumbent-stop-intent")
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release")["state"], "reserved")
            state = tx.store.load()
            self.assertEqual((state["active_release"], state["previous_known_good_release"], state["pointer_generation"]), pointers)
            advanced = self._transaction(fixture).advance("integration-direct-delivery", "incumbent-stop-intent")
            self.assertEqual(advanced["phase"], "incumbent-stop-intent")
            self.assertIsNotNone(advanced["delivery_consumption"])

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "delivery-reconcile")
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-delivery-reconcile", "integration-delivery-reconcile-forward", consume_forward=False)
            envelope = result["envelope"]
            tx.consume("integration-delivery-reconcile", envelope)
            with patch.object(tx.store, "record_delivery_consumption", side_effect=activation.ActivationError("interrupted before retention delivery proof publication")):
                with self.assertRaises(activation.ActivationError):
                    tx.advance("integration-delivery-reconcile", "incumbent-stop-intent")
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], fixture["identity"], fixture["allowlist"], fixture["trust"], operation="forward-release", allow_consumed=True)["state"], "consumed")
            interrupted = tx.store.load()["activation_operations"]["integration-delivery-reconcile"]
            self.assertIsNone(interrupted["delivery_consumption"])
            reconciled = self._transaction(fixture).advance("integration-delivery-reconcile", "incumbent-stop-intent")
            self.assertEqual(reconciled["phase"], "incumbent-stop-intent")
            self.assertIsNotNone(reconciled["delivery_consumption"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_rejects_substituted_historical_terminal_observations(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-terminal-validation", "integration-terminal-validation-forward")
            tx.advance("integration-terminal-validation", "successful-activation")
            state_path = fixture["publication"] / retention.STATE_FILENAME
            original = state_path.read_bytes()
            mutations = (
                ("wrong subject", lambda operation: operation["observations"]["incumbent-stop-observed"].update({"subject": "candidate", "subject_release": fixture["identity_digest"], "details": {"subject": "candidate", "subject_release": fixture["identity_digest"]}})),
                ("wrong release", lambda operation: operation["observations"]["candidate-start-observed"].update({"subject_release": retention.LEGACY_BASELINE_ID, "details": {"subject": "candidate", "subject_release": retention.LEGACY_BASELINE_ID}})),
                ("wrong operation", lambda operation: operation["observations"]["candidate-health-verified"].update({"operation_id": "other-operation"})),
                ("wrong runtime identity", lambda operation: operation["observations"]["candidate-health-verified"].update({"runtime_identity_sha256": "f" * 64})),
                ("wrong observation phase", lambda operation: operation["observations"]["candidate-health-verified"].update({"phase": "candidate-start-observed"})),
                ("missing prerequisite", lambda operation: operation["observations"].pop("candidate-start-observed")),
            )
            for label, mutate in mutations:
                with self.subTest(label):
                    state = json.loads(original.decode("utf-8"))
                    mutate(state["activation_operations"]["integration-terminal-validation"])
                    state_path.write_bytes(retention._canonical(state) + b"\n")
                    with self.assertRaises(retention.RetentionError):
                        retention.RetentionStore(fixture["publication"], repository_root=fixture["checkout"], require_durable=True).load()
            state_path.write_bytes(original)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_rejects_mutated_terminal_rollback_and_recovery_records(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "terminal")
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-rollback-validation", "integration-rollback-validation-forward")
            tx.advance("integration-rollback-validation", "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-rollback-validation", "integration-rollback-validation-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback("integration-rollback-validation", recovery)
            tx.consume_rollback("integration-rollback-validation", recovery)
            tx.observe("integration-rollback-validation", phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance("integration-rollback-validation", "successful-rollback")
            state_path = fixture["publication"] / retention.STATE_FILENAME
            terminal_original = state_path.read_bytes()
            terminal_mutations = (
                ("missing forward evidence", lambda operation: operation.update({"forward_consumption": None})),
                ("mutated rollback binding", lambda operation: operation.update({"rollback_retry_key": "wrong-retry"})),
                ("mutated rollback observation", lambda operation: operation["observations"]["rollback-observed"].update({"subject_release": fixture["identity_digest"], "details": {"subject": "rollback-target", "subject_release": fixture["identity_digest"]}})),
            )
            for label, mutate in terminal_mutations:
                with self.subTest(record="terminal rollback", label=label):
                    state = json.loads(terminal_original.decode("utf-8"))
                    mutate(state["activation_operations"]["integration-rollback-validation"])
                    state_path.write_bytes(retention._canonical(state) + b"\n")
                    with self.assertRaises(retention.RetentionError):
                        retention.RetentionStore(fixture["publication"], repository_root=fixture["checkout"], require_durable=True).load()
            state_path.write_bytes(terminal_original)

        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name) / "recovery")
            tx = self._transaction(fixture)
            self._forward_to_health(tx, fixture, "integration-recovery-validation", "integration-recovery-validation-forward")
            tx.advance("integration-recovery-validation", "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, "integration-recovery-validation", "integration-recovery-validation-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback("integration-recovery-validation", recovery)
            tx.consume_rollback("integration-recovery-validation", recovery)
            tx.observe("integration-recovery-validation", phase="rollback-observed", outcome="failed", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance("integration-recovery-validation", "recovery-required")
            state_path = fixture["publication"] / retention.STATE_FILENAME
            recovery_original = state_path.read_bytes()
            recovery_mutations = (
                ("changed resume phase", lambda operation: operation["intent"].update({"recovery_phase": "candidate-health-verified"})),
                ("removed failed rollback evidence", lambda operation: operation["observations"].pop("rollback-observed")),
            )
            for label, mutate in recovery_mutations:
                with self.subTest(record="recovery-required", label=label):
                    state = json.loads(recovery_original.decode("utf-8"))
                    mutate(state["activation_operations"]["integration-recovery-validation"])
                    state_path.write_bytes(retention._canonical(state) + b"\n")
                    with self.assertRaises(retention.RetentionError):
                        retention.RetentionStore(fixture["publication"], repository_root=fixture["checkout"], require_durable=True).load()
            state_path.write_bytes(recovery_original)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_subprocess_termination_at_journal_boundaries(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            operation_id = "integration-process-forward"
            state = tx.store.load()
            fixture.update({"forward_retry_key": "integration-process-forward", "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            forward, _ = self._activation_authorization(fixture, operation_id, "integration-process-forward", state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward")
            fixture["activation_journal"].reserve(forward, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
            read_fd, write_fd = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read_fd)
                try:
                    tx.begin(operation_id=operation_id, retry_key="integration-process-forward", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=forward, rollback_target=retention.LEGACY_BASELINE_ID)
                    os.write(write_fd, b"begun")
                    os._exit(0)
                except BaseException:
                    os._exit(2)
            os.close(write_fd)
            self.assertEqual(os.read(read_fd, 5), b"begun")
            _, status = os.waitpid(child, 0)
            os.close(read_fd)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)
            tx.consume(operation_id, forward)
            tx.advance(operation_id, "incumbent-stop-intent")
            tx.observe(operation_id, phase="incumbent-stop-observed", outcome="stopped", details={"subject": "incumbent", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "candidate-start-intent")
            tx.observe(operation_id, phase="candidate-start-observed", outcome="started", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.observe(operation_id, phase="candidate-health-verified", outcome="healthy", details={"subject": "candidate", "subject_release": fixture["identity_digest"]})
            tx.advance(operation_id, "successful-activation")
            state = tx.store.load()
            fixture.update({"incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID})
            recovery, _ = self._activation_authorization(fixture, operation_id, "integration-process-recovery", state["pointer_generation"], retention.LEGACY_BASELINE_ID, "post-activation", "activation-recovery")
            fixture["activation_journal"].reserve(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
            tx.begin_rollback(operation_id, recovery)
            read_fd, write_fd = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read_fd)
                try:
                    tx.journal.consume(recovery, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-recovery")
                    os.write(write_fd, b"consumed")
                    os._exit(0)
                except BaseException:
                    os._exit(3)
            os.close(write_fd)
            self.assertEqual(os.read(read_fd, 8), b"consumed")
            _, status = os.waitpid(child, 0)
            os.close(read_fd)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)
            tx.reconcile_rollback(operation_id, recovery)
            tx.observe(operation_id, phase="rollback-observed", outcome="healthy", details={"subject": "rollback-target", "subject_release": retention.LEGACY_BASELINE_ID})
            tx.advance(operation_id, "successful-rollback")
            self.assertIsNone(tx.store.load()["active_release"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_lock_durability_and_gc_boundaries(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            state = tx.store.load()
            fixture.update({"forward_retry_key": "integration-fsync-forward", "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            envelope, _ = self._activation_authorization(fixture, "integration-fsync", "integration-fsync-forward", state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward")
            fixture["activation_journal"].reserve(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")
            retry_workspaces_before = {path.name for path in fixture["prepared"].glob(".retry-*")}
            with patch.object(retention, "assess_storage", return_value=SimpleNamespace(status="FAIL")):
                with self.assertRaises(activation.ActivationError):
                    tx.begin(operation_id="integration-resource-denial", retry_key="integration-resource-denial", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
            self.assertEqual(retry_workspaces_before, {path.name for path in fixture["prepared"].glob(".retry-*")})
            self.assertEqual(fixture["activation_journal"].inspect(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")["state"], "reserved")
            read_fd, write_fd = os.pipe()
            child = os.fork()
            if child == 0:
                os.close(read_fd)
                try:
                    with preparation._operation_lock(fixture["deployment_lock"]):
                        os.write(write_fd, b"locked")
                        time.sleep(0.25)
                    os._exit(0)
                except BaseException:
                    os._exit(4)
            os.close(write_fd)
            self.assertEqual(os.read(read_fd, 6), b"locked")
            with tx._locked():
                pass
            _, status = os.waitpid(child, 0)
            os.close(read_fd)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)
            with patch.object(retention, "_fsync_directory", side_effect=OSError("injected filesystem durability failure")):
                with self.assertRaises(retention.RetentionError):
                    tx.begin(operation_id="integration-fsync", retry_key="integration-fsync-forward", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
            state = tx.store.load()
            self.assertEqual(state["active_release"], None)
            self.assertEqual(state["activation_operations"]["integration-fsync"]["phase"], "validated-intent")
            self.assertIn("recovery-protected", state["releases"][fixture["identity_digest"]]["roles"])
            with self.assertRaises(activation.ActivationError):
                tx.advance("integration-fsync", "successful-activation")
            self.assertEqual(fixture["activation_journal"].inspect(envelope, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward")["state"], "reserved")
            retried = tx.begin(operation_id="integration-fsync", retry_key="integration-fsync-forward", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
            self.assertEqual(retried["phase"], "validated-intent")

            state_bytes = tx.store.state_path.read_bytes()
            malformed = json.loads(state_bytes.decode("utf-8"))
            malformed["activation_operations"]["integration-fsync"]["delivery_consumption"] = {"operation_id": "wrong"}
            tx.store.state_path.write_bytes(retention._canonical(malformed) + b"\n")
            with self.assertRaises(retention.RetentionError):
                tx.store.load()
            tx.store.state_path.write_bytes(state_bytes)
            malformed = json.loads(state_bytes.decode("utf-8"))
            malformed["activation_operations"]["integration-fsync"]["phase"] = "incumbent-stop-observed"
            malformed["activation_operations"]["integration-fsync"]["observations"]["incumbent-stop-observed"] = {"contract": "clashcookies.activation-observation", "version": 1, "subject": "candidate", "subject_release": fixture["identity_digest"]}
            tx.store.state_path.write_bytes(retention._canonical(malformed) + b"\n")
            with self.assertRaises(retention.RetentionError):
                tx.store.load()
            tx.store.state_path.write_bytes(state_bytes)
            gc = tx.store.garbage_collect(execute=True)
            self.assertEqual(gc["deleted"], [])
            self.assertIn(fixture["identity_digest"], gc["protected"])

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_fsync_failure_requires_durable_retry(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-fsync-retry", "integration-fsync-retry", consume_forward=False)
            envelope = result["envelope"]
            original_fsync = retention._fsync_directory
            with patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("persistent directory fsync failure")):
                with self.assertRaises(retention.RetentionError):
                    tx.begin(operation_id="integration-fsync-retry", retry_key="integration-fsync-retry", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
                with self.assertRaises(retention.RetentionError):
                    tx.begin(operation_id="integration-fsync-retry", retry_key="integration-fsync-retry", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
            with patch.object(retention, "_fsync_directory", wraps=original_fsync) as fsync:
                tx.begin(operation_id="integration-fsync-retry", retry_key="integration-fsync-retry", identity_sha256=fixture["identity_digest"], preparation_metadata_sha256=fixture["metadata_digest"], envelope=envelope, rollback_target=retention.LEGACY_BASELINE_ID)
                self.assertGreaterEqual(fsync.call_count, 1)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_delivery_proof_is_required_before_disruption(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-delivery-gate", "integration-delivery-gate", consume_forward=False)
            envelope = result["envelope"]
            tx.consume("integration-delivery-gate", envelope)
            operation = tx.store.load()["activation_operations"]["integration-delivery-gate"]
            authority = tx._consumed_authority(operation, recovery=False)
            with self.assertRaises(retention.RetentionError):
                tx.store.transition_activation("integration-delivery-gate", phase="incumbent-stop-intent", expected_phase="authorization-consumed", authority=authority)
            identity = fixture["identity"]
            self.assertEqual(fixture["delivery_journal"].inspect(fixture["delivery_envelope"], identity, fixture["allowlist"], fixture["trust"], operation="forward-release")["state"], "reserved")

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1", "mandatory Linux coordinator integration")
    def test_real_coordinator_rejects_semantically_incomplete_persisted_activation(self) -> None:
        with TemporaryDirectory() as directory_name:
            fixture = self._fixture(Path(directory_name))
            tx = self._transaction(fixture)
            result = self._forward_to_health(tx, fixture, "integration-state-validation", "integration-state-validation", consume_forward=False)
            tx.consume("integration-state-validation", result["envelope"])
            state_path = fixture["publication"] / retention.STATE_FILENAME
            original = json.loads(state_path.read_text(encoding="utf-8"))
            mutations = (
                ("wrong retry identity", lambda operation: operation["forward_consumption"].update({"retry_key": "wrong-retry"})),
                ("wrong scope", lambda operation: operation["forward_consumption"].update({"scope": "activation-recovery"})),
                ("missing health prerequisite", lambda operation: operation.update({"phase": "successful-activation", "observations": {}})),
            )
            for label, mutate in mutations:
                with self.subTest(label=label):
                    state = json.loads(json.dumps(original))
                    mutate(state["activation_operations"]["integration-state-validation"])
                    state_path.write_bytes(retention._canonical(state) + b"\n")
                    with self.assertRaises(retention.RetentionError):
                        retention.RetentionStore(fixture["publication"], repository_root=fixture["checkout"], require_durable=True).load()

class RoutineAuthorizationPolicyFixtureTests(unittest.TestCase):
    def test_installed_routine_key_fixture_loads_through_receiver_policy_loader(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, publication, prepared, custody = (root / name for name in ("checkout", "publication", "prepared", "custody"))
            for path in (checkout, publication, prepared, custody):
                path.mkdir(mode=0o700)
            journal_path = root / "activation-journal"
            journal_path.mkdir(mode=0o700)
            trusted_root = custody / "trusted-root.jsonl"
            trusted_root.write_text("test trust root\n", encoding="utf-8")
            trusted_root.chmod(0o600)
            public_key_path = custody / "owner-public.pem"
            public_key_path.write_bytes(b"fixture public key\n")
            public_key_path.chmod(0o600)
            routine_public_key_path = custody / "routine-public.pem"
            routine_public_key_path.write_bytes(b"fixture routine public key\n")
            routine_public_key_path.chmod(0o600)
            allowlist_path = custody / "revision-allowlist.json"
            allowlist = provenance.AuthorizationRevisionAllowlist(
                provenance.RELEASE_PRODUCER_WORKFLOW, ("2" * 40,),
                provenance.RELEASE_SIGNER_WORKFLOW, ("3" * 40,),
            )
            _write_test_authorization_allowlist(allowlist_path, allowlist)
            policy_path = custody / "receiver-authorization-policy.json"
            base_trust = provenance.AuthorizationTrustConfig(public_key_path, "integration-key", "a" * 64, checkout)
            policy_path.write_bytes(provenance._canonical_json({
                "contract": "clashcookies.receiver-authorization-policy", "version": 1,
                "repository": provenance.RELEASE_REPOSITORY, "destination": str(publication),
                "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
                "authorization_context": provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
                "public_key_path": str(public_key_path), "key_id": base_trust.expected_key_id,
                "key_fingerprint": base_trust.expected_public_key_sha256,
                "allowlist_path": str(allowlist_path), "journal_path": str(journal_path),
            }) + b"\n")
            policy_path.chmod(0o600)
            identity = provenance.TrustedReleaseIdentity(
                repository=provenance.RELEASE_REPOSITORY,
                repository_id=provenance.RELEASE_REPOSITORY_ID,
                repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
                source_ref=provenance.RELEASE_SOURCE_REF, source_sha="1" * 40,
                event=provenance.RELEASE_EVENT,
                producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW, producer_revision="2" * 40,
                signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW, signer_revision="3" * 40,
                run_id=123, run_attempt=1, artifact_id=456,
                artifact_name=provenance.expected_artifact_name(123, 1),
                artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
                artifact_service_zip_sha256="4" * 64, artifact_service_zip_bytes=123,
                archive_name=f"clashcookies-runtime-{'1' * 40}.tar.gz",
                archive_sha256="5" * 64, archive_bytes=456,
                platform=provenance.RELEASE_PLATFORM, image=provenance.RELEASE_IMAGE,
                image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
                authorization_context=provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
            )
            routine_trust = provenance.AuthorizationTrustConfig(routine_public_key_path, "integration-routine-key", "b" * 64, checkout)
            fixture = {"identity": identity, "custody": custody, "checkout": checkout, "policy_path": policy_path, "trust": base_trust}
            with patch.object(sys.modules[__name__], "_sign_record", return_value=({}, routine_trust)):
                DurableActivationIntegrationTests._install_fixture_routine_key(fixture)
            with patch.dict(os.environ, {preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path)}):
                loaded_trust, loaded_allowlist, _, loaded_journal_path = preparation._load_policy(
                    policy_path, checkout, publication, prepared, trusted_root,
                )
            self.assertEqual(loaded_trust.routine_key_id, "integration-routine-key")
            self.assertEqual(loaded_trust.routine_public_key_path, routine_public_key_path)
            self.assertEqual(loaded_allowlist, allowlist)
            self.assertEqual(loaded_journal_path, journal_path)


if __name__ == "__main__":
    unittest.main()
