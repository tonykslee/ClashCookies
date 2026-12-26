#!/usr/bin/env python3
"""Durable, fail-closed retention state for immutable runtime artifacts.

This module owns retention metadata and garbage collection only.  It does not
activate a runtime, consume authorization, inspect Docker, or decide
production eligibility.  Delivery and future activation share the lock in the
publication root with this module.
"""

from __future__ import annotations

import base64
import binascii
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import copy
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import time
from typing import Any, Iterator
from zipfile import ZipFile

import runtime_artifact_provenance as provenance


RETENTION_CONTRACT = "clashcookies.durable-artifact-retention"
RETENTION_VERSION = 2
LEGACY_RETENTION_VERSION = 1
STATE_FILENAME = "retention-state.json"
LOCK_FILENAME = ".artifact-retention.lock"
AUTOMATIC_MIGRATION_BACKUP_FIELDS = frozenset({
    "contract", "version", "target_sha", "operation_id", "preparation_metadata_sha256",
    "candidate_inventory_sha256", "candidate_schema_sha256", "database_identity_sha256",
    "database_observation_sha256", "receipt_id", "backup_id", "invocation_id",
    "backup_sha256", "bytes", "created_at", "completed_at", "verified_at", "daily_object_key",
})
LEGACY_BASELINE_ID = "legacy-runtime-baseline"
LEGACY_BASELINE_METADATA_FILENAME = "legacy-runtime-baseline.json"
MAX_STATE_BYTES = 1024 * 1024
MAX_RELEASES = 128
MAX_GC_DELETIONS = 16
MAX_IDENTITY_BYTES = 128 * 1024
MAX_EVIDENCE_BYTES = provenance.MAX_BUNDLE_BYTES
DEFAULT_TEMP_INODES = 4096
DEFAULT_PERSISTENT_INODES = 32
MAX_INVENTORY_ENTRIES = 256
MAX_GC_TRANSACTIONS = MAX_GC_DELETIONS
MAX_RELEASE_ENTRIES = 16
MAX_ACTIVATION_OPERATIONS = 8
MAX_RETIRED_ACTIVATION_HISTORY = 64
MAX_PREPARED_GC_TRANSACTIONS = MAX_GC_TRANSACTIONS
RETIRED_ACTIVATION_ARCHIVE_CONTRACT = "clashcookies.retired-activation-archive"
RETIRED_ACTIVATION_ARCHIVE_VERSION = 1
MIGRATION_COMPATIBILITY_CONTRACT = "clashcookies.raid-existing-schema-baseline-v1"
MIGRATION_COMPATIBILITY_VERSION = 1
ACTIVATION_PHASES = (
    "validated-intent",
    "authorization-consumption-pending",
    "authorization-consumed",
    "incumbent-stop-intent",
    "incumbent-stop-observed",
    "migration-intent",
    "migration-observed",
    "candidate-start-intent",
    "candidate-start-observed",
    "candidate-health-verified",
    "compensation-authorization-consumption-pending",
    "successful-activation",
    "rollback-intent",
    "rollback-observed",
    "successful-rollback",
    "recovery-required",
)
ACTIVATION_TERMINAL_PHASES = {"successful-activation", "successful-rollback"}
ACTIVATION_OBSERVED_PHASES = {"incumbent-stop-observed", "candidate-start-observed", "candidate-health-verified", "rollback-observed"}
_ACTIVATION_OBSERVATION_FIELDS = {"contract", "version", "source", "phase", "outcome", "operation_id", "candidate_release", "runtime_identity_sha256", "subject", "subject_release", "details"}
_OPERATIONAL_OBSERVATION_FIELDS = _ACTIVATION_OBSERVATION_FIELDS | {"evidence"}
_ACTIVATION_OBSERVATION_ORDER = {
    "incumbent-stop-observed": 1,
    "candidate-start-observed": 2,
    "candidate-health-verified": 3,
    "rollback-observed": 4,
}
_ACTIVATION_OBSERVATION_OUTCOMES = {"stopped", "started", "healthy", "failed", "unhealthy", "uncertain"}
OPERATIONAL_OBSERVATION_SOURCE = "trusted-runtime-inspection"
_OPERATIONAL_OBSERVATION_TOKEN = object()

# One-time cross-host transition (#2273).  The fence marker travels with the
# copied custody; the binding is the owner-signed adoption of that custody by
# exactly one target host.  Without either file nothing here changes behavior.
HOST_FENCE_FILENAME = "host-fence.json"
HOST_TRANSITION_FILENAME = "host-transition.json"
HOST_FENCE_CONTRACT = "clashcookies.host-fence"
HOST_TRANSITION_CONTRACT = "clashcookies.host-transition-state"
HOST_AUTHORITY_CONTRACT = "clashcookies.host-transition-authority"
HOST_TRANSITION_PHASES = ("adopted", "writes-possible", "committed", "aborted")
HOST_IDENTITY_PATH = Path("/etc/machine-id")
HOST_FACT_FIELDS = {"host_sha256", "database_identity_sha256", "release_image_id", "legacy_image_id", "legacy_anchor_id"}
HOST_AUTHORITY_FIELDS = {"contract", "version", "transition_id", "key_id", "issued_at", "expires_at", "tooling", "source", "target", "release", "custody_sha256", "evidence"}


class RetentionError(RuntimeError):
    """Raised when retention evidence, durability, ownership, or capacity is unsafe."""


def _fail(message: str) -> None:
    raise RetentionError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"retention metadata is not canonical JSON: {error}")


def identity_digest(identity: dict[str, Any]) -> str:
    payload = _canonical(identity)
    digest = hashlib.sha256(payload).hexdigest()
    _require(len(digest) == 64, "retention identity digest is malformed")
    return digest


def _safe_directory(path: Path, label: str) -> None:
    _require(path.is_absolute(), f"{label} must be absolute")
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a real directory")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid(), f"{label} is not owner-controlled")
        _require(stat.S_IMODE(metadata.st_mode) & 0o077 == 0, f"{label} is not private")


def _mutable_directory(path: Path, label: str) -> None:
    """Validate a checkout boundary without applying private-custody rules."""
    _require(path.is_absolute(), f"{label} must be absolute")
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a real directory")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid(), f"{label} is not owner-controlled")


def _private_regular_file(path: Path, label: str) -> os.stat_result:
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a regular file")
    _require(metadata.st_nlink == 1, f"{label} must be a single regular file")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid(), f"{label} is not owner-controlled")
        _require(stat.S_IMODE(metadata.st_mode) & 0o077 == 0, f"{label} is not private")
    return metadata


def _timestamp(value: Any, label: str, *, allow_none: bool = False) -> None:
    if value is None and allow_none:
        return
    _require(isinstance(value, str) and value != "", f"{label} is malformed")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        _fail(f"{label} is malformed")
    _require(parsed.tzinfo is not None, f"{label} must include a timezone")


def _nonnegative_int(value: Any, label: str) -> int:
    _require(type(value) is int and value >= 0, f"{label} must be a non-negative integer")
    return value


def _fsync_directory(path: Path, *, required: bool = True) -> None:
    if os.name != "posix":
        if required:
            _fail("retention directory durability is unavailable on this platform")
        return
    descriptor = None
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
        os.fsync(descriptor)
    except OSError as error:
        if required:
            _fail(f"retention directory fsync failed: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


@contextmanager
def activity_lock(publication_root: Path, timeout_seconds: float = 5.0) -> Iterator[None]:
    """Shared kernel-backed lock for delivery, retention, GC, and future activation."""
    _safe_directory(publication_root, "publication root")
    _require(timeout_seconds > 0, "retention lock timeout must be positive")
    path = publication_root / LOCK_FILENAME
    descriptor = None
    try:
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        metadata = os.fstat(descriptor)
        _require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1, "retention lock must be a single regular file")
        if os.name == "posix":
            _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, "retention lock ownership or permissions are unsafe")
            import fcntl
            deadline = time.monotonic() + timeout_seconds
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        _fail("retention lock acquisition deadline exceeded")
                    time.sleep(0.01)
        yield
    except OSError as error:
        _fail(f"retention lock failed: {error}")
    finally:
        if descriptor is not None:
            if os.name == "posix":
                try:
                    import fcntl
                    fcntl.flock(descriptor, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(descriptor)


def _strict_identity(value: Any) -> dict[str, Any]:
    _require(isinstance(value, dict) and value, "retained release identity is missing or malformed")
    encoded = _canonical(value)
    _require(0 < len(encoded) <= MAX_IDENTITY_BYTES, "retained release identity is empty or oversized")
    expected_fields = set(provenance.TrustedReleaseIdentity.__dataclass_fields__)
    _require(set(value) == expected_fields, "retained release identity has missing or unexpected fields")
    artifact_class = value.get("artifact_class")
    _require(artifact_class in {provenance.DEVELOPMENT_ARTIFACT_CLASS, provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS}, "retained release artifact class is unsupported")
    for field in ("repository", "source_ref", "source_sha", "event", "producer_workflow", "producer_revision", "signer_workflow", "signer_revision", "artifact_name", "artifact_class", "artifact_service_zip_sha256", "archive_name", "archive_sha256", "platform", "image", "image_digest", "authorization_context"):
        _require(type(value[field]) is str and value[field] != "", f"retained identity field is malformed: {field}")
    for field in ("repository_id", "repository_owner_id", "run_id", "run_attempt", "artifact_id", "artifact_service_zip_bytes", "archive_bytes"):
        _require(type(value[field]) is int and value[field] > 0, f"retained identity field is malformed: {field}")
    if artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS:
        try:
            provenance.validate_trusted_release_identity(provenance.TrustedReleaseIdentity(**value))
        except (TypeError, provenance.ProvenanceError) as error:
            _fail(f"retained production-candidate identity is invalid: {error}")
    else:
        _require(provenance.GIT_SHA_RE.fullmatch(str(value["source_sha"])) is not None, "retained development source SHA is malformed")
        _require(provenance.GIT_SHA_RE.fullmatch(str(value["producer_revision"])) is not None, "retained development producer revision is malformed")
        _require(provenance.GIT_SHA_RE.fullmatch(str(value["signer_revision"])) is not None, "retained development signer revision is malformed")
        for field in ("artifact_service_zip_sha256", "archive_sha256"):
            _require(provenance.SHA256_RE.fullmatch(str(value[field])) is not None, f"retained development {field} is malformed")
        _require(type(value["artifact_service_zip_bytes"]) is int and value["artifact_service_zip_bytes"] > 0, "retained development ZIP byte count is invalid")
        _require(type(value["archive_bytes"]) is int and value["archive_bytes"] > 0, "retained development archive byte count is invalid")
    return value


def _read_json(path: Path, maximum: int, label: str) -> Any:
    try:
        raw = provenance._read_bounded_bytes(path, maximum, label)
        return json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, provenance.ProvenanceError) as error:
        _fail(f"{label} is malformed: {error}")


def _file_evidence(path: Path, maximum: int, label: str) -> dict[str, Any]:
    _private_regular_file(path, label)
    digest, size = provenance._sha256_file(path, maximum, label)
    return {"sha256": digest, "bytes": size}


def _initial_state() -> dict[str, Any]:
    return {
        "contract": RETENTION_CONTRACT,
        "version": RETENTION_VERSION,
        "generation": 0,
        "pointer_generation": 0,
        "updated_at": _now(),
        "active_release": None,
        "previous_known_good_release": LEGACY_BASELINE_ID,
        "legacy_baseline": {
            "id": LEGACY_BASELINE_ID,
            "authenticated": False,
            "protected": True,
            "description": "first legacy runtime rollback baseline; not an authenticated release",
        },
        "releases": {},
        "operations": {},
        "activation_operations": {},
        "retired_activation_history": {},
        "retired_activation_archive": {
            "contract": RETIRED_ACTIVATION_ARCHIVE_CONTRACT,
            "version": RETIRED_ACTIVATION_ARCHIVE_VERSION,
            "count": 0,
            "head_sha256": "0" * 64,
            "last_operation_id": None,
        },
        "prepared_gc_transactions": {},
        "gc_transactions": {},
    }


def _default_migration_state() -> dict[str, Any]:
    return {
        "required": False,
        "candidate_inventory_sha256": None,
        "incumbent_inventory_sha256": None,
        "candidate_schema_sha256": None,
        "incumbent_schema_sha256": None,
        "incumbent_runtime_integrity_sha256": None,
        "database_identity_sha256": None,
        "rollback_compatibility_sha256": None,
        "compatibility": None,
        "phase": "not-required",
        "outcome": None,
        "evidence_sha256": None,
        "observed_at": None,
    }


def validate_migration_compatibility(value: Any) -> None:
    """Validate the one narrow historical compatibility evidence contract."""
    if value is None:
        return
    _require(isinstance(value, dict), "activation migration compatibility evidence is malformed")
    expected = {"contract", "version", "migration_name", "database_checksum", "observed_layout", "compatible_runtimes", "database_migration_required"}
    _require(set(value) == expected, "activation migration compatibility evidence has unexpected fields")
    _require(value["contract"] == MIGRATION_COMPATIBILITY_CONTRACT and value["version"] == MIGRATION_COMPATIBILITY_VERSION, "activation migration compatibility contract is unsupported")
    _require(value["migration_name"] == "20260508110000_add_raid_intel_layout_marks", "activation migration compatibility migration is unsupported")
    _require(isinstance(value["database_checksum"], str) and provenance.SHA256_RE.fullmatch(value["database_checksum"]) is not None, "activation migration compatibility checksum is malformed")
    _require(value["observed_layout"] in {"incumbent", "candidate"}, "activation migration compatibility layout is unsupported")
    _require(value["compatible_runtimes"] == ["incumbent", "candidate"] and value["database_migration_required"] is False, "activation migration compatibility admission is malformed")


def _activation_observation_expected_target(operation: dict[str, Any], phase: str) -> tuple[str, str]:
    subject = {
        "incumbent-stop-observed": "incumbent",
        "candidate-start-observed": "candidate",
        "candidate-health-verified": "candidate",
        "rollback-observed": "rollback-target",
    }[phase]
    if subject == "candidate":
        release = operation["candidate_release"]
    elif subject == "incumbent":
        release = operation["incumbent_release"] or LEGACY_BASELINE_ID
    else:
        release = operation["rollback_target"]
    _require(isinstance(release, str), f"activation {phase} subject release is missing")
    return subject, release


def _activation_observation_limit(phase: str, recovery_phase: str | None, observations: dict[str, Any] | None = None) -> int:
    effective_phase = recovery_phase if phase == "recovery-required" else phase
    if effective_phase in {"validated-intent", "authorization-consumption-pending", "authorization-consumed", "incumbent-stop-intent", "migration-intent"}:
        return 0
    if effective_phase in {"incumbent-stop-observed", "migration-observed", "candidate-start-intent"}:
        return 1
    if effective_phase == "candidate-start-observed":
        return 2
    if effective_phase in {"candidate-health-verified", "successful-activation", "compensation-authorization-consumption-pending", "rollback-intent"}:
        # A failed rollback can be observed before the transaction records
        # recovery-required.  Same-authority recovery resumes through the
        # pending/intent phases and must retain that bounded prior evidence.
        if effective_phase in {"compensation-authorization-consumption-pending", "rollback-intent"} and observations and "rollback-observed" in observations:
            return 4
        return 3
    if effective_phase in {"rollback-observed", "successful-rollback"}:
        return 4
    _fail("activation observation phase has no bounded progress")


def _validate_activation_observations(operation: dict[str, Any]) -> None:
    observations = operation["observations"]
    _require(isinstance(observations, dict), "activation observations are malformed")
    _require(set(observations).issubset(ACTIVATION_OBSERVED_PHASES), "activation observations contain an unexpected phase")
    recovery_phase = operation["intent"].get("recovery_phase") if operation["phase"] == "recovery-required" else None
    limit = _activation_observation_limit(operation["phase"], recovery_phase, observations)
    for observed_phase, observation in observations.items():
        _require(_ACTIVATION_OBSERVATION_ORDER[observed_phase] <= limit, "activation observation is ahead of the persisted transaction phase")
        _require(isinstance(observation, dict) and set(observation) in (_ACTIVATION_OBSERVATION_FIELDS, _OPERATIONAL_OBSERVATION_FIELDS), "activation observed outcome evidence is incomplete")
        expected_subject, expected_release = _activation_observation_expected_target(operation, observed_phase)
        _require(observation["contract"] == "clashcookies.activation-observation" and observation["version"] in {1, 2} and observation["source"] in {"isolated-test-harness", OPERATIONAL_OBSERVATION_SOURCE}, "activation observed outcome contract is malformed")
        if observation["source"] == "isolated-test-harness":
            _require(operation["execution_mode"] == "isolated-test", "isolated evidence cannot enter an operational transaction")
            _require(observation["version"] == 1 and set(observation) == _ACTIVATION_OBSERVATION_FIELDS, "isolated activation observation contract is malformed")
        else:
            _require(operation["execution_mode"] == "operational", "operational evidence cannot enter an isolated transaction")
            _require(observation["version"] == 2 and set(observation) == _OPERATIONAL_OBSERVATION_FIELDS, "operational activation observation contract is malformed")
            evidence = observation["evidence"]
            _require(isinstance(evidence, dict), "operational runtime evidence is malformed")
            evidence_fields = {"contract", "version", "operation_id", "phase", "candidate_release", "subject", "subject_release", "preparation_metadata_sha256", "target_preparation_metadata_sha256", "runtime_integrity", "container_id", "image_id", "image_digest", "platform", "process_incarnation", "mounts", "configuration_sha256", "health", "observed_at"}
            _require(set(evidence) == evidence_fields, "operational runtime evidence is incomplete")
            _require(evidence["contract"] == "clashcookies.immutable-runtime-observation" and evidence["version"] == 1, "operational runtime evidence contract is malformed")
            _require(evidence["operation_id"] == operation["operation_id"] and evidence["phase"] == observed_phase and evidence["candidate_release"] == operation["candidate_release"], "operational runtime evidence is not bound to the exact operation")
            _require(evidence["subject"] == expected_subject and evidence["subject_release"] == expected_release, "operational runtime evidence subject is not exact")
            _require(evidence["preparation_metadata_sha256"] == operation["preparation_metadata_sha256"] and provenance.SHA256_RE.fullmatch(str(evidence["preparation_metadata_sha256"])) is not None, "operational runtime evidence preparation binding is invalid")
            target_preparation = evidence["target_preparation_metadata_sha256"]
            if expected_subject == "rollback-target" and expected_release != LEGACY_BASELINE_ID:
                _require(isinstance(target_preparation, str) and provenance.SHA256_RE.fullmatch(target_preparation) is not None, "authenticated rollback preparation binding is missing")
            else:
                _require(target_preparation is None, "unexpected rollback preparation binding")
            _require(isinstance(evidence["runtime_integrity"], dict) and set(evidence["runtime_integrity"]) == {"tree_sha256", "bytes", "entries"} and provenance.SHA256_RE.fullmatch(str(evidence["runtime_integrity"]["tree_sha256"])) is not None and type(evidence["runtime_integrity"]["bytes"]) is int and evidence["runtime_integrity"]["bytes"] >= 0 and type(evidence["runtime_integrity"]["entries"]) is int and evidence["runtime_integrity"]["entries"] >= 1, "operational runtime integrity evidence is malformed")
            no_incumbent = expected_subject == "incumbent" and evidence["container_id"] == "none"
            _require(isinstance(evidence["container_id"], str) and 1 <= len(evidence["container_id"]) <= 128 and (no_incumbent or (isinstance(evidence["image_id"], str) and evidence["image_id"].startswith("sha256:") and isinstance(evidence["image_digest"], str) and evidence["image_digest"].startswith("sha256:"))) and evidence["platform"] == "linux/amd64", "operational container identity evidence is malformed")
            process = evidence["process_incarnation"]
            _require(isinstance(process, dict) and set(process) == {"pid", "started_at"} and type(process["pid"]) is int and process["pid"] >= 0 and isinstance(process["started_at"], str) and process["started_at"], "operational process incarnation evidence is malformed")
            _require(isinstance(evidence["mounts"], list) and all(isinstance(item, dict) for item in evidence["mounts"]), "operational mount evidence is malformed")
            _require(provenance.SHA256_RE.fullmatch(str(evidence["configuration_sha256"])) is not None and isinstance(evidence["health"], dict), "operational configuration or health evidence is malformed")
            health = evidence["health"]
            _require(health.get("provenance") in {"docker-inspection", "application", "fixture"} and isinstance(health.get("status"), str), "operational health provenance is malformed")
            if health.get("status") == "healthy":
                _require(set(health) == {"provenance", "status", "http_status", "response_sha256", "runtime", "checked_at"}, "healthy operational evidence is incomplete")
                _require(health["provenance"] == "application" and health["http_status"] == 200 and provenance.SHA256_RE.fullmatch(str(health["response_sha256"])) is not None, "healthy operational evidence is not an application response")
                runtime = health["runtime"]
                _require(isinstance(runtime, dict) and set(runtime) == {"runtime_identity_sha256", "preparation_metadata_sha256", "operation_id", "provenance", "build_sha", "container_id", "timestamp"}, "healthy runtime identity evidence is incomplete")
                expected_runtime_identity = expected_release if expected_subject == "rollback-target" else operation["runtime_identity_sha256"]
                expected_runtime_preparation = (evidence["target_preparation_metadata_sha256"] or "legacy") if expected_subject == "rollback-target" else operation["preparation_metadata_sha256"]
                _require(runtime["runtime_identity_sha256"] == expected_runtime_identity and runtime["preparation_metadata_sha256"] == expected_runtime_preparation and runtime["operation_id"] == operation["operation_id"] and runtime["provenance"] == "application" and isinstance(runtime["container_id"], str) and (str(evidence["container_id"]).startswith(runtime["container_id"]) or runtime["container_id"].startswith(str(evidence["container_id"]))), "healthy runtime identity is not bound to the inspected target")
                _timestamp(runtime["timestamp"], "healthy runtime timestamp")
                _timestamp(health["checked_at"], "health checked_at")
            _timestamp(evidence["observed_at"], "operational runtime observation timestamp")
            _require(len(_canonical(observation)) <= 256 * 1024, "operational runtime observation exceeds its size limit")
        _require(observation["phase"] == observed_phase and observation["operation_id"] == operation["operation_id"] and observation["candidate_release"] == operation["candidate_release"] and observation["runtime_identity_sha256"] == operation["runtime_identity_sha256"], "activation observed outcome is not bound to the exact transaction")
        _require(observation["subject"] == expected_subject and observation["subject_release"] == expected_release, "activation observed outcome subject is not the exact transaction target")
        _require(isinstance(observation["outcome"], str) and observation["outcome"] in _ACTIVATION_OBSERVATION_OUTCOMES, "activation observed outcome is unsupported")
        if observation["outcome"] == "healthy" and observation.get("source") == OPERATIONAL_OBSERVATION_SOURCE:
            _require(observation.get("source") == OPERATIONAL_OBSERVATION_SOURCE and observation.get("evidence", {}).get("health", {}).get("status") == "healthy", "healthy activation outcome lacks fresh healthy evidence")
        details = observation["details"]
        _require(isinstance(details, dict) and details.get("subject") == expected_subject and details.get("subject_release") == expected_release, "activation observed outcome details are not bound to the exact target")

    required_by_phase = {
        "incumbent-stop-observed": {"incumbent-stop-observed"},
        "candidate-start-intent": {"incumbent-stop-observed"},
        "candidate-start-observed": {"incumbent-stop-observed", "candidate-start-observed"},
        "candidate-health-verified": {"incumbent-stop-observed", "candidate-start-observed", "candidate-health-verified"},
        "successful-activation": {"incumbent-stop-observed", "candidate-start-observed", "candidate-health-verified"},
        "rollback-observed": {"rollback-observed"},
        "successful-rollback": {"rollback-observed"},
    }
    effective_phase = recovery_phase if operation["phase"] == "recovery-required" else operation["phase"]
    required = required_by_phase.get(effective_phase, set())
    _require(required.issubset(observations), "activation phase is missing a required historical observation")


def _validate_state(state: Any) -> dict[str, Any]:
    _require(isinstance(state, dict), "retention metadata must be an object")
    legacy_expected = {"contract", "version", "generation", "updated_at", "active_release", "previous_known_good_release", "legacy_baseline", "releases", "operations", "gc_transactions"}
    expected_v2 = legacy_expected | {"pointer_generation", "activation_operations"}
    expected = expected_v2 | {"retired_activation_history", "retired_activation_archive", "prepared_gc_transactions"}
    if state.get("version") == LEGACY_RETENTION_VERSION and set(state) == legacy_expected:
        # This is a validated schema upgrade, not initialization: every v1
        # field is still checked below and the first mutating save publishes v2.
        state["version"] = RETENTION_VERSION
        state["pointer_generation"] = state["generation"]
        state["activation_operations"] = {}
        state["retired_activation_history"] = {}
        state["retired_activation_archive"] = {
            "contract": RETIRED_ACTIVATION_ARCHIVE_CONTRACT,
            "version": RETIRED_ACTIVATION_ARCHIVE_VERSION,
            "count": 0,
            "head_sha256": "0" * 64,
            "last_operation_id": None,
        }
        state["prepared_gc_transactions"] = {}
    if set(state) == expected_v2:
        # Existing v2 state is upgraded in memory and becomes durable at the
        # next atomic mutation.  No release or authorization evidence is
        # discarded by this compatibility upgrade.
        state["retired_activation_history"] = {}
        state["retired_activation_archive"] = {
            "contract": RETIRED_ACTIVATION_ARCHIVE_CONTRACT,
            "version": RETIRED_ACTIVATION_ARCHIVE_VERSION,
            "count": 0,
            "head_sha256": "0" * 64,
            "last_operation_id": None,
        }
        state["prepared_gc_transactions"] = {}
    _require(set(state) == expected, "retention metadata has missing or unexpected fields")
    _require(state["contract"] == RETENTION_CONTRACT and state["version"] == RETENTION_VERSION, "retention metadata contract version is unsupported")
    _require(isinstance(state["generation"], int) and state["generation"] >= 0, "retention metadata generation is invalid")
    _require(isinstance(state["pointer_generation"], int) and state["pointer_generation"] >= 0, "retention pointer generation is invalid")
    _timestamp(state["updated_at"], "retention metadata updated_at")
    _require(isinstance(state["releases"], dict) and len(state["releases"]) <= MAX_RELEASES, "retention release table is invalid")
    _require(isinstance(state["operations"], dict) and len(state["operations"]) <= MAX_RELEASES, "retention operation table is invalid")
    _require(isinstance(state["activation_operations"], dict) and len(state["activation_operations"]) <= MAX_ACTIVATION_OPERATIONS, "retention activation-operation table is invalid")
    _require(isinstance(state["retired_activation_history"], dict) and len(state["retired_activation_history"]) <= MAX_RETIRED_ACTIVATION_HISTORY, "retired activation history is invalid")
    archive = state["retired_activation_archive"]
    _require(isinstance(archive, dict) and set(archive) == {"contract", "version", "count", "head_sha256", "last_operation_id"}, "retired activation archive is malformed")
    _require(archive["contract"] == RETIRED_ACTIVATION_ARCHIVE_CONTRACT and archive["version"] == RETIRED_ACTIVATION_ARCHIVE_VERSION, "retired activation archive contract is unsupported")
    _require(type(archive["count"]) is int and archive["count"] >= 0 and provenance.SHA256_RE.fullmatch(archive["head_sha256"]) is not None, "retired activation archive digest is malformed")
    _require(archive["last_operation_id"] is None or (isinstance(archive["last_operation_id"], str) and archive["last_operation_id"] != ""), "retired activation archive operation identity is malformed")
    _require(isinstance(state["prepared_gc_transactions"], dict) and len(state["prepared_gc_transactions"]) <= MAX_PREPARED_GC_TRANSACTIONS, "prepared-runtime GC transaction table is invalid")
    _require(isinstance(state["gc_transactions"], dict) and len(state["gc_transactions"]) <= MAX_GC_TRANSACTIONS, "retention GC transaction table is invalid")
    legacy = state["legacy_baseline"]
    _require(isinstance(legacy, dict) and set(legacy) == {"id", "authenticated", "protected", "description"}, "legacy rollback baseline metadata is malformed")
    _require(legacy["id"] == LEGACY_BASELINE_ID and legacy["authenticated"] is False and legacy["protected"] is True, "legacy rollback baseline must remain unauthenticated and protected")
    for pointer_name in ("active_release", "previous_known_good_release"):
        pointer = state[pointer_name]
        _require(pointer is None or pointer == LEGACY_BASELINE_ID or (isinstance(pointer, str) and len(pointer) == 64 and all(char in "0123456789abcdef" for char in pointer)), f"{pointer_name} is malformed")
    for key, record in state["releases"].items():
        _require(isinstance(key, str) and len(key) == 64 and key == key.lower(), "retention release key is malformed")
        _require(isinstance(record, dict), "retention release record is malformed")
        required = {"identity_sha256", "identity", "publication_name", "roles", "evidence", "reconciliation", "created_at", "retired_at"}
        _require(set(record) == required, "retention release record has missing or unexpected fields")
        identity = _strict_identity(record["identity"])
        _require(record["identity_sha256"] == key == identity_digest(identity), "retention identity digest conflict")
        name = record["publication_name"]
        _require(isinstance(name, str) and name == f"release-{key}", "retention publication ownership is malformed")
        roles = record["roles"]
        _require(isinstance(roles, list) and all(role in {"pending", "reserved", "in-flight", "prepared", "recovery-protected", "retired"} for role in roles) and len(set(roles)) == len(roles), "retention release roles are malformed")
        _timestamp(record["created_at"], "retention release created_at")
        _timestamp(record["retired_at"], "retention release retired_at", allow_none=True)
        if "retired" in roles:
            _require(record["retired_at"] is not None, "retired release is missing retired_at")
        else:
            _require(record["retired_at"] is None, "unretired release has retired_at")
        evidence = record["evidence"]
        _require(isinstance(evidence, dict) and "artifact-service.zip" in evidence and set(evidence).issubset({"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}), "retention evidence metadata is malformed")
        if identity["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS:
            _require({"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}.issubset(evidence), "candidate retention evidence is incomplete")
        for evidence_name, evidence_record in evidence.items():
            _require(isinstance(evidence_record, dict) and set(evidence_record) == {"sha256", "bytes"} and provenance.SHA256_RE.fullmatch(str(evidence_record["sha256"])) is not None and type(evidence_record["bytes"]) is int and evidence_record["bytes"] > 0, f"retention evidence record is malformed: {evidence_name}")
        reconciliation = record["reconciliation"]
        _require(isinstance(reconciliation, dict) and set(reconciliation) == {"authorization", "recovery"}, "retention reconciliation metadata is malformed")
        _require(reconciliation["authorization"] in {None, "released", "consumed", "expired", "not-applicable"}, "retention authorization reconciliation is malformed")
        _require(reconciliation["recovery"] in {None, "recovered", "abandoned", "not-applicable"}, "retention recovery reconciliation is malformed")
    for operation_id, operation in state["operations"].items():
        _require(isinstance(operation_id, str) and 0 < len(operation_id) <= 128 and isinstance(operation, dict), "retention in-flight operation is malformed")
        _require(set(operation) in ({"release_sha256", "kind", "started_at"}, {"release_sha256", "kind", "started_at", "phase", "metadata_sha256"}), "retention operation has unexpected fields")
        _require(operation["release_sha256"] in state["releases"], "retention operation references an unknown release")
        _require(isinstance(operation["kind"], str) and operation["kind"] != "", "retention operation kind is malformed")
        _timestamp(operation["started_at"], "retention operation started_at")
        phase = operation.get("phase", "started")
        _require(phase in {"started", "admission-approved", "legacy-published", "legacy-registered", "candidate-extracted", "candidate-published", "completed", "recovery-required"}, "retention operation phase is malformed")
        if "metadata_sha256" in operation:
            _require(operation["metadata_sha256"] is None or provenance.SHA256_RE.fullmatch(str(operation["metadata_sha256"])) is not None, "retention operation metadata digest is malformed")
        roles = state["releases"][operation["release_sha256"]]["roles"]
        if phase == "completed":
            _require(("prepared" in roles or "retired" in roles or operation["release_sha256"] in {state["active_release"], state["previous_known_good_release"]}) and "in-flight" not in roles, "completed preparation is not represented by a prepared release role")
        else:
            _require("in-flight" in roles, "retention operation is not represented by an in-flight release role")
        if phase == "recovery-required":
            _require("recovery-protected" in roles, "recovery-required operation is not recovery protected")
    for history_id, history in state["retired_activation_history"].items():
        _require(isinstance(history_id, str) and history_id and isinstance(history, dict), "retired activation history identity is malformed")
        _require(history.get("operation_id") == history_id and history.get("phase") in ACTIVATION_TERMINAL_PHASES, "retired activation history must contain only terminal operations")
        _require(isinstance(history.get("candidate_release"), str) and provenance.SHA256_RE.fullmatch(history["candidate_release"]) is not None, "retired activation candidate identity is malformed")
        for field in ("authorization_record_sha256", "rollback_authorization_record_sha256"):
            value = history.get(field)
            _require(value is None or provenance.SHA256_RE.fullmatch(str(value)) is not None, "retired activation authorization evidence is malformed")
    unresolved_activation_count = 0
    for operation_id, operation in state["activation_operations"].items():
        _require(isinstance(operation_id, str) and 0 < len(operation_id) <= 128, "activation operation identity is malformed")
        required = {"contract", "version", "operation_id", "retry_key", "candidate_release", "preparation_metadata_sha256", "authorization_record_sha256", "authorization_id", "authorization_scope", "incumbent_release", "previous_known_good_release", "rollback_target", "rollback_kind", "rollback_authorization_record_sha256", "rollback_authorization_id", "rollback_retry_key", "expected_pointer_generation", "rollback_expected_pointer_generation", "forward_consumption", "rollback_consumption", "delivery_consumption", "delivery_authorization", "runtime_identity_sha256", "execution_mode", "phase", "intent", "observations", "observation_history", "restart", "rollback_progress", "migration", "automatic_migration_backup", "started_at", "updated_at"}
        legacy_required = required - {"execution_mode", "observation_history", "restart", "rollback_progress", "migration", "delivery_authorization", "automatic_migration_backup"}
        if isinstance(operation, dict) and set(operation) == legacy_required:
            operation["execution_mode"] = "isolated-test"
            operation["observation_history"] = {}
            operation["restart"] = None
            operation["rollback_progress"] = None
            operation["migration"] = _default_migration_state()
            operation["delivery_authorization"] = None
            operation["automatic_migration_backup"] = None
        elif isinstance(operation, dict):
            if "migration" not in operation:
                operation["migration"] = _default_migration_state()
            if "delivery_authorization" not in operation:
                operation["delivery_authorization"] = None
            if "automatic_migration_backup" not in operation:
                operation["automatic_migration_backup"] = None
        _require(isinstance(operation, dict) and set(operation) == required, "activation operation has missing or unexpected fields")
        _require(operation["contract"] == "clashcookies.durable-activation-transaction" and operation["version"] == 1, "activation operation contract version is unsupported")
        _require(operation["operation_id"] == operation_id and isinstance(operation["retry_key"], str) and 0 < len(operation["retry_key"]) <= 128, "activation operation identity is inconsistent")
        for field in ("candidate_release", "preparation_metadata_sha256", "authorization_record_sha256"):
            _require(isinstance(operation[field], str) and provenance.SHA256_RE.fullmatch(operation[field]) is not None, f"activation operation {field} is malformed")
        _require(isinstance(operation["authorization_id"], str) and operation["authorization_id"] != "", "activation authorization identity is malformed")
        _require(operation["authorization_scope"] == "activation-forward", "activation authorization scope is malformed")
        _require(operation["execution_mode"] in {"operational", "isolated-test"}, "activation execution mode is malformed")
        _require(operation["rollback_kind"] in {None, "compensation", "post-activation"}, "activation rollback kind is malformed")
        for field in ("rollback_authorization_record_sha256",):
            _require(operation[field] is None or (isinstance(operation[field], str) and provenance.SHA256_RE.fullmatch(operation[field]) is not None), f"activation operation {field} is malformed")
        for field in ("rollback_authorization_id", "rollback_retry_key"):
            _require(operation[field] is None or (isinstance(operation[field], str) and operation[field] != ""), f"activation operation {field} is malformed")
        rollback_fields = (operation["rollback_kind"], operation["rollback_authorization_record_sha256"], operation["rollback_authorization_id"], operation["rollback_retry_key"], operation["rollback_expected_pointer_generation"])
        _require((all(value is None for value in rollback_fields) or all(value is not None for value in rollback_fields)), "rollback authorization binding is incomplete")
        for field in ("incumbent_release", "previous_known_good_release", "rollback_target"):
            value = operation[field]
            _require(value is None or value == LEGACY_BASELINE_ID or (isinstance(value, str) and provenance.SHA256_RE.fullmatch(value) is not None), f"activation operation {field} is malformed")
        _require(type(operation["expected_pointer_generation"]) is int and operation["expected_pointer_generation"] >= 0, "activation expected pointer generation is malformed")
        _require(operation["rollback_expected_pointer_generation"] is None or (type(operation["rollback_expected_pointer_generation"]) is int and operation["rollback_expected_pointer_generation"] >= 0), "rollback pointer generation is malformed")
        _require(operation["expected_pointer_generation"] <= state["pointer_generation"], "activation forward pointer generation is from the future")
        _require(operation["rollback_target"] == (operation["incumbent_release"] or LEGACY_BASELINE_ID), "activation rollback target is not bound to its incumbent")
        for field in ("forward_consumption", "rollback_consumption", "delivery_consumption"):
            consumption = operation[field]
            required_consumption = {"operation_id", "candidate_release", "preparation_metadata_sha256", "record_sha256", "authorization_id", "retry_key", "scope", "state", "pointer_generation", "observed_at"}
            _require(consumption is None or (isinstance(consumption, dict) and set(consumption) == required_consumption), f"activation {field} evidence is malformed")
            if consumption is not None:
                _require(consumption["operation_id"] == operation_id and consumption["candidate_release"] == operation["candidate_release"] and consumption["preparation_metadata_sha256"] == operation["preparation_metadata_sha256"], f"activation {field} identity is inconsistent")
                expected_scope = "forward-release" if field == "delivery_consumption" else ("activation-forward" if field == "forward_consumption" else "activation-recovery")
                _require(consumption["state"] == "consumed" and consumption["scope"] == expected_scope, f"activation {field} state is invalid")
                if field == "forward_consumption":
                    _require(consumption["record_sha256"] == operation["authorization_record_sha256"] and consumption["authorization_id"] == operation["authorization_id"] and consumption["retry_key"] == operation["retry_key"], "forward activation consumption is not bound to its signed intent")
                if field == "rollback_consumption":
                    _require(operation["rollback_authorization_record_sha256"] is not None and consumption["record_sha256"] == operation["rollback_authorization_record_sha256"] and consumption["authorization_id"] == operation["rollback_authorization_id"] and consumption["retry_key"] == operation["rollback_retry_key"], "rollback consumption is not bound to its signed intent")
                _require(provenance.SHA256_RE.fullmatch(str(consumption["record_sha256"])) is not None and type(consumption["pointer_generation"]) is int and consumption["pointer_generation"] >= 0, f"activation {field} digest or generation is invalid")
                expected_consumption_generation = operation["expected_pointer_generation"] if field in {"forward_consumption", "delivery_consumption"} else operation["rollback_expected_pointer_generation"]
                _require(consumption["pointer_generation"] == expected_consumption_generation, f"activation {field} generation is not bound to the exact transaction phase")
                _timestamp(consumption["observed_at"], f"activation {field} observed_at")
        delivery_authorization = operation["delivery_authorization"]
        _require(delivery_authorization is None or isinstance(delivery_authorization, dict), "retained delivery authorization evidence is malformed")
        _require(isinstance(operation["runtime_identity_sha256"], str) and provenance.SHA256_RE.fullmatch(operation["runtime_identity_sha256"]) is not None and operation["runtime_identity_sha256"] == operation["candidate_release"], "activation runtime identity is malformed")
        _require(operation["phase"] in ACTIVATION_PHASES, "activation operation phase is malformed")
        migration = operation["migration"]
        legacy_migration_fields = set(_default_migration_state()) - {"compatibility"}
        current_migration_fields = set(_default_migration_state())
        _require(isinstance(migration, dict) and set(migration) in (legacy_migration_fields, current_migration_fields), "activation migration contract is malformed")
        validate_migration_compatibility(migration.get("compatibility"))
        automatic_backup = operation["automatic_migration_backup"]
        _require(automatic_backup is None or (isinstance(automatic_backup, dict) and set(automatic_backup) == AUTOMATIC_MIGRATION_BACKUP_FIELDS and automatic_backup.get("contract") == "clashcookies.automatic-migration-backup-proof" and automatic_backup.get("version") == 1), "automatic migration backup evidence is malformed")
        _require(automatic_backup is None or migration.get("required") is True, "code-only activation cannot retain automatic migration backup evidence")
        _require(type(migration["required"]) is bool, "activation migration required flag is malformed")
        for field in ("candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256"):
            _require(migration[field] is None or provenance.SHA256_RE.fullmatch(str(migration[field])) is not None, f"activation migration {field} is malformed")
        _require(migration["phase"] in {"not-required", "intent", "observed"}, "activation migration phase is malformed")
        _require(migration["outcome"] in {None, "applied", "already-applied", "no-op", "failed", "uncertain"}, "activation migration outcome is malformed")
        _require(migration["evidence_sha256"] is None or provenance.SHA256_RE.fullmatch(str(migration["evidence_sha256"])) is not None, "activation migration evidence digest is malformed")
        _timestamp(migration["observed_at"], "activation migration observed_at", allow_none=True)
        if migration.get("compatibility") is not None:
            _require(migration["required"] is False, "activation migration compatibility cannot require migration execution")
        if migration["required"]:
            _require(migration["candidate_inventory_sha256"] is not None and migration["incumbent_inventory_sha256"] is not None and migration["candidate_schema_sha256"] is not None and migration["incumbent_schema_sha256"] is not None and migration["incumbent_runtime_integrity_sha256"] is not None and migration["database_identity_sha256"] is not None, "migration-bearing activation is missing authenticated inventory, schema, runtime and database identity")
            if operation["phase"] in {"migration-intent", "incumbent-stop-intent", "incumbent-stop-observed"}:
                _require(migration["phase"] == "intent" and migration["outcome"] is None, "migration intent is not durably recorded")
            if operation["phase"] in {"migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified", "successful-activation"}:
                _require(migration["phase"] == "observed" and migration["outcome"] in {"applied", "already-applied", "no-op"}, "migration outcome is missing before candidate progression")
        else:
            _require(migration["phase"] == "not-required" and migration["outcome"] is None, "code-only activation has migration evidence")
        _timestamp(operation["started_at"], "activation operation started_at")
        _timestamp(operation["updated_at"], "activation operation updated_at")
        _require(isinstance(operation["intent"], dict) and operation["intent"].get("candidate_release") == operation["candidate_release"] and operation["intent"].get("operation_id") == operation_id, "activation intent evidence is malformed")
        intent = operation["intent"]
        if isinstance(intent, dict) and "execution_mode" not in intent:
            intent["execution_mode"] = operation["execution_mode"]
        intent_fields = {"contract", "version", "operation_id", "retry_key", "candidate_release", "preparation_metadata_sha256", "authorization_record_sha256", "incumbent_release", "previous_known_good_release", "rollback_target", "expected_pointer_generation", "execution_mode"}
        _require(set(intent).issubset(intent_fields | {"recovery_phase"}) and intent_fields.issubset(intent), "activation intent evidence is incomplete")
        for field in intent_fields - {"contract", "version"}:
            _require(intent[field] == operation[field], f"activation intent binding conflicts on {field}")
        _require(intent["contract"] == "clashcookies.durable-activation-intent" and intent["version"] == 1, "activation intent contract is malformed")
        if operation["phase"] == "recovery-required":
            _require(intent.get("recovery_phase") in ACTIVATION_PHASES and intent.get("recovery_phase") != "recovery-required", "recovery-required activation lacks an exact resume phase")
        else:
            _require("recovery_phase" not in intent, "recovery resume evidence is present outside recovery-required")
        _validate_activation_observations(operation)
        _require(isinstance(operation["observation_history"], dict), "activation observation history is malformed")
        for history_phase, entries in operation["observation_history"].items():
            _require(history_phase in ACTIVATION_OBSERVED_PHASES and isinstance(entries, list) and len(entries) <= 32 and all(isinstance(entry, dict) for entry in entries), "activation observation history is malformed")
        restart = operation["restart"]
        _require(restart is None or (isinstance(restart, dict) and set(restart) == {"phase", "expected_pointer_generation", "container_id", "image_id", "started_at", "updated_at"}), "restart intent is malformed")
        if restart is not None:
            _require(restart["phase"] in {"intent", "stopped", "removed", "started", "health-verified", "complete", "recovery-required"}, "restart phase is malformed")
            _require(type(restart["expected_pointer_generation"]) is int and (restart["phase"] == "complete" or restart["expected_pointer_generation"] == state["pointer_generation"]), "restart pointer generation is stale")
            _require(isinstance(restart["container_id"], str) and restart["container_id"], "restart container identity is malformed")
            _require(isinstance(restart["image_id"], str) and restart["image_id"].startswith("sha256:"), "restart image identity is malformed")
            _timestamp(restart["started_at"], "restart intent started_at")
            _timestamp(restart["updated_at"], "restart intent updated_at")
        rollback_progress = operation["rollback_progress"]
        _require(rollback_progress is None or (isinstance(rollback_progress, dict) and set(rollback_progress) == {"phase", "expected_pointer_generation", "container_id", "image_id", "started_at", "updated_at"}), "rollback progress is malformed")
        if rollback_progress is not None:
            _require(rollback_progress["phase"] in {"intent", "stopped", "removed", "started", "health-verified", "complete", "recovery-required"}, "rollback progress phase is malformed")
            _require(type(rollback_progress["expected_pointer_generation"]) is int and (rollback_progress["phase"] == "complete" or rollback_progress["expected_pointer_generation"] == state["pointer_generation"]), "rollback progress pointer generation is stale")
            _require(isinstance(rollback_progress["container_id"], str) and rollback_progress["container_id"], "rollback progress container identity is malformed")
            _require(isinstance(rollback_progress["image_id"], str) and rollback_progress["image_id"].startswith("sha256:"), "rollback progress image identity is malformed")
            _timestamp(rollback_progress["started_at"], "rollback progress started_at")
            _timestamp(rollback_progress["updated_at"], "rollback progress updated_at")
        if operation["phase"] not in ACTIVATION_TERMINAL_PHASES:
            unresolved_activation_count += 1
        phase = operation["phase"]
        recovery_phase = operation["intent"].get("recovery_phase") if phase == "recovery-required" else None
        effective_phase = recovery_phase if recovery_phase is not None else phase
        forward_phases = {"validated-intent", "authorization-consumption-pending", "authorization-consumed", "incumbent-stop-intent", "incumbent-stop-observed", "migration-intent", "migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified"}
        rollback_phases = {"compensation-authorization-consumption-pending", "rollback-intent", "rollback-observed"}
        if effective_phase in forward_phases:
            _require(state["pointer_generation"] == operation["expected_pointer_generation"], "uncommitted activation has an unexpected pointer generation")
        if effective_phase in rollback_phases:
            _require(operation["rollback_expected_pointer_generation"] is not None and state["pointer_generation"] == operation["rollback_expected_pointer_generation"], "uncommitted rollback has an unexpected pointer generation")
        if phase == "successful-activation":
            _require(state["pointer_generation"] >= operation["expected_pointer_generation"] + 1, "successful activation did not publish a pointer generation")
        if phase == "successful-rollback":
            _require(operation["rollback_expected_pointer_generation"] is not None, "successful rollback is missing its pointer generation")
            committed_generation = operation["rollback_expected_pointer_generation"] + (0 if operation["rollback_kind"] == "compensation" else 1)
            _require(state["pointer_generation"] >= committed_generation, "successful rollback did not publish its pointer generation")
        if operation["rollback_expected_pointer_generation"] is not None:
            if operation["rollback_kind"] == "compensation":
                _require(operation["rollback_expected_pointer_generation"] == operation["expected_pointer_generation"], "compensation rollback generation is not bound to forward generation")
            elif operation["rollback_kind"] == "post-activation":
                _require(operation["rollback_expected_pointer_generation"] == operation["expected_pointer_generation"] + 1, "post-activation rollback generation is not bound to the activation commit")
        if effective_phase in {"compensation-authorization-consumption-pending", "rollback-intent", "rollback-observed", "successful-rollback"}:
            _require(operation["rollback_kind"] is not None and operation["rollback_authorization_record_sha256"] is not None and operation["rollback_authorization_id"] is not None and operation["rollback_retry_key"] is not None and operation["rollback_expected_pointer_generation"] is not None, "rollback phase is missing its exact authorization binding")
        if effective_phase in {"incumbent-stop-intent", "incumbent-stop-observed", "migration-intent", "migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified", "successful-activation"}:
            _require(operation["forward_consumption"] is not None and operation["delivery_consumption"] is not None, "forward disruption requires exact activation and delivery consumption")
        if effective_phase in {"migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified", "successful-activation"}:
            _require(operation["observations"].get("incumbent-stop-observed", {}).get("outcome") == "stopped", "candidate progression requires a stopped incumbent")
        if effective_phase in {"candidate-start-intent", "candidate-start-observed", "candidate-health-verified", "successful-activation"} and operation["migration"]["required"]:
            _require(operation["migration"]["phase"] == "observed" and operation["migration"]["outcome"] in {"applied", "already-applied", "no-op"}, "candidate progression requires an observed successful migration")
        if effective_phase in {"candidate-health-verified", "successful-activation"}:
            _require(operation["observations"].get("candidate-start-observed", {}).get("outcome") == "started", "candidate health requires a started candidate")
        if effective_phase == "successful-activation":
            _require(operation["observations"].get("candidate-health-verified", {}).get("outcome") == "healthy", "activation commit requires healthy candidate evidence")
        if effective_phase in {"rollback-intent", "rollback-observed", "successful-rollback"}:
            _require(operation["rollback_consumption"] is not None, "rollback phase requires exact recovery consumption")
        if effective_phase == "rollback-observed":
            _require(isinstance(operation["observations"].get("rollback-observed"), dict), "rollback observation is missing")
        if effective_phase == "successful-rollback":
            _require(operation["observations"].get("rollback-observed", {}).get("outcome") == "healthy", "rollback commit requires healthy target evidence")
            if operation["execution_mode"] == "operational":
                _require(isinstance(operation["rollback_progress"], dict) and operation["rollback_progress"]["phase"] in {"health-verified", "complete"}, "rollback commit requires durable target health progress")
        if operation["rollback_kind"] == "post-activation" and effective_phase in {"compensation-authorization-consumption-pending", "rollback-intent", "rollback-observed", "successful-rollback"}:
            _require(operation["forward_consumption"] is not None and operation["delivery_consumption"] is not None, "post-activation rollback lacks complete forward success evidence")
            _require(operation["observations"].get("incumbent-stop-observed", {}).get("outcome") == "stopped", "post-activation rollback lacks incumbent stop evidence")
            _require(operation["observations"].get("candidate-start-observed", {}).get("outcome") == "started", "post-activation rollback lacks candidate start evidence")
            _require(operation["observations"].get("candidate-health-verified", {}).get("outcome") == "healthy", "post-activation rollback lacks candidate health evidence")
        for release_id in (operation["candidate_release"], operation["incumbent_release"], operation["previous_known_good_release"], operation["rollback_target"]):
            if release_id not in (None, LEGACY_BASELINE_ID):
                _require(release_id in state["releases"], "activation operation references an unknown release")
        candidate = state["releases"].get(operation["candidate_release"])
        _require(candidate is not None, "activation candidate is unknown")
        if operation["phase"] not in ACTIVATION_TERMINAL_PHASES:
            _require("recovery-protected" in candidate["roles"] or operation["candidate_release"] in {state["active_release"], state["previous_known_good_release"]}, "unresolved activation candidate is not protected")
    _require(unresolved_activation_count <= 1, "multiple unresolved activation transactions are ambiguous")
    for transaction_id, transaction in state["gc_transactions"].items():
        _require(isinstance(transaction_id, str) and transaction_id in state["releases"], "retention GC transaction identity is malformed")
        _require(isinstance(transaction, dict) and set(transaction) == {"release_sha256", "publication_name", "owner", "phase", "started_at"}, "retention GC transaction is malformed")
        _require(transaction["release_sha256"] == transaction_id, "retention GC transaction identity conflict")
        _require(transaction["publication_name"] == f"release-{transaction_id}", "retention GC transaction publication is malformed")
        _require(transaction["phase"] in {"planned", "deleting"}, "retention GC transaction phase is malformed")
        _timestamp(transaction["started_at"], "retention GC transaction started_at")
        owner = transaction["owner"]
        _require(isinstance(owner, dict) and set(owner) == {"st_dev", "st_ino", "st_uid"} and all(type(owner[key]) is int and owner[key] >= 0 for key in owner), "retention GC transaction owner is malformed")
    for transaction_id, transaction in state["prepared_gc_transactions"].items():
        _require(isinstance(transaction_id, str) and provenance.SHA256_RE.fullmatch(transaction_id) is not None, "prepared-runtime GC transaction identity is malformed")
        if isinstance(transaction, dict) and set(transaction) == {"release_sha256", "prepared_path", "owner", "root_owner", "phase", "started_at"}:
            metadata_matches = [item.get("metadata_sha256") for item in state["operations"].values() if item.get("release_sha256") == transaction_id and item.get("kind") == "immutable-runtime-preparation" and item.get("phase") == "completed" and isinstance(item.get("metadata_sha256"), str)]
            _require(len(metadata_matches) == 1, "prepared-runtime GC transaction cannot be upgraded without unique preparation evidence")
            transaction["metadata_sha256"] = metadata_matches[0]
        _require(isinstance(transaction, dict) and set(transaction) == {"release_sha256", "prepared_path", "owner", "root_owner", "metadata_sha256", "phase", "started_at"}, "prepared-runtime GC transaction is malformed")
        _require(transaction["release_sha256"] == transaction_id and transaction["prepared_path"] == f"candidate-{transaction_id}", "prepared-runtime GC transaction ownership is malformed")
        _require(transaction["phase"] in {"planned", "deleting"}, "prepared-runtime GC transaction phase is malformed")
        _timestamp(transaction["started_at"], "prepared-runtime GC transaction started_at")
        owner = transaction["owner"]
        _require(isinstance(owner, dict) and set(owner) == {"st_dev", "st_ino", "st_uid"} and all(type(owner[key]) is int and owner[key] >= 0 for key in owner), "prepared-runtime GC transaction owner is malformed")
        root_owner = transaction["root_owner"]
        _require(isinstance(root_owner, dict) and set(root_owner) == {"st_dev", "st_ino", "st_uid"} and all(type(root_owner[key]) is int and root_owner[key] >= 0 for key in root_owner), "prepared-runtime GC transaction root owner is malformed")
        _require(isinstance(transaction["metadata_sha256"], str) and provenance.SHA256_RE.fullmatch(transaction["metadata_sha256"]) is not None, "prepared-runtime GC transaction metadata identity is malformed")
    for pointer_name in ("active_release", "previous_known_good_release"):
        pointer = state[pointer_name]
        if pointer not in (None, LEGACY_BASELINE_ID):
            _require(pointer in state["releases"], f"{pointer_name} references an unknown release")
    _require(state["active_release"] is None or state["active_release"] != state["previous_known_good_release"], "active and previous known-good releases must be distinct")
    for pointer in (state["active_release"], state["previous_known_good_release"]):
        if pointer not in (None, LEGACY_BASELINE_ID):
            _require(state["releases"][pointer]["roles"] == [], "active or previous release has conflicting retention roles")
    for key, record in state["releases"].items():
        if key not in {state["active_release"], state["previous_known_good_release"]}:
            _require(record["roles"] != [], "unreferenced release has no retention role")
    return state


def current_host_identity() -> str:
    """Digest the kernel host identity; the raw machine ID is never recorded."""
    try:
        value = HOST_IDENTITY_PATH.read_bytes().strip()
    except OSError as error:
        _fail(f"host identity is unavailable: {error}")
    _require(0 < len(value) <= 256, "host identity is malformed")
    return hashlib.sha256(value).hexdigest()


def validate_host_transition_record(record: Any) -> dict[str, Any]:
    """Require the exact shape of a transition authority record."""
    _require(isinstance(record, dict) and set(record) == HOST_AUTHORITY_FIELDS, "host transition authority has missing or unexpected fields")
    _require(record["contract"] == HOST_AUTHORITY_CONTRACT and record["version"] == 1, "host transition authority contract is unsupported")
    _require(isinstance(record["transition_id"], str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", record["transition_id"]) is not None, "host transition identity is malformed")
    _require(isinstance(record["key_id"], str) and record["key_id"] != "", "host transition signing key identity is missing")
    for field in ("issued_at", "expires_at"):
        _timestamp(record[field], f"host transition {field}")
    tooling = record["tooling"]
    _require(isinstance(tooling, dict) and set(tooling) == {"revision", "modules"} and re.fullmatch(r"[0-9a-f]{40}", str(tooling["revision"])) is not None and isinstance(tooling["modules"], dict) and tooling["modules"], "host transition tooling binding is malformed")
    _require(isinstance(record["source"], dict) and set(record["source"]) == HOST_FACT_FIELDS, "host transition source binding is incomplete")
    _require(isinstance(record["target"], dict) and set(record["target"]) == HOST_FACT_FIELDS | {"runtime_env_sha256"}, "host transition target binding is incomplete")
    for side in (record["source"], record["target"]):
        for field, value in side.items():
            _require(isinstance(value, str) and value != "", f"host transition {field} is missing")
            if field.endswith("sha256"):
                _require(provenance.SHA256_RE.fullmatch(value) is not None, f"host transition {field} is malformed")
    _require(record["source"]["host_sha256"] != record["target"]["host_sha256"], "host transition source and target are the same host")
    release = record["release"]
    _require(isinstance(release, dict) and set(release) == {"identity_sha256", "preparation_metadata_sha256", "operation_id", "source_sha", "archive_sha256", "pointer_generation", "state_generation"}, "host transition release binding is incomplete")
    _require(provenance.SHA256_RE.fullmatch(str(record["custody_sha256"])) is not None, "host transition custody digest is malformed")
    evidence = record["evidence"]
    _require(isinstance(evidence, dict) and set(evidence) == {"fence_sha256", "backup_receipt_sha256", "source_reconciliation_sha256", "target_reconciliation_sha256"} and all(provenance.SHA256_RE.fullmatch(str(value)) is not None for value in evidence.values()), "host transition evidence binding is incomplete")
    return record


def verify_host_transition_authority(envelope: Any, trust: Any) -> dict[str, Any]:
    """Verify the owner's Ed25519 signature over one exact transition record."""
    _require(isinstance(envelope, dict) and set(envelope) == {"record", "signature"} and isinstance(envelope["signature"], str), "host transition authority envelope is malformed")
    record = validate_host_transition_record(envelope["record"])
    _require(record["key_id"] == trust.expected_key_id, "host transition signing key is not the independently trusted key")
    try:
        signature = base64.b64decode(envelope["signature"], validate=True)
    except (ValueError, binascii.Error):
        _fail("host transition signature is malformed")
    try:
        with tempfile.TemporaryDirectory(prefix="clashcookies-transition-verify-") as directory_name:
            directory = Path(directory_name)
            snapshot = provenance._private_snapshot(trust.public_key_path, directory, "trusted public key")
            _require(provenance._inspect_ed25519_key(snapshot, directory) == trust.expected_public_key_sha256, "trusted public-key fingerprint does not match policy")
            record_path = directory / "record.json"
            signature_path = directory / "record.sig"
            provenance._write_private_bytes(record_path, provenance._canonical_json(record), "host transition record snapshot")
            provenance._write_private_bytes(signature_path, signature, "host transition signature snapshot")
            result = provenance.run_bounded([provenance._openssl_executable(), "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", str(snapshot), "-in", str(record_path), "-sigfile", str(signature_path)], timeout_seconds=10, max_output_bytes=provenance.MAX_VERIFIER_OUTPUT_BYTES, label="host transition signature verification")
            _require(result.returncode == 0, "host transition authority signature is invalid")
    except (OSError, subprocess.TimeoutExpired, provenance.ProvenanceError) as error:
        _fail(f"host transition authority verification failed: {error}")
    return record


@dataclass(frozen=True)
class StorageAssessment:
    status: str
    filesystems: tuple[dict[str, Any], ...]
    required_bytes: int
    required_inodes: int


_AUTHORITY_TOKEN = object()


@dataclass(frozen=True)
class _ActivationAuthority:
    """Opaque journal-derived authority; dictionaries are never transition authority."""

    operation_id: str
    candidate_release: str
    preparation_metadata_sha256: str
    record_sha256: str
    authorization_id: str
    retry_key: str
    scope: str
    state: str
    pointer_generation: int
    observed_at: str
    _token: object


def assess_storage(
    paths: list[Path],
    *,
    temporary_bytes: int,
    persistent_bytes: int,
    preserved_runtime_bytes: int = 0,
    incremental_preservation_bytes: int = 0,
    database_headroom_bytes: int = 0,
    host_headroom_bytes: int = 0,
    temporary_inodes: int = DEFAULT_TEMP_INODES,
    persistent_inodes: int = DEFAULT_PERSISTENT_INODES,
    headroom_inodes: int = 128,
) -> StorageAssessment:
    """Account once per filesystem, including overlapping receiving/publication roots."""
    _require(paths and all(isinstance(path, Path) for path in paths), "storage admission requires explicit paths")
    for value, label in ((temporary_bytes, "temporary_bytes"), (persistent_bytes, "persistent_bytes"), (preserved_runtime_bytes, "preserved_runtime_bytes"), (incremental_preservation_bytes, "incremental_preservation_bytes"), (database_headroom_bytes, "database_headroom_bytes"), (host_headroom_bytes, "host_headroom_bytes"), (temporary_inodes, "temporary_inodes"), (persistent_inodes, "persistent_inodes"), (headroom_inodes, "headroom_inodes")):
        _nonnegative_int(value, label)
    values: dict[int, dict[str, Any]] = {}
    for path in paths:
        try:
            metadata = os.stat(path)
        except OSError as error:
            _fail(f"storage admission cannot inspect filesystem: {error}")
        device = int(metadata.st_dev)
        if device not in values:
            try:
                stats = os.statvfs(path)
                free_bytes = int(stats.f_bavail * stats.f_frsize)
                free_inodes = int(stats.f_favail)
                inode_verified = True
            except AttributeError:
                usage = shutil.disk_usage(path)
                free_bytes = int(usage.free)
                # Windows development hosts do not expose portable inode
                # accounting. Linux production admission remains strict.
                free_inodes = 2**63 - 1
                inode_verified = False
            values[device] = {"device": device, "free_bytes": free_bytes, "free_inodes": free_inodes, "inode_verified": inode_verified, "paths": 0}
        values[device]["paths"] += 1
    required_bytes = max(0, temporary_bytes) + max(0, persistent_bytes) + max(0, incremental_preservation_bytes) + max(0, database_headroom_bytes) + max(0, host_headroom_bytes)
    required_inodes = max(0, temporary_inodes) + max(0, persistent_inodes) + max(0, headroom_inodes)
    observed = []
    blocked = False
    for item in values.values():
        item = dict(item)
        item["required_bytes"] = required_bytes
        item["required_inodes"] = required_inodes
        item["preserved_runtime_bytes"] = max(0, preserved_runtime_bytes)
        item["incremental_preservation_bytes"] = max(0, incremental_preservation_bytes)
        item["status"] = "PASS" if item["free_bytes"] >= required_bytes and item["free_inodes"] >= required_inodes else "BLOCKED"
        blocked = blocked or item["status"] == "BLOCKED"
        observed.append(item)
    return StorageAssessment("BLOCKED" if blocked else "PASS", tuple(observed), required_bytes, required_inodes)


def retained_bytes(publication_root: Path) -> int:
    total = 0
    if not publication_root.exists():
        return 0
    entry_count = 0
    for child in publication_root.iterdir():
        entry_count += 1
        _require(entry_count <= MAX_INVENTORY_ENTRIES, "retained storage inventory exceeds its bound")
        if not child.is_dir() or child.is_symlink() or not child.name.startswith("release-"):
            continue
        entries: list[Path] = []
        for path in child.iterdir():
            if len(entries) >= MAX_RELEASE_ENTRIES:
                _fail("retained release inventory exceeds its bound")
            entries.append(path)
        for path in entries:
            _require(not path.is_symlink(), "retained storage contains a symlink")
            if path.is_file():
                total += path.stat().st_size
    return total


class RetentionStore:
    """Atomic metadata store. Public mutators require the caller to be in activity_lock."""

    def __init__(self, publication_root: Path, *, repository_root: Path, require_durable: bool = True):
        self.root = publication_root
        self.repository_root = repository_root
        self.require_durable = require_durable
        _safe_directory(publication_root, "publication root")
        _mutable_directory(repository_root, "repository root")
        try:
            publication_root.resolve().relative_to(repository_root.resolve())
        except ValueError:
            pass
        else:
            _fail("publication root must be outside the mutable checkout")
        self.state_path = publication_root / STATE_FILENAME
        self.legacy_baseline_path = publication_root / LEGACY_BASELINE_METADATA_FILENAME

    def load(self) -> dict[str, Any]:
        if not self.state_path.exists():
            _fail("retention metadata is missing; explicit initialization is required")
        state = _read_json(self.state_path, MAX_STATE_BYTES, "retention metadata")
        state = _validate_state(state)
        self._validate_delivery_evidence(state)
        return state

    def _reestablish_state_durability(self) -> None:
        """Re-fsync the validated state and its directory under the caller lock."""
        self.load()
        self._fsync_state_file()
        _fsync_directory(self.root, required=self.require_durable)

    def _fsync_state_file(self) -> None:
        """Fsync only the retention state file.

        This narrow seam is intentional: replay-journal durability is a
        separate boundary and must not be affected by retention fault
        injection or retries.
        """
        descriptor = None
        try:
            descriptor = os.open(self.state_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            os.fsync(descriptor)
        except OSError as error:
            _fail(f"retention state fsync failed: {error}")
        finally:
            if descriptor is not None:
                os.close(descriptor)

    def _validate_delivery_evidence(self, state: dict[str, Any]) -> None:
        """Bind delivery consumption to detached or still-published signed proof."""
        for operation in [*state["activation_operations"].values(), *state.get("retired_activation_history", {}).values()]:
            evidence = operation["delivery_consumption"]
            if evidence is None:
                continue
            envelope = operation.get("delivery_authorization")
            envelope_path = self.root / f"release-{operation['candidate_release']}" / "authorization-envelope.json"
            if envelope is None:
                _require(envelope_path.is_file(), "delivery consumption has no detached proof and its publication is absent")
                envelope = _read_json(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained delivery authorization")
            else:
                if envelope_path.exists():
                    _require(_read_json(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained delivery authorization") == envelope, "retained delivery authorization conflicts with detached proof")
            record = envelope.get("record") if isinstance(envelope, dict) else None
            authorization = record.get("authorization") if isinstance(record, dict) else None
            _require(isinstance(record, dict) and isinstance(authorization, dict), "retained delivery authorization evidence is malformed")
            record_sha256 = hashlib.sha256(provenance._canonical_json(record)).hexdigest()
            _require(evidence["record_sha256"] == record_sha256 and evidence["authorization_id"] == authorization.get("authorization_id") and evidence["retry_key"] == authorization.get("retry_key") and evidence["scope"] == authorization.get("scope") == "forward-release", "delivery consumption is not bound to the retained signed record")

    def host_fence_sha256(self) -> str | None:
        """Digest of the source fence carried by this custody, if any."""
        path = self.root / HOST_FENCE_FILENAME
        if not os.path.lexists(path):
            return None
        return _file_evidence(path, MAX_STATE_BYTES, "host fence")["sha256"]

    def host_transition(self) -> dict[str, Any] | None:
        """Read the durable target-side transition state, if any."""
        path = self.root / HOST_TRANSITION_FILENAME
        if not os.path.lexists(path):
            return None
        _private_regular_file(path, "host transition state")
        value = _read_json(path, MAX_STATE_BYTES, "host transition state")
        _require(isinstance(value, dict) and set(value) == {"contract", "version", "phase", "fence_sha256", "authority"}, "host transition state is malformed")
        _require(value["contract"] == HOST_TRANSITION_CONTRACT and value["version"] == 1 and value["phase"] in HOST_TRANSITION_PHASES, "host transition state contract is unsupported")
        if value["authority"] is None:
            _require(value["phase"] == "aborted", "host transition state has no authority")
        else:
            _require(isinstance(value["authority"], dict), "host transition authority is malformed")
            record = validate_host_transition_record(value["authority"].get("record"))
            _require(record["evidence"]["fence_sha256"] == value["fence_sha256"], "host transition state is not bound to its fence")
        return value

    def _host_binding(self) -> dict[str, Any] | None:
        """The adopted authority record, only on its exact target host."""
        state = self.host_transition()
        if state is None or state["phase"] == "aborted":
            return None
        record = state["authority"]["record"]
        return record if record["target"]["host_sha256"] == current_host_identity() else None

    def assert_host_operations_permitted(self, *, trust: Any = None, pending_transition: bool = False) -> None:
        """Refuse runtime operations on fenced, unadopted, or foreign custody."""
        fence = self.host_fence_sha256()
        state = self.host_transition()
        if fence is None and state is None:
            return
        _require(state is not None, "this custody is fenced for a host transition; runtime operations are refused")
        _require(state["phase"] != "aborted", "the host transition was aborted; this custody cannot run")
        _require(fence == state["fence_sha256"], "host transition fence is missing or substituted")
        _require(self._host_binding() is not None, "host transition custody is bound to a different host")
        if trust is not None:
            verify_host_transition_authority(state["authority"], trust)
        _require(pending_transition or state["phase"] == "committed", "the host transition is not committed; only the transition procedure may run")

    def host_bound_database_identity(self, recorded: str | None) -> str | None:
        """Translate only the exact fenced source database to its adopted target."""
        binding = self._host_binding()
        if binding is not None and recorded == binding["source"]["database_identity_sha256"]:
            return binding["target"]["database_identity_sha256"]
        return recorded

    def host_bound_image_id(self, recorded: str | None) -> str | None:
        """Translate only the exact source-local release image ID."""
        binding = self._host_binding()
        if binding is not None and recorded == binding["source"]["release_image_id"]:
            return binding["target"]["release_image_id"]
        return recorded

    def legacy_baseline_status(self) -> dict[str, Any]:
        """Return durable legacy custody, preserving the v1 placeholder contract.

        The original retention state intentionally contains only an
        unauthenticated placeholder.  A real legacy capture is recorded in a
        separate, identity-bound file so loading or upgrading v1 state can
        never silently adopt or replace runtime material.
        """
        if not self.legacy_baseline_path.exists():
            return {
                "id": LEGACY_BASELINE_ID,
                "authenticated": False,
                "protected": True,
                "status": "placeholder",
            }
        record = _read_json(self.legacy_baseline_path, MAX_STATE_BYTES, "legacy baseline metadata")
        _require(isinstance(record, dict), "legacy baseline metadata is malformed")
        required = {"contract", "version", "id", "authenticated", "protected", "status", "runtime_path", "integrity", "identity"}
        _require(set(record) == required, "legacy baseline metadata has missing or unexpected fields")
        _require(record["contract"] == "clashcookies.legacy-runtime-baseline" and record["version"] == 1, "legacy baseline metadata contract is unsupported")
        _require(record["id"] == LEGACY_BASELINE_ID and record["authenticated"] is False and record["protected"] is True and record["status"] == "preserved-verified", "legacy baseline metadata is not an unauthenticated protected capture")
        _require(isinstance(record["runtime_path"], str) and Path(record["runtime_path"]).is_absolute(), "legacy baseline runtime path is malformed")
        _require(isinstance(record["identity"], dict) and record["identity"], "legacy baseline identity is missing")
        integrity = record["integrity"]
        _require(isinstance(integrity, dict) and set(integrity) == {"tree_sha256", "bytes", "entries"} and provenance.SHA256_RE.fullmatch(str(integrity["tree_sha256"])) is not None and type(integrity["bytes"]) is int and integrity["bytes"] > 0 and type(integrity["entries"]) is int and integrity["entries"] > 0, "legacy baseline integrity is malformed")
        runtime = Path(record["runtime_path"])
        for base in (self.root, self.repository_root):
            try:
                runtime.resolve().relative_to(base.resolve())
            except ValueError:
                continue
            _fail("preserved legacy runtime must be outside retention and checkout roots")
        _safe_directory(runtime, "preserved legacy runtime")
        binding = self._host_binding()
        if binding is not None:
            # The record on disk stays immutable.  Image and anchor container
            # IDs are Docker-local, so the adopted target's exact values apply.
            observation = record["identity"].get("image_observation")
            _require(isinstance(observation, dict) and observation.get("image_id") == binding["source"]["legacy_image_id"] and observation.get("protected_container_id") == binding["source"]["legacy_anchor_id"], "legacy custody does not match the transition source binding")
            observation = {**observation, "image_id": binding["target"]["legacy_image_id"], "protected_container_id": binding["target"]["legacy_anchor_id"]}
            record = {**record, "identity": {**record["identity"], "image_observation": observation}}
        return record

    def register_legacy_baseline(self, record: dict[str, Any], *, assume_locked: bool = False) -> dict[str, Any]:
        """Publish the first real legacy baseline without replacement.

        This metadata is deliberately outside the release table and remains
        unauthenticated.  A conflicting existing capture is always rejected.
        """
        _require(isinstance(record, dict), "legacy baseline record is malformed")
        expected = {"contract", "version", "id", "authenticated", "protected", "status", "runtime_path", "integrity", "identity"}
        _require(set(record) == expected, "legacy baseline record has missing or unexpected fields")
        _require(record["id"] == LEGACY_BASELINE_ID and record["authenticated"] is False and record["protected"] is True and record["status"] == "preserved-verified", "legacy baseline record must remain unauthenticated and protected")
        runtime = Path(record["runtime_path"])
        for base in (self.root, self.repository_root):
            try:
                runtime.resolve().relative_to(base.resolve())
            except ValueError:
                continue
            _fail("preserved legacy runtime must be outside retention and checkout roots")
        _safe_directory(runtime, "preserved legacy runtime")
        payload = _canonical(record) + b"\n"

        def apply() -> dict[str, Any]:
            if self.legacy_baseline_path.exists():
                existing = self.legacy_baseline_status()
                _require(existing == record, "existing legacy baseline conflicts with the requested capture")
                return existing
            temporary = self.root / f".{LEGACY_BASELINE_METADATA_FILENAME}.tmp-{os.getpid()}-{time.time_ns()}"
            descriptor = None
            try:
                descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
                written = 0
                while written < len(payload):
                    written += os.write(descriptor, payload[written:])
                os.fsync(descriptor)
                os.close(descriptor)
                descriptor = None
                try:
                    if os.name == "posix":
                        os.link(temporary, self.legacy_baseline_path)
                        temporary.unlink(missing_ok=True)
                    else:
                        if self.legacy_baseline_path.exists():
                            _fail("legacy baseline appeared during publication")
                        os.rename(temporary, self.legacy_baseline_path)
                except FileExistsError:
                    temporary.unlink(missing_ok=True)
                    existing = self.legacy_baseline_status()
                    _require(existing == record, "existing legacy baseline conflicts with the requested capture")
                    return existing
                _fsync_directory(self.root, required=self.require_durable)
                return record
            except OSError as error:
                _fail(f"legacy baseline metadata publication failed: {error}")
            finally:
                if descriptor is not None:
                    os.close(descriptor)
                temporary.unlink(missing_ok=True)

        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def initialize(self, *, assume_locked: bool = False) -> None:
        """Create the first state only when the publication root is demonstrably empty."""
        def apply() -> None:
            if self.state_path.exists():
                _validate_state(_read_json(self.state_path, MAX_STATE_BYTES, "retention metadata"))
                return
            entries = [entry for entry in self.root.iterdir() if entry.name != LOCK_FILENAME]
            _require(not entries, "retention metadata is missing beside existing publication material")
            self._save(_initial_state())
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def _save(self, state: dict[str, Any]) -> None:
        state = _validate_state(state)
        state["generation"] += 1
        state["updated_at"] = _now()
        temporary = self.root / f".{STATE_FILENAME}.tmp-{os.getpid()}-{time.time_ns()}"
        payload = _canonical(state) + b"\n"
        _require(len(payload) <= MAX_STATE_BYTES, "retention metadata exceeds its serialized size limit")
        descriptor = None
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            written = 0
            while written < len(payload):
                written += os.write(descriptor, payload[written:])
            os.fsync(descriptor)
            os.close(descriptor)
            descriptor = None
            os.replace(temporary, self.state_path)
            _fsync_directory(self.root, required=self.require_durable)
        except OSError as error:
            _fail(f"retention metadata atomic update failed: {error}")
        finally:
            if descriptor is not None:
                os.close(descriptor)
            temporary.unlink(missing_ok=True)

    @staticmethod
    def _record(state: dict[str, Any], identity: dict[str, Any], publication_name: str, evidence: dict[str, Any], roles: list[str]) -> None:
        digest = identity_digest(identity)
        _require(publication_name == f"release-{digest}", "retention publication name is not bound to exact immutable identity")
        _require(digest not in state["releases"], "retention release already exists with conflicting metadata")
        _require(len(state["releases"]) < MAX_RELEASES, "retention release table is full")
        state["releases"][digest] = {"identity_sha256": digest, "identity": identity, "publication_name": publication_name, "roles": roles, "evidence": evidence, "reconciliation": {"authorization": None, "recovery": None}, "created_at": _now(), "retired_at": None}

    def register_delivery(self, identity: dict[str, Any], publication: Path, *, authorization_envelope: Any = None, authorization_journal: Any = None, authorization_revision_allowlist: Any = None, authorization_trust: Any = None, authorization_operation: str | None = None, assume_locked: bool = False, excluded_roots: tuple[Path, ...] = (), allow_synthetic_test: bool = False) -> None:
        _strict_identity(identity)
        digest = identity_digest(identity)
        _require(publication.parent == self.root and publication.name == f"release-{digest}", "retention publication is not exact identity-owned path")
        _require(publication.is_dir() and not publication.is_symlink(), "retention publication is missing")
        evidence: dict[str, Any] = {}
        for name in ("artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"):
            path = publication / name
            if path.exists():
                evidence[name] = _file_evidence(path, MAX_EVIDENCE_BYTES if name != "artifact-service.zip" else provenance.MAX_ARTIFACT_BYTES, f"retained {name}")
        _require("artifact-service.zip" in evidence, "retained publication is missing the original artifact-service ZIP")
        _require(evidence["artifact-service.zip"] == {"sha256": identity["artifact_service_zip_sha256"], "bytes": identity["artifact_service_zip_bytes"]}, "retained artifact does not match the immutable release identity")
        release_path = publication
        verification_names = {"attestation-bundle.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}
        if "attestation-bundle.json" in evidence:
            _require(verification_names.issubset(evidence), "attested retention requires independently retained expectation, receipt, and trust root")
            expectation = _read_json(publication / "verification-expectation.json", MAX_EVIDENCE_BYTES, "verification expectation")
            receipt = _read_json(publication / "verification-receipt.json", MAX_EVIDENCE_BYTES, "verification receipt")
            _require(isinstance(expectation, dict) and expectation.get("contract") == "clashcookies.retained-verification-expectation" and expectation.get("version") == 1 and expectation.get("identity_sha256") == digest, "verification expectation is not bound to the immutable identity")
            _require(isinstance(receipt, dict) and receipt.get("status") == "verified-provenance-only" and receipt.get("authenticated") is True, "verification receipt is not authenticated provenance evidence")
            if receipt.get("synthetic") is True:
                _require(allow_synthetic_test is True and receipt.get("source") == "isolated-test-harness", "synthetic diagnostic receipt cannot establish operational candidate custody")
            else:
                _require("synthetic" not in receipt, "synthetic diagnostic receipt cannot establish operational candidate custody")
            root_digest, root_bytes = provenance._sha256_file(publication / "trusted-root.jsonl", provenance.MAX_BUNDLE_BYTES, "retained trusted root")
            _require(expectation.get("trusted_root_sha256") == root_digest and expectation.get("trusted_root_bytes") == root_bytes, "retained trust root is not bound to the verification expectation")
        if identity["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS:
            required_candidate = {"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}
            _require(required_candidate.issubset(evidence), "candidate retention evidence is incomplete")
            context_path = publication / "independent-verification-context.json"
            context = _read_json(context_path, MAX_EVIDENCE_BYTES, "independent candidate verification context")
            context_raw = context_path.read_bytes()
            _require(context_raw == provenance._canonical_json(context) + b"\n", "independent candidate verification context is not canonical")
            try:
                candidate_identity = provenance.TrustedReleaseIdentity(**identity)
                provenance.validate_candidate_verification_context(context, candidate_identity)
            except (TypeError, provenance.ProvenanceError) as error:
                _fail(f"independent candidate verification context is invalid: {error}")
            authorization_path = publication / "authorization-envelope.json"
            authorization = _read_json(authorization_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "authorization envelope")
            _require(authorization_path.read_bytes() == provenance._canonical_json(authorization) + b"\n", "authorization envelope is not canonical")
            _require(authorization_envelope is not None and provenance._canonical_json(authorization_envelope) + b"\n" == authorization_path.read_bytes(), "candidate retention envelope does not exactly match the retained envelope")
            context_digest = hashlib.sha256(context_raw).hexdigest()
            record = authorization.get("record") if isinstance(authorization, dict) else None
            lifecycle = record.get("authorization") if isinstance(record, dict) else None
            _require(isinstance(lifecycle, dict) and lifecycle.get("context") == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT and lifecycle.get("destination") == str(self.root) and lifecycle.get("verification_context_sha256") == context_digest, "candidate authorization is not bound to retained verification context and destination")
            _require(authorization_envelope is not None and authorization_journal is not None and authorization_revision_allowlist is not None and authorization_trust is not None and authorization_operation == "forward-release", "candidate retention requires the exact authorization and durable replay reservation")
            try:
                authorization_journal.assert_reserved(authorization_envelope, provenance.TrustedReleaseIdentity(**identity), authorization_revision_allowlist, authorization_trust, operation=authorization_operation)
            except (TypeError, provenance.ProvenanceError) as error:
                _fail(f"candidate retention replay reservation is invalid: {error}")
        else:
            _require(authorization_envelope is None and authorization_journal is None and authorization_revision_allowlist is None and authorization_trust is None and authorization_operation is None, "development retention cannot carry candidate authorization custody")
        roles = ["pending"] + (["reserved"] if identity["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS else [])
        def apply() -> None:
            state = self.load()
            existing = state["releases"].get(digest)
            if existing is None:
                self._record(state, identity, publication.name, evidence, roles)
                self._save(state)
                return
            _require(existing["identity"] == identity and existing["evidence"] == evidence, "retention retry has conflicting release or evidence metadata")
            _require("retired" not in existing["roles"], "retired release cannot be silently reactivated")
            _require(set(existing["roles"]) <= set(roles) | {"prepared", "in-flight", "recovery-protected"}, "retention retry has conflicting authorization custody state")
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def mark_operation(self, operation_id: str, identity_sha256: str, *, kind: str, phase: str | None = None, metadata_sha256: str | None = None, recovery_required: bool = False, assume_locked: bool = False) -> None:
        _require(0 < len(operation_id) <= 128 and isinstance(kind, str) and kind != "", "retention operation reference is invalid")
        def apply() -> None:
            state = self.load()
            _require(identity_sha256 in state["releases"], "retention operation reference is invalid")
            existing = state["operations"].get(operation_id)
            if existing is not None:
                _require(existing["release_sha256"] == identity_sha256 and existing["kind"] == kind, "retention operation already exists with conflicting ownership")
                if existing.get("phase") == "completed":
                    _require(phase in {None, "admission-approved", "completed"}, "completed retention operation cannot be restarted")
                    return
                record = state["releases"][identity_sha256]
                changed = False
                if "in-flight" not in record["roles"]:
                    record["roles"].append("in-flight")
                    changed = True
                if recovery_required and "recovery-protected" not in record["roles"]:
                    record["roles"].append("recovery-protected")
                    changed = True
                if changed:
                    self._save(state)
                return
            operation = {"release_sha256": identity_sha256, "kind": kind, "started_at": _now()}
            if phase is not None:
                _require(phase != "completed", "a new retention operation cannot start completed")
                operation.update({"phase": phase, "metadata_sha256": metadata_sha256})
            state["operations"][operation_id] = operation
            record = state["releases"][identity_sha256]
            if "in-flight" not in record["roles"]:
                record["roles"].append("in-flight")
            if recovery_required and "recovery-protected" not in record["roles"]:
                record["roles"].append("recovery-protected")
            self._save(state)
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def update_operation(self, operation_id: str, *, phase: str, metadata_sha256: str | None = None, assume_locked: bool = False) -> None:
        """Advance a preparation phase while retaining durable custody protection."""
        _require(phase in {"started", "admission-approved", "legacy-published", "legacy-registered", "candidate-extracted", "candidate-published", "completed", "recovery-required"}, "retention operation phase is invalid")
        _require(metadata_sha256 is None or provenance.SHA256_RE.fullmatch(metadata_sha256) is not None, "retention operation metadata digest is invalid")
        def apply() -> None:
            state = self.load()
            operation = state["operations"].get(operation_id)
            _require(operation is not None, "retention operation is unknown")
            current_phase = operation.get("phase", "started")
            order = {"started": 0, "admission-approved": 1, "legacy-published": 2, "legacy-registered": 3, "candidate-extracted": 4, "candidate-published": 5, "completed": 6, "recovery-required": 99}
            _require(current_phase == "recovery-required" or phase == "recovery-required" or order[phase] >= order[current_phase], "retention operation phase cannot move backward")
            preserved_metadata_sha256 = operation.get("metadata_sha256") if metadata_sha256 is None else metadata_sha256
            operation.update({"phase": phase, "metadata_sha256": preserved_metadata_sha256})
            record = state["releases"][operation["release_sha256"]]
            if phase == "completed":
                record["roles"] = [role for role in record["roles"] if role not in {"in-flight", "recovery-protected"}]
                if "prepared" not in record["roles"]:
                    record["roles"].append("prepared")
            else:
                if "in-flight" not in record["roles"]:
                    record["roles"].append("in-flight")
                if phase == "recovery-required" and "recovery-protected" not in record["roles"]:
                    record["roles"].append("recovery-protected")
            self._save(state)
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def retire(self, identity_sha256: str, *, assume_locked: bool = False) -> None:
        def apply() -> None:
            state = self.load()
            _require(identity_sha256 in state["releases"], "cannot retire unknown release")
            _require(state["active_release"] != identity_sha256 and state["previous_known_good_release"] != identity_sha256, "active or previous known-good release cannot be retired")
            _require(all(operation["release_sha256"] != identity_sha256 or operation.get("phase", "started") == "completed" for operation in state["operations"].values()), "in-flight release cannot be retired")
            record = state["releases"][identity_sha256]
            _require(not (set(record["roles"]) & {"pending", "reserved", "in-flight", "prepared", "recovery-protected"}), "release protection requires actual authorization or recovery reconciliation before retirement")
            record["roles"] = ["retired"]
            record["retired_at"] = _now()
            self._save(state)
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def consume_reserved_authorization(self, identity_sha256: str, envelope: Any, revision_allowlist: Any, trust: Any, journal: Any, *, operation: str, now: Any = None, assume_locked: bool = False) -> None:
        """Consume a real replay-journal reservation before removing reserved protection."""
        def apply() -> None:
            state = self.load()
            record = state["releases"].get(identity_sha256)
            _require(record is not None and "reserved" in record["roles"], "retained release has no reserved authorization to consume")
            identity = provenance.TrustedReleaseIdentity(**record["identity"])
            journal.consume(envelope, identity, revision_allowlist, trust, operation=operation, now=now)
            state = self.load()
            record = state["releases"].get(identity_sha256)
            _require(record is not None and "reserved" in record["roles"], "retained reservation changed during authorization consumption")
            record["roles"] = [role for role in record["roles"] if role not in {"pending", "reserved", "retired"}]
            _require(set(record["roles"]) <= {"in-flight", "prepared", "recovery-protected"}, "retained authorization has an unexpected lifecycle role")
            if "recovery-protected" not in record["roles"]:
                record["roles"].append("recovery-protected")
            record["retired_at"] = None
            record["reconciliation"]["authorization"] = "consumed"
            self._save(state)
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    @staticmethod
    def _authority_from_replay_entry(entry: dict[str, Any], *, operation_id: str, candidate_release: str, preparation_metadata_sha256: str, pointer_generation: int, expected_scope: str, expected_state: str, expected_record_sha256: str, expected_authorization_id: str, expected_retry_key: str, journal_identity_sha256: str | None = None) -> _ActivationAuthority:
        _require(isinstance(entry, dict) and entry.get("state") == expected_state, "activation replay state does not establish the requested authority")
        expected = {"record_sha256": expected_record_sha256, "authorization_id": expected_authorization_id, "retry_key": expected_retry_key, "scope": expected_scope}
        if journal_identity_sha256 is not None:
            expected["identity_sha256"] = journal_identity_sha256
        for field, value in expected.items():
            _require(entry.get(field) == value, f"activation replay evidence conflicts on {field}")
        # Replay entries predating an explicit observed-at field still carry
        # stable signed timestamps.  Never synthesize a new wall-clock value
        # on each retry: doing so would make exact delivery reconciliation
        # conflict with its own durable evidence.
        observed_at = entry.get("observed_at") or entry.get("issued_at")
        return _ActivationAuthority(operation_id, candidate_release, preparation_metadata_sha256, expected_record_sha256, expected_authorization_id, expected_retry_key, expected_scope, expected_state, pointer_generation, str(observed_at or _now()), _AUTHORITY_TOKEN)

    @staticmethod
    def _validate_activation_authority(authority: _ActivationAuthority, *, operation_id: str, candidate_release: str, preparation_metadata_sha256: str, record_sha256: str, authorization_id: str, retry_key: str, scope: str, state: str, pointer_generation: int) -> None:
        _require(isinstance(authority, _ActivationAuthority) and authority._token is _AUTHORITY_TOKEN, "activation authority must come from the replay journal")
        expected = {"operation_id": operation_id, "candidate_release": candidate_release, "preparation_metadata_sha256": preparation_metadata_sha256, "record_sha256": record_sha256, "authorization_id": authorization_id, "retry_key": retry_key, "scope": scope, "state": state, "pointer_generation": pointer_generation}
        for field, value in expected.items():
            _require(getattr(authority, field) == value, f"activation authority conflicts on {field}")
        _require(provenance.SHA256_RE.fullmatch(record_sha256 or "") is not None and scope in {"activation-forward", "activation-recovery", "forward-release"} and state in {"reserved", "consumed"}, "activation authority is invalid")
        _timestamp(authority.observed_at, "activation authority observed_at")

    def _authority_from_journal(self, *, operation_id: str, candidate_release: str, preparation_metadata_sha256: str, pointer_generation: int, journal: Any, operation: str, envelope: Any | None = None, identity: Any | None = None, revision_allowlist: Any | None = None, trust: Any | None = None, record_sha256: str, authorization_id: str, retry_key: str, scope: str, state: str, now: Any = None, historical: bool = False, assume_locked: bool = False) -> _ActivationAuthority:
        def read() -> _ActivationAuthority:
            if envelope is not None:
                _require(identity is not None and revision_allowlist is not None and trust is not None, "signed replay inputs are incomplete")
                entry = journal.inspect(envelope, identity, revision_allowlist, trust, operation=operation, allow_consumed=(state == "consumed"), now=now)
            else:
                _require(state == "consumed", "historical replay reconciliation requires a consumed record")
                # The replay journal stores the provenance identity fingerprint,
                # not the retention release digest.  The exact release/runtime
                # binding is checked by the durable activation operation fields;
                # the journal record itself is still matched byte-for-byte by
                # authorization ID, record digest, retry key, scope, and op.
                entry = journal.inspect_consumed_record(authorization_id, record_sha256=record_sha256, retry_key=retry_key, scope=scope, operation=operation)
            journal_identity = provenance._identity_fingerprint(identity) if envelope is not None and identity is not None else None
            return self._authority_from_replay_entry(entry, operation_id=operation_id, candidate_release=candidate_release, preparation_metadata_sha256=preparation_metadata_sha256, pointer_generation=pointer_generation, expected_scope=scope, expected_state=state, expected_record_sha256=record_sha256, expected_authorization_id=authorization_id, expected_retry_key=retry_key, journal_identity_sha256=journal_identity)
        if assume_locked:
            return read()
        with activity_lock(self.root):
            return read()

    def retire_activation_history(self, *, max_records: int = 1, assume_locked: bool = False) -> list[str]:
        """Compact obsolete terminal operations without deleting their proof."""
        _require(0 < max_records <= MAX_ACTIVATION_OPERATIONS, "activation history retirement bound is invalid")
        def apply() -> list[str]:
            state = self.load()
            candidates = []
            for operation in state["activation_operations"].values():
                if operation["phase"] not in ACTIVATION_TERMINAL_PHASES:
                    continue
                live_pointers = {value for value in (state.get("active_release"), state.get("previous_known_good_release")) if isinstance(value, str) and value != LEGACY_BASELINE_ID}
                if any(operation.get(field) in live_pointers for field in ("candidate_release", "incumbent_release", "previous_known_good_release", "rollback_target")):
                    continue
                restart = operation.get("restart") or {}
                rollback_progress = operation.get("rollback_progress") or {}
                if restart and restart.get("phase") != "complete":
                    continue
                if rollback_progress and rollback_progress.get("phase") != "complete":
                    continue
                candidates.append(operation)
            candidates.sort(key=lambda item: (str(item.get("updated_at", "")), str(item.get("operation_id", ""))))
            retired: list[str] = []
            for operation in candidates[:max_records]:
                operation_id = operation["operation_id"]
                _require(operation_id not in state["retired_activation_history"], "activation history contains a conflicting retired operation")
                detached = copy.deepcopy(operation)
                if detached.get("delivery_consumption") is not None and detached.get("delivery_authorization") is None:
                    envelope_path = self.root / f"release-{detached['candidate_release']}" / "authorization-envelope.json"
                    detached["delivery_authorization"] = _read_json(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained delivery authorization")
                if len(state["retired_activation_history"]) >= MAX_RETIRED_ACTIVATION_HISTORY:
                    oldest_id, oldest = min(state["retired_activation_history"].items(), key=lambda item: (str(item[1].get("updated_at", "")), str(item[0])))
                    summary = {
                        "operation_id": oldest_id,
                        "candidate_release": oldest.get("candidate_release"),
                        "phase": oldest.get("phase"),
                        "authorization_record_sha256": oldest.get("authorization_record_sha256"),
                        "rollback_authorization_record_sha256": oldest.get("rollback_authorization_record_sha256"),
                        "forward_record_sha256": (oldest.get("forward_consumption") or {}).get("record_sha256"),
                        "delivery_record_sha256": (oldest.get("delivery_consumption") or {}).get("record_sha256"),
                        "rollback_record_sha256": (oldest.get("rollback_consumption") or {}).get("record_sha256"),
                        "migration_evidence_sha256": (oldest.get("migration") or {}).get("evidence_sha256"),
                        "updated_at": oldest.get("updated_at"),
                    }
                    archive = state["retired_activation_archive"]
                    archive["head_sha256"] = hashlib.sha256(_canonical({"previous": archive["head_sha256"], "entry": summary})).hexdigest()
                    archive["count"] += 1
                    archive["last_operation_id"] = oldest_id
                    state["retired_activation_history"].pop(oldest_id, None)
                state["retired_activation_history"][operation_id] = detached
                state["activation_operations"].pop(operation_id)
                retired.append(operation_id)
            if retired:
                self._save(state)
            return retired
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def begin_activation(self, *, operation_id: str, retry_key: str, candidate_release: str, preparation_metadata_sha256: str, authorization_record_sha256: str, authorization_id: str, authorization_scope: str, rollback_target: str | None, expected_pointer_generation: int, authority: _ActivationAuthority, execution_mode: str = "isolated-test", migration: dict[str, Any] | None = None, automatic_migration_backup: dict[str, Any] | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Persist one exact activation intent and protect all referenced material.

        This is the retention-owned activation transaction boundary.  It does
        not inspect or control Docker and it never consumes authorization.
        """
        _require(isinstance(operation_id, str) and 0 < len(operation_id) <= 128, "activation operation identity is invalid")
        _require(isinstance(retry_key, str) and 0 < len(retry_key) <= 128, "activation retry key is invalid")
        for value, label in ((candidate_release, "activation candidate release"), (preparation_metadata_sha256, "preparation metadata digest"), (authorization_record_sha256, "authorization record digest")):
            _require(isinstance(value, str) and provenance.SHA256_RE.fullmatch(value) is not None, f"{label} is invalid")
        _require(isinstance(authorization_id, str) and authorization_id != "", "activation authorization ID is invalid")
        _require(authorization_scope == "activation-forward", "activation intent requires forward activation authority")
        _require(rollback_target is None or rollback_target == LEGACY_BASELINE_ID or provenance.SHA256_RE.fullmatch(str(rollback_target)) is not None, "activation rollback target is invalid")
        _require(type(expected_pointer_generation) is int and expected_pointer_generation >= 0, "activation pointer generation is invalid")
        _require(execution_mode in {"operational", "isolated-test"}, "activation execution mode is invalid")

        def apply() -> dict[str, Any]:
            state = self.load()
            self._validate_activation_authority(authority, operation_id=operation_id, candidate_release=candidate_release, preparation_metadata_sha256=preparation_metadata_sha256, record_sha256=authorization_record_sha256, authorization_id=authorization_id, retry_key=retry_key, scope=authorization_scope, state="reserved", pointer_generation=expected_pointer_generation)
            existing = state["activation_operations"].get(operation_id)
            if existing is not None:
                expected = {
                    "retry_key": retry_key, "candidate_release": candidate_release,
                    "preparation_metadata_sha256": preparation_metadata_sha256,
                    "authorization_record_sha256": authorization_record_sha256,
                    "authorization_id": authorization_id, "authorization_scope": authorization_scope,
                    "incumbent_release": state["active_release"],
                    "previous_known_good_release": state["previous_known_good_release"],
                    "rollback_target": rollback_target,
                    "expected_pointer_generation": expected_pointer_generation,
                    "execution_mode": execution_mode,
                    "automatic_migration_backup": automatic_migration_backup,
                }
                for field, value in expected.items():
                    _require(existing.get(field) == value, "activation retry has conflicting ownership")
                _require(existing.get("phase") not in ACTIVATION_TERMINAL_PHASES, "terminal activation cannot be restarted as a fresh deployment")
                self._reestablish_state_durability()
                return existing
            unresolved = [item for item in state["activation_operations"].values() if item["phase"] not in ACTIVATION_TERMINAL_PHASES]
            _require(not unresolved, "another activation transaction is unresolved")
            if len(state["activation_operations"]) >= MAX_ACTIVATION_OPERATIONS:
                self.retire_activation_history(max_records=1, assume_locked=True)
                state = self.load()
                _require(len(state["activation_operations"]) < MAX_ACTIVATION_OPERATIONS, "activation operation history capacity is exhausted; no obsolete terminal history is safely retireable")
            _require(expected_pointer_generation == state["pointer_generation"], "activation pointer generation is stale")
            candidate = state["releases"].get(candidate_release)
            _require(candidate is not None, "activation candidate is unknown")
            _require(candidate["identity"]["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "development artifact cannot be activated")
            _require("prepared" in candidate["roles"], "activation candidate is not a completed preparation")
            preparation_operations = [item for item in state["operations"].values() if item["release_sha256"] == candidate_release and item["kind"] == "immutable-runtime-preparation" and item.get("phase") == "completed" and item.get("metadata_sha256") == preparation_metadata_sha256]
            _require(len(preparation_operations) == 1, "exact completed preparation record is missing or ambiguous")
            _require(state["active_release"] != candidate_release and state["previous_known_good_release"] != candidate_release, "activation candidate is already a pointer")
            expected_rollback_target = state["active_release"] if state["active_release"] is not None else LEGACY_BASELINE_ID
            _require(rollback_target == expected_rollback_target, "rollback target must be the actual incumbent")
            now = _now()
            migration_state = copy.deepcopy(migration) if migration is not None else _default_migration_state()
            legacy_migration_fields = set(_default_migration_state()) - {"compatibility"}
            current_migration_fields = set(_default_migration_state())
            _require(isinstance(migration_state, dict) and set(migration_state) in (legacy_migration_fields, current_migration_fields), "activation migration evidence is malformed")
            validate_migration_compatibility(migration_state.get("compatibility"))
            operation = {
                "contract": "clashcookies.durable-activation-transaction", "version": 1,
                "operation_id": operation_id, "retry_key": retry_key,
                "candidate_release": candidate_release, "preparation_metadata_sha256": preparation_metadata_sha256,
                "authorization_record_sha256": authorization_record_sha256, "authorization_id": authorization_id,
                "authorization_scope": authorization_scope, "incumbent_release": state["active_release"],
                "previous_known_good_release": state["previous_known_good_release"], "rollback_target": rollback_target,
                "rollback_kind": None, "rollback_authorization_record_sha256": None, "rollback_authorization_id": None, "rollback_retry_key": None,
                "expected_pointer_generation": expected_pointer_generation, "rollback_expected_pointer_generation": None,
                "forward_consumption": None, "rollback_consumption": None, "delivery_consumption": None, "delivery_authorization": None, "runtime_identity_sha256": candidate_release, "execution_mode": execution_mode,
                "phase": "validated-intent",
                "intent": {"contract": "clashcookies.durable-activation-intent", "version": 1, "operation_id": operation_id, "retry_key": retry_key, "candidate_release": candidate_release, "preparation_metadata_sha256": preparation_metadata_sha256, "authorization_record_sha256": authorization_record_sha256, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"], "rollback_target": rollback_target, "expected_pointer_generation": expected_pointer_generation, "execution_mode": execution_mode},
                "observations": {}, "observation_history": {}, "restart": None, "rollback_progress": None, "migration": migration_state, "automatic_migration_backup": copy.deepcopy(automatic_migration_backup), "started_at": now, "updated_at": now,
            }
            state["activation_operations"][operation_id] = operation
            for release_id in (candidate_release, rollback_target):
                if release_id not in (None, LEGACY_BASELINE_ID) and release_id not in {state["active_release"], state["previous_known_good_release"]}:
                    record = state["releases"][release_id]
                    if "recovery-protected" not in record["roles"]:
                        record["roles"].append("recovery-protected")
            self._save(state)
            return operation
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def transition_activation(self, operation_id: str, *, phase: str, observation: dict[str, Any] | None = None, expected_phase: str | None = None, authority: _ActivationAuthority | None = None, assume_locked: bool = False, operational_observation_token: object | None = None, complete_rollback_progress: bool = False, migration_outcome: str | None = None, migration_evidence_sha256: str | None = None) -> dict[str, Any]:
        """Advance one activation transaction with strict compare-and-transition semantics."""
        _require(phase in ACTIVATION_PHASES, "activation phase is invalid")
        _require(not complete_rollback_progress or phase == "successful-rollback", "rollback progress can only complete with rollback commit")
        if migration_outcome is not None:
            _require(phase == "migration-observed" and migration_outcome in {"applied", "already-applied", "no-op"} and provenance.SHA256_RE.fullmatch(str(migration_evidence_sha256 or "")) is not None, "migration outcome evidence is malformed")
        if phase in ACTIVATION_OBSERVED_PHASES:
            _require(isinstance(observation, dict) and observation.get("contract") == "clashcookies.activation-observation", "observed runtime outcome contract is missing")
            if observation.get("source") == OPERATIONAL_OBSERVATION_SOURCE:
                _require(observation.get("version") == 2 and operational_observation_token is _OPERATIONAL_OBSERVATION_TOKEN, "operational observations require the trusted execution and inspection boundary")
            else:
                _require(observation.get("version") == 1 and observation.get("source") == "isolated-test-harness", "observed runtime outcomes require the isolated non-operational test boundary")

        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            _require(authority is not None, "activation transitions require replay-derived authority")
            recovery_phases = {"compensation-authorization-consumption-pending", "rollback-intent", "rollback-observed", "successful-rollback"}
            recovery_resume = operation["intent"].get("recovery_phase") if operation["phase"] == "recovery-required" else None
            recovery_phase = phase in recovery_phases or operation["phase"] in recovery_phases or recovery_resume in recovery_phases
            proof_scope = "activation-recovery" if recovery_phase else "activation-forward"
            proof_state = "reserved" if phase in {"authorization-consumption-pending", "compensation-authorization-consumption-pending"} else "consumed"
            proof_record = operation["rollback_authorization_record_sha256"] if recovery_phase else operation["authorization_record_sha256"]
            proof_auth_id = operation["rollback_authorization_id"] if recovery_phase else operation["authorization_id"]
            proof_retry = operation["rollback_retry_key"] if recovery_phase else operation["retry_key"]
            proof_generation = operation["rollback_expected_pointer_generation"] if recovery_phase and operation["rollback_expected_pointer_generation"] is not None else operation["expected_pointer_generation"]
            _require(proof_record is not None and proof_auth_id is not None and proof_retry is not None, "activation transition lacks its exact authorization binding")
            accepted_state = proof_state
            if phase in {"authorization-consumption-pending", "recovery-required"} and operation["phase"] in {"validated-intent", "authorization-consumption-pending"} and not recovery_phase:
                accepted_state = authority.state
            if phase == "recovery-required" and authority.state in {"reserved", "consumed"}:
                accepted_state = authority.state
            if phase == "compensation-authorization-consumption-pending" and operation["phase"] == "recovery-required" and authority.state == "consumed":
                # A crash may leave the replay journal consumed while the
                # recovery-required retention transition was not published.
                # Resuming the exact bound authority is reconciliation, not a
                # new authorization.
                accepted_state = "consumed"
            self._validate_activation_authority(authority, operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], record_sha256=proof_record, authorization_id=proof_auth_id, retry_key=proof_retry, scope=proof_scope, state=accepted_state, pointer_generation=proof_generation)
            current = operation["phase"]
            if expected_phase is not None:
                _require(current == expected_phase, "activation compare phase is stale")
            if current == phase:
                if observation is not None:
                    if observation.get("source") == OPERATIONAL_OBSERVATION_SOURCE:
                        _require(phase in operation["observations"], "operational observation refresh has no prior evidence")
                        operation.setdefault("observation_history", {}).setdefault(phase, []).append(operation["observations"][phase])
                        operation["observations"][phase] = observation
                        operation["updated_at"] = _now()
                        self._save(state)
                        return state["activation_operations"][operation_id]
                    _require(operation["observations"].get(phase) == observation, "activation retry has conflicting observed evidence")
                self._reestablish_state_durability()
                return operation
            if current in ACTIVATION_TERMINAL_PHASES and phase in ACTIVATION_OBSERVED_PHASES:
                _require(observation is not None and observation.get("source") == OPERATIONAL_OBSERVATION_SOURCE, "terminal runtime refresh requires trusted operational evidence")
                _require(phase in operation["observations"], "terminal runtime refresh has no prior observation to refresh")
                operation.setdefault("observation_history", {}).setdefault(phase, []).append(operation["observations"][phase])
                operation["observations"][phase] = observation
                operation["updated_at"] = _now()
                self._save(state)
                return state["activation_operations"][operation_id]
            legal = {
                "validated-intent": {"authorization-consumption-pending", "recovery-required"},
                "authorization-consumption-pending": {"authorization-consumed", "recovery-required"},
                "authorization-consumed": {"migration-intent", "incumbent-stop-intent", "recovery-required"},
                "incumbent-stop-intent": {"incumbent-stop-observed", "recovery-required"},
                "incumbent-stop-observed": {"migration-observed", "candidate-start-intent", "recovery-required"},
                "migration-intent": {"incumbent-stop-intent", "recovery-required"},
                "migration-observed": {"candidate-start-intent", "recovery-required"},
                "candidate-start-intent": {"candidate-start-observed", "recovery-required"},
                "candidate-start-observed": {"candidate-health-verified", "recovery-required"},
                "candidate-health-verified": {"successful-activation", "recovery-required"},
                "compensation-authorization-consumption-pending": {"rollback-intent", "recovery-required"},
                "successful-activation": set(),
                "rollback-intent": {"rollback-observed", "recovery-required"},
                "rollback-observed": {"successful-rollback", "recovery-required"},
                "successful-rollback": set(), "recovery-required": set(),
            }
            if current == "recovery-required":
                _require(isinstance(recovery_resume, str) and (phase == recovery_resume or (phase == "compensation-authorization-consumption-pending" and operation["rollback_authorization_record_sha256"] is not None)), "recovery resumption must use the exact persisted phase")
                legal[current] = {phase}
                if operation["rollback_authorization_record_sha256"] is not None:
                    legal[current].add("compensation-authorization-consumption-pending")
            _require(phase in legal[current], f"illegal activation phase transition: {current} -> {phase}")
            if phase in {"incumbent-stop-intent", "successful-activation"}:
                _require(operation["forward_consumption"] is not None and operation["delivery_consumption"] is not None, "authoritative activation transition requires exact delivery and activation consumption")
                self._validate_delivery_evidence(state)
            if current == "incumbent-stop-observed" and phase == "candidate-start-intent":
                _require(operation["observations"].get("incumbent-stop-observed", {}).get("outcome") == "stopped", "candidate start cannot follow a failed or uncertain incumbent stop")
            if current == "candidate-start-observed" and phase == "candidate-health-verified":
                _require(operation["observations"].get("candidate-start-observed", {}).get("outcome") == "started", "candidate health cannot follow a failed or uncertain candidate start")
            if phase == "successful-activation":
                _require(current == "candidate-health-verified", "candidate health evidence is required before activation commit")
                health = operation["observations"].get("candidate-health-verified")
                _require(isinstance(health, dict) and health.get("outcome") == "healthy", "ambiguous candidate health evidence cannot change pointers")
                _require(operation["forward_consumption"] is not None, "forward replay consumption is not durably recorded")
                _require(operation["delivery_consumption"] is not None, "delivery replay consumption is not durably recorded")
                self._commit_activation_state(state, operation, rollback=False)
            elif phase == "successful-rollback":
                _require(current == "rollback-observed", "rollback observation is required before rollback commit")
                rollback = operation["observations"].get("rollback-observed")
                _require(isinstance(rollback, dict) and rollback.get("outcome") == "healthy", "ambiguous rollback evidence cannot change pointers")
                _require(operation["rollback_consumption"] is not None, "rollback replay consumption is not durably recorded")
                self._commit_activation_state(state, operation, rollback=True)
                if complete_rollback_progress:
                    progress = operation.get("rollback_progress")
                    _require(isinstance(progress, dict) and progress.get("phase") == "health-verified", "rollback progress is not health-verified for terminal commit")
                    progress["phase"] = "complete"
                    progress["updated_at"] = operation["updated_at"]
            else:
                operation["phase"] = phase
                if phase == "migration-intent":
                    _require(operation["migration"]["required"], "code-only activation cannot enter migration intent")
                    operation["migration"]["phase"] = "intent"
                    operation["migration"]["outcome"] = None
                    operation["migration"]["observed_at"] = None
                elif phase == "migration-observed":
                    if migration_outcome is not None:
                        operation["migration"]["phase"] = "observed"
                        operation["migration"]["outcome"] = migration_outcome
                        operation["migration"]["evidence_sha256"] = migration_evidence_sha256
                        operation["migration"]["observed_at"] = _now()
                    _require(operation["migration"]["phase"] == "observed" and operation["migration"]["outcome"] in {"applied", "already-applied", "no-op"}, "migration observation is incomplete")
                if phase == "recovery-required":
                    # Keep the exact retry point in the intent record.  This
                    # does not grant new authority; the next transition must
                    # validate the same replay-derived authority and binding.
                    operation["intent"]["recovery_phase"] = current
                if observation is not None:
                    _require(observation.get("operation_id") == operation_id and observation.get("candidate_release") == operation["candidate_release"] and observation.get("runtime_identity_sha256") == operation["runtime_identity_sha256"], "activation observation is not bound to the exact operation and runtime")
                    operation["observations"][phase] = observation
                if phase == "authorization-consumed":
                    operation["forward_consumption"] = {"operation_id": authority.operation_id, "candidate_release": authority.candidate_release, "preparation_metadata_sha256": authority.preparation_metadata_sha256, "record_sha256": authority.record_sha256, "authorization_id": authority.authorization_id, "retry_key": authority.retry_key, "scope": authority.scope, "state": authority.state, "pointer_generation": authority.pointer_generation, "observed_at": authority.observed_at}
                if phase == "rollback-intent":
                    operation["rollback_consumption"] = {"operation_id": authority.operation_id, "candidate_release": authority.candidate_release, "preparation_metadata_sha256": authority.preparation_metadata_sha256, "record_sha256": authority.record_sha256, "authorization_id": authority.authorization_id, "retry_key": authority.retry_key, "scope": authority.scope, "state": authority.state, "pointer_generation": authority.pointer_generation, "observed_at": authority.observed_at}
                operation["updated_at"] = _now()
                if phase == "recovery-required":
                    pointer_ids = {state["active_release"], state["previous_known_good_release"]}
                    for release_id in (operation["candidate_release"], operation["rollback_target"]):
                        if release_id not in (None, LEGACY_BASELINE_ID) and release_id not in pointer_ids:
                            record = state["releases"][release_id]
                            if "recovery-protected" not in record["roles"]:
                                record["roles"].append("recovery-protected")
                elif current == "recovery-required":
                    operation["intent"].pop("recovery_phase", None)
            self._save(state)
            return state["activation_operations"][operation_id]
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def record_delivery_consumption(self, operation_id: str, authority: _ActivationAuthority, *, authorization_envelope: dict[str, Any] | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Persist exact delivery-journal consumption before pointer publication."""
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            _require(authority.scope == "forward-release" and authority.state == "consumed", "delivery authority is not consumed")
            self._validate_activation_authority(authority, operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], record_sha256=authority.record_sha256, authorization_id=authority.authorization_id, retry_key=authority.retry_key, scope="forward-release", state="consumed", pointer_generation=operation["expected_pointer_generation"])
            evidence = {"operation_id": authority.operation_id, "candidate_release": authority.candidate_release, "preparation_metadata_sha256": authority.preparation_metadata_sha256, "record_sha256": authority.record_sha256, "authorization_id": authority.authorization_id, "retry_key": authority.retry_key, "scope": authority.scope, "state": authority.state, "pointer_generation": authority.pointer_generation, "observed_at": authority.observed_at}
            if operation["delivery_consumption"] is not None:
                _require(operation["delivery_consumption"] == evidence, "delivery consumption retry conflicts with durable evidence")
                if operation.get("delivery_authorization") is not None:
                    _require(operation["delivery_authorization"] == authorization_envelope, "delivery authorization retry conflicts with detached evidence")
                self._reestablish_state_durability()
                return operation
            _require(isinstance(authorization_envelope, dict), "delivery consumption requires the exact signed authorization envelope")
            operation["delivery_consumption"] = evidence
            operation["delivery_authorization"] = copy.deepcopy(authorization_envelope)
            self._validate_delivery_evidence(state)
            candidate = state["releases"][operation["candidate_release"]]
            candidate["roles"] = [role for role in candidate["roles"] if role not in {"pending", "reserved"}]
            if "recovery-protected" not in candidate["roles"]:
                candidate["roles"].append("recovery-protected")
            operation["updated_at"] = _now()
            self._save(state)
            return operation
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def begin_restart(self, operation_id: str, *, container_id: str, image_id: str, assume_locked: bool = False) -> dict[str, Any]:
        """Publish a restart intent before the first Docker disruption."""
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] == "successful-activation" and state["active_release"] == operation["candidate_release"], "restart requires the committed active operation")
            _require(isinstance(container_id, str) and container_id and isinstance(image_id, str) and image_id.startswith("sha256:"), "restart identity is malformed")
            restart = operation.get("restart")
            if restart is not None:
                if restart["phase"] == "complete":
                    now = _now()
                    restart["phase"] = "intent"
                    restart["expected_pointer_generation"] = state["pointer_generation"]
                    restart["container_id"] = container_id
                    restart["image_id"] = image_id
                    restart["started_at"] = now
                    restart["updated_at"] = now
                    operation["updated_at"] = now
                    self._save(state)
                    return state["activation_operations"][operation_id]
                _require(restart["container_id"] == container_id and restart["image_id"] == image_id, "restart retry conflicts with durable identity")
                self._reestablish_state_durability()
                return operation
            now = _now()
            operation["restart"] = {"phase": "intent", "expected_pointer_generation": state["pointer_generation"], "container_id": container_id, "image_id": image_id, "started_at": now, "updated_at": now}
            operation["updated_at"] = now
            self._save(state)
            return operation
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def transition_restart(self, operation_id: str, phase: str, *, assume_locked: bool = False) -> dict[str, Any]:
        _require(phase in {"intent", "stopped", "removed", "started", "health-verified", "complete", "recovery-required"}, "restart phase is invalid")
        legal = {"intent": {"stopped", "removed", "recovery-required"}, "stopped": {"removed", "recovery-required"}, "removed": {"started", "recovery-required"}, "started": {"health-verified", "recovery-required"}, "health-verified": {"complete", "recovery-required"}, "complete": set(), "recovery-required": {"intent", "stopped", "removed", "started", "health-verified"}}
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and isinstance(operation.get("restart"), dict), "restart intent is missing")
            current = operation["restart"]["phase"]
            if current == phase:
                self._reestablish_state_durability()
                return operation
            _require(phase in legal[current], f"illegal restart phase transition: {current} -> {phase}")
            operation["restart"]["phase"] = phase
            operation["restart"]["updated_at"] = _now()
            operation["updated_at"] = operation["restart"]["updated_at"]
            self._save(state)
            return state["activation_operations"][operation_id]
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def begin_rollback_progress(self, operation_id: str, *, container_id: str, image_id: str, assume_locked: bool = False) -> dict[str, Any]:
        """Persist recovery progress before disrupting a displaced runtime."""
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] == "rollback-intent", "rollback progress requires the durable rollback intent")
            _require(isinstance(container_id, str) and container_id, "rollback progress container identity is malformed")
            _require(isinstance(image_id, str) and image_id.startswith("sha256:"), "rollback progress image identity is malformed")
            progress = operation.get("rollback_progress")
            if progress is not None:
                _require(progress["container_id"] == container_id and progress["image_id"] == image_id, "rollback retry conflicts with durable identity")
                self._reestablish_state_durability()
                return operation
            now = _now()
            operation["rollback_progress"] = {"phase": "intent", "expected_pointer_generation": state["pointer_generation"], "container_id": container_id, "image_id": image_id, "started_at": now, "updated_at": now}
            operation["updated_at"] = now
            self._save(state)
            return operation
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def transition_rollback_progress(self, operation_id: str, phase: str, *, assume_locked: bool = False) -> dict[str, Any]:
        _require(phase in {"intent", "stopped", "removed", "started", "health-verified", "complete", "recovery-required"}, "rollback progress phase is invalid")
        legal = {"intent": {"stopped", "removed", "recovery-required"}, "stopped": {"removed", "recovery-required"}, "removed": {"started", "recovery-required"}, "started": {"health-verified", "recovery-required"}, "health-verified": {"complete", "recovery-required"}, "complete": set(), "recovery-required": {"intent", "stopped", "removed", "started", "health-verified"}}
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and isinstance(operation.get("rollback_progress"), dict), "rollback progress is missing")
            current = operation["rollback_progress"]["phase"]
            if current == phase:
                self._reestablish_state_durability()
                return operation
            _require(phase in legal[current], f"illegal rollback progress transition: {current} -> {phase}")
            operation["rollback_progress"]["phase"] = phase
            operation["rollback_progress"]["updated_at"] = _now()
            operation["updated_at"] = operation["rollback_progress"]["updated_at"]
            self._save(state)
            return state["activation_operations"][operation_id]
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def _commit_activation_state(self, state: dict[str, Any], operation: dict[str, Any], *, rollback: bool) -> None:
        candidate_id = operation["candidate_release"]
        candidate = state["releases"][candidate_id]
        expected_generation = operation["rollback_expected_pointer_generation"] if rollback else operation["expected_pointer_generation"]
        _require(expected_generation is not None and state["pointer_generation"] == expected_generation, "activation pointer generation changed during transaction")
        old_active = state["active_release"]
        old_previous = state["previous_known_good_release"]
        if rollback:
            target = operation["rollback_target"]
            if operation["rollback_kind"] == "compensation":
                _require(old_active == operation["incumbent_release"], "compensation cannot change the incumbent pointer")
                state["active_release"] = old_active
                state["previous_known_good_release"] = old_previous
                candidate["roles"] = ["retired"]
                candidate["retired_at"] = _now()
            else:
                if target == LEGACY_BASELINE_ID:
                    state["active_release"] = None
                    state["previous_known_good_release"] = LEGACY_BASELINE_ID
                else:
                    _require(target in state["releases"], "rollback target release is unknown")
                    state["active_release"] = target
                    # The live previous pointer names the incumbent after a
                    # successful forward activation.  When rolling that
                    # activation back, restore the operation's pre-activation
                    # previous pointer instead of dropping one release from
                    # the retained history.
                    fallback = operation.get("previous_known_good_release")
                    if fallback in {None, target, candidate_id}:
                        fallback = LEGACY_BASELINE_ID
                    _require(fallback == LEGACY_BASELINE_ID or fallback in state["releases"], "rollback previous-known-good release is unknown")
                    state["previous_known_good_release"] = fallback
                candidate["roles"] = ["retired"]
                candidate["retired_at"] = _now()
        else:
            _require(old_active == operation["incumbent_release"] and old_previous == operation["previous_known_good_release"], "activation incumbent or previous-known-good identity changed")
            state["active_release"] = candidate_id
            state["previous_known_good_release"] = old_active or LEGACY_BASELINE_ID
            candidate["roles"] = [role for role in candidate["roles"] if role not in {"prepared", "pending", "reserved", "recovery-protected", "in-flight", "retired"}]
            candidate["retired_at"] = None
        for pointer in (state["active_release"], state["previous_known_good_release"]):
            if pointer not in (None, LEGACY_BASELINE_ID):
                state["releases"][pointer]["roles"] = []
                state["releases"][pointer]["retired_at"] = None
        if old_previous not in (None, LEGACY_BASELINE_ID, state["active_release"], state["previous_known_good_release"]):
            previous_record = state["releases"][old_previous]
            previous_record["roles"] = ["retired"]
            previous_record["retired_at"] = _now()
        operation["phase"] = "successful-rollback" if rollback else "successful-activation"
        operation["updated_at"] = _now()
        if not (rollback and operation["rollback_kind"] == "compensation"):
            state["pointer_generation"] += 1

    def start_activation_rollback(self, operation_id: str, *, authorization_record_sha256: str, authorization_id: str, retry_key: str, rollback_kind: str, authority: _ActivationAuthority, assume_locked: bool = False) -> dict[str, Any]:
        """Persist a distinct recovery authorization binding before its use."""
        _require(provenance.SHA256_RE.fullmatch(authorization_record_sha256 or "") is not None, "rollback authorization record digest is invalid")
        _require(isinstance(authorization_id, str) and authorization_id != "" and isinstance(retry_key, str) and retry_key != "", "rollback authorization identity is invalid")
        _require(rollback_kind in {"compensation", "post-activation"}, "rollback kind is invalid")
        def apply() -> dict[str, Any]:
            state = self.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] in {"successful-activation", "incumbent-stop-observed", "candidate-start-observed", "candidate-health-verified", "compensation-authorization-consumption-pending", "recovery-required"}, "activation rollback cannot start from the current phase")
            expected_target = operation["rollback_target"] if state["active_release"] == operation["candidate_release"] else (state["active_release"] or LEGACY_BASELINE_ID)
            _require(operation["rollback_target"] == expected_target, "rollback target is not the actual incumbent")
            expected_kind = "post-activation" if state["active_release"] == operation["candidate_release"] else "compensation"
            _require(rollback_kind == expected_kind, "rollback kind does not match the observed activation state")
            self._validate_activation_authority(authority, operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], record_sha256=authorization_record_sha256, authorization_id=authorization_id, retry_key=retry_key, scope="activation-recovery", state="reserved", pointer_generation=state["pointer_generation"])
            if operation["phase"] == "compensation-authorization-consumption-pending":
                _require(operation["rollback_authorization_record_sha256"] == authorization_record_sha256 and operation["rollback_authorization_id"] == authorization_id and operation["rollback_retry_key"] == retry_key and operation["rollback_kind"] == rollback_kind and operation["rollback_expected_pointer_generation"] == state["pointer_generation"], "rollback retry conflicts with the pending recovery authorization")
                # The first publication may have been renamed into place
                # before directory fsync failed.  Revalidate and reestablish
                # durability on an exact retry of that same authorization.
                self._reestablish_state_durability()
                return operation
            if operation["phase"] == "recovery-required" and operation["rollback_authorization_record_sha256"] is not None:
                _require(operation["rollback_authorization_record_sha256"] == authorization_record_sha256 and operation["rollback_authorization_id"] == authorization_id and operation["rollback_retry_key"] == retry_key and operation["rollback_kind"] == rollback_kind and operation["rollback_expected_pointer_generation"] == state["pointer_generation"], "recovery resumption conflicts with the already-bound rollback authorization")
                operation["phase"] = "compensation-authorization-consumption-pending"
                operation["intent"].pop("recovery_phase", None)
                operation["updated_at"] = _now()
                self._save(state)
                return operation
            _require(operation["rollback_authorization_record_sha256"] is None and operation["rollback_authorization_id"] is None and operation["rollback_retry_key"] is None and operation["rollback_expected_pointer_generation"] is None, "rollback authorization is already bound to a different retry")
            operation["rollback_authorization_record_sha256"] = authorization_record_sha256
            operation["rollback_authorization_id"] = authorization_id
            operation["rollback_retry_key"] = retry_key
            operation["rollback_kind"] = rollback_kind
            operation["rollback_expected_pointer_generation"] = state["pointer_generation"]
            if operation["phase"] == "recovery-required":
                operation["intent"].pop("recovery_phase", None)
            operation["phase"] = "compensation-authorization-consumption-pending"
            operation["updated_at"] = _now()
            self._save(state)
            return operation
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def inventory(self, *, assume_locked: bool = False) -> dict[str, Any]:
        def collect() -> dict[str, Any]:
            state = self.load()
            historical_refs = self._activation_reference_set(state)
            gc_transaction_ids = set(state["gc_transactions"])
            known: list[dict[str, Any]] = []
            unknown: list[dict[str, Any]] = []
            children: list[Path] = []
            truncated = False
            for child in self.root.iterdir():
                if len(children) >= MAX_INVENTORY_ENTRIES:
                    truncated = True
                    break
                children.append(child)
            for child in children:
                if not child.is_dir() or child.is_symlink() or not child.name.startswith("release-"):
                    continue
                try:
                    _safe_directory(child, "retained release directory")
                    identity = _strict_identity(_read_json(child / "identity.json", MAX_IDENTITY_BYTES, "retained identity"))
                    digest = identity_digest(identity)
                    _require(child.name == f"release-{digest}", "publication directory is not identity-named")
                    record = state["releases"].get(digest)
                    _require(record is not None and record["publication_name"] == child.name and record["identity"] == identity, "publication has missing or conflicting retention metadata")
                    eligible = record["roles"] == ["retired"] and state["active_release"] != digest and state["previous_known_good_release"] != digest and digest not in historical_refs and digest not in gc_transaction_ids
                    known.append({"identity_sha256": digest, "publication": child.name, "roles": record["roles"], "eligible": eligible})
                except (RetentionError, OSError):
                    unknown.append({"publication": child.name, "reason": "unknown-or-ambiguous-ownership"})
            if truncated:
                unknown.append({"publication": "<inventory-truncated>", "reason": "inventory-bound-exceeded"})
            return {"contract": RETENTION_CONTRACT, "version": RETENTION_VERSION, "active_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"], "known": known, "unknown": unknown, "truncated": truncated, "legacy_baseline_protected": True}
        if assume_locked:
            return collect()
        with activity_lock(self.root):
            return collect()

    def garbage_collect(self, *, execute: bool = False, max_deletions: int = MAX_GC_DELETIONS, assume_locked: bool = False) -> dict[str, Any]:
        _require(0 <= max_deletions <= MAX_GC_DELETIONS, "garbage-collection deletion bound is invalid")
        def collect() -> dict[str, Any]:
            if execute and os.name != "posix":
                _fail("destructive retention garbage collection requires POSIX descriptor safety")
            state = self.load()
            self._validate_gc_transactions(state)
            state = self.load()
            inventory = self.inventory(assume_locked=True)
            transaction_ids = set(state["gc_transactions"])
            historical_refs = self._activation_reference_set(state)
            prepared_refs = {
                operation["release_sha256"]
                for operation in state["operations"].values()
                if operation.get("kind") == "immutable-runtime-preparation" and operation.get("phase") == "completed"
            }
            transaction_unknown = [{"publication": transaction["publication_name"], "reason": "gc-transaction-recovery-required"} for transaction in state["gc_transactions"].values() if not (self.root / transaction["publication_name"]).exists()]
            candidates = [] if inventory.get("truncated") else [item for item in inventory["known"] if item["eligible"] and item["identity_sha256"] not in transaction_ids and item["identity_sha256"] not in historical_refs and item["identity_sha256"] not in prepared_refs]
            candidates = candidates[:max_deletions]
            deleted: list[str] = []
            if execute:
                for item in candidates:
                    digest = item["identity_sha256"]
                    current = self.load()
                    _require(current["active_release"] != digest and current["previous_known_good_release"] != digest, "release became protected during garbage collection")
                    _require(digest not in self._activation_reference_set(current), "release became protected by historical activation evidence")
                    record = current["releases"].get(digest)
                    _require(record is not None and record["roles"] == ["retired"], "release became ineligible during garbage collection")
                    path = self.root / record["publication_name"]
                    owner = self._verify_owned_release(path, record)
                    current["gc_transactions"][digest] = {"release_sha256": digest, "publication_name": path.name, "owner": owner, "phase": "planned", "started_at": _now()}
                    self._save(current)
                    current = self.load()
                    current["gc_transactions"][digest]["phase"] = "deleting"
                    self._save(current)
                    self._delete_owned_release(path, record, owner)
                    deleted.append(digest)
                    current = self.load()
                    current["releases"].pop(digest, None)
                    current["gc_transactions"].pop(digest, None)
                    self._save(current)
            return {"dry_run": not execute, "candidates": [item["identity_sha256"] for item in candidates], "deleted": deleted, "unknown": inventory["unknown"] + transaction_unknown, "protected": sorted({item["identity_sha256"] for item in inventory["known"] if not item["eligible"]} | transaction_ids | historical_refs | prepared_refs)}
        if assume_locked:
            return collect()
        with activity_lock(self.root):
            return collect()

    def _verify_owned_prepared(self, prepared_root: Path, path: Path, state: dict[str, Any], digest: str, *, transaction: dict[str, Any] | None = None) -> tuple[dict[str, int], dict[str, int], str]:
        _require(path.parent == prepared_root and path.name == f"candidate-{digest}", "prepared-runtime ownership path changed")
        root_stat = os.lstat(prepared_root)
        path_stat = os.lstat(path)
        _require(stat.S_ISDIR(root_stat.st_mode) and not stat.S_ISLNK(root_stat.st_mode) and stat.S_ISDIR(path_stat.st_mode) and not stat.S_ISLNK(path_stat.st_mode), "prepared-runtime ownership directory is unsafe")
        if os.name == "posix":
            _require(root_stat.st_uid == os.geteuid() and path_stat.st_uid == os.geteuid() and stat.S_IMODE(root_stat.st_mode) & 0o077 == 0 and stat.S_IMODE(path_stat.st_mode) & 0o077 == 0, "prepared-runtime ownership is not private or owner-controlled")
        record = state["releases"].get(digest)
        _require(isinstance(record, dict) and record["identity_sha256"] == digest, "prepared-runtime release registration is missing")
        operations = [item for item in state["operations"].values() if item.get("release_sha256") == digest and item.get("kind") == "immutable-runtime-preparation" and item.get("phase") == "completed" and isinstance(item.get("metadata_sha256"), str)]
        _require(len(operations) == 1, "prepared-runtime ownership record is missing or ambiguous")
        metadata_sha256 = operations[0]["metadata_sha256"]
        metadata_path = path / "preparation.json"
        try:
            metadata_stat = os.lstat(metadata_path)
        except FileNotFoundError:
            metadata_stat = None
        _require(metadata_stat is None or (stat.S_ISREG(metadata_stat.st_mode) and not stat.S_ISLNK(metadata_stat.st_mode)), "prepared-runtime ownership metadata is substituted")
        if metadata_stat is not None:
            metadata_bytes = metadata_path.read_bytes()
            _require(hashlib.sha256(metadata_bytes).hexdigest() == metadata_sha256, "prepared-runtime ownership metadata changed")
            metadata = _read_json(metadata_path, MAX_STATE_BYTES, "prepared-runtime ownership metadata")
            candidate = metadata.get("candidate") if isinstance(metadata, dict) else None
            _require(isinstance(candidate, dict) and candidate.get("identity_sha256") == digest and candidate.get("runtime_path") == str(path / "runtime"), "prepared-runtime ownership metadata is substituted")
        else:
            _require(transaction is not None and transaction.get("metadata_sha256") == metadata_sha256 and transaction.get("release_sha256") == digest, "prepared-runtime deletion recovery lacks its original durable metadata binding")
        return ({"st_dev": int(root_stat.st_dev), "st_ino": int(root_stat.st_ino), "st_uid": int(root_stat.st_uid)}, {"st_dev": int(path_stat.st_dev), "st_ino": int(path_stat.st_ino), "st_uid": int(path_stat.st_uid)}, metadata_sha256)

    def _delete_owned_prepared(self, prepared_root: Path, path: Path, root_owner: dict[str, int], owner: dict[str, int]) -> None:
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        parent_fd = os.open(prepared_root, flags)
        try:
            parent_stat = os.fstat(parent_fd)
            _require({"st_dev": int(parent_stat.st_dev), "st_ino": int(parent_stat.st_ino), "st_uid": int(parent_stat.st_uid)} == root_owner, "prepared-runtime root changed during deletion")
            child_fd = os.open(path.name, flags, dir_fd=parent_fd)
            try:
                child_stat = os.fstat(child_fd)
                _require({"st_dev": int(child_stat.st_dev), "st_ino": int(child_stat.st_ino), "st_uid": int(child_stat.st_uid)} == owner, "prepared-runtime ownership changed during deletion")
                def remove_contents(directory_fd: int) -> None:
                    for name in os.listdir(directory_fd):
                        entry = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                        if stat.S_ISLNK(entry.st_mode):
                            _require(entry.st_uid == os.geteuid() and entry.st_nlink == 1, "prepared-runtime symlink ownership changed")
                            os.unlink(name, dir_fd=directory_fd)
                        elif stat.S_ISDIR(entry.st_mode):
                            nested_fd = os.open(name, flags, dir_fd=directory_fd)
                            try:
                                nested_stat = os.fstat(nested_fd)
                                _require(nested_stat.st_uid == os.geteuid() and nested_stat.st_nlink >= 1, "prepared-runtime child ownership changed")
                                remove_contents(nested_fd)
                            finally:
                                os.close(nested_fd)
                            os.rmdir(name, dir_fd=directory_fd)
                        else:
                            _require(stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1 and entry.st_uid == os.geteuid(), "prepared-runtime file ownership changed")
                            os.unlink(name, dir_fd=directory_fd)
                remove_contents(child_fd)
            finally:
                os.close(child_fd)
            os.rmdir(path.name, dir_fd=parent_fd)
            _fsync_directory(prepared_root, required=True)
        except OSError as error:
            _fail(f"descriptor-bound prepared-runtime deletion failed: {error}")
        finally:
            os.close(parent_fd)

    def garbage_collect_prepared(self, prepared_root: Path, *, execute: bool = False, max_deletions: int = MAX_GC_DELETIONS, assume_locked: bool = False) -> dict[str, Any]:
        """Dry-run or remove obsolete prepared runtimes under durable ownership."""
        _require(prepared_root.is_absolute() and prepared_root.is_dir() and not prepared_root.is_symlink(), "prepared-runtime root is unavailable")
        _require(0 <= max_deletions <= MAX_GC_DELETIONS, "prepared-runtime deletion bound is invalid")
        def collect() -> dict[str, Any]:
            state = self.load()
            self._validate_gc_transactions(state)
            recovered: list[str] = []
            for digest, transaction in list(state["prepared_gc_transactions"].items()):
                path = prepared_root / transaction["prepared_path"]
                try:
                    os.lstat(path)
                except FileNotFoundError:
                    root_stat = os.lstat(prepared_root)
                    root_owner = {"st_dev": int(root_stat.st_dev), "st_ino": int(root_stat.st_ino), "st_uid": int(root_stat.st_uid)}
                    _require(root_owner == transaction["root_owner"], "prepared-runtime interrupted deletion root ownership changed")
                    if os.name == "posix":
                        _require(root_stat.st_uid == os.geteuid() and stat.S_IMODE(root_stat.st_mode) & 0o077 == 0, "prepared-runtime root ownership is not private")
                    if execute:
                        current = self.load()
                        _require(current["prepared_gc_transactions"].get(digest) == transaction, "prepared-runtime recovery marker changed")
                        current["operations"] = {operation_id: operation for operation_id, operation in current["operations"].items() if not (operation.get("release_sha256") == digest and operation.get("kind") == "immutable-runtime-preparation" and operation.get("phase") == "completed")}
                        current["prepared_gc_transactions"].pop(digest, None)
                        self._save(current)
                        recovered.append(digest)
                    continue
                except OSError as error:
                    _fail(f"prepared-runtime recovery inspection failed: {error}")
            if execute and recovered:
                state = self.load()
            active_refs = self._activation_reference_set(state)
            protected = {value for value in (state["active_release"], state["previous_known_good_release"]) if isinstance(value, str) and value != LEGACY_BASELINE_ID}
            candidates: list[str] = []
            unknown: list[dict[str, str]] = []
            for path in sorted(prepared_root.iterdir(), key=lambda item: item.name):
                if not path.name.startswith("candidate-"):
                    continue
                digest = path.name.removeprefix("candidate-")
                if provenance.SHA256_RE.fullmatch(digest) is None or not path.is_dir() or path.is_symlink():
                    unknown.append({"prepared_path": path.name, "reason": "unknown-or-ambiguous-ownership"})
                    continue
                if digest in protected or digest in active_refs or digest in state["prepared_gc_transactions"]:
                    if digest in state["prepared_gc_transactions"] and digest not in protected and digest not in active_refs:
                        transaction = state["prepared_gc_transactions"][digest]
                        root_owner, owner, _ = self._verify_owned_prepared(prepared_root, path, state, digest, transaction=transaction)
                        _require(transaction["owner"] == owner and transaction["root_owner"] == root_owner, "prepared-runtime interrupted deletion ownership changed")
                        candidates.append(digest)
                    continue
                record = state["releases"].get(digest)
                if record is None or record["roles"] != ["retired"]:
                    unknown.append({"prepared_path": path.name, "reason": "unregistered-prepared-runtime"})
                    continue
                self._verify_owned_prepared(prepared_root, path, state, digest)
                candidates.append(digest)
            candidates = candidates[:max_deletions]
            deleted: list[str] = []
            if execute:
                if os.name != "posix":
                    _fail("destructive prepared-runtime garbage collection requires POSIX descriptor safety")
                for digest in candidates:
                    current = self.load()
                    _require(digest not in self._activation_reference_set(current) and current["active_release"] != digest and current["previous_known_good_release"] != digest, "prepared runtime became protected during garbage collection")
                    path = prepared_root / f"candidate-{digest}"
                    transaction = current["prepared_gc_transactions"].get(digest)
                    root_owner, owner, metadata_sha256 = self._verify_owned_prepared(prepared_root, path, current, digest, transaction=transaction)
                    if transaction is None:
                        current["prepared_gc_transactions"][digest] = {"release_sha256": digest, "prepared_path": path.name, "owner": owner, "root_owner": root_owner, "metadata_sha256": metadata_sha256, "phase": "planned", "started_at": _now()}
                        self._save(current)
                        current = self.load()
                    else:
                        _require(transaction["metadata_sha256"] == metadata_sha256, "prepared-runtime interrupted deletion metadata identity changed")
                        _require(transaction["owner"] == owner and transaction["root_owner"] == root_owner, "prepared-runtime interrupted deletion ownership changed")
                    current["prepared_gc_transactions"][digest]["phase"] = "deleting"
                    self._save(current)
                    self._delete_owned_prepared(prepared_root, path, root_owner, owner)
                    deleted.append(digest)
                    current = self.load()
                    current["operations"] = {operation_id: operation for operation_id, operation in current["operations"].items() if not (operation.get("release_sha256") == digest and operation.get("kind") == "immutable-runtime-preparation" and operation.get("phase") == "completed")}
                    current["prepared_gc_transactions"].pop(digest, None)
                    self._save(current)
            return {"dry_run": not execute, "candidates": candidates, "deleted": deleted, "recovered": recovered, "unknown": unknown, "protected": sorted(protected | active_refs | set(state["prepared_gc_transactions"]))}
        if assume_locked:
            return collect()
        with activity_lock(self.root):
            return collect()

    def garbage_collect_coordinated(self, prepared_root: Path, *, execute: bool = False, max_deletions: int = MAX_GC_DELETIONS) -> dict[str, Any]:
        """GC prepared and publication material under one durable lock order."""
        with activity_lock(self.root):
            if execute:
                # Detach safely completed terminal records before inventorying
                # physical material. Pointer identities, unresolved
                # transactions, and incomplete restart/rollback phases remain
                # protected by the active state validator.
                self.retire_activation_history(max_records=MAX_ACTIVATION_OPERATIONS, assume_locked=True)
            prepared = self.garbage_collect_prepared(prepared_root, execute=execute, max_deletions=max_deletions, assume_locked=True)
            publication = self.garbage_collect(execute=execute, max_deletions=max_deletions, assume_locked=True)
            return {"dry_run": not execute, "prepared": prepared, "publication": publication}

    def recover(self, *, assume_locked: bool = False) -> dict[str, Any]:
        """Explicitly reconcile interrupted GC transactions under the shared lock."""
        def apply() -> dict[str, Any]:
            state = self.load()
            self._recover_gc_transactions(state)
            final_state = self.load()
            recovered = sorted(
                digest for digest, record in final_state["releases"].items()
                if "recovery-protected" in record["roles"] and digest in final_state["gc_transactions"]
            )
            return {"recovered": recovered, "dry_run": False}
        if assume_locked:
            return apply()
        with activity_lock(self.root):
            return apply()

    def _recover_gc_transactions(self, state: dict[str, Any]) -> None:
        self._validate_gc_transactions(state)
        changed = False
        for digest, transaction in list(state["gc_transactions"].items()):
            record = state["releases"].get(digest)
            path = self.root / transaction["publication_name"]
            if record is None or transaction["publication_name"] != f"release-{digest}":
                _fail("retention GC transaction has conflicting ownership")
            if "recovery-protected" not in record["roles"]:
                record["roles"].append("recovery-protected")
                if "retired" in record["roles"]:
                    record["roles"].remove("retired")
                    record["retired_at"] = None
                changed = True
        if changed:
            self._save(state)

    def _validate_gc_transactions(self, state: dict[str, Any]) -> None:
        historical_refs = self._activation_reference_set(state)
        for digest, transaction in state["gc_transactions"].items():
            _require(state["active_release"] != digest and state["previous_known_good_release"] != digest, "GC transaction references a protected release")
            _require(not any(operation["release_sha256"] == digest for operation in state["operations"].values()), "GC transaction conflicts with an in-flight operation")
            _require(digest not in historical_refs, "GC transaction conflicts with historical activation evidence")
            record = state["releases"].get(digest)
            _require(record is not None and set(record["roles"]) <= {"retired", "recovery-protected"}, "GC transaction references an invalid release role")
            path = self.root / transaction["publication_name"]
            if path.exists():
                self._verify_owned_release(path, record)

    @staticmethod
    def _activation_reference_set(state: dict[str, Any]) -> set[str]:
        """Return physical references that still need retained release material.

        Active activation records remain physical references even after a
        terminal phase because their candidate/incumbent/rollback identities
        are still required by the state validator and may be needed for
        restart, rollback, or recovery.  Only records moved to retired
        history by the retirement predicate can stop protecting material.
        """
        references: set[str] = set()
        operations = state.get("activation_operations", {}).values()
        for operation in operations:
            for field in ("candidate_release", "incumbent_release", "previous_known_good_release", "rollback_target"):
                value = operation.get(field)
                if isinstance(value, str) and value != LEGACY_BASELINE_ID:
                    references.add(value)
        for operation in state.get("retired_activation_history", {}).values():
            # Retired terminal records retain identities and signed replay
            # evidence for audit/recovery, but no longer pin physical release
            # material. A missing delivery authorization is the one case
            # that must keep the candidate present for exact recovery.
            if operation.get("delivery_consumption") is not None and operation.get("delivery_authorization") is None:
                value = operation.get("candidate_release")
                if isinstance(value, str) and value != LEGACY_BASELINE_ID:
                    references.add(value)
        return references

    def acknowledge_gc_deletion(self, identity_sha256: str, owner: dict[str, int], *, assume_locked: bool = False) -> None:
        """Explicitly finalize a missing-path GC transaction after owner review."""
        def apply() -> None:
            state = self.load()
            transaction = state["gc_transactions"].get(identity_sha256)
            record = state["releases"].get(identity_sha256)
            _require(transaction is not None and record is not None, "GC deletion transaction is unknown")
            _require(transaction["owner"] == owner and transaction["phase"] == "deleting", "GC deletion ownership confirmation is invalid")
            _require(state["active_release"] != identity_sha256 and state["previous_known_good_release"] != identity_sha256, "cannot finalize protected GC deletion")
            _require("recovery-protected" in record["roles"] and not (self.root / transaction["publication_name"]).exists(), "GC deletion is not explicitly recovery-ready")
            _require(not any(operation["release_sha256"] == identity_sha256 for operation in state["operations"].values()), "GC deletion conflicts with an in-flight operation")
            state["releases"].pop(identity_sha256, None)
            state["gc_transactions"].pop(identity_sha256, None)
            self._save(state)
        if assume_locked:
            apply()
        else:
            with activity_lock(self.root):
                apply()

    def _verify_owned_release(self, path: Path, record: dict[str, Any]) -> dict[str, int]:
        _require(path.parent == self.root and path.name == record["publication_name"], "release ownership path changed")
        metadata = os.lstat(path)
        _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), "release ownership directory is unsafe")
        if os.name == "posix":
            _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, "release ownership directory is not private or owner-controlled")
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
            try:
                opened = os.fstat(descriptor)
                _require((opened.st_dev, opened.st_ino, opened.st_uid) == (metadata.st_dev, metadata.st_ino, metadata.st_uid), "release ownership directory changed during inspection")
            finally:
                os.close(descriptor)
        identity = _strict_identity(_read_json(path / "identity.json", MAX_IDENTITY_BYTES, "retained identity"))
        _require(identity_digest(identity) == record["identity_sha256"] and identity == record["identity"], "release ownership identity changed")
        allowed = set(record["evidence"]) | {"identity.json", "artifact-service.zip"}
        _require({child.name for child in path.iterdir()} == allowed, "release contains unknown or missing material")
        for name, evidence in record["evidence"].items():
            actual = _file_evidence(path / name, MAX_EVIDENCE_BYTES if name != "artifact-service.zip" else provenance.MAX_ARTIFACT_BYTES, f"retained {name}")
            _require(actual == evidence, f"retained {name} changed")
        return {"st_dev": int(metadata.st_dev), "st_ino": int(metadata.st_ino), "st_uid": int(metadata.st_uid)}

    def _delete_owned_release(self, path: Path, record: dict[str, Any], owner: dict[str, int]) -> None:
        """Delete one already-verified flat release through descriptor-bound names."""
        parent_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        parent_fd = os.open(self.root, parent_flags)
        release_fd = None
        try:
            parent_stat = os.fstat(parent_fd)
            root_stat = os.lstat(self.root)
            _require((parent_stat.st_dev, parent_stat.st_ino, parent_stat.st_uid) == (root_stat.st_dev, root_stat.st_ino, root_stat.st_uid), "publication root changed during deletion")
            release_fd = os.open(path.name, parent_flags, dir_fd=parent_fd)
            release_stat = os.fstat(release_fd)
            _require({"st_dev": int(release_stat.st_dev), "st_ino": int(release_stat.st_ino), "st_uid": int(release_stat.st_uid)} == owner, "release ownership changed during deletion")
            for name in ("identity.json", *record["evidence"].keys()):
                child_stat = os.stat(name, dir_fd=release_fd, follow_symlinks=False)
                _require(stat.S_ISREG(child_stat.st_mode) and not stat.S_ISLNK(child_stat.st_mode) and child_stat.st_nlink == 1, "release evidence changed during deletion")
                if os.name == "posix":
                    _require(child_stat.st_uid == os.geteuid() and stat.S_IMODE(child_stat.st_mode) & 0o077 == 0, "release evidence ownership changed during deletion")
                os.unlink(name, dir_fd=release_fd)
            os.rmdir(path.name, dir_fd=parent_fd)
            _fsync_directory(self.root, required=True)
        except OSError as error:
            _fail(f"descriptor-bound release deletion failed: {error}")
        finally:
            if release_fd is not None:
                os.close(release_fd)
            os.close(parent_fd)

    def verify_retained_offline(self, identity_sha256: str, *, trusted_root: Path, trusted_root_version: str, verifier_version: str | None = None, authorization_public_key: Path | None = None, authorization_key_id: str | None = None, authorization_key_fingerprint: str | None = None, authorization_allowlist: Path | None = None, excluded_roots: tuple[Path, ...] = (), assume_locked: bool = False, authorization_trust: Any | None = None) -> dict[str, Any]:
        """Re-verify retained evidence without reserving or consuming authority.

        Candidate authorization is checked against the owner-supplied key and
        revision policy at the authorization's historical issuance time. No
        replay journal is opened and no current online authority is consulted.
        """
        _require(isinstance(trusted_root_version, str) and len(trusted_root_version) == 16 and all(char in "0123456789abcdef" for char in trusted_root_version), "independent trusted-root version is malformed")
        _require(trusted_root.is_absolute() and trusted_root.is_file() and not trusted_root.is_symlink(), "independent trusted root is unavailable")
        for base in (self.root, self.repository_root, *excluded_roots):
            try:
                trusted_root.resolve().relative_to(base.resolve())
            except ValueError:
                pass
            else:
                _fail("independent trusted root must be outside retention and checkout roots")
        trusted_metadata = _private_regular_file(trusted_root, "independent trusted root")
        if os.name == "posix":
            _require(trusted_metadata.st_uid == os.geteuid() and stat.S_IMODE(trusted_metadata.st_mode) & 0o077 == 0, "independent trusted root is not private")
        def verify() -> dict[str, Any]:
            state = self.load()
            record = state["releases"].get(identity_sha256)
            _require(record is not None, "offline verification release is unknown")
            evidence = record["evidence"]
            required = {"artifact-service.zip", "attestation-bundle.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}
            _require(required.issubset(evidence), "retained offline verification evidence is incomplete")
            release_path = self.root / record["publication_name"]
            self._verify_owned_release(release_path, record)
            identity = record["identity"]
            candidate_identity = provenance.TrustedReleaseIdentity(**identity)
            candidate_delivery = candidate_identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS
            if candidate_delivery:
                candidate_required = {"authorization-envelope.json", "independent-verification-context.json"}
                _require(candidate_required.issubset(evidence), "retained candidate authorization evidence is incomplete")
                _require(authorization_public_key is not None and authorization_allowlist is not None and isinstance(authorization_key_id, str) and authorization_key_id != "" and isinstance(authorization_key_fingerprint, str) and provenance.SHA256_RE.fullmatch(authorization_key_fingerprint) is not None, "historical candidate verification requires explicit authorization trust inputs")
                for trust_path, label in ((authorization_public_key, "historical authorization public key"), (authorization_allowlist, "historical authorization revision allowlist")):
                    assert trust_path is not None
                    _require(trust_path.is_absolute() and not trust_path.is_symlink(), f"{label} is unavailable")
                    for base in (self.root, self.repository_root, *excluded_roots):
                        try:
                            trust_path.resolve().relative_to(base.resolve())
                        except ValueError:
                            continue
                        _fail(f"{label} must be outside mutable retention, checkout, and receiver roots")
                context_path = release_path / "independent-verification-context.json"
                context_raw = provenance._read_bounded_bytes(context_path, MAX_EVIDENCE_BYTES, "retained candidate verification context")
                _require(context_raw == provenance._canonical_json(_read_json(context_path, MAX_EVIDENCE_BYTES, "retained candidate verification context")) + b"\n", "retained candidate verification context is not canonical")
                context = _read_json(context_path, MAX_EVIDENCE_BYTES, "retained candidate verification context")
                provenance.validate_candidate_verification_context(context, candidate_identity)
                context_digest = hashlib.sha256(context_raw).hexdigest()
                envelope_path = release_path / "authorization-envelope.json"
                envelope_raw = provenance._read_bounded_bytes(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained authorization envelope")
                envelope = _read_json(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained authorization envelope")
                _require(envelope_raw == provenance._canonical_json(envelope) + b"\n", "retained authorization envelope is not canonical")
                allowlist_value = _read_json(authorization_allowlist, MAX_EVIDENCE_BYTES, "historical authorization revision allowlist")
                _require(isinstance(allowlist_value, dict) and set(allowlist_value) == {"producer_workflow", "producer_revisions", "signer_workflow", "signer_revisions"}, "historical authorization revision allowlist is malformed")
                try:
                    allowlist = provenance.AuthorizationRevisionAllowlist(
                        producer_workflow=allowlist_value["producer_workflow"],
                        producer_revisions=tuple(allowlist_value["producer_revisions"]),
                        signer_workflow=allowlist_value["signer_workflow"],
                        signer_revisions=tuple(allowlist_value["signer_revisions"]),
                    )
                    provenance.validate_authorization_revision_allowlist(allowlist)
                    trust = provenance.AuthorizationTrustConfig(authorization_public_key, authorization_key_id, authorization_key_fingerprint, self.repository_root)
                    if authorization_trust is not None:
                        # Adds only the routine key; the owner key stays the one named above.
                        _require((authorization_trust.public_key_path, authorization_trust.expected_key_id, authorization_trust.expected_public_key_sha256) == (authorization_public_key, authorization_key_id, authorization_key_fingerprint), "historical authorization trust is contradictory")
                        trust = provenance.AuthorizationTrustConfig(authorization_public_key, authorization_key_id, authorization_key_fingerprint, self.repository_root, authorization_trust.routine_public_key_path, authorization_trust.routine_key_id, authorization_trust.routine_public_key_sha256)
                    historical_authorization = provenance.verify_signed_authorization_record(envelope, trust, candidate_identity, allowlist, historical=True)
                except (TypeError, provenance.ProvenanceError) as error:
                    _fail(f"retained candidate authorization is invalid: {error}")
                _require(historical_authorization.scope == "forward-release" and historical_authorization.context == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT and historical_authorization.verification_context_sha256 == context_digest, "retained candidate authorization is not bound to the historical verification context")
            outer_digest, outer_bytes = provenance._sha256_file(release_path / "artifact-service.zip", provenance.MAX_ARTIFACT_BYTES, "retained artifact-service ZIP")
            _require(outer_digest == identity["artifact_service_zip_sha256"] and outer_bytes == identity["artifact_service_zip_bytes"], "retained outer artifact does not match the immutable release identity")
            expectation = _read_json(release_path / "verification-expectation.json", MAX_EVIDENCE_BYTES, "retained verification expectation")
            receipt = _read_json(release_path / "verification-receipt.json", MAX_EVIDENCE_BYTES, "retained verification receipt")
            _require(isinstance(expectation, dict) and expectation.get("contract") == "clashcookies.retained-verification-expectation" and expectation.get("version") == 1, "retained verification expectation is not bound")
            _require(expectation.get("identity_sha256") == identity_sha256, "retained verification expectation identity is not bound")
            try:
                provenance.validate_expectation_identity_binding(provenance.TrustedReleaseIdentity(**identity), expectation)
            except (TypeError, provenance.ProvenanceError) as error:
                _fail(f"retained verification expectation does not match the immutable release identity: {error}")
            _require(isinstance(receipt, dict) and receipt.get("status") == "verified-provenance-only" and receipt.get("authenticated") is True, "retained verification receipt is not an authenticated receipt")
            retained_root_digest, retained_root_bytes = provenance._sha256_file(release_path / "trusted-root.jsonl", provenance.MAX_BUNDLE_BYTES, "retained trusted root")
            root_digest, root_bytes = provenance._sha256_file(trusted_root, provenance.MAX_BUNDLE_BYTES, "independent trusted root")
            _require(expectation.get("trusted_root_sha256") == root_digest == retained_root_digest and expectation.get("trusted_root_bytes") == root_bytes == retained_root_bytes and expectation.get("trusted_root_version") == trusted_root_version, "trusted-root version, fingerprint, or retained snapshot does not match the verification expectation")
            with tempfile.TemporaryDirectory(prefix="retained-verify-", dir=self.root) as directory_name:
                temporary = Path(directory_name)
                archive_path = temporary / identity["archive_name"]
                with ZipFile(release_path / "artifact-service.zip") as service:
                    _require(identity["archive_name"] in service.namelist(), "retained artifact is missing the authenticated archive")
                    with service.open(identity["archive_name"]) as source, archive_path.open("wb") as target:
                        expected_archive_bytes = int(identity["archive_bytes"])
                        copied_archive_bytes = 0
                        remaining = expected_archive_bytes
                        while remaining:
                            chunk = source.read(min(1024 * 1024, remaining))
                            if not chunk:
                                break
                            target.write(chunk)
                            copied_archive_bytes += len(chunk)
                            remaining -= len(chunk)
                        _require(copied_archive_bytes == expected_archive_bytes and source.read(1) == b"", "retained archive does not match the authenticated exact size")
                actual_version = verifier_version or expectation.get("verifier_version", provenance.SUPPORTED_GH_VERSION)
                verified = provenance.run_gh_attestation_verify(archive_path, bundle=release_path / "attestation-bundle.json", repository=expectation["repository"], signer_workflow=expectation["signer_workflow"], signer_revision=expectation["signer_revision"], source_ref=expectation["source_ref"], source_sha=expectation["source_sha"], verifier_version=actual_version, custom_trusted_root=trusted_root, offline=True, repository_root=self.repository_root, excluded_roots=(self.repository_root, self.root, *excluded_roots))
                _require(verified.get("_trustedRootSha256") == root_digest and verified.get("_trustedRootBytes") == root_bytes, "offline verifier did not report the independently pinned trusted-root snapshot")
                authenticated = provenance.validate_verified_result(verified, archive_name=identity["archive_name"], archive_digest=identity["archive_sha256"], archive_bytes=identity["archive_bytes"], expected=expectation, run_metadata=None, require_run_metadata=False)
                fresh_receipt = authenticated.diagnostic_json()
                _require(receipt == fresh_receipt, "retained verification receipt does not match reverified authenticated provenance")
                result = dict(fresh_receipt)
                if candidate_delivery:
                    result["authorizationDiagnostic"] = {"historicalSignatureValid": True, "historicalLifecycleValidAtIssuedAt": True, "deliveryTimeValidity": "not-evaluated", "replayStatus": "not-evaluated", "replayMutation": "none"}
                return result
        if assume_locked:
            return verify()
        with activity_lock(self.root):
            return verify()


def gc_command(publication_root: Path, repository_root: Path, *, execute: bool, max_deletions: int, recover: bool = False) -> dict[str, Any]:
    store = RetentionStore(publication_root, repository_root=repository_root)
    if recover:
        return store.recover()
    return store.garbage_collect(execute=execute, max_deletions=max_deletions)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="bounded durable artifact retention inventory and GC")
    parser.add_argument("--publication-root", required=True)
    parser.add_argument("--repository-root", required=True)
    action_group = parser.add_mutually_exclusive_group()
    action_group.add_argument("--execute", action="store_true", help="execute the separately requested bounded deletion")
    action_group.add_argument("--recover", action="store_true", help="explicitly reconcile interrupted deletion transactions")
    parser.add_argument("--max-deletions", type=int, default=MAX_GC_DELETIONS)
    args = parser.parse_args()
    try:
        print(json.dumps(gc_command(Path(args.publication_root), Path(args.repository_root), execute=args.execute, recover=args.recover, max_deletions=args.max_deletions), sort_keys=True))
    except (RetentionError, OSError, ValueError) as error:
        print(f"[durable-artifact-retention] blocked: {error}", file=__import__("sys").stderr)
        raise SystemExit(1)
