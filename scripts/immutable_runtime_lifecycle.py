#!/usr/bin/env python3
"""Trusted, bounded Docker lifecycle for a prepared immutable runtime.

This is deliberately a consumer of the provenance, retention, preparation,
and activation transaction owners.  It does not issue authority, select a
release, or own active/previous pointers.  Docker is inspected through
argument-vector subprocesses only; a privileged host actor remains outside
this boundary.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_preparation as preparation
import runtime_artifact_provenance as provenance
import migration_compatibility as migrations


LIFECYCLE_CONTRACT = "clashcookies.immutable-runtime-lifecycle"
LIFECYCLE_VERSION = 1
MAX_DOCKER_OUTPUT_BYTES = 2 * 1024 * 1024
MAX_HEALTH_BYTES = 256 * 1024
MAX_RUNTIME_CONFIG_BYTES = 256 * 1024
IMMUTABLE_LOG_DRIVER = "json-file"
IMMUTABLE_LOG_OPTIONS = {"max-size": "25m", "max-file": "3"}
DEFAULT_DOCKER_TIMEOUT_SECONDS = 30.0
DEFAULT_STOP_TIMEOUT_SECONDS = 20.0
DEFAULT_HEALTH_TIMEOUT_SECONDS = 30.0
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")


class LifecycleError(RuntimeError):
    """Raised when exact runtime identity or bounded lifecycle safety fails."""


def _fail(message: str) -> None:
    raise LifecycleError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"lifecycle evidence is not canonical JSON: {error}")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _sha256_file(path: Path) -> str:
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
        digest = hashlib.sha256()
        while True:
            chunk = os.read(descriptor, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        os.close(descriptor)
        return digest.hexdigest()
    except OSError as error:
        _fail(f"runtime configuration cannot be read safely: {error}")


def _verify_owned_tree(root: Path) -> None:
    """Recheck ownership and symlink safety immediately before every run."""
    _require(root.is_absolute() and root.is_dir() and not root.is_symlink(), "prepared runtime root is unavailable")
    expected_uid = os.geteuid() if hasattr(os, "geteuid") else None
    for current, directories, files in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        metadata = os.lstat(current_path)
        _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"prepared runtime directory is unsafe: {current_path}")
        if expected_uid is not None:
            _require(metadata.st_uid == expected_uid, f"prepared runtime ownership changed: {current_path}")
        for name in [*directories, *files]:
            path = current_path / name
            item = os.lstat(path)
            if expected_uid is not None:
                _require(item.st_uid == expected_uid, f"prepared runtime ownership changed: {path}")
            if stat.S_ISLNK(item.st_mode):
                target = os.readlink(path)
                _require(target and not os.path.isabs(target) and "\\" not in target, f"prepared runtime symlink is unsafe: {path}")
            else:
                _require(stat.S_ISREG(item.st_mode) or stat.S_ISDIR(item.st_mode), f"prepared runtime entry is unsafe: {path}")


def _safe_env_file(path: Path | None, tx: activation.ActivationTransaction) -> tuple[Path | None, str]:
    if path is None:
        return None, hashlib.sha256(b"{}").hexdigest()
    _require(path.is_absolute() and path.is_file() and not path.is_symlink(), "runtime configuration file is unavailable")
    for root, label in ((tx.prepared_root, "prepared runtime"), (tx.store.root, "retention"), (tx.store.repository_root, "mutable checkout"), (tx.trusted_root, "trusted root")):
        try:
            path.resolve().relative_to(root.resolve())
        except ValueError:
            continue
        _fail(f"runtime configuration must remain outside the {label}")
    if os.name == "posix":
        metadata = os.lstat(path)
        _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, "runtime configuration file is not private")
    return path, _sha256_file(path)


@dataclass(frozen=True)
class LifecycleConfig:
    """External runtime configuration; no secrets are copied into artifacts."""

    container_name: str
    network: str
    host_port: int
    env_file: Path | None = None
    restart_env_file: Path | None = None
    restart_env_sha256: str | None = None
    health_host: str = "127.0.0.1"
    health_path: str = "/healthz"
    health_provenance: str = "application"
    allow_fixture_commit: bool = False
    stop_timeout_seconds: float = DEFAULT_STOP_TIMEOUT_SECONDS
    docker_timeout_seconds: float = DEFAULT_DOCKER_TIMEOUT_SECONDS
    health_timeout_seconds: float = DEFAULT_HEALTH_TIMEOUT_SECONDS
    poll_interval_seconds: float = 0.05
    migration_timeout_seconds: float = 300.0

    def validate(self) -> None:
        _require(_NAME_RE.fullmatch(self.container_name) is not None, "lifecycle container name is invalid")
        _require(bool(self.network) and not any(character in self.network for character in "\r\n"), "lifecycle network is invalid")
        _require(type(self.host_port) is int and 1 <= self.host_port <= 65535, "lifecycle host port is invalid")
        _require(self.health_path.startswith("/") and "?" not in self.health_path and "#" not in self.health_path, "lifecycle health path is invalid")
        _require(self.health_path not in {"/livez", "/live"}, "lifecycle health path must be application readiness, not liveness")
        for value, label in ((self.stop_timeout_seconds, "stop"), (self.docker_timeout_seconds, "Docker"), (self.health_timeout_seconds, "health"), (self.poll_interval_seconds, "poll"), (self.migration_timeout_seconds, "migration")):
            _require(type(value) in {int, float} and 0 < value <= 300, f"{label} timeout is out of bounds")
        _require(self.health_provenance in {"application", "fixture"}, "health provenance is invalid")
        _require(type(self.allow_fixture_commit) is bool, "fixture commit policy is invalid")
        _require((self.restart_env_file is None) == (self.restart_env_sha256 is None), "restart runtime configuration requires both file and digest")
        _require(self.restart_env_sha256 is None or re.fullmatch(r"[0-9a-f]{64}", self.restart_env_sha256) is not None, "restart runtime configuration digest is invalid")


@dataclass(frozen=True)
class RuntimeExecutionContract:
    operation_id: str
    release_id: str
    preparation_metadata_sha256: str | None
    runtime_root: Path
    runtime_integrity: dict[str, Any]
    image: str
    image_digest: str
    image_id: str
    platform: str
    configuration_sha256: str
    env_file: Path | None
    source_sha: str | None = None
    command: tuple[str, ...] = ("node", "/app/dist/ClashCookies.js")


class DockerClient:
    """Small, sanitised Docker CLI adapter with no shell interpolation."""

    def __init__(self, *, executable: str = "docker", runner: Callable[..., subprocess.CompletedProcess[str]] | None = None):
        self.executable = executable
        self.runner = runner or subprocess.run

    def run(self, arguments: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
        _require(all(isinstance(argument, str) and "\x00" not in argument and "\r" not in argument and "\n" not in argument for argument in arguments), "Docker argument vector is malformed")
        try:
            result = self.runner([self.executable, *arguments], input=input_text, capture_output=True, text=True, timeout=timeout, check=False, shell=False)
        except subprocess.TimeoutExpired as error:
            _fail(f"Docker operation timed out: {arguments[:3]}")
        except OSError as error:
            _fail(f"Docker operation is unavailable: {error}")
        _require(isinstance(result.stdout, str) and len(result.stdout) <= MAX_DOCKER_OUTPUT_BYTES, "Docker output exceeded its bound")
        _require(isinstance(result.stderr, str) and len(result.stderr) <= MAX_DOCKER_OUTPUT_BYTES, "Docker error output exceeded its bound")
        return result

    def json(self, arguments: list[str], *, timeout: float) -> dict[str, Any]:
        result = self.run(arguments, timeout=timeout)
        _require(result.returncode == 0, f"Docker inspection failed: {arguments[:4]}")
        try:
            value = json.loads(result.stdout)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            _fail(f"Docker inspection is malformed: {error}")
        _require(isinstance(value, dict), "Docker inspection is not an object")
        return value

    def inspect_container(self, container: str, *, timeout: float) -> dict[str, Any]:
        return self.json(["container", "inspect", "--format", "{{json .}}", container], timeout=timeout)

    def inspect_image(self, image: str, *, platform: str | None, timeout: float) -> dict[str, Any]:
        arguments = ["image", "inspect"]
        if platform:
            arguments.extend(["--platform", platform])
        arguments.extend(["--format", "{{json .}}", image])
        return self.json(arguments, timeout=timeout)

    def container_ids(self, *, name: str | None = None, timeout: float) -> list[str]:
        arguments = ["container", "ls", "-aq", "--no-trunc"]
        if name is not None:
            arguments.extend(["--filter", f"name=^{name}$"])
        result = self.run(arguments, timeout=timeout)
        _require(result.returncode == 0, "Docker container discovery failed")
        return [line.strip() for line in result.stdout.splitlines() if line.strip()]

    def stop(self, container_id: str, seconds: int, *, timeout: float) -> subprocess.CompletedProcess[str]:
        return self.run(["container", "stop", "--time", str(seconds), container_id], timeout=timeout)


def _image_identity(client: DockerClient, identity: dict[str, Any], *, expected_id: str | None, timeout: float) -> dict[str, Any]:
    _require(identity.get("image") == provenance.RELEASE_IMAGE and identity.get("platform") == provenance.RELEASE_PLATFORM, "candidate image or platform is not the approved pinned contract")
    expected_digest = provenance.RELEASE_IMAGE.split("@", 1)[1]
    _require(identity.get("image_digest") == expected_digest, "candidate image digest is not bound to the approved image")
    # Resolve the exact pinned local reference without asking Docker to select
    # a manifest-list child again.  Docker can return a platform-qualified
    # inspection ID that differs from the image ID recorded on a container
    # started from the already-pulled digest reference.  The explicit
    # architecture/OS checks below retain the platform boundary.
    inspected = client.inspect_image(provenance.RELEASE_IMAGE, platform=None, timeout=timeout)
    image_id = inspected.get("Id")
    _require(isinstance(image_id, str) and image_id.startswith("sha256:"), "local pinned image ID is unavailable")
    if expected_id is not None:
        _require(image_id == expected_id, "local pinned image ID changed")
    repo_digests = inspected.get("RepoDigests")
    _require(isinstance(repo_digests, list) and any(isinstance(item, str) and item.endswith("@" + expected_digest) for item in repo_digests), "local image is not bound to the approved digest")
    _require(inspected.get("Architecture") == "amd64" and inspected.get("Os") == "linux", "local pinned image platform is incompatible")
    return {"image": provenance.RELEASE_IMAGE, "image_id": image_id, "image_digest": expected_digest, "platform": provenance.RELEASE_PLATFORM}


class ImmutableRuntimeLifecycle:
    """Execute one exact activation operation under the existing transaction."""

    def __init__(self, transaction: activation.ActivationTransaction, config: LifecycleConfig, *, docker: DockerClient | None = None):
        config.validate()
        self.transaction = transaction
        self.config = config
        self.docker = docker or DockerClient()
        self._env_file, self._env_file_sha256 = _safe_env_file(config.env_file, transaction)
        self._env_file_bytes, self._env_values = self._read_env_snapshot(self._env_file)

    @staticmethod
    def _parse_env(raw: bytes) -> dict[str, str]:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            _fail(f"runtime configuration file is not UTF-8: {error}")
        values: dict[str, str] = {}
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            _require("=" in stripped, "runtime configuration file contains a malformed entry")
            key, value = stripped.split("=", 1)
            _require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) is not None, "runtime configuration key is invalid")
            values[key] = value
        return dict(sorted(values.items()))

    def _read_env_snapshot(self, path: Path | None) -> tuple[bytes, dict[str, str]]:
        if path is None:
            return b"", {}
        try:
            raw, _ = preparation._stable_file(path, MAX_RUNTIME_CONFIG_BYTES, "runtime configuration file")
        except (OSError, preparation.PreparationError) as error:
            _fail(f"runtime configuration file cannot be read safely: {error}")
        return raw, self._parse_env(raw)

    def _restart_config_path(self, operation_id: str, role: str = "original") -> Path:
        _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", operation_id) is not None, "restart operation identity is malformed")
        _require(role in {"original", "proposed"}, "restart configuration custody role is invalid")
        root = self.transaction.store.root
        _require(root.is_absolute() and root.is_dir() and not root.is_symlink(), "retention root is unavailable for restart configuration custody")
        return root / f".restart-config-{operation_id}-{role}"

    def _preserve_restart_config(self, operation_id: str, raw: bytes, digest: str, *, role: str = "original", replace_existing: bool = False) -> Path:
        path = self._restart_config_path(operation_id, role)
        if path.exists():
            _require(not path.is_symlink(), "restart configuration custody file is a symlink")
            existing, _ = self._read_env_snapshot(path)
            if hashlib.sha256(existing).hexdigest() == digest or (not existing and digest == hashlib.sha256(b"{}").hexdigest()):
                return path
            _require(replace_existing, "restart configuration custody changed")
            path.unlink()
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(prefix=f".{path.name}.", dir=path.parent, delete=False) as handle:
                temporary = Path(handle.name)
                if os.name == "posix":
                    os.chmod(handle.fileno(), 0o600)
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
            if os.name == "posix":
                os.chmod(path, 0o600)
            retention._fsync_directory(path.parent, required=getattr(self.transaction.store, "require_durable", False))
            return path
        except OSError as error:
            _fail(f"restart configuration custody cannot be preserved: {error}")
        finally:
            if temporary is not None and temporary.exists():
                try:
                    temporary.unlink()
                except OSError:
                    pass

    def _publish_canonical_config(self, configuration: dict[str, Any], raw: bytes, digest: str) -> None:
        canonical_value = configuration.get("canonical_path")
        if canonical_value is None:
            return
        canonical = Path(str(canonical_value))
        _require(self._env_file is not None and canonical == self._env_file, "restart canonical configuration path is not the committed runtime file")
        _require(canonical.is_absolute() and canonical.is_file() and not canonical.is_symlink(), "restart canonical configuration file is unavailable")
        current_raw, _ = self._read_env_snapshot(canonical)
        current_digest = hashlib.sha256(current_raw).hexdigest()
        _require(current_digest in {configuration["original_sha256"], configuration["proposed_sha256"], digest}, "restart canonical configuration changed unexpectedly")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(prefix=f".{canonical.name}.", dir=canonical.parent, delete=False) as handle:
                temporary = Path(handle.name)
                if os.name == "posix":
                    os.chmod(handle.fileno(), 0o600)
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, canonical)
            if os.name == "posix":
                os.chmod(canonical, 0o600)
            retention._fsync_directory(canonical.parent, required=getattr(self.transaction.store, "require_durable", False))
            committed, _ = self._read_env_snapshot(canonical)
            _require(committed == raw and hashlib.sha256(committed).hexdigest() == digest, "restart canonical configuration commit could not be verified")
        except OSError as error:
            _fail(f"restart canonical configuration cannot be committed: {error}")
        finally:
            if temporary is not None and temporary.exists():
                try:
                    temporary.unlink()
                except OSError:
                    pass

    def _restart_lifecycle(self, env_file: Path | None, *, env_bytes: bytes | None = None, env_sha256: str | None = None, internal_snapshot: bool = False) -> "ImmutableRuntimeLifecycle":
        config = replace(self.config, env_file=None if internal_snapshot else env_file, restart_env_file=None, restart_env_sha256=None)
        result = ImmutableRuntimeLifecycle(self.transaction, config, docker=self.docker)
        if internal_snapshot:
            _require(env_file is not None, "restart configuration custody path is missing")
            result._env_file = env_file
            result._env_file_bytes, result._env_values = result._read_env_snapshot(env_file)
            result._env_file_sha256 = env_sha256 or hashlib.sha256(result._env_file_bytes).hexdigest()
        if env_bytes is not None:
            _require(result._env_file_bytes == env_bytes, "restart runtime configuration changed during transition preparation")
        return result

    def _restart_configuration(self, operation_id: str, restart: dict[str, Any] | None) -> tuple["ImmutableRuntimeLifecycle", "ImmutableRuntimeLifecycle", dict[str, Any]]:
        if restart is not None and restart.get("phase") != "complete" and isinstance(restart.get("configuration"), dict):
            configuration = restart["configuration"]
            recovery_path = Path(str(configuration.get("original_path") or configuration["recovery_path"]))
            _require(recovery_path.is_absolute() and recovery_path == Path(str(configuration["recovery_path"])), "restart configuration custody path is not exact")
            original_bytes, _ = self._read_env_snapshot(recovery_path)
            original_sha = hashlib.sha256(original_bytes).hexdigest()
            _require(original_sha == configuration["original_sha256"] or (not original_bytes and configuration["original_sha256"] == hashlib.sha256(b"{}").hexdigest()), "restart original configuration custody digest changed")
            original = self._restart_lifecycle(recovery_path, env_bytes=original_bytes, env_sha256=configuration["original_sha256"], internal_snapshot=True)
            proposed_value = configuration.get("proposed_path")
            proposed_path = Path(str(proposed_value)) if proposed_value else self.config.restart_env_file
            if proposed_path is None:
                _require(configuration["proposed_sha256"] == original_sha, "restart proposed configuration is missing")
                proposed = original
            else:
                proposed_bytes, _ = self._read_env_snapshot(proposed_path)
                proposed = self._restart_lifecycle(proposed_path, env_bytes=proposed_bytes, env_sha256=configuration["proposed_sha256"], internal_snapshot=True)
            _require(proposed._env_file_sha256 == configuration["proposed_sha256"], "restart proposed configuration changed")
            return original, proposed, configuration

        original = self
        proposed = self._restart_lifecycle(self.config.restart_env_file) if self.config.restart_env_file is not None else self
        proposed_sha = proposed._env_file_sha256
        if self.config.restart_env_sha256 is not None:
            _require(proposed_sha == self.config.restart_env_sha256, "restart proposed configuration digest is not approved")
        replace_existing = restart is None or restart.get("phase") == "complete"
        recovery_path = self._preserve_restart_config(operation_id, self._env_file_bytes, self._env_file_sha256, role="original", replace_existing=replace_existing)
        proposed_path = None
        if self.config.restart_env_file is not None:
            proposed_path = self._preserve_restart_config(operation_id, proposed._env_file_bytes, proposed_sha, role="proposed", replace_existing=replace_existing)
            proposed = self._restart_lifecycle(proposed_path, env_bytes=proposed._env_file_bytes, env_sha256=proposed_sha, internal_snapshot=True)
        configuration = {"contract": "clashcookies.committed-restart-configuration", "version": 2, "original_sha256": self._env_file_sha256, "proposed_sha256": proposed_sha, "recovery_path": str(recovery_path), "original_path": str(recovery_path), "proposed_path": str(proposed_path) if proposed_path else None, "canonical_path": str(self._env_file) if self._env_file is not None else None, "effective_sha256": None}
        return original, proposed, configuration

    def _configuration_digest(self, contract: RuntimeExecutionContract, *, actual: dict[str, Any] | None = None) -> str:
        build_sha = contract.source_sha or contract.release_id
        expected_env = self._expected_env(contract)
        payload = actual or {"image_id": contract.image_id, "command": list(contract.command), "entrypoint": [], "working_dir": "/app", "network": self.config.network, "port": [("127.0.0.1", str(self.config.host_port))], "readonly_rootfs": True, "restart": "no", "logging": {"driver": IMMUTABLE_LOG_DRIVER, "options": dict(IMMUTABLE_LOG_OPTIONS)}, "env": expected_env, "env_file_sha256": self._env_file_sha256}
        if actual is not None:
            payload = dict(payload)
            payload["env_file_sha256"] = self._env_file_sha256
        return hashlib.sha256(_canonical(payload)).hexdigest()

    def _expected_env(self, contract: RuntimeExecutionContract) -> dict[str, str]:
        values = dict(self._env_values)
        build_sha = contract.source_sha or contract.release_id
        values.update({"BUILD_SHA": build_sha, "CLASHCOOKIES_RUNTIME_IDENTITY_SHA256": contract.release_id, "CLASHCOOKIES_PREPARATION_METADATA_SHA256": contract.preparation_metadata_sha256 or "legacy", "CLASHCOOKIES_ACTIVATION_OPERATION_ID": contract.operation_id, "CLASHCOOKIES_HEALTH_PROVENANCE": self.config.health_provenance})
        return dict(sorted(values.items()))

    def _finalize_contract(self, contract: RuntimeExecutionContract) -> RuntimeExecutionContract:
        return replace(contract, configuration_sha256=self._configuration_digest(contract))

    def _operation(self, operation_id: str) -> dict[str, Any]:
        operation = self.transaction.store.load()["activation_operations"].get(operation_id)
        _require(isinstance(operation, dict), "activation operation is unknown")
        return operation

    def _mark_activation_recovery(self, operation_id: str) -> None:
        current = self._operation(operation_id)
        if current["phase"] in {"incumbent-stop-intent", "incumbent-stop-observed", "migration-intent", "migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified"}:
            self.transaction.advance(operation_id, "recovery-required", assume_locked=True)

    def _candidate_contract(self, operation_id: str, *, expected_image_id: str | None = None) -> RuntimeExecutionContract:
        operation = self._operation(operation_id)
        identity, _, evidence, metadata = self.transaction._read_prepared_candidate_evidence(operation["candidate_release"], operation["preparation_metadata_sha256"])
        preparation._verify_existing_preparation(evidence.preparation_path.parent, identity, operation["candidate_release"], self.transaction.store.root / f"release-{operation['candidate_release']}" / "artifact-service.zip", self.transaction.run_metadata, expected_metadata_sha256=operation["preparation_metadata_sha256"], durable=self.transaction.store.require_durable)
        runtime_root = evidence.preparation_path.parent / "runtime"
        _verify_owned_tree(runtime_root)
        actual_integrity = preparation._integrity(runtime_root)
        _require(actual_integrity == evidence.runtime_integrity, "prepared runtime integrity changed immediately before execution")
        for required in (runtime_root / "dist" / "ClashCookies.js", runtime_root / "node_modules", runtime_root / "prisma" / "schema.prisma"):
            _require(required.exists() and not required.is_symlink(), f"prepared compiled runtime component is missing: {required.name}")
        image = _image_identity(self.docker, identity, expected_id=expected_image_id, timeout=self.config.docker_timeout_seconds)
        return self._finalize_contract(RuntimeExecutionContract(operation_id=operation_id, release_id=operation["candidate_release"], preparation_metadata_sha256=operation["preparation_metadata_sha256"], runtime_root=runtime_root, runtime_integrity=actual_integrity, image=image["image"], image_digest=image["image_digest"], image_id=image["image_id"], platform=image["platform"], configuration_sha256="0" * 64, env_file=self._env_file, source_sha=str(identity["source_sha"])))

    def _migration_inventories(self, operation: dict[str, Any], candidate_root: Path) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
        candidate = migrations.migration_inventory(candidate_root)
        incumbent_release = operation["incumbent_release"] or retention.LEGACY_BASELINE_ID
        if incumbent_release == retention.LEGACY_BASELINE_ID:
            incumbent_root = Path(str(self.transaction.store.legacy_baseline_status()["runtime_path"]))
        else:
            incumbent_root = self.transaction.prepared_root / f"candidate-{incumbent_release}" / "runtime"
        return candidate, migrations.migration_inventory(incumbent_root)

    def _migration_runners(self, contract: RuntimeExecutionContract) -> tuple[Callable[[list[str], str | None, Path, float], subprocess.CompletedProcess[str]], Callable[[str, float], str]]:
        _require(contract.env_file is not None, "migration execution requires the authenticated private runtime environment file")
        return migrations.docker_command_runner(docker_run=self.docker.run, image=contract.image, network=self.config.network, runtime_root=contract.runtime_root, env_file=contract.env_file, operation_id=contract.operation_id)

    def _migration_runtime_binding(self, operation: dict[str, Any], contract: RuntimeExecutionContract) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
        candidate, incumbent = self._migration_inventories(operation, contract.runtime_root)
        migration = operation.get("migration") or {}
        _require(migration.get("candidate_inventory_sha256") == migrations.inventory_digest(candidate), "candidate migration inventory changed after authorization")
        _require(migration.get("incumbent_inventory_sha256") == migrations.inventory_digest(incumbent), "incumbent migration inventory changed after authorization")
        _require(migration.get("candidate_schema_sha256") == migrations.schema_digest(contract.runtime_root), "candidate Prisma schema changed after authorization")
        incumbent_release = operation["incumbent_release"] or retention.LEGACY_BASELINE_ID
        incumbent_root = Path(str(self.transaction.store.legacy_baseline_status()["runtime_path"])) if incumbent_release == retention.LEGACY_BASELINE_ID else self.transaction.prepared_root / f"candidate-{incumbent_release}" / "runtime"
        incumbent_integrity = preparation._integrity(incumbent_root)
        integrity_digest = hashlib.sha256(_canonical(incumbent_integrity)).hexdigest()
        _require(migration.get("incumbent_runtime_integrity_sha256") == integrity_digest, "incumbent runtime integrity changed after authorization")
        if migration.get("required"):
            migrations.validate_candidate_extends_incumbent(incumbent, candidate)
        elif (migration.get("compatibility") or {}).get("contract") == migrations.RAID_CATALOG_COMPATIBILITY:
            _require(migration.get("candidate_schema_sha256") == migration.get("incumbent_schema_sha256"), "historical Raid activation schema binding is inconsistent")
            migrations.validate_raid_inventory_transition_static(incumbent=incumbent, candidate=candidate, incumbent_schema_sha256=migration["incumbent_schema_sha256"], candidate_schema_sha256=migration["candidate_schema_sha256"])
        else:
            _require(candidate == incumbent and migration.get("incumbent_schema_sha256") == migrations.schema_digest(incumbent_root), "code-only activation contains schema or migration drift")
        return candidate, incumbent

    def _inspect_migration_state(self, operation: dict[str, Any], contract: RuntimeExecutionContract) -> migrations.DatabaseMigrationState:
        _, inspector = self._migration_runners(contract)
        return migrations.inspect_database(contract.runtime_root, contract.env_file, timeout_seconds=min(self.config.migration_timeout_seconds, 30.0), inspector=inspector)

    def _assert_migration_database_compatibility(self, operation: dict[str, Any], contract: RuntimeExecutionContract, *, expected: str) -> migrations.DatabaseMigrationState:
        candidate, incumbent = self._migration_runtime_binding(operation, contract)
        observed = self._inspect_migration_state(operation, contract)
        migration = operation.get("migration") or {}
        _require(migration.get("database_identity_sha256") == observed.identity_sha256, "database destination or effective schema identity changed")
        if (migration.get("compatibility") or {}).get("contract") == migrations.RAID_CATALOG_COMPATIBILITY:
            admission = migrations.validate_raid_inventory_transition(applied=list(observed.applied), incumbent=incumbent, candidate=candidate, incumbent_schema_sha256=migration["incumbent_schema_sha256"], candidate_schema_sha256=migration["candidate_schema_sha256"], compatibility=observed.compatibility)
            _require(migration.get("compatibility") == admission, "historical Raid admission evidence changed after authorization")
        elif expected == "incumbent":
            migrations.validate_exact_history(list(observed.applied), incumbent, compatibility=observed.compatibility)
        elif expected == "candidate":
            migrations.validate_exact_history(list(observed.applied), candidate, compatibility=observed.compatibility)
        else:
            _fail("migration compatibility expectation is invalid")
        return observed

    def _legacy_contract(self, operation_id: str) -> RuntimeExecutionContract:
        operation = self._operation(operation_id)
        baseline = self.transaction.store.legacy_baseline_status()
        _require(baseline.get("status") == "preserved-verified" and baseline.get("authenticated") is False, "preserved unauthenticated legacy baseline is unavailable")
        runtime_root = Path(str(baseline["runtime_path"]))
        _verify_owned_tree(runtime_root)
        integrity = preparation._integrity(runtime_root, maximum_bytes=preparation.MAX_LEGACY_BYTES, maximum_entries=preparation.MAX_LEGACY_ENTRIES)
        _require(integrity == baseline["integrity"], "preserved legacy runtime integrity changed")
        image_observation = preparation._verify_legacy_image_available(baseline["identity"])
        source_sha = (baseline.get("identity") or {}).get("source_sha")
        return self._finalize_contract(RuntimeExecutionContract(operation_id=operation_id, release_id=retention.LEGACY_BASELINE_ID, preparation_metadata_sha256=None, runtime_root=runtime_root, runtime_integrity=integrity, image=str(image_observation["image"]), image_digest=str(image_observation["digest"]), image_id=str(image_observation["image_id"]), platform=str(image_observation["platform"]), configuration_sha256="0" * 64, env_file=self._env_file, source_sha=source_sha if isinstance(source_sha, str) else None))

    def _run_arguments(self, contract: RuntimeExecutionContract) -> list[str]:
        build_sha = contract.source_sha or contract.release_id
        arguments = ["run", "--detach", "--pull=never", "--platform", contract.platform, "--name", self.config.container_name, "--restart", "no", "--init", "--read-only", "--log-driver", IMMUTABLE_LOG_DRIVER, "--log-opt", f"max-size={IMMUTABLE_LOG_OPTIONS['max-size']}", "--log-opt", f"max-file={IMMUTABLE_LOG_OPTIONS['max-file']}", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m", "--network", self.config.network, "--label", "com.clashcookies.runtime=immutable", "--label", f"com.clashcookies.activation-operation={contract.operation_id}", "--label", f"com.clashcookies.release={contract.release_id}", "--label", f"com.clashcookies.preparation={contract.preparation_metadata_sha256 or 'legacy'}", "--label", f"com.clashcookies.source-sha={build_sha}", "--publish", f"127.0.0.1:{self.config.host_port}:8080", "--env", f"BUILD_SHA={build_sha}", "--env", f"CLASHCOOKIES_RUNTIME_IDENTITY_SHA256={contract.release_id}", "--env", f"CLASHCOOKIES_PREPARATION_METADATA_SHA256={contract.preparation_metadata_sha256 or 'legacy'}", "--env", f"CLASHCOOKIES_ACTIVATION_OPERATION_ID={contract.operation_id}", "--env", f"CLASHCOOKIES_HEALTH_PROVENANCE={self.config.health_provenance}"]
        if contract.env_file is not None:
            arguments.extend(["--env-file", str(contract.env_file)])
        arguments.extend(["--workdir", "/app", "--volume", f"{contract.runtime_root}:/app:ro", "--entrypoint", "", contract.image, *contract.command])
        return arguments

    def _mounts(self, inspected: dict[str, Any]) -> list[dict[str, Any]]:
        mounts = inspected.get("Mounts")
        _require(isinstance(mounts, list), "container mount inventory is unavailable")
        result: list[dict[str, Any]] = []
        for mount in mounts:
            _require(isinstance(mount, dict) and isinstance(mount.get("Destination"), str), "container mount evidence is malformed")
            destination = mount["Destination"]
            _require(destination in {"/app", "/tmp", "/etc/hosts", "/etc/hostname", "/etc/resolv.conf"}, "container has an unauthorized mount")
            if destination == "/app":
                _require(mount.get("Type") == "bind" and mount.get("RW") is False, "runtime artifact mount is not read-only")
            result.append({key: mount.get(key) for key in ("Type", "Source", "Destination", "RW", "Name") if key in mount})
        app_mounts = [item for item in result if item.get("Destination") == "/app"]
        _require(len(app_mounts) == 1, "runtime artifact mount is missing or ambiguous")
        return sorted(result, key=lambda item: str(item.get("Destination")))

    def _inspect_exact(self, container_id: str, contract: RuntimeExecutionContract, *, require_running: bool) -> tuple[dict[str, Any], dict[str, Any]]:
        inspected = self.docker.inspect_container(container_id, timeout=self.config.docker_timeout_seconds)
        _require(inspected.get("Id") == container_id or str(inspected.get("Id", "")).startswith(container_id), "container identity is not exact")
        _require(inspected.get("Image") == contract.image_id, "container image ID is not the approved local image")
        state = inspected.get("State")
        _require(isinstance(state, dict), "container state is unavailable")
        if require_running:
            _require(state.get("Running") is True and state.get("Restarting") is not True, "candidate container is not running")
        config = inspected.get("Config")
        _require(isinstance(config, dict), "container configuration is unavailable")
        labels = config.get("Labels") or inspected.get("Config", {}).get("Labels") or {}
        _require(isinstance(labels, dict) and labels.get("com.clashcookies.runtime") == "immutable" and labels.get("com.clashcookies.activation-operation") == contract.operation_id and labels.get("com.clashcookies.release") == contract.release_id, "container labels are not the exact lifecycle binding")
        build_sha = contract.source_sha or contract.release_id
        _require(labels.get("com.clashcookies.source-sha") == build_sha, "container source identity label is not exact")
        _require(list(config.get("Cmd") or []) == list(contract.command) and not (config.get("Entrypoint") or []), "container command is not the migration-independent compiled entry point")
        _require(config.get("WorkingDir") == "/app", "container working directory is not exact")
        host_config = inspected.get("HostConfig") or {}
        _require(host_config.get("ReadonlyRootfs") is True, "container root filesystem is not read-only")
        log_config = host_config.get("LogConfig") or {}
        log_options = log_config.get("Config") or {}
        _require(log_config.get("Type") == IMMUTABLE_LOG_DRIVER and all(str(log_options.get(key)) == value for key, value in IMMUTABLE_LOG_OPTIONS.items()), "container log rotation is not the bounded immutable policy")
        restart_name = str((host_config.get("RestartPolicy") or {}).get("Name", ""))
        _require(restart_name in {"", "no"}, "candidate automatic restart policy is not disabled")
        network_mode = str(host_config.get("NetworkMode", ""))
        networks = ((inspected.get("NetworkSettings") or {}).get("Networks") or {})
        _require(self.config.network in networks or network_mode == self.config.network or (self.config.network == "bridge" and network_mode == "default"), "container network is not exact")
        port_bindings = host_config.get("PortBindings") or {}
        bound = port_bindings.get("8080/tcp") or []
        _require(any(str(item.get("HostPort")) == str(self.config.host_port) and str(item.get("HostIp", "127.0.0.1")) in {"127.0.0.1", ""} for item in bound if isinstance(item, dict)), "container host port binding is not exact")
        env = {}
        for item in config.get("Env") or []:
            if isinstance(item, str) and "=" in item:
                key, value = item.split("=", 1)
                env[key] = value
        expected_env = self._expected_env(contract)
        _require(all(env.get(key) == value for key, value in expected_env.items()), "container runtime environment is substituted")
        mounts = self._mounts(inspected)
        app_mount = next(item for item in mounts if item.get("Destination") == "/app")
        _require(Path(str(app_mount.get("Source"))).resolve() == contract.runtime_root.resolve(), "container runtime mount source is substituted")
        actual_config = {"image_id": inspected.get("Image"), "command": list(config.get("Cmd") or []), "entrypoint": list(config.get("Entrypoint") or []), "working_dir": config.get("WorkingDir"), "network": self.config.network if network_mode == "default" and self.config.network == "bridge" else network_mode, "port": sorted((str(item.get("HostIp", "127.0.0.1")), str(item.get("HostPort"))) for item in bound if isinstance(item, dict)), "readonly_rootfs": host_config.get("ReadonlyRootfs"), "restart": restart_name, "logging": {"driver": log_config.get("Type"), "options": {key: str(log_options.get(key)) for key in IMMUTABLE_LOG_OPTIONS}}, "env": {key: env.get(key) for key in expected_env}}
        actual_configuration_sha256 = self._configuration_digest(contract, actual=actual_config)
        _require(actual_configuration_sha256 == contract.configuration_sha256, "container configuration digest is not bound to actual inspected configuration")
        pid = int(state.get("Pid", 0))
        started_at = state.get("StartedAt")
        _require(isinstance(started_at, str) and started_at, "container process incarnation is unavailable")
        return inspected, {"container_id": str(inspected.get("Id")), "image_id": contract.image_id, "process_incarnation": {"pid": pid, "started_at": started_at}, "mounts": mounts, "configuration_sha256": actual_configuration_sha256}

    def _evidence(self, phase: str, subject: str, subject_release: str, contract: RuntimeExecutionContract, container: dict[str, Any], *, health: dict[str, Any]) -> dict[str, Any]:
        _require(subject in {"candidate", "rollback-target"} and isinstance(subject_release, str), "runtime evidence subject is invalid")
        return {"contract": "clashcookies.immutable-runtime-observation", "version": 1, "operation_id": contract.operation_id, "phase": phase, "candidate_release": self._operation(contract.operation_id)["candidate_release"], "subject": subject, "subject_release": subject_release, "preparation_metadata_sha256": self._operation(contract.operation_id)["preparation_metadata_sha256"], "target_preparation_metadata_sha256": contract.preparation_metadata_sha256 if subject == "rollback-target" else None, "runtime_integrity": contract.runtime_integrity, "container_id": container["container_id"], "image_id": container["image_id"], "image_digest": contract.image_digest, "platform": contract.platform, "process_incarnation": container["process_incarnation"], "mounts": container["mounts"], "configuration_sha256": container["configuration_sha256"], "health": health, "observed_at": _now()}

    def _health(self, contract: RuntimeExecutionContract, expected_container: dict[str, Any]) -> dict[str, Any]:
        url = f"http://{self.config.health_host}:{self.config.host_port}{self.config.health_path}"
        deadline = time.monotonic() + self.config.health_timeout_seconds
        last_error: Exception | None = None
        raw = b""
        status = 0
        payload: Any = None
        while time.monotonic() < deadline:
            request = Request(url, method="GET", headers={"Accept": "application/json"})
            try:
                with urlopen(request, timeout=min(2.0, max(0.1, deadline - time.monotonic()))) as response:
                    raw = response.read(MAX_HEALTH_BYTES + 1)
                    status = response.status
                    response_url = response.geturl() if hasattr(response, "geturl") else url
                    _require(response_url == url, "health endpoint redirected")
                _require(len(raw) <= MAX_HEALTH_BYTES, "runtime health response exceeded its bound")
                payload = json.loads(raw.decode("utf-8"))
                if status == 200 and isinstance(payload, dict) and payload.get("status") == "ok":
                    break
                last_error = LifecycleError("runtime reported not-ready")
            except (HTTPError, URLError, TimeoutError, OSError, UnicodeDecodeError, json.JSONDecodeError, LifecycleError) as error:
                last_error = error
            time.sleep(min(self.config.poll_interval_seconds, max(0.0, deadline - time.monotonic())))
        _require(status == 200 and isinstance(payload, dict) and payload.get("status") == "ok" and payload.get("service") == "clashcookies", f"runtime health is not fresh and healthy: {last_error}")
        runtime = payload.get("runtime")
        expected_preparation = contract.preparation_metadata_sha256 or "legacy"
        _require(isinstance(runtime, dict) and runtime.get("runtime_identity_sha256") == contract.release_id and runtime.get("preparation_metadata_sha256") == expected_preparation and runtime.get("operation_id") == contract.operation_id, "health response is not bound to the exact runtime operation")
        _require(runtime.get("provenance") == self.config.health_provenance, "health provenance is not identity-bound")
        if self.config.health_provenance == "application":
            checks = payload.get("checks")
            _require(isinstance(checks, dict) and checks.get("database") == "ok" and checks.get("discord") == "ok", "runtime health is not application-ready")
        timestamp = payload.get("timestamp")
        _require(isinstance(timestamp, str) and timestamp, "health response freshness is missing")
        try:
            observed_at = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        except ValueError:
            _fail("health response timestamp is malformed")
        age_seconds = (datetime.now(timezone.utc) - observed_at).total_seconds()
        _require(-2 <= age_seconds <= self.config.health_timeout_seconds + 5, "health response is stale or from the future")
        started_at = (expected_container.get("State") or {}).get("StartedAt")
        if isinstance(started_at, str) and started_at:
            try:
                process_started = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
            except ValueError:
                _fail("container process incarnation timestamp is malformed")
            _require(observed_at >= process_started, "health response predates the inspected process incarnation")
        expected_id = expected_container.get("Id") or expected_container.get("container_id")
        _require(isinstance(expected_id, str) and expected_id, "health check lacks an expected container identity")
        observed_container_id = runtime.get("container_id")
        hostname = ((expected_container.get("Config") or {}).get("Hostname"))
        _require(isinstance(observed_container_id, str) and len(observed_container_id) >= 12 and observed_container_id and ((isinstance(hostname, str) and hostname == observed_container_id) or expected_id.startswith(observed_container_id) or observed_container_id.startswith(expected_id)), "health response is not from the inspected container")
        build_sha = contract.source_sha
        if build_sha is not None:
            _require((self.config.health_provenance == "application" and runtime.get("build_sha") == build_sha) or (self.config.health_provenance == "fixture" and runtime.get("build_sha") in {None, ""}), "health BUILD_SHA is not the source commit identity")
        return {"provenance": runtime.get("provenance"), "status": "healthy", "http_status": status, "response_sha256": hashlib.sha256(raw).hexdigest(), "runtime": {"runtime_identity_sha256": runtime.get("runtime_identity_sha256"), "preparation_metadata_sha256": runtime.get("preparation_metadata_sha256"), "operation_id": runtime.get("operation_id"), "provenance": runtime.get("provenance"), "build_sha": runtime.get("build_sha"), "container_id": observed_container_id, "timestamp": timestamp}, "checked_at": _now()}

    def _active_containers(self) -> list[dict[str, Any]]:
        containers: list[dict[str, Any]] = []
        for container_id in self.docker.container_ids(timeout=self.config.docker_timeout_seconds):
            try:
                inspected = self.docker.inspect_container(container_id, timeout=self.config.docker_timeout_seconds)
            except LifecycleError:
                _fail("container inventory changed during singleton inspection")
            state = inspected.get("State") or {}
            config = inspected.get("Config") or {}
            labels = config.get("Labels") or {}
            ports = ((inspected.get("NetworkSettings") or {}).get("Ports") or {})
            host_bindings = ((inspected.get("HostConfig") or {}).get("PortBindings") or {})
            has_target_port = any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in ports.values()) or any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in host_bindings.values())
            if self._is_application_runtime(inspected, has_target_port=has_target_port):
                containers.append(inspected)
        return containers

    @staticmethod
    def _application_command(inspected: dict[str, Any]) -> str:
        config = inspected.get("Config") or {}
        command = [*(config.get("Entrypoint") or []), *(config.get("Cmd") or [])]
        return " ".join(str(value) for value in command).lower()

    def _is_verified_legacy_custody_anchor(self, inspected: dict[str, Any], *, has_target_port: bool) -> bool:
        """Exclude only the exact inert image-custody anchor from app conflicts."""
        store = getattr(self.transaction, "store", None)
        baseline_status = getattr(store, "legacy_baseline_status", None)
        if not callable(baseline_status):
            return False
        try:
            baseline = baseline_status()
        except Exception:
            return False
        identity = baseline.get("identity") if isinstance(baseline, dict) else None
        observation = identity.get("image_observation") if isinstance(identity, dict) else None
        if not isinstance(observation, dict):
            return False
        expected_id = observation.get("protected_container_id")
        expected_name = observation.get("protected_container_name")
        expected_image = observation.get("protected_image_ref")
        expected_image_id = observation.get("image_id")
        config = inspected.get("Config") or {}
        labels = config.get("Labels") or {}
        state = inspected.get("State") or {}
        restart_policy = ((inspected.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name", "")
        name = str(inspected.get("Name", "")).lstrip("/")
        if not bool(
            isinstance(expected_id, str) and expected_id != ""
            and isinstance(expected_name, str) and expected_name != ""
            and isinstance(expected_image, str) and expected_image != ""
            and isinstance(expected_image_id, str) and expected_image_id != ""
            and str(inspected.get("Id", "")) == expected_id
            and name == expected_name
            and config.get("Image") == expected_image
            and inspected.get("Image") == expected_image_id
            and labels == {}
            and not has_target_port
            and state.get("Running") is not True
            and state.get("Restarting") is not True
            and state.get("Status") in {"created", "exited"}
            and restart_policy in {"", "no"}
            and (config.get("Cmd") or []) == ["true"]
        ):
            return False

        # The custody container inherits the pinned image entrypoint.  Verify
        # that inherited contract against the exact protected image instead of
        # assuming that the command string alone proves inert custody.
        try:
            image = self.docker.inspect_image(expected_image, platform=None, timeout=self.config.docker_timeout_seconds)
        except LifecycleError:
            return False
        image_config = image.get("Config") or {}
        return image.get("Id") == expected_image_id and image_config.get("Entrypoint") == config.get("Entrypoint")

    def _is_application_runtime(self, inspected: dict[str, Any], *, has_target_port: bool | None = None) -> bool:
        """Identify app occupants without treating shared-host services as runtimes."""
        config = inspected.get("Config") or {}
        labels = config.get("Labels") or {}
        name = str(inspected.get("Name", "")).lstrip("/")
        if has_target_port is None:
            ports = ((inspected.get("NetworkSettings") or {}).get("Ports") or {})
            host_bindings = ((inspected.get("HostConfig") or {}).get("PortBindings") or {})
            has_target_port = any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in ports.values()) or any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in host_bindings.values())
        if self._is_verified_legacy_custody_anchor(inspected, has_target_port=has_target_port):
            return False
        owned = labels.get("com.clashcookies.runtime") in {"active", "immutable", "legacy"}
        identity_bound = all(labels.get(key) for key in ("com.clashcookies.runtime", "com.clashcookies.release")) or all(labels.get(key) for key in ("com.clashcookies.runtime", "com.clashcookies.activation-operation"))
        image = str(config.get("Image", inspected.get("Image", ""))).lower()
        command = self._application_command(inspected)
        startup_evidence = any(token in command for token in ("clashcookies.js", "container-start.sh", "start:runtime", "npm run start", "yarn start"))
        return bool(name == self.config.container_name or has_target_port or owned or identity_bound or "clashcookies" in image or startup_evidence)

    def _assert_singleton(self, *, exact_id: str | None = None) -> None:
        """Reject every active or identity-conflicting occupant before commit."""
        matches: list[dict[str, Any]] = []
        for container_id in self.docker.container_ids(timeout=self.config.docker_timeout_seconds):
            try:
                inspected = self.docker.inspect_container(container_id, timeout=self.config.docker_timeout_seconds)
            except LifecycleError:
                _fail("container inventory changed during singleton inspection")
            state = inspected.get("State") or {}
            config = inspected.get("Config") or {}
            labels = config.get("Labels") or {}
            ports = ((inspected.get("NetworkSettings") or {}).get("Ports") or {})
            host_bindings = ((inspected.get("HostConfig") or {}).get("PortBindings") or {})
            has_target_port = any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in ports.values()) or any(isinstance(values, list) and any(str(item.get("HostPort")) == str(self.config.host_port) for item in values if isinstance(item, dict)) for values in host_bindings.values())
            # Stopped and restarting application containers remain relevant.
            # An unrelated database/observability service on a shared host is
            # not an application occupant merely because it has a restart
            # policy.  Same-name and same-port occupants remain fail-closed
            # regardless of labels or command evidence.
            relevant = self._is_application_runtime(inspected, has_target_port=has_target_port)
            if relevant:
                matches.append(inspected)
        if exact_id is not None:
            _require(len(matches) == 1 and str(matches[0].get("Id", "")).startswith(exact_id), "runtime singleton or exact identity is ambiguous")
        else:
            _require(not matches, "runtime singleton is not empty before start")

    def _expected_incumbent_id(self, operation: dict[str, Any]) -> str | None:
        release = operation["incumbent_release"] or retention.LEGACY_BASELINE_ID
        if release == retention.LEGACY_BASELINE_ID:
            baseline = self.transaction.store.legacy_baseline_status()
            observation = (baseline.get("identity") or {}).get("container_observation") or {}
            value = observation.get("container_id")
        else:
            value = None
            state = self.transaction.store.load()
            candidates = []
            for item in state["activation_operations"].values():
                if item.get("phase") == "successful-activation" and item.get("candidate_release") == release:
                    evidence = (item.get("observations") or {}).get("candidate-health-verified", {}).get("evidence", {})
                    candidates.append((item.get("updated_at", ""), evidence.get("container_id")))
                if item.get("phase") == "successful-rollback" and item.get("rollback_target") == release:
                    evidence = (item.get("observations") or {}).get("rollback-observed", {}).get("evidence", {})
                    candidates.append((item.get("updated_at", ""), evidence.get("container_id")))
            if candidates:
                value = sorted(candidates, key=lambda item: item[0])[-1][1]
        if value is None and release == retention.LEGACY_BASELINE_ID:
            # A first activation may legitimately have no running legacy
            # container.  The singleton preflight below still proves that no
            # relevant runtime is active before the candidate is started.
            return None
        _require(isinstance(value, str) and value, "exact incumbent container identity is not durably known")
        return value

    def _stop_exact(self, container_id: str, *, expected_release: str, expected_image_id: str | None = None) -> dict[str, Any]:
        candidates = self._active_containers()
        exact = [item for item in candidates if str(item.get("Id", "")).startswith(container_id)]
        _require(len(exact) == 1, "active incumbent is missing, multiple, or unknown")
        self._assert_singleton(exact_id=str(exact[0].get("Id")))
        inspected = exact[0]
        labels = ((inspected.get("Config") or {}).get("Labels") or {})
        _require(labels.get("com.clashcookies.runtime") == "immutable" or expected_release == retention.LEGACY_BASELINE_ID, "incumbent is not an owned immutable runtime")
        if expected_release != retention.LEGACY_BASELINE_ID:
            _require(labels.get("com.clashcookies.release") == expected_release, "incumbent release identity conflicts with the pointer")
        if expected_image_id is not None:
            _require(str(inspected.get("Image")) == expected_image_id, "incumbent image identity conflicts with retained evidence")
        restart_policy = str(((inspected.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name", ""))
        if restart_policy not in {"", "no"}:
            result = self.docker.run(["container", "update", "--restart", "no", container_id], timeout=self.config.docker_timeout_seconds)
            _require(result.returncode == 0, "incumbent automatic resurrection could not be disabled")
        state = inspected.get("State") or {}
        if state.get("Running") is True or state.get("Restarting") is True:
            try:
                result = self.docker.stop(container_id, max(1, int(self.config.stop_timeout_seconds)), timeout=self.config.stop_timeout_seconds + self.config.docker_timeout_seconds)
            except LifecycleError:
                result = None
            if result is not None and result.returncode != 0:
                # A non-zero Docker result is recoverable only when a fresh
                # inspection proves the exact container is absent from active state.
                pass
            refreshed = self.docker.inspect_container(container_id, timeout=self.config.docker_timeout_seconds)
            refreshed_state = refreshed.get("State") or {}
            _require(refreshed_state.get("Running") is not True and refreshed_state.get("Restarting") is not True, "incumbent stop outcome is ambiguous")
        refreshed = self.docker.inspect_container(container_id, timeout=self.config.docker_timeout_seconds)
        refreshed_state = refreshed.get("State") or {}
        _require(refreshed_state.get("Running") is not True and refreshed_state.get("Restarting") is not True, "incumbent remains active after bounded stop")
        removed = self.docker.run(["container", "rm", str(refreshed.get("Id"))], timeout=self.config.docker_timeout_seconds)
        _require(removed.returncode == 0, "exact stopped incumbent could not be contained")
        _require(not any(str(item).startswith(str(refreshed.get("Id"))) for item in self.docker.container_ids(timeout=self.config.docker_timeout_seconds)), "exact incumbent remains after containment")
        actual_configuration = {"image_id": refreshed.get("Image"), "network": self.config.network, "host_port": self.config.host_port, "restart": str(((refreshed.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name", "")), "labels": ((refreshed.get("Config") or {}).get("Labels") or {})}
        return {"container_id": str(refreshed.get("Id")), "image_id": str(refreshed.get("Image")), "process_incarnation": {"pid": int(refreshed_state.get("Pid", 0)), "started_at": str(refreshed_state.get("StartedAt", ""))}, "mounts": [], "configuration_sha256": hashlib.sha256(_canonical(actual_configuration)).hexdigest()}

    def _run_candidate(self, operation_id: str, contract: RuntimeExecutionContract) -> tuple[str, dict[str, Any]]:
        existing = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
        if existing:
            _require(len(existing) == 1, "candidate container name has multiple occupants")
            try:
                inspected, evidence = self._inspect_exact(existing[0], contract, require_running=False)
            except LifecycleError:
                _fail("candidate container name is occupied by an unknown container")
            self._assert_singleton(exact_id=str(inspected["Id"]))
            if (inspected.get("State") or {}).get("Running") is not True:
                started = self.docker.run(["container", "start", str(inspected["Id"])], timeout=self.config.docker_timeout_seconds)
                _require(started.returncode == 0, "exact interrupted candidate could not be started")
                inspected, evidence = self._inspect_exact(str(inspected["Id"]), contract, require_running=True)
            self._assert_singleton(exact_id=str(inspected["Id"]))
            return str(inspected["Id"]), evidence
        self._assert_singleton()
        try:
            result = self.docker.run(self._run_arguments(contract), timeout=self.config.docker_timeout_seconds)
        except LifecycleError as error:
            possible = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
            _require(len(possible) == 1, f"candidate start outcome is ambiguous and no safe adoption is possible: {error}")
            try:
                inspected, evidence = self._inspect_exact(possible[0], contract, require_running=False)
            except LifecycleError:
                _fail(f"candidate start outcome is ambiguous and the partial container is not exact: {error}")
            self._assert_singleton(exact_id=str(inspected["Id"]))
            if (inspected.get("State") or {}).get("Running") is not True:
                started = self.docker.run(["container", "start", str(inspected["Id"])], timeout=self.config.docker_timeout_seconds)
                _require(started.returncode == 0, "exact partial candidate could not be reconciled")
                inspected, evidence = self._inspect_exact(str(inspected["Id"]), contract, require_running=True)
            self._assert_singleton(exact_id=str(inspected["Id"]))
            return str(inspected["Id"]), evidence
        container_id = result.stdout.strip() if result.returncode == 0 else ""
        if not container_id:
            possible = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
            _require(len(possible) == 1, "candidate start outcome is ambiguous and no safe adoption is possible")
            container_id = possible[0]
        inspected, evidence = self._inspect_exact(container_id, contract, require_running=True)
        self._assert_singleton(exact_id=str(inspected["Id"]))
        return str(inspected["Id"]), evidence

    def activate(self, operation_id: str, *, activation_envelope: dict[str, Any] | None = None) -> dict[str, Any]:
        """Run a forward activation already bound by ActivationTransaction.begin()."""
        operation = self._operation(operation_id)
        if operation["phase"] in {"validated-intent", "authorization-consumption-pending"}:
            _require(activation_envelope is not None, "forward activation authorization is required")
            if operation["phase"] == "validated-intent":
                self.transaction.consume(operation_id, activation_envelope)
            else:
                self.transaction.reconcile(operation_id, activation_envelope)
            operation = self._operation(operation_id)
        with self.transaction.lifecycle_lock():
            operation = self._operation(operation_id)
            _require(operation.get("execution_mode") == "operational", "isolated transaction evidence cannot drive operational lifecycle")
            recovery_migration = False
            if operation["phase"] == "recovery-required" and operation.get("rollback_authorization_record_sha256") is None:
                resume_phase = operation.get("intent", {}).get("recovery_phase")
                _require(isinstance(resume_phase, str), "forward recovery lacks an exact durable resume phase")
                recovery_migration = resume_phase in {"migration-intent", "incumbent-stop-observed", "migration-observed"}
                if resume_phase in retention.ACTIVATION_OBSERVED_PHASES:
                    self.transaction.resume_recovery(operation_id, resume_phase, assume_locked=True)
                else:
                    self.transaction.advance(operation_id, resume_phase, assume_locked=True)
                operation = self._operation(operation_id)
            _require(operation["phase"] in {"authorization-consumed", "migration-intent", "incumbent-stop-intent", "incumbent-stop-observed", "migration-observed", "candidate-start-intent", "candidate-start-observed", "candidate-health-verified"}, "activation is not at a resumable lifecycle phase")
            # This is the hard admission boundary: prepared material, image
            # identity, and owned runtime integrity are all proven before any
            # Docker stop/update/run/remove command is allowed.
            contract = self._candidate_contract(operation_id)
            rollback_target = operation["rollback_target"] or retention.LEGACY_BASELINE_ID
            if rollback_target == retention.LEGACY_BASELINE_ID:
                self._legacy_contract(operation_id)
            else:
                self._authenticated_target_contract(operation_id, rollback_target)
            if operation["phase"] == "authorization-consumed":
                next_phase = "migration-intent" if (operation.get("migration") or {}).get("required") else "incumbent-stop-intent"
                self.transaction.advance(operation_id, next_phase, assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] == "migration-intent":
                self.transaction.advance(operation_id, "incumbent-stop-intent", assume_locked=True)
                operation = self._operation(operation_id)
            incumbent_release = operation["incumbent_release"] or retention.LEGACY_BASELINE_ID
            incumbent_id = self._expected_incumbent_id(operation)
            if operation["phase"] == "incumbent-stop-intent":
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="incumbent-stop-intent", assume_locked=True)
                if (operation.get("migration") or {}).get("database_identity_sha256") is not None:
                    contract = self._candidate_contract(operation_id, expected_image_id=contract.image_id)
                    self._assert_migration_database_compatibility(operation, contract, expected="incumbent")
                if incumbent_id is None:
                    self._assert_singleton()
                    stopped = {"container_id": "none", "image_id": "none", "process_incarnation": {"pid": 0, "started_at": _now()}, "configuration_sha256": "0" * 64}
                else:
                    try:
                        known = self.docker.container_ids(timeout=self.config.docker_timeout_seconds)
                        if any(str(item).startswith(incumbent_id) for item in known):
                            expected_incumbent_image = None
                            if incumbent_release == retention.LEGACY_BASELINE_ID:
                                baseline_identity = self.transaction.store.legacy_baseline_status().get("identity") or {}
                                expected_incumbent_image = (baseline_identity.get("container_observation") or {}).get("image_id") or (baseline_identity.get("image_observation") or {}).get("image_id")
                            else:
                                for prior in self.transaction.store.load()["activation_operations"].values():
                                    if prior.get("candidate_release") == incumbent_release and prior.get("phase") == "successful-activation":
                                        expected_incumbent_image = ((prior.get("observations") or {}).get("candidate-health-verified", {}).get("evidence", {}) or {}).get("image_id")
                            stopped = self._stop_exact(incumbent_id, expected_release=incumbent_release, expected_image_id=expected_incumbent_image)
                        else:
                            # A crash may have occurred after exact incumbent
                            # removal but before the observed phase was durable.
                            self._assert_singleton()
                            prior = (operation.get("observations") or {}).get("incumbent-stop-observed", {}).get("evidence", {})
                            stopped = {"container_id": incumbent_id, "image_id": str(prior.get("image_id") or "none"), "process_incarnation": prior.get("process_incarnation") or {"pid": 0, "started_at": _now()}, "configuration_sha256": str(prior.get("configuration_sha256") or "0" * 64)}
                    except Exception:
                        self._mark_activation_recovery(operation_id)
                        raise
                incumbent_evidence = {}
                if incumbent_release == retention.LEGACY_BASELINE_ID:
                    baseline = self.transaction.store.legacy_baseline_status()
                    incumbent_evidence = (baseline.get("identity") or {}).get("container_observation") or {}
                    incumbent_integrity = baseline.get("integrity")
                    incumbent_digest = (baseline.get("identity") or {}).get("image_digest") or "none"
                else:
                    for prior in self.transaction.store.load()["activation_operations"].values():
                        if prior.get("candidate_release") == incumbent_release and prior.get("phase") == "successful-activation":
                            incumbent_evidence = (prior.get("observations") or {}).get("candidate-health-verified", {}).get("evidence", {})
                    incumbent_integrity = incumbent_evidence.get("runtime_integrity")
                    incumbent_digest = incumbent_evidence.get("image_digest")
                _require(isinstance(incumbent_integrity, dict) and set(incumbent_integrity) == {"tree_sha256", "bytes", "entries"}, "incumbent runtime integrity evidence is unavailable")
                _require(isinstance(incumbent_digest, str) and (incumbent_digest.startswith("sha256:") or incumbent_digest == "none"), "incumbent image digest evidence is unavailable")
                evidence = {"contract": "clashcookies.immutable-runtime-observation", "version": 1, "operation_id": operation_id, "phase": "incumbent-stop-observed", "candidate_release": operation["candidate_release"], "subject": "incumbent", "subject_release": incumbent_release, "preparation_metadata_sha256": operation["preparation_metadata_sha256"], "target_preparation_metadata_sha256": None, "runtime_integrity": incumbent_integrity, "container_id": stopped["container_id"], "image_id": stopped["image_id"], "image_digest": incumbent_digest, "platform": "linux/amd64", "process_incarnation": stopped["process_incarnation"], "mounts": [], "configuration_sha256": stopped["configuration_sha256"], "health": {"provenance": "docker-inspection", "status": "stopped"}, "observed_at": _now()}
                self.transaction.observe_runtime(operation_id, phase="incumbent-stop-observed", outcome="stopped", evidence=evidence, ticket=self.transaction._issue_runtime_observation_ticket(operation_id, "incumbent-stop-observed", evidence, "stopped"), assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] == "incumbent-stop-observed" and not (operation.get("migration") or {}).get("required"):
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="incumbent-stop-observed", assume_locked=True)
                contract = self._candidate_contract(operation_id, expected_image_id=contract.image_id)
                if (operation.get("migration") or {}).get("database_identity_sha256") is not None:
                    self._assert_migration_database_compatibility(operation, contract, expected="candidate")
                self.transaction.advance(operation_id, "candidate-start-intent", assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] == "incumbent-stop-observed" and (operation.get("migration") or {}).get("required"):
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="incumbent-stop-observed", assume_locked=True)
                try:
                    contract = self._candidate_contract(operation_id, expected_image_id=contract.image_id)
                    self._assert_singleton()
                    candidate_inventory, incumbent_inventory = self._migration_inventories(operation, contract.runtime_root)
                    self._migration_runtime_binding(operation, contract)
                    command_runner, inspector = self._migration_runners(contract)
                    before = migrations.inspect_database(contract.runtime_root, contract.env_file, timeout_seconds=min(self.config.migration_timeout_seconds, 30.0), inspector=inspector)
                    _require(before.identity_sha256 == operation["migration"]["database_identity_sha256"], "database destination or effective schema identity changed before migration")
                    status = migrations.validate_candidate_history(list(before.applied), candidate_inventory, compatibility=before.compatibility, completed_baseline=incumbent_inventory)
                    if status == "complete":
                        result = {"status": "already-applied", "tool": "retained-prisma", "compatibility": migrations.HISTORICAL_PK_REPAIR}
                        outcome = "already-applied"
                    else:
                        if status == "incumbent-complete":
                            migrations.validate_exact_history(list(before.applied), incumbent_inventory, compatibility=before.compatibility)
                        else:
                            migrations.validate_applied_history(list(before.applied), incumbent_inventory, compatibility=before.compatibility)
                        result = migrations.execute_migrations(contract.runtime_root, contract.env_file, timeout_seconds=self.config.migration_timeout_seconds, command_runner=command_runner, inspector=inspector, completed_baseline=incumbent_inventory)
                        outcome = "applied"
                except Exception:
                    self._mark_activation_recovery(operation_id)
                    raise
                observed = self._inspect_migration_state(operation, contract)
                _require(observed.identity_sha256 == operation["migration"]["database_identity_sha256"], "database destination or effective schema identity changed after migration")
                migrations.validate_exact_history(list(observed.applied), candidate_inventory, compatibility=observed.compatibility)
                evidence = {"contract": "clashcookies.migration-observation", "version": 2, "source": "retained-prisma", "operation_id": operation_id, "candidate_release": operation["candidate_release"], "candidate_inventory_sha256": operation["migration"]["candidate_inventory_sha256"], "candidate_schema_sha256": operation["migration"]["candidate_schema_sha256"], "incumbent_schema_sha256": operation["migration"]["incumbent_schema_sha256"], "database_identity_sha256": operation["migration"]["database_identity_sha256"], "outcome": outcome, "result": result, "observed_history": list(observed.applied), "observed_at": _now()}
                self.transaction.observe_migration(operation_id, outcome=outcome, evidence=evidence, ticket=self.transaction._issue_migration_observation_ticket(operation_id, outcome, evidence), assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] == "migration-observed":
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="migration-observed", assume_locked=True)
                self._assert_migration_database_compatibility(operation, contract, expected="candidate")
                self._assert_singleton()
                self.transaction.advance(operation_id, "candidate-start-intent", assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] == "candidate-start-intent":
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="candidate-start-intent", assume_locked=True)
                if (operation.get("migration") or {}).get("database_identity_sha256") is not None:
                    self._assert_migration_database_compatibility(operation, contract, expected="candidate")
                try:
                    container_id, started = self._run_candidate(operation_id, contract)
                except Exception:
                    self._mark_activation_recovery(operation_id)
                    raise
                evidence = self._evidence("candidate-start-observed", "candidate", operation["candidate_release"], contract, started, health={"provenance": "docker-inspection", "status": "started"})
                self.transaction.observe_runtime(operation_id, phase="candidate-start-observed", outcome="started", evidence=evidence, ticket=self.transaction._issue_runtime_observation_ticket(operation_id, "candidate-start-observed", evidence, "started"), assume_locked=True)
                operation = self._operation(operation_id)
            if operation["phase"] in {"candidate-start-observed", "candidate-health-verified"}:
                expected = contract
                ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                _require(len(ids) == 1, "candidate container identity is missing or ambiguous before health")
                container, inspection = self._inspect_exact(ids[0], expected, require_running=True)
                try:
                    health = self._health(expected, container)
                except Exception:
                    self._mark_activation_recovery(operation_id)
                    raise
                container_after = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
                _require(container_after.get("Id") == container.get("Id") and container_after.get("Image") == expected.image_id and (container_after.get("State") or {}).get("StartedAt") == (container.get("State") or {}).get("StartedAt"), "candidate identity changed between health and commit")
                self._assert_singleton(exact_id=str(container.get("Id")))
                evidence = self._evidence("candidate-health-verified", "candidate", operation["candidate_release"], expected, inspection, health=health)
                _require(self.config.health_provenance == "application", "fixture or mixed health cannot publish an operational activation")
                self.transaction.observe_runtime(operation_id, phase="candidate-health-verified", outcome="healthy", evidence=evidence, ticket=self.transaction._issue_runtime_observation_ticket(operation_id, "candidate-health-verified", evidence, "healthy"), assume_locked=True)
                self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="candidate-health-verified", assume_locked=True)
                self.transaction.advance(operation_id, "successful-activation", assume_locked=True)
            return self._operation(operation_id)

    def restart_committed(self, operation_id: str) -> dict[str, Any]:
        """Explicitly restart the exact committed runtime; automatic restart is disabled."""
        with self.transaction.lifecycle_lock():
            operation = self._operation(operation_id)
            _require(operation["phase"] == "successful-activation" and self.transaction.store.load()["active_release"] == operation["candidate_release"], "restart requires the exact committed active operation")
            prior = (operation["observations"] or {}).get("candidate-health-verified", {}).get("evidence", {})
            expected_image_id = prior.get("image_id")
            original, replacement, configuration = self._restart_configuration(operation_id, operation.get("restart"))
            original_contract = original._candidate_contract(operation_id, expected_image_id=expected_image_id)
            replacement_contract = replacement._candidate_contract(operation_id, expected_image_id=expected_image_id)
            _require(prior.get("configuration_sha256") == original_contract.configuration_sha256, "committed runtime configuration has drifted")
            if (operation.get("migration") or {}).get("database_identity_sha256") is not None:
                original._assert_migration_database_compatibility(operation, original_contract, expected="candidate")
                replacement._assert_migration_database_compatibility(operation, replacement_contract, expected="candidate")
            ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
            _require(len(ids) <= 1, "committed runtime container is ambiguous")
            existing_restart = operation.get("restart")
            if isinstance(existing_restart, dict) and existing_restart.get("phase") != "complete":
                expected_container_id = str(existing_restart.get("container_id", ""))
            else:
                expected_container_id = str(ids[0]) if ids else str(prior.get("container_id", ""))
            _require(expected_container_id, "committed runtime identity is unavailable for restart intent")
            expected_image = str(expected_image_id or original_contract.image_id)
            operation = self.transaction.begin_restart(operation_id, container_id=expected_container_id, image_id=expected_image, configuration=configuration, assume_locked=True)
            recovery_mode = operation["restart"].get("recovery_direction") == "restore-original" or operation["restart"]["phase"] == "recovery-required"
            try:
                restart = operation["restart"]
                if recovery_mode and restart["phase"] in {"started", "health-verified"}:
                    self.transaction.transition_restart(operation_id, "recovery-required", recovery_direction="restore-original", assume_locked=True)
                    restart = self._operation(operation_id)["restart"]
                if restart["phase"] == "recovery-required":
                    recovery_mode = True
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="successful-activation", expected_pointer_generation=restart["expected_pointer_generation"], assume_locked=True)
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "restart recovery found an ambiguous same-name runtime")
                    if ids:
                        candidate_id = str(ids[0])
                        replacement_id = restart.get("replacement_container_id")
                        if replacement_id is not None:
                            _require(candidate_id.startswith(str(replacement_id)), "restart recovery found a substituted replacement identity")
                            recovery_runtime = replacement
                            recovery_contract = replacement_contract
                            current, _ = recovery_runtime._inspect_exact(candidate_id, recovery_contract, require_running=False)
                        else:
                            try:
                                current, _ = original._inspect_exact(candidate_id, original_contract, require_running=False)
                                recovery_runtime = original
                                recovery_contract = original_contract
                            except LifecycleError:
                                current, _ = replacement._inspect_exact(candidate_id, replacement_contract, require_running=False)
                                recovery_runtime = replacement
                                recovery_contract = replacement_contract
                                self.transaction.transition_restart(operation_id, "recovery-required", replacement_container_id=candidate_id, recovery_direction="restore-original", assume_locked=True)
                        _require(str(current.get("Id", candidate_id)).startswith(candidate_id), "restart recovery identity changed during inspection")
                        state = current.get("State") or {}
                        _require(state.get("Restarting") is not True, "restart recovery found a runtime with ambiguous state")
                        if state.get("Running") is True:
                            recovery_runtime._stop_exact(str(current["Id"]), expected_release=operation["candidate_release"], expected_image_id=restart["image_id"])
                        self.transaction.transition_restart(operation_id, "stopped", assume_locked=True)
                    else:
                        self.transaction.transition_restart(operation_id, "removed", assume_locked=True)
                    operation = self._operation(operation_id)
                    restart = self._operation(operation_id)["restart"]
                if restart["phase"] == "intent":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="successful-activation", expected_pointer_generation=restart["expected_pointer_generation"], assume_locked=True)
                    original_contract = original._candidate_contract(operation_id, expected_image_id=restart["image_id"])
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "restart incumbent identity is ambiguous")
                    if not ids:
                        self.transaction.transition_restart(operation_id, "removed", assume_locked=True)
                    else:
                        _require(str(ids[0]).startswith(restart["container_id"]), "restart found a substituted container identity")
                        current, _ = original._inspect_exact(ids[0], original_contract, require_running=False)
                        if (current.get("State") or {}).get("Running") is True or (current.get("State") or {}).get("Restarting") is True:
                            original._stop_exact(str(current["Id"]), expected_release=operation["candidate_release"], expected_image_id=restart["image_id"])
                        self.transaction.transition_restart(operation_id, "stopped", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["restart"]["phase"] == "stopped":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="successful-activation", expected_pointer_generation=operation["restart"]["expected_pointer_generation"], assume_locked=True)
                    restart = operation["restart"]
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "restart removal identity is ambiguous")
                    if ids:
                        removal_id = restart.get("replacement_container_id") if recovery_mode else restart["container_id"]
                        _require(removal_id is not None and str(ids[0]).startswith(str(removal_id)), "restart removal found a substituted container identity")
                        result = self.docker.run(["container", "rm", str(ids[0])], timeout=self.config.docker_timeout_seconds)
                        _require(result.returncode == 0, "exact committed runtime could not be removed after bounded stop")
                        _require(not self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds), "removed runtime reappeared before restart")
                    self.transaction.transition_restart(operation_id, "removed", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["restart"]["phase"] == "removed":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="successful-activation", expected_pointer_generation=operation["restart"]["expected_pointer_generation"], assume_locked=True)
                    runtime = original if recovery_mode else replacement
                    active_contract = runtime._candidate_contract(operation_id, expected_image_id=operation["restart"]["image_id"])
                    if (operation.get("migration") or {}).get("database_identity_sha256") is not None:
                        runtime._assert_migration_database_compatibility(operation, active_contract, expected="candidate")
                    self._assert_singleton()
                    replacement_id, _ = runtime._run_candidate(operation_id, active_contract)
                    self.transaction.transition_restart(operation_id, "started", replacement_container_id=replacement_id, recovery_direction="restore-original", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["restart"]["phase"] == "started":
                    _require(self.config.health_provenance == "application", "fixture health cannot complete an operational restart")
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) == 1, "restarted committed runtime identity is ambiguous")
                    runtime = original if recovery_mode else replacement
                    active_contract = runtime._candidate_contract(operation_id, expected_image_id=operation["restart"]["image_id"])
                    inspected, inspection = runtime._inspect_exact(ids[0], active_contract, require_running=True)
                    health = runtime._health(active_contract, inspected)
                    after = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
                    _require(after.get("Id") == inspected.get("Id") and after.get("Image") == active_contract.image_id and (after.get("State") or {}).get("StartedAt") == (inspected.get("State") or {}).get("StartedAt"), "restarted runtime identity changed before commit")
                    self._assert_singleton(exact_id=str(inspected.get("Id")))
                    effective_raw = original._env_file_bytes if recovery_mode else replacement._env_file_bytes
                    effective_sha = original._env_file_sha256 if recovery_mode else replacement._env_file_sha256
                    self._publish_canonical_config(configuration, effective_raw, effective_sha)
                    evidence = runtime._evidence("candidate-health-verified", "candidate", operation["candidate_release"], active_contract, inspection, health=health)
                    self.transaction.observe_runtime(operation_id, phase="candidate-health-verified", outcome="healthy", evidence=evidence, ticket=self.transaction._issue_runtime_observation_ticket(operation_id, "candidate-health-verified", evidence, "healthy"), assume_locked=True)
                    self.transaction.transition_restart(operation_id, "health-verified", effective_sha256=effective_sha, assume_locked=True)
                    self.transaction.transition_restart(operation_id, "complete", assume_locked=True)
                return self._operation(operation_id)
            except Exception:
                current = self._operation(operation_id)
                if isinstance(current.get("restart"), dict) and current["restart"]["phase"] not in {"complete", "recovery-required"}:
                    try:
                        self.transaction.transition_restart(operation_id, "recovery-required", assume_locked=True)
                    except Exception as recovery_error:
                        raise LifecycleError(f"restart failure could not be durably recorded for recovery: {recovery_error}") from recovery_error
                raise

    def rollback(self, operation_id: str, recovery_envelope: dict[str, Any]) -> dict[str, Any]:
        """Execute separately authorized compensation or post-activation recovery."""
        operation = self._operation(operation_id)
        if operation["phase"] == "successful-rollback":
            with self.transaction.lifecycle_lock():
                return self._operation(operation_id)
        if operation["phase"] not in {"rollback-intent", "rollback-observed", "successful-rollback"}:
            if operation["phase"] == "compensation-authorization-consumption-pending":
                self.transaction.consume_rollback(operation_id, recovery_envelope)
            elif operation["phase"] == "recovery-required" and operation.get("rollback_authorization_record_sha256") is not None:
                self.transaction.reconcile_rollback(operation_id, recovery_envelope)
            else:
                self.transaction.begin_rollback(operation_id, recovery_envelope)
                self.transaction.consume_rollback(operation_id, recovery_envelope)
        with self.transaction.lifecycle_lock():
            operation = self._operation(operation_id)
            _require(operation["phase"] in {"rollback-intent", "rollback-observed"}, "rollback is not at its durable intent boundary")
            target_release = operation["rollback_target"] or retention.LEGACY_BASELINE_ID
            # Verify the exact independently retained target before touching
            # the displaced candidate.  Candidate material is intentionally
            # not required for containment of a failed/partial candidate.
            target = self._legacy_contract(operation_id) if target_release == retention.LEGACY_BASELINE_ID else self._authenticated_target_contract(operation_id, target_release)
            self._assert_rollback_migration_compatibility(operation, target)
            self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase=operation["phase"], assume_locked=True)
            progress = operation.get("rollback_progress")
            if not isinstance(progress, dict):
                ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                _require(len(ids) <= 1, "displaced candidate container is ambiguous")
                candidate_evidence = (operation.get("observations") or {}).get("candidate-health-verified", {}).get("evidence", {})
                displaced_id = str(ids[0]) if ids else "absent"
                displaced_image = str((self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds).get("Image") if ids else candidate_evidence.get("image_id")) or "sha256:" + "0" * 64)
                operation = self.transaction.begin_rollback_progress(operation_id, container_id=displaced_id, image_id=displaced_image, assume_locked=True)
            try:
                if operation["rollback_progress"]["phase"] == "recovery-required":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="rollback-intent", assume_locked=True)
                    progress = operation["rollback_progress"]
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "rollback recovery found an ambiguous same-name runtime")
                    if ids:
                        _require(str(ids[0]).startswith(progress["container_id"]), "rollback recovery found a substituted displaced runtime")
                        current = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
                        state = current.get("State") or {}
                        _require(state.get("Restarting") is not True, "rollback recovery found a runtime with ambiguous state")
                        if state.get("Running") is True:
                            self._stop_exact(str(current["Id"]), expected_release=operation["candidate_release"], expected_image_id=progress["image_id"])
                        self.transaction.transition_rollback_progress(operation_id, "stopped", assume_locked=True)
                    else:
                        self.transaction.transition_rollback_progress(operation_id, "removed", assume_locked=True)
                    operation = self._operation(operation_id)
                progress = operation["rollback_progress"]
                if progress["phase"] == "intent":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="rollback-intent", assume_locked=True)
                    target = self._legacy_contract(operation_id) if target_release == retention.LEGACY_BASELINE_ID else self._authenticated_target_contract(operation_id, target_release)
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "displaced candidate container is ambiguous")
                    if ids:
                        _require(str(ids[0]).startswith(progress["container_id"]), "rollback found a substituted displaced container")
                        current = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
                        labels = ((current.get("Config") or {}).get("Labels") or {})
                        _require(labels.get("com.clashcookies.runtime") == "immutable" and labels.get("com.clashcookies.activation-operation") == operation_id and labels.get("com.clashcookies.release") == operation["candidate_release"], "displaced candidate identity is not exact")
                        state = current.get("State") or {}
                        if state.get("Running") is True or state.get("Restarting") is True:
                            self._stop_exact(str(current["Id"]), expected_release=operation["candidate_release"])
                    self.transaction.transition_rollback_progress(operation_id, "stopped", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["rollback_progress"]["phase"] == "stopped":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="rollback-intent", assume_locked=True)
                    progress = operation["rollback_progress"]
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) <= 1, "rollback removal identity is ambiguous")
                    if ids:
                        _require(str(ids[0]).startswith(progress["container_id"]), "rollback removal found a substituted displaced container")
                        removed = self.docker.run(["container", "rm", str(ids[0])], timeout=self.config.docker_timeout_seconds)
                        _require(removed.returncode == 0, "displaced candidate containment is incomplete")
                        _require(not self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds), "displaced candidate reappeared before rollback")
                    self.transaction.transition_rollback_progress(operation_id, "removed", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["rollback_progress"]["phase"] == "removed":
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="rollback-intent", assume_locked=True)
                    target = self._legacy_contract(operation_id) if target_release == retention.LEGACY_BASELINE_ID else self._authenticated_target_contract(operation_id, target_release)
                    self._assert_singleton()
                    self._run_candidate(operation_id, target)
                    self.transaction.transition_rollback_progress(operation_id, "started", assume_locked=True)
                    operation = self._operation(operation_id)
                if operation["rollback_progress"]["phase"] == "started":
                    _require(self.config.health_provenance == "application", "fixture health cannot complete an operational rollback")
                    ids = self.docker.container_ids(name=self.config.container_name, timeout=self.config.docker_timeout_seconds)
                    _require(len(ids) == 1, "rollback target container identity is ambiguous")
                    inspected, inspection = self._inspect_exact(ids[0], target, require_running=True)
                    health = self._health(target, inspected)
                    after = self.docker.inspect_container(ids[0], timeout=self.config.docker_timeout_seconds)
                    _require(after.get("Id") == inspected.get("Id") and after.get("Image") == target.image_id and (after.get("State") or {}).get("StartedAt") == (inspected.get("State") or {}).get("StartedAt"), "rollback target identity changed before commit")
                    self._assert_singleton(exact_id=str(inspected.get("Id")))
                    evidence = self._evidence("rollback-observed", "rollback-target", target_release, target, inspection, health=health)
                    self.transaction.observe_runtime(operation_id, phase="rollback-observed", outcome="healthy", evidence=evidence, ticket=self.transaction._issue_runtime_observation_ticket(operation_id, "rollback-observed", evidence, "healthy"), assume_locked=True)
                    self.transaction.transition_rollback_progress(operation_id, "health-verified", assume_locked=True)
                    self.transaction.revalidate_lifecycle_boundary(operation_id, expected_phase="rollback-observed", assume_locked=True)
                    self.transaction.advance(operation_id, "successful-rollback", assume_locked=True, complete_rollback_progress=True)
                return self._operation(operation_id)
            except Exception:
                current = self._operation(operation_id)
                progress = current.get("rollback_progress")
                if isinstance(progress, dict) and progress["phase"] not in {"complete", "recovery-required"}:
                    self.transaction.transition_rollback_progress(operation_id, "recovery-required", assume_locked=True)
                if current["phase"] in {"rollback-intent", "rollback-observed"}:
                    self.transaction.advance(operation_id, "recovery-required", assume_locked=True)
                raise

    def _authenticated_target_contract(self, operation_id: str, release_id: str) -> RuntimeExecutionContract:
        state = self.transaction.store.load()
        record = state["releases"].get(release_id)
        _require(isinstance(record, dict), "authenticated rollback target is not retained")
        self.transaction.store.verify_retained_offline(release_id, trusted_root=self.transaction.trusted_root, trusted_root_version=self.transaction.trusted_root_version, authorization_public_key=self.transaction.trust.public_key_path, authorization_key_id=self.transaction.trust.expected_key_id, authorization_key_fingerprint=self.transaction.trust.expected_public_key_sha256, authorization_allowlist=self.transaction.authorization_allowlist_path, assume_locked=True)
        operations = [item for item in state["operations"].values() if item.get("release_sha256") == release_id and item.get("kind") == "immutable-runtime-preparation" and item.get("phase") == "completed" and isinstance(item.get("metadata_sha256"), str)]
        _require(len(operations) == 1, "authenticated rollback preparation evidence is missing or ambiguous")
        identity, _, evidence, _ = self.transaction._read_prepared_candidate_evidence(release_id, operations[0]["metadata_sha256"])
        self.transaction.admit_prepared_material(release_id, operations[0]["metadata_sha256"], assume_locked=True)
        _verify_owned_tree(evidence.preparation_path.parent / "runtime")
        integrity = preparation._integrity(evidence.preparation_path.parent / "runtime")
        _require(integrity == evidence.runtime_integrity, "authenticated rollback runtime integrity changed")
        image = _image_identity(self.docker, identity, expected_id=None, timeout=self.config.docker_timeout_seconds)
        return self._finalize_contract(RuntimeExecutionContract(operation_id=operation_id, release_id=release_id, preparation_metadata_sha256=operations[0]["metadata_sha256"], runtime_root=evidence.preparation_path.parent / "runtime", runtime_integrity=integrity, image=image["image"], image_digest=image["image_digest"], image_id=image["image_id"], platform=image["platform"], configuration_sha256="0" * 64, env_file=self._env_file, source_sha=str(identity["source_sha"])))

    def _assert_rollback_migration_compatibility(self, operation: dict[str, Any], target: RuntimeExecutionContract) -> None:
        if operation.get("execution_mode") != "operational":
            return
        target_inventory = migrations.migration_inventory(target.runtime_root)
        inspector = self._migration_runners(target)[1]
        observed = migrations.inspect_database(target.runtime_root, target.env_file, timeout_seconds=min(self.config.migration_timeout_seconds, 30.0), inspector=inspector)
        expected_identity = (operation.get("migration") or {}).get("database_identity_sha256")
        _require(expected_identity is not None and observed.identity_sha256 == expected_identity, "rollback database destination or effective schema identity changed")
        try:
            migration = operation.get("migration") or {}
            if (migration.get("compatibility") or {}).get("contract") == migrations.RAID_CATALOG_COMPATIBILITY:
                candidate_root = self.transaction.prepared_root / f"candidate-{operation['candidate_release']}" / "runtime"
                candidate_inventory = migrations.migration_inventory(candidate_root)
                admission = migrations.validate_raid_inventory_transition(applied=list(observed.applied), incumbent=target_inventory, candidate=candidate_inventory, incumbent_schema_sha256=migration["incumbent_schema_sha256"], candidate_schema_sha256=migration["candidate_schema_sha256"], compatibility=observed.compatibility)
                _require(migration.get("compatibility") == admission, "rollback historical Raid admission evidence changed after authorization")
            else:
                migrations.validate_exact_history(list(observed.applied), target_inventory, compatibility=observed.compatibility)
        except migrations.MigrationCompatibilityError as error:
            _fail(f"rollback target is not compatible with the actual migrated database state: {error}")
        if operation.get("rollback_target") == operation.get("incumbent_release"):
            _require((operation.get("migration") or {}).get("incumbent_schema_sha256") == migrations.schema_digest(target.runtime_root), "rollback target schema identity is not the authenticated incumbent schema")


def main() -> int:
    raise SystemExit("immutable runtime lifecycle is an integration API; production wrapper activation remains disabled")


if __name__ == "__main__":
    main()
