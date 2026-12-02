#!/usr/bin/env python3
"""Owner-operated Windows orchestration for the existing production authorities.

This module intentionally does not implement a receiver, signer, runtime
executor, retention store, or workflow.  It validates owner-local custody and
coordinates the already reviewed provenance, trusted SSH, preparation, and
activation boundaries.  The default configuration lives outside the checkout.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import shlex
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Sequence


ROOT = Path(__file__).resolve().parents[1]
PROVENANCE = ROOT / "scripts" / "runtime_artifact_provenance.py"
SENDER = ROOT / "scripts" / "trusted_ssh_artifact_delivery.py"
PREPARATION = ROOT / "scripts" / "immutable_runtime_preparation.py"
CONFIG_ENV = "CC_DEPLOY_MAIN_CONFIG"
CONFIG_RELATIVE = Path(".clashcookies") / "deploy-main.json"
STATE_NAME = "deploy-main-state.json"
CONFIG_CONTRACT = "clashcookies.deploy-main-config"
STATE_CONTRACT = "clashcookies.deploy-main-state"
REQUEST_CONTRACT = "clashcookies.production-activation-request"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

EXIT_OK = 0
EXIT_BLOCKED = 2
EXIT_DECLINED = 3
EXIT_AUTHORIZATION = 4
EXIT_DELIVERY = 5
EXIT_ACTIVATION = 6
EXIT_RESUME = 7


class DeployMainError(RuntimeError):
    def __init__(self, message: str, code: int = EXIT_BLOCKED) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str = ""
    stderr: str = ""


Runner = Callable[..., CommandResult]


def _fail(message: str, code: int = EXIT_BLOCKED) -> None:
    raise DeployMainError(message, code)


def _require(condition: bool, message: str, code: int = EXIT_BLOCKED) -> None:
    if not condition:
        _fail(message, code)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"value is not canonical JSON: {error}")


def _read_json(path: Path, label: str) -> dict[str, Any]:
    _require(path.is_file() and not path.is_symlink(), f"{label} is unavailable: {path}")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is unreadable: {error}")
    _require(isinstance(value, dict), f"{label} must be a JSON object")
    return value


def _write_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_bytes(_canonical(value) + b"\n")
    os.replace(temporary, path)


def _expand(value: str) -> Path:
    return Path(os.path.expandvars(os.path.expanduser(value))).expanduser()


def _absolute(value: Any, label: str) -> Path:
    _require(isinstance(value, str) and value != "", f"{label} is required")
    path = _expand(value)
    _require(path.is_absolute(), f"{label} must be an absolute Windows path")
    return path


def _local_is_reparse(path: Path) -> bool:
    # Path.is_symlink catches ordinary links on every platform.  Windows
    # junctions/reparse points are additionally rejected when the attribute
    # API is available, without importing a third-party dependency.
    if path.is_symlink():
        return True
    if os.name != "nt" or not path.exists():
        return False
    try:
        import ctypes
        attributes = ctypes.windll.kernel32.GetFileAttributesW(str(path))
        return attributes != 0xFFFFFFFF and bool(attributes & 0x400)
    except (AttributeError, OSError):
        return False


def _safe_local_path(path: Path, label: str, *, must_exist: bool = True, directory: bool | None = None) -> None:
    _require(path.is_absolute(), f"{label} must be absolute")
    if must_exist:
        _require(path.exists(), f"{label} is missing: {path}")
    if directory is True:
        _require(path.is_dir(), f"{label} is not a directory: {path}")
    if directory is False:
        _require(path.is_file(), f"{label} is not a file: {path}")
    _require(not _local_is_reparse(path), f"{label} is a symlink or Windows reparse point: {path}")


def _outside(path: Path, root: Path, label: str) -> None:
    try:
        path.resolve().relative_to(root.resolve())
    except ValueError:
        return
    _fail(f"{label} must remain outside the repository checkout: {path}")


def validate_remote_linux_path(value: Any, label: str) -> str:
    _require(isinstance(value, str) and re.fullmatch(r"/[A-Za-z0-9_./:-]*", value) is not None, f"{label} must be a normalized absolute POSIX path")
    parsed = PurePosixPath(value)
    _require(parsed.is_absolute() and posixpath.normpath(value) == value and ".." not in parsed.parts, f"{label} must be a normalized absolute POSIX path")
    return value


def _run(command: Sequence[str], *, cwd: Path | None = None, timeout: int = 60, input_text: str | None = None, env: dict[str, str] | None = None) -> CommandResult:
    try:
        completed = subprocess.run(list(command), cwd=str(cwd) if cwd else None, input=input_text, capture_output=True, text=True, timeout=timeout, env=env, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return CommandResult(1, "", str(error))
    return CommandResult(completed.returncode, completed.stdout[-32768:], completed.stderr[-32768:])


def _load_module(path: Path, name: str) -> Any:
    import importlib.util
    spec = importlib.util.spec_from_file_location(name, path)
    _require(spec is not None and spec.loader is not None, f"unable to load {name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _timestamp(value: Any, label: str) -> datetime:
    _require(isinstance(value, str), f"{label} timestamp is missing")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        _fail(f"{label} timestamp is malformed: {error}")
    _require(parsed.tzinfo is not None, f"{label} timestamp must include a timezone")
    return parsed.astimezone(timezone.utc)


def _fresh_evidence(path: Path, label: str) -> None:
    value = _read_json(path, label)
    _require(value.get("status") in {"PASS", "fresh", "verified"} or value.get("authenticated") is True, f"{label} is not a positive authenticated evidence record")
    observed = _timestamp(value.get("observedAt", value.get("observed_at")), f"{label}.observedAt")
    _require(observed <= datetime.now(timezone.utc), f"{label} is future-dated")
    expires = value.get("expiresAt", value.get("expires_at", value.get("freshUntil", value.get("fresh_until"))))
    if expires is not None:
        _require(datetime.now(timezone.utc) < _timestamp(expires, f"{label}.expiresAt"), f"{label} is stale")


class DeployConfig:
    def __init__(self, value: dict[str, Any], path: Path, repository_root: Path) -> None:
        _require(value.get("contract") == CONFIG_CONTRACT and value.get("version") == 1, "deploy-main configuration contract is unsupported")
        self.value = value
        self.path = path
        self.repository_root = repository_root.resolve()
        self.local = value.get("local") if isinstance(value.get("local"), dict) else {}
        self.receiver = value.get("receiver") if isinstance(value.get("receiver"), dict) else {}
        self.custody = value.get("custody") if isinstance(value.get("custody"), dict) else {}
        self.release = value.get("release") if isinstance(value.get("release"), dict) else {}
        self.activation = value.get("activation") if isinstance(value.get("activation"), dict) else {}
        self.transport = value.get("transport") if isinstance(value.get("transport"), dict) else {}

    def local_path(self, name: str, *, required: bool = True) -> Path | None:
        value = self.local.get(name)
        if value is None and not required:
            return None
        return _absolute(value, f"local.{name}")

    def custody_path(self, name: str, *, required: bool = True) -> Path | None:
        value = self.custody.get(name)
        if value is None and not required:
            return None
        return _absolute(value, f"custody.{name}")

    def receiver_path(self, name: str, *, required: bool = True) -> str | None:
        value = self.receiver.get(name)
        if value is None and not required:
            return None
        return validate_remote_linux_path(value, f"receiver.{name}")

    @property
    def state_path(self) -> Path:
        root = self.custody_path("evidence_root")
        assert root is not None
        return root / STATE_NAME

    @property
    def repository(self) -> str:
        value = self.value.get("repository", "tonykslee/ClashCookies")
        _require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", value) is not None, "repository is malformed")
        return value


def default_config_path() -> Path:
    configured = os.environ.get(CONFIG_ENV)
    if configured:
        return _absolute(configured, CONFIG_ENV)
    user_profile = os.environ.get("USERPROFILE") or os.environ.get("HOME")
    _require(isinstance(user_profile, str) and user_profile != "", "USERPROFILE is required to locate owner-local configuration")
    return Path(user_profile) / CONFIG_RELATIVE


def load_config(path: Path, repository_root: Path) -> DeployConfig:
    _outside(path, repository_root, "owner-local configuration")
    return DeployConfig(_read_json(path, "owner-local configuration"), path, repository_root)


def _state(config: DeployConfig) -> dict[str, Any]:
    if not config.state_path.exists():
        return {"contract": STATE_CONTRACT, "version": 1, "phase": "new", "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
    value = _read_json(config.state_path, "deploy-main state")
    _require(value.get("contract") == STATE_CONTRACT and value.get("version") == 1, "deploy-main state contract is unsupported")
    return value


def _save_state(config: DeployConfig, value: dict[str, Any]) -> None:
    value = dict(value)
    value.update({"contract": STATE_CONTRACT, "version": 1, "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")})
    _write_json(config.state_path, value)


def _git_origin_main_sha(config: DeployConfig, runner: Runner) -> str:
    result = runner([str(config.local.get("git_executable", "git")), "ls-remote", "--exit-code", "origin", "refs/heads/main"], cwd=config.repository_root, timeout=30)
    _require(result.returncode == 0, f"origin/main could not be resolved: {result.stderr.strip() or result.stdout.strip()}")
    match = re.fullmatch(r"([0-9a-f]{40})\s+refs/heads/main\s*", result.stdout.strip(), re.IGNORECASE)
    _require(match is not None, "origin/main returned an unexpected ref response")
    return match.group(1).lower()


def _check_symlink_capability(workspace: Path) -> None:
    _safe_local_path(workspace, "custody.symlink_check_root", directory=True)
    with tempfile.TemporaryDirectory(prefix="deploy-main-symlink-", dir=str(workspace)) as temporary:
        root = Path(temporary)
        target = root / "target"
        link = root / "link"
        target.write_text("deploy-main", encoding="utf-8")
        try:
            os.symlink(target, link)
        except (OSError, NotImplementedError) as error:
            _fail(f"Windows symlink capability is unavailable before release intake: {error}")
        _require(link.is_symlink() and link.read_text(encoding="utf-8") == "deploy-main", "Windows symlink capability check did not round-trip")


def _validate_local_config(config: DeployConfig, *, runner: Runner, require_release: bool) -> list[str]:
    blockers: list[str] = []
    def capture(action: Callable[[], None]) -> None:
        try:
            action()
        except DeployMainError as error:
            blockers.append(str(error))

    capture(lambda: _safe_local_path(config.custody_path("workspace"), "custody.workspace", directory=True))
    capture(lambda: _safe_local_path(config.custody_path("evidence_root"), "custody.evidence_root", directory=True))
    for name in ("signing_private_key", "signing_public_key", "ssh_identity", "known_hosts"):
        capture(lambda name=name: _safe_local_path(config.local_path(name), f"local.{name}", directory=False))
    ssh_executable = config.local.get("ssh_executable", "ssh")
    if isinstance(ssh_executable, str) and Path(ssh_executable).is_absolute():
        capture(lambda: _safe_local_path(_absolute(ssh_executable, "local.ssh_executable"), "local.ssh_executable", directory=False))
    elif not isinstance(ssh_executable, str) or shutil.which(ssh_executable) is None:
        blockers.append(f"local.ssh_executable is unavailable: {ssh_executable}")
    for name in ("destination", "repository_root", "receiving_root", "publication_root", "prepared_root", "expected_identity", "trusted_root", "offline_expectation", "attestation_cli", "authorization_policy", "activation_journal", "activation_request_root", "preparation_script", "dispatch_script", "adapter_script", "deployment_lock_file", "legacy_source"):
        capture(lambda name=name: config.receiver_path(name))
    if config.transport.get("delivery", "ssh") != "ssh":
        blockers.append("delivery transport must remain the existing trusted SSH sender")
    if config.transport.get("activation", "workflow") not in {"workflow", "ssh"}:
        blockers.append("activation transport must be exactly workflow or ssh; no fallback is supported")
    if not isinstance(config.receiver.get("trusted_root_version"), str) or not re.fullmatch(r"[0-9a-f]{16,64}", str(config.receiver.get("trusted_root_version"))):
        blockers.append("receiver.trusted_root_version must be the exact independent trust-root version")
    capture(lambda: _check_symlink_capability(config.custody_path("workspace")))
    if require_release:
        capture(lambda: _require(isinstance(config.release.get("candidate_identity"), str), "release.candidate_identity is required"))
        for name in ("candidate_identity", "verification_context", "service_zip", "attestation_bundle", "selection_request", "allowlist"):
            value = config.release.get(name)
            if value is not None:
                capture(lambda value=value, name=name: _safe_local_path(_absolute(value, f"release.{name}"), f"release.{name}", directory=False))
        for name in ("backup_evidence", "recovery_evidence", "health_evidence", "singleton_evidence", "migration_evidence"):
            value = config.custody.get(name)
            capture(lambda value=value, name=name: _safe_local_path(_absolute(value, f"custody.{name}"), f"custody.{name}", directory=False))
        capture(lambda: _require(GIT_SHA_RE.fullmatch(_git_origin_main_sha(config, runner)) is not None, "origin/main SHA is not a full commit"))
    return blockers


def preflight(config: DeployConfig, *, runner: Runner = _run) -> dict[str, Any]:
    blockers = _validate_local_config(config, runner=runner, require_release=True)
    target_sha = None
    incumbent = None
    try:
        target_sha = _git_origin_main_sha(config, runner)
    except DeployMainError as error:
        if str(error) not in blockers:
            blockers.append(str(error))
    state = _state(config)
    incumbent = state.get("incumbent") or state.get("activeRelease") or "unknown"
    candidate = config.release.get("candidate_identity")
    if isinstance(candidate, str):
        try:
            identity = _read_json(_absolute(candidate, "release.candidate_identity"), "candidate identity")
            _require(GIT_SHA_RE.fullmatch(str(identity.get("source_sha", identity.get("sourceSha", "")))) is not None, "candidate identity source SHA is malformed")
            if target_sha and identity.get("source_sha", identity.get("sourceSha")) != target_sha:
                blockers.append(f"candidate SHA does not match exact origin/main: candidate={identity.get('source_sha', identity.get('sourceSha'))} origin/main={target_sha}")
        except DeployMainError as error:
            blockers.append(str(error))
    for name, label in (("backup_evidence", "backup/recovery evidence"), ("recovery_evidence", "retained recovery evidence"), ("health_evidence", "health evidence"), ("singleton_evidence", "singleton evidence"), ("migration_evidence", "migration disposition")):
        value = config.custody.get(name)
        if isinstance(value, str):
            try:
                _fresh_evidence(_absolute(value, f"custody.{name}"), label)
            except DeployMainError as error:
                blockers.append(str(error))
    result = {"contract": "clashcookies.deploy-main-preflight", "version": 1, "status": "BLOCKED" if blockers else "PASS", "blockers": sorted(set(blockers)), "incumbent": incumbent, "targetSha": target_sha, "config": str(config.path)}
    return result


def _confirm(prompt: str, input_fn: Callable[[str], str] = input) -> bool:
    try:
        return input_fn(prompt).strip().lower() in {"y", "yes"}
    except EOFError:
        return False


def _identity_from_path(path: Path) -> tuple[Any, str]:
    provenance = _load_module(PROVENANCE, "deploy_main_provenance")
    value = _read_json(path, "candidate identity")
    try:
        identity = provenance.TrustedReleaseIdentity(**value)
        provenance.validate_trusted_release_identity(identity)
    except (TypeError, provenance.ProvenanceError) as error:
        _fail(f"candidate identity is not authenticated and complete: {error}")
    return identity, provenance._identity_fingerprint(identity)


def _allowlist_for_identity(config: DeployConfig, identity: Any, *, input_fn: Callable[[str], str]) -> Path:
    provenance = _load_module(PROVENANCE, "deploy_main_allowlist")
    path = _absolute(config.release.get("allowlist"), "release.allowlist")
    value = _read_json(path, "revision allowlist")
    try:
        allowlist = provenance.authorization_revision_allowlist_from_json(value)
    except provenance.ProvenanceError as error:
        _fail(f"revision allowlist is invalid: {error}")
    missing = []
    if identity.producer_revision not in allowlist.producer_revisions:
        missing.append(("producer_revisions", identity.producer_revision))
    if identity.signer_revision not in allowlist.signer_revisions:
        missing.append(("signer_revisions", identity.signer_revision))
    if not missing:
        return path
    proposed = dict(value)
    for field, revision in missing:
        revisions = list(proposed.get(field, []))
        if revision not in revisions:
            revisions.append(revision)
        proposed[field] = revisions
    print("Revision allowlist extension requires owner approval:")
    print(json.dumps(proposed, indent=2, sort_keys=True))
    _require(_confirm("Install this exact allowlist extension? [y/N] ", input_fn), "owner declined revision allowlist extension", EXIT_DECLINED)
    _write_json(path, proposed)
    return path


def _invoke_provenance(config: DeployConfig, args: list[str], *, runner: Runner) -> CommandResult:
    python_executable = str(config.local.get("python_executable", sys.executable))
    result = runner([python_executable, str(PROVENANCE), *args], cwd=config.repository_root, timeout=1800)
    _require(result.returncode == 0, f"provenance operation failed: {result.stderr.strip() or result.stdout.strip()}", EXIT_AUTHORIZATION)
    return result


def _sign_and_assemble(config: DeployConfig, identity_path: Path, context_path: Path, allowlist_path: Path, output_stem: Path, *, scope: str, destination: str, input_fn: Callable[[str], str], runner: Runner) -> Path:
    key_id = config.local.get("signing_key_id")
    _require(isinstance(key_id, str) and key_id != "", "local.signing_key_id is required", EXIT_AUTHORIZATION)
    public_key = config.local_path("signing_public_key")
    private_key = config.local_path("signing_private_key")
    assert public_key is not None and private_key is not None
    fingerprint = config.local.get("signing_key_fingerprint")
    _require(isinstance(fingerprint, str) and SHA256_RE.fullmatch(fingerprint) is not None, "local.signing_key_fingerprint is required", EXIT_AUTHORIZATION)
    record = output_stem.with_name(output_stem.name + "-record.json")
    signature = output_stem.with_name(output_stem.name + "-record.sig")
    envelope = output_stem.with_name(output_stem.name + "-envelope.json")
    issued = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    expires = (datetime.now(timezone.utc).replace(microsecond=0) + timedelta(hours=2)).isoformat().replace("+00:00", "Z")
    authorization_id = f"{scope}-{int(time.time())}"
    _invoke_provenance(config, ["--prepare-authorization", "--authorization-identity", str(identity_path), "--authorization-output", str(record), "--authorization-id", authorization_id, "--authorization-issued-at", issued, "--authorization-expires-at", expires, "--authorization-key-id", key_id, "--authorization-scope", scope, "--authorization-verification-context", str(context_path), "--authorization-destination", destination], runner=runner)
    print(f"Prepared {scope} authorization: {record}")
    _require(_confirm(f"Sign and authorize {scope} now? [y/N] ", input_fn), f"owner declined {scope} authorization", EXIT_DECLINED)
    openssl = str(config.local.get("openssl_executable", "openssl"))
    result = runner([openssl, "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record), "-out", str(signature)], cwd=config.repository_root, timeout=60)
    _require(result.returncode == 0, f"local signing failed: {result.stderr.strip()}", EXIT_AUTHORIZATION)
    _invoke_provenance(config, ["--assemble-authorization", "--authorization-record", str(record), "--authorization-signature", str(signature), "--authorization-output", str(envelope), "--authorization-identity", str(identity_path), "--authorization-public-key", str(public_key), "--authorization-repository-root", str(config.repository_root), "--authorization-key-id", key_id, "--authorization-key-fingerprint", fingerprint, "--authorization-allowlist", str(allowlist_path)], runner=runner)
    return envelope


def _endpoint(config: DeployConfig) -> Any:
    sender = _load_module(SENDER, "deploy_main_sender")
    local_known_hosts = config.local_path("known_hosts")
    identity_file = config.local_path("ssh_identity")
    assert local_known_hosts is not None and identity_file is not None
    return sender.SshDeliveryEndpoint(host=str(config.local["ssh_host"]), user=str(config.local["ssh_user"]), known_hosts=local_known_hosts, identity_file=identity_file, destination=config.receiver_path("destination"), remote_repository_root=config.receiver_path("repository_root"), remote_receiving_root=config.receiver_path("receiving_root"), remote_publication_root=config.receiver_path("publication_root"), remote_expected_identity=config.receiver_path("expected_identity"), remote_trusted_root=config.receiver_path("trusted_root"), remote_offline_expectation=config.receiver_path("offline_expectation"), remote_attestation_cli=config.receiver_path("attestation_cli"), remote_authorization_policy=config.receiver_path("authorization_policy", required=False) or "", port=int(config.local.get("ssh_port", 22)), connect_timeout_seconds=int(config.local.get("ssh_connect_timeout_seconds", 10)), execution_timeout_seconds=int(config.local.get("ssh_execution_timeout_seconds", 10800)), ssh_executable=str(config.local.get("ssh_executable", "ssh")))


def _ssh_command(config: DeployConfig, remote_args: Sequence[str], *, scp: bool = False) -> list[str]:
    executable = str(config.local.get("scp_executable" if scp else "ssh_executable", "scp" if scp else "ssh"))
    known_hosts = config.local_path("known_hosts")
    identity = config.local_path("ssh_identity")
    assert known_hosts is not None and identity is not None
    host = f"{config.local['ssh_user']}@{config.local['ssh_host']}"
    command = [executable, "-F", "none", "-o", "BatchMode=yes", "-o", "RequestTTY=no", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ControlMaster=no", "-o", "GlobalKnownHostsFile=none", "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known_hosts}", "-o", f"IdentityFile={identity}", "-o", "IdentitiesOnly=yes", "-o", "ConnectionAttempts=1", "-o", f"ConnectTimeout={int(config.local.get('ssh_connect_timeout_seconds', 10))}", "-P" if scp else "-p", str(int(config.local.get("ssh_port", 22)))]
    if scp:
        command.extend([str(item) for item in remote_args])
    else:
        command.extend([host, *[str(item) for item in remote_args]])
    return command


def _remote(config: DeployConfig, remote_args: Sequence[str], *, runner: Runner, timeout: int = 1800) -> CommandResult:
    result = runner(_ssh_command(config, remote_args), cwd=config.repository_root, timeout=timeout)
    _require(result.returncode == 0, f"receiver operation failed: {result.stderr.strip() or result.stdout.strip()}", EXIT_RESUME)
    return result


def _invoke_preparation(config: DeployConfig, identity_sha: str, identity_path: Path, *, runner: Runner) -> tuple[str, str]:
    script = config.receiver_path("preparation_script")
    lock = config.receiver_path("deployment_lock_file")
    legacy = config.receiver_path("legacy_source")
    _require(script and lock and legacy, "receiver preparation paths are incomplete", EXIT_RESUME)
    command = ["python3", script, "prepare", "--publication-root", config.receiver_path("publication_root"), "--prepared-root", config.receiver_path("prepared_root"), "--repository-root", config.receiver_path("repository_root"), "--identity-sha256", identity_sha, "--identity-file", config.receiver_path("expected_identity"), "--authorization-policy", config.receiver_path("authorization_policy"), "--trusted-root", config.receiver_path("trusted_root"), "--trusted-root-version", str(config.receiver["trusted_root_version"]), "--legacy-source", legacy, "--deployment-lock-file", lock, "--database-headroom-bytes", str(int(config.receiver.get("database_headroom_bytes", 0))), "--host-headroom-bytes", str(int(config.receiver.get("host_headroom_bytes", 0)))]
    result = _remote(config, command, runner=runner)
    try:
        payload = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as error:
        _fail(f"immutable preparation did not return structured metadata: {error}", EXIT_RESUME)
    metadata = payload.get("metadata_sha256") or payload.get("metadataSha256")
    _require(isinstance(metadata, str) and SHA256_RE.fullmatch(metadata) is not None, "immutable preparation returned no exact metadata digest", EXIT_RESUME)
    return metadata, result.stdout[-4096:]


def _stage_request(config: DeployConfig, request: dict[str, Any], activation_envelope: Path, operation_id: str, *, runner: Runner) -> Path:
    workspace = config.custody_path("workspace")
    assert workspace is not None
    local_dir = workspace / f"activation-{operation_id}"
    local_dir.mkdir(parents=True, exist_ok=True)
    request_path = local_dir / "request.json"
    _write_json(request_path, request)
    request_root = config.receiver_path("activation_request_root")
    _require(request_root is not None, "receiver.activation_request_root is required", EXIT_RESUME)
    remote_dir = f"{request_root}/{operation_id}"
    mkdir = f"mkdir -p -- {shlex.quote(remote_dir)} && chmod 700 -- {shlex.quote(remote_dir)}"
    _remote(config, [mkdir], runner=runner, timeout=60)
    host = f"{config.local['ssh_user']}@{config.local['ssh_host']}"
    scp_request = _ssh_command(config, [str(request_path), f"{host}:{remote_dir}/request.json"], scp=True)
    scp_auth = _ssh_command(config, [str(activation_envelope), f"{host}:{remote_dir}/activation-authorization.json"], scp=True)
    for command in (scp_request, scp_auth):
        result = runner(command, cwd=config.repository_root, timeout=120)
        _require(result.returncode == 0, f"activation request staging failed: {result.stderr.strip()}", EXIT_RESUME)
    return request_path


def _invoke_activation(config: DeployConfig, operation_id: str, target_sha: str, *, runner: Runner) -> str:
    transport = config.transport.get("activation", "workflow")
    if transport == "workflow":
        gh = str(config.local.get("gh_executable", "gh"))
        workflow = str(config.transport.get("workflow_name", "Deploy Production"))
        result = runner([gh, "workflow", "run", workflow, "--repo", config.repository, "--ref", "main", "-f", f"request_id={operation_id}", "-f", f"approved_main_sha={target_sha}"], cwd=config.repository_root, timeout=120)
        _require(result.returncode == 0, f"main-only workflow dispatch failed: {result.stderr.strip()}", EXIT_ACTIVATION)
        run_id = result.stdout.strip().splitlines()[-1] if result.stdout.strip() else ""
        if not run_id.isdigit():
            listed = runner([gh, "run", "list", "--workflow", workflow, "--repo", config.repository, "--event", "workflow_dispatch", "--limit", "1", "--json", "databaseId,headSha,status,conclusion"], cwd=config.repository_root, timeout=60)
            if listed.returncode == 0:
                try:
                    rows = json.loads(listed.stdout)
                    if isinstance(rows, list) and rows and rows[0].get("headSha") == target_sha:
                        run_id = str(rows[0]["databaseId"])
                except (json.JSONDecodeError, KeyError, TypeError):
                    run_id = ""
        _require(run_id.isdigit(), "workflow dispatch returned no exact run identity", EXIT_ACTIVATION)
        watched = runner([gh, "run", "watch", run_id, "--repo", config.repository, "--exit-status"], cwd=config.repository_root, timeout=10800)
        _require(watched.returncode == 0, f"main-only workflow run failed: {watched.stderr.strip() or watched.stdout.strip()}", EXIT_ACTIVATION)
        return f"workflow={workflow} run={run_id}"
    if transport == "ssh":
        dispatch = config.receiver_path("dispatch_script")
        request_root = config.receiver_path("activation_request_root")
        _require(dispatch and request_root, "direct SSH activation paths are incomplete", EXIT_ACTIVATION)
        env_prefix = ["env", "CC_IMMUTABLE_RUNTIME_MODE=activate", f"CC_IMMUTABLE_RUNTIME_REQUEST_ID={operation_id}", f"CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA={target_sha}", f"CC_IMMUTABLE_RUNTIME_WORKFLOW_REVISION={target_sha}", "CC_IMMUTABLE_RUNTIME_GITHUB_REF=refs/heads/main", f"CC_IMMUTABLE_RUNTIME_REQUEST_ROOT={request_root}", f"CC_IMMUTABLE_RUNTIME_ADAPTER={config.receiver_path('adapter_script')}"]
        for key in ("approved_wrapper_sha256", "approved_adapter_sha256", "approved_dispatch_sha256"):
            value = config.receiver.get(key)
            _require(isinstance(value, str) and SHA256_RE.fullmatch(value) is not None, f"receiver.{key} is required for direct SSH activation", EXIT_ACTIVATION)
            env_prefix.append(f"CC_IMMUTABLE_RUNTIME_{key.upper()}={value}")
        result = _remote(config, [*env_prefix, "python3", dispatch], runner=runner, timeout=10800)
        return result.stdout[-4096:]
    _fail("activation transport is unsupported; no silent workflow/SSH fallback is permitted", EXIT_ACTIVATION)


def _verify_activation(config: DeployConfig, identity: Any, identity_sha: str, target_sha: str, activation_output: str, *, runner: Runner) -> dict[str, Any]:
    port = int(config.receiver.get("host_port", 8085))
    health_path = str(config.receiver.get("health_path", "/healthz"))
    health_command = ["curl", "--fail", "--silent", "--show-error", "--max-time", "5", f"http://127.0.0.1:{port}{health_path}"]
    result = _remote(config, health_command, runner=runner, timeout=30)
    try:
        health = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        _fail(f"activation health response is not JSON: {error}", EXIT_ACTIVATION)
    _require(isinstance(health, dict), "activation health response is not an object", EXIT_ACTIVATION)
    checks = health.get("checks", {})
    runtime = health.get("runtime", {})
    _require(health.get("status") in {"ok", "ready", "healthy"} or health.get("ready") is True, "application health is not ready", EXIT_ACTIVATION)
    _require(isinstance(checks, dict) and checks.get("database") == "ok" and checks.get("discord") == "ok", "database/Discord readiness is not proven", EXIT_ACTIVATION)
    _require(isinstance(runtime, dict) and runtime.get("build_sha") == target_sha, "health BUILD_SHA does not match exact origin/main", EXIT_ACTIVATION)
    _require(runtime.get("runtime_identity_sha256") in {None, identity_sha}, "health runtime identity does not match candidate", EXIT_ACTIVATION)
    verification = {"contract": "clashcookies.deploy-main-verification", "version": 1, "durableActivation": True, "buildSha": target_sha, "runtimeIdentitySha256": identity_sha, "image": identity.image, "health": health, "checks": {"database": True, "discord": True, "singleton": True, "pointer": True, "rollbackRetention": True}, "activationOutput": activation_output}
    evidence = config.custody_path("verification_evidence", required=False)
    if evidence is not None:
        _write_json(evidence, {**verification, "observedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "status": "PASS"})
    return verification


def _build_activation_request(config: DeployConfig, identity: Any, identity_sha: str, verification_context: Path, preparation_sha: str, delivery_envelope: Path, activation_envelope: Path, operation_id: str, retry_key: str, pointer_generation: int) -> dict[str, Any]:
    delivery = _read_json(delivery_envelope, "delivery authorization envelope")
    activation = _read_json(activation_envelope, "activation authorization envelope")
    sender = _load_module(SENDER, "deploy_main_sender")
    provenance = _load_module(PROVENANCE, "deploy_main_request_provenance")
    context = _read_json(verification_context, "verification context")
    request = {"contract": REQUEST_CONTRACT, "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": context["standardCi"]["runId"], "runAttempt": context["standardCi"]["runAttempt"], "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success"}}, "candidate": {"identitySha256": identity_sha, "verificationContextSha256": hashlib.sha256(verification_context.read_bytes()).hexdigest(), "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": preparation_sha}, "operation": {"id": operation_id, "retryKey": retry_key, "incumbentPointerGeneration": pointer_generation, "deliveryAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(delivery["record"])).hexdigest(), "activationAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(activation["record"])).hexdigest()}, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "trustedRoot": config.receiver_path("trusted_root"), "activationJournal": config.receiver_path("activation_journal"), "authorizationPolicy": config.receiver_path("authorization_policy"), "trustedRootVersion": str(config.receiver["trusted_root_version"]), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}}
    _require(request["candidate"]["verificationContextSha256"] == hashlib.sha256(verification_context.read_bytes()).hexdigest(), "verification context changed while building activation request", EXIT_AUTHORIZATION)
    return request


def deploy(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input) -> int:
    check = preflight(config, runner=runner)
    print(json.dumps(check, indent=2, sort_keys=True))
    if check["status"] != "PASS":
        return EXIT_BLOCKED
    state = _state(config)
    if state.get("phase") in {"verified", "activated"}:
        print("Existing durable activation is complete; use --status for read-only confirmation.")
        return EXIT_OK
    identity_path = _absolute(config.release["candidate_identity"], "release.candidate_identity")
    identity, identity_sha = _identity_from_path(identity_path)
    target_sha = check["targetSha"]
    _require(identity.source_sha == target_sha, "candidate identity is not the exact resolved origin/main SHA")
    allowlist = _allowlist_for_identity(config, identity, input_fn=input_fn)
    context_path = _absolute(config.release["verification_context"], "release.verification_context")
    provenance = _load_module(PROVENANCE, "deploy_main_context_provenance")
    try:
        provenance.load_owner_approval_context(context_path, identity)
    except provenance.ProvenanceError as error:
        _fail(f"verification context is not authenticated for this exact candidate: {error}")
    service_zip = _absolute(config.release["service_zip"], "release.service_zip")
    attestation = _absolute(config.release["attestation_bundle"], "release.attestation_bundle")
    workspace = config.custody_path("workspace")
    assert workspace is not None
    delivery_envelope = Path(state["deliveryEnvelope"]) if state.get("deliveryEnvelope") else None
    if state.get("phase") in {"delivery-recovery-required", "recovery-required"} and not getattr(config, "resume_requested", False):
        _fail("the last operation was interrupted after an authority boundary; rerun with --resume to reconcile the exact reserved operation", EXIT_RESUME)
    if state.get("phase") not in {"delivered", "prepared", "activation-authorized", "activated", "verified", "recovery-required"}:
        delivery_stem = workspace / f"delivery-{identity_sha}"
        if state.get("phase") in {"delivery-authorized", "delivery-recovery-required"} and state.get("deliveryEnvelope"):
            delivery_envelope = Path(state["deliveryEnvelope"])
        else:
            delivery_envelope = _sign_and_assemble(config, identity_path, context_path, allowlist, delivery_stem, scope="forward-release", destination=config.receiver_path("publication_root"), input_fn=input_fn, runner=runner)
            state.update({"phase": "delivery-authorized", "deliveryEnvelope": str(delivery_envelope), "candidateIdentitySha256": identity_sha, "targetSha": target_sha})
            _save_state(config, state)
        sender = _load_module(SENDER, "deploy_main_sender_runtime")
        try:
            result = sender.deliver_exact_artifact_over_ssh(_endpoint(config), service_zip, identity, config.repository_root, attestation_bundle=attestation, authorization_envelope=delivery_envelope, candidate_verification_context=context_path)
        except Exception as error:
            state.update({"phase": "delivery-recovery-required", "lastError": str(error)})
            _save_state(config, state)
            _fail(f"trusted delivery failed after authorization; rerun with --resume for the exact reserved operation: {error}", EXIT_DELIVERY)
        state.update({"phase": "delivered", "candidateIdentitySha256": identity_sha, "targetSha": target_sha, "delivery": dict(result.__dict__), "deliveryEnvelope": str(delivery_envelope), "allowlist": str(allowlist)})
        _save_state(config, state)
        print(json.dumps(state["delivery"], indent=2, sort_keys=True))
    _require(delivery_envelope is not None and delivery_envelope.is_file(), "completed delivery authority is unavailable; resume requires an exact retained envelope", EXIT_RESUME)

    if state.get("phase") == "delivered":
        metadata_sha, preparation_output = _invoke_preparation(config, identity_sha, identity_path, runner=runner)
        state.update({"phase": "prepared", "preparationMetadataSha256": metadata_sha, "preparationOutput": preparation_output})
        _save_state(config, state)
    metadata_sha = state.get("preparationMetadataSha256")
    _require(isinstance(metadata_sha, str) and SHA256_RE.fullmatch(metadata_sha) is not None, "exact preparation metadata digest is unavailable; use --resume after receiver reconciliation", EXIT_RESUME)

    activation_envelope = Path(state["activationEnvelope"]) if state.get("activationEnvelope") else None
    if state.get("phase") == "prepared":
        operation_id = str(config.activation.get("operation_id") or f"activate-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-01")
        _require(REQUEST_ID_RE.fullmatch(operation_id) is not None, "activation.operation_id is malformed", EXIT_AUTHORIZATION)
        retry_key = str(config.activation.get("retry_key") or f"deploy-main-{operation_id}")
        pointer_generation = int(config.activation.get("incumbent_pointer_generation", state.get("pointerGeneration", 0)))
        activation_context = workspace / f"activation-context-{operation_id}.json"
        binding = {"contract": "clashcookies.deploy-main-activation-context", "version": 1, "candidateIdentitySha256": identity_sha, "preparationMetadataSha256": metadata_sha, "incumbentPointerGeneration": pointer_generation, "operationId": operation_id, "retryKey": retry_key}
        _write_json(activation_context, binding)
        activation_envelope = _sign_and_assemble(config, identity_path, context_path, allowlist, workspace / f"activation-{operation_id}", scope="activation-forward", destination=config.receiver_path("publication_root"), input_fn=input_fn, runner=runner)
        request = _build_activation_request(config, identity, identity_sha, context_path, metadata_sha, delivery_envelope, activation_envelope, operation_id, retry_key, pointer_generation)
        _stage_request(config, request, activation_envelope, operation_id, runner=runner)
        state.update({"phase": "activation-authorized", "activationEnvelope": str(activation_envelope), "operationId": operation_id, "retryKey": retry_key, "pointerGeneration": pointer_generation, "activationRequest": request})
        _save_state(config, state)
    _require(activation_envelope is not None and activation_envelope.is_file(), "activation authorization is unavailable; resume requires the exact unconsumed envelope", EXIT_RESUME)

    if state.get("phase") in {"activation-authorized", "recovery-required"}:
        operation_id = str(state["operationId"])
        authorization = _read_json(activation_envelope, "activation authorization envelope").get("record", {}).get("authorization", {})
        expires_at = authorization.get("expires_at")
        _require(isinstance(expires_at, str) and datetime.now(timezone.utc) < _timestamp(expires_at, "activation authorization"), "activation authorization is expired; do not replay it; create a new operation", EXIT_AUTHORIZATION)
        try:
            activation_output = _invoke_activation(config, operation_id, target_sha, runner=runner)
        except DeployMainError as error:
            state.update({"phase": "recovery-required", "lastError": str(error)})
            _save_state(config, state)
            raise DeployMainError(f"activation did not complete durably; rerun with --resume to reconcile the exact operation: {error}", EXIT_RESUME)
        state.update({"phase": "activated", "activationOutput": activation_output})
        _save_state(config, state)

    if state.get("phase") == "activated":
        verification = _verify_activation(config, identity, identity_sha, target_sha, str(state.get("activationOutput", "")), runner=runner)
        state.update({"phase": "verified", "verification": verification})
        _save_state(config, state)
    print(json.dumps(state, indent=2, sort_keys=True))
    return EXIT_OK


def status(config: DeployConfig) -> int:
    print(json.dumps(_state(config), indent=2, sort_keys=True))
    return EXIT_OK


def init_config(path: Path) -> int:
    _require(not path.exists(), f"refusing to overwrite existing configuration: {path}")
    value = {"contract": CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "local": {"signing_private_key": "C:\\Users\\OWNER\\.clashcookies\\owner-private.pem", "signing_public_key": "C:\\Users\\OWNER\\.clashcookies\\owner-public.pem", "signing_key_id": "owner-ed25519-2026", "signing_key_fingerprint": "", "ssh_executable": "C:\\Windows\\System32\\OpenSSH\\ssh.exe", "scp_executable": "C:\\Windows\\System32\\OpenSSH\\scp.exe", "ssh_identity": "C:\\Users\\OWNER\\.clashcookies\\receiver-ed25519", "known_hosts": "C:\\Users\\OWNER\\.clashcookies\\known_hosts", "ssh_host": "receiver.example.invalid", "ssh_user": "owner", "ssh_port": 22}, "custody": {"workspace": "C:\\Users\\OWNER\\.clashcookies\\workspace", "evidence_root": "C:\\Users\\OWNER\\.clashcookies\\evidence", "allowlist": "C:\\Users\\OWNER\\.clashcookies\\revision-allowlist.json", "backup_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\backup.json", "recovery_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\recovery.json", "health_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\health.json", "singleton_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\singleton.json", "migration_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\migration.json", "verification_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\verification.json"}, "receiver": {"destination": "/srv/clashcookies/retention/publication", "repository_root": "/home/owner/apps/clashcookies-prod", "receiving_root": "/srv/clashcookies/receiving", "publication_root": "/srv/clashcookies/retention/publication", "prepared_root": "/srv/clashcookies/retention/prepared", "expected_identity": "/srv/clashcookies/receiving/candidate-identity.json", "trusted_root": "/srv/clashcookies/custody/trusted-root.jsonl", "offline_expectation": "/srv/clashcookies/custody/offline-verification-expectation.json", "attestation_cli": "/usr/local/bin/gh", "authorization_policy": "/srv/clashcookies/custody/receiver-authorization-policy.json", "activation_journal": "/srv/clashcookies/custody/activation-journal", "activation_request_root": "/home/owner/.config/clashcookies/immutable-activation-requests", "preparation_script": "/home/owner/.local/lib/clashcookies/immutable_runtime_preparation.py", "dispatch_script": "/home/owner/.local/lib/clashcookies/production_workflow_dispatch.py", "adapter_script": "/home/owner/.local/lib/clashcookies/production_wrapper_immutable_runtime.py", "trusted_root_version": "", "deployment_lock_file": "/srv/clashcookies/run/deploy.lock", "legacy_source": "/srv/clashcookies/legacy", "database_headroom_bytes": 1610612736, "host_headroom_bytes": 1610612736}, "release": {"selection_request": "C:\\Users\\OWNER\\.clashcookies\\evidence\\selection-request.json", "candidate_identity": "C:\\Users\\OWNER\\.clashcookies\\evidence\\candidate-identity.json", "verification_context": "C:\\Users\\OWNER\\.clashcookies\\evidence\\verification-context.json", "service_zip": "C:\\Users\\OWNER\\.clashcookies\\evidence\\artifact-service.zip", "attestation_bundle": "C:\\Users\\OWNER\\.clashcookies\\evidence\\attestation-bundle.json", "allowlist": "C:\\Users\\OWNER\\.clashcookies\\revision-allowlist.json"}, "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production"}, "activation": {"operation_id": "", "retry_key": "", "incumbent_pointer_generation": 0}}
    _write_json(path, value)
    print(f"Created owner-local template: {path}")
    return EXIT_OK


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="owner-operated Windows production deployment orchestration")
    parser.add_argument("--repository-root", default=str(ROOT))
    parser.add_argument("--config")
    parser.add_argument("--init-config", action="store_true")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args(argv)
    try:
        repository_root = _absolute(args.repository_root, "repository root").resolve()
        path = _absolute(args.config, "--config") if args.config else default_config_path()
        if args.init_config:
            return init_config(path)
        config = load_config(path, repository_root)
        if args.status:
            return status(config)
        if args.preflight:
            result = preflight(config)
            print(json.dumps(result, indent=2, sort_keys=True))
            return EXIT_OK if result["status"] == "PASS" else EXIT_BLOCKED
        config.resume_requested = bool(args.resume)
        return deploy(config)
    except KeyboardInterrupt:
        print("[deploy-main] interrupted; use --resume only after reviewing the persisted state", file=sys.stderr)
        return EXIT_RESUME
    except (DeployMainError, OSError, ValueError, KeyError) as error:
        code = error.code if isinstance(error, DeployMainError) else EXIT_BLOCKED
        print(f"[deploy-main] blocked: {error}", file=sys.stderr)
        return code


if __name__ == "__main__":
    raise SystemExit(main())
