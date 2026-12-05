#!/usr/bin/env python3
"""Thin owner-operated orchestration for the existing immutable release path.

This module owns only Windows-side coordination and sanitized local evidence.
Candidate provenance, trusted delivery, immutable preparation, operational
binding, activation, replay, lifecycle, rollback, and retention remain owned
by the existing deployment modules and receiver.
"""

from __future__ import annotations

import argparse
import base64
import binascii
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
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
import uuid
from typing import Any, Callable, Sequence


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import runtime_artifact_provenance as provenance
import trusted_ssh_artifact_delivery as sender

CONFIG_ENV = "CC_DEPLOY_PROD_CONFIG"
CONFIG_RELATIVE = Path(".clashcookies") / "deploy-main.json"
CONFIG_CONTRACT = "clashcookies.deploy-main-config"
EVIDENCE_CONTRACT = "clashcookies.deploy-prod-evidence"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MAX_OUTPUT = 4 * 1024 * 1024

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


def _read_canonical_json(path: Path, label: str) -> dict[str, Any]:
    _require(path.is_file() and not path.is_symlink(), f"{label} is unavailable")
    try:
        raw = path.read_bytes()
        value = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is unreadable: {error}")
    _require(isinstance(value, dict), f"{label} must be an object")
    _require(raw == _canonical(value) + b"\n", f"{label} is not canonical", EXIT_RECONCILIATION)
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


def _receiver_expectation_root(config: DeployConfig) -> str:
    request_root = config.receiver_path("activation_request_root")
    root = f"{request_root}/.candidate-expectations"
    return _remote_path(root, "receiver expectation root")


def _workflow_parity_pins(config: DeployConfig, approved_main_sha: str, runner: Runner) -> dict[str, str]:
    """Read parity pins from the exact approved main revision, never the checkout."""
    _require(GIT_SHA_RE.fullmatch(approved_main_sha) is not None, "approved main revision is malformed", EXIT_AUTHORIZATION)
    value = _gh_json(config, f"repos/{config.repository}/contents/.github/workflows/deploy-prod.yml?ref={approved_main_sha}", runner)
    try:
        _require(isinstance(value, dict) and value.get("path") == ".github/workflows/deploy-prod.yml" and value.get("encoding") == "base64" and isinstance(value.get("content"), str), "approved main workflow content is malformed", EXIT_AUTHORIZATION)
        raw = base64.b64decode("".join(value["content"].split()), validate=True).decode("utf-8")
    except (ValueError, UnicodeDecodeError, binascii.Error) as error:
        _fail(f"approved main workflow content is unreadable: {error}", EXIT_AUTHORIZATION)
    pins: dict[str, str] = {}
    for name in ("WRAPPER", "ADAPTER", "DISPATCH"):
        marker = f"CC_IMMUTABLE_RUNTIME_APPROVED_{name}_SHA256"
        matches = re.findall(rf"{re.escape(marker)}=([0-9a-f]{{64}})", raw)
        _require(len(matches) == 1, f"{marker} is missing or ambiguous in the reviewed main workflow", EXIT_AUTHORIZATION)
        pins[f"{name.lower()}_sha256"] = matches[0]
    return pins


def _run(command: Sequence[str], *, cwd: Path | None = None, timeout: int = 60, input_text: str | None = None) -> CommandResult:
    try:
        result = subprocess.run(list(command), cwd=str(cwd) if cwd else None, input=input_text, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return CommandResult(1, "", str(error))
    if len(result.stdout.encode("utf-8", errors="replace")) > MAX_OUTPUT or len(result.stderr.encode("utf-8", errors="replace")) > MAX_OUTPUT:
        return CommandResult(1, "", "bounded command output exceeded")
    return CommandResult(result.returncode, result.stdout, result.stderr)


def _safe_failure(label: str, result: CommandResult) -> str:
    # Never echo command output: SSH, signing, and GitHub tools may include
    # operator-local paths or credential-bearing diagnostics.
    diagnostic = " ".join((result.stderr or result.stdout).split()).lower()
    categories = (
        ("fixed expectation configuration", "receiver-owned selector mismatch; inspect the independently configured receiver selectors"),
        ("policy changed after preflight", "receiver authorization policy changed after preflight; rediscover the exact receiver custody"),
        ("selector", "receiver-owned configuration selector mismatch; inspect the independently configured receiver selectors"),
        ("configuration", "receiver-owned configuration rejected the request; inspect the independently configured receiver selectors"),
        ("expectation", "receiver expectation selection is incompatible"),
        ("not canonical", "receiver authorization custody is not canonical; rewrite the exact decoded value through the protected custody procedure"),
        ("malformed", "receiver authorization or operational preflight evidence is malformed"),
        ("stale", "receiver operational prerequisite evidence is stale; collect fresh evidence"),
        ("conflicting", "receiver operational prerequisite evidence is conflicting"),
        ("missing", "receiver operational prerequisite evidence is missing"),
        ("allowlist", "receiver authorization allowlist rejected the request"),
        ("authorization", "receiver authorization evidence was rejected"),
        ("host key", "SSH host key verification failed"),
        ("timed out", "operation timed out"),
        ("timeout", "operation exceeded its timeout"),
        ("deployment lock", "receiver deployment lock is held; retry the bounded read-only final verification"),
        ("lock contention", "receiver deployment lock is contended; retry the bounded read-only final verification"),
    )
    detail = next((message for marker, message in categories if marker in diagnostic), "no safe diagnostic detail available")
    return f"{label} failed with exit code {result.returncode}: {detail}"


def _safe_delivery_failure(error: BaseException) -> str:
    diagnostic = " ".join(str(error).split()).lower()
    categories = (
        ("execution timeout", "SSH execution timeout is out of bounds"),
        ("expectation", "receiver expectation selection was rejected"),
        ("not canonical", "receiver authorization custody is not canonical; rewrite the exact decoded value through the protected custody procedure"),
        ("allowlist", "receiver authorization allowlist rejected the request"),
        ("authorization", "receiver authorization evidence was rejected"),
        ("host key", "SSH host key verification failed"),
        ("timed out", "trusted SSH delivery timed out"),
        ("deadline", "trusted SSH delivery exceeded its deadline"),
        ("acknowledgment", "receiver acknowledgment was invalid"),
        ("publication", "receiver immutable publication failed"),
    )
    return next((message for marker, message in categories if marker in diagnostic), "trusted SSH delivery was rejected")


def _local_digest(path: Path) -> tuple[str, int]:
    _require(path.is_file() and not path.is_symlink(), f"local publication material is unavailable: {path.name}")
    raw = path.read_bytes()
    _require(len(raw) <= MAX_OUTPUT, f"local publication material is oversized: {path.name}")
    return hashlib.sha256(raw).hexdigest(), len(raw)


def _read_canonical_allowlist(path: Path, label: str = "revision allowlist") -> tuple[dict[str, Any], Any, str, int]:
    """Read the exact bytes accepted by the downstream preparation consumer."""
    _safe_local(path, label, directory=False)
    try:
        raw = path.read_bytes()
        value = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is malformed: {error}", EXIT_AUTHORIZATION)
    _require(isinstance(value, dict), f"{label} must be an object", EXIT_AUTHORIZATION)
    canonical = provenance._canonical_json(value)
    _require(raw in {canonical, canonical + b"\n"}, f"{label} is not canonical; rewrite the exact decoded value with the protected custody procedure", EXIT_AUTHORIZATION)
    try:
        parsed = provenance.authorization_revision_allowlist_from_json(value)
    except (provenance.ProvenanceError, TypeError, ValueError) as error:
        _fail(f"{label} is invalid: {error}", EXIT_AUTHORIZATION)
    return value, parsed, hashlib.sha256(raw).hexdigest(), len(raw)


def _allowlist_update_plan(value: dict[str, Any], producer_revision: str, signer_revision: str) -> dict[str, Any]:
    """Describe an append-only exact-revision update without changing custody."""
    _require(GIT_SHA_RE.fullmatch(producer_revision) is not None and GIT_SHA_RE.fullmatch(signer_revision) is not None, "candidate workflow revision is malformed", EXIT_AUTHORIZATION)
    updates: dict[str, list[str]] = {}
    for field, required_revision in (("producer_revisions", producer_revision), ("signer_revisions", signer_revision)):
        entries = value.get(field)
        _require(isinstance(entries, list) and all(isinstance(item, str) for item in entries), f"revision allowlist {field} is malformed", EXIT_AUTHORIZATION)
        if required_revision not in entries:
            updates[field] = [*entries, required_revision]
    return {"producerRevision": producer_revision, "signerRevision": signer_revision, "updates": updates, "needed": bool(updates)}


def _write_local_allowlist_update(config: DeployConfig, plan: dict[str, Any]) -> dict[str, Any] | None:
    """Atomically append only the exact reviewed revision in owner custody."""
    if not plan.get("needed"):
        return None
    path = config.operator_path("allowlist")
    _require(path is not None, "local authorization allowlist path is required before update", EXIT_AUTHORIZATION)
    value, _parsed, before_digest, before_bytes = _read_canonical_allowlist(path, "local revision allowlist")
    expected = _allowlist_update_plan(value, str(plan["producerRevision"]), str(plan["signerRevision"]))
    expected["allowlistSha256"] = before_digest
    _require(expected == plan, "local revision allowlist changed since preflight; rediscover the exact candidate", EXIT_AUTHORIZATION)
    updated = dict(value)
    for field, entries in expected["updates"].items():
        updated[field] = entries
    canonical = provenance._canonical_json(updated) + b"\n"
    temporary = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    descriptor = None
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(descriptor, "wb", closefd=True) as output:
            descriptor = None
            output.write(canonical)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, path.stat().st_mode & 0o777)
        os.replace(temporary, path)
        if os.name == "posix":
            directory = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        _read_canonical_allowlist(path, "updated local revision allowlist")
    except OSError as error:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        _fail(f"local revision allowlist update is not safe: {error}", EXIT_AUTHORIZATION)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        temporary.unlink(missing_ok=True)
    after_digest, after_bytes = _local_digest(path)
    return {"path": "owner-local revision allowlist", "beforeSha256": before_digest, "beforeBytes": before_bytes, "afterSha256": after_digest, "afterBytes": after_bytes, "producerRevision": plan["producerRevision"], "signerRevision": plan["signerRevision"]}


@contextmanager
def _local_orchestration_lock(workspace_root: Path):
    """Serialize owner-launcher check/start so unresolved-state checks cannot race."""
    lock_path = workspace_root / ".launcher.lock"
    descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        if os.name == "posix":
            import fcntl
            fcntl.flock(descriptor, fcntl.LOCK_EX)
        else:
            import msvcrt
            os.lseek(descriptor, 0, os.SEEK_SET)
            if os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"0")
            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_LOCK, 1)
        yield
    finally:
        if os.name == "posix":
            import fcntl
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        else:
            import msvcrt
            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        os.close(descriptor)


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

    def operator_path(self, name: str, *, required: bool = True) -> Path | None:
        """Resolve a security-sensitive owner input from one unambiguous section."""
        local_present = name in self.local
        custody_present = name in self.custody
        if not local_present and not custody_present:
            if not required:
                return None
            _fail(f"local.{name} or custody.{name} is required")
        local = self.local_path(name) if local_present else None
        custody = self.custody_path(name) if custody_present else None
        if local is not None and custody is not None:
            local_key = os.path.normcase(str(local.resolve(strict=False)))
            custody_key = os.path.normcase(str(custody.resolve(strict=False)))
            _require(local_key == custody_key, f"local.{name} and custody.{name} are ambiguous")
        return local or custody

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
        capture(lambda name=name: _safe_local(config.operator_path(name), name, directory=False))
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
    capture(lambda: _require(type(config.local.get("ssh_connect_timeout_seconds", 10)) is int and 1 <= config.local.get("ssh_connect_timeout_seconds", 10) <= 60, "local.ssh_connect_timeout_seconds must be between 1 and 60 seconds"))
    capture(lambda: _require(type(config.local.get("ssh_execution_timeout_seconds", sender.MAX_RECEIVING_SECONDS)) is int and 1 <= config.local.get("ssh_execution_timeout_seconds", sender.MAX_RECEIVING_SECONDS) <= sender.MAX_RECEIVING_SECONDS, f"local.ssh_execution_timeout_seconds must be between 1 and {sender.MAX_RECEIVING_SECONDS} seconds"))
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
    workflow_id = Path(workflow).name
    endpoint = f"repos/{config.repository}/actions/workflows/{workflow_id}/runs?branch=main&event=push&head_sha={target_sha}&per_page=100"
    value = _gh_json(config, endpoint, runner)
    rows = value.get("workflow_runs") if isinstance(value, dict) else None
    _require(isinstance(rows, list), "GitHub workflow run listing is malformed")
    matches = [row for row in rows if isinstance(row, dict) and row.get("head_sha") == target_sha and row.get("event") == "push" and row.get("head_branch") == "main" and row.get("status") == "completed" and row.get("conclusion") == "success"]
    _require(len(matches) == 1, f"successful {workflow} run for origin/main is missing or ambiguous")
    return matches[0]


def _repository_identity(metadata: Any, label: str, identity: Any) -> dict[str, Any]:
    _require(isinstance(metadata, dict), f"{label} repository metadata is missing")
    _require(metadata.get("id") == identity.repository_id and metadata.get("full_name") == identity.repository, f"{label} repository identity is contradictory")
    owner = metadata.get("owner")
    _require(isinstance(owner, dict) and owner.get("id") == identity.repository_owner_id, f"{label} repository owner identity is contradictory")
    return metadata


def _verified_repository_metadata(config: DeployConfig, candidate_run: dict[str, Any], identity: Any, runner: Runner) -> dict[str, str]:
    """Bind launcher metadata to the verified run identity and GitHub's repo endpoint."""
    listed_repository = _repository_identity(candidate_run.get("repository"), "candidate run", identity)
    authoritative = _repository_identity(_gh_json(config, f"repos/{identity.repository}", runner), "authoritative", identity)
    authoritative_private = authoritative.get("private")
    authoritative_visibility = authoritative.get("visibility")
    _require(type(authoritative_private) is bool and authoritative_visibility in {"public", "private", "internal"}, "authoritative repository visibility metadata is malformed")
    if authoritative_private:
        _require(authoritative_visibility == "private", "repository visibility evidence conflicts")
    else:
        _require(authoritative_visibility in {"public", "internal"}, "repository visibility evidence conflicts")

    listed_private = listed_repository.get("private")
    if listed_private is not None:
        _require(type(listed_private) is bool, "candidate run repository private metadata is malformed")
        _require(listed_private == authoritative_private, "repository visibility evidence conflicts")
    listed_visibility = listed_repository.get("visibility")
    if listed_visibility is not None:
        _require(listed_visibility in {"public", "private", "internal"}, "candidate run repository visibility metadata is malformed")
        _require(listed_visibility == authoritative_visibility, "repository visibility evidence conflicts")

    exact_run = _gh_json(config, f"repos/{identity.repository}/actions/runs/{candidate_run['id']}/attempts/{candidate_run['run_attempt']}", runner)
    exact_repository = _repository_identity(exact_run.get("repository") if isinstance(exact_run, dict) else None, "exact candidate run", identity)
    exact_private = exact_repository.get("private")
    _require(type(exact_private) is bool and exact_private == authoritative_private, "repository visibility evidence conflicts")
    exact_visibility = exact_repository.get("visibility")
    if exact_visibility is not None:
        _require(exact_visibility in {"public", "private", "internal"} and exact_visibility == authoritative_visibility, "repository visibility evidence conflicts")
    workflow_name = exact_run.get("name") if isinstance(exact_run, dict) else None
    _require(isinstance(workflow_name, str) and workflow_name != "", "candidate workflow name is missing from exact run metadata")
    listed_workflow_name = candidate_run.get("name")
    if listed_workflow_name is not None:
        _require(isinstance(listed_workflow_name, str) and listed_workflow_name == workflow_name, "candidate workflow name evidence is contradictory")
    return {"repository_visibility": authoritative_visibility, "workflow_name": workflow_name}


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
    target_sha = _git_origin_main_sha(config, runner)
    standard_run = _run_candidates(config, ".github/workflows/ci.yml", target_sha, runner)
    candidate_run = _run_candidates(config, ".github/workflows/runtime-artifact.yml", target_sha, runner)
    request = _selection_request(provenance, config, target_sha, candidate_run, standard_run)
    selection_path = workspace / "selection-request.json"
    _write_json(selection_path, request)
    allowlist_path = config.operator_path("allowlist")
    print(json.dumps({
        "label": "proposed candidate metadata (not independently verified)",
        "mainSha": request.get("source_sha"),
        "producerWorkflow": provenance.RELEASE_PRODUCER_WORKFLOW,
        "producerRevision": request.get("producer_revision"),
        "signerWorkflow": request.get("signer_workflow"),
        "signerRevision": request.get("signer_revision"),
        "localAllowlistPath": str(allowlist_path) if allowlist_path is not None else None,
        "candidateRun": {"id": request.get("run_id"), "attempt": request.get("run_attempt")},
        "standardCiRun": {"id": request.get("standard_ci_run_id"), "attempt": request.get("standard_ci_run_attempt")},
    }, sort_keys=True))
    _require(all(isinstance(request.get(field), str) and request[field] != "" for field in ("producer_revision", "signer_revision", "signer_workflow")), "proposed candidate revisions are incomplete; no receiver contact or signing is permitted", EXIT_AUTHORIZATION)
    _require(allowlist_path is not None, "local authorization allowlist path is required before candidate verification", EXIT_AUTHORIZATION)
    allowlist, revision_allowlist, allowlist_sha256, allowlist_bytes = _read_canonical_allowlist(allowlist_path)
    allowlist_plan = _allowlist_update_plan(allowlist, str(request["producer_revision"]), str(request["signer_revision"]))
    allowlist_plan["allowlistSha256"] = allowlist_sha256
    verification_value = dict(allowlist)
    for field, entries in allowlist_plan["updates"].items():
        verification_value[field] = entries
    try:
        verification_allowlist = provenance.authorization_revision_allowlist_from_json(verification_value)
    except (provenance.ProvenanceError, TypeError, ValueError) as error:
        _fail(f"exact candidate allowlist proposal is invalid: {error}", EXIT_AUTHORIZATION)
    try:
        parsed = provenance.selection_request_from_json(request)
        identity, selection, context, context_digest = provenance.verify_completed_candidate_selection(
            parsed,
            service_zip_output=workspace / "artifact-service.zip",
            attestation_bundle_output=workspace / "attestation-bundle.json",
            revision_allowlist=verification_allowlist,
        )
    except (provenance.ProvenanceError, TypeError, OSError) as error:
        _fail(f"exact candidate verification refused: {error}")
    identity_path = workspace / "candidate-identity.json"
    context_path = workspace / "verification-context.json"
    identity_path.write_bytes(provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n")
    context_path.write_bytes(provenance._canonical_json(context) + b"\n")
    identity_digest = provenance._identity_fingerprint(identity)
    verification_metadata = _verified_repository_metadata(config, candidate_run, identity, runner)
    return {"targetSha": target_sha, "identity": identity, "identityPath": identity_path, "contextPath": context_path, "verificationContext": context, "verificationMetadata": verification_metadata, "identityDigest": identity_digest, "contextDigest": context_digest, "serviceZip": workspace / "artifact-service.zip", "attestation": workspace / "attestation-bundle.json", "selection": selection, "candidateRun": {"id": candidate_run["id"], "attempt": candidate_run["run_attempt"]}, "standardCiRun": {"id": standard_run["id"], "attempt": standard_run["run_attempt"]}, "allowlistPlan": allowlist_plan, "allowlistSha256": allowlist_sha256, "allowlistBytes": allowlist_bytes}


def _confirm(prompt: str, input_fn: Callable[[str], str]) -> bool:
    try:
        return input_fn(prompt).strip().lower() in {"y", "yes"}
    except EOFError:
        return False


def _ssh_args(config: DeployConfig, *, scp: bool = False) -> list[str]:
    executable = str(config.local.get("scp_executable" if scp else "ssh_executable", "scp" if scp else "ssh"))
    known_hosts = config.operator_path("known_hosts")
    identity = config.operator_path("ssh_identity")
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
    now = datetime.now(timezone.utc)
    if verification_completed_at is not None:
        verified_at = _timestamp(verification_completed_at)
        if now <= verified_at:
            now = verified_at + timedelta(microseconds=1)
    record = provenance.prepare_owner_authorization_record(identity, authorization_id=authorization_id, issued_at=now.isoformat().replace("+00:00", "Z"), expires_at=(now + timedelta(hours=24)).isoformat().replace("+00:00", "Z"), signing_key_id=str(config.local["signing_key_id"]), scope=scope, verification_context_sha256=verification_digest, delivery_destination=destination, verification_completed_at=verification_completed_at)
    stem = workspace / f"{scope}-{authorization_id}"
    record_path = stem.with_name(stem.name + "-record.json")
    signature_path = stem.with_name(stem.name + "-record.sig")
    envelope_path = stem.with_name(stem.name + "-envelope.json")
    # The verifier signs exactly provenance._canonical_json(record), without
    # the human-readable newline used by retained JSON evidence files.
    record_path.write_bytes(provenance._canonical_json(record))
    _require(_confirm(f"Sign and authorize {scope} for this exact release? [y/N] ", input_fn), f"owner declined {scope} authorization", EXIT_DECLINED)
    private_key = config.operator_path("signing_private_key")
    public_key = config.operator_path("signing_public_key")
    allowlist_path = config.operator_path("allowlist")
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


def _load_retained_authorization(config: DeployConfig, path: Path, candidate: dict[str, Any], *, scope: str, verification_digest: str, destination: str | None, historical: bool = False) -> dict[str, Any]:
    """Revalidate one retained signed envelope with the existing provenance contract."""
    envelope = _read_canonical_json(path, f"retained {scope} authorization")
    public_key = config.operator_path("signing_public_key")
    allowlist_path = config.operator_path("allowlist")
    _require(public_key is not None and allowlist_path is not None, "local authorization verification custody is incomplete", EXIT_RECONCILIATION)
    trust = provenance.AuthorizationTrustConfig(public_key, str(config.local["signing_key_id"]), str(config.local["signing_key_fingerprint"]), config.repository_root)
    allowlist = provenance.authorization_revision_allowlist_from_json(_read_canonical_json(allowlist_path, "revision allowlist"))
    try:
        authorization = provenance.verify_signed_authorization_record(envelope, trust, candidate["identity"], allowlist, historical=historical)
    except (provenance.ProvenanceError, TypeError, ValueError) as error:
        _fail(f"retained {scope} authorization failed canonical validation: {error}", EXIT_RECONCILIATION)
    _require(authorization.scope == scope and authorization.verification_context_sha256 == verification_digest and authorization.delivery_destination == destination, f"retained {scope} authorization is not bound to the exact continuation evidence", EXIT_RECONCILIATION)
    return envelope


def _endpoint(config: DeployConfig, sender_module: Any, receiver_paths: dict[str, str] | None = None) -> Any:
    paths = receiver_paths or {}
    return sender_module.SshDeliveryEndpoint(host=str(config.local["ssh_host"]), user=str(config.local["ssh_user"]), known_hosts=config.operator_path("known_hosts"), identity_file=config.operator_path("ssh_identity"), destination=config.receiver_path("destination"), remote_repository_root=config.receiver_path("repository_root"), remote_receiving_root=config.receiver_path("receiving_root"), remote_publication_root=config.receiver_path("publication_root"), remote_expected_identity=paths.get("expected_identity", config.receiver_path("expected_identity")), remote_trusted_root=config.receiver_path("trusted_root"), remote_offline_expectation=paths.get("offline_expectation", config.receiver_path("offline_expectation")), remote_attestation_cli=config.receiver_path("attestation_cli"), remote_authorization_policy=config.receiver_path("authorization_policy"), port=int(config.local.get("ssh_port", 22)), connect_timeout_seconds=int(config.local.get("ssh_connect_timeout_seconds", 10)), execution_timeout_seconds=int(config.local.get("ssh_execution_timeout_seconds", sender_module.MAX_RECEIVING_SECONDS)), ssh_executable=str(config.local.get("ssh_executable", "ssh")))


def _fresh_receiver_expectation(candidate: dict[str, Any], config: DeployConfig) -> dict[str, Any]:
    identity = candidate["identity"]
    verified_metadata = candidate.get("verificationMetadata")
    _require(isinstance(verified_metadata, dict), "candidate repository metadata was not retained from exact verification")
    repository_visibility = verified_metadata.get("repository_visibility")
    workflow_name = verified_metadata.get("workflow_name")
    _require(repository_visibility in {"public", "private", "internal"}, "verified candidate repository visibility is malformed", EXIT_AUTHORIZATION)
    _require(isinstance(workflow_name, str) and workflow_name != "", "verified candidate workflow name is missing", EXIT_AUTHORIZATION)
    payload = provenance._authorization_identity_payload(identity)
    payload.update({
        "repository_visibility": repository_visibility,
        "workflow_name": workflow_name,
        "pr_number": 0,
        "pr_head_sha": "",
        "pr_head_ref": "",
        "pr_base_sha": "",
        "pr_base_ref": "",
    })
    _require(payload["repository_visibility"] in {"public", "private", "internal"}, "receiver repository visibility is malformed", EXIT_AUTHORIZATION)
    _require(payload["workflow_name"] != "", "receiver candidate workflow name is missing", EXIT_AUTHORIZATION)
    provenance.validate_expectation_identity_binding(identity, payload)
    return payload


def _verify_receiver_revision_policy(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> dict[str, Any]:
    policy_path = config.receiver_path("authorization_policy")
    identity = candidate["identity"]
    expectation_root = _receiver_expectation_root(config)
    policy_probe = """
import hashlib, json, os, stat, sys
from pathlib import Path
from types import SimpleNamespace
installed_adapter = Path.home() / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
sys.path.insert(0, str(installed_adapter.parent))
import immutable_runtime_preparation as preparation
import trusted_ssh_artifact_delivery as delivery
def check(ok, message):
    if not ok:
        raise SystemExit(message)
policy_path = sys.argv[1]
policy_path = Path(policy_path)
raw = policy_path.read_bytes()
policy = preparation._read_json(policy_path, 256 * 1024, "receiver authorization policy")
allowlist_path = Path(policy["allowlist_path"])
allowlist_raw = allowlist_path.read_bytes()
allowlist = preparation._read_json(allowlist_path, 256 * 1024, "authorization revision allowlist")
configured_policy = os.environ.get(delivery.RECEIVER_AUTHORIZATION_POLICY_ENV)
check(configured_policy is not None and os.path.abspath(configured_policy) == os.path.abspath(str(policy_path)), "receiver authorization policy selector does not match the independently configured receiver selector")
expected_identity = SimpleNamespace(repository="tonykslee/ClashCookies", artifact_class="production-candidate", authorization_context="owner-approved-production-candidate-delivery-v1")
_trust, validated_allowlist, _journal = delivery._load_receiver_authorization_policy(policy_path, Path(sys.argv[11]), Path(sys.argv[12]), Path(sys.argv[6]), expected_identity)
check(policy.get("contract") == "clashcookies.receiver-authorization-policy" and policy.get("version") == 1, "receiver authorization policy contract is invalid")
check(validated_allowlist.producer_workflow == sys.argv[2] and validated_allowlist.signer_workflow == sys.argv[3], "receiver authorization workflow is not exact")
publication = sys.argv[6]
check(os.path.isdir(publication) and not os.path.islink(publication), "receiver publication root is not a real directory")
publication_name = "release-" + sys.argv[7]
check(not os.path.lexists(os.path.join(publication, publication_name)), "exact candidate immutable publication already exists")
configured_root = os.environ.get("CC_RECEIVER_EXPECTATION_ROOT")
check(configured_root == sys.argv[8], "receiver expectation root does not match the independently configured receiver selector")
def check_external_directory(path, label):
    current = path
    while True:
        metadata = os.lstat(current)
        check(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), label + " ancestor is not a real directory")
        if current == path:
            check(metadata.st_uid == os.geteuid(), label + " is not owner-controlled")
            check(stat.S_IMODE(metadata.st_mode) & 0o077 == 0, label + " is not private")
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
check_external_directory(configured_root, "receiver expectation root")
fixed_identity = os.environ.get(delivery.RECEIVER_CONFIG_ENV["expected_identity"])
fixed_offline = os.environ.get(delivery.RECEIVER_CONFIG_ENV["offline_expectation"])
check(fixed_identity is not None and fixed_offline is not None, "receiver expectation selectors are not independently configured")
check(fixed_identity == sys.argv[9] and fixed_offline == sys.argv[10], "receiver fixed expectation configuration is not exact")
def is_below(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")
check(not is_below(fixed_identity, configured_root) and not is_below(fixed_offline, configured_root), "receiver fixed expectation paths are inside the operation-specific root")
parity = json.loads(sys.argv[13]) if sys.argv[13] else {}
checks = []
def finding(name, status, code, diagnostic):
    checks.append({"name": name, "status": status, "code": code, "diagnostic": diagnostic})
def aggregate(items):
    statuses = [item["status"] for item in items]
    return "BLOCKED" if "BLOCKED" in statuses else "UNKNOWN" if "UNKNOWN" in statuses else "PASS"
finding("trust-custody", "PASS", "canonical-policy-validator", "receiver policy, trust custody, replay journal, and exact allowlist were accepted by the downstream delivery validator")
parity_names = ("wrapper_sha256", "adapter_sha256", "dispatch_sha256")
if all(name in parity for name in parity_names):
    try:
        import production_workflow_dispatch as dispatch
        os.environ[dispatch.APPROVED_WRAPPER_SHA_ENV] = parity["wrapper_sha256"]
        os.environ[dispatch.APPROVED_ADAPTER_SHA_ENV] = parity["adapter_sha256"]
        os.environ[dispatch.APPROVED_DISPATCH_SHA_ENV] = parity["dispatch_sha256"]
        dispatch.verify_installed_parity(wrapper_path=Path.home() / "deploy-prod.sh", adapter_path=installed_adapter, dispatch_path=Path.home() / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py")
        finding("installed-parity", "PASS", "exact-approved-main-material", "installed wrapper, immutable adapter, and dispatch helper match the exact approved main workflow pins")
    except Exception:
        finding("installed-parity", "BLOCKED", "parity-mismatch-or-unavailable", "installed wrapper, adapter, and dispatch parity could not be proven against the exact configured digests")
else:
    finding("installed-parity", "UNKNOWN", "parity-input-missing", "exact approved main workflow parity pins were unavailable")
operational_status = aggregate(checks)
missing = []
if sys.argv[4] not in validated_allowlist.producer_revisions:
    missing.append("producer revision")
if sys.argv[5] not in validated_allowlist.signer_revisions:
    missing.append("signer revision")
if missing:
    status = "BLOCKED" if operational_status == "PASS" else operational_status
    code = "missing-exact-revision" if operational_status == "PASS" else "operational-preflight"
    message = "receiver allowlist is missing the exact reviewed workflow revision" if operational_status == "PASS" else "receiver operational prerequisites must pass before an exact revision update can be considered"
    print(json.dumps({"status": status, "code": code, "message": message, "missing": missing, "authorizationStatus": "BLOCKED", "operationalStatus": operational_status, "checks": checks, "policySha256": hashlib.sha256(raw).hexdigest(), "allowlistSha256": hashlib.sha256(allowlist_raw).hexdigest(), "publicationName": publication_name, "publicationAbsent": True, "expectationSelection": "operation-specific", "expectationRoot": configured_root}))
else:
    print(json.dumps({"status": operational_status, "code": "operational-preflight", "message": "receiver operational prerequisites were inspected using existing bounded validators", "authorizationStatus": "PASS", "operationalStatus": operational_status, "checks": checks, "policySha256": hashlib.sha256(raw).hexdigest(), "allowlistSha256": hashlib.sha256(allowlist_raw).hexdigest(), "allowlistReady": True, "publicationName": publication_name, "publicationAbsent": True, "expectationSelection": "operation-specific", "expectationRoot": configured_root}))
"""
    parity = _workflow_parity_pins(config, identity.source_sha, runner)
    command = [str(config.receiver.get("receiver_python_executable", "python3")), "-c", policy_probe, policy_path, identity.producer_workflow, identity.signer_workflow, identity.producer_revision, identity.signer_revision, config.receiver_path("publication_root"), candidate["identityDigest"], expectation_root, config.receiver_path("expected_identity"), config.receiver_path("offline_expectation"), config.receiver_path("repository_root"), config.receiver_path("receiving_root"), json.dumps(parity, sort_keys=True, separators=(",", ":"))]
    result = _remote(config, command, runner, timeout=60)
    if result.returncode != 0:
        _fail(_safe_failure("receiver authorization and operational preflight", result), EXIT_AUTHORIZATION)
    try:
        evidence = json.loads(result.stdout)
    except json.JSONDecodeError:
        if "not canonical" in " ".join((result.stderr or result.stdout).split()).lower():
            _fail("receiver authorization custody is not canonical; rewrite the exact decoded value through the protected custody procedure", EXIT_AUTHORIZATION)
        _fail("receiver authorization policy probe returned malformed evidence", EXIT_AUTHORIZATION)
    if isinstance(evidence, dict) and evidence.get("status") is None and evidence.get("allowlistReady") is True:
        evidence["status"] = "PASS"
    _require(isinstance(evidence, dict) and evidence.get("status") in {"PASS", "BLOCKED", "UNKNOWN"} and SHA256_RE.fullmatch(str(evidence.get("policySha256", ""))) is not None, "receiver preflight returned incomplete evidence", EXIT_AUTHORIZATION)
    _require(evidence.get("publicationAbsent") is True and evidence.get("publicationName") == f"release-{candidate['identityDigest']}", "exact candidate immutable publication already exists", EXIT_RECONCILIATION)
    _require(evidence.get("expectationSelection") == "operation-specific" and evidence.get("expectationRoot") == expectation_root, "receiver expectation selection is incompatible with the operation-specific launcher flow", EXIT_AUTHORIZATION)
    _require(SHA256_RE.fullmatch(str(evidence.get("allowlistSha256", ""))) is not None, "receiver preflight omitted the exact allowlist digest", EXIT_AUTHORIZATION)
    if evidence.get("status") in {"BLOCKED", "UNKNOWN"}:
        return evidence
    _require(evidence.get("allowlistReady") is True, "receiver revision allowlist is not ready for the exact candidate", EXIT_AUTHORIZATION)
    return evidence


def _update_receiver_revision_allowlist(config: DeployConfig, candidate: dict[str, Any], expected_policy_sha256: str, expected_allowlist_sha256: str, runner: Runner) -> dict[str, Any]:
    """Append the exact candidate revision under the existing receiver lock."""
    policy_path = config.receiver_path("authorization_policy")
    lock_path = config.receiver_path("deployment_lock_file")
    identity = candidate["identity"]
    update_script = r'''
import hashlib, json, os, stat, sys
from pathlib import Path
from types import SimpleNamespace
installed_adapter = Path.home() / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
sys.path.insert(0, str(installed_adapter.parent))
import immutable_runtime_preparation as preparation
import trusted_ssh_artifact_delivery as delivery
import runtime_artifact_provenance as provenance

policy_path = Path(sys.argv[1])
lock_path = Path(sys.argv[2])
producer_revision = sys.argv[3]
signer_revision = sys.argv[4]
expected_policy_sha256 = sys.argv[5]
expected_allowlist_sha256 = sys.argv[6]
expected = SimpleNamespace(repository="tonykslee/ClashCookies", artifact_class="production-candidate", authorization_context="owner-approved-production-candidate-delivery-v1")
with preparation._operation_lock(lock_path):
    policy_before = policy_path.read_bytes()
    if hashlib.sha256(policy_before).hexdigest() != expected_policy_sha256:
        raise SystemExit("receiver authorization policy changed after preflight")
    policy = preparation._read_json(policy_path, 256 * 1024, "receiver authorization policy")
    _trust, allowlist, _journal = delivery._load_receiver_authorization_policy(policy_path, Path(sys.argv[7]), Path(sys.argv[8]), Path(policy["destination"]), expected)
    allowlist_path = Path(policy["allowlist_path"])
    before = allowlist_path.read_bytes()
    if hashlib.sha256(before).hexdigest() != expected_allowlist_sha256:
        raise SystemExit("receiver authorization allowlist changed after preflight")
    value = preparation._read_json(allowlist_path, 256 * 1024, "authorization revision allowlist")
    updated = dict(value)
    for field, required_revision in (("producer_revisions", producer_revision), ("signer_revisions", signer_revision)):
        entries = list(value[field])
        if required_revision not in entries:
            entries.append(required_revision)
        updated[field] = entries
    provenance.authorization_revision_allowlist_from_json(updated)
    check_bytes = provenance._canonical_json(updated) + b"\n"
    temporary = allowlist_path.with_name("." + allowlist_path.name + ".preflight." + str(os.getpid()) + "." + str(__import__("time").time_ns()) + ".tmp")
    descriptor = None
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(descriptor, "wb", closefd=True) as output:
            descriptor = None
            output.write(check_bytes)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, stat.S_IMODE(os.stat(allowlist_path).st_mode))
        os.replace(temporary, allowlist_path)
        directory = os.open(allowlist_path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
    after = allowlist_path.read_bytes()
    preparation._read_json(allowlist_path, 256 * 1024, "updated authorization revision allowlist")
    if after != check_bytes:
        raise SystemExit("receiver allowlist changed during protected update")
print(json.dumps({"status": "PASS", "policySha256": hashlib.sha256(policy_before).hexdigest(), "allowlistSha256Before": hashlib.sha256(before).hexdigest(), "allowlistSha256After": hashlib.sha256(after).hexdigest(), "allowlistBytesBefore": len(before), "allowlistBytesAfter": len(after), "producerRevision": producer_revision, "signerRevision": signer_revision}))
'''
    command = [str(config.receiver.get("receiver_python_executable", "python3")), "-c", update_script, policy_path, lock_path, identity.producer_revision, identity.signer_revision, expected_policy_sha256, expected_allowlist_sha256, config.receiver_path("repository_root"), config.receiver_path("receiving_root")]
    result = _remote(config, command, runner, timeout=60)
    try:
        evidence = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("receiver revision allowlist update returned malformed evidence", EXIT_AUTHORIZATION)
    _require(isinstance(evidence, dict) and evidence.get("status") == "PASS" and evidence.get("policySha256") == expected_policy_sha256 and SHA256_RE.fullmatch(str(evidence.get("allowlistSha256After", ""))) is not None, "receiver revision allowlist update did not verify exact protected bytes", EXIT_AUTHORIZATION)
    return evidence


def _private_no_replace_shell(remote_temp: str, remote_final: str, digest: str, size: int) -> str:
    quoted_temp = shlex.quote(remote_temp)
    quoted_final = shlex.quote(remote_final)
    return (
        f"set -eu; test -f {quoted_temp}; test ! -L {quoted_temp}; "
        f"test \"$(stat -c '%h' -- {quoted_temp})\" = 1; "
        f"chmod 600 -- {quoted_temp} && test \"$(stat -c '%a' -- {quoted_temp})\" = 600 && "
        f"test \"$(stat -c '%s' -- {quoted_temp})\" = {size} && "
        f"test \"$(sha256sum -- {quoted_temp} | awk '{{print $1}}')\" = {digest} && "
        f"test ! -e {quoted_final} && test ! -L {quoted_final} && ln -- {quoted_temp} {quoted_final} && test -f {quoted_final} && test ! -L {quoted_final} && "
        f"test \"$(stat -c '%h' -- {quoted_final})\" = 2 && test \"$(stat -c '%a' -- {quoted_final})\" = 600 && "
        f"test \"$(stat -c '%s' -- {quoted_final})\" = {size} && "
        f"test \"$(sha256sum -- {quoted_final} | awk '{{print $1}}')\" = {digest} && "
        f"rm -- {quoted_temp} && test ! -e {quoted_temp} && test \"$(stat -c '%h' -- {quoted_final})\" = 1 && "
        f"test \"$(stat -c '%a' -- {quoted_final})\" = 600 && test \"$(stat -c '%s' -- {quoted_final})\" = {size} && "
        f"test \"$(sha256sum -- {quoted_final} | awk '{{print $1}}')\" = {digest}"
    )


def _publish_private_no_replace(config: DeployConfig, local_path: Path, remote_dir: str, remote_name: str, runner: Runner, *, label: str) -> str:
    _remote_path(remote_dir, f"{label} directory")
    _require(re.fullmatch(r"[A-Za-z0-9._-]+", remote_name) is not None, f"{label} file name is malformed", EXIT_RECONCILIATION)
    digest, size = _local_digest(local_path)
    host = f"{config.local['ssh_user']}@{config.local['ssh_host']}"
    remote_final = f"{remote_dir}/{remote_name}"
    remote_temp = f"{remote_dir}/.{remote_name}.{uuid.uuid4().hex}.tmp"
    result = runner(_ssh_args(config, scp=True) + [str(local_path), f"{host}:{remote_temp}"], cwd=config.repository_root, timeout=120)
    _require(result.returncode == 0, _safe_failure(f"{label} staging", result), EXIT_RECONCILIATION)
    finalize = _private_no_replace_shell(remote_temp, remote_final, digest, size)
    _remote_shell(config, finalize, runner, timeout=60)
    return remote_final


def _prepare_receiver_expectations(config: DeployConfig, candidate: dict[str, Any], operation_id: str, workspace: Path, runner: Runner) -> dict[str, str]:
    _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", operation_id) is not None, "operation ID is not valid for receiver expectation custody", EXIT_RECONCILIATION)
    expectation = _fresh_receiver_expectation(candidate, config)
    identity_path = workspace / "receiver-expected-identity.json"
    expectation_path = workspace / "receiver-offline-expectation.json"
    _write_json(identity_path, provenance._authorization_identity_payload(candidate["identity"]))
    _write_json(expectation_path, expectation)
    remote_parent = _receiver_expectation_root(config)
    remote_dir = f"{remote_parent}/{operation_id}"
    _remote_path(remote_parent, "receiver expectation parent")
    _remote_path(remote_dir, "receiver expectation directory")
    _remote_shell(config, f"set -eu; umask 077; mkdir -m 700 -p -- {shlex.quote(remote_parent)}; test -d {shlex.quote(remote_parent)}; test ! -L {shlex.quote(remote_parent)}; test \"$(stat -c '%a' -- {shlex.quote(remote_parent)})\" = 700; test ! -e {shlex.quote(remote_dir)}; mkdir -m 700 -- {shlex.quote(remote_dir)}; test \"$(stat -c '%a' -- {shlex.quote(remote_dir)})\" = 700", runner, timeout=60)
    remote_identity = f"{remote_dir}/expected-identity.json"
    remote_expectation = f"{remote_dir}/offline-expectation.json"
    _publish_private_no_replace(config, identity_path, remote_dir, "expected-identity.json", runner, label="receiver identity expectation")
    _publish_private_no_replace(config, expectation_path, remote_dir, "offline-expectation.json", runner, label="receiver offline expectation")
    return {"expected_identity": remote_identity, "offline_expectation": remote_expectation}


def _invoke_preparation(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> tuple[str, str, dict[str, Any]]:
    identity_file = candidate.get("receiverExpectationPaths", {}).get("expected_identity", config.receiver_path("expected_identity"))
    command = [str(config.receiver.get("receiver_python_executable", "python3")), config.receiver_path("preparation_script"), "prepare", "--publication-root", config.receiver_path("publication_root"), "--prepared-root", config.receiver_path("prepared_root"), "--repository-root", config.receiver_path("repository_root"), "--identity-sha256", candidate["identityDigest"], "--identity-file", identity_file, "--authorization-policy", config.receiver_path("authorization_policy"), "--trusted-root", config.receiver_path("trusted_root"), "--trusted-root-version", str(config.receiver["trusted_root_version"]), "--legacy-source", config.receiver_path("legacy_source"), "--deployment-lock-file", config.receiver_path("deployment_lock_file"), "--database-headroom-bytes", str(int(config.receiver.get("database_headroom_bytes", 0))), "--host-headroom-bytes", str(int(config.receiver.get("host_headroom_bytes", 0)))]
    result = _remote(config, command, runner, timeout=1800)
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("immutable preparation did not return structured metadata", EXIT_RECONCILIATION)
    _require(isinstance(payload, dict) and payload.get("contract") == "clashcookies.immutable-runtime-preparation", "immutable preparation returned an unexpected contract", EXIT_RECONCILIATION)
    _require(isinstance(payload.get("candidate"), dict) and payload["candidate"].get("identity_sha256") == candidate["identityDigest"], "immutable preparation returned the wrong candidate identity", EXIT_RECONCILIATION)
    preparation_path = f"{config.receiver_path('prepared_root')}/candidate-{candidate['identityDigest']}/preparation.json"
    digest_probe = _remote(
        config,
        ["env", f"CC_RECEIVER_MODULE_ROOT={PurePosixPath(config.receiver_path('adapter_script')).parent}", str(config.receiver.get("receiver_python_executable", "python3")), "-c", "import hashlib,json,os,sys; sys.path.insert(0,os.environ['CC_RECEIVER_MODULE_ROOT']); import immutable_runtime_preparation as preparation; p=sys.argv[1]; raw,size=preparation._stable_file(__import__('pathlib').Path(p),4*1024*1024,'preparation metadata'); value=preparation._read_preparation(__import__('pathlib').Path(p)); print(json.dumps({'metadataSha256':hashlib.sha256(raw).hexdigest(),'bytes':size}))", preparation_path],
        runner,
        timeout=60,
    )
    try:
        evidence = json.loads(digest_probe.stdout)
    except json.JSONDecodeError:
        _fail("immutable preparation digest probe returned malformed evidence", EXIT_RECONCILIATION)
    metadata = evidence.get("metadataSha256") if isinstance(evidence, dict) else None
    _require(isinstance(metadata, str) and SHA256_RE.fullmatch(metadata) is not None, "immutable preparation did not expose the authoritative metadata digest", EXIT_RECONCILIATION)
    return metadata, "receiver preparation completed; authoritative preparation.json digest verified", payload


_BINDING_PROBE = r'''import hashlib, json, os, sys
from pathlib import Path
sys.path.insert(0, os.environ["CC_RECEIVER_MODULE_ROOT"])
import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import production_wrapper_immutable_runtime as wrapper

tx, config, stack, identity, _envelope, store = wrapper._transaction("activate", require_inherited_lock=False)
try:
 with tx._locked():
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
        "DEPLOY_RUNTIME_ENV_FILE": runtime_env,
        "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(config.receiver.get("container_name", "clashcookies-app")),
        "CC_IMMUTABLE_RUNTIME_NETWORK": str(config.receiver.get("network", "clashcookies-prod_default")),
    }
    command = ["env", *[f"{key}={value}" for key, value in environment.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"]
    result = _remote(config, command, runner, timeout=1800, input_text=_BINDING_PROBE)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("receiver binding inspection returned malformed evidence", EXIT_RECONCILIATION)
    _require(isinstance(value, dict) and isinstance(value.get("binding"), dict) and isinstance(value.get("bindingDigest"), str), "receiver binding inspection is incomplete", EXIT_RECONCILIATION)
    _require(activation.activation_binding_digest(value["binding"]) == value["bindingDigest"], "receiver binding digest failed local canonical revalidation", EXIT_RECONCILIATION)
    return value


def _build_request(config: DeployConfig, candidate: dict[str, Any], delivery_envelope: Path, activation_envelope: Path, operation_id: str, retry_key: str, binding: dict[str, Any]) -> dict[str, Any]:
    delivery = _read_json(delivery_envelope, "delivery authorization envelope")
    activation = _read_json(activation_envelope, "activation authorization envelope")
    identity = candidate["identity"]
    return {"contract": "clashcookies.production-activation-request", "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": candidate["standardCiRun"]["id"], "runAttempt": candidate["standardCiRun"]["attempt"], "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success"}}, "candidate": {"identitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": candidate["preparationMetadataSha256"]}, "operation": {"id": operation_id, "retryKey": retry_key, "incumbentPointerGeneration": binding["expected_pointer_generation"], "deliveryAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(delivery["record"])).hexdigest(), "activationAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(activation["record"])).hexdigest()}, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "trustedRoot": config.receiver_path("trusted_root"), "activationJournal": config.receiver_path("activation_journal"), "authorizationPolicy": config.receiver_path("authorization_policy"), "trustedRootVersion": str(config.receiver["trusted_root_version"]), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}}


def _publish_request(config: DeployConfig, request_path: Path, activation_envelope: Path, operation_id: str, runner: Runner) -> None:
    request_root = config.receiver_path("activation_request_root")
    _require(request_root is not None, "receiver activation request root is required", EXIT_RECONCILIATION)
    remote_dir = f"{request_root}/{operation_id}"
    _remote_path(remote_dir, "receiver activation request directory")
    quoted_dir = shlex.quote(remote_dir)
    _remote_shell(config, f"set -eu; umask 077; test ! -e {quoted_dir}; mkdir -m 700 -- {quoted_dir}; test \"$(stat -c '%a' -- {quoted_dir})\" = 700", runner, timeout=60)
    _publish_private_no_replace(config, request_path, remote_dir, "request.json", runner, label="receiver activation request")
    _publish_private_no_replace(config, activation_envelope, remote_dir, "activation-authorization.json", runner, label="receiver activation authorization")


def _workflow_runs(config: DeployConfig, workflow: str, runner: Runner) -> list[dict[str, Any]]:
    result = runner([str(config.local.get("gh_executable", "gh")), "run", "list", "--workflow", workflow, "--repo", config.repository, "--event", "workflow_dispatch", "--branch", "main", "--limit", "100", "--json", "databaseId,headSha,status,conclusion,createdAt,workflowName,displayTitle"], cwd=config.repository_root, timeout=60)
    _require(result.returncode == 0, _safe_failure("workflow run listing", result), EXIT_RECONCILIATION)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("workflow run listing returned malformed JSON", EXIT_RECONCILIATION)
    _require(isinstance(value, list) and all(isinstance(item, dict) for item in value), "workflow run listing is malformed", EXIT_RECONCILIATION)
    return value


def _dispatch_workflow(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner, *, receipt_path: Path | None = None, sleep_fn: Callable[[float], None] = time.sleep, allow_dispatch: bool = True) -> dict[str, Any]:
    workflow = str(config.transport.get("workflow_name", "Deploy Production"))
    request_run_name = f"Deploy Production {operation_id}"
    def receipt(value: dict[str, Any]) -> None:
        if receipt_path is not None:
            _write_json(receipt_path, value)
    receipt({"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "dispatch-started", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": None, "runAttempt": None})
    def matches(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        request_run_name = f"Deploy Production {operation_id}"
        return [item for item in rows if item.get("headSha") == target_sha and item.get("displayTitle") == request_run_name and item.get("workflowName") in {None, workflow}]

    before_rows = _workflow_runs(config, workflow, runner)
    existing = matches(before_rows)
    if len(existing) > 1:
        receipt({"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "correlation-failed", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": None, "runAttempt": None, "failure": "multiple exact request-bound workflow runs were observed before dispatch"})
        _fail("existing request-bound workflow runs are ambiguous; refusing to redispatch", EXIT_RECONCILIATION)
    run_id: int | None = existing[0].get("databaseId") if existing else None
    if run_id is None:
        if not allow_dispatch:
            _fail("receiver durable activation state exists but no exact workflow run was discoverable; refusing to redispatch", EXIT_RECONCILIATION)
        result = runner([str(config.local.get("gh_executable", "gh")), "workflow", "run", workflow, "--repo", config.repository, "--ref", "main", "-f", f"request_id={operation_id}", "-f", f"approved_main_sha={target_sha}"], cwd=config.repository_root, timeout=120)
        if result.returncode != 0:
            discovered = matches(_workflow_runs(config, workflow, runner))
            if len(discovered) == 1:
                run_id = discovered[0].get("databaseId")
            else:
                receipt({"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "dispatch-failed", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": None, "runAttempt": None, "failure": "workflow dispatch command failed and no unique existing run was discoverable"})
                _fail(_safe_failure("main-only workflow dispatch", result), EXIT_ACTIVATION)
        if run_id is None:
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                discovered = matches(_workflow_runs(config, workflow, runner))
                if len(discovered) > 1:
                    _fail("multiple exact request-bound workflow runs were observed after dispatch; correlation is ambiguous and refusing to assume latest", EXIT_RECONCILIATION)
                if discovered:
                    run_id = discovered[0].get("databaseId")
                    break
                sleep_fn(1.0)
    if type(run_id) is not int or run_id <= 0:
        _fail("workflow dispatch did not establish an exact request-bound run identity", EXIT_RECONCILIATION)
    metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}", runner, timeout=60)
    exact = isinstance(metadata, dict) and metadata.get("id") == run_id and metadata.get("path") == ".github/workflows/deploy-prod.yml" and metadata.get("event") == "workflow_dispatch" and metadata.get("head_branch") == "main" and metadata.get("head_sha") == target_sha and metadata.get("display_title") == request_run_name
    if not (exact and type(metadata.get("run_attempt")) is int and metadata["run_attempt"] > 0):
        receipt({"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "correlation-failed", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": run_id, "runAttempt": None, "failure": "identified run metadata was not exact"})
        _fail("workflow run identity is not exact", EXIT_RECONCILIATION)
    identified = {"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "run-identified", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": run_id, "runAttempt": metadata["run_attempt"], "headSha": target_sha, "createdAt": metadata.get("created_at"), "runName": request_run_name, "url": metadata.get("html_url")}
    receipt(identified)
    watched = runner([str(config.local.get("gh_executable", "gh")), "run", "watch", str(run_id), "--repo", config.repository, "--exit-status"], cwd=config.repository_root, timeout=10800)
    if watched.returncode != 0:
        receipt({**identified, "status": "watch-failed", "failure": "exact correlated workflow did not complete successfully"})
        _fail(_safe_failure("main-only workflow run", watched), EXIT_RECONCILIATION)
    metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}", runner, timeout=60)
    if not (isinstance(metadata, dict) and metadata.get("id") == run_id and metadata.get("path") == ".github/workflows/deploy-prod.yml" and metadata.get("event") == "workflow_dispatch" and metadata.get("head_branch") == "main" and metadata.get("head_sha") == target_sha and metadata.get("display_title") == request_run_name and metadata.get("run_attempt") == identified["runAttempt"] and metadata.get("status") == "completed" and metadata.get("conclusion") == "success"):
        receipt({**identified, "status": "terminal-failed", "failure": "exact correlated workflow did not produce the required successful terminal metadata"})
        _fail("workflow run identity or terminal result is not exact", EXIT_RECONCILIATION)
    final = {**identified, "status": "success", "conclusion": metadata.get("conclusion"), "completedAt": metadata.get("updated_at")}
    receipt(final)
    return final


_VERIFY_PROBE = r'''import json, os, sys
from pathlib import Path
sys.path.insert(0, os.environ["CC_RECEIVER_MODULE_ROOT"])
import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import production_wrapper_immutable_runtime as wrapper

request = wrapper._load_receiver_request("activate")
if request is None:
    raise SystemExit("receiver-owned activation request was not loaded")
tx, config, stack, identity, activation_envelope, store = wrapper._transaction("activate", require_inherited_lock=False)
try:
 with tx._locked():
  state = store.load()
  operation_id = os.environ["CC_IMMUTABLE_RUNTIME_OPERATION_ID"]
  candidate = os.environ["CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256"]
  metadata_sha = os.environ["CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256"]
  operation = state.get("activation_operations", {}).get(operation_id)
  if not isinstance(operation, dict) or operation.get("operation_id") != operation_id or operation.get("phase") != "successful-activation" or operation.get("candidate_release") != candidate or operation.get("preparation_metadata_sha256") != metadata_sha:
      raise SystemExit("durable activation result is not a verified successful exact operation")
  expected = operation.get("expected_pointer_generation")
  if type(expected) is not int or expected != int(os.environ["CC_IMMUTABLE_RUNTIME_EXPECTED_POINTER_GENERATION"]):
      raise SystemExit("durable operation generation does not match the approved binding")
  if state.get("active_release") != candidate or state.get("pointer_generation") != expected + 1:
      raise SystemExit("durable pointer commit does not match the exact signed operation")
  wrapper._validate_receiver_request_binding(request, tx, identity, activation_envelope, store, require_incumbent_pointer=False)
  binding = tx._operation_binding(operation)
  if activation.activation_binding_digest(binding) != os.environ["CC_IMMUTABLE_RUNTIME_APPROVED_BINDING_SHA256"]:
      raise SystemExit("durable operation binding does not match the approved activation binding")
  approved = tx._verify_activation_authorization(activation_envelope, identity, operation=activation.ACTIVATION_AUTHORIZATION_FORWARD, binding=binding, historical=True)
  consumed = tx._consumed_authority(operation, recovery=False, assume_locked=True)
  consumption = operation.get("forward_consumption")
  if not isinstance(consumption, dict) or consumed.record_sha256 != operation.get("authorization_record_sha256") or consumed.record_sha256 != approved.verification.record_sha256 or consumed.authorization_id != approved.authorization_id or consumed.retry_key != approved.retry_key or consumed.scope != activation.ACTIVATION_AUTHORIZATION_FORWARD or consumed.pointer_generation != expected:
      raise SystemExit("consumed activation authority does not match the protected signed operation")
  if request["operation"]["activationAuthorizationRecordSha256"] != consumed.record_sha256:
      raise SystemExit("receiver request does not name the consumed activation authority")
  prepared = tx.admit_prepared_material(candidate, metadata_sha, assume_locked=True)
  observations = operation.get("observations")
  observation = observations.get("candidate-health-verified") if isinstance(observations, dict) else None
  evidence = observation.get("evidence") if isinstance(observation, dict) else None
  if not isinstance(observation, dict) or observation.get("outcome") != "healthy" or not isinstance(evidence, dict):
      raise SystemExit("fresh authoritative candidate health evidence is missing")
  if evidence.get("operation_id") != operation_id or evidence.get("subject_release") != candidate or evidence.get("preparation_metadata_sha256") != metadata_sha:
      raise SystemExit("durable runtime evidence is not bound to the exact operation")
  coordinator = lifecycle.ImmutableRuntimeLifecycle(tx, config)
  contract = coordinator._candidate_contract(operation_id, expected_image_id=evidence.get("image_id"))
  ids = coordinator.docker.container_ids(name=config.container_name, timeout=config.docker_timeout_seconds)
  if len(ids) != 1:
      raise SystemExit("live runtime singleton is missing or ambiguous")
  inspected, inspection = coordinator._inspect_exact(ids[0], contract, require_running=True)
  coordinator._assert_singleton(exact_id=str(inspected.get("Id")))
  health = coordinator._health(contract, inspected)
  if health.get("runtime", {}).get("runtime_identity_sha256") != candidate or health.get("runtime", {}).get("preparation_metadata_sha256") != metadata_sha or health.get("runtime", {}).get("operation_id") != operation_id or health.get("runtime", {}).get("build_sha") != os.environ["CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA"]:
      raise SystemExit("authoritative health evidence is not bound to the exact runtime")
  migration = operation.get("migration")
  if not isinstance(migration, dict):
      raise SystemExit("activation migration outcome is missing")
  migration_observation = observations.get("migration-observed") if isinstance(observations, dict) else None
  if migration.get("required"):
      if not isinstance(migration_observation, dict) or migration_observation.get("outcome") not in {"applied", "already-applied", "not-required"}:
          raise SystemExit("required migration outcome is missing")
      coordinator._assert_migration_database_compatibility(operation, contract, expected="candidate")
  else:
      if migration.get("phase") != "not-required":
          raise SystemExit("no-migration outcome is not explicit")
      if migration.get("database_identity_sha256") is not None:
          coordinator._assert_migration_database_compatibility(operation, contract, expected="candidate")
  rollback_target = operation.get("rollback_target")
  if rollback_target in {None, retention.LEGACY_BASELINE_ID}:
      if store.legacy_baseline_status().get("status") != "preserved-verified":
          raise SystemExit("retained legacy rollback baseline is missing")
      rollback = {"name": "legacy-runtime-baseline"}
  else:
      rollback = wrapper._rollback_target_metadata(store, state, operation, store.root)
  print(json.dumps({"status": "PASS", "operationId": operation_id, "candidateRelease": candidate, "preparationMetadataSha256": metadata_sha, "pointerGeneration": state["pointer_generation"], "expectedPointerGeneration": expected, "authorization": {"recordSha256": consumed.record_sha256, "authorizationId": consumed.authorization_id, "retryKey": consumed.retry_key, "pointerGeneration": consumed.pointer_generation}, "preparation": {"metadataSha256": prepared.preparation_metadata_sha256}, "rollback": rollback, "migration": {"required": migration.get("required"), "phase": migration.get("phase"), "outcome": migration.get("outcome"), "databaseIdentitySha256": migration.get("database_identity_sha256")}, "runtime": {"identitySha256": health["runtime"]["runtime_identity_sha256"], "preparationMetadataSha256": health["runtime"]["preparation_metadata_sha256"], "operationId": health["runtime"]["operation_id"], "buildSha": health["runtime"]["build_sha"]}, "singleton": {"count": 1, "containerId": inspection["container_id"]}}, sort_keys=True))
finally:
 stack.close()
'''


def _verify_final(config: DeployConfig, candidate: dict[str, Any], operation_id: str, dispatch: dict[str, Any], runner: Runner) -> dict[str, Any]:
    module_root = str(PurePosixPath(config.receiver_path("adapter_script")).parent)
    env = {"CC_RECEIVER_MODULE_ROOT": module_root, "CC_IMMUTABLE_RUNTIME_MODE": "activate", "CC_IMMUTABLE_RUNTIME_REQUEST_ID": operation_id, "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": config.receiver_path("activation_request_root"), "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_RETRY_KEY": operation_id, "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": candidate["identityDigest"], "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": candidate["preparationMetadataSha256"], "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": candidate["targetSha"], "CC_IMMUTABLE_RUNTIME_APPROVED_BINDING_SHA256": candidate["bindingDigest"], "CC_IMMUTABLE_RUNTIME_EXPECTED_POINTER_GENERATION": str(candidate["binding"]["expected_pointer_generation"]), "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": config.receiver_path("publication_root"), "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": config.receiver_path("prepared_root"), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": config.receiver_path("repository_root"), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": config.receiver_path("trusted_root"), "CC_RECEIVER_TRUSTED_ROOT": config.receiver_path("trusted_root"), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": str(config.receiver["trusted_root_version"]), "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"), "CC_RECEIVER_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"), "CC_RECEIVER_AUTHORIZATION_POLICY": config.receiver_path("authorization_policy"), "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE": config.receiver_path("legacy_source"), "DEPLOY_LOCK_FILE": config.receiver_path("deployment_lock_file"), "DEPLOY_RUNTIME_ENV_FILE": config.receiver.get("runtime_env_file") or f"{config.receiver_path('repository_root')}/.env", "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(config.receiver.get("container_name", "clashcookies-app")), "CC_IMMUTABLE_RUNTIME_NETWORK": str(config.receiver.get("network", "clashcookies-prod_default")), "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(int(config.receiver.get("host_port", 8085))), "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": str(config.receiver.get("health_path", "/healthz"))}
    result = _remote(config, ["env", *[f"{key}={value}" for key, value in env.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"], runner, timeout=120, input_text=_VERIFY_PROBE)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("final receiver verification returned malformed evidence", EXIT_RECONCILIATION)
    _require(isinstance(value, dict) and value.get("status") == "PASS", "final receiver verification did not pass", EXIT_RECONCILIATION)
    _require(value.get("operationId") == operation_id and value.get("candidateRelease") == candidate["identityDigest"] and value.get("preparationMetadataSha256") == candidate["preparationMetadataSha256"], "final receiver evidence is not bound to the exact operation and preparation", EXIT_RECONCILIATION)
    _require(value.get("expectedPointerGeneration") == candidate["binding"]["expected_pointer_generation"] and value.get("pointerGeneration") == candidate["binding"]["expected_pointer_generation"] + 1, "final receiver evidence does not prove the signed pointer transition", EXIT_RECONCILIATION)
    migration = value.get("migration")
    runtime = value.get("runtime")
    singleton = value.get("singleton")
    authorization = value.get("authorization")
    preparation = value.get("preparation")
    rollback = value.get("rollback")
    _require(isinstance(migration, dict) and isinstance(runtime, dict) and isinstance(singleton, dict) and isinstance(authorization, dict) and isinstance(preparation, dict) and isinstance(rollback, dict) and singleton.get("count") == 1, "final receiver evidence is incomplete", EXIT_RECONCILIATION)
    _require(authorization.get("pointerGeneration") == candidate["binding"]["expected_pointer_generation"] and preparation.get("metadataSha256") == candidate["preparationMetadataSha256"] and rollback, "final authority, preparation, or rollback evidence is incomplete", EXIT_RECONCILIATION)
    _require(runtime.get("identitySha256") == candidate["identityDigest"] and runtime.get("preparationMetadataSha256") == candidate["preparationMetadataSha256"] and runtime.get("operationId") == operation_id and runtime.get("buildSha") == candidate["targetSha"], "final runtime evidence is not exact", EXIT_RECONCILIATION)
    return {"contract": EVIDENCE_CONTRACT, "version": 1, "status": "PASS", "observedAt": _now_stamp(), "candidateSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "operationId": operation_id, "dispatch": dispatch, "result": value}


_CONTINUATION_TERMINAL_PHASES = {"verified", "declined", "reconciled", "manual-reconciled"}
_FINAL_VERIFICATION_RETRY_DELAYS = (1.0, 2.0)


def _is_transient_lock_failure(error: BaseException) -> bool:
    text = " ".join(str(error).split()).lower()
    return any(marker in text for marker in ("deployment lock", "another_deployment_is_running", "lock contention", "lock is held", "lock acquisition"))


def _verify_final_with_retries(config: DeployConfig, candidate: dict[str, Any], operation_id: str, dispatch: dict[str, Any], runner: Runner, *, sleep_fn: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    """Retry only the read-only terminal probe when the receiver lock is transiently held."""
    for attempt, delay in enumerate((*_FINAL_VERIFICATION_RETRY_DELAYS, None), start=1):
        try:
            return _verify_final(config, candidate, operation_id, dispatch, runner)
        except DeployProdError as error:
            if not _is_transient_lock_failure(error) or delay is None:
                raise
            print(f"Final verification is waiting for the receiver deployment lock (bounded retry {attempt}/{len(_FINAL_VERIFICATION_RETRY_DELAYS)}).")
            sleep_fn(delay)
    _fail("final receiver verification did not complete", EXIT_RECONCILIATION)


def _validate_activation_request_binding(request: dict[str, Any], candidate: dict[str, Any], operation_id: str, retry_key: str, binding: dict[str, Any], *, delivery_envelope: dict[str, Any] | None = None, activation_envelope: dict[str, Any] | None = None) -> None:
    """Validate the exact local request before it can be published or dispatched."""
    _require(set(request) == {"contract", "version", "requestId", "mode", "approvedMain", "candidate", "preparation", "operation", "activationAuthorizationFile", "runtime"}, "activation request schema is incomplete or ambiguous", EXIT_RECONCILIATION)
    _require(request.get("contract") == "clashcookies.production-activation-request" and request.get("version") == 1, "activation request contract is unsupported", EXIT_RECONCILIATION)
    _require(request.get("requestId") == operation_id and request.get("mode") == "activate", "activation request identity does not match the retained operation", EXIT_RECONCILIATION)
    approved = request.get("approvedMain")
    _require(isinstance(approved, dict) and set(approved) == {"sourceSha", "sourceRef", "event", "producerRunId", "producerRunAttempt", "artifactServiceZipSha256", "archiveSha256", "standardCi"}, "activation request approved-main binding is incomplete", EXIT_RECONCILIATION)
    identity = candidate["identity"]
    _require(approved.get("sourceSha") == identity.source_sha and approved.get("sourceRef") == provenance.RELEASE_SOURCE_REF and approved.get("event") == provenance.RELEASE_EVENT, "activation request source binding does not match retained identity", EXIT_RECONCILIATION)
    _require(type(approved.get("producerRunId")) is int and approved.get("producerRunId") == identity.run_id and type(approved.get("producerRunAttempt")) is int and approved.get("producerRunAttempt") == identity.run_attempt, "activation request producer run binding does not match retained identity", EXIT_RECONCILIATION)
    _require(approved.get("artifactServiceZipSha256") == identity.artifact_service_zip_sha256 and approved.get("archiveSha256") == identity.archive_sha256, "activation request artifact binding does not match retained identity", EXIT_RECONCILIATION)
    standard = approved.get("standardCi")
    expected_standard = candidate.get("standardCiRun") or {}
    producer_run = candidate.get("candidateRun") or {}
    _require((producer_run.get("id"), producer_run.get("attempt")) != (expected_standard.get("id"), expected_standard.get("attempt")), "activation request producer and Standard CI run identities must remain distinct", EXIT_RECONCILIATION)
    _require(isinstance(standard, dict) and set(standard) == {"workflow", "runId", "runAttempt", "sourceSha", "status", "conclusion"} and standard.get("workflow") == provenance.STANDARD_CI_WORKFLOW and type(standard.get("runId")) is int and standard.get("runId") == expected_standard.get("id") and type(standard.get("runAttempt")) is int and standard.get("runAttempt") == expected_standard.get("attempt") and standard.get("sourceSha") == identity.source_sha and standard.get("status") == "completed" and standard.get("conclusion") == "success", "activation request Standard CI binding does not match the retained Standard CI run", EXIT_RECONCILIATION)
    retained_standard = (candidate.get("verificationContext") or {}).get("standardCi")
    if isinstance(retained_standard, dict):
        _require(all(retained_standard.get(field) == standard.get(field) for field in ("workflow", "runId", "runAttempt", "sourceSha", "status", "conclusion")), "activation request Standard CI binding does not match retained verification context", EXIT_RECONCILIATION)
    candidate_binding = request.get("candidate")
    _require(isinstance(candidate_binding, dict) and set(candidate_binding) == {"identitySha256", "verificationContextSha256", "artifactServiceZipSha256", "archiveSha256"} and candidate_binding.get("identitySha256") == candidate["identityDigest"] and candidate_binding.get("verificationContextSha256") == candidate["contextDigest"] and candidate_binding.get("artifactServiceZipSha256") == identity.artifact_service_zip_sha256 and candidate_binding.get("archiveSha256") == identity.archive_sha256, "activation request candidate binding does not match retained evidence", EXIT_RECONCILIATION)
    preparation_binding = request.get("preparation")
    _require(isinstance(preparation_binding, dict) and set(preparation_binding) == {"metadataSha256"} and preparation_binding.get("metadataSha256") == candidate.get("preparationMetadataSha256"), "activation request preparation binding does not match retained preparation", EXIT_RECONCILIATION)
    operation = request.get("operation")
    _require(isinstance(operation, dict) and set(operation) == {"id", "retryKey", "incumbentPointerGeneration", "deliveryAuthorizationRecordSha256", "activationAuthorizationRecordSha256"} and operation.get("id") == operation_id and operation.get("retryKey") == retry_key and type(operation.get("incumbentPointerGeneration")) is int and operation.get("incumbentPointerGeneration") == binding.get("expected_pointer_generation") and SHA256_RE.fullmatch(str(operation.get("deliveryAuthorizationRecordSha256"))) is not None and SHA256_RE.fullmatch(str(operation.get("activationAuthorizationRecordSha256"))) is not None, "activation request durable binding does not match the retained activation binding", EXIT_RECONCILIATION)
    _require(request.get("activationAuthorizationFile") == "activation-authorization.json", "activation request activation authorization filename is not receiver-fixed", EXIT_RECONCILIATION)
    if delivery_envelope is not None:
        _require(operation["deliveryAuthorizationRecordSha256"] == activation.authorization_record_digest(delivery_envelope), "activation request delivery authorization digest does not match the retained envelope", EXIT_RECONCILIATION)
    if activation_envelope is not None:
        _require(operation["activationAuthorizationRecordSha256"] == activation.authorization_record_digest(activation_envelope), "activation request activation authorization digest does not match the retained envelope", EXIT_RECONCILIATION)


_RECEIVER_STATE_PROBE = r'''import hashlib, json, os, sys
from pathlib import Path
sys.path.insert(0, os.environ["CC_RECEIVER_MODULE_ROOT"])
import durable_artifact_retention as retention
import immutable_runtime_preparation as preparation
import runtime_artifact_provenance as provenance

publication = Path(os.environ["CC_STATE_PUBLICATION_ROOT"])
prepared_root = Path(os.environ["CC_STATE_PREPARED_ROOT"])
repository = Path(os.environ["CC_STATE_REPOSITORY_ROOT"])
identity_sha = os.environ["CC_STATE_IDENTITY_SHA256"]
context_sha = os.environ.get("CC_STATE_CONTEXT_SHA256")
operation_id = os.environ["CC_STATE_OPERATION_ID"]
metadata_sha = os.environ.get("CC_STATE_METADATA_SHA256")
store = retention.RetentionStore(publication, repository_root=repository, require_durable=False)
state = store.load()
record = state.get("releases", {}).get(identity_sha)
result = {"contract": "clashcookies.receiver-continuation-state", "version": 1, "status": "PASS", "retainedCandidate": False, "prepared": False, "preparedMetadataSha256": None, "activationOperation": None, "pointerGeneration": state.get("pointer_generation"), "activeRelease": state.get("active_release")}
request_root = os.environ.get("CC_STATE_REQUEST_ROOT")
if request_root:
    request_dir = Path(request_root) / operation_id
    request_path = request_dir / "request.json"
    authorization_path = request_dir / "activation-authorization.json"
    result["request"] = {"requestPresent": request_path.is_file(), "authorizationPresent": authorization_path.is_file()}
    if request_path.is_file():
        result["request"]["requestSha256"] = hashlib.sha256(request_path.read_bytes()).hexdigest()
    if authorization_path.is_file():
        result["request"]["authorizationSha256"] = hashlib.sha256(authorization_path.read_bytes()).hexdigest()
    if request_path.is_file():
        try:
            os.environ["CC_IMMUTABLE_RUNTIME_REQUEST_ID"] = operation_id
            os.environ["CC_IMMUTABLE_RUNTIME_REQUEST_ROOT"] = request_root
            os.environ["CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA"] = identity_sha
            os.environ["CC_RECEIVER_TRUSTED_ROOT"] = os.environ["CC_STATE_TRUSTED_ROOT"]
            os.environ["CC_RECEIVER_ACTIVATION_JOURNAL"] = os.environ["CC_STATE_ACTIVATION_JOURNAL"]
            import production_wrapper_immutable_runtime as wrapper
            wrapper._load_receiver_request("activate")
            result["request"]["schemaValid"] = True
        except Exception:
            result["status"] = "BLOCKED"
            result["diagnostic"] = "retained activation request failed the canonical receiver request validator"
if isinstance(record, dict) and record.get("identity_sha256") == identity_sha:
    release_path = publication / str(record.get("publication_name", ""))
    result["retainedCandidate"] = release_path.is_dir() and not release_path.is_symlink()
    context_path = release_path / "independent-verification-context.json"
    try:
        identity = provenance.TrustedReleaseIdentity(**record["identity"])
        context_raw = context_path.read_bytes()
        context = json.loads(context_raw.decode("utf-8"))
        provenance.validate_candidate_verification_context(context, identity)
        if context_raw != provenance._canonical_json(context) + b"\n":
            raise ValueError("context is not canonical")
    except Exception:
        result["status"] = "BLOCKED"
        result["diagnostic"] = "retained candidate identity or verification context failed the canonical validator"
    if result["retainedCandidate"] and context_sha:
        result["retainedContextSha256"] = hashlib.sha256(context_path.read_bytes()).hexdigest() if context_path.is_file() else None
        if result["retainedContextSha256"] != context_sha:
            result["status"] = "BLOCKED"
            result["diagnostic"] = "retained verification context digest conflicts with the original operation"
    authorization_path = release_path / "authorization-envelope.json"
    if result["retainedCandidate"]:
        try:
            envelope = json.loads(authorization_path.read_text(encoding="utf-8"))
            identity = provenance.TrustedReleaseIdentity(**record["identity"])
            policy_path = Path(os.environ["CC_STATE_AUTHORIZATION_POLICY"])
            trusted_root = Path(os.environ["CC_STATE_TRUSTED_ROOT"])
            trust, allowlist, _allowlist_path, journal_path = preparation._load_policy(policy_path, repository, publication, prepared_root, trusted_root)
            journal = provenance.AuthorizationReplayJournal(journal_path, repository_root=repository)
            replay = journal.inspect(envelope, identity, allowlist, trust, operation="forward-release", allow_consumed=True)
            result["deliveryReplayState"] = replay.get("state")
        except Exception:
            result["status"] = "BLOCKED"
            result["diagnostic"] = "retained delivery authorization or replay state is missing, expired, or conflicts with receiver policy"
    preparation_metadata = sorted({item.get("metadata_sha256") for item in state.get("operations", {}).values() if isinstance(item, dict) and item.get("kind") == "immutable-runtime-preparation" and item.get("release_sha256") == identity_sha and item.get("phase") == "completed" and isinstance(item.get("metadata_sha256"), str)})
    if len(preparation_metadata) > 1:
        result["status"] = "BLOCKED"
        result["diagnostic"] = "receiver retained multiple conflicting completed preparation metadata records"
    elif preparation_metadata:
        observed_metadata = preparation_metadata[0]
        result["preparedMetadataSha256"] = observed_metadata
        metadata_path = prepared_root / ("candidate-" + identity_sha) / "preparation.json"
        try:
            preparation._read_preparation(metadata_path)
            metadata_digest = hashlib.sha256(metadata_path.read_bytes()).hexdigest()
        except Exception:
            metadata_digest = None
        result["prepared"] = metadata_digest == observed_metadata and (not metadata_sha or observed_metadata == metadata_sha)
        if not result["prepared"]:
            result["status"] = "BLOCKED"
            result["diagnostic"] = "receiver completed preparation evidence is missing, conflicting, or not bound to the original metadata"
operation = state.get("activation_operations", {}).get(operation_id)
if isinstance(operation, dict):
    result["activationOperation"] = {key: operation.get(key) for key in ("operation_id", "retry_key", "candidate_release", "preparation_metadata_sha256", "phase", "expected_pointer_generation", "authorization_record_sha256", "rollback_authorization_record_sha256")}
    if result["preparedMetadataSha256"] is None and isinstance(operation.get("preparation_metadata_sha256"), str):
        result["preparedMetadataSha256"] = operation["preparation_metadata_sha256"]
    if operation.get("candidate_release") != identity_sha or (metadata_sha and operation.get("preparation_metadata_sha256") != metadata_sha):
        result["status"] = "BLOCKED"
        result["diagnostic"] = "durable activation operation is bound to different retained material"
if not result["retainedCandidate"]:
    result["status"] = "BLOCKED"
    result["diagnostic"] = "exact retained candidate publication is unavailable"
print(json.dumps(result, sort_keys=True))
'''


def _inspect_receiver_state(config: DeployConfig, candidate: dict[str, Any], operation_id: str, metadata_sha: str | None, runner: Runner) -> dict[str, Any]:
    module_root = str(PurePosixPath(config.receiver_path("adapter_script")).parent)
    environment = {
        "CC_RECEIVER_MODULE_ROOT": module_root,
        "CC_STATE_PUBLICATION_ROOT": config.receiver_path("publication_root"),
        "CC_STATE_PREPARED_ROOT": config.receiver_path("prepared_root"),
        "CC_STATE_REPOSITORY_ROOT": config.receiver_path("repository_root"),
        "CC_STATE_AUTHORIZATION_POLICY": config.receiver_path("authorization_policy"),
        "CC_STATE_TRUSTED_ROOT": config.receiver_path("trusted_root"),
        "CC_STATE_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"),
        "CC_RECEIVER_AUTHORIZATION_POLICY": config.receiver_path("authorization_policy"),
        "CC_STATE_IDENTITY_SHA256": candidate["identityDigest"],
        "CC_STATE_CONTEXT_SHA256": candidate["contextDigest"],
        "CC_STATE_OPERATION_ID": operation_id,
        "CC_STATE_REQUEST_ROOT": config.receiver_path("activation_request_root"),
    }
    if metadata_sha:
        environment["CC_STATE_METADATA_SHA256"] = metadata_sha
    command = ["env", *[f"{key}={value}" for key, value in environment.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"]
    result = _remote(config, command, runner, timeout=120, input_text=_RECEIVER_STATE_PROBE)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("receiver continuation inspection returned malformed evidence", EXIT_RECONCILIATION)
    _require(isinstance(value, dict) and value.get("contract") == "clashcookies.receiver-continuation-state" and value.get("status") in {"PASS", "BLOCKED", "UNKNOWN"}, "receiver continuation inspection is incomplete", EXIT_RECONCILIATION)
    return value


def _find_unresolved_manifest(workspace_root: Path) -> tuple[Path, dict[str, Any]] | None:
    unresolved: list[tuple[Path, dict[str, Any]]] = []
    for manifest_path in workspace_root.glob("activate-*/orchestration.json"):
        value = _read_json(manifest_path, "prior operation evidence")
        if value.get("phase") not in _CONTINUATION_TERMINAL_PHASES:
            unresolved.append((manifest_path, value))
    if len(unresolved) > 1:
        _fail("multiple unresolved operations exist; safe continuation cannot establish a unique operation", EXIT_RECONCILIATION)
    return unresolved[0] if unresolved else None


def _load_continuation_candidate(workspace: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    """Rehydrate only exact bytes retained by the interrupted launcher operation."""
    identity_path = workspace / "candidate-identity.json"
    identity_payload = _read_canonical_json(identity_path, "retained candidate identity")
    try:
        identity = provenance.TrustedReleaseIdentity(**identity_payload)
        provenance.validate_trusted_release_identity(identity)
    except (TypeError, ValueError, provenance.ProvenanceError) as error:
        _fail(f"continuation candidate identity is malformed: {error}", EXIT_RECONCILIATION)
    _require(identity_payload == provenance._authorization_identity_payload(identity), "retained candidate identity is not the exact canonical authorization identity", EXIT_RECONCILIATION)
    context_path = workspace / "verification-context.json"
    service_zip = workspace / "artifact-service.zip"
    attestation = workspace / "attestation-bundle.json"
    for path, label in ((context_path, "retained verification context"), (service_zip, "retained artifact-service ZIP"), (attestation, "retained attestation bundle")):
        _safe_local(path, label, directory=False)
    identity_digest = provenance._identity_fingerprint(identity)
    try:
        context, context_digest, _verified_at = provenance.load_owner_approval_context(context_path, identity)
    except (OSError, TypeError, ValueError, provenance.ProvenanceError) as error:
        _fail(f"retained verification context failed canonical validation: {error}", EXIT_RECONCILIATION)
    _require(manifest.get("candidateIdentitySha256") in {None, identity_digest} and manifest.get("verificationContextSha256") in {None, context_digest}, "continuation retained evidence conflicts with the original manifest", EXIT_RECONCILIATION)
    candidate_run = manifest.get("candidateRun")
    standard_run = manifest.get("standardCiRun")
    _require(isinstance(candidate_run, dict) and isinstance(standard_run, dict), "continuation is missing distinct producer and Standard CI run identities", EXIT_RECONCILIATION)
    _require((candidate_run.get("id"), candidate_run.get("attempt")) != (standard_run.get("id"), standard_run.get("attempt")), "continuation producer and Standard CI run identities must remain distinct", EXIT_RECONCILIATION)
    _require(candidate_run.get("id") == identity.run_id and candidate_run.get("attempt") == identity.run_attempt, "continuation producer run identity conflicts with retained identity", EXIT_RECONCILIATION)
    retained_standard = context.get("standardCi")
    if isinstance(retained_standard, dict):
        _require(retained_standard.get("workflow") == provenance.STANDARD_CI_WORKFLOW and retained_standard.get("runId") == standard_run.get("id") and retained_standard.get("runAttempt") == standard_run.get("attempt") and retained_standard.get("sourceSha") == identity.source_sha and retained_standard.get("status") == "completed" and retained_standard.get("conclusion") == "success", "continuation Standard CI identity conflicts with retained verification context", EXIT_RECONCILIATION)
    return {"targetSha": manifest.get("targetSha") or identity.source_sha, "identity": identity, "identityPath": identity_path, "contextPath": context_path, "verificationContext": context, "identityDigest": identity_digest, "contextDigest": context_digest, "serviceZip": service_zip, "attestation": attestation, "candidateRun": candidate_run, "standardCiRun": standard_run}


def _continuation_decision(manifest: dict[str, Any], receiver: dict[str, Any]) -> str:
    """Choose a next action from receiver state plus exact retained local evidence."""
    if receiver.get("status") != "PASS":
        _fail("prior operation is unresolved; receiver state is not authoritative enough for safe continuation: " + str(receiver.get("diagnostic", "inspect current receiver custody and durable state")), EXIT_RECONCILIATION)
    phase = manifest.get("phase")
    resume_phase = manifest.get("uncertainFromPhase") if phase == "reconciliation-required" else phase
    if phase == "reconciliation-required":
        _require(isinstance(resume_phase, str) and resume_phase != "reconciliation-required", "prior operation is unresolved; reconciliation evidence does not preserve the original uncertain phase", EXIT_RECONCILIATION)
    if receiver.get("retainedCandidate") is not True:
        _fail("prior operation is unresolved; exact retained candidate is not established, so delivery cannot be retried safely", EXIT_RECONCILIATION)
    operation = receiver.get("activationOperation")
    if operation is not None:
        _require(operation.get("operation_id") == manifest.get("operationId") and operation.get("candidate_release") == manifest.get("candidateIdentitySha256"), "prior operation is unresolved; receiver durable activation state conflicts with the original operation", EXIT_RECONCILIATION)
        if operation.get("phase") in {"successful-activation", "successful-rollback"}:
            return "final-verification"
        if operation.get("phase") in {"recovery-required", "rollback-intent", "rollback-observed", "compensation-authorization-consumption-pending"}:
            _fail("prior operation is unresolved; receiver durable state requires separately authorized canonical recovery", EXIT_RECONCILIATION)
        return "activation-continuation"
    if resume_phase in {"receiver-expectations-started", "receiver-expectations-published"}:
        _fail("prior operation is unresolved; delivery evidence is incomplete and receiver state does not prove an exact retained publication", EXIT_RECONCILIATION)
    if resume_phase == "delivered":
        return "binding" if receiver.get("prepared") is True else "preparation"
    if resume_phase == "prepared":
        _require(receiver.get("prepared") is True, "prior operation is unresolved; exact retained preparation is not established", EXIT_RECONCILIATION)
        return "binding"
    if resume_phase == "binding-inspected":
        _require(receiver.get("prepared") is True, "prior operation is unresolved; exact retained preparation is not established", EXIT_RECONCILIATION)
        return "activation-authorization"
    if resume_phase in {"activation-authorized", "request-publication-started", "request-published"}:
        _require(receiver.get("prepared") is True, "prior operation is unresolved; exact retained preparation is not established", EXIT_RECONCILIATION)
        return "activation-continuation"
    if resume_phase in {"dispatch-started", "activation-dispatched"}:
        _require(receiver.get("prepared") is True, "prior operation is unresolved; exact retained preparation is not established", EXIT_RECONCILIATION)
        return "dispatch-continuation"
    _fail(f"prior operation is unresolved; no safe continuation is defined for receiver-confirmed local phase {resume_phase}", EXIT_RECONCILIATION)


def _path_in_workspace(value: Any, workspace: Path, label: str) -> Path:
    _require(isinstance(value, str) and value != "", f"{label} is missing", EXIT_RECONCILIATION)
    path = Path(value)
    if not path.is_absolute():
        path = workspace / path
    _safe_local(path, label, directory=False)
    return path


def _continue_locked(config: DeployConfig, manifest_path: Path, manifest: dict[str, Any], *, runner: Runner, input_fn: Callable[[str], str]) -> int:
    """Continue one unresolved operation using receiver-owned state and retained bytes."""
    workspace = manifest_path.parent
    operation_id = manifest.get("operationId")
    retry_key = manifest.get("retryKey")
    _require(isinstance(operation_id, str) and REQUEST_ID_RE.fullmatch(operation_id) is not None, "prior operation is unresolved; operation identity is malformed", EXIT_RECONCILIATION)
    _require(isinstance(retry_key, str) and retry_key != "", "prior operation is unresolved; retry identity is malformed", EXIT_RECONCILIATION)
    candidate = _load_continuation_candidate(workspace, manifest)
    _require(candidate["targetSha"] == manifest.get("targetSha", candidate["targetSha"]), "prior operation is unresolved; retained source revision conflicts with the original operation", EXIT_RECONCILIATION)
    metadata_sha = manifest.get("preparationMetadataSha256")
    if metadata_sha is not None:
        _require(isinstance(metadata_sha, str) and SHA256_RE.fullmatch(metadata_sha) is not None, "prior operation is unresolved; preparation metadata digest is malformed", EXIT_RECONCILIATION)
        candidate["preparationMetadataSha256"] = metadata_sha
    _authorize_continuation_inspection(workspace, manifest, candidate, operation_id, input_fn)
    state = _inspect_receiver_state(config, candidate, operation_id, metadata_sha if isinstance(metadata_sha, str) else None, runner)
    if metadata_sha is None:
        observed_metadata = state.get("preparedMetadataSha256")
        _require(observed_metadata is None or (isinstance(observed_metadata, str) and SHA256_RE.fullmatch(observed_metadata) is not None), "prior operation is unresolved; receiver preparation metadata is malformed", EXIT_RECONCILIATION)
        if observed_metadata is not None:
            candidate["preparationMetadataSha256"] = observed_metadata
            metadata_sha = observed_metadata
            manifest["preparationMetadataSha256"] = observed_metadata
    decision = _continuation_decision(manifest, state)
    _require(state.get("deliveryReplayState") in {"reserved", "consumed"}, "prior operation is unresolved; exact retained delivery replay state is unavailable or ambiguous", EXIT_RECONCILIATION)
    if isinstance(state.get("request"), dict) and state["request"].get("requestPresent"):
        _require(state["request"].get("schemaValid") is True, "prior operation is unresolved; retained activation request did not pass the canonical receiver validator", EXIT_RECONCILIATION)
    manifest.update({"continuation": {"observedAt": _now_stamp(), "receiverState": {key: state.get(key) for key in ("status", "retainedCandidate", "prepared", "pointerGeneration", "activeRelease", "activationOperation", "request") if key in state}, "decision": decision}})
    _write_manifest(workspace, manifest)

    if manifest.get("phase") in {"delivered", "prepared", "binding-inspected", "activation-authorized", "request-publication-started", "request-published", "dispatch-started", "activation-dispatched", "reconciliation-required"}:
        delivery_result_path = workspace / "delivery-result.json"
        _require(delivery_result_path.is_file() and not delivery_result_path.is_symlink(), "prior operation is unresolved; exact delivery result evidence is unavailable, so it cannot be reconstructed", EXIT_RECONCILIATION)
        delivery_result = _read_json(delivery_result_path, "retained delivery result")
        _require(delivery_result.get("identitySha256") == candidate["identityDigest"], "prior operation is unresolved; retained delivery evidence names a different candidate", EXIT_RECONCILIATION)

    if decision == "preparation":
        metadata_sha, prep_note, preparation_response = _invoke_preparation(config, {**candidate, "preparationMetadataSha256": "0" * 64}, runner)
        candidate["preparationMetadataSha256"] = metadata_sha
        preparation_response_path = workspace / "preparation-response.json"
        _write_json(preparation_response_path, preparation_response)
        response_digest, _ = _local_digest(preparation_response_path)
        manifest.update({"phase": "prepared", "preparationMetadataSha256": metadata_sha, "preparation": prep_note, "preparationResponse": "preparation-response.json", "preparationResponseSha256": response_digest})
        _write_manifest(workspace, manifest)
        state = _inspect_receiver_state(config, candidate, operation_id, metadata_sha, runner)
        _require(state.get("prepared") is True, "continuation preparation completed locally but the receiver did not confirm the exact retained preparation", EXIT_RECONCILIATION)
        decision = "binding"

    if "preparationMetadataSha256" not in candidate:
        candidate["preparationMetadataSha256"] = manifest.get("preparationMetadataSha256")
    _require(isinstance(candidate.get("preparationMetadataSha256"), str), "prior operation is unresolved; exact preparation metadata is unavailable", EXIT_RECONCILIATION)

    binding_path = workspace / "activation-binding.json"
    if decision == "binding":
        binding_result = _probe_binding(config, candidate, operation_id, retry_key, runner)
        binding = binding_result["binding"]
        binding_digest = binding_result["bindingDigest"]
        _require(binding.get("operation_id") == operation_id and binding.get("retry_key") == retry_key and binding.get("candidate_release") == candidate["identityDigest"] and binding.get("preparation_metadata_sha256") == candidate["preparationMetadataSha256"], "receiver continuation binding does not match the original operation", EXIT_RECONCILIATION)
        _write_json(binding_path, binding)
        manifest.update({"phase": "binding-inspected", "activationBindingSha256": binding_digest, "incumbentPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")})
        _write_manifest(workspace, manifest)
        decision = "activation-authorization"
    else:
        _require(binding_path.is_file() and not binding_path.is_symlink(), "prior operation is unresolved; exact activation binding evidence is unavailable", EXIT_RECONCILIATION)
        binding = _read_json(binding_path, "retained activation binding")
        binding_digest = activation.activation_binding_digest(binding)
        _require(manifest.get("activationBindingSha256") in {None, binding_digest}, "prior operation is unresolved; activation binding evidence conflicts with the original manifest", EXIT_RECONCILIATION)
        _require(binding.get("operation_id") == operation_id and binding.get("retry_key") == retry_key and binding.get("candidate_release") == candidate["identityDigest"] and binding.get("preparation_metadata_sha256") == candidate["preparationMetadataSha256"], "prior operation is unresolved; retained activation binding is not exact", EXIT_RECONCILIATION)
        candidate["bindingDigest"] = binding_digest
    candidate["binding"] = binding
    candidate["bindingDigest"] = binding_digest

    delivery_envelope_path = _path_in_workspace(manifest.get("deliveryAuthorization"), workspace, "retained delivery authorization")
    durable_operation = state.get("activationOperation")
    delivery_envelope = _load_retained_authorization(config, delivery_envelope_path, candidate, scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), historical=state.get("deliveryReplayState") == "consumed" or isinstance(durable_operation, dict))
    activation_value = manifest.get("activationAuthorization")
    activation_envelope_path = _path_in_workspace(activation_value, workspace, "retained activation authorization") if activation_value else None
    if activation_envelope_path is None:
        _require(decision == "activation-authorization", "prior operation is unresolved; activation authorization is unavailable for the existing operation", EXIT_RECONCILIATION)
        _require(_confirm("Authorize production activation continuation for this exact retained binding, request, and operation? [y/N] ", input_fn), "owner declined production activation continuation", EXIT_DECLINED)
        activation_envelope_path = _prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=runner)
        manifest.update({"phase": "activation-authorized", "activationAuthorization": str(activation_envelope_path)})
        _write_manifest(workspace, manifest)
    activation_envelope = _load_retained_authorization(config, activation_envelope_path, candidate, scope="activation-forward", verification_digest=binding_digest, destination=None, historical=isinstance(durable_operation, dict))

    request_value: dict[str, Any]
    request_value_path = _path_in_workspace(manifest.get("request"), workspace, "retained activation request") if manifest.get("request") else workspace / "activation-request.json"
    if request_value_path.is_file():
        request_value = _read_json(request_value_path, "retained activation request")
    else:
        _require(decision == "activation-authorization", "prior operation is unresolved; exact activation request is unavailable", EXIT_RECONCILIATION)
        request_value = _build_request(config, candidate, delivery_envelope_path, activation_envelope_path, operation_id, retry_key, binding)
        _write_json(request_value_path, request_value)
        manifest["request"] = str(request_value_path)
        _write_manifest(workspace, manifest)
    _validate_activation_request_binding(request_value, candidate, operation_id, retry_key, binding, delivery_envelope=delivery_envelope, activation_envelope=activation_envelope)

    phase = manifest.get("phase")
    resume_phase = manifest.get("uncertainFromPhase") if phase == "reconciliation-required" else phase
    request_digest, _ = _local_digest(request_value_path)
    activation_digest, _ = _local_digest(activation_envelope_path)
    remote_request = state.get("request") if isinstance(state.get("request"), dict) else {}
    if resume_phase in {"request-published", "dispatch-started", "activation-dispatched"}:
        _require(remote_request.get("requestPresent") is True and remote_request.get("authorizationPresent") is True and remote_request.get("requestSha256") == request_digest and remote_request.get("authorizationSha256") == activation_digest, "prior operation is unresolved; receiver request custody is missing or conflicts with the retained request, so continuation is refused", EXIT_RECONCILIATION)
    if resume_phase in {"activation-authorized", "request-publication-started"}:
        manifest["phase"] = "request-publication-started"
        _write_manifest(workspace, manifest)
        exact_remote = remote_request.get("requestPresent") is True and remote_request.get("authorizationPresent") is True and remote_request.get("requestSha256") == request_digest and remote_request.get("authorizationSha256") == activation_digest
        if not exact_remote:
            _publish_request(config, request_value_path, activation_envelope_path, operation_id, runner)
        manifest["phase"] = "request-published"
        _write_manifest(workspace, manifest)
        decision = "activation-continuation"

    phase = manifest.get("phase")
    if decision == "final-verification":
        dispatch = manifest.get("dispatch")
        _require(isinstance(dispatch, dict), "prior operation is unresolved; committed activation has no preserved workflow receipt", EXIT_RECONCILIATION)
    elif phase in {"request-published", "dispatch-started", "activation-dispatched", "reconciliation-required"} and decision in {"activation-continuation", "dispatch-continuation"}:
        uncertain_dispatch = resume_phase in {"dispatch-started", "activation-dispatched"}
        if not uncertain_dispatch:
            manifest["phase"] = "dispatch-started"
            _write_manifest(workspace, manifest)
        existing_operation = isinstance(state.get("activationOperation"), dict)
        observation_path = workspace / "continuation-dispatch-observation.json" if uncertain_dispatch else workspace / "activation-dispatch-receipt.json"
        dispatch = _dispatch_workflow(config, operation_id, candidate["targetSha"], runner, receipt_path=observation_path, allow_dispatch=False if uncertain_dispatch or existing_operation else True)
        _write_json(observation_path, dispatch)
        if uncertain_dispatch:
            manifest.update({"phase": "activation-dispatched", "continuationDispatchObservation": str(observation_path), "dispatch": dispatch})
        else:
            manifest.update({"phase": "activation-dispatched", "dispatch": dispatch})
        _write_manifest(workspace, manifest)
    else:
        dispatch = manifest.get("dispatch")
        _require(isinstance(dispatch, dict), "prior operation is unresolved; exact workflow receipt is unavailable", EXIT_RECONCILIATION)

    verification = _verify_final_with_retries(config, candidate, operation_id, dispatch, runner)
    _write_json(workspace / "verification-evidence.json", verification)
    manifest.update({"phase": "verified", "verification": "verification-evidence.json"})
    _write_manifest(workspace, manifest)
    print(f"Verified continued deployment result for {candidate['targetSha']} (operation {operation_id}).")
    return EXIT_OK


_MUTATION_PHASES = {"receiver-expectations-started", "receiver-expectations-published", "delivered", "prepared", "binding-inspected", "activation-authorized", "request-publication-started", "request-published", "dispatch-started", "activation-dispatched", "reconciliation-required", "reconciled", "manual-reconciled"}


def _ensure_no_unresolved_operations(workspace_root: Path) -> None:
    terminal = {"verified", "declined", "reconciled", "manual-reconciled"}
    for manifest_path in workspace_root.glob("activate-*/orchestration.json"):
        value = _read_json(manifest_path, "prior operation evidence")
        phase = value.get("phase")
        if phase not in terminal:
            _fail(f"prior operation {value.get('operationId', manifest_path.parent.name)} is unresolved; reconcile it before starting another deployment", EXIT_RECONCILIATION)


def _refuse_same_candidate_after_mutation(workspace_root: Path, candidate: dict[str, Any]) -> None:
    target_sha = candidate["targetSha"]
    for manifest_path in sorted(workspace_root.glob("activate-*/orchestration.json"), key=lambda path: path.stat().st_mtime, reverse=True):
        value = _read_json(manifest_path, "prior operation evidence")
        if value.get("targetSha") != target_sha:
            continue
        phase = value.get("phase")
        if value.get("mutationStarted") is True or phase == "verified" or phase in _MUTATION_PHASES:
            operation_id = value.get("operationId", manifest_path.parent.name)
            print(f"Refusing proposed candidate {target_sha}: prior receiver-mutating operation {operation_id} already exists.")
            print(f"Evidence directory: {manifest_path.parent}")
            print("Follow the existing manual deployment/reconciliation procedure with the original operation, authorization, verification context, and receiver evidence; do not create a replacement operation.")
            _fail("same-candidate deployment is not retryable after receiver mutation", EXIT_RECONCILIATION)


def _record_stop(workspace: Path, manifest: dict[str, Any], *, uncertain: bool, reason: str) -> None:
    previous = manifest.get("phase")
    manifest.update({"phase": "reconciliation-required" if uncertain else "declined", "stopReason": reason, "mutationStarted": uncertain})
    if uncertain and "uncertainFromPhase" not in manifest:
        manifest["uncertainFromPhase"] = previous
    _write_manifest(workspace, manifest)


def _mark_reconciliation(workspace: Path, manifest: dict[str, Any], reason: str) -> None:
    previous = manifest.get("phase")
    original_uncertain_phase = manifest.get("uncertainFromPhase")
    manifest.update({"phase": "reconciliation-required", "failure": reason, "mutationStarted": True})
    if original_uncertain_phase is None:
        manifest["uncertainFromPhase"] = previous
    _write_manifest(workspace, manifest)


def _record_interrupted_operation(workspace_root: Path) -> None:
    manifests = sorted(workspace_root.glob("activate-*/orchestration.json"), key=lambda path: path.stat().st_mtime, reverse=True)
    for manifest_path in manifests:
        manifest = _read_json(manifest_path, "interrupted operation evidence")
        if manifest.get("phase") in {"verified", "declined", "reconciled", "manual-reconciled"}:
            continue
        uncertain = bool(manifest.get("mutationStarted")) or manifest.get("phase") in {"receiver-expectations-started", "receiver-expectations-published", "delivered", "prepared", "binding-inspected", "activation-authorized", "request-publication-started", "request-published", "dispatch-started", "activation-dispatched"}
        _record_stop(manifest_path.parent, manifest, uncertain=uncertain, reason="launcher interrupted; follow the existing canonical reconciliation procedure")
        return


def _new_operation_id() -> str:
    return f"activate-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"


def _authorize_read_only_inspection(workspace: Path, manifest: dict[str, Any], candidate: dict[str, Any], input_fn: Callable[[str], str]) -> None:
    """Obtain the applicable owner permission before any receiver contact."""
    manifest.update({"phase": "read-only-inspection-permission-requested", "inspectionScope": "receiver-policy-and-installed-parity-preflight"})
    _write_manifest(workspace, manifest)
    if not _confirm("Authorize bounded read-only receiver inspection for this exact candidate's policy, selectors, allowlist, and installed parity? [y/N] ", input_fn):
        _record_stop(workspace, manifest, uncertain=False, reason="owner declined scoped read-only receiver inspection permission")
        _fail("owner declined scoped read-only receiver inspection permission", EXIT_DECLINED)
    manifest.update({"phase": "read-only-inspection-authorized", "inspectionPermission": {"scope": "receiver-policy-and-installed-parity-preflight", "candidateIdentitySha256": candidate["identityDigest"], "authorizedAt": _now_stamp()}})
    _write_manifest(workspace, manifest)


def _authorize_continuation_inspection(workspace: Path, manifest: dict[str, Any], candidate: dict[str, Any], operation_id: str, input_fn: Callable[[str], str]) -> None:
    """Obtain scoped permission before inspecting receiver state for an unresolved operation."""
    original_phase = manifest.get("phase")
    permission = {"scope": "continuation-receiver-state", "operationId": operation_id, "candidateIdentitySha256": candidate["identityDigest"], "requestedAt": _now_stamp()}
    manifest["continuationInspectionPermission"] = permission
    _write_manifest(workspace, manifest)
    if not _confirm("Authorize bounded read-only receiver inspection for this exact unresolved operation and retained candidate? [y/N] ", input_fn):
        permission.update({"status": "declined", "declinedAt": _now_stamp()})
        manifest["continuationInspectionPermission"] = permission
        _write_manifest(workspace, manifest)
        _record_stop(workspace, manifest, uncertain=bool(manifest.get("mutationStarted")) or original_phase in _MUTATION_PHASES, reason="owner declined scoped continuation receiver inspection permission")
        _fail("owner declined scoped continuation receiver inspection permission", EXIT_DECLINED)
    permission.update({"status": "authorized", "authorizedAt": _now_stamp()})
    manifest["continuationInspectionPermission"] = permission
    _write_manifest(workspace, manifest)


def _runbook_prerequisite_findings() -> list[dict[str, str]]:
    return [
        {"name": "runbook-owner-prerequisites", "status": "OWNER_CONFIRMATION_REQUIRED", "code": "runbook-confirmation", "diagnostic": "confirm current database identity and migration baseline, recoverable backup/restore path, host headroom and singleton, application health, incumbent and rollback readiness, staging state or waiver, retention, trust, and SSH boundaries from the existing runbook"},
    ]


def _deploy_locked(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input) -> int:
    blockers = _validate_config(config)
    if blockers:
        _fail("configuration refused: " + "; ".join(blockers))
    workspace_root = config.custody_path("workspace")
    evidence_root = config.custody_path("evidence_root")
    _require(workspace_root is not None and evidence_root is not None, "owner-local custody is incomplete")
    workspace_root.mkdir(parents=True, exist_ok=True)
    prior = _find_unresolved_manifest(workspace_root)
    if prior is not None:
        manifest_path, manifest = prior
        return _continue_locked(config, manifest_path, manifest, runner=runner, input_fn=input_fn)
    operation_id = _new_operation_id()
    retry_key = operation_id
    workspace = workspace_root / operation_id
    workspace.mkdir(mode=0o700, parents=False, exist_ok=False)
    manifest: dict[str, Any] = {"phase": "started", "operationId": operation_id, "retryKey": retry_key, "repository": config.repository}
    _write_manifest(workspace, manifest)
    mutation_started = False

    def approve(prompt: str, reason: str) -> None:
        if _confirm(prompt, input_fn):
            return
        _record_stop(workspace, manifest, uncertain=mutation_started, reason=reason)
        _fail(reason, EXIT_RECONCILIATION if mutation_started else EXIT_DECLINED)

    try:
        candidate = resolve_candidate(config, workspace, runner)
        _refuse_same_candidate_after_mutation(workspace_root, candidate)
    except (DeployProdError, OSError, ValueError, KeyError):
        _record_stop(workspace, manifest, uncertain=False, reason="candidate verification or same-candidate reuse was refused before receiver mutation")
        raise
    manifest.update({"phase": "candidate-verified", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "candidateRun": candidate["candidateRun"], "standardCiRun": candidate["standardCiRun"]})
    _write_manifest(workspace, manifest)
    print(f"Verified exact candidate {candidate['targetSha']} with CI/artifact attempts {candidate['standardCiRun']['id']}/{candidate['standardCiRun']['attempt']} and {candidate['candidateRun']['id']}/{candidate['candidateRun']['attempt']}.")
    identity = candidate["identity"]
    allowlist_plan = candidate.get("allowlistPlan") or {"needed": False, "updates": {}, "producerRevision": identity.producer_revision, "signerRevision": identity.signer_revision, "allowlistSha256": candidate.get("allowlistSha256")}
    print(json.dumps({"status": "PASS", "check": "local-candidate-and-custody", "allowlistUpdate": allowlist_plan, "diagnostic": "exact candidate, local provenance, signing custody, and canonical allowlist bytes passed; receiver operational checks remain required before mutation"}, sort_keys=True))
    _authorize_read_only_inspection(workspace, manifest, candidate, input_fn)
    try:
        policy_evidence = _verify_receiver_revision_policy(config, candidate, runner)
    except (DeployProdError, OSError, ValueError, KeyError):
        _record_stop(workspace, manifest, uncertain=False, reason="receiver policy inspection failed before receiver mutation")
        raise
    if policy_evidence.get("status") is None and policy_evidence.get("allowlistReady") is True:
        policy_evidence["status"] = "PASS"
    mechanical_status = policy_evidence.get("status", "UNKNOWN")
    mechanical_code = policy_evidence.get("code", "operational-preflight")
    policy_evidence["mechanicalStatus"] = mechanical_status
    policy_evidence["mechanicalCode"] = mechanical_code
    policy_evidence["exactRevisionUpdatePlan"] = {"producerRevision": identity.producer_revision, "signerRevision": identity.signer_revision, "missing": policy_evidence.get("missing", []), "local": allowlist_plan, "receiver": {"policySha256": policy_evidence.get("policySha256"), "allowlistSha256": policy_evidence.get("allowlistSha256")}}
    policy_evidence["runbookPrerequisites"] = _runbook_prerequisite_findings()
    if mechanical_status == "PASS" or (mechanical_status == "BLOCKED" and mechanical_code == "missing-exact-revision"):
        policy_evidence["status"] = "BLOCKED"
        policy_evidence["code"] = "owner-prerequisites"
        policy_evidence["message"] = "current runbook prerequisites require owner confirmation before delivery/preparation authorization"
        policy_evidence["ownerConfirmationRequired"] = True
    print(json.dumps({"status": policy_evidence.get("status", "UNKNOWN"), "check": "receiver-preflight", "diagnostic": policy_evidence.get("message", "canonical policy, custody, revision and operational prerequisites were inspected before receiver mutation"), "evidence": policy_evidence}, sort_keys=True))
    if policy_evidence.get("status") == "UNKNOWN":
        _record_stop(workspace, manifest, uncertain=False, reason="receiver operational prerequisites are UNKNOWN and require fresh actionable evidence")
        _fail("receiver operational prerequisites are UNKNOWN; provide fresh actionable evidence for parity, headroom, health, singleton, backup, and rollback readiness", EXIT_AUTHORIZATION)
    if policy_evidence.get("status") == "BLOCKED":
        _require(policy_evidence.get("code") == "owner-prerequisites", "receiver preflight is blocked: " + str(policy_evidence.get("message", "actionable prerequisite is missing")), EXIT_AUTHORIZATION)
    approve("Confirm the current runbook prerequisites and authorize delivery/preparation for this exact candidate, including the displayed preflight and exact producer/signer revision update plan? [y/N] ", "owner declined runbook prerequisites confirmation or delivery/preparation authorization")
    if policy_evidence.get("ownerConfirmationRequired"):
        manifest["ownerPrerequisitesConfirmed"] = {"status": "OWNER_CONFIRMED", "confirmedAt": _now_stamp(), "scope": "current-production-runbook-prerequisites"}
        policy_evidence["runbookPrerequisites"] = [{**finding, "status": "OWNER_CONFIRMED", "code": "owner-runbook-confirmation"} for finding in policy_evidence["runbookPrerequisites"]]
        policy_evidence["ownerConfirmationRequired"] = False
        policy_evidence["status"] = mechanical_status
        policy_evidence["code"] = mechanical_code
        policy_evidence["message"] = "canonical mechanical preflight passed; current runbook prerequisites were confirmed by the owner"
        _write_manifest(workspace, manifest)
    receiver_allowlist_update = None
    if policy_evidence.get("status") == "BLOCKED":
        _require(policy_evidence.get("code") == "missing-exact-revision", "receiver preflight is blocked: " + str(policy_evidence.get("message", "actionable prerequisite is missing")), EXIT_AUTHORIZATION)
        mutation_started = True
        manifest.update({"phase": "receiver-allowlist-update-started", "mutationStarted": True})
        _write_manifest(workspace, manifest)
        try:
            receiver_allowlist_update = _update_receiver_revision_allowlist(config, candidate, str(policy_evidence.get("policySha256", "")), str(policy_evidence.get("allowlistSha256", "")), runner)
            policy_evidence = _verify_receiver_revision_policy(config, candidate, runner)
        except (DeployProdError, OSError, ValueError, KeyError):
            _record_stop(workspace, manifest, uncertain=True, reason="receiver allowlist update or revalidation failed; receiver mutation state is uncertain")
            raise
        if policy_evidence.get("status") != "PASS":
            _mark_reconciliation(workspace, manifest, "receiver preflight remains blocked after the exact allowlist update")
            _fail("receiver preflight remains blocked after the exact allowlist update", EXIT_RECONCILIATION)
    try:
        local_allowlist_update = _write_local_allowlist_update(config, allowlist_plan)
    except (DeployProdError, OSError, ValueError, KeyError):
        if mutation_started:
            _mark_reconciliation(workspace, manifest, "local allowlist custody update did not complete after receiver trust custody changed")
            _fail("local allowlist custody update requires reconciliation", EXIT_RECONCILIATION)
        _record_stop(workspace, manifest, uncertain=False, reason="local allowlist custody update failed before receiver mutation")
        raise
    manifest.update({"phase": "receiver-policy-verified", "receiverPolicy": policy_evidence, "allowlistUpdate": {"local": local_allowlist_update, "receiver": receiver_allowlist_update}})
    _write_manifest(workspace, manifest)
    try:
        delivery_envelope = _prepare_authorization(provenance, candidate["identity"], authorization_id=f"delivery-{operation_id}", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at=json.loads(candidate["contextPath"].read_text(encoding="utf-8"))["verificationCompletedAt"], config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=runner)
    except (DeployProdError, OSError, ValueError, KeyError):
        _record_stop(workspace, manifest, uncertain=mutation_started, reason="delivery authorization was declined or failed after receiver mutation state began" if mutation_started else "delivery authorization was declined or failed before receiver mutation")
        raise
    manifest.update({"phase": "delivery-authorized", "deliveryAuthorization": str(delivery_envelope)})
    _write_manifest(workspace, manifest)
    mutation_started = True
    manifest.update({"phase": "receiver-expectations-started", "mutationStarted": True})
    _write_manifest(workspace, manifest)
    try:
        receiver_expectations = _prepare_receiver_expectations(config, candidate, operation_id, workspace, runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "receiver expectation publication did not complete")
        _fail(f"receiver expectation publication requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    candidate["receiverExpectationPaths"] = receiver_expectations
    manifest.update({"phase": "receiver-expectations-published", "receiverExpectationPaths": receiver_expectations})
    _write_manifest(workspace, manifest)
    try:
        delivery_result = sender.deliver_exact_artifact_over_ssh(_endpoint(config, sender, receiver_expectations), candidate["serviceZip"], candidate["identity"], config.repository_root, attestation_bundle=candidate["attestation"], authorization_envelope=delivery_envelope, candidate_verification_context=candidate["contextPath"])
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "trusted delivery failed after authorization")
        _fail(f"trusted delivery failed after authorization; reconcile the exact operation: {_safe_delivery_failure(error)}", EXIT_RECONCILIATION)
    delivery_evidence = {"status": delivery_result.status, "publication": delivery_result.publication, "identitySha256": delivery_result.identity_sha256, "artifactServiceZipSha256": delivery_result.artifact_service_zip_sha256, "artifactServiceZipBytes": delivery_result.artifact_service_zip_bytes, "archiveSha256": delivery_result.archive_sha256, "archiveBytes": delivery_result.archive_bytes, "offlineAttestation": delivery_result.offline_attestation, "authorizationReserved": delivery_result.authorization_reserved}
    delivery_evidence_path = workspace / "delivery-result.json"
    _write_json(delivery_evidence_path, delivery_evidence)
    delivery_evidence_sha256, _ = _local_digest(delivery_evidence_path)
    manifest.update({"phase": "delivered", "deliveryEvidence": "delivery-result.json", "deliveryEvidenceSha256": delivery_evidence_sha256})
    _write_manifest(workspace, manifest)
    try:
        metadata_sha, prep_note, preparation_response = _invoke_preparation(config, {**candidate, "preparationMetadataSha256": "0" * 64}, runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "immutable preparation did not complete")
        _fail(f"immutable preparation requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    candidate["preparationMetadataSha256"] = metadata_sha
    preparation_response_path = workspace / "preparation-response.json"
    _write_json(preparation_response_path, preparation_response)
    preparation_response_sha256, _ = _local_digest(preparation_response_path)
    manifest.update({"phase": "prepared", "preparationMetadataSha256": metadata_sha, "preparation": prep_note, "preparationResponse": "preparation-response.json", "preparationResponseSha256": preparation_response_sha256})
    _write_manifest(workspace, manifest)
    try:
        binding_result = _probe_binding(config, candidate, operation_id, retry_key, runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "operational binding inspection did not complete")
        _fail(f"operational binding inspection requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    binding = binding_result["binding"]
    binding_digest = binding_result["bindingDigest"]
    _require(binding.get("operation_id") == operation_id and binding.get("retry_key") == retry_key and binding.get("candidate_release") == candidate["identityDigest"] and binding.get("preparation_metadata_sha256") == candidate["preparationMetadataSha256"], "receiver binding operation identity does not match the fresh local operation", EXIT_RECONCILIATION)
    candidate["binding"] = binding
    candidate["bindingDigest"] = binding_digest
    _write_json(workspace / "activation-binding.json", binding)
    manifest.update({"phase": "binding-inspected", "activationBindingSha256": binding_digest, "incumbentPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")})
    _write_manifest(workspace, manifest)
    print(json.dumps({"targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "operationId": operation_id, "preparationMetadataSha256": candidate["preparationMetadataSha256"], "activationBindingSha256": binding_digest, "incumbentRelease": binding.get("incumbent_release"), "previousKnownGoodRelease": binding.get("previous_known_good_release"), "rollbackTarget": binding.get("rollback_target"), "expectedPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")}, sort_keys=True))
    approve("Authorize production activation for this exact displayed binding, including the separate activation signature, private request publication, main-only dispatch, and final read-only verification? [y/N] ", "owner declined production activation authorization")
    try:
        activation_envelope = _prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "activation authorization signing did not complete")
        _fail(f"activation authorization requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    request = _build_request(config, candidate, delivery_envelope, activation_envelope, operation_id, retry_key, binding)
    request_path = workspace / "activation-request.json"
    _write_json(request_path, request)
    delivery_value = _read_canonical_json(Path(delivery_envelope), "delivery authorization")
    activation_value = _read_canonical_json(Path(activation_envelope), "activation authorization")
    _validate_activation_request_binding(request, candidate, operation_id, retry_key, binding, delivery_envelope=delivery_value, activation_envelope=activation_value)
    manifest.update({"phase": "activation-authorized", "activationAuthorization": str(activation_envelope), "request": str(request_path)})
    _write_manifest(workspace, manifest)
    manifest["phase"] = "request-publication-started"
    _write_manifest(workspace, manifest)
    try:
        _publish_request(config, request_path, activation_envelope, operation_id, runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "receiver request publication did not complete")
        _fail(f"receiver request publication requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    manifest["phase"] = "request-published"
    _write_manifest(workspace, manifest)
    manifest["phase"] = "dispatch-started"
    _write_manifest(workspace, manifest)
    try:
        dispatch = _dispatch_workflow(config, operation_id, candidate["targetSha"], runner, receipt_path=workspace / "activation-dispatch-receipt.json")
    except DeployProdError:
        _mark_reconciliation(workspace, manifest, "activation dispatch did not produce a verified terminal result")
        raise
    _write_json(workspace / "activation-dispatch-receipt.json", dispatch)
    manifest.update({"phase": "activation-dispatched", "dispatch": dispatch})
    _write_manifest(workspace, manifest)
    try:
        verification = _verify_final_with_retries(config, candidate, operation_id, dispatch, runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "final receiver verification did not complete")
        _fail(f"final receiver verification requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    _write_json(workspace / "verification-evidence.json", verification)
    manifest.update({"phase": "verified", "verification": "verification-evidence.json"})
    _write_manifest(workspace, manifest)
    print(f"Verified deployment result for {candidate['targetSha']} (operation {operation_id}).")
    return EXIT_OK


def deploy(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input) -> int:
    blockers = _validate_config(config)
    if blockers:
        _fail("configuration refused: " + "; ".join(blockers))
    workspace_root = config.custody_path("workspace")
    _require(workspace_root is not None, "owner-local custody is incomplete")
    workspace_root.mkdir(parents=True, exist_ok=True)
    with _local_orchestration_lock(workspace_root):
        try:
            return _deploy_locked(config, runner=runner, input_fn=input_fn)
        except KeyboardInterrupt:
            _record_interrupted_operation(workspace_root)
            raise


def record_resolution(config: DeployConfig, operation_id: str, evidence_path: Path, *, input_fn: Callable[[str], str] = input) -> int:
    _require(REQUEST_ID_RE.fullmatch(operation_id) is not None, "operation ID is malformed")
    workspace_root = config.custody_path("workspace")
    _require(workspace_root is not None and workspace_root.is_dir(), "owner-local workspace is unavailable")
    with _local_orchestration_lock(workspace_root):
        manifest_path = workspace_root / operation_id / "orchestration.json"
        manifest = _read_json(manifest_path, "operation evidence")
        _require(manifest.get("operationId") == operation_id, "operation evidence identity does not match the requested operation")
        phase = manifest.get("phase")
        has_mutation_evidence = manifest.get("mutationStarted") is True or phase in _MUTATION_PHASES
        _require(phase not in {"verified", "declined", "reconciled", "manual-reconciled"} and has_mutation_evidence, "only an unresolved receiver-mutating operation can be manually reconciled")
        _require(evidence_path.is_file() and not evidence_path.is_symlink(), "local reconciliation evidence is unavailable")
        evidence_digest, evidence_bytes = _local_digest(evidence_path)
        _require(_confirm("Confirm the existing canonical manual procedure is complete, the receiver was inspected, and all deployment uncertainty is resolved? [y/N] ", input_fn), "owner did not acknowledge completed canonical manual reconciliation", EXIT_DECLINED)
        manifest["mutationStarted"] = True
        manifest.update({"phase": "manual-reconciled", "resolution": {"source": "manual-owner-reconciliation", "originalPhase": phase, "evidencePath": str(evidence_path), "evidenceSha256": evidence_digest, "evidenceBytes": evidence_bytes, "acknowledgedAt": _now_stamp(), "ownerAcknowledged": True}})
        _write_manifest(manifest_path.parent, manifest)
    print(f"Recorded manual reconciliation for {operation_id}; no receiver action or authorization was performed.")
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
    parser.add_argument("--resolve-operation")
    parser.add_argument("--resolution-evidence")
    args = parser.parse_args(argv)
    try:
        repository_root = _absolute(args.repository_root, "repository root").resolve()
        config = load_config(_absolute(args.config, "--config") if args.config else default_config_path(), repository_root)
        if args.status:
            return status(config)
        if bool(args.resolve_operation) != bool(args.resolution_evidence):
            _fail("--resolve-operation and --resolution-evidence must be supplied together")
        if args.resolve_operation:
            return record_resolution(config, args.resolve_operation, _absolute(args.resolution_evidence, "--resolution-evidence"))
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
