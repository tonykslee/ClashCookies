#!/usr/bin/env python3
"""One-time, owner-authorized production host transition (#2273).

This operator tool moves one committed immutable release to a new host.  It
never builds, activates, authorizes or promotes an application release: the
target is started through the existing committed-restart path, which appends
fresh runtime evidence while the pointer, activation journal and replay
journals stay exactly as they were.

Order: ``fence`` (source), ``plan`` (target), owner signature, ``adopt`` and
``activate`` (target).  ``abort`` permanently retires one target copy that
never wrote.  Nothing here releases a fenced source: no command can prove that
every other copy of the custody is unable to start, so returning to the source
is the owner-reviewed recovery procedure in the runbook.

It reads the same receiver environment as ``deploy-prod.sh`` immutable modes.
See docs/runbooks/production-host-transition.md.
"""

from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Any, Iterator

import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import immutable_runtime_preparation as preparation
import migration_compatibility as migrations
import production_wrapper_immutable_runtime as adapter
import runtime_artifact_provenance as provenance


TOOLING_MODULES = (
    "durable_activation_transaction.py",
    "durable_artifact_retention.py",
    "host_transition.py",
    "immutable_runtime_lifecycle.py",
    "immutable_runtime_preparation.py",
    "migration_compatibility.py",
    "production_wrapper_immutable_runtime.py",
    "runtime_artifact_provenance.py",
    "validate-runtime-artifact.py",
)
BACKUP_CONTRACT = "clashcookies.host-transition-backup"
MAX_AUTHORITY_LIFETIME = timedelta(hours=24)
MINIMUM_BACKUP_RETENTION = timedelta(days=14)
MAX_EVIDENCE_BYTES = 4 * 1024 * 1024
# Every section of ops/deploy/host-transition-reconciliation.sql, in order, with
# the line kind that must be present for that section to prove anything.
RECONCILIATION_SECTIONS = (
    ("data", "data|"), ("sequences", None), ("migrations", "migration|"), ("schema", "column|"),
    ("roles", "role|"), ("privileges", "grant|"), ("end", None),
)
_SESSION_SCRIPT = (
    "const { PrismaClient } = require('@prisma/client');"
    "(async () => { const p = new PrismaClient(); try {"
    " const rows = await p.$queryRawUnsafe(`SELECT count(*)::int AS sessions FROM pg_stat_activity"
    " WHERE datname = current_database() AND pid <> pg_backend_pid()"
    " AND COALESCE(backend_type, 'client backend') = 'client backend'`);"
    " process.stdout.write(JSON.stringify(rows[0])); } finally { await p.$disconnect(); } })()"
    ".catch(() => { process.exit(1); });"
)


class TransitionError(RuntimeError):
    pass


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise TransitionError(message)


def _sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _canonical(value: Any) -> bytes:
    return provenance._canonical_json(value)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def _stamp(value: datetime) -> str:
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_time(value: Any, label: str) -> datetime:
    _require(isinstance(value, str), f"{label} is missing")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise TransitionError(f"{label} is malformed") from error
    _require(parsed.tzinfo is not None, f"{label} must include a timezone")
    return parsed


def _read_bytes(path: Path, label: str) -> bytes:
    _require(path.is_file() and not path.is_symlink(), f"{label} is unavailable")
    raw = path.read_bytes()
    _require(0 < len(raw) <= MAX_EVIDENCE_BYTES, f"{label} is empty or oversized")
    return raw


def _read_object(path: Path, label: str) -> dict[str, Any]:
    try:
        value = json.loads(_read_bytes(path, label).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise TransitionError(f"{label} is malformed") from error
    _require(isinstance(value, dict), f"{label} is not an object")
    return value


def _record_bytes(value: dict[str, Any]) -> bytes:
    return _canonical(value) + b"\n"


def _confirm_durable(path: Path, value: dict[str, Any]) -> None:
    """Flush the visible record and its directory entry, then reread it exactly.

    A rename can be visible while its directory flush failed, so seeing a record
    is never enough to act on it or to acknowledge a retry.
    """
    try:
        descriptor = os.open(path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        retention._fsync_directory(path.parent, required=os.name == "posix")
        observed = path.read_bytes()
    except OSError as error:
        raise TransitionError(f"transition record durability is not established: {error}") from error
    _require(observed == _record_bytes(value), "transition record differs from the intended record")


def _write_durable(path: Path, value: dict[str, Any]) -> None:
    """Atomically publish one private record and prove it is durable."""
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    try:
        temporary.unlink(missing_ok=True)
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0), 0o600)
        try:
            remaining = memoryview(_record_bytes(value))
            while remaining:
                written = os.write(descriptor, remaining)
                _require(written > 0, "transition record write made no progress")
                remaining = remaining[written:]
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        os.replace(temporary, path)
    except OSError as error:
        raise TransitionError(f"transition record publication failed: {error}") from error
    finally:
        temporary.unlink(missing_ok=True)
    _confirm_durable(path, value)


def tooling_digests() -> dict[str, str]:
    root = Path(__file__).resolve().parent
    return {name: _sha256(_read_bytes(root / name, f"transition module {name}")) for name in TOOLING_MODULES}


def active_operation(state: dict[str, Any]) -> dict[str, Any]:
    """The successful operational activation that owns the committed release."""
    release = state.get("active_release")
    _require(isinstance(release, str) and release != retention.LEGACY_BASELINE_ID, "no committed immutable release is active")
    successes = [
        item for item in state["activation_operations"].values()
        if (item["phase"] == "successful-activation" and item["candidate_release"] == release)
        or (item["phase"] == "successful-rollback" and item["rollback_target"] == release)
    ]
    _require(successes, "the active release has no successful operation")
    latest = max(successes, key=lambda item: item["updated_at"])
    _require(latest["phase"] == "successful-activation" and latest["execution_mode"] == "operational", "the active release must come from a successful operational activation, not a rollback or fixture")
    _require((latest.get("migration") or {}).get("database_identity_sha256") is not None, "the active release has no recorded database identity")
    return latest


def assert_quiescent_state(state: dict[str, Any]) -> None:
    _require(all(item["phase"] in retention.ACTIVATION_TERMINAL_PHASES for item in state["activation_operations"].values()), "an activation or rollback is unresolved")
    for item in state["activation_operations"].values():
        for field in ("restart", "rollback_progress"):
            progress = item.get(field)
            _require(progress is None or progress.get("phase") == "complete", f"an interrupted {field.split('_')[0]} must be reconciled first")
    _require(not state["gc_transactions"] and not state["prepared_gc_transactions"], "retention garbage collection is unresolved")


def validate_reconciliation(raw: bytes, label: str) -> None:
    """Reject truncated, hand-made or partial reconciliation output."""
    try:
        lines = raw.decode("utf-8").splitlines()
    except UnicodeDecodeError as error:
        raise TransitionError(f"{label} reconciliation is not UTF-8") from error
    headers = [index for index, line in enumerate(lines) if line.startswith("section|")]
    _require([lines[index] for index in headers] == [f"section|{name}" for name, _ in RECONCILIATION_SECTIONS] and headers[0] == 0 and headers[-1] == len(lines) - 1, f"{label} reconciliation is incomplete; use the reviewed reconciliation SQL")
    for position, (name, required) in enumerate(RECONCILIATION_SECTIONS[:-1]):
        body = lines[headers[position] + 1:headers[position + 1]]
        _require(required is None or any(line.startswith(required) for line in body), f"{label} reconciliation has no {name} evidence")


def validate_backup_receipt(receipt: dict[str, Any], *, fenced_at: datetime, target_host_sha256: str, reconciliation_sha256: str) -> None:
    """One backup object, retained in B2, retrieved independently and restored here.

    The values are owner-attested; nothing here contacts B2 or reads the archive.
    """
    shape = {
        "object": {"bucket", "key", "version_id", "bytes", "sha256", "retention_mode", "retain_until"},
        "retrieval": {"bytes", "sha256", "retrieved_at"},
        "restore": {"archive_sha256", "target_host_sha256", "pg_restore_exit_status", "completed_at", "reconciliation_sha256"},
    }
    _require(set(receipt) == {"contract", "version", "snapshot_started_at", *shape}, "final backup receipt is incomplete or has unexpected fields")
    _require(receipt["contract"] == BACKUP_CONTRACT and receipt["version"] == 1, "final backup receipt contract is unsupported")
    for name, fields in shape.items():
        _require(isinstance(receipt[name], dict) and set(receipt[name]) == fields, f"final backup receipt {name} evidence is incomplete or has unexpected fields")
    stored, retrieved, restored = receipt["object"], receipt["retrieval"], receipt["restore"]
    for field in ("bucket", "key", "version_id"):
        # Identifiers only: no URLs, query strings or signed-request material.
        _require(isinstance(stored[field], str) and 0 < len(stored[field]) <= 1024 and not any(mark in stored[field] for mark in ("://", "?", "&", "\n")), f"backup object {field} is missing or not a plain identifier")
    _require(provenance.SHA256_RE.fullmatch(str(stored["sha256"])) is not None and type(stored["bytes"]) is int and stored["bytes"] > 0, "backup object identity is malformed")
    _require(retrieved["sha256"] == stored["sha256"] and retrieved["bytes"] == stored["bytes"], "independently retrieved backup differs from the stored object")
    _require(restored["archive_sha256"] == stored["sha256"], "restore used a different backup archive")
    _require(type(restored["pg_restore_exit_status"]) is int and restored["pg_restore_exit_status"] == 0, "independent restore did not succeed")
    _require(restored["target_host_sha256"] == target_host_sha256, "restore evidence is for a different host")
    _require(restored["reconciliation_sha256"] == reconciliation_sha256, "restore evidence names a different reconciliation result")
    snapshot = _parse_time(receipt["snapshot_started_at"], "backup snapshot time")
    downloaded = _parse_time(retrieved["retrieved_at"], "backup retrieval time")
    completed = _parse_time(restored["completed_at"], "restore completion time")
    _require(snapshot >= fenced_at, "final backup predates source fencing")
    _require(snapshot <= downloaded <= completed, "backup, retrieval and restore times are out of order")
    _require(str(stored["retention_mode"]).upper() in {"GOVERNANCE", "COMPLIANCE"}, "backup object has no Object Lock retention")
    _require(_parse_time(stored["retain_until"], "backup retention time") >= snapshot + MINIMUM_BACKUP_RETENTION, "backup object retention is shorter than the daily backup policy")


class HostTransition:
    """The transition steps over one configured receiver."""

    def __init__(self, transaction: Any, config: lifecycle.LifecycleConfig, *, coordinator: Any = None):
        self.transaction = transaction
        self.config = config
        self.store = transaction.store
        self.coordinator = coordinator or lifecycle.ImmutableRuntimeLifecycle(transaction, config)
        self.docker = self.coordinator.docker
        self.fence_path = self.store.root / retention.HOST_FENCE_FILENAME
        self.state_path = self.store.root / retention.HOST_TRANSITION_FILENAME

    # -- shared observations -------------------------------------------------

    @contextmanager
    def _serialized(self) -> Iterator[None]:
        """One transition command at a time, including across the restart handoff.

        The deployment lock cannot be held while the committed-restart path takes
        it again, so this separate kernel lock covers the whole command.
        """
        path = self.store.root / ".host-transition.lock"
        try:
            descriptor = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        except OSError as error:
            raise TransitionError(f"host transition lock is unavailable: {error}") from error
        try:
            try:
                if os.name == "posix":
                    import fcntl

                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                else:
                    import msvcrt

                    msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            except OSError as error:
                raise TransitionError("another host transition command is running") from error
            yield
        finally:
            os.close(descriptor)

    @contextmanager
    def _exclusive(self) -> Iterator[None]:
        """Canonical deployment -> retention lock order, without host admission."""
        with preparation._operation_lock(self.transaction.deployment_lock_file), retention.activity_lock(self.store.root):
            yield

    def custody_digest(self) -> str:
        """Digest the history that must survive unchanged: state, journals, releases."""
        state = self.store.load()
        for record in state["releases"].values():
            self.store._verify_owned_release(self.store.root / record["publication_name"], record)
        entries: dict[str, str] = {}
        for name in (retention.STATE_FILENAME, retention.LEGACY_BASELINE_METADATA_FILENAME):
            entries[name] = _sha256((self.store.root / name).read_bytes())
        for label, journal in (("activation-journal", self.transaction.journal), ("delivery-journal", self.transaction.delivery_journal)):
            names = []
            for path in sorted(journal.root.rglob("*")):
                _require(not path.is_symlink(), "replay journal contains a symlink")
                if path.is_file() and path.name != ".journal.lock":
                    names.append(path)
            _require(names, f"{label} is empty; consumed authorization history is missing")
            for path in names:
                entries[f"{label}/{path.relative_to(journal.root).as_posix()}"] = _sha256(path.read_bytes())
        return _sha256(_canonical(entries))

    def release_binding(self, state: dict[str, Any]) -> dict[str, Any]:
        operation = active_operation(state)
        identity = state["releases"][operation["candidate_release"]]["identity"]
        return {
            "identity_sha256": operation["candidate_release"],
            "preparation_metadata_sha256": operation["preparation_metadata_sha256"],
            "operation_id": operation["operation_id"],
            "source_sha": identity["source_sha"],
            "archive_sha256": identity["archive_sha256"],
            "pointer_generation": state["pointer_generation"],
            "state_generation": state["generation"],
        }

    def _legacy_observation(self) -> dict[str, Any]:
        observation = (self.store.legacy_baseline_status().get("identity") or {}).get("image_observation")
        _require(isinstance(observation, dict), "legacy image custody is not recorded")
        return observation

    def application_containers(self) -> list[dict[str, Any]]:
        """Application occupants, excluding only the inert legacy custody anchor."""
        anchor_name = self._legacy_observation().get("protected_container_name")
        occupants = []
        for item in self.coordinator._active_containers():
            state = item.get("State") or {}
            if str(item.get("Name", "")).lstrip("/") == anchor_name and state.get("Running") is not True and state.get("Status") in {"created", "exited"}:
                continue
            occupants.append(item)
        return occupants

    def _runners(self, release: dict[str, Any]) -> tuple[Path, Any]:
        identity = self.store.load()["releases"][release["identity_sha256"]]["identity"]
        runtime_root = self.transaction.prepared_root / f"candidate-{release['identity_sha256']}" / "runtime"
        _require(self.config.env_file is not None, "the private runtime environment file is required")
        _, inspector = migrations.docker_command_runner(docker_run=self.docker.run, image=str(identity["image"]), network=self.config.network, runtime_root=runtime_root, env_file=self.config.env_file, operation_id=f"transition-{release['identity_sha256'][:16]}")
        return runtime_root, inspector

    def database_identity(self, release: dict[str, Any]) -> str:
        """Observed destination identity, with the exact release migration history."""
        runtime_root, inspector = self._runners(release)
        observed = migrations.inspect_database(runtime_root, self.config.env_file, timeout_seconds=30.0, inspector=inspector)
        migrations.validate_exact_history(list(observed.applied), migrations.migration_inventory(runtime_root), compatibility=observed.compatibility)
        return observed.identity_sha256

    def database_sessions(self, release: dict[str, Any]) -> int:
        _, inspector = self._runners(release)
        value = json.loads(inspector(_SESSION_SCRIPT, 30.0))
        _require(isinstance(value, dict) and type(value.get("sessions")) is int, "database session evidence is malformed")
        return value["sessions"]

    def observe_target(self, release: dict[str, Any]) -> dict[str, Any]:
        """Observe this host's Docker-local identities; trust nothing copied."""
        timeout = self.config.docker_timeout_seconds
        identity = self.store.load()["releases"][release["identity_sha256"]]["identity"]
        release_image = lifecycle._image_identity(self.docker, identity, expected_id=None, timeout=timeout)["image_id"]
        recorded = self._legacy_observation()
        image = self.docker.inspect_image(recorded["protected_image_ref"], platform=None, timeout=timeout)
        digest = (self.store.legacy_baseline_status()["identity"])["image_digest"]
        _require(any(str(item).endswith("@" + digest) for item in image.get("RepoDigests") or []), "target legacy image is not bound to the preserved digest; pull it by digest")
        _require(image.get("Architecture") == "amd64" and image.get("Os") == "linux", "target legacy image platform is incompatible")
        anchor = self.docker.inspect_container(recorded["protected_container_name"], timeout=timeout)
        config = anchor.get("Config") or {}
        host_config = anchor.get("HostConfig") or {}
        state = anchor.get("State") or {}
        _require(
            anchor.get("Image") == image.get("Id")
            and config.get("Image") == recorded["protected_image_ref"]
            and not config.get("Labels")
            and list(config.get("Cmd") or []) == ["true"]
            and config.get("Entrypoint") == (image.get("Config") or {}).get("Entrypoint")
            and not host_config.get("PortBindings")
            and str((host_config.get("RestartPolicy") or {}).get("Name", "")) in {"", "no"}
            and state.get("Running") is not True
            and state.get("Status") in {"created", "exited"},
            "target legacy custody anchor is not the exact inert anchor",
        )
        self._probe_container_image_id(identity, release_image)
        return {
            "host_sha256": retention.current_host_identity(),
            "database_identity_sha256": self.database_identity(release),
            "release_image_id": release_image,
            "legacy_image_id": str(image["Id"]),
            "legacy_anchor_id": str(anchor["Id"]),
            "runtime_env_sha256": _sha256(Path(self.config.env_file).read_bytes()),
        }

    def _probe_container_image_id(self, identity: dict[str, Any], image_id: str) -> None:
        """Prove containers here report the same image ID that inspection reports."""
        timeout = self.config.docker_timeout_seconds
        name = f"transition-probe-{os.getpid()}"
        created = self.docker.run(["container", "create", "--pull=never", "--platform", str(identity["platform"]), "--name", name, "--network", "none", str(identity["image"]), "true"], timeout=timeout)
        _require(created.returncode == 0, "target pinned image probe could not be created")
        try:
            inspected = self.docker.inspect_container(name, timeout=timeout)
            _require(inspected.get("Image") == image_id, "target container image ID differs from the inspected pinned image ID")
        finally:
            removed = self.docker.run(["container", "rm", name], timeout=timeout)
            _require(removed.returncode == 0, "target pinned image probe could not be removed")

    def read_fence(self) -> tuple[dict[str, Any], str]:
        raw = _read_bytes(self.fence_path, "source fence")
        fence = _read_object(self.fence_path, "source fence")
        _require(set(fence) == {"contract", "version", "fenced_at", "source", "release", "custody_sha256", "database_sessions"}, "source fence evidence is incomplete or ambiguous")
        _require(fence["contract"] == retention.HOST_FENCE_CONTRACT and fence["version"] == 1 and fence["database_sessions"] == 0, "source fence does not prove a quiescent writer")
        _require(isinstance(fence["source"], dict) and set(fence["source"]) == retention.HOST_FACT_FIELDS, "source fence identity is incomplete")
        return fence, _sha256(raw)

    # -- source --------------------------------------------------------------

    def fence(self) -> dict[str, Any]:
        """Block source lifecycle operations once its writer is provably stopped."""
        with self._serialized(), self._exclusive():
            _require(self.store.host_transition() is None, "this host already has transition target state")
            if self.fence_path.exists():
                fence, _ = self.read_fence()
                _require(fence["source"]["host_sha256"] == retention.current_host_identity() and fence["custody_sha256"] == self.custody_digest(), "an existing fence conflicts with this host's custody")
                _confirm_durable(self.fence_path, fence)
                return fence
            state = self.store.load()
            assert_quiescent_state(state)
            release = self.release_binding(state)
            operation = state["activation_operations"][release["operation_id"]]
            for item in self.application_containers():
                running = item.get("State") or {}
                _require(running.get("Running") is not True and running.get("Restarting") is not True, "a source application container is still running")
                policy = str(((item.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name", ""))
                _require(policy in {"", "no"}, "a source application container can restart automatically")
            recorded = operation["migration"]["database_identity_sha256"]
            _require(self.database_identity(release) == recorded, "source database identity differs from the committed release")
            _require(self.database_sessions(release) == 0, "other database sessions are still connected; stop every writer first")
            evidence = (operation["observations"].get("candidate-health-verified") or {}).get("evidence") or {}
            legacy = self._legacy_observation()
            fence = {
                "contract": retention.HOST_FENCE_CONTRACT,
                "version": 1,
                "fenced_at": _stamp(_utcnow()),
                "source": {
                    "host_sha256": retention.current_host_identity(),
                    "database_identity_sha256": recorded,
                    "release_image_id": evidence.get("image_id"),
                    "legacy_image_id": legacy.get("image_id"),
                    "legacy_anchor_id": legacy.get("protected_container_id"),
                },
                "release": release,
                "custody_sha256": self.custody_digest(),
                "database_sessions": 0,
            }
            _require(all(isinstance(value, str) and value for value in fence["source"].values()), "source runtime identity is not durably known")
            _write_durable(self.fence_path, fence)
            return fence

    # -- target --------------------------------------------------------------

    def _evidence(self, fence: dict[str, Any], fence_sha256: str, backup: Path, source_reconciliation: Path, target_reconciliation: Path) -> dict[str, str]:
        """Hash the exact evidence the owner reviews, after checking it is consistent."""
        source = _read_bytes(source_reconciliation, "source reconciliation evidence")
        target = _read_bytes(target_reconciliation, "target reconciliation evidence")
        validate_reconciliation(source, "source")
        validate_reconciliation(target, "target")
        _require(source == target, "source and target reconciliation differ")
        raw = _read_bytes(backup, "final backup receipt")
        validate_backup_receipt(
            _read_object(backup, "final backup receipt"),
            fenced_at=_parse_time(fence["fenced_at"], "fence time"),
            target_host_sha256=retention.current_host_identity(),
            reconciliation_sha256=_sha256(target),
        )
        return {
            "fence_sha256": fence_sha256,
            "backup_receipt_sha256": _sha256(raw),
            "source_reconciliation_sha256": _sha256(source),
            "target_reconciliation_sha256": _sha256(target),
        }

    def _expected_record(self, *, transition_id: str, issued_at: str, expires_at: str, tooling_revision: str, backup: Path, source_reconciliation: Path, target_reconciliation: Path) -> dict[str, Any]:
        """Derive every bound fact from this host; the caller supplies none."""
        fence, fence_sha256 = self.read_fence()
        state = self.store.load()
        assert_quiescent_state(state)
        release = self.release_binding(state)
        _require(release == fence["release"], "target custody pointer, generation or release differs from the fenced source")
        custody = self.custody_digest()
        _require(custody == fence["custody_sha256"], "target custody history is missing, reset or inconsistent with the source")
        operation = state["activation_operations"][release["operation_id"]]
        _require(operation["migration"]["database_identity_sha256"] == fence["source"]["database_identity_sha256"], "fenced database identity differs from the committed release")
        recorded = self._legacy_observation()
        _require(recorded.get("image_id") == fence["source"]["legacy_image_id"] and recorded.get("protected_container_id") == fence["source"]["legacy_anchor_id"], "fenced legacy anchor differs from preserved custody")
        # The exact admission an ordinary committed restart will perform.
        self.transaction._activation_admission(release["identity_sha256"], release["preparation_metadata_sha256"], assume_locked=True, delivery_historical=operation.get("delivery_consumption") is not None)
        previous = state.get("previous_known_good_release")
        if previous and previous != retention.LEGACY_BASELINE_ID:
            prior = [item for item in state["activation_operations"].values() if item["candidate_release"] == previous and item["phase"] == "successful-activation"]
            _require(prior, "authenticated rollback release has no activation evidence")
            self.transaction.verify_prepared_candidate(previous, max(prior, key=lambda item: item["updated_at"])["preparation_metadata_sha256"])
        return {
            "contract": retention.HOST_AUTHORITY_CONTRACT,
            "version": 1,
            "transition_id": transition_id,
            "key_id": self.transaction.trust.expected_key_id,
            "issued_at": issued_at,
            "expires_at": expires_at,
            "tooling": {"revision": tooling_revision, "modules": tooling_digests()},
            "source": fence["source"],
            "target": self.observe_target(release),
            "release": release,
            "custody_sha256": custody,
            "evidence": self._evidence(fence, fence_sha256, backup, source_reconciliation, target_reconciliation),
        }

    def plan(self, *, transition_id: str, tooling_revision: str, backup: Path, source_reconciliation: Path, target_reconciliation: Path, valid_hours: int) -> dict[str, Any]:
        """Produce the unsigned record the owner reviews and signs."""
        _require(0 < valid_hours <= MAX_AUTHORITY_LIFETIME.total_seconds() // 3600, "authority lifetime must be between 1 and 24 hours")
        with self._exclusive():
            _require(self.store.host_transition() is None, "this host already has transition state")
            _require(not self.application_containers(), "the target must have no application container before adoption")
            now = _utcnow()
            record = self._expected_record(transition_id=transition_id, issued_at=_stamp(now), expires_at=_stamp(now + timedelta(hours=valid_hours)), tooling_revision=tooling_revision, backup=backup, source_reconciliation=source_reconciliation, target_reconciliation=target_reconciliation)
            return retention.validate_host_transition_record(record)

    def _assert_current(self, record: dict[str, Any]) -> None:
        issued = _parse_time(record["issued_at"], "authority issue time")
        expires = _parse_time(record["expires_at"], "authority expiry")
        _require(issued < expires <= issued + MAX_AUTHORITY_LIFETIME, "authority lifetime is invalid")
        _require(issued - timedelta(minutes=5) <= datetime.now(timezone.utc) < expires, "transition authority is stale or not yet valid")

    def adopt(self, envelope: dict[str, Any], *, backup: Path, source_reconciliation: Path, target_reconciliation: Path) -> dict[str, Any]:
        """Bind the copied custody to this host under the owner's exact signature."""
        record = retention.verify_host_transition_authority(envelope, self.transaction.trust)
        with self._serialized(), self._exclusive():
            existing = self.store.host_transition()
            if existing is not None:
                _require(existing["phase"] != "aborted" and existing["authority"] == envelope, "a different or aborted transition already owns this custody")
                _confirm_durable(self.state_path, existing)
                return existing
            self._assert_current(record)
            _require(record["tooling"]["modules"] == tooling_digests(), "installed transition tooling differs from the authorized modules")
            _require(record["target"]["host_sha256"] == retention.current_host_identity(), "authority names a different target host")
            _require(not self.application_containers(), "the target must have no application container before adoption")
            expected = self._expected_record(transition_id=record["transition_id"], issued_at=record["issued_at"], expires_at=record["expires_at"], tooling_revision=record["tooling"]["revision"], backup=backup, source_reconciliation=source_reconciliation, target_reconciliation=target_reconciliation)
            for field in sorted(expected):
                _require(expected[field] == record[field], f"authority {field} does not match the observed transition")
            value = {"contract": retention.HOST_TRANSITION_CONTRACT, "version": 1, "phase": "adopted", "fence_sha256": record["evidence"]["fence_sha256"], "authority": envelope}
            _write_durable(self.state_path, value)
            return value

    def _set_phase(self, state: dict[str, Any], phase: str) -> dict[str, Any]:
        value = {**state, "phase": phase}
        _write_durable(self.state_path, value)
        return value

    def _observed_running(self, operation: dict[str, Any]) -> bool:
        """True when the recorded healthy target runtime is the running container."""
        evidence = (operation["observations"].get("candidate-health-verified") or {}).get("evidence") or {}
        ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
        if ids != [evidence.get("container_id")]:
            return False
        inspected = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
        return (inspected.get("State") or {}).get("Running") is True and inspected.get("Image") == evidence.get("image_id")

    def _reconcile_interrupted_start(self, record: dict[str, Any]) -> bool:
        """Settle an interrupted first start.  True when it already completed."""
        operation_id = record["release"]["operation_id"]
        operation = self.store.load()["activation_operations"][operation_id]
        restart = operation.get("restart")
        if restart is None or restart["phase"] == "complete":
            return self._observed_running(operation)
        evidence = (operation["observations"].get("candidate-health-verified") or {}).get("evidence") or {}
        if restart["phase"] == "health-verified" or (restart["phase"] in {"started", "recovery-required"} and evidence.get("container_id") != restart["container_id"]):
            # Fresh health evidence was recorded before the interruption.
            self.transaction.transition_restart(operation_id, "health-verified", assume_locked=True)
            self.transaction.transition_restart(operation_id, "complete", assume_locked=True)
            return self._observed_running(self.store.load()["activation_operations"][operation_id])
        timeout = self.config.docker_timeout_seconds
        ids = self.docker.container_ids(name=self.config.container_name, timeout=timeout)
        _require(len(ids) <= 1, "interrupted target start is ambiguous")
        if ids:
            inspected = self.docker.inspect_container(ids[0], timeout=timeout)
            labels = (inspected.get("Config") or {}).get("Labels") or {}
            _require(
                labels.get("com.clashcookies.runtime") == "immutable"
                and labels.get("com.clashcookies.activation-operation") == operation_id
                and labels.get("com.clashcookies.release") == record["release"]["identity_sha256"]
                and inspected.get("Image") == record["target"]["release_image_id"],
                "an unknown container occupies the target runtime name",
            )
            self.docker.stop(ids[0], max(1, int(self.config.stop_timeout_seconds)), timeout=self.config.stop_timeout_seconds + timeout)
            removed = self.docker.run(["container", "rm", ids[0]], timeout=timeout)
            _require(removed.returncode == 0, "interrupted target container could not be removed")
        if restart["phase"] != "recovery-required":
            self.transaction.transition_restart(operation_id, "recovery-required", assume_locked=True)
        return False

    def activate(self) -> dict[str, Any]:
        """Start the adopted release.  Also the idempotent interrupted-start recovery."""
        with self._serialized():
            self.transaction.host_transition_pending = True
            try:
                return self._activate()
            finally:
                self.transaction.host_transition_pending = False

    def _activate(self) -> dict[str, Any]:
        with self.transaction.lifecycle_lock():
            state = self.store.host_transition()
            _require(state is not None and state["phase"] in {"adopted", "writes-possible", "committed"}, "activation requires an adopted transition")
            if state["phase"] == "committed":
                # Acknowledge a retried commit; later starts are ordinary restarts.
                _confirm_durable(self.state_path, state)
                return state
            record = state["authority"]["record"]
            _require(record["tooling"]["modules"] == tooling_digests(), "installed transition tooling differs from the authorized modules")
            _require(_sha256(Path(self.config.env_file).read_bytes()) == record["target"]["runtime_env_sha256"], "runtime configuration changed after authorization")
            completed = False
            if state["phase"] == "adopted":
                self._assert_current(record)
                _require(self.custody_digest() == record["custody_sha256"], "custody changed after adoption")
                _require(not self.application_containers(), "the target must have no application container before first start")
                _require(self.observe_target(record["release"]) == record["target"], "target runtime or database binding changed after authorization")
                # Durable before Docker can start a writer.  There is no way back from here.
                state = self._set_phase(state, "writes-possible")
            else:
                _confirm_durable(self.state_path, state)
                completed = self._reconcile_interrupted_start(record)
        if not completed:
            self.coordinator.restart_committed(record["release"]["operation_id"])
        with self.transaction.lifecycle_lock():
            _require(self.store.host_transition() == state, "transition state changed during activation; nothing was committed")
            retained = self.store.load()
            _require(self.release_binding(retained)["pointer_generation"] == record["release"]["pointer_generation"] and retained["active_release"] == record["release"]["identity_sha256"], "the committed release changed during activation")
            operation = retained["activation_operations"][record["release"]["operation_id"]]
            _require((operation.get("restart") or {}).get("phase") == "complete" and self._observed_running(operation), "target runtime is not verified healthy; rerun activate to recover")
            return self._set_phase(state, "committed")

    def abort(self) -> dict[str, Any]:
        """Permanently retire this target copy while it provably never wrote.

        This speaks only for this copy.  It authorizes nothing on the source.
        """
        with self._serialized(), self._exclusive():
            fence, fence_sha256 = self.read_fence()
            _require(retention.current_host_identity() != fence["source"]["host_sha256"], "abort runs on the target, not the fenced source")
            state = self.store.host_transition()
            if state is None:
                state = {"contract": retention.HOST_TRANSITION_CONTRACT, "version": 1, "phase": "adopted", "fence_sha256": fence_sha256, "authority": None}
            _require(state["phase"] in {"adopted", "aborted"}, "target writes may have occurred; reconcile data instead of returning to the source")
            _require(state["fence_sha256"] == fence_sha256, "target fence is substituted")
            _require(not self.application_containers(), "remove every target application container before abort")
            authority = state["authority"]
            self._set_phase(state, "aborted")
            return {
                "phase": "aborted",
                "target_host_sha256": retention.current_host_identity(),
                "fence_sha256": fence_sha256,
                "authority_expires_at": None if authority is None else authority["record"]["expires_at"],
                "releases_source": False,
            }

    def status(self) -> dict[str, Any]:
        state = self.store.host_transition()
        return {"fenced": self.store.host_fence_sha256() is not None, "phase": None if state is None else state["phase"], "host_sha256": retention.current_host_identity()}


@contextmanager
def configured_transition() -> Iterator[HostTransition]:
    """Build the transition from the same receiver environment ordinary restart uses."""
    store = retention.RetentionStore(adapter._path(adapter.PUBLICATION_ENV, directory=True), repository_root=adapter._path(adapter.REPOSITORY_ENV, directory=True), require_durable=os.name == "posix")
    operation = active_operation(store.load())
    os.environ[adapter.IDENTITY_ENV] = operation["candidate_release"]
    os.environ[adapter.METADATA_ENV] = operation["preparation_metadata_sha256"]
    os.environ[adapter.OPERATION_ENV] = operation["operation_id"]
    os.environ.pop(adapter.AUTHORIZATION_ENV, None)
    os.environ.pop("DEPLOY_LOCK_FD", None)
    transaction, config, stack, _, _, _ = adapter._transaction("restart", require_inherited_lock=False)
    try:
        yield HostTransition(transaction, config)
    finally:
        stack.close()


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="one-time owner-authorized production host transition")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("fence", help="source: prove the writer is stopped and block its lifecycle")
    plan = commands.add_parser("plan", help="target: write the unsigned authority record")
    plan.add_argument("--transition-id", required=True)
    plan.add_argument("--tooling-revision", required=True, help="reviewed dev commit the modules were installed from")
    plan.add_argument("--valid-hours", type=int, default=4)
    plan.add_argument("--record-out", type=Path, required=True)
    adopt = commands.add_parser("adopt", help="target: bind custody to the signed record")
    adopt.add_argument("--record", type=Path, required=True)
    adopt.add_argument("--signature", type=Path, required=True, help="raw Ed25519 signature of the record file")
    for command in (plan, adopt):
        command.add_argument("--backup-receipt", type=Path, required=True)
        command.add_argument("--source-reconciliation", type=Path, required=True)
        command.add_argument("--target-reconciliation", type=Path, required=True)
    commands.add_parser("activate", help="target: start the adopted release (rerun to recover)")
    commands.add_parser("abort", help="target: retire this copy before any write was possible (does not release the source)")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    with configured_transition() as transition:
        if args.command == "status":
            result: Any = transition.status()
        elif args.command == "fence":
            result = transition.fence()
        elif args.command == "plan":
            record = transition.plan(transition_id=args.transition_id, tooling_revision=args.tooling_revision, backup=args.backup_receipt, source_reconciliation=args.source_reconciliation, target_reconciliation=args.target_reconciliation, valid_hours=args.valid_hours)
            # Exactly the bytes the owner signs.
            args.record_out.write_bytes(_canonical(record))
            result = record
        elif args.command == "adopt":
            envelope = {"record": _read_object(args.record, "authority record"), "signature": base64.b64encode(_read_bytes(args.signature, "authority signature")).decode("ascii")}
            result = {"phase": transition.adopt(envelope, backup=args.backup_receipt, source_reconciliation=args.source_reconciliation, target_reconciliation=args.target_reconciliation)["phase"]}
        elif args.command == "activate":
            result = {"phase": transition.activate()["phase"]}
        else:
            result = transition.abort()
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as error:
        print(f"host transition refused: {error}", file=sys.stderr)
        raise SystemExit(1)
