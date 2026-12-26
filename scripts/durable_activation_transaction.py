#!/usr/bin/env python3
"""Non-operational, durable activation transaction contract.

This module owns no runtime process and performs no Docker action.  It binds an
exact retained candidate, completed immutable preparation, independently
signed activation authority, and the retention owner's pointer transaction.
External runtime results are accepted only as explicitly marked isolated-test
evidence until the later operational activation milestone exists.
"""

from __future__ import annotations

from dataclasses import dataclass
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import threading
from typing import Any

import durable_artifact_retention as retention
import immutable_runtime_preparation as preparation
import migration_compatibility as migrations
import runtime_artifact_provenance as provenance


ACTIVATION_CONTRACT = "clashcookies.durable-activation-transaction"
ACTIVATION_VERSION = 1
ACTIVATION_AUTHORIZATION_FORWARD = "activation-forward"
ACTIVATION_AUTHORIZATION_RECOVERY = "activation-recovery"
AUTOMATIC_BACKUP_RECEIPT_PATH = Path("/var/lib/clashcookies-backup-receipts/deploy-success.json")
AUTOMATIC_BACKUP_RECEIPT_MAX_BYTES = 4096
AUTOMATIC_BACKUP_RECEIPT_MAX_AGE_SECONDS = 26 * 60 * 60

_DURABLE_INTENT_BINDING_FIELDS = (
    "operation_id", "phase", "retry_key", "candidate_release",
    "preparation_metadata_sha256", "authorization_record_sha256",
    "authorization_id", "authorization_scope", "incumbent_release",
    "previous_known_good_release", "rollback_target", "rollback_kind",
    "rollback_authorization_record_sha256", "rollback_authorization_id",
    "rollback_retry_key", "expected_pointer_generation",
    "rollback_expected_pointer_generation",
)


class ActivationError(RuntimeError):
    """Raised when activation evidence, authority, or durable state is unsafe."""


def _fail(message: str) -> None:
    raise ActivationError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"activation binding is not canonical JSON: {error}")


def activation_binding(*, operation_id: str, retry_key: str, candidate_release: str, preparation_metadata_sha256: str, incumbent_release: str | None, previous_known_good_release: str | None, rollback_target: str | None, expected_pointer_generation: int, destination: str, recovery_kind: str | None = None, authorization_retry_key: str | None = None, execution_mode: str = "isolated-test", migration: dict[str, Any] | None = None, automatic_migration_backup: dict[str, Any] | None = None) -> dict[str, Any]:
    """Build the exact signed context that makes activation authority operation-specific."""
    value = {
        "contract": ACTIVATION_CONTRACT,
        "version": ACTIVATION_VERSION,
        "operation_id": operation_id,
        "retry_key": retry_key,
        "candidate_release": candidate_release,
        "preparation_metadata_sha256": preparation_metadata_sha256,
        "incumbent_release": incumbent_release,
        "previous_known_good_release": previous_known_good_release,
        "rollback_target": rollback_target,
        "expected_pointer_generation": expected_pointer_generation,
        "destination": destination,
        "recovery_kind": recovery_kind,
        "authorization_retry_key": retry_key if authorization_retry_key is None else authorization_retry_key,
    }
    if execution_mode == "operational":
        value["execution_mode"] = "operational"
    if migration is not None:
        base_fields = {"required", "candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256", "phase", "outcome", "evidence_sha256", "observed_at"}
        _require(isinstance(migration, dict) and (set(migration) == base_fields or set(migration) == base_fields | {"compatibility"} or set(migration) == base_fields | {"database_observation_sha256"} or set(migration) == base_fields | {"compatibility", "database_observation_sha256"}), "migration authorization binding is malformed")
        retention.validate_migration_compatibility(migration.get("compatibility"))
        value["migration"] = {key: migration[key] for key in ("required", "candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256")}
        if "compatibility" in migration:
            value["migration"]["compatibility"] = migration["compatibility"]
    if automatic_migration_backup is not None:
        _require(migration is not None and migration.get("required") is True, "automatic migration backup cannot bind a code-only activation")
        value["automaticMigrationBackup"] = automatic_migration_backup
    _require(len(_canonical(value)) <= 64 * 1024, "activation binding exceeds its size limit")
    return value


def activation_binding_digest(binding: dict[str, Any]) -> str:
    return hashlib.sha256(_canonical(binding)).hexdigest()


_AUTOMATIC_MIGRATION_BACKUP_FIELDS = frozenset({
    "contract", "version", "target_sha", "operation_id",
    "preparation_metadata_sha256", "candidate_inventory_sha256",
    "candidate_schema_sha256", "database_identity_sha256",
    "database_observation_sha256", "receipt_id", "backup_id",
    "invocation_id", "backup_sha256", "bytes", "created_at", "completed_at",
    "verified_at", "daily_object_key",
})


def _read_protected_backup_receipt(*, now: datetime | None = None) -> dict[str, Any]:
    """Read only the fixed backup-service receipt, rejecting path and file substitution."""
    path = AUTOMATIC_BACKUP_RECEIPT_PATH
    for parent in reversed(path.parents):
        try:
            info = os.lstat(parent)
        except OSError as error:
            _fail(f"protected backup receipt parent is unavailable: {type(error).__name__}")
        _require(stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode), "protected backup receipt parent is unsafe")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError as error:
        _fail(f"protected backup receipt cannot be opened: {type(error).__name__}")
    try:
        before = os.fstat(descriptor)
        _require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and 0 < before.st_size <= AUTOMATIC_BACKUP_RECEIPT_MAX_BYTES, "protected backup receipt file identity or size is unsafe")
        _require(stat.S_IMODE(before.st_mode) & 0o022 == 0, "protected backup receipt is group or world writable")
        chunks: list[bytes] = []
        remaining = AUTOMATIC_BACKUP_RECEIPT_MAX_BYTES + 1
        while remaining:
            chunk = os.read(descriptor, min(remaining, 1024))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        after = os.fstat(descriptor)
        _require((after.st_dev, after.st_ino, after.st_size) == (before.st_dev, before.st_ino, before.st_size) and len(raw) == before.st_size, "protected backup receipt changed during read")
    finally:
        os.close(descriptor)

    class DuplicateField(ValueError):
        pass

    def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        value: dict[str, Any] = {}
        for key, item in pairs:
            if key in value:
                raise DuplicateField(key)
            value[key] = item
        return value

    try:
        receipt = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    except (UnicodeDecodeError, ValueError, TypeError):
        _fail("protected backup receipt is malformed or ambiguous")
    required = {"contract", "version", "receiptId", "completedAt", "backupId", "createdAt", "bytes", "sha256", "databaseIdentitySha256", "objects"}
    _require(isinstance(receipt, dict) and required <= set(receipt) and set(receipt) <= required | {"invocationId"}, "protected backup receipt schema is unsupported")
    _require(receipt.get("contract") == "clashcookies.backup-success-receipt" and receipt.get("version") == 1, "protected backup receipt contract is unsupported")
    receipt_id = receipt.get("receiptId")
    invocation_id = receipt.get("invocationId")
    _require(isinstance(receipt_id, str) and re.fullmatch(r"[a-f0-9]{32}", receipt_id) is not None and (invocation_id is None or isinstance(invocation_id, str) and re.fullmatch(r"[a-f0-9]{32}", invocation_id) is not None), "protected backup receipt identity is malformed")
    backup_id = receipt.get("backupId")
    _require(isinstance(backup_id, str) and re.fullmatch(r"[0-9]{8}T[0-9]{9}Z-[A-Za-z0-9._-]+", backup_id) is not None, "protected backup ID is malformed")
    _require(type(receipt.get("bytes")) is int and receipt["bytes"] > 0 and provenance.SHA256_RE.fullmatch(str(receipt.get("sha256", ""))) is not None and provenance.SHA256_RE.fullmatch(str(receipt.get("databaseIdentitySha256", ""))) is not None, "protected backup receipt digest evidence is malformed")
    timestamps: dict[str, datetime] = {}
    for field in ("createdAt", "completedAt"):
        value = receipt.get(field)
        _require(isinstance(value, str) and value.endswith("Z"), "protected backup receipt timestamp is malformed")
        try:
            timestamps[field] = datetime.fromisoformat(value[:-1] + "+00:00")
        except ValueError:
            _fail("protected backup receipt timestamp is malformed")
    created, completed = timestamps["createdAt"], timestamps["completedAt"]
    try:
        captured = datetime.strptime(backup_id[:18], "%Y%m%dT%H%M%S%f").replace(tzinfo=created.tzinfo)
    except ValueError:
        _fail("protected backup ID timestamp is malformed")
    current = now or datetime.now(timezone.utc)
    age = (current - completed).total_seconds()
    # The service's object ID carries millisecond precision while its JSON
    # receipt timestamps are second precision. Accept only the same second.
    _require(abs((created - captured).total_seconds()) < 1 and created <= completed and 0 <= (completed - created).total_seconds() <= 16 * 60 and -300 <= age <= AUTOMATIC_BACKUP_RECEIPT_MAX_AGE_SECONDS, "protected backup receipt is stale or contradictory")
    objects = receipt.get("objects")
    _require(isinstance(objects, list) and 1 <= len(objects) <= 3, "protected backup receipt object evidence is malformed")
    classes: set[str] = set()
    daily_key: str | None = None
    capture_date = f"{backup_id[:4]}/{backup_id[4:6]}/{backup_id[6:8]}"
    for item in objects:
        _require(isinstance(item, dict) and set(item) == {"key", "retentionClass", "bytes", "sha256"}, "protected backup receipt object schema is unsupported")
        retention_class, key = item.get("retentionClass"), item.get("key")
        _require(retention_class in {"daily", "weekly", "monthly"} and retention_class not in classes and isinstance(key, str) and key == f"clashcookies-prod/{retention_class}/{capture_date}/clashcookies-prod-{backup_id}.dump.age", "protected backup receipt object identity is malformed")
        _require(type(item.get("bytes")) is int and item["bytes"] == receipt["bytes"] and item.get("sha256") == receipt["sha256"], "protected backup receipt object digest is contradictory")
        classes.add(retention_class)
        if retention_class == "daily":
            daily_key = key
    _require(daily_key is not None, "protected backup receipt has no daily object")
    return {"receipt_id": receipt_id, "backup_id": backup_id, "invocation_id": invocation_id, "backup_sha256": receipt["sha256"], "bytes": receipt["bytes"], "database_observation_sha256": receipt["databaseIdentitySha256"], "created_at": receipt["createdAt"], "completed_at": receipt["completedAt"], "daily_object_key": daily_key}


def _validate_automatic_migration_backup(evidence: Any, migration: dict[str, Any] | None, identity: dict[str, Any], *, operation_id: str, preparation_metadata_sha256: str, database_observation_sha256: str | None, preparation_path: Path, now: datetime | None = None, receipt: dict[str, Any] | None = None) -> None:
    """Validate the signed proof against the plan and receiver-owned receipt."""
    _require(isinstance(migration, dict) and migration.get("required") is True, "automatic migration backup evidence has no required migration")
    _require(isinstance(evidence, dict) and set(evidence) == _AUTOMATIC_MIGRATION_BACKUP_FIELDS, "automatic migration backup evidence is incomplete or ambiguous")
    _require(evidence.get("contract") == "clashcookies.automatic-migration-backup-proof" and evidence.get("version") == 1, "automatic migration backup evidence contract is unsupported")
    _require(evidence.get("target_sha") == identity.get("source_sha") and evidence.get("operation_id") == operation_id and evidence.get("preparation_metadata_sha256") == preparation_metadata_sha256, "automatic migration backup evidence names a different candidate, operation, or preparation")
    for evidence_field, migration_field in (("candidate_inventory_sha256", "candidate_inventory_sha256"), ("candidate_schema_sha256", "candidate_schema_sha256"), ("database_identity_sha256", "database_identity_sha256")):
        _require(evidence.get(evidence_field) == migration.get(migration_field) and provenance.SHA256_RE.fullmatch(str(evidence.get(evidence_field, ""))) is not None, f"automatic migration backup {evidence_field} does not match the receiver migration plan")
    _require(provenance.SHA256_RE.fullmatch(str(database_observation_sha256 or "")) is not None and evidence.get("database_observation_sha256") == database_observation_sha256, "automatic migration backup database observation does not match the receiver server identity")
    _require(isinstance(evidence.get("invocation_id"), str) and re.fullmatch(r"[a-f0-9]{32}", evidence["invocation_id"]) is not None, "automatic migration backup is not bound to a systemd invocation")
    parsed: dict[str, datetime] = {}
    for field in ("created_at", "completed_at", "verified_at"):
        value = evidence.get(field)
        _require(isinstance(value, str) and value.endswith("Z"), f"automatic migration backup {field} is malformed")
        try:
            parsed[field] = datetime.fromisoformat(value[:-1] + "+00:00")
        except ValueError:
            _fail(f"automatic migration backup {field} is malformed")
    _require(parsed["created_at"] <= parsed["completed_at"] <= parsed["verified_at"], "automatic migration backup timestamps are contradictory")
    current = now or datetime.now(parsed["verified_at"].tzinfo)
    age = (current - parsed["completed_at"]).total_seconds()
    _require(-300 <= age <= 26 * 60 * 60 and parsed["verified_at"] <= current + timedelta(minutes=5), "automatic migration backup evidence is stale or from the future")
    actual = receipt if receipt is not None else _read_protected_backup_receipt(now=current)
    expected_receipt = {"receipt_id": evidence.get("receipt_id"), "backup_id": evidence.get("backup_id"), "invocation_id": evidence.get("invocation_id"), "backup_sha256": evidence.get("backup_sha256"), "bytes": evidence.get("bytes"), "database_observation_sha256": evidence.get("database_observation_sha256"), "created_at": evidence.get("created_at"), "completed_at": evidence.get("completed_at"), "daily_object_key": evidence.get("daily_object_key")}
    _require(actual == expected_receipt, "automatic migration backup proof does not match the fixed receiver-owned receipt")
    try:
        preparation_info = os.lstat(preparation_path)
        _require(stat.S_ISREG(preparation_info.st_mode) and not stat.S_ISLNK(preparation_info.st_mode), "exact candidate preparation metadata is unsafe")
        preparation_bytes, _size = preparation._stable_file(preparation_path, preparation.MAX_SOURCE_METADATA_BYTES, "automatic migration preparation metadata")
        _require(hashlib.sha256(preparation_bytes).hexdigest() == preparation_metadata_sha256, "exact candidate preparation metadata changed before backup validation")
        preparation_mtime = preparation_info.st_mtime
    except OSError as error:
        _fail(f"exact candidate preparation timestamp is unavailable: {type(error).__name__}")
    _require(parsed["created_at"].timestamp() >= preparation_mtime - 2.0, "automatic migration backup receipt predates exact candidate preparation")


def authorization_record_digest(envelope: dict[str, Any]) -> str:
    _require(isinstance(envelope, dict) and isinstance(envelope.get("record"), dict), "activation authorization envelope is malformed")
    return hashlib.sha256(provenance._canonical_json(envelope["record"])).hexdigest()


@dataclass(frozen=True)
class PreparedCandidateEvidence:
    identity_sha256: str
    preparation_metadata_sha256: str
    preparation_path: Path
    runtime_integrity: dict[str, Any]
    legacy_integrity: dict[str, Any]


@dataclass(frozen=True)
class _RuntimeObservationTicket:
    operation_id: str
    phase: str
    outcome: str
    evidence_sha256: str
    _token: object


@dataclass(frozen=True)
class _MigrationObservationTicket:
    operation_id: str
    outcome: str
    evidence_sha256: str
    _token: object


class ActivationTransaction:
    """Coordinate authority and the retention-owned activation state machine."""

    def __init__(self, store: retention.RetentionStore, *, prepared_root: Path, deployment_lock_file: Path, journal: provenance.AuthorizationReplayJournal, delivery_journal: provenance.AuthorizationReplayJournal, delivery_envelope: dict[str, Any], trust: provenance.AuthorizationTrustConfig, revision_allowlist: provenance.AuthorizationRevisionAllowlist, authorization_allowlist_path: Path, trusted_root: Path, trusted_root_version: str, run_metadata: dict[str, Any], headroom_inodes: int = 128):
        self.store = store
        self.prepared_root = prepared_root
        self.journal = journal
        self.delivery_journal = delivery_journal
        self.delivery_envelope = delivery_envelope
        self.trust = trust
        self.revision_allowlist = revision_allowlist
        self.authorization_allowlist_path = authorization_allowlist_path
        self.deployment_lock_file = deployment_lock_file
        self.trusted_root = trusted_root
        self.trusted_root_version = trusted_root_version
        self.run_metadata = run_metadata
        self.headroom_inodes = headroom_inodes
        self._runtime_observation_token = object()
        self._migration_observation_token = object()
        self._operational_commit_fences: dict[str, tuple[str, int, str]] = {}
        # Set only by the one-time host transition procedure.
        self.host_transition_pending = False
        self._lock_state = threading.local()
        _require(prepared_root.is_absolute() and prepared_root.is_dir() and not prepared_root.is_symlink(), "prepared runtime root is unavailable")
        _require(prepared_root.resolve() != store.root.resolve(), "prepared runtime root must be separate from retention publication")
        _require(deployment_lock_file.is_absolute(), "canonical FB-027 deployment lock is required")
        _require(isinstance(delivery_envelope, dict), "exact retained delivery authorization is required")
        _require(isinstance(run_metadata, dict) and run_metadata, "exact archive-verification run metadata is required")
        _require(type(headroom_inodes) is int and headroom_inodes >= 0, "bounded activation inode headroom is required")
        for path, label in ((trusted_root, "independent trusted root"), (deployment_lock_file, "FB-027 deployment lock")):
            _require(path.is_absolute(), f"{label} must be absolute")
        for sensitive_root, label in ((store.root, "retention"), (store.repository_root, "checkout"), (prepared_root, "prepared runtime"), (trusted_root, "independent trusted root")):
            for other_root, other_label in ((trusted_root, "independent trusted root"), (prepared_root, "prepared runtime"), (store.root, "retention"), (store.repository_root, "checkout")):
                if label != other_label:
                    try:
                        other_root.resolve().relative_to(sensitive_root.resolve())
                    except ValueError:
                        continue
                    _fail(f"{other_label} must be disjoint from {label}")

    @contextmanager
    def _locked(self):
        with preparation._operation_lock(self.deployment_lock_file), retention.activity_lock(self.store.root):
            self.store.assert_host_operations_permitted(trust=self.trust, pending_transition=self.host_transition_pending)
            depth = int(getattr(self._lock_state, "depth", 0))
            self._lock_state.depth = depth + 1
            try:
                yield
            finally:
                self._lock_state.depth = depth

    def _require_lock_owner(self) -> None:
        _require(int(getattr(self._lock_state, "depth", 0)) > 0, "canonical deployment and retention locks are not owned by this transaction")

    @contextmanager
    def lifecycle_lock(self):
        """Hold the canonical deployment -> retention lock order for Docker work."""
        with self._locked():
            yield

    def _admit_resources(self, identity: dict[str, Any], evidence: PreparedCandidateEvidence) -> None:
        """Admit the resources actually referenced by the retained candidate.

        Resource paths and byte estimates are intentionally derived here from
        durable records and prepared material.  Callers cannot supply a cheap
        estimate to bypass admission.
        """
        release_path = self.store.root / f"release-{evidence.identity_sha256}"
        metadata_bytes = evidence.preparation_path.stat().st_size
        runtime_bytes = int(evidence.runtime_integrity["bytes"])
        runtime_inodes = int(evidence.runtime_integrity["entries"])
        archive_bytes = int(identity["archive_bytes"])
        artifact_bytes = int(identity["artifact_service_zip_bytes"])
        persistent_bytes = metadata_bytes + runtime_bytes + archive_bytes
        temporary_bytes = runtime_bytes + archive_bytes
        persistent_inodes = runtime_inodes + 4
        temporary_inodes = runtime_inodes + 2
        # The preparation parent is the actual filesystem used for the
        # bounded retry workspace.  Keep it explicit even when callers pass a
        # prepared root mounted separately from retention.
        resource_paths = [release_path, evidence.preparation_path.parent.parent, self.prepared_root, self.store.root, self.store.repository_root, self.trusted_root, self.trust.public_key_path, self._allowlist_path(), self.journal.root, self.delivery_journal.root]
        assessment = retention.assess_storage(resource_paths, temporary_bytes=temporary_bytes, persistent_bytes=persistent_bytes, preserved_runtime_bytes=retention.retained_bytes(self.store.root), incremental_preservation_bytes=artifact_bytes + metadata_bytes, temporary_inodes=temporary_inodes, persistent_inodes=persistent_inodes, headroom_inodes=self.headroom_inodes)
        _require(assessment.status == "PASS", "activation resource admission is insufficient")

    def _candidate(self, identity_sha256: str) -> tuple[dict[str, Any], Path, dict[str, Any]]:
        _require(provenance.SHA256_RE.fullmatch(identity_sha256 or "") is not None, "candidate identity digest is malformed")
        state = self.store.load()
        record = state["releases"].get(identity_sha256)
        _require(record is not None, "exact retained candidate is unknown")
        _require(record["identity"]["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "development artifact cannot enter activation")
        identity = provenance.TrustedReleaseIdentity(**record["identity"])
        provenance.validate_trusted_release_identity(identity)
        release_path = self.store.root / record["publication_name"]
        self.store._verify_owned_release(release_path, record)
        return record["identity"], release_path, record

    def _candidate_identity_for_authorization(self, identity_sha256: str) -> dict[str, Any]:
        """Read the retained identity without requiring runtime material.

        Recovery authorization remains bound to the signed candidate identity
        even when the failed candidate's publication or prepared runtime has
        become unavailable.  The recovery lifecycle independently verifies
        the target before it changes Docker state.
        """
        state = self.store.load()
        record = state["releases"].get(identity_sha256)
        _require(isinstance(record, dict), "candidate identity is unknown")
        identity = record.get("identity")
        _require(isinstance(identity, dict), "candidate identity evidence is malformed")
        provenance.validate_trusted_release_identity(provenance.TrustedReleaseIdentity(**identity))
        return identity

    def verify_prepared_candidate(self, identity_sha256: str, preparation_metadata_sha256: str) -> PreparedCandidateEvidence:
        """Historical inspection of one exact committed preparation."""
        identity, release_path, evidence, _ = self._read_prepared_candidate_evidence(identity_sha256, preparation_metadata_sha256)
        preparation._verify_existing_preparation(candidate_dir := evidence.preparation_path.parent, identity, identity_sha256, release_path / "artifact-service.zip", self.run_metadata, expected_metadata_sha256=preparation_metadata_sha256, durable=self.store.require_durable)
        return evidence

    def _read_prepared_candidate_evidence(self, identity_sha256: str, preparation_metadata_sha256: str) -> tuple[dict[str, Any], Path, PreparedCandidateEvidence, dict[str, Any]]:
        """Read bounded local preparation evidence without re-extracting the archive."""
        identity, release_path, _ = self._candidate(identity_sha256)
        _require(provenance.SHA256_RE.fullmatch(preparation_metadata_sha256 or "") is not None, "preparation metadata digest is malformed")
        state = self.store.load()
        prep_ops = [item for item in state["operations"].values() if item["release_sha256"] == identity_sha256 and item["kind"] == "immutable-runtime-preparation" and item.get("phase") == "completed" and item.get("metadata_sha256") == preparation_metadata_sha256]
        _require(len(prep_ops) == 1, "exact completed preparation record is missing or ambiguous")
        candidate_dir = self.prepared_root / f"candidate-{identity_sha256}"
        _require(candidate_dir.is_dir() and not candidate_dir.is_symlink(), "prepared candidate material is missing")
        metadata_path = candidate_dir / "preparation.json"
        metadata_raw = provenance._read_bounded_bytes(metadata_path, 4 * 1024 * 1024, "preparation metadata")
        _require(metadata_raw == preparation._canonical(metadata := json.loads(metadata_raw.decode("utf-8"))) + b"\n", "preparation metadata is not canonical")
        _require(hashlib.sha256(metadata_raw).hexdigest() == preparation_metadata_sha256, "preparation metadata digest changed")
        parsed = preparation._read_preparation(metadata_path)
        candidate = parsed.get("candidate")
        _require(isinstance(candidate, dict) and candidate.get("identity_sha256") == identity_sha256 and candidate.get("identity") == identity, "preparation candidate identity changed")
        _require(parsed.get("status") == "prepared-not-activated", "preparation is not a completed non-activated record")
        _require(candidate.get("image") == identity["image"] and candidate.get("image_digest") == identity["image_digest"] and candidate.get("platform") == identity["platform"], "prepared pinned image identity changed")
        runtime = candidate_dir / "runtime"
        actual_runtime = preparation._integrity(runtime)
        _require(actual_runtime == candidate.get("runtime_integrity"), "prepared runtime integrity changed")
        baseline = self.store.legacy_baseline_status()
        _require(baseline.get("status") == "preserved-verified", "preserved legacy baseline is unavailable")
        legacy = parsed.get("legacy")
        _require(isinstance(legacy, dict) and legacy.get("integrity") == baseline.get("integrity"), "preparation legacy binding changed")
        legacy_runtime = Path(baseline["runtime_path"])
        _require(preparation._integrity(legacy_runtime, maximum_bytes=preparation.MAX_LEGACY_BYTES, maximum_entries=preparation.MAX_LEGACY_ENTRIES) == baseline["integrity"], "preserved legacy runtime integrity changed")
        _require(candidate.get("archive_validation") is not None, "preparation archive validation evidence is missing")
        return identity, release_path, PreparedCandidateEvidence(identity_sha256, preparation_metadata_sha256, metadata_path, actual_runtime, baseline["integrity"]), parsed

    def _activation_admission(self, identity_sha256: str, preparation_metadata_sha256: str, *, now: datetime | None = None, assume_locked: bool = False, delivery_historical: bool = False) -> PreparedCandidateEvidence:
        """Fresh, current admission; historical inspection is not authority."""
        identity, _, evidence, _ = self._read_prepared_candidate_evidence(identity_sha256, preparation_metadata_sha256)
        # This is deliberately before _verify_existing_preparation: the latter
        # allocates a retry workspace and re-extracts the retained archive.
        self._admit_resources(identity, evidence)
        evidence = self.verify_prepared_candidate(identity_sha256, preparation_metadata_sha256)
        # Recheck after archive-bound validation and again under the caller's
        # canonical lock so the admission cannot become stale during the path.
        self._admit_resources(identity, evidence)
        self.store.verify_retained_offline(identity_sha256, trusted_root=self.trusted_root, trusted_root_version=self.trusted_root_version, authorization_public_key=self.trust.public_key_path, authorization_key_id=self.trust.expected_key_id, authorization_key_fingerprint=self.trust.expected_public_key_sha256, authorization_allowlist=self._allowlist_path(), assume_locked=assume_locked, authorization_trust=self.trust)
        self._verify_delivery_reservation(identity, self.store.root / f"release-{identity_sha256}", self.delivery_envelope, self.delivery_journal, now=now, historical=delivery_historical)
        return evidence

    def admit_prepared_material(self, identity_sha256: str, preparation_metadata_sha256: str, *, assume_locked: bool = False) -> PreparedCandidateEvidence:
        """Re-admit exact retained preparation material without delivery authority."""
        def apply() -> PreparedCandidateEvidence:
            self._require_lock_owner()
            identity, _, evidence, _ = self._read_prepared_candidate_evidence(identity_sha256, preparation_metadata_sha256)
            self._admit_resources(identity, evidence)
            verified = self.verify_prepared_candidate(identity_sha256, preparation_metadata_sha256)
            self._admit_resources(identity, verified)
            return verified
        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def _allowlist_path(self) -> Path:
        value = getattr(self, "authorization_allowlist_path", None)
        _require(isinstance(value, Path), "independent authorization allowlist path is required")
        return value

    def _operation_binding(self, operation: dict[str, Any], *, generation: int | None = None, recovery_kind: str | None = None, authorization_retry_key: str | None = None) -> dict[str, Any]:
        migration = operation.get("migration")
        return activation_binding(operation_id=operation["operation_id"], retry_key=operation["retry_key"], candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], incumbent_release=operation["incumbent_release"], previous_known_good_release=operation["previous_known_good_release"], rollback_target=operation["rollback_target"], expected_pointer_generation=operation["expected_pointer_generation"] if generation is None else generation, destination=str(self.prepared_root), recovery_kind=recovery_kind, authorization_retry_key=authorization_retry_key, execution_mode=operation.get("execution_mode", "isolated-test"), migration=migration if isinstance(migration, dict) and (migration.get("required") or migration.get("database_identity_sha256")) else None, automatic_migration_backup=operation.get("automatic_migration_backup"))

    def _issue_runtime_observation_ticket(self, operation_id: str, phase: str, evidence: dict[str, Any], outcome: str) -> _RuntimeObservationTicket:
        self._require_lock_owner()
        _require(isinstance(evidence, dict), "runtime evidence is malformed")
        _require(isinstance(outcome, str) and outcome in retention._ACTIVATION_OBSERVATION_OUTCOMES, "runtime observation outcome is invalid")
        return _RuntimeObservationTicket(operation_id, phase, outcome, hashlib.sha256(_canonical(evidence)).hexdigest(), self._runtime_observation_token)

    def _issue_migration_observation_ticket(self, operation_id: str, outcome: str, evidence: dict[str, Any]) -> _MigrationObservationTicket:
        self._require_lock_owner()
        _require(outcome in {"applied", "already-applied", "no-op"}, "migration observation outcome is invalid")
        _require(isinstance(evidence, dict) and evidence.get("contract") == "clashcookies.migration-observation" and evidence.get("version") == 2 and evidence.get("source") == "retained-prisma" and evidence.get("operation_id") == operation_id and evidence.get("outcome") == outcome, "migration observation is not from the trusted retained Prisma boundary")
        _require(isinstance(evidence.get("observed_history"), list) and evidence.get("observed_history"), "migration observation lacks inspected history")
        return _MigrationObservationTicket(operation_id, outcome, hashlib.sha256(_canonical(evidence)).hexdigest(), self._migration_observation_token)

    @staticmethod
    def _authorization_retry_key(envelope: dict[str, Any]) -> str:
        record = envelope.get("record") if isinstance(envelope, dict) else None
        authorization = record.get("authorization") if isinstance(record, dict) else None
        retry_key = authorization.get("retry_key") if isinstance(authorization, dict) else None
        _require(isinstance(retry_key, str) and retry_key != "", "authorization retry identity is missing")
        return retry_key

    def _consumed_authority(self, operation: dict[str, Any], *, recovery: bool, assume_locked: bool = False) -> retention._ActivationAuthority:
        evidence = operation["rollback_consumption"] if recovery else operation["forward_consumption"]
        _require(isinstance(evidence, dict), "activation replay consumption is not durably recorded")
        return self.store._authority_from_journal(operation_id=operation["operation_id"], candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["rollback_expected_pointer_generation"] if recovery else operation["expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_RECOVERY if recovery else ACTIVATION_AUTHORIZATION_FORWARD, record_sha256=evidence["record_sha256"], authorization_id=evidence["authorization_id"], retry_key=evidence["retry_key"], scope=ACTIVATION_AUTHORIZATION_RECOVERY if recovery else ACTIVATION_AUTHORIZATION_FORWARD, state="consumed", assume_locked=assume_locked)

    def _reestablish_current_intent(self, operation_id: str, expected_operation: dict[str, Any], *, expected_phase: str) -> dict[str, Any]:
        """Durably revalidate the exact visible intent before replay use.

        The caller holds the canonical deployment/retention locks.  A state
        file made visible before its parent-directory fsync is not sufficient
        authorization for a fresh coordinator to consume replay authority.
        """
        current = self.store.load()["activation_operations"].get(operation_id)
        _require(current is not None and current["phase"] == expected_phase, "activation intent is not at the exact durable retry phase")
        for field in _DURABLE_INTENT_BINDING_FIELDS:
            _require(current.get(field) == expected_operation.get(field), "activation intent changed during durable retry")
        self.store._reestablish_state_durability()
        current = self.store.load()["activation_operations"].get(operation_id)
        _require(current is not None and current["phase"] == expected_phase, "activation intent changed during durability revalidation")
        for field in _DURABLE_INTENT_BINDING_FIELDS:
            _require(current.get(field) == expected_operation.get(field), "activation authorization binding changed during durability revalidation")
        return current

    def revalidate_lifecycle_boundary(self, operation_id: str, *, expected_phase: str, expected_pointer_generation: int | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Re-fsync and replay-check the exact phase immediately before Docker work."""
        def apply() -> dict[str, Any]:
            self._require_lock_owner()
            self.store._reestablish_state_durability()
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] == expected_phase, "lifecycle side-effect phase is stale")
            if expected_phase in {"migration-intent", "incumbent-stop-intent", "incumbent-stop-observed", "migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified", "successful-activation"}:
                generation = operation["expected_pointer_generation"] if expected_pointer_generation is None else expected_pointer_generation
                _require(generation == self.store.load()["pointer_generation"], "lifecycle side-effect pointer generation changed")
                self._consumed_authority(operation, recovery=False, assume_locked=True)
                if operation.get("delivery_consumption") is not None:
                    operation = self._ensure_delivery_consumed(operation, assume_locked=True)
                self._activation_admission(operation["candidate_release"], operation["preparation_metadata_sha256"], assume_locked=True, delivery_historical=operation.get("delivery_consumption") is not None)
            elif expected_phase in {"rollback-intent", "rollback-observed"}:
                generation = operation["rollback_expected_pointer_generation"] if expected_pointer_generation is None else expected_pointer_generation
                _require(generation == self.store.load()["pointer_generation"], "rollback side-effect pointer generation changed")
                self._consumed_authority(operation, recovery=True, assume_locked=True)
            if expected_phase in {"candidate-health-verified", "rollback-observed"} and operation.get("execution_mode") == "operational":
                observation = operation["observations"].get(expected_phase)
                _require(isinstance(observation, dict) and observation.get("source") == retention.OPERATIONAL_OBSERVATION_SOURCE, "operational commit requires current inspected evidence")
                self._operational_commit_fences[operation_id] = (expected_phase, self.store.load()["pointer_generation"], hashlib.sha256(_canonical(observation)).hexdigest())
            return operation
        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def _verify_activation_authorization(self, envelope: dict[str, Any], identity: dict[str, Any], *, operation: str, binding: dict[str, Any], now: datetime | None = None, historical: bool = False) -> provenance.IndependentReleaseAuthorization:
        _require(operation in {ACTIVATION_AUTHORIZATION_FORWARD, ACTIVATION_AUTHORIZATION_RECOVERY}, "activation authorization operation is invalid")
        authorization = provenance.verify_signed_authorization_record(envelope, self.trust, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, now=now, historical=historical)
        _require(authorization.context == provenance.OWNER_APPROVED_ACTIVATION_AUTHORIZATION_CONTEXT, "delivery-only authorization cannot establish activation permission")
        _require(authorization.scope == operation, "activation authorization scope does not match the requested operation")
        _require(authorization.verification_context_sha256 == activation_binding_digest(binding), "activation authorization is not bound to the exact operation")
        return authorization

    def _verify_delivery_reservation(self, identity: dict[str, Any], release_path: Path, envelope: dict[str, Any], journal: provenance.AuthorizationReplayJournal, *, now: datetime | None = None, historical: bool = False) -> provenance.IndependentReleaseAuthorization:
        retained_path = release_path / "authorization-envelope.json"
        retained_raw = provenance._read_bounded_bytes(retained_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained delivery authorization")
        _require(retained_raw == provenance._canonical_json(envelope) + b"\n", "delivery authorization does not match retained evidence")
        candidate = provenance.TrustedReleaseIdentity(**identity)
        delivery = provenance.verify_signed_authorization_record(envelope, self.trust, candidate, self.revision_allowlist, now=now, historical=historical)
        _require(delivery.context == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT and delivery.scope == "forward-release" and delivery.delivery_destination == str(self.store.root), "retained delivery authority is not the exact candidate-delivery contract")
        if historical:
            journal.inspect(envelope, candidate, self.revision_allowlist, self.trust, operation="forward-release", allow_consumed=True, now=now)
        else:
            journal.assert_reserved(envelope, candidate, self.revision_allowlist, self.trust, operation="forward-release", now=now)
        return delivery

    def _ensure_delivery_consumed(self, operation: dict[str, Any], *, now: datetime | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Reconcile the delivery replay journal with the activation record."""
        def apply() -> dict[str, Any]:
            identity, _, _ = self._candidate(operation["candidate_release"])
            release_path = self.store.root / f"release-{operation['candidate_release']}"
            current = self.delivery_journal.inspect(self.delivery_envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation="forward-release", allow_consumed=True, now=now)
            delivery = self._verify_delivery_reservation(identity, release_path, self.delivery_envelope, self.delivery_journal, now=now, historical=current["state"] == "consumed")
            if current["state"] == "reserved":
                self.delivery_journal.consume(self.delivery_envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation="forward-release", now=now)
            authority = self.store._authority_from_journal(operation_id=operation["operation_id"], candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["expected_pointer_generation"], journal=self.delivery_journal, operation="forward-release", envelope=self.delivery_envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=delivery.verification.record_sha256, authorization_id=delivery.authorization_id, retry_key=delivery.retry_key, scope="forward-release", state="consumed", now=now, assume_locked=True)
            return self.store.record_delivery_consumption(operation["operation_id"], authority, authorization_envelope=self.delivery_envelope, assume_locked=True)
        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def begin(self, *, operation_id: str, retry_key: str, identity_sha256: str, preparation_metadata_sha256: str, envelope: dict[str, Any], rollback_target: str | None, execution_mode: str = "isolated-test", migration: dict[str, Any] | None = None, automatic_migration_backup: dict[str, Any] | None = None, database_observation_sha256: str | None = None, now: datetime | None = None) -> dict[str, Any]:
        with self._locked():
            evidence = self._activation_admission(identity_sha256, preparation_metadata_sha256, now=now, assume_locked=True)
            identity, _, _ = self._candidate(identity_sha256)
            retained_path = self.store.root / f"release-{identity_sha256}"
            self._verify_delivery_reservation(identity, retained_path, self.delivery_envelope, self.delivery_journal, now=now)
            state = self.store.load()
            signed_migration = migration if isinstance(migration, dict) and (migration.get("required") or migration.get("database_identity_sha256")) else None
            if automatic_migration_backup is not None:
                prior = state.get("activation_operations", {}).get(operation_id)
                already_verified = isinstance(prior, dict) and prior.get("automatic_migration_backup") == automatic_migration_backup
                expected_receipt = {"receipt_id": automatic_migration_backup.get("receipt_id"), "backup_id": automatic_migration_backup.get("backup_id"), "invocation_id": automatic_migration_backup.get("invocation_id"), "backup_sha256": automatic_migration_backup.get("backup_sha256"), "bytes": automatic_migration_backup.get("bytes"), "database_observation_sha256": automatic_migration_backup.get("database_observation_sha256"), "created_at": automatic_migration_backup.get("created_at"), "completed_at": automatic_migration_backup.get("completed_at"), "daily_object_key": automatic_migration_backup.get("daily_object_key")}
                _validate_automatic_migration_backup(automatic_migration_backup, signed_migration, identity, operation_id=operation_id, preparation_metadata_sha256=preparation_metadata_sha256, database_observation_sha256=database_observation_sha256, preparation_path=evidence.preparation_path, now=now, receipt=expected_receipt if already_verified else None)
                if any(provenance.routine_key_signed(item, self.trust) for item in (envelope, self.delivery_envelope)):
                    candidate_root = evidence.preparation_path.parent / "runtime"
                    active = state.get("active_release")
                    if active in {None, retention.LEGACY_BASELINE_ID}:
                        baseline = self.store.legacy_baseline_status()
                        incumbent_root = Path(str(baseline.get("runtime_path", "")))
                    else:
                        active_operations = [*state.get("activation_operations", {}).values(), *state.get("retired_activation_history", {}).values()]
                        matches = [item for item in active_operations if item.get("candidate_release") == active and item.get("phase") == "successful-activation"]
                        _require(bool(matches), "automatic migration incumbent runtime evidence is unavailable")
                        incumbent_root = self.prepared_root / f"candidate-{active}" / "runtime"
                    migrations.assert_automatic_migration_sql_safe(candidate_root, incumbent_root)
            binding = activation_binding(operation_id=operation_id, retry_key=retry_key, candidate_release=identity_sha256, preparation_metadata_sha256=preparation_metadata_sha256, incumbent_release=state["active_release"], previous_known_good_release=state["previous_known_good_release"], rollback_target=rollback_target, expected_pointer_generation=state["pointer_generation"], destination=str(self.prepared_root), execution_mode=execution_mode, migration=signed_migration, automatic_migration_backup=automatic_migration_backup)
            authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_FORWARD, binding=binding, now=now)
            routine = any(provenance.routine_key_signed(item, self.trust) for item in (envelope, self.delivery_envelope))
            _require(not (routine and isinstance(migration, dict) and migration.get("required") and automatic_migration_backup is None), "routine authorization key cannot activate a database migration without exact backup evidence")
            authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=identity_sha256, preparation_metadata_sha256=preparation_metadata_sha256, pointer_generation=state["pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_FORWARD, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=authorization.verification.record_sha256, authorization_id=authorization.authorization_id, retry_key=authorization.retry_key, scope=authorization.scope, state="reserved", now=now, assume_locked=True)
            persisted_migration = migration
            if isinstance(migration, dict) and "database_observation_sha256" in migration:
                persisted_migration = {key: value for key, value in migration.items() if key != "database_observation_sha256"}
            return self.store.begin_activation(operation_id=operation_id, retry_key=retry_key, candidate_release=evidence.identity_sha256, preparation_metadata_sha256=evidence.preparation_metadata_sha256, authorization_record_sha256=authorization.verification.record_sha256, authorization_id=authorization.authorization_id, authorization_scope=authorization.scope, rollback_target=rollback_target, expected_pointer_generation=state["pointer_generation"], authority=authority, execution_mode=execution_mode, migration=persisted_migration, automatic_migration_backup=automatic_migration_backup, assume_locked=True)

    def consume(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None, "activation operation is unknown")
        _require(operation["phase"] in {"validated-intent", "authorization-consumption-pending"}, "activation authorization cannot be consumed from the current phase")
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        binding = self._operation_binding(operation)
        authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_FORWARD, binding=binding, now=now)
        _require(authorization.verification.record_sha256 == operation["authorization_record_sha256"] and authorization.retry_key == operation["retry_key"], "activation authorization does not match durable intent")
        with self._locked():
            operation = self.store.load()["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            self._activation_admission(operation["candidate_release"], operation["preparation_metadata_sha256"], now=now, assume_locked=True)
            identity = self._candidate_identity_for_authorization(operation["candidate_release"])
            binding = self._operation_binding(operation)
            authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_FORWARD, binding=binding, now=now)
            _require(authorization.verification.record_sha256 == operation["authorization_record_sha256"] and authorization.retry_key == operation["retry_key"], "activation authorization does not match durable intent")
            if operation["phase"] == "validated-intent":
                pending_authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_FORWARD, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=operation["authorization_record_sha256"], authorization_id=operation["authorization_id"], retry_key=operation["retry_key"], scope=ACTIVATION_AUTHORIZATION_FORWARD, state="reserved", now=now, assume_locked=True)
                operation = self.store.transition_activation(operation_id, phase="authorization-consumption-pending", expected_phase="validated-intent", authority=pending_authority, assume_locked=True)
            operation = self._reestablish_current_intent(operation_id, operation, expected_phase="authorization-consumption-pending")
            self.journal.consume(envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation=ACTIVATION_AUTHORIZATION_FORWARD, now=now)
            consumed_authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_FORWARD, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=operation["authorization_record_sha256"], authorization_id=operation["authorization_id"], retry_key=operation["retry_key"], scope=ACTIVATION_AUTHORIZATION_FORWARD, state="consumed", now=now, assume_locked=True)
            return self.store.transition_activation(operation_id, phase="authorization-consumed", expected_phase="authorization-consumption-pending", authority=consumed_authority, assume_locked=True)

    def reconcile(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None, "activation operation is unknown")
        if operation["phase"] not in {"validated-intent", "authorization-consumption-pending"}:
            with self._locked():
                self.store._reestablish_state_durability()
            return operation
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        binding = self._operation_binding(operation)
        authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_FORWARD, binding=binding, now=now, historical=True)
        _require(authorization.verification.record_sha256 == operation["authorization_record_sha256"], "reconciliation authorization digest conflicts with durable intent")
        with self._locked():
            observed = self.journal.inspect(envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation=ACTIVATION_AUTHORIZATION_FORWARD, allow_consumed=True, now=now)
            if observed["state"] == "consumed":
                consumed_authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_FORWARD, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=operation["authorization_record_sha256"], authorization_id=operation["authorization_id"], retry_key=operation["retry_key"], scope=ACTIVATION_AUTHORIZATION_FORWARD, state="consumed", now=now, assume_locked=True)
                if operation["phase"] == "validated-intent":
                    self.store.transition_activation(operation_id, phase="authorization-consumption-pending", expected_phase="validated-intent", authority=consumed_authority, assume_locked=True)
                return self.store.transition_activation(operation_id, phase="authorization-consumed", expected_phase="authorization-consumption-pending", authority=consumed_authority, assume_locked=True)
            _require(observed["state"] == "reserved", "activation replay state is malformed or conflicting")
        return operation

    def observe(self, operation_id: str, *, phase: str, outcome: str, details: dict[str, Any] | None = None, assume_locked: bool = False) -> dict[str, Any]:
        _require(phase in retention.ACTIVATION_OBSERVED_PHASES, "activation observation phase is invalid")
        if assume_locked:
            self._require_lock_owner()
        observation_details = dict(details or {})
        def apply() -> dict[str, Any]:
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            expected_subject = {"incumbent-stop-observed": "incumbent", "candidate-start-observed": "candidate", "candidate-health-verified": "candidate", "rollback-observed": "rollback-target"}[phase]
            expected_release = operation["candidate_release"] if expected_subject == "candidate" else (operation["rollback_target"] if expected_subject == "rollback-target" else (operation["incumbent_release"] or retention.LEGACY_BASELINE_ID))
            _require(observation_details.get("subject") == expected_subject and observation_details.get("subject_release") == expected_release, "runtime observation is not bound to the exact phase subject")
            evidence = {"contract": "clashcookies.activation-observation", "version": 1, "source": "isolated-test-harness", "phase": phase, "outcome": outcome, "operation_id": operation_id, "candidate_release": operation["candidate_release"], "runtime_identity_sha256": operation["runtime_identity_sha256"], "subject": expected_subject, "subject_release": expected_release, "details": observation_details}
            recovery = operation["rollback_consumption"] is not None or operation["phase"] in {"rollback-intent", "rollback-observed"}
            authority = self._consumed_authority(operation, recovery=recovery, assume_locked=True)
            return self.store.transition_activation(operation_id, phase=phase, observation=evidence, authority=authority, assume_locked=True)
        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def observe_runtime(self, operation_id: str, *, phase: str, outcome: str, evidence: dict[str, Any], ticket: _RuntimeObservationTicket | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Persist evidence created by the trusted Docker/HTTP inspection path.

        Callers cannot select the source flag or submit arbitrary JSON to the
        retention owner; the lifecycle module supplies the bounded evidence
        and this method adds the exact transaction binding.
        """
        _require(phase in retention.ACTIVATION_OBSERVED_PHASES, "activation observation phase is invalid")
        if assume_locked:
            self._require_lock_owner()
        _require(isinstance(ticket, _RuntimeObservationTicket) and ticket._token is self._runtime_observation_token and ticket.operation_id == operation_id and ticket.phase == phase and ticket.outcome == outcome and ticket.evidence_sha256 == hashlib.sha256(_canonical(evidence)).hexdigest(), "runtime observations require the lifecycle inspection ticket")

        def apply() -> dict[str, Any]:
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            expected_subject = {"incumbent-stop-observed": "incumbent", "candidate-start-observed": "candidate", "candidate-health-verified": "candidate", "rollback-observed": "rollback-target"}[phase]
            expected_release = operation["candidate_release"] if expected_subject == "candidate" else (operation["rollback_target"] if expected_subject == "rollback-target" else (operation["incumbent_release"] or retention.LEGACY_BASELINE_ID))
            _require(isinstance(evidence, dict) and evidence.get("operation_id") == operation_id and evidence.get("phase") == phase and evidence.get("candidate_release") == operation["candidate_release"] and evidence.get("subject") == expected_subject and evidence.get("subject_release") == expected_release and evidence.get("preparation_metadata_sha256") == operation["preparation_metadata_sha256"], "operational runtime evidence is not bound to the exact transaction")
            observation = {"contract": "clashcookies.activation-observation", "version": 2, "source": retention.OPERATIONAL_OBSERVATION_SOURCE, "phase": phase, "outcome": outcome, "operation_id": operation_id, "candidate_release": operation["candidate_release"], "runtime_identity_sha256": operation["runtime_identity_sha256"], "subject": expected_subject, "subject_release": expected_release, "details": {"subject": expected_subject, "subject_release": expected_release, "health_provenance": (evidence.get("health") or {}).get("provenance", "runtime")}, "evidence": evidence}
            recovery = operation["rollback_consumption"] is not None or operation["phase"] in {"rollback-intent", "rollback-observed", "successful-rollback"}
            authority = self._consumed_authority(operation, recovery=recovery, assume_locked=True)
            return self.store.transition_activation(operation_id, phase=phase, observation=observation, authority=authority, assume_locked=True, operational_observation_token=retention._OPERATIONAL_OBSERVATION_TOKEN)

        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def observe_migration(self, operation_id: str, *, outcome: str, evidence: dict[str, Any], ticket: _MigrationObservationTicket | None = None, assume_locked: bool = False) -> dict[str, Any]:
        """Record the exact database outcome before candidate startup."""
        _require(outcome in {"applied", "already-applied", "no-op"}, "migration outcome is not a successful bounded result")
        _require(isinstance(ticket, _MigrationObservationTicket) and ticket._token is self._migration_observation_token and ticket.operation_id == operation_id and ticket.outcome == outcome and ticket.evidence_sha256 == hashlib.sha256(_canonical(evidence)).hexdigest(), "migration observation requires the trusted inspected database ticket")
        if assume_locked:
            self._require_lock_owner()
        def apply() -> dict[str, Any]:
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] in {"migration-intent", "incumbent-stop-observed"}, "migration observation is not at its durable intent boundary")
            migration = operation["migration"]
            _require(migration["required"], "migration observation is not valid for a code-only activation")
            _require(isinstance(evidence, dict) and evidence.get("operation_id") == operation_id and evidence.get("candidate_release") == operation["candidate_release"] and evidence.get("candidate_inventory_sha256") == migration["candidate_inventory_sha256"] and evidence.get("candidate_schema_sha256") == migration["candidate_schema_sha256"] and evidence.get("incumbent_schema_sha256") == migration["incumbent_schema_sha256"] and evidence.get("database_identity_sha256") == migration["database_identity_sha256"], "migration outcome is not bound to the authenticated operation")
            authority = self._consumed_authority(operation, recovery=False, assume_locked=True)
            evidence_digest = hashlib.sha256(_canonical(evidence)).hexdigest()
            return self.store.transition_activation(operation_id, phase="migration-observed", authority=authority, assume_locked=True, migration_outcome=outcome, migration_evidence_sha256=evidence_digest)
        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def advance(self, operation_id: str, phase: str, *, assume_locked: bool = False, complete_rollback_progress: bool = False) -> dict[str, Any]:
        if assume_locked:
            self._require_lock_owner()
        def apply() -> dict[str, Any]:
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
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
                "successful-activation": set(), "rollback-intent": {"rollback-observed", "recovery-required"},
                "rollback-observed": {"successful-rollback", "recovery-required"},
                "successful-rollback": set(), "recovery-required": {operation["intent"].get("recovery_phase")},
            }
            _require(phase == operation["phase"] or phase in legal.get(operation["phase"], set()), f"illegal activation phase transition: {operation['phase']} -> {phase}")
            if phase in {"migration-intent", "incumbent-stop-intent", "successful-activation"} and operation.get("delivery_consumption") is None:
                operation = self._reestablish_current_intent(operation_id, operation, expected_phase=operation["phase"])
            recovery = phase in {"rollback-intent", "rollback-observed", "successful-rollback"} or operation["rollback_consumption"] is not None
            # Establish the actual forward/recovery journal authority before
            # any delivery replay side effect.  A structurally valid retention
            # proof is not enough to authorize consumption.
            authority = self._consumed_authority(operation, recovery=recovery, assume_locked=True)
            if phase == operation["phase"] and phase in retention.ACTIVATION_TERMINAL_PHASES:
                # A completed activation/rollback retry is a durability
                # check, not a new transaction.  Do not consume delivery
                # authority again or republish the pointer generation.
                self.store._reestablish_state_durability()
                return self.store.load()["activation_operations"][operation_id]
            if phase in {"successful-activation", "successful-rollback"} and operation.get("execution_mode") == "operational":
                expected_observation_phase = "candidate-health-verified" if phase == "successful-activation" else "rollback-observed"
                fence = self._operational_commit_fences.get(operation_id)
                observation = operation["observations"].get(expected_observation_phase)
                _require(fence is not None and fence[0] == expected_observation_phase and fence[1] == self.store.load()["pointer_generation"] and isinstance(observation, dict) and fence[2] == hashlib.sha256(_canonical(observation)).hexdigest(), "operational commit requires a fresh lifecycle inspection")
            if phase in {"migration-intent", "incumbent-stop-intent", "successful-activation"}:
                if phase == "successful-activation":
                    _require(operation["phase"] == "candidate-health-verified" and operation["observations"].get("candidate-health-verified", {}).get("outcome") == "healthy", "activation commit prerequisites are incomplete")
                # Delivery and activation replay consumption are both durable
                # prerequisites for any incumbent disruption.  This runs only
                # after the legal-transition check, so an illegal transition
                # or missing forward authority cannot consume delivery authority
                # as a side effect.
                self._ensure_delivery_consumed(operation, assume_locked=True)
                operation = self.store.load()["activation_operations"].get(operation_id)
                _require(operation is not None, "activation operation is unknown")
            result = self.store.transition_activation(operation_id, phase=phase, authority=authority, assume_locked=True, complete_rollback_progress=complete_rollback_progress)
            if phase in {"successful-activation", "successful-rollback"}:
                self._operational_commit_fences.pop(operation_id, None)
            return result

        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def resume_recovery(self, operation_id: str, phase: str, *, assume_locked: bool = False) -> dict[str, Any]:
        """Resume an exact persisted observed recovery phase.

        Recovery must reuse the authenticated observation already committed by
        the lifecycle boundary.  It must not manufacture a new runtime result
        merely to satisfy the retention transition contract.
        """
        if assume_locked:
            self._require_lock_owner()

        def apply() -> dict[str, Any]:
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] == "recovery-required", "activation recovery is not at the durable recovery boundary")
            _require(operation.get("rollback_authorization_record_sha256") is None, "forward recovery resumption cannot use rollback authority")
            _require(phase in retention.ACTIVATION_OBSERVED_PHASES, "recovery resumption phase is not an observed runtime phase")
            _require(operation.get("intent", {}).get("recovery_phase") == phase, "recovery resumption must use the exact persisted phase")
            persisted = operation.get("observations", {}).get(phase)
            _require(isinstance(persisted, dict), "persisted recovery observation is missing")

            # Re-fsync and reload the exact intent before reusing either the
            # replay authority or its authenticated observation.
            operation = self._reestablish_current_intent(operation_id, operation, expected_phase="recovery-required")
            _require(operation.get("intent", {}).get("recovery_phase") == phase, "recovery phase changed during durability revalidation")
            persisted = operation.get("observations", {}).get(phase)
            _require(isinstance(persisted, dict), "persisted recovery observation changed during durability revalidation")
            _require(operation["expected_pointer_generation"] == self.store.load()["pointer_generation"], "recovery pointer generation changed")
            authority = self._consumed_authority(operation, recovery=False, assume_locked=True)
            operational_token = retention._OPERATIONAL_OBSERVATION_TOKEN if persisted.get("source") == retention.OPERATIONAL_OBSERVATION_SOURCE else None
            return self.store.transition_activation(
                operation_id,
                phase=phase,
                observation=deepcopy(persisted),
                authority=authority,
                assume_locked=True,
                operational_observation_token=operational_token,
            )

        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def begin_restart(self, operation_id: str, *, container_id: str, image_id: str, assume_locked: bool = False) -> dict[str, Any]:
        if assume_locked:
            self._require_lock_owner()
        if assume_locked:
            self.store._reestablish_state_durability()
            return self.store.begin_restart(operation_id, container_id=container_id, image_id=image_id, assume_locked=True)
        with self._locked():
            self.store._reestablish_state_durability()
            return self.store.begin_restart(operation_id, container_id=container_id, image_id=image_id, assume_locked=True)

    def transition_restart(self, operation_id: str, phase: str, *, assume_locked: bool = False) -> dict[str, Any]:
        if assume_locked:
            self._require_lock_owner()
        if assume_locked:
            return self.store.transition_restart(operation_id, phase, assume_locked=True)
        with self._locked():
            return self.store.transition_restart(operation_id, phase, assume_locked=True)

    def begin_rollback_progress(self, operation_id: str, *, container_id: str, image_id: str, assume_locked: bool = False) -> dict[str, Any]:
        if assume_locked:
            self._require_lock_owner()
        if assume_locked:
            return self.store.begin_rollback_progress(operation_id, container_id=container_id, image_id=image_id, assume_locked=True)
        with self._locked():
            return self.store.begin_rollback_progress(operation_id, container_id=container_id, image_id=image_id, assume_locked=True)

    def transition_rollback_progress(self, operation_id: str, phase: str, *, assume_locked: bool = False) -> dict[str, Any]:
        if assume_locked:
            self._require_lock_owner()
            return self.store.transition_rollback_progress(operation_id, phase, assume_locked=True)
        with self._locked():
            return self.store.transition_rollback_progress(operation_id, phase, assume_locked=True)
    def verify_recovery_authorization(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> None:
        """Check new recovery authority without reserving, binding or consuming it."""
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None and operation["rollback_authorization_record_sha256"] is None, "recovery authorization is already bound")
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        recovery_kind = "post-activation" if state["active_release"] == operation["candidate_release"] else "compensation"
        binding = self._operation_binding(operation, generation=state["pointer_generation"], recovery_kind=recovery_kind, authorization_retry_key=self._authorization_retry_key(envelope))
        self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now)

    def restore_stop_intent(self, operation_id: str, *, assume_locked: bool = False) -> dict[str, Any]:
        """Return a failed incumbent stop to its recorded intent so rollback can observe it.

        This needs no retained delivery envelope: the delivery and forward
        consumption recorded before the incumbent was disrupted are required.
        """
        if assume_locked:
            self._require_lock_owner()

        def apply() -> dict[str, Any]:
            self.store._reestablish_state_durability()
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None and operation["rollback_authorization_record_sha256"] is None, "incumbent stop cannot be settled after recovery authority is bound")
            _require(operation["delivery_consumption"] is not None and operation["expected_pointer_generation"] == state["pointer_generation"], "incumbent stop lacks its recorded delivery authority or pointer generation")
            if operation["phase"] == "incumbent-stop-intent":
                return operation
            _require(operation["phase"] == "recovery-required" and operation["intent"].get("recovery_phase") == "incumbent-stop-intent", "activation did not fail while stopping the incumbent")
            authority = self._consumed_authority(operation, recovery=False, assume_locked=True)
            return self.store.transition_activation(operation_id, phase="incumbent-stop-intent", authority=authority, assume_locked=True)

        if assume_locked:
            return apply()
        with self._locked():
            return apply()

    def begin_rollback(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
        """Bind and persist a separately authorized compensating recovery."""
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None and operation["phase"] in {"successful-activation", "incumbent-stop-observed", "candidate-start-observed", "candidate-health-verified", "compensation-authorization-consumption-pending", "recovery-required"}, "rollback requires a failed candidate or successful activation")
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        already_bound = operation["rollback_authorization_record_sha256"] is not None
        recovery_kind = operation["rollback_kind"] if already_bound else ("post-activation" if state["active_release"] == operation["candidate_release"] else "compensation")
        state = self.store.load()
        recovery_retry_key = operation["rollback_retry_key"] if already_bound else self._authorization_retry_key(envelope)
        recovery_generation = operation["rollback_expected_pointer_generation"] if already_bound else state["pointer_generation"]
        _require(recovery_generation is not None, "rollback pointer generation is missing")
        binding = self._operation_binding(operation, generation=recovery_generation, recovery_kind=recovery_kind, authorization_retry_key=recovery_retry_key)
        authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now, historical=already_bound)
        if already_bound:
            observed = self.journal.inspect(envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation=ACTIVATION_AUTHORIZATION_RECOVERY, allow_consumed=True, now=now)
            if observed["state"] == "consumed":
                return self.reconcile_rollback(operation_id, envelope, now=now)
        with self._locked():
            state = self.store.load()
            operation = state["activation_operations"].get(operation_id)
            _require(operation is not None, "activation operation is unknown")
            identity = self._candidate_identity_for_authorization(operation["candidate_release"])
            recovery_retry_key = operation["rollback_retry_key"] if already_bound else self._authorization_retry_key(envelope)
            recovery_generation = operation["rollback_expected_pointer_generation"] if already_bound else state["pointer_generation"]
            binding = self._operation_binding(operation, generation=recovery_generation, recovery_kind=recovery_kind, authorization_retry_key=recovery_retry_key)
            authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now, historical=already_bound)
            authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=recovery_generation, journal=self.journal, operation=ACTIVATION_AUTHORIZATION_RECOVERY, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=authorization.verification.record_sha256, authorization_id=authorization.authorization_id, retry_key=authorization.retry_key, scope=ACTIVATION_AUTHORIZATION_RECOVERY, state="reserved", now=now, assume_locked=True)
            return self.store.start_activation_rollback(operation_id, authorization_record_sha256=authorization.verification.record_sha256, authorization_id=authorization.authorization_id, retry_key=authorization.retry_key, rollback_kind=recovery_kind, authority=authority, assume_locked=True)

    def consume_rollback(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None and operation["phase"] == "compensation-authorization-consumption-pending", "rollback authorization cannot be consumed from the current phase")
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        recovery_kind = operation["rollback_kind"]
        _require(recovery_kind in {"compensation", "post-activation"}, "rollback recovery kind is missing")
        binding = self._operation_binding(operation, generation=operation["rollback_expected_pointer_generation"], recovery_kind=recovery_kind, authorization_retry_key=operation["rollback_retry_key"])
        authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now)
        _require(authorization.verification.record_sha256 == operation["rollback_authorization_record_sha256"] and authorization.retry_key == operation["rollback_retry_key"], "rollback authorization does not match durable intent")
        with self._locked():
            operation = self.store.load()["activation_operations"].get(operation_id)
            _require(operation is not None and operation["phase"] == "compensation-authorization-consumption-pending", "rollback authorization cannot be consumed from the current phase")
            identity = self._candidate_identity_for_authorization(operation["candidate_release"])
            binding = self._operation_binding(operation, generation=operation["rollback_expected_pointer_generation"], recovery_kind=operation["rollback_kind"], authorization_retry_key=operation["rollback_retry_key"])
            authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now)
            _require(authorization.verification.record_sha256 == operation["rollback_authorization_record_sha256"] and authorization.retry_key == operation["rollback_retry_key"], "rollback authorization does not match durable intent")
            operation = self._reestablish_current_intent(operation_id, operation, expected_phase="compensation-authorization-consumption-pending")
            self.journal.consume(envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation=ACTIVATION_AUTHORIZATION_RECOVERY, now=now)
            authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["rollback_expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_RECOVERY, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=operation["rollback_authorization_record_sha256"], authorization_id=operation["rollback_authorization_id"], retry_key=operation["rollback_retry_key"], scope=ACTIVATION_AUTHORIZATION_RECOVERY, state="consumed", now=now, assume_locked=True)
            return self.store.transition_activation(operation_id, phase="rollback-intent", expected_phase="compensation-authorization-consumption-pending", authority=authority, assume_locked=True)

    def reconcile_rollback(self, operation_id: str, envelope: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
        state = self.store.load()
        operation = state["activation_operations"].get(operation_id)
        _require(operation is not None, "activation operation is unknown")
        if operation["phase"] not in {"compensation-authorization-consumption-pending", "recovery-required"}:
            with self._locked():
                durable_state = self.store.load()
                self.store._reestablish_state_durability()
                return durable_state["activation_operations"][operation_id]
        identity = self._candidate_identity_for_authorization(operation["candidate_release"])
        binding = self._operation_binding(operation, generation=operation["rollback_expected_pointer_generation"], recovery_kind=operation["rollback_kind"], authorization_retry_key=operation["rollback_retry_key"])
        authorization = self._verify_activation_authorization(envelope, identity, operation=ACTIVATION_AUTHORIZATION_RECOVERY, binding=binding, now=now, historical=True)
        _require(authorization.verification.record_sha256 == operation["rollback_authorization_record_sha256"], "rollback reconciliation authorization digest conflicts with durable intent")
        with self._locked():
            observed = self.journal.inspect(envelope, provenance.TrustedReleaseIdentity(**identity), self.revision_allowlist, self.trust, operation=ACTIVATION_AUTHORIZATION_RECOVERY, allow_consumed=True, now=now)
            _require(observed["state"] in {"reserved", "consumed"}, "rollback replay state is malformed or conflicting")
            if observed["state"] == "consumed":
                authority = self.store._authority_from_journal(operation_id=operation_id, candidate_release=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], pointer_generation=operation["rollback_expected_pointer_generation"], journal=self.journal, operation=ACTIVATION_AUTHORIZATION_RECOVERY, envelope=envelope, identity=provenance.TrustedReleaseIdentity(**identity), revision_allowlist=self.revision_allowlist, trust=self.trust, record_sha256=operation["rollback_authorization_record_sha256"], authorization_id=operation["rollback_authorization_id"], retry_key=operation["rollback_retry_key"], scope=ACTIVATION_AUTHORIZATION_RECOVERY, state="consumed", now=now, assume_locked=True)
                if operation["phase"] == "recovery-required":
                    self.store.transition_activation(operation_id, phase="compensation-authorization-consumption-pending", expected_phase="recovery-required", authority=authority, assume_locked=True)
                return self.store.transition_activation(operation_id, phase="rollback-intent", expected_phase="compensation-authorization-consumption-pending", authority=authority, assume_locked=True)
            self.store._reestablish_state_durability()
            return self.store.load()["activation_operations"][operation_id]

