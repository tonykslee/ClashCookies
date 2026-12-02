#!/usr/bin/env python3
"""Thin production-wrapper boundary for the completed immutable lifecycle.

The wrapper selects this adapter explicitly through CC_IMMUTABLE_RUNTIME_MODE.
This module does not select a release, mint authority, or own durable state. It
only loads the exact retained identity, preparation record, signed envelope,
trust policy, replay journals, and runtime configuration before delegating to
the existing preparation/transaction/lifecycle owners.
"""

from __future__ import annotations

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any

import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import immutable_runtime_preparation as preparation
import runtime_artifact_provenance as provenance
import migration_compatibility as migrations


MAX_INPUT_BYTES = 4 * 1024 * 1024
MODE_ENV = "CC_IMMUTABLE_RUNTIME_MODE"
IDENTITY_ENV = "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256"
METADATA_ENV = "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256"
OPERATION_ENV = "CC_IMMUTABLE_RUNTIME_OPERATION_ID"
RETRY_ENV = "CC_IMMUTABLE_RUNTIME_RETRY_KEY"
AUTHORIZATION_ENV = "CC_IMMUTABLE_RUNTIME_AUTHORIZATION_FILE"
ACTIVATION_JOURNAL_ENV = "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL"
PUBLICATION_ENV = "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT"
PREPARED_ENV = "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT"
REPOSITORY_ENV = "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT"
TRUSTED_ROOT_ENV = "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT"
TRUSTED_ROOT_VERSION_ENV = "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION"
LEGACY_SOURCE_ENV = "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE"
REQUEST_ID_ENV = "CC_IMMUTABLE_RUNTIME_REQUEST_ID"
REQUEST_ROOT_ENV = "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT"
APPROVED_MAIN_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA"
RECEIVER_TRUSTED_ROOT_ENV = "CC_RECEIVER_TRUSTED_ROOT"
RECEIVER_ACTIVATION_JOURNAL_ENV = "CC_RECEIVER_ACTIVATION_JOURNAL"
REQUEST_MAX_BYTES = 4 * 1024 * 1024
REQUEST_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
REQUEST_DIGEST_RE = re.compile(r"[0-9a-f]{64}")
REQUEST_RUNTIME_PATHS = {
    "publicationRoot": PUBLICATION_ENV,
    "preparedRoot": PREPARED_ENV,
    "repositoryRoot": REPOSITORY_ENV,
    "trustedRoot": TRUSTED_ROOT_ENV,
    "activationJournal": ACTIVATION_JOURNAL_ENV,
    "authorizationPolicy": preparation.RECEIVER_AUTHORIZATION_POLICY_ENV,
}
RECEIVER_OWNED_REQUEST_PATHS = {
    "trustedRoot": RECEIVER_TRUSTED_ROOT_ENV,
    "activationJournal": RECEIVER_ACTIVATION_JOURNAL_ENV,
    "authorizationPolicy": preparation.RECEIVER_AUTHORIZATION_POLICY_ENV,
}


class WrapperError(RuntimeError):
    """Raised when the explicit immutable wrapper contract is not met."""


def _fail(message: str) -> None:
    raise WrapperError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _path(name: str, *, directory: bool = False) -> Path:
    value = os.environ.get(name)
    _require(isinstance(value, str) and value != "", f"{name} is required")
    result = Path(value)
    _require(result.is_absolute(), f"{name} must be absolute")
    _require(not result.is_symlink(), f"{name} must not be a symlink")
    if directory:
        _require(result.is_dir(), f"{name} must be an existing directory")
    return result


def _read_json(path: Path, label: str, *, canonical_newline: bool = False) -> dict[str, Any]:
    _require(path.is_file() and not path.is_symlink(), f"{label} is unavailable")
    raw = path.read_bytes()
    _require(0 < len(raw) <= MAX_INPUT_BYTES, f"{label} is empty or oversized")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is malformed: {error}")
    _require(isinstance(value, dict), f"{label} is not an object")
    if canonical_newline:
        _require(raw == provenance._canonical_json(value) + b"\n", f"{label} is not canonical")
    return value


def _positive_float(name: str, default: str) -> float:
    value = os.environ.get(name, default)
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        _fail(f"{name} is not a bounded number")
    _require(0 < parsed <= 300, f"{name} is outside the lifecycle bound")
    return parsed


def _port() -> int:
    value = os.environ.get("CC_IMMUTABLE_RUNTIME_HOST_PORT", os.environ.get("NORMAL_PORT", "8085"))
    try:
        port = int(value)
    except (TypeError, ValueError):
        _fail("immutable runtime host port is malformed")
    _require(1 <= port <= 65535, "immutable runtime host port is outside the lifecycle bound")
    return port


def _mode(args: argparse.Namespace) -> str:
    configured = os.environ.get(MODE_ENV)
    _require(configured in {"prepare", "preflight", "activate", "restart", "rollback", "reconcile", "reconcile-rollback"}, f"{MODE_ENV} is missing or unsupported")
    if args.mode is not None:
        _require(args.mode == configured, "immutable wrapper mode cannot override the receiver-selected mode")
    return configured


def _request_digest(value: Any, label: str) -> str:
    _require(isinstance(value, str) and REQUEST_DIGEST_RE.fullmatch(value) is not None, f"{label} is missing or malformed")
    return value


def _request_nonnegative_int(value: Any, label: str) -> int:
    _require(type(value) is int and value >= 0, f"{label} is missing or malformed")
    return value


def _request_path(value: Any, label: str) -> str:
    _require(isinstance(value, str) and value != "", f"{label} is missing")
    path = Path(value)
    _require(path.is_absolute() and not path.is_symlink(), f"{label} must be an absolute non-symlink path")
    return value


def _load_receiver_request(mode: str) -> dict[str, Any] | None:
    """Load one receiver-owned request without accepting public paths or commands."""
    request_id = os.environ.get(REQUEST_ID_ENV)
    if request_id is None:
        # Direct unit/integration seams invoke the adapter with already-bound
        # environment values.  The explicit GitHub dispatch always supplies a
        # request ID, so that path cannot bypass this boundary.
        return None
    _require(mode == "activate", "receiver-owned activation requests support activate mode only")
    _require(REQUEST_ID_RE.fullmatch(request_id) is not None, f"{REQUEST_ID_ENV} is malformed")
    root_value = os.environ.get(REQUEST_ROOT_ENV)
    _require(isinstance(root_value, str) and root_value != "", f"{REQUEST_ROOT_ENV} is required")
    root = Path(root_value)
    _require(root.is_absolute(), f"{REQUEST_ROOT_ENV} must be absolute")
    preparation._safe_ancestors(root, REQUEST_ROOT_ENV)
    preparation._private_dir(root, REQUEST_ROOT_ENV)
    request_dir = root / request_id
    preparation._safe_ancestors(request_dir, "receiver-owned activation request directory")
    preparation._private_dir(request_dir, "receiver-owned activation request directory")
    request_path = request_dir / "request.json"
    preparation._private_file(request_path, "receiver-owned activation request")
    request = preparation._read_json(request_path, REQUEST_MAX_BYTES, "receiver-owned activation request", newline=True)
    _require(isinstance(request, dict), "receiver-owned activation request is not an object")
    _require(set(request) == {"contract", "version", "requestId", "mode", "approvedMain", "candidate", "preparation", "operation", "activationAuthorizationFile", "runtime"}, "receiver-owned activation request schema is incomplete or ambiguous")
    _require(request.get("contract") == "clashcookies.production-activation-request" and request.get("version") == 1, "receiver-owned activation request contract is unsupported")
    _require(request.get("requestId") == request_id and request.get("mode") == mode, "receiver-owned activation request identity conflicts with dispatch")

    approved = request.get("approvedMain")
    _require(isinstance(approved, dict) and set(approved) == {"sourceSha", "sourceRef", "event", "producerRunId", "producerRunAttempt", "artifactServiceZipSha256", "archiveSha256", "standardCi"}, "approved main binding is incomplete")
    _require(isinstance(approved["sourceSha"], str) and provenance.GIT_SHA_RE.fullmatch(approved["sourceSha"]) is not None, "approved main SHA is malformed")
    _require(approved["sourceRef"] == provenance.RELEASE_SOURCE_REF and approved["event"] == provenance.RELEASE_EVENT, "approved main binding is not a main push")
    _request_nonnegative_int(approved["producerRunId"], "approved producer run ID")
    _require(approved["producerRunId"] > 0, "approved producer run ID is missing or malformed")
    _request_nonnegative_int(approved["producerRunAttempt"], "approved producer run attempt")
    _require(approved["producerRunAttempt"] > 0, "approved producer run attempt is missing or malformed")
    _request_digest(approved["artifactServiceZipSha256"], "approved artifact-service ZIP digest")
    _request_digest(approved["archiveSha256"], "approved runtime archive digest")
    standard_ci = approved["standardCi"]
    _require(isinstance(standard_ci, dict) and set(standard_ci) == {"workflow", "runId", "runAttempt", "sourceSha", "status", "conclusion"}, "approved main Standard CI binding is incomplete")
    _require(standard_ci["workflow"] == provenance.STANDARD_CI_WORKFLOW and type(standard_ci["runId"]) is int and standard_ci["runId"] > 0 and type(standard_ci["runAttempt"]) is int and standard_ci["runAttempt"] > 0, "approved main Standard CI identity is malformed")
    _require(standard_ci["sourceSha"] == approved["sourceSha"] and standard_ci["status"] == "completed" and standard_ci["conclusion"] == "success", "approved main Standard CI is not the exact successful run")

    candidate = request.get("candidate")
    _require(isinstance(candidate, dict) and set(candidate) == {"identitySha256", "verificationContextSha256", "artifactServiceZipSha256", "archiveSha256"}, "candidate binding is incomplete")
    for key, label in (("identitySha256", "candidate identity digest"), ("verificationContextSha256", "candidate verification context digest"), ("artifactServiceZipSha256", "candidate artifact-service ZIP digest"), ("archiveSha256", "candidate archive digest")):
        _request_digest(candidate.get(key), label)
    _require(candidate["artifactServiceZipSha256"] == approved["artifactServiceZipSha256"] and candidate["archiveSha256"] == approved["archiveSha256"], "candidate and approved artifact digests conflict")

    preparation_binding = request.get("preparation")
    _require(isinstance(preparation_binding, dict) and set(preparation_binding) == {"metadataSha256"}, "preparation binding is incomplete")
    _request_digest(preparation_binding["metadataSha256"], "preparation metadata digest")

    operation = request.get("operation")
    operation_fields = {"id", "retryKey", "incumbentPointerGeneration", "deliveryAuthorizationRecordSha256", "activationAuthorizationRecordSha256"}
    _require(isinstance(operation, dict) and set(operation) == operation_fields, "activation operation binding is incomplete")
    for key, label in (("id", "operation identity"), ("retryKey", "retry identity")):
        _require(isinstance(operation[key], str) and operation[key] != "" and "\n" not in operation[key] and "\r" not in operation[key], f"{label} is missing or malformed")
    _request_nonnegative_int(operation["incumbentPointerGeneration"], "incumbent pointer generation")
    _request_digest(operation["deliveryAuthorizationRecordSha256"], "delivery authorization digest")
    _request_digest(operation["activationAuthorizationRecordSha256"], "activation authorization digest")

    authorization_name = request.get("activationAuthorizationFile")
    _require(authorization_name == "activation-authorization.json", "activation authorization file must use the receiver-owned fixed name")
    authorization_path = request_dir / authorization_name
    preparation._private_file(authorization_path, "receiver-owned activation authorization")

    runtime = request.get("runtime")
    _require(isinstance(runtime, dict) and set(runtime) == set(REQUEST_RUNTIME_PATHS) | {"trustedRootVersion", "containerName", "network", "hostPort", "healthPath"}, "receiver-owned runtime configuration is incomplete")
    for key, env_name in REQUEST_RUNTIME_PATHS.items():
        requested_path = _request_path(runtime[key], f"runtime.{key}")
        receiver_env = RECEIVER_OWNED_REQUEST_PATHS.get(key)
        if receiver_env is not None:
            configured_path = os.environ.get(receiver_env)
            _require(isinstance(configured_path, str) and configured_path != "", f"{receiver_env} is required as an independently configured receiver custody setting")
            _require(requested_path == configured_path, f"runtime.{key} must match independently configured receiver-owned {receiver_env}")
        os.environ[env_name] = requested_path
    _require(isinstance(runtime["trustedRootVersion"], str) and re.fullmatch(r"[0-9a-f]{16,64}", runtime["trustedRootVersion"]) is not None, "runtime.trustedRootVersion is malformed")
    os.environ[TRUSTED_ROOT_VERSION_ENV] = runtime["trustedRootVersion"]
    for key, env_name in (("containerName", "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME"), ("network", "CC_IMMUTABLE_RUNTIME_NETWORK"), ("healthPath", "CC_IMMUTABLE_RUNTIME_HEALTH_PATH")):
        _require(isinstance(runtime[key], str) and runtime[key] != "" and "\n" not in runtime[key] and "\r" not in runtime[key], f"runtime.{key} is missing or malformed")
        os.environ[env_name] = runtime[key]
    _require(type(runtime["hostPort"]) is int and 1 <= runtime["hostPort"] <= 65535, "runtime.hostPort is malformed")
    os.environ["CC_IMMUTABLE_RUNTIME_HOST_PORT"] = str(runtime["hostPort"])
    os.environ[IDENTITY_ENV] = candidate["identitySha256"]
    os.environ[METADATA_ENV] = preparation_binding["metadataSha256"]
    os.environ[OPERATION_ENV] = operation["id"]
    os.environ[RETRY_ENV] = operation["retryKey"]
    os.environ[AUTHORIZATION_ENV] = str(authorization_path)
    expected_sha = os.environ.get(APPROVED_MAIN_SHA_ENV)
    _require(expected_sha == approved["sourceSha"], f"{APPROVED_MAIN_SHA_ENV} does not match the receiver-owned approved main SHA")
    request["_requestDirectory"] = str(request_dir)
    return request


def _validate_receiver_request_binding(request: dict[str, Any], transaction: activation.ActivationTransaction, identity: dict[str, Any], activation_envelope: dict[str, Any], store: retention.RetentionStore) -> None:
    approved = request["approvedMain"]
    candidate = request["candidate"]
    preparation_binding = request["preparation"]
    operation = request["operation"]
    _require(retention.identity_digest(identity) == candidate["identitySha256"], "receiver request candidate identity does not match retained identity")
    _require(identity["source_sha"] == approved["sourceSha"] and identity["source_ref"] == approved["sourceRef"] and identity["event"] == approved["event"], "receiver request source identity does not match retained identity")
    _require(identity["run_id"] == approved["producerRunId"] and identity["run_attempt"] == approved["producerRunAttempt"], "receiver request producer run identity does not match retained identity")
    _require(identity["artifact_service_zip_sha256"] == approved["artifactServiceZipSha256"] and identity["archive_sha256"] == approved["archiveSha256"], "receiver request artifact digests do not match retained identity")
    _require(candidate["artifactServiceZipSha256"] == approved["artifactServiceZipSha256"] and candidate["archiveSha256"] == approved["archiveSha256"], "receiver request candidate artifact digests do not match approved digests")
    _require(os.environ.get(METADATA_ENV) == preparation_binding["metadataSha256"], "receiver request preparation metadata binding changed")
    retained_context_path = transaction.store.root / f"release-{candidate['identitySha256']}" / "independent-verification-context.json"
    retained_context = preparation._read_json(retained_context_path, REQUEST_MAX_BYTES, "retained candidate verification context", newline=True)
    _require(hashlib.sha256(provenance._canonical_json(retained_context) + b"\n").hexdigest() == candidate["verificationContextSha256"], "receiver request candidate verification context digest does not match retained context")
    retained_standard_ci = retained_context.get("standardCi")
    requested_standard_ci = approved["standardCi"]
    _require(isinstance(retained_standard_ci, dict) and all(retained_standard_ci.get(field) == requested_standard_ci.get(field) for field in ("workflow", "runId", "runAttempt", "sourceSha", "status", "conclusion")), "receiver request Standard CI binding does not match retained context")
    _require(store.load().get("pointer_generation") == operation["incumbentPointerGeneration"], "receiver request incumbent pointer generation is stale")
    _require(activation.authorization_record_digest(transaction.delivery_envelope) == operation["deliveryAuthorizationRecordSha256"], "receiver request delivery authorization digest does not match retained authority")
    _require(activation.authorization_record_digest(activation_envelope) == operation["activationAuthorizationRecordSha256"], "receiver request activation authorization digest does not match signed authority")


def _rollback_target_metadata(store: retention.RetentionStore, state: dict[str, Any], operation: dict[str, Any], publication_root: Path) -> dict[str, Any]:
    target_release = operation.get("rollback_target") or retention.LEGACY_BASELINE_ID
    if target_release == retention.LEGACY_BASELINE_ID:
        return {"name": "legacy-runtime-baseline"}
    target_record = state["releases"].get(target_release)
    _require(isinstance(target_record, dict) and target_record.get("identity_sha256") == target_release, "authenticated rollback target is not retained")
    target_path = publication_root / str(target_record.get("publication_name", ""))
    _require(target_record.get("publication_name") == target_path.name and target_path.is_dir() and not target_path.is_symlink(), "authenticated rollback target publication is unavailable")
    store._verify_owned_release(target_path, target_record)
    expectation = _read_json(target_path / "verification-expectation.json", "rollback target verification expectation", canonical_newline=True)
    _require(expectation.get("contract") == "clashcookies.retained-verification-expectation" and expectation.get("version") == 1 and expectation.get("identity_sha256") == target_release, "rollback target verification expectation is not bound to the exact identity")
    workflow_name = expectation.get("workflow_name")
    _require(isinstance(workflow_name, str) and workflow_name != "", "rollback target verification expectation omits the exact workflow name")
    return {"name": workflow_name}


def _identity_and_paths(mode: str = "activate") -> tuple[retention.RetentionStore, dict[str, Any], Path, dict[str, Any], dict[str, Any], provenance.AuthorizationTrustConfig, provenance.AuthorizationRevisionAllowlist, Path, Path, Path, Path, str]:
    publication_root = _path(PUBLICATION_ENV, directory=True)
    prepared_root = _path(PREPARED_ENV, directory=True)
    repository_root = _path(REPOSITORY_ENV, directory=True)
    trusted_root = _path(TRUSTED_ROOT_ENV)
    policy = _path(preparation.RECEIVER_AUTHORIZATION_POLICY_ENV)
    trusted_root_version = os.environ.get(TRUSTED_ROOT_VERSION_ENV)
    _require(isinstance(trusted_root_version, str) and re.fullmatch(r"[0-9a-f]{16,64}", trusted_root_version) is not None, f"{TRUSTED_ROOT_VERSION_ENV} is required and malformed")
    identity_sha256 = os.environ.get(IDENTITY_ENV)
    _require(isinstance(identity_sha256, str) and provenance.SHA256_RE.fullmatch(identity_sha256) is not None, f"{IDENTITY_ENV} is required and malformed")
    store = retention.RetentionStore(publication_root, repository_root=repository_root, require_durable=os.name == "posix")
    state = store.load()
    record = state["releases"].get(identity_sha256)
    _require(isinstance(record, dict) and record.get("identity_sha256") == identity_sha256, "exact retained production candidate is unknown")
    identity = record.get("identity")
    _require(isinstance(identity, dict) and identity.get("artifact_class") == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "retained identity is not a production candidate")
    _require(retention.identity_digest(identity) == identity_sha256, "retained identity digest is contradictory")
    provenance.validate_trusted_release_identity(provenance.TrustedReleaseIdentity(**identity))
    operation_id = os.environ.get(OPERATION_ENV)
    operation = state.get("activation_operations", {}).get(operation_id) if isinstance(operation_id, str) else None
    recovery_phases = {"rollback-intent", "rollback-observed", "successful-rollback", "compensation-authorization-consumption-pending"}
    recovery = mode in {"rollback", "reconcile-rollback"} or (mode == "reconcile" and isinstance(operation, dict) and (operation.get("rollback_authorization_record_sha256") is not None or operation.get("phase") in recovery_phases))
    if recovery:
        _require(isinstance(operation, dict) and operation.get("candidate_release") == identity_sha256, "recovery operation is not bound to the exact durable candidate identity")
    release_path = publication_root / f"release-{identity_sha256}"
    if recovery:
        _require(isinstance(operation_id, str) and operation_id != "", f"{OPERATION_ENV} is required for recovery")
        _require(isinstance(operation.get("rollback_target"), (str, type(None))), "durable rollback target is malformed")
        delivery_envelope = {}
        run_metadata = _rollback_target_metadata(store, state, operation, publication_root)
    else:
        _require(record.get("publication_name") == release_path.name and release_path.is_dir() and not release_path.is_symlink(), "retained publication is not the exact identity-owned path")
        store._verify_owned_release(release_path, record)
        context = _read_json(release_path / "independent-verification-context.json", "retained verification context", canonical_newline=True)
        try:
            provenance.validate_candidate_verification_context(context, provenance.TrustedReleaseIdentity(**identity))
        except (TypeError, provenance.ProvenanceError) as error:
            _fail(f"retained verification context is invalid: {error}")
        expectation = _read_json(release_path / "verification-expectation.json", "retained verification expectation", canonical_newline=True)
        _require(expectation.get("contract") == "clashcookies.retained-verification-expectation" and expectation.get("version") == 1 and expectation.get("identity_sha256") == identity_sha256, "retained verification expectation is not bound to the exact identity")
        workflow_name = expectation.get("workflow_name")
        _require(isinstance(workflow_name, str) and workflow_name != "", "retained verification expectation omits the exact workflow name")
        envelope_path = release_path / "authorization-envelope.json"
        delivery_envelope = _read_json(envelope_path, "retained delivery authorization", canonical_newline=True)
        run_metadata = {"name": workflow_name}
    trust, allowlist, authorization_allowlist_path, delivery_journal_path = preparation._load_policy(policy, repository_root, publication_root, prepared_root, trusted_root)
    activation_journal_path = _path(ACTIVATION_JOURNAL_ENV, directory=True)
    _require(activation_journal_path.resolve() != delivery_journal_path.resolve(), "activation and delivery replay journals must be separate")
    return store, identity, release_path, delivery_envelope, run_metadata, trust, allowlist, authorization_allowlist_path, delivery_journal_path, activation_journal_path, prepared_root, trusted_root_version


def _transaction(mode: str = "activate") -> tuple[activation.ActivationTransaction, lifecycle.LifecycleConfig, ExitStack, dict[str, Any], dict[str, Any], retention.RetentionStore]:
    store, identity, release_path, delivery_envelope, run_metadata, trust, allowlist, authorization_allowlist_path, delivery_journal_path, activation_journal_path, prepared_root, trusted_root_version = _identity_and_paths(mode)
    deployment_lock = _path("DEPLOY_LOCK_FILE")
    if mode != "preflight":
        _require(os.environ.get("DEPLOY_LOCK_FD", "").isdigit(), "immutable wrapper requires the inherited FB-027 lock descriptor")
    activation_envelope_path = _path(AUTHORIZATION_ENV) if os.environ.get(AUTHORIZATION_ENV) else None
    if activation_envelope_path is not None:
        preparation._private_file(activation_envelope_path, "activation authorization")
    activation_envelope = _read_json(activation_envelope_path, "activation authorization", canonical_newline=True) if activation_envelope_path else {}
    stack = ExitStack()
    activation_journal = provenance.AuthorizationReplayJournal(activation_journal_path, repository_root=store.repository_root)
    delivery_journal = provenance.AuthorizationReplayJournal(delivery_journal_path, repository_root=store.repository_root)
    stack.callback(activation_journal.close)
    stack.callback(delivery_journal.close)
    transaction = activation.ActivationTransaction(store, prepared_root=prepared_root, deployment_lock_file=deployment_lock, journal=activation_journal, delivery_journal=delivery_journal, delivery_envelope=delivery_envelope, trust=trust, revision_allowlist=allowlist, authorization_allowlist_path=authorization_allowlist_path, trusted_root=_path(TRUSTED_ROOT_ENV), trusted_root_version=trusted_root_version, run_metadata=run_metadata)
    config = lifecycle.LifecycleConfig(container_name=os.environ.get("CC_IMMUTABLE_RUNTIME_CONTAINER_NAME", os.environ.get("NORMAL_CONTAINER", "clashcookies-app")), network=os.environ.get("CC_IMMUTABLE_RUNTIME_NETWORK", os.environ.get("PROD_NETWORK", "clashcookies-prod_default")), host_port=_port(), env_file=_path("DEPLOY_RUNTIME_ENV_FILE") if os.environ.get("DEPLOY_RUNTIME_ENV_FILE") else _path("RUNTIME_ENV_FILE") if os.environ.get("RUNTIME_ENV_FILE") else None, health_path=os.environ.get("CC_IMMUTABLE_RUNTIME_HEALTH_PATH", "/healthz"), health_provenance="application", stop_timeout_seconds=_positive_float("DEPLOY_CONTAINER_STOP_TIMEOUT_SECONDS", "20"), docker_timeout_seconds=_positive_float("DEPLOY_CONTAINER_OPERATION_TIMEOUT_SECONDS", "15"), health_timeout_seconds=_positive_float("CC_IMMUTABLE_RUNTIME_HEALTH_TIMEOUT_SECONDS", "300"), poll_interval_seconds=_positive_float("CC_IMMUTABLE_RUNTIME_POLL_INTERVAL_SECONDS", "0.2"))
    return transaction, config, stack, identity, activation_envelope, store


def _assert_code_only(transaction: activation.ActivationTransaction, identity_sha256: str, metadata_sha256: str) -> None:
    evidence = transaction.verify_prepared_candidate(identity_sha256, metadata_sha256)
    manifest_path = evidence.preparation_path.parent / "runtime" / "runtime-artifact-manifest.json"
    manifest = _read_json(manifest_path, "authenticated runtime artifact manifest")
    inputs = manifest.get("inputs")
    _require(isinstance(inputs, dict) and isinstance(inputs.get("prismaSchemaSha256"), str) and isinstance(inputs.get("prismaMigrations"), list), "authenticated runtime artifact inputs are missing")
    baseline = transaction.store.legacy_baseline_status()
    legacy_root = Path(str(baseline.get("runtime_path", "")))
    _require(legacy_root.is_dir() and not legacy_root.is_symlink(), "preserved legacy runtime is unavailable for migration comparison")
    schema = legacy_root / "prisma" / "schema.prisma"
    _require(schema.is_file() and hashlib.sha256(schema.read_bytes()).hexdigest() == inputs.get("prismaSchemaSha256"), "candidate Prisma schema differs from the preserved incumbent; migration policy is required")
    migration_root = legacy_root / "prisma" / "migrations"
    _require(migration_root.is_dir() and not migration_root.is_symlink(), "preserved Prisma migration directory is unavailable")
    expected_migrations: list[dict[str, str]] = []
    for migration in sorted(migration_root.rglob("migration.sql")):
        _require(migration.is_file() and not migration.is_symlink() and migration.is_relative_to(migration_root), "preserved legacy migration inventory is unsafe")
        relative = migration.relative_to(legacy_root).as_posix()
        expected_migrations.append({"path": relative, "sha256": hashlib.sha256(migration.read_bytes()).hexdigest()})
    _require(inputs.get("prismaMigrations") == expected_migrations, "candidate Prisma migrations differ from the preserved incumbent; migration policy is required")


def _incumbent_runtime_root(transaction: activation.ActivationTransaction, state: dict[str, Any]) -> Path:
    active = state.get("active_release")
    if not active or active == retention.LEGACY_BASELINE_ID:
        baseline = transaction.store.legacy_baseline_status()
        root = Path(str(baseline.get("runtime_path", "")))
    else:
        candidates = [
            item for item in [*state.get("activation_operations", {}).values(), *state.get("retired_activation_history", {}).values()]
            if item.get("candidate_release") == active and item.get("phase") == "successful-activation"
        ]
        _require(candidates, "active immutable incumbent preparation evidence is unavailable")
        root = transaction.prepared_root / f"candidate-{active}" / "runtime"
    _require(root.is_dir() and not root.is_symlink(), "incumbent runtime material is unavailable")
    return root


def _migration_plan(transaction: activation.ActivationTransaction, identity_sha256: str, metadata_sha256: str, *, env_file: Path | None, docker: lifecycle.DockerClient | None = None, network: str | None = None) -> dict[str, Any]:
    evidence = transaction.verify_prepared_candidate(identity_sha256, metadata_sha256)
    candidate_root = evidence.preparation_path.parent / "runtime"
    candidate_inventory = migrations.migration_inventory(candidate_root)
    candidate_schema = migrations.schema_digest(candidate_root)
    state = transaction.store.load()
    incumbent_root = _incumbent_runtime_root(transaction, state)
    incumbent_inventory = migrations.migration_inventory(incumbent_root)
    incumbent_schema = migrations.schema_digest(incumbent_root)
    incumbent_integrity = preparation._integrity(incumbent_root)
    incumbent_integrity_digest = hashlib.sha256(json.dumps(incumbent_integrity, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
    candidate_digest = migrations.inventory_digest(candidate_inventory)
    incumbent_digest = migrations.inventory_digest(incumbent_inventory)
    same_schema_and_inventory = candidate_digest == incumbent_digest and candidate_inventory == incumbent_inventory and candidate_schema == incumbent_schema
    observed = None
    inspector = None
    historical_compatibility = None
    if docker is not None and network is not None:
        _require(env_file is not None, "operational migration admission requires the private runtime environment file")
        _, inspector = migrations.docker_command_runner(docker_run=docker.run, image=str(transaction._candidate(identity_sha256)[0]["image"]), network=network, runtime_root=candidate_root, env_file=env_file, operation_id=f"admission-{identity_sha256[:16]}")
        observed = migrations.inspect_database(candidate_root, env_file, timeout_seconds=30.0, inspector=inspector)
        _require(not observed.unfinished_history, "database migration history contains an unfinished migration; activation admission is unsafe")
        try:
            migrations.validate_exact_history(list(observed.applied), incumbent_inventory, compatibility=observed.compatibility)
        except migrations.MigrationCompatibilityError as error:
            if same_schema_and_inventory:
                _fail(f"database migration history is incompatible with the incumbent: {error}")
            try:
                historical_compatibility = migrations.validate_raid_inventory_transition(applied=list(observed.applied), incumbent=incumbent_inventory, candidate=candidate_inventory, incumbent_schema_sha256=incumbent_schema, candidate_schema_sha256=candidate_schema, compatibility=observed.compatibility)
            except migrations.MigrationCompatibilityError:
                _fail(f"database migration history is incompatible with the incumbent: {error}")
        if not same_schema_and_inventory and historical_compatibility is None:
            try:
                migrations.validate_candidate_extends_incumbent(incumbent_inventory, candidate_inventory)
            except migrations.MigrationCompatibilityError as error:
                _fail(f"candidate migration inventory is not a valid incumbent extension: {error}")
    database_digest = observed.identity_sha256 if observed is not None else None
    rollback_digest = migrations.compatibility_digest(inventory=incumbent_inventory, schema_sha256=incumbent_schema, runtime_integrity=incumbent_integrity)
    return {"required": not same_schema_and_inventory and historical_compatibility is None, "candidate_inventory_sha256": candidate_digest, "incumbent_inventory_sha256": incumbent_digest, "candidate_schema_sha256": candidate_schema, "incumbent_schema_sha256": incumbent_schema, "incumbent_runtime_integrity_sha256": incumbent_integrity_digest, "database_identity_sha256": database_digest, "rollback_compatibility_sha256": rollback_digest if observed is not None else None, "compatibility": historical_compatibility, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}


def _ensure_replay_reservation(transaction: activation.ActivationTransaction, envelope: dict[str, Any], identity: dict[str, Any], *, operation: str) -> None:
    """Admit one exact authorization without changing an existing replay state."""
    typed_identity = provenance.TrustedReleaseIdentity(**identity)
    authorization = provenance.verify_signed_authorization_record(envelope, transaction.trust, typed_identity, transaction.revision_allowlist)
    replay_path = transaction.journal._path(authorization)
    if transaction.journal._entry_exists(replay_path):
        transaction.journal.inspect(envelope, typed_identity, transaction.revision_allowlist, transaction.trust, operation=operation, allow_consumed=True)
        return
    transaction.journal.reserve(envelope, typed_identity, transaction.revision_allowlist, transaction.trust, operation=operation)


def _result(operation: dict[str, Any]) -> None:
    print(json.dumps({"contract": "clashcookies.production-wrapper-immutable-runtime", "version": 1, "operation_id": operation.get("operation_id"), "phase": operation.get("phase"), "candidate_release": operation.get("candidate_release"), "pointer_generation": operation.get("pointer_generation")}, sort_keys=True))


def run(mode: str) -> int:
    receiver_request = _load_receiver_request(mode)
    transaction, config, stack, identity, activation_envelope, store = _transaction(mode)
    try:
        identity_sha256 = os.environ[IDENTITY_ENV]
        metadata_sha256 = os.environ.get(METADATA_ENV)
        operation_id = os.environ.get(OPERATION_ENV)
        if receiver_request is not None:
            _validate_receiver_request_binding(receiver_request, transaction, identity, activation_envelope, store)
        if mode != "prepare":
            _require(isinstance(operation_id, str) and operation_id != "", f"{OPERATION_ENV} is required")
        if mode == "prepare":
            identity_file = _path(IDENTITY_ENV + "_FILE")
            legacy_source = _path(LEGACY_SOURCE_ENV)
            result = preparation.prepare_immutable_runtime(publication_root=store.root, prepared_root=transaction.prepared_root, repository_root=store.repository_root, identity_sha256=identity_sha256, identity_file=identity_file, authorization_policy=_path(preparation.RECEIVER_AUTHORIZATION_POLICY_ENV), trusted_root=transaction.trusted_root, trusted_root_version=transaction.trusted_root_version, legacy_source=legacy_source, deployment_lock_file=transaction.deployment_lock_file, database_headroom_bytes=int(os.environ["CC_DATABASE_HEADROOM_BYTES"]), host_headroom_bytes=int(os.environ["CC_HOST_HEADROOM_BYTES"]))
            print(json.dumps({"contract": "clashcookies.production-wrapper-immutable-runtime", "version": 1, "mode": mode, "status": "prepared", "metadata_sha256": hashlib.sha256((transaction.prepared_root / f"candidate-{identity_sha256}" / "preparation.json").read_bytes()).hexdigest(), "candidate_release": identity_sha256}, sort_keys=True))
            return 0
        if mode == "preflight":
            _require(isinstance(metadata_sha256, str) and provenance.SHA256_RE.fullmatch(metadata_sha256) is not None, f"{METADATA_ENV} is required and malformed")
            coordinator = lifecycle.ImmutableRuntimeLifecycle(transaction, config)
            migration_plan = _migration_plan(transaction, identity_sha256, metadata_sha256, env_file=getattr(config, "env_file", None), docker=coordinator.docker, network=config.network)
            state = store.load()
            print(json.dumps({"contract": "clashcookies.production-wrapper-operational-preflight", "version": 1, "source": "production-wrapper-immutable-runtime", "candidateIdentitySha256": identity_sha256, "preparationMetadataSha256": metadata_sha256, "incumbentRelease": state.get("active_release"), "pointerGeneration": state.get("pointer_generation"), "migrationPlan": migration_plan}, sort_keys=True))
            return 0
        _require(isinstance(metadata_sha256, str) and provenance.SHA256_RE.fullmatch(metadata_sha256) is not None, f"{METADATA_ENV} is required and malformed")
        coordinator = lifecycle.ImmutableRuntimeLifecycle(transaction, config)
        if mode == "activate":
            _require(activation_envelope, "forward activation authorization is required")
            state = store.load()
            if isinstance(state.get("releases"), dict):
                migration_plan = _migration_plan(transaction, identity_sha256, metadata_sha256, env_file=getattr(config, "env_file", None), docker=coordinator.docker, network=config.network)
                if not migration_plan["required"] and migration_plan.get("compatibility") is None and state.get("active_release") in {None, retention.LEGACY_BASELINE_ID}:
                    # Preserve the first-release incumbent gate.  Later
                    # code-only candidates compare against the immutable
                    # incumbent inventory through _migration_plan instead of
                    # the original legacy baseline.
                    _assert_code_only(transaction, identity_sha256, metadata_sha256)
            else:
                # Backwards-compatible unit seam for the adapter contract;
                # operational state always takes the authenticated path above.
                migration_plan = None
                _assert_code_only(transaction, identity_sha256, metadata_sha256)
            retry_key = os.environ.get(RETRY_ENV)
            _require(isinstance(retry_key, str) and retry_key != "", f"{RETRY_ENV} is required")
            rollback_target = state.get("active_release") or retention.LEGACY_BASELINE_ID
            with transaction.lifecycle_lock():
                _ensure_replay_reservation(transaction, activation_envelope, identity, operation="activation-forward")
            transaction.begin(operation_id=operation_id, retry_key=retry_key, identity_sha256=identity_sha256, preparation_metadata_sha256=metadata_sha256, envelope=activation_envelope, rollback_target=rollback_target, execution_mode="operational", migration=migration_plan)
            _result(coordinator.activate(operation_id, activation_envelope=activation_envelope))
            return 0
        operation = store.load()["activation_operations"].get(operation_id)
        _require(isinstance(operation, dict) and operation.get("candidate_release") == identity_sha256 and operation.get("preparation_metadata_sha256") == metadata_sha256, "operation is not bound to the exact retained candidate and preparation metadata")
        if mode == "restart":
            _result(coordinator.restart_committed(operation_id))
        elif mode == "rollback":
            _require(activation_envelope, "separately authenticated rollback authorization is required")
            with transaction.lifecycle_lock():
                _ensure_replay_reservation(transaction, activation_envelope, identity, operation="activation-recovery")
            _result(coordinator.rollback(operation_id, activation_envelope))
        elif mode == "reconcile-rollback":
            _require(activation_envelope, "bound rollback authorization is required for rollback reconciliation")
            transaction.reconcile_rollback(operation_id, activation_envelope)
            _result(coordinator.rollback(operation_id, activation_envelope))
        elif mode == "reconcile":
            if operation.get("rollback_authorization_record_sha256") is not None or operation.get("phase") in {"rollback-intent", "rollback-observed", "successful-rollback", "compensation-authorization-consumption-pending"}:
                _require(activation_envelope, "bound rollback authorization is required for recovery reconciliation")
                transaction.reconcile_rollback(operation_id, activation_envelope)
                _result(coordinator.rollback(operation_id, activation_envelope))
            else:
                if operation.get("phase") in {"validated-intent", "authorization-consumption-pending"}:
                    _require(activation_envelope, "bound forward authorization is required for activation reconciliation")
                    transaction.reconcile(operation_id, activation_envelope)
                _result(coordinator.activate(operation_id, activation_envelope=activation_envelope if activation_envelope else None))
        else:
            _fail(f"unsupported immutable wrapper mode: {mode}")
        return 0
    finally:
        stack.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="explicit production-wrapper immutable-runtime boundary")
    parser.add_argument("--mode")
    args = parser.parse_args()
    mode = _mode(args)
    return run(mode)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (WrapperError, activation.ActivationError, retention.RetentionError, preparation.PreparationError, lifecycle.LifecycleError, provenance.ProvenanceError, OSError, ValueError, KeyError) as error:
        print(f"[production-wrapper-immutable-runtime] blocked: {error}", file=sys.stderr)
        raise SystemExit(1)
