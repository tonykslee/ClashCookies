#!/usr/bin/env python3
"""Thin owner-operated orchestration for the existing immutable release path.

This module owns only Windows-side coordination and sanitized local evidence.
Candidate provenance, trusted delivery, immutable preparation, operational
binding, activation, replay, lifecycle, rollback, and retention remain owned
by the existing deployment modules and receiver.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import time
from typing import Any, Callable, Sequence


ROOT = Path(__file__).resolve().parents[1]
PROVENANCE_PATH = ROOT / "scripts" / "runtime_artifact_provenance.py"
SENDER_PATH = ROOT / "scripts" / "trusted_ssh_artifact_delivery.py"
CONFIG_ENV = "CC_DEPLOY_PROD_CONFIG"
CONFIG_RELATIVE = Path(".clashcookies") / "deploy-main.json"
CONFIG_CONTRACT = "clashcookies.deploy-main-config"
EVIDENCE_CONTRACT = "clashcookies.deploy-prod-evidence"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MAX_OUTPUT = 32 * 1024

EXIT_OK = 0
EXIT_BLOCKED = 2
EXIT_DECLINED = 3
EXIT_AUTHORIZATION = 4
EXIT_DELIVERY = 5
EXIT_ACTIVATION = 6
EXIT_RECONCILIATION = 7


class DeployProdError(RuntimeError):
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
    raise DeployProdError(message, code)


def _require(condition: bool, message: str, code: int = EXIT_BLOCKED) -> None:
    if not condition:
        _fail(message, code)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"value is not canonical JSON: {error}")


def _read_json(path: Path, label: str) -> dict[str, Any]:
    _require(path.is_file() and not path.is_symlink(), f"{label} is unavailable")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is unreadable: {error}")
    _require(isinstance(value, dict), f"{label} must be an object")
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
    _require(path.is_absolute(), f"{label} must be absolute")
    return path


def _is_reparse(path: Path) -> bool:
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


def _safe_local(path: Path, label: str, *, directory: bool | None = None, required: bool = True) -> None:
    _require(path.is_absolute(), f"{label} must be absolute")
    if not path.exists():
        _require(not required, f"{label} is missing")
        return
    _require(not _is_reparse(path), f"{label} is a link or reparse point")
    if directory is True:
        _require(path.is_dir(), f"{label} is not a directory")
    if directory is False:
        _require(path.is_file(), f"{label} is not a file")


def _remote_path(value: Any, label: str) -> str:
    _require(isinstance(value, str) and re.fullmatch(r"/[A-Za-z0-9_./:-]*", value) is not None, f"{label} must be a normalized absolute POSIX path")
    parsed = PurePosixPath(value)
    _require(parsed.is_absolute() and posixpath.normpath(value) == value and ".." not in parsed.parts, f"{label} must be a normalized absolute POSIX path")
    return value


def _run(command: Sequence[str], *, cwd: Path | None = None, timeout: int = 60, input_text: str | None = None) -> CommandResult:
    try:
        result = subprocess.run(list(command), cwd=str(cwd) if cwd else None, input=input_text, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return CommandResult(1, "", str(error))
    return CommandResult(result.returncode, result.stdout[-MAX_OUTPUT:], result.stderr[-MAX_OUTPUT:])


def _safe_failure(label: str, result: CommandResult) -> str:
    # Never echo command output: SSH, signing, and GitHub tools may include
    # operator-local paths or credential-bearing diagnostics.
    return f"{label} failed with exit code {result.returncode}"


def _load_module(path: Path, name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    _require(spec is not None and spec.loader is not None, f"unable to load {name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _timestamp(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        _fail(f"timestamp is malformed: {error}")
    _require(parsed.tzinfo is not None, "timestamp must include a timezone")
    return parsed.astimezone(timezone.utc)


def _now_stamp() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class DeployConfig:
    def __init__(self, value: dict[str, Any], path: Path, repository_root: Path) -> None:
        _require(value.get("contract") == CONFIG_CONTRACT and value.get("version") == 1, "owner-local configuration contract is unsupported")
        self.value = value
        self.path = path
        self.repository_root = repository_root.resolve()
        self.local = value.get("local") if isinstance(value.get("local"), dict) else {}
        self.receiver = value.get("receiver") if isinstance(value.get("receiver"), dict) else {}
        self.custody = value.get("custody") if isinstance(value.get("custody"), dict) else {}
        self.transport = value.get("transport") if isinstance(value.get("transport"), dict) else {}
        self.activation = value.get("activation") if isinstance(value.get("activation"), dict) else {}

    @property
    def repository(self) -> str:
        value = self.value.get("repository")
        _require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", value) is not None, "repository is malformed")
        return value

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
        return _remote_path(value, f"receiver.{name}")


def default_config_path() -> Path:
    configured = os.environ.get(CONFIG_ENV)
    if configured:
        return _absolute(configured, CONFIG_ENV)
    profile = os.environ.get("USERPROFILE") or os.environ.get("HOME")
    _require(isinstance(profile, str) and profile != "", "USERPROFILE is required to locate owner-local configuration")
    return Path(profile) / CONFIG_RELATIVE


def load_config(path: Path, repository_root: Path) -> DeployConfig:
    try:
        path.resolve().relative_to(repository_root.resolve())
    except ValueError:
        pass
    else:
        _fail("owner-local configuration must remain outside the repository")
    return DeployConfig(_read_json(path, "owner-local configuration"), path, repository_root)


def _validate_config(config: DeployConfig) -> list[str]:
    blockers: list[str] = []
    def capture(action: Callable[[], None]) -> None:
        try:
            action()
        except DeployProdError as error:
            blockers.append(str(error))

    capture(lambda: _require(config.repository == "tonykslee/ClashCookies", "repository is not the approved repository"))
    capture(lambda: _safe_local(config.repository_root, "repository root", directory=True))
    for name in ("workspace", "evidence_root"):
        def check_custody_path(name: str = name) -> None:
            path = config.custody_path(name)
            _safe_local(path, f"custody.{name}", directory=True)
            try:
                path.resolve().relative_to(config.repository_root)
            except ValueError:
                return
            _fail(f"custody.{name} must remain outside the repository")
        capture(check_custody_path)
    for name in ("allowlist", "known_hosts", "ssh_identity", "signing_private_key", "signing_public_key"):
        capture(lambda name=name: _safe_local(config.local_path(name) if name in config.local else config.custody_path(name), name, directory=False))
    for name in ("ssh_executable", "openssl_executable", "gh_executable", "git_executable", "python_executable"):
        def check_executable(name: str = name) -> None:
            value = config.local.get(name)
            _require(isinstance(value, str) and value != "", f"local.{name} is required")
            if Path(value).is_absolute():
                _safe_local(Path(value), f"local.{name}", directory=False)
            else:
                _require(shutil.which(value) is not None, f"local.{name} is unavailable")
        capture(check_executable)
    capture(lambda: _require(isinstance(config.local.get("ssh_host"), str) and bool(re.fullmatch(r"[A-Za-z0-9._-]+", config.local["ssh_host"])), "local.ssh_host is required and malformed"))
    capture(lambda: _require(isinstance(config.local.get("ssh_user"), str) and bool(re.fullmatch(r"[A-Za-z0-9._-]+", config.local["ssh_user"])), "local.ssh_user is required and malformed"))
    capture(lambda: _require(type(config.local.get("ssh_port", 22)) is int and 1 <= config.local.get("ssh_port", 22) <= 65535, "local.ssh_port is malformed"))
    capture(lambda: _require(config.transport.get("delivery", "ssh") == "ssh", "delivery transport must remain trusted SSH"))
    capture(lambda: _require(config.transport.get("activation", "workflow") == "workflow", "activation transport must be workflow; direct SSH fallback is not supported"))
    capture(lambda: _require(isinstance(config.transport.get("workflow_name", "Deploy Production"), str), "workflow name is malformed"))
    for name in ("destination", "repository_root", "receiving_root", "publication_root", "prepared_root", "expected_identity", "trusted_root", "offline_expectation", "attestation_cli", "authorization_policy", "activation_journal", "activation_request_root", "preparation_script", "dispatch_script", "adapter_script", "deployment_lock_file", "legacy_source"):
        capture(lambda name=name: config.receiver_path(name))
    capture(lambda: _require(SHA256_RE.fullmatch(str(config.local.get("signing_key_fingerprint", ""))) is not None, "local.signing_key_fingerprint is required"))
    capture(lambda: _require(isinstance(config.local.get("signing_key_id"), str) and config.local["signing_key_id"], "local.signing_key_id is required"))
    capture(lambda: _require(isinstance(config.receiver.get("trusted_root_version"), str) and re.fullmatch(r"[0-9a-f]{16,64}", config.receiver["trusted_root_version"]) is not None, "receiver.trusted_root_version is required"))
    return blockers


def _git_origin_main_sha(config: DeployConfig, runner: Runner) -> str:
    executable = str(config.local.get("git_executable", "git"))
    result = runner([executable, "ls-remote", "--exit-code", "origin", "refs/heads/main"], cwd=config.repository_root, timeout=30)
    _require(result.returncode == 0, _safe_failure("origin/main resolution", result))
    match = re.fullmatch(r"([0-9a-f]{40})\s+refs/heads/main\s*", result.stdout.strip(), re.IGNORECASE)
    _require(match is not None, "origin/main returned an unexpected ref")
    return match.group(1).lower()


def _gh_json(config: DeployConfig, endpoint: str, runner: Runner, *, timeout: int = 60) -> Any:
    result = runner([str(config.local.get("gh_executable", "gh")), "api", endpoint], cwd=config.repository_root, timeout=timeout)
    _require(result.returncode == 0, _safe_failure("GitHub API request", result))
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("GitHub API returned malformed JSON")


def _run_candidates(config: DeployConfig, workflow: str, target_sha: str, runner: Runner) -> dict[str, Any]:
    endpoint = f"repos/{config.repository}/actions/workflows/{workflow}/runs?branch=main&event=push&per_page=100"
    value = _gh_json(config, endpoint, runner)
    rows = value.get("workflow_runs") if isinstance(value, dict) else None
    _require(isinstance(rows, list), "GitHub workflow run listing is malformed")
    matches = [row for row in rows if isinstance(row, dict) and row.get("head_sha") == target_sha and row.get("event") == "push" and row.get("head_branch") == "main" and row.get("status") == "completed" and row.get("conclusion") == "success"]
    _require(len(matches) == 1, f"successful {workflow} run for origin/main is missing or ambiguous")
    return matches[0]


def _selection_request(provenance: Any, config: DeployConfig, target_sha: str, candidate_run: dict[str, Any], standard_run: dict[str, Any]) -> dict[str, Any]:
    run_id = candidate_run.get("id")
    attempt = candidate_run.get("run_attempt")
    _require(type(run_id) is int and run_id > 0 and type(attempt) is int and attempt > 0, "candidate run identity is malformed")
    return {
        "repository": config.repository,
        "repository_id": provenance.RELEASE_REPOSITORY_ID,
        "repository_owner_id": provenance.RELEASE_REPOSITORY_OWNER_ID,
        "source_ref": provenance.RELEASE_SOURCE_REF,
        "source_sha": target_sha,
        "event": provenance.RELEASE_EVENT,
        "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW,
        "signer_revision": target_sha,
        "producer_revision": target_sha,
        "run_id": run_id,
        "run_attempt": attempt,
        "standard_ci_run_id": standard_run.get("id"),
        "standard_ci_run_attempt": standard_run.get("run_attempt"),
        "artifact_name": provenance.expected_artifact_name(run_id, attempt),
        "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        "archive_name": f"clashcookies-runtime-{target_sha}.tar.gz",
        "platform": provenance.RELEASE_PLATFORM,
        "image": provenance.RELEASE_IMAGE,
        "image_digest": provenance.RELEASE_IMAGE.split("@", 1)[1],
        "authorization_context": provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        "run_head_repository": config.repository,
        "run_head_repository_id": provenance.RELEASE_REPOSITORY_ID,
        "run_head_repository_owner_id": provenance.RELEASE_REPOSITORY_OWNER_ID,
        "run_head_ref": provenance.RELEASE_SOURCE_REF,
        "run_head_sha": target_sha,
        "pull_request_number": None,
        "pull_request_head_sha": None,
        "pull_request_head_ref": None,
        "pull_request_base_sha": None,
        "pull_request_base_ref": None,
    }


def resolve_candidate(config: DeployConfig, workspace: Path, runner: Runner = _run) -> dict[str, Any]:
    provenance = _load_module(PROVENANCE_PATH, "deploy_prod_provenance")
    target_sha = _git_origin_main_sha(config, runner)
    standard_run = _run_candidates(config, ".github/workflows/ci.yml", target_sha, runner)
    candidate_run = _run_candidates(config, ".github/workflows/runtime-artifact.yml", target_sha, runner)
    request = _selection_request(provenance, config, target_sha, candidate_run, standard_run)
    selection_path = workspace / "selection-request.json"
    _write_json(selection_path, request)
    allowlist = _read_json(config.local_path("allowlist"), "revision allowlist")
    try:
        revision_allowlist = provenance.authorization_revision_allowlist_from_json(allowlist)
        parsed = provenance.selection_request_from_json(request)
        identity, selection, context, context_digest = provenance.verify_completed_candidate_selection(
            parsed,
            service_zip_output=workspace / "artifact-service.zip",
            attestation_bundle_output=workspace / "attestation-bundle.json",
            revision_allowlist=revision_allowlist,
        )
    except (provenance.ProvenanceError, TypeError, OSError) as error:
        _fail(f"exact candidate verification refused: {error}")
    identity_path = workspace / "candidate-identity.json"
    context_path = workspace / "verification-context.json"
    identity_path.write_bytes(provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n")
    context_path.write_bytes(provenance._canonical_json(context) + b"\n")
    identity_digest = provenance._identity_fingerprint(identity)
    return {"targetSha": target_sha, "identity": identity, "identityPath": identity_path, "contextPath": context_path, "identityDigest": identity_digest, "contextDigest": context_digest, "serviceZip": workspace / "artifact-service.zip", "attestation": workspace / "attestation-bundle.json", "selection": selection, "candidateRun": {"id": candidate_run["id"], "attempt": candidate_run["run_attempt"]}, "standardCiRun": {"id": standard_run["id"], "attempt": standard_run["run_attempt"]}}


def _confirm(prompt: str, input_fn: Callable[[str], str]) -> bool:
    try:
        return input_fn(prompt).strip().lower() in {"y", "yes"}
    except EOFError:
        return False


def _ssh_args(config: DeployConfig, *, scp: bool = False) -> list[str]:
    executable = str(config.local.get("scp_executable" if scp else "ssh_executable", "scp" if scp else "ssh"))
    known_hosts = config.local_path("known_hosts")
    identity = config.local_path("ssh_identity")
    _require(known_hosts is not None and identity is not None, "SSH trust files are required", EXIT_AUTHORIZATION)
    host = f"{config.local.get('ssh_user')}@{config.local.get('ssh_host')}"
    args = [executable, "-F", "none", "-o", "BatchMode=yes", "-o", "RequestTTY=no", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ControlMaster=no", "-o", "GlobalKnownHostsFile=none", "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known_hosts}", "-o", f"IdentityFile={identity}", "-o", "IdentitiesOnly=yes", "-o", "ConnectionAttempts=1", "-o", f"ConnectTimeout={int(config.local.get('ssh_connect_timeout_seconds', 10))}"]
    args.extend(["-P" if scp else "-p", str(int(config.local.get("ssh_port", 22)))])
    if not scp:
        args.append(host)
    return args


def _remote(config: DeployConfig, command: Sequence[str], runner: Runner, *, timeout: int = 1800, input_text: str | None = None) -> CommandResult:
    args = _ssh_args(config)
    args.append(" ".join(shlex.quote(str(part)) for part in command))
    result = runner(args, cwd=config.repository_root, timeout=timeout, input_text=input_text)
    _require(result.returncode == 0, _safe_failure("receiver operation", result), EXIT_RECONCILIATION)
    return result


def _remote_shell(config: DeployConfig, command: str, runner: Runner, *, timeout: int = 1800) -> CommandResult:
    """Run one locally constructed, path-quoted receiver shell expression."""
    args = _ssh_args(config)
    args.append(command)
    result = runner(args, cwd=config.repository_root, timeout=timeout)
    _require(result.returncode == 0, _safe_failure("receiver operation", result), EXIT_RECONCILIATION)
    return result


def _write_manifest(workspace: Path, manifest: dict[str, Any]) -> None:
    manifest.setdefault("contract", EVIDENCE_CONTRACT)
    manifest.setdefault("version", 1)
    manifest["updatedAt"] = _now_stamp()
    _write_json(workspace / "orchestration.json", manifest)


def _prepare_authorization(provenance: Any, identity: Any, *, authorization_id: str, scope: str, verification_digest: str, destination: str | None, verification_completed_at: str | None, config: DeployConfig, workspace: Path, input_fn: Callable[[str], str], runner: Runner) -> Path:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    record = provenance.prepare_owner_authorization_record(identity, authorization_id=authorization_id, issued_at=now.isoformat().replace("+00:00", "Z"), expires_at=(now + timedelta(hours=24)).isoformat().replace("+00:00", "Z"), signing_key_id=str(config.local["signing_key_id"]), scope=scope, verification_context_sha256=verification_digest, delivery_destination=destination, verification_completed_at=verification_completed_at)
    stem = workspace / f"{scope}-{authorization_id}"
    record_path = stem.with_name(stem.name + "-record.json")
    signature_path = stem.with_name(stem.name + "-record.sig")
    envelope_path = stem.with_name(stem.name + "-envelope.json")
    record_path.write_bytes(provenance._canonical_json(record) + b"\n")
    _require(_confirm(f"Sign and authorize {scope} for this exact release? [y/N] ", input_fn), f"owner declined {scope} authorization", EXIT_DECLINED)
    private_key = config.local_path("signing_private_key")
    public_key = config.local_path("signing_public_key")
    allowlist_path = config.local_path("allowlist")
    _require(private_key is not None and public_key is not None and allowlist_path is not None, "signing custody is incomplete", EXIT_AUTHORIZATION)
    result = runner([str(config.local.get("openssl_executable", "openssl")), "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], cwd=config.repository_root, timeout=60)
    _require(result.returncode == 0, _safe_failure("owner signing", result), EXIT_AUTHORIZATION)
    signature = signature_path.read_bytes()
    _require(len(signature) == 64, "owner signing returned an invalid Ed25519 signature", EXIT_AUTHORIZATION)
    envelope = provenance.assemble_owner_authorization_envelope(record, signature, str(config.local["signing_key_id"]))
    trust = provenance.AuthorizationTrustConfig(public_key, str(config.local["signing_key_id"]), str(config.local["signing_key_fingerprint"]), config.repository_root)
    revision_allowlist = provenance.authorization_revision_allowlist_from_json(_read_json(allowlist_path, "revision allowlist"))
    provenance.verify_signed_authorization_record(envelope, trust, identity, revision_allowlist)
    envelope_path.write_bytes(provenance._canonical_json(envelope) + b"\n")
    return envelope_path


def _endpoint(config: DeployConfig, sender: Any) -> Any:
    return sender.SshDeliveryEndpoint(host=str(config.local["ssh_host"]), user=str(config.local["ssh_user"]), known_hosts=config.local_path("known_hosts"), identity_file=config.local_path("ssh_identity"), destination=config.receiver_path("destination"), remote_repository_root=config.receiver_path("repository_root"), remote_receiving_root=config.receiver_path("receiving_root"), remote_publication_root=config.receiver_path("publication_root"), remote_expected_identity=config.receiver_path("expected_identity"), remote_trusted_root=config.receiver_path("trusted_root"), remote_offline_expectation=config.receiver_path("offline_expectation"), remote_attestation_cli=config.receiver_path("attestation_cli"), remote_authorization_policy=config.receiver_path("authorization_policy"), port=int(config.local.get("ssh_port", 22)), connect_timeout_seconds=int(config.local.get("ssh_connect_timeout_seconds", 10)), execution_timeout_seconds=int(config.local.get("ssh_execution_timeout_seconds", 10800)), ssh_executable=str(config.local.get("ssh_executable", "ssh")))


def _invoke_preparation(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> tuple[str, str]:
    command = [str(config.receiver.get("receiver_python_executable", "python3")), config.receiver_path("preparation_script"), "prepare", "--publication-root", config.receiver_path("publication_root"), "--prepared-root", config.receiver_path("prepared_root"), "--repository-root", config.receiver_path("repository_root"), "--identity-sha256", candidate["identityDigest"], "--identity-file", config.receiver_path("expected_identity"), "--authorization-policy", config.receiver_path("authorization_policy"), "--trusted-root", config.receiver_path("trusted_root"), "--trusted-root-version", str(config.receiver["trusted_root_version"]), "--legacy-source", config.receiver_path("legacy_source"), "--deployment-lock-file", config.receiver_path("deployment_lock_file"), "--database-headroom-bytes", str(int(config.receiver.get("database_headroom_bytes", 0))), "--host-headroom-bytes", str(int(config.receiver.get("host_headroom_bytes", 0)))]
    result = _remote(config, command, runner, timeout=1800)
    try:
        payload = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        _fail("immutable preparation did not return structured metadata", EXIT_RECONCILIATION)
    metadata = payload.get("metadata_sha256") or payload.get("metadataSha256")
    _require(isinstance(metadata, str) and SHA256_RE.fullmatch(metadata) is not None, "immutable preparation returned no exact metadata digest", EXIT_RECONCILIATION)
    return metadata, "receiver preparation completed; output retained locally without raw command output"


_BINDING_PROBE = r'''import hashlib, json, os, sys
from pathlib import Path
sys.path.insert(0, os.environ["CC_RECEIVER_MODULE_ROOT"])
import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import production_wrapper_immutable_runtime as wrapper

tx, config, stack, identity, _envelope, store = wrapper._transaction("activate")
try:
    identity_sha = os.environ["CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256"]
    metadata_sha = os.environ["CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256"]
    tx.verify_prepared_candidate(identity_sha, metadata_sha)
    plan = wrapper._migration_plan(tx, identity_sha, metadata_sha, env_file=config.env_file, docker=lifecycle.DockerClient(), network=config.network)
    state = store.load()
    active = state.get("active_release")
    rollback = active or retention.LEGACY_BASELINE_ID
    binding = activation.activation_binding(operation_id=os.environ["CC_IMMUTABLE_RUNTIME_OPERATION_ID"], retry_key=os.environ["CC_IMMUTABLE_RUNTIME_RETRY_KEY"], candidate_release=identity_sha, preparation_metadata_sha256=metadata_sha, incumbent_release=active, previous_known_good_release=state.get("previous_known_good_release"), rollback_target=rollback, expected_pointer_generation=state["pointer_generation"], destination=str(tx.prepared_root), execution_mode="operational", migration=plan)
    print(json.dumps({"binding": binding, "bindingDigest": activation.activation_binding_digest(binding), "state": {"pointerGeneration": state["pointer_generation"], "activeRelease": active, "previousKnownGoodRelease": state.get("previous_known_good_release"), "rollbackTarget": rollback}}, sort_keys=True))
finally:
    stack.close()
'''


def _probe_binding(config: DeployConfig, candidate: dict[str, Any], operation_id: str, retry_key: str, runner: Runner) -> dict[str, Any]:
    repository_root = config.receiver_path("repository_root")
    runtime_env = config.receiver.get("runtime_env_file") or f"{repository_root}/.env"
    environment = {
        "CC_RECEIVER_MODULE_ROOT": str(PurePosixPath(config.receiver_path("adapter_script")).parent),
        "CC_IMMUTABLE_RUNTIME_MODE": "activate",
        "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": candidate["identityDigest"],
        "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": candidate["preparationMetadataSha256"],
        "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id,
        "CC_IMMUTABLE_RUNTIME_RETRY_KEY": retry_key,
        "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"),
        "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": config.receiver_path("publication_root"),
        "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": config.receiver_path("prepared_root"),
        "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": repository_root,
        "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": config.receiver_path("trusted_root"),
        "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": str(config.receiver["trusted_root_version"]),
        "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE": config.receiver_path("legacy_source"),
        "CC_RECEIVER_AUTHORIZATION_POLICY": config.receiver_path("authorization_policy"),
        "DEPLOY_LOCK_FILE": config.receiver_path("deployment_lock_file"),
        # This probe is strictly read-only; the mutating wrapper path still
        # requires the real inherited FB-027 lock descriptor.
        "DEPLOY_LOCK_FD": "0",
        "DEPLOY_RUNTIME_ENV_FILE": runtime_env,
        "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(config.receiver.get("container_name", "clashcookies-app")),
        "CC_IMMUTABLE_RUNTIME_NETWORK": str(config.receiver.get("network", "clashcookies-prod_default")),
    }
    command = ["env", *[f"{key}={value}" for key, value in environment.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"]
    result = _remote(config, command, runner, timeout=1800, input_text=_BINDING_PROBE)
    try:
        value = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        _fail("receiver binding inspection returned malformed evidence", EXIT_RECONCILIATION)
    _require(isinstance(value, dict) and isinstance(value.get("binding"), dict) and isinstance(value.get("bindingDigest"), str), "receiver binding inspection is incomplete", EXIT_RECONCILIATION)
    activation = _load_module(ROOT / "scripts" / "durable_activation_transaction.py", "deploy_prod_activation")
    _require(activation.activation_binding_digest(value["binding"]) == value["bindingDigest"], "receiver binding digest failed local canonical revalidation", EXIT_RECONCILIATION)
    return value


def _build_request(config: DeployConfig, candidate: dict[str, Any], delivery_envelope: Path, activation_envelope: Path, operation_id: str, retry_key: str, binding: dict[str, Any]) -> dict[str, Any]:
    provenance = _load_module(PROVENANCE_PATH, "deploy_prod_request_provenance")
    delivery = _read_json(delivery_envelope, "delivery authorization envelope")
    activation = _read_json(activation_envelope, "activation authorization envelope")
    identity = candidate["identity"]
    return {"contract": "clashcookies.production-activation-request", "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": candidate["standardCiRun"]["id"], "runAttempt": candidate["standardCiRun"]["attempt"], "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success"}}, "candidate": {"identitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": candidate["preparationMetadataSha256"]}, "operation": {"id": operation_id, "retryKey": retry_key, "incumbentPointerGeneration": binding["expected_pointer_generation"], "deliveryAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(delivery["record"])).hexdigest(), "activationAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(activation["record"])).hexdigest()}, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "trustedRoot": config.receiver_path("trusted_root"), "activationJournal": config.receiver_path("activation_journal"), "authorizationPolicy": config.receiver_path("authorization_policy"), "trustedRootVersion": str(config.receiver["trusted_root_version"]), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}}


def _publish_request(config: DeployConfig, request_path: Path, activation_envelope: Path, operation_id: str, runner: Runner) -> None:
    request_root = config.receiver_path("activation_request_root")
    _require(request_root is not None, "receiver activation request root is required", EXIT_RECONCILIATION)
    remote_dir = f"{request_root}/{operation_id}"
    quoted_dir = shlex.quote(remote_dir)
    _remote_shell(config, f"mkdir -p -- {quoted_dir} && chmod 700 -- {quoted_dir}", runner, timeout=60)
    host = f"{config.local['ssh_user']}@{config.local['ssh_host']}"
    for local, remote in ((request_path, f"{host}:{remote_dir}/request.json"), (activation_envelope, f"{host}:{remote_dir}/activation-authorization.json")):
        args = _ssh_args(config, scp=True) + [str(local), remote]
        result = runner(args, cwd=config.repository_root, timeout=120)
        _require(result.returncode == 0, _safe_failure("receiver request publication", result), EXIT_RECONCILIATION)


def _workflow_runs(config: DeployConfig, workflow: str, runner: Runner) -> list[dict[str, Any]]:
    result = runner([str(config.local.get("gh_executable", "gh")), "run", "list", "--workflow", workflow, "--repo", config.repository, "--event", "workflow_dispatch", "--branch", "main", "--limit", "100", "--json", "databaseId,headSha,status,conclusion,createdAt,workflowName"], cwd=config.repository_root, timeout=60)
    _require(result.returncode == 0, _safe_failure("workflow run listing", result), EXIT_RECONCILIATION)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("workflow run listing returned malformed JSON", EXIT_RECONCILIATION)
    _require(isinstance(value, list) and all(isinstance(item, dict) for item in value), "workflow run listing is malformed", EXIT_RECONCILIATION)
    return value


def _dispatch_workflow(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner, *, sleep_fn: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    workflow = str(config.transport.get("workflow_name", "Deploy Production"))
    before = {item.get("databaseId") for item in _workflow_runs(config, workflow, runner)}
    started = datetime.now(timezone.utc)
    result = runner([str(config.local.get("gh_executable", "gh")), "workflow", "run", workflow, "--repo", config.repository, "--ref", "main", "-f", f"request_id={operation_id}", "-f", f"approved_main_sha={target_sha}"], cwd=config.repository_root, timeout=120)
    _require(result.returncode == 0, _safe_failure("main-only workflow dispatch", result), EXIT_ACTIVATION)
    run_id: int | None = None
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        rows = _workflow_runs(config, workflow, runner)
        matches = []
        for item in rows:
            identifier = item.get("databaseId")
            if identifier in before or item.get("headSha") != target_sha:
                continue
            created = item.get("createdAt")
            if not isinstance(created, str) or _timestamp(created) < started:
                continue
            matches.append(item)
        _require(len(matches) <= 1, "workflow dispatch produced ambiguous new runs; refusing to assume latest", EXIT_RECONCILIATION)
        if matches:
            run_id = matches[0].get("databaseId")
            break
        sleep_fn(1.0)
    _require(type(run_id) is int and run_id > 0, "workflow dispatch returned no exact correlated run identity", EXIT_RECONCILIATION)
    watched = runner([str(config.local.get("gh_executable", "gh")), "run", "watch", str(run_id), "--repo", config.repository, "--exit-status"], cwd=config.repository_root, timeout=10800)
    _require(watched.returncode == 0, _safe_failure("main-only workflow run", watched), EXIT_RECONCILIATION)
    metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}", runner, timeout=60)
    _require(isinstance(metadata, dict) and metadata.get("id") == run_id and metadata.get("path") == ".github/workflows/deploy-prod.yml" and metadata.get("event") == "workflow_dispatch" and metadata.get("head_branch") == "main" and metadata.get("head_sha") == target_sha and metadata.get("status") == "completed" and metadata.get("conclusion") == "success", "workflow run identity or terminal result is not exact", EXIT_RECONCILIATION)
    return {"workflow": workflow, "runId": run_id, "runAttempt": metadata.get("run_attempt"), "headSha": target_sha, "status": metadata.get("status"), "conclusion": metadata.get("conclusion"), "createdAt": metadata.get("created_at"), "url": metadata.get("html_url")}


_VERIFY_PROBE = r'''import json, os, sys, urllib.request
from pathlib import Path
sys.path.insert(0, os.environ["CC_RECEIVER_MODULE_ROOT"])
import durable_artifact_retention as retention

store = retention.RetentionStore(Path(os.environ["CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT"]), repository_root=Path(os.environ["CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT"]), require_durable=True)
state = store.load()
operation_id = os.environ["CC_IMMUTABLE_RUNTIME_OPERATION_ID"]
candidate = os.environ["CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256"]
operation = state.get("activation_operations", {}).get(operation_id)
if not isinstance(operation, dict) or operation.get("phase") != "successful-activation" or operation.get("candidate_release") != candidate:
    raise SystemExit("durable activation result is not a verified successful exact operation")
expected = operation.get("expected_pointer_generation")
if state.get("active_release") != candidate or type(expected) is not int or state.get("pointer_generation") != expected + 1:
    raise SystemExit("durable pointer commit does not match the exact operation")
observation = operation.get("observations", {}).get("candidate-health-verified")
if not isinstance(observation, dict) or observation.get("outcome") != "healthy":
    raise SystemExit("fresh candidate health observation is missing")
health_url = "http://127.0.0.1:%s%s" % (os.environ.get("CC_IMMUTABLE_RUNTIME_HOST_PORT", "8085"), os.environ.get("CC_IMMUTABLE_RUNTIME_HEALTH_PATH", "/healthz"))
with urllib.request.urlopen(health_url, timeout=5) as response:
    health = json.loads(response.read().decode("utf-8"))
checks = health.get("checks", {}) if isinstance(health, dict) else {}
runtime = health.get("runtime", {}) if isinstance(health, dict) else {}
if health.get("status") not in {"ok", "ready", "healthy"} and health.get("ready") is not True:
    raise SystemExit("application health is not ready")
if checks.get("database") != "ok" or checks.get("discord") != "ok":
    raise SystemExit("database or Discord readiness is not proven")
if runtime.get("build_sha") != os.environ["CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA"]:
    raise SystemExit("health BUILD_SHA is not the approved candidate")
print(json.dumps({"status": "PASS", "operationId": operation_id, "candidateRelease": candidate, "pointerGeneration": state["pointer_generation"], "expectedPointerGeneration": expected, "rollbackTarget": operation.get("rollback_target"), "migration": operation.get("migration"), "health": {"status": health.get("status"), "ready": health.get("ready"), "checks": {"database": checks.get("database"), "discord": checks.get("discord")}, "runtime": {"build_sha": runtime.get("build_sha"), "runtime_identity_sha256": runtime.get("runtime_identity_sha256")}}, "singleton": observation.get("singleton")}, sort_keys=True))
'''


def _verify_final(config: DeployConfig, candidate: dict[str, Any], operation_id: str, dispatch: dict[str, Any], runner: Runner) -> dict[str, Any]:
    module_root = str(PurePosixPath(config.receiver_path("adapter_script")).parent)
    env = {"CC_RECEIVER_MODULE_ROOT": module_root, "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": candidate["identityDigest"], "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": candidate["targetSha"], "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": config.receiver_path("publication_root"), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": config.receiver_path("repository_root"), "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(int(config.receiver.get("host_port", 8085))), "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": str(config.receiver.get("health_path", "/healthz"))}
    result = _remote(config, ["env", *[f"{key}={value}" for key, value in env.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"], runner, timeout=120, input_text=_VERIFY_PROBE)
    try:
        value = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        _fail("final receiver verification returned malformed evidence", EXIT_RECONCILIATION)
    _require(isinstance(value, dict) and value.get("status") == "PASS", "final receiver verification did not pass", EXIT_RECONCILIATION)
    return {"contract": EVIDENCE_CONTRACT, "version": 1, "status": "PASS", "observedAt": _now_stamp(), "candidateSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "operationId": operation_id, "dispatch": dispatch, "result": value}


def _new_operation_id() -> str:
    return f"activate-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-01"


def deploy(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input) -> int:
    blockers = _validate_config(config)
    if blockers:
        _fail("configuration refused: " + "; ".join(blockers))
    workspace_root = config.custody_path("workspace")
    evidence_root = config.custody_path("evidence_root")
    _require(workspace_root is not None and evidence_root is not None, "owner-local custody is incomplete")
    workspace_root.mkdir(parents=True, exist_ok=True)
    operation_id = _new_operation_id()
    retry_key = operation_id
    workspace = workspace_root / operation_id
    workspace.mkdir(mode=0o700, parents=False, exist_ok=False)
    manifest: dict[str, Any] = {"phase": "started", "operationId": operation_id, "retryKey": retry_key, "repository": config.repository}
    _write_manifest(workspace, manifest)
    candidate = resolve_candidate(config, workspace, runner)
    manifest.update({"phase": "candidate-verified", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "candidateRun": candidate["candidateRun"], "standardCiRun": candidate["standardCiRun"]})
    _write_manifest(workspace, manifest)
    print(f"Verified exact candidate {candidate['targetSha']} with CI/artifact attempts {candidate['standardCiRun']['id']}/{candidate['standardCiRun']['attempt']} and {candidate['candidateRun']['id']}/{candidate['candidateRun']['attempt']}.")
    print("Owner must independently verify the current runbook prerequisites: backup/recovery, database identity/migration baseline, staging decision, headroom, health, singleton, trust custody, installed parity, retention, and rollback readiness.")
    _require(_confirm("Confirm those prerequisites are currently verified, or an expressly applicable runbook waiver exists? [y/N] ", input_fn), "owner declined or did not confirm operational prerequisites", EXIT_DECLINED)
    provenance = _load_module(PROVENANCE_PATH, "deploy_prod_provenance")
    sender = _load_module(SENDER_PATH, "deploy_prod_sender")
    delivery_envelope = _prepare_authorization(provenance, candidate["identity"], authorization_id=f"delivery-{operation_id}", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at=json.loads(candidate["contextPath"].read_text(encoding="utf-8"))["verificationCompletedAt"], config=config, workspace=workspace, input_fn=input_fn, runner=runner)
    manifest.update({"phase": "delivery-authorized", "deliveryAuthorization": str(delivery_envelope)})
    _write_manifest(workspace, manifest)
    _require(_confirm("Authorize trusted SSH delivery and immutable preparation for this exact candidate? [y/N] ", input_fn), "owner declined delivery/preparation", EXIT_DECLINED)
    try:
        delivery_result = sender.deliver_exact_artifact_over_ssh(_endpoint(config, sender), candidate["serviceZip"], candidate["identity"], config.repository_root, attestation_bundle=candidate["attestation"], authorization_envelope=delivery_envelope, candidate_verification_context=candidate["contextPath"])
    except Exception as error:
        manifest.update({"phase": "reconciliation-required", "failure": "trusted delivery failed after authorization"})
        _write_manifest(workspace, manifest)
        _fail(f"trusted delivery failed after authorization; reconcile the exact operation: {type(error).__name__}", EXIT_RECONCILIATION)
    _write_json(workspace / "delivery-result.json", {"status": delivery_result.status, "publication": delivery_result.publication, "identitySha256": delivery_result.identity_sha256, "artifactServiceZipSha256": delivery_result.artifact_service_zip_sha256, "artifactServiceZipBytes": delivery_result.artifact_service_zip_bytes, "archiveSha256": delivery_result.archive_sha256, "archiveBytes": delivery_result.archive_bytes, "offlineAttestation": delivery_result.offline_attestation, "authorizationReserved": delivery_result.authorization_reserved})
    manifest["phase"] = "delivered"
    _write_manifest(workspace, manifest)
    metadata_sha, prep_note = _invoke_preparation(config, {**candidate, "preparationMetadataSha256": "0" * 64}, runner)
    candidate["preparationMetadataSha256"] = metadata_sha
    manifest.update({"phase": "prepared", "preparationMetadataSha256": metadata_sha, "preparation": prep_note})
    _write_manifest(workspace, manifest)
    _require(_confirm("Authorize one receiver-side read-only inspection to calculate the exact operational binding? [y/N] ", input_fn), "owner declined receiver binding inspection", EXIT_DECLINED)
    binding_result = _probe_binding(config, candidate, operation_id, retry_key, runner)
    binding = binding_result["binding"]
    binding_digest = binding_result["bindingDigest"]
    _write_json(workspace / "activation-binding.json", binding)
    manifest.update({"phase": "binding-inspected", "activationBindingSha256": binding_digest, "incumbentPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")})
    _write_manifest(workspace, manifest)
    print(json.dumps({"targetSha": candidate["targetSha"], "operationId": operation_id, "activationBindingSha256": binding_digest, "expectedPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")}, sort_keys=True))
    _require(_confirm("Approve signing the separate activation-forward authorization for this displayed binding? [y/N] ", input_fn), "owner declined activation authorization", EXIT_DECLINED)
    activation_envelope = _prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=runner)
    request = _build_request(config, candidate, delivery_envelope, activation_envelope, operation_id, retry_key, binding)
    request_path = workspace / "activation-request.json"
    _write_json(request_path, request)
    manifest.update({"phase": "activation-authorized", "activationAuthorization": str(activation_envelope), "request": str(request_path)})
    _write_manifest(workspace, manifest)
    _publish_request(config, request_path, activation_envelope, operation_id, runner)
    manifest["phase"] = "request-published"
    _write_manifest(workspace, manifest)
    _require(_confirm("Authorize the exact main-only Deploy Production workflow dispatch? [y/N] ", input_fn), "owner declined activation dispatch", EXIT_DECLINED)
    try:
        dispatch = _dispatch_workflow(config, operation_id, candidate["targetSha"], runner)
    except DeployProdError:
        manifest.update({"phase": "reconciliation-required", "failure": "activation dispatch did not produce a verified terminal result"})
        _write_manifest(workspace, manifest)
        raise
    _write_json(workspace / "activation-dispatch-receipt.json", dispatch)
    manifest.update({"phase": "activation-dispatched", "dispatch": dispatch})
    _write_manifest(workspace, manifest)
    if not _confirm("Authorize final receiver-side read-only runtime and durable-result verification? [y/N] ", input_fn):
        manifest.update({"phase": "reconciliation-required", "failure": "owner declined final verification after activation dispatch"})
        _write_manifest(workspace, manifest)
        _fail("owner declined final verification; activation outcome must be reconciled", EXIT_RECONCILIATION)
    verification = _verify_final(config, candidate, operation_id, dispatch, runner)
    _write_json(workspace / "verification-evidence.json", verification)
    manifest.update({"phase": "verified", "verification": "verification-evidence.json"})
    _write_manifest(workspace, manifest)
    print(f"Verified deployment result for {candidate['targetSha']} (operation {operation_id}).")
    return EXIT_OK


def status(config: DeployConfig) -> int:
    root = config.custody_path("workspace")
    _require(root is not None and root.is_dir(), "owner-local workspace is unavailable")
    records = []
    for manifest in sorted(root.glob("activate-*/orchestration.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        value = _read_json(manifest, "local orchestration evidence")
        records.append({key: value[key] for key in ("phase", "operationId", "targetSha", "updatedAt") if key in value})
    print(json.dumps({"contract": EVIDENCE_CONTRACT, "version": 1, "operations": records}, indent=2, sort_keys=True))
    return EXIT_OK


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="owner-operated Windows immutable deployment orchestration")
    parser.add_argument("--repository-root", default=str(ROOT))
    parser.add_argument("--config")
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args(argv)
    try:
        repository_root = _absolute(args.repository_root, "repository root").resolve()
        config = load_config(_absolute(args.config, "--config") if args.config else default_config_path(), repository_root)
        if args.status:
            return status(config)
        return deploy(config)
    except KeyboardInterrupt:
        print("[deploy-prod] interrupted; do not redispatch; inspect the retained operation evidence and follow reconciliation.", file=sys.stderr)
        return EXIT_RECONCILIATION
    except (DeployProdError, OSError, ValueError, KeyError) as error:
        code = error.code if isinstance(error, DeployProdError) else EXIT_BLOCKED
        print(f"[deploy-prod] blocked: {error}", file=sys.stderr)
        return code


if __name__ == "__main__":
    raise SystemExit(main())
