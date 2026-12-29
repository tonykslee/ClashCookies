#!/usr/bin/env python3
"""Thin owner-operated orchestration for the existing immutable release path.

This module owns local orchestration and sanitized evidence; Windows keeps its
existing independent SSH calls while automatic Linux runs may own one transport.
Candidate provenance, trusted delivery, immutable preparation, operational
binding, activation, replay, lifecycle, rollback, and retention remain owned
by the existing deployment modules and receiver.
"""

from __future__ import annotations

import argparse
import base64
import binascii
from concurrent.futures import ThreadPoolExecutor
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
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from types import SimpleNamespace
import uuid
from typing import Any, Callable, Sequence
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import migration_compatibility as migrations
import migration_schema_preflight as schema_preflight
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
DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC = "canonical deployment lock contention"
CI_WAIT_TIMEOUT_SECONDS = 3600
CI_POLL_INTERVAL_SECONDS = 30
# An early incumbent read older than this is read again rather than reused.
EARLY_READ_REUSE_SECONDS = 120
MAX_CONSECUTIVE_POLL_ERRORS = 3
MAIN_VALIDATION_WORKFLOWS = ((".github/workflows/ci.yml", "Standard CI"), (".github/workflows/runtime-artifact.yml", "production candidate"))
# This exact reviewed transition is the sole workflow shape that may omit the
# Standard CI application steps after a same-tree dev PR merge.
_LEGACY_FULL_CI_WORKFLOW_BLOB = "bc910748da3417b39707f8fc08b274bfd8c2887d"
_TESTED_TREE_REUSE_WORKFLOW_BLOB = "b3fed2df56d55c3c5ee9050199d64988a3e70697"
_TESTED_TREE_REUSE_CLASSIFIER_BLOB = "44d6d128fb68a894ec189ffce0d5c4a3291dc508"
_TESTED_TREE_REUSE_ADMISSION_BLOB = "e6522cbdfcc01480c0b0470047c0301363157f4f"
_TESTED_TREE_REUSE_SELECTOR_BLOB = "9dc600f68bc508f74f979917191bf9fc0392b05b"
# Import closure of each canonical receiver entry point. A regression test keeps
# these equal to the repository imports.
_PREPARATION_MODULES = ("durable_artifact_retention.py", "immutable_runtime_preparation.py", "runtime_artifact_provenance.py", "validate-runtime-artifact.py")
_WRAPPER_MODULES = (*_PREPARATION_MODULES, "durable_activation_transaction.py", "immutable_runtime_lifecycle.py", "migration_compatibility.py", "production_wrapper_immutable_runtime.py")
RECEIVER_ENTRY_MODULES = {
    "production_wrapper_immutable_runtime.py": _WRAPPER_MODULES,
    "production_workflow_dispatch.py": (*_WRAPPER_MODULES, "production_workflow_dispatch.py"),
    "immutable_runtime_preparation.py": _PREPARATION_MODULES,
    "trusted_ssh_artifact_delivery.py": ("durable_artifact_retention.py", "runtime_artifact_provenance.py", "trusted_ssh_artifact_delivery.py", "validate-runtime-artifact.py"),
}
RECEIVER_MODULES = tuple(sorted({name for names in RECEIVER_ENTRY_MODULES.values() for name in names}))
MAX_RELEASE_COMMITS = 500
MAX_DEV_RUN_PAGES = 10
MAX_ATTEMPT_JOB_PAGES = 10
RECOVERY_PROCEDURE = "docs/runbooks/production-immutable-first-release.md section 9 (restart, rollback, and interruption recovery)"
# One receiver-side marker serializes manual and automatic releases and keeps an
# unresolved one visible to a runner that has no local history.
RELEASE_SLOT_NAME = ".release-in-flight"
# Per-SHA evidence of a receiver mutation. Never removed, so clearing the marker
# cannot make a mutated revision releasable again.
RELEASE_HISTORY_NAME = ".release-history"
RELEASE_SLOT_HOLDER_RE = re.compile(r"[A-Za-z0-9._-]{1,64} [0-9a-f]{40}")
BACKUP_MAX_AGE_SECONDS = 26 * 3600
BACKUP_SUCCESS_RECEIPT_PATH = "/var/lib/clashcookies-backup-receipts/deploy-success.json"
BACKUP_SUCCESS_RECEIPT_ABSENT = "CC_BACKUP_SUCCESS_RECEIPT_ABSENT"
BACKUP_SUCCESS_RECEIPT_MAX_AGE_SECONDS = 20 * 60
BACKUP_SUCCESS_RECEIPT_MAX_RUN_SECONDS = 15 * 60
BACKUP_UNIT_STATUS_COMMAND = "set -eu; systemctl show clashcookies-backup.timer -p ActiveState -p UnitFileState; echo ---; systemctl show clashcookies-backup.service --timestamp=utc -p ActiveState -p Result -p ExecMainStatus -p ExecMainStartTimestamp -p ExecMainExitTimestamp"
READ_ONLY_SSH_RETRIES = 2
READ_ONLY_SSH_RETRY_DELAYS_SECONDS = (1.0, 2.0)
READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS = 10
SSH_MASTER_STARTUP_TIMEOUT_SECONDS = 15.0
SSH_MASTER_SHUTDOWN_TIMEOUT_SECONDS = 3.0
READ_ONLY_SSH_RETRY_DEADLINE_SECONDS = 35.0
AUTOMATIC_ROOT_ENV = "CC_AUTO_DEPLOY_ROOT"

EXIT_OK = 0
EXIT_BLOCKED = 2
EXIT_DECLINED = 3
EXIT_AUTHORIZATION = 4
EXIT_DELIVERY = 5
EXIT_ACTIVATION = 6
EXIT_RECONCILIATION = 7


class DeployProdError(RuntimeError):
    def __init__(self, message: str, code: int = EXIT_BLOCKED, reason: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        # A fixed reason code for the failure report; never derived from output.
        self.reason = reason
        self.reported = False


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str = ""
    stderr: str = ""
    timeout_seconds: int = 0


class GitHubQueryError(DeployProdError):
    """A GitHub read did not answer; distinct from an answer that refuses."""


Runner = Callable[..., CommandResult]


def _fail(message: str, code: int = EXIT_BLOCKED, reason: str | None = None) -> None:
    raise DeployProdError(message, code, reason)


def _require(condition: bool, message: str, code: int = EXIT_BLOCKED, reason: str | None = None) -> None:
    if not condition:
        _fail(message, code, reason)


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
    for name in ("WRAPPER", "ADAPTER", "DISPATCH", "PROVENANCE"):
        marker = f"CC_IMMUTABLE_RUNTIME_APPROVED_{name}_SHA256"
        matches = re.findall(rf"{re.escape(marker)}=([0-9a-f]{{64}})", raw)
        _require(len(matches) == 1, f"{marker} is missing or ambiguous in the reviewed main workflow", EXIT_AUTHORIZATION)
        pins[f"{name.lower()}_sha256"] = matches[0]
    return pins


def _run(command: Sequence[str], *, cwd: Path | None = None, timeout: int = 60, input_text: str | None = None) -> CommandResult:
    try:
        result = subprocess.run(list(command), cwd=str(cwd) if cwd else None, input=input_text, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        # str(TimeoutExpired) repeats the whole command line, whose words would
        # then be misread by the failure categories and could disclose paths.
        return CommandResult(1, "", f"command timed out after {timeout} seconds", timeout)
    except OSError as error:
        return CommandResult(1, "", str(error))
    if len(result.stdout.encode("utf-8", errors="replace")) > MAX_OUTPUT or len(result.stderr.encode("utf-8", errors="replace")) > MAX_OUTPUT:
        return CommandResult(1, "", "bounded command output exceeded")
    return CommandResult(result.returncode, result.stdout, result.stderr)


def _safe_failure(label: str, result: CommandResult) -> str:
    # Never echo command output: SSH, signing, and GitHub tools may include
    # operator-local paths or credential-bearing diagnostics.
    if result.timeout_seconds:
        return f"{label} timed out after {result.timeout_seconds} seconds with no result; it may already have taken effect"
    diagnostic = " ".join(f"{result.stderr or ''} {result.stdout or ''}".split()).lower()
    categories = (
        ("fb-027 deployment lock acquisition deadline exceeded", f"{DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC}; bounded retry is permitted"),
        ("deployment lock acquisition deadline exceeded", f"{DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC}; bounded retry is permitted"),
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
    )
    detail = next((message for marker, message in categories if marker in diagnostic), "no safe diagnostic detail available")
    return f"{label} failed with exit code {result.returncode}: {detail}"


def _safe_ssh_failure(label: str, result: CommandResult) -> str:
    """Add SSH phase detail only for callers that actually ran SSH."""
    diagnostic = " ".join(f"{result.stderr or ''} {result.stdout or ''}".split()).lower()
    if result.timeout_seconds:
        return f"{label} SSH subprocess timed out after {result.timeout_seconds} seconds; remote command completion is unknown"
    if _is_retryable_read_only_ssh_transport_failure(result):
        detail = "SSH TCP connection was refused or timed out before authentication/session; remote command execution is unconfirmed"
    elif "host key verification failed" in diagnostic or "remote host identification has changed" in diagnostic:
        detail = "SSH host-key verification failed"
    elif "permission denied" in diagnostic or "too many authentication failures" in diagnostic:
        detail = "SSH authentication/session failed"
    elif result.returncode == 255 and any(marker in diagnostic for marker in ("activestate=", "unitfilestate=")):
        detail = "SSH exited 255 after remote command output; completion is unconfirmed"
    elif result.returncode == 255:
        detail = "SSH exited 255; failure phase is unknown"
    else:
        return _safe_failure(label, result)
    return f"{label} failed with exit code {result.returncode}: {detail}"


def _is_retryable_read_only_ssh_transport_failure(result: CommandResult) -> bool:
    """Identify explicit pre-auth TCP refusal/timeout, excluding ambiguous SSH 255s."""
    if result.returncode != 255 or result.timeout_seconds:
        return False
    diagnostic = " ".join((result.stderr or "").split()).lower()
    if result.stdout.strip() or any(marker in diagnostic for marker in (
        "host key", "remote host identification has changed", "permission denied",
        "authentication failed", "authentications that can continue", "offering public key",
        "authenticated to ", "connection established.", "debug1: exit status",
    )):
        return False
    return re.search(
        r"connect to (?:host|address) .+ port \d+:\s*(?:connection refused|(?:operation|connection) timed out)\b",
        diagnostic,
    ) is not None


def _run_read_only_ssh_with_retries(
    run: Callable[[], CommandResult],
    *,
    label: str,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> CommandResult:
    """Retry only opted-in reads after explicit pre-auth TCP refusal/timeout."""
    deadline = clock() + READ_ONLY_SSH_RETRY_DEADLINE_SECONDS
    last_result: CommandResult | None = None
    for attempt in range(READ_ONLY_SSH_RETRIES + 1):
        if attempt and clock() >= deadline:
            if last_result is None:
                _fail("read-only SSH retry deadline elapsed before any attempt", EXIT_RECONCILIATION)
            return last_result
        result = run()
        last_result = result
        if result.returncode == 0 or not _is_retryable_read_only_ssh_transport_failure(result):
            return result
        if attempt >= READ_ONLY_SSH_RETRIES:
            return result
        delay = READ_ONLY_SSH_RETRY_DELAYS_SECONDS[attempt]
        if clock() + delay >= deadline:
            return result
        print(f"[deploy-prod] {label} SSH TCP connect failed before authentication/session; retrying read-only probe after {delay:g}s.", file=sys.stderr)
        sleep_fn(delay)
    return result


def _safe_delivery_failure(error: BaseException) -> str:
    diagnostic = " ".join(str(error).split()).lower()
    reason_code = re.search(r"reason_code=([a-z0-9_.-]{1,64})", diagnostic)
    if reason_code is not None and reason_code.group(1) in _LOCAL_DELIVERY_INPUT_REASON_CODES:
        return f"trusted delivery sender rejected local input (reason_code={reason_code.group(1)})"
    if reason_code is not None and reason_code.group(1) in sender._RECEIVER_REASON_CODES:
        return f"trusted delivery refused (reason_code={reason_code.group(1)})"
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


_LOCAL_DELIVERY_INPUT_REASON_CODES = frozenset({
    "sender.artifact_service_zip_rejected",
    "sender.attestation_bundle_rejected",
    "sender.authorization_envelope_rejected",
    "sender.verification_context_rejected",
})


def _validate_local_delivery_inputs(candidate: dict[str, Any], repository_root: Path, authorization_envelope: Path | None = None) -> None:
    """Check every delivery file's custody before any receiver mutation or SSH."""
    checks = [
        (candidate["serviceZip"], "artifact service ZIP", sender.MAX_SERVICE_ZIP_BYTES, "sender.artifact_service_zip_rejected"),
        (candidate["attestation"], "attestation bundle", provenance.MAX_BUNDLE_BYTES, "sender.attestation_bundle_rejected"),
    ]
    if authorization_envelope is not None:
        checks.append((authorization_envelope, "authorization envelope", provenance.MAX_AUTHORIZATION_RECORD_BYTES, "sender.authorization_envelope_rejected"))
    checks.append((candidate["contextPath"], "independent candidate verification context", sender.MAX_VERIFICATION_CONTEXT_BYTES, "sender.verification_context_rejected"))
    for path, label, maximum, reason_code in checks:
        try:
            sender._assert_private_input(Path(path), repository_root, label, maximum)
        except (sender.DeliveryError, provenance.ProvenanceError, OSError, ValueError, TypeError):
            _fail(f"trusted delivery sender rejected local input (reason_code={reason_code})", EXIT_RECONCILIATION)


def _deliver_candidate_over_ssh(endpoint: Any, candidate: dict[str, Any], repository_root: Path, authorization_envelope: Path) -> Any:
    _validate_local_delivery_inputs(candidate, repository_root, authorization_envelope)
    return sender.deliver_exact_artifact_over_ssh(
        endpoint,
        candidate["serviceZip"],
        candidate["identity"],
        repository_root,
        attestation_bundle=candidate["attestation"],
        authorization_envelope=authorization_envelope,
        candidate_verification_context=candidate["contextPath"],
    )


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
    if result.returncode != 0:
        raise GitHubQueryError(_safe_failure("origin/main resolution", result))
    match = re.fullmatch(r"([0-9a-f]{40})\s+refs/heads/main\s*", result.stdout.strip(), re.IGNORECASE)
    _require(match is not None, "origin/main returned an unexpected ref")
    return match.group(1).lower()


def _gh_json(config: DeployConfig, endpoint: str, runner: Runner, *, timeout: int = 60) -> Any:
    result = runner([str(config.local.get("gh_executable", "gh")), "api", endpoint], cwd=config.repository_root, timeout=timeout)
    if result.returncode != 0:
        raise GitHubQueryError(_safe_failure("GitHub API request", result))
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise GitHubQueryError("GitHub API returned malformed JSON") from None


def _workflow_push_runs(config: DeployConfig, workflow: str, branch: str, head_sha: str, runner: Runner) -> list[dict[str, Any]]:
    workflow_id = Path(workflow).name
    endpoint = f"repos/{config.repository}/actions/workflows/{workflow_id}/runs?branch={branch}&event=push&head_sha={head_sha}&per_page=100"
    value = _gh_json(config, endpoint, runner)
    rows = value.get("workflow_runs") if isinstance(value, dict) else None
    _require(isinstance(rows, list), "GitHub workflow run listing is malformed")
    return [row for row in rows if isinstance(row, dict) and row.get("head_sha") == head_sha and row.get("event") == "push" and row.get("head_branch") == branch]


def _run_candidates(config: DeployConfig, workflow: str, target_sha: str, runner: Runner) -> dict[str, Any] | None:
    """Return the one successful exact-main run, or None while it is pending."""
    matches = _workflow_push_runs(config, workflow, "main", target_sha, runner)
    _require(len(matches) <= 1, f"{workflow} run for origin/main is ambiguous")
    if not matches or matches[0].get("status") != "completed":
        return None
    _require(matches[0].get("conclusion") == "success", f"{workflow} run {matches[0].get('id')} for origin/main did not succeed")
    return matches[0]


def _await_main_validation(config: DeployConfig, target_sha: str, runner: Runner, *, sleep_fn: Callable[[float], None] | None = None, clock: Callable[[], float] | None = None) -> list[dict[str, Any]]:
    """Wait, bounded, for exact-main Standard CI and candidate completion."""
    sleep_fn = sleep_fn or time.sleep
    clock = clock or time.monotonic
    started = clock()
    errors = 0
    pending = [label for _workflow, label in MAIN_VALIDATION_WORKFLOWS]
    while True:
        try:
            runs = [_run_candidates(config, workflow, target_sha, runner) for workflow, _label in MAIN_VALIDATION_WORKFLOWS]
            errors = 0
            if all(run is not None for run in runs):
                return runs
            pending = [label for run, (_workflow, label) in zip(runs, MAIN_VALIDATION_WORKFLOWS) if run is None]
        except GitHubQueryError:
            errors += 1
            if errors >= MAX_CONSECUTIVE_POLL_ERRORS:
                raise
        elapsed = clock() - started
        _require(elapsed < CI_WAIT_TIMEOUT_SECONDS, f"exact-main validation did not complete within {CI_WAIT_TIMEOUT_SECONDS} seconds ({', '.join(pending)} not complete for {target_sha}); nothing on the receiver was changed")
        print(f"Waiting for exact-main validation of {target_sha}: {', '.join(pending)} not complete ({int(elapsed)}s of {CI_WAIT_TIMEOUT_SECONDS}s).", flush=True)
        sleep_fn(CI_POLL_INTERVAL_SECONDS)


def _assert_selected_main_runs(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> None:
    """Require the selected exact-main runs to still be the one successful attempt."""
    for (workflow, label), key in zip(MAIN_VALIDATION_WORKFLOWS, ("standardCiRun", "candidateRun")):
        rows = _workflow_push_runs(config, workflow, "main", candidate["targetSha"], runner)
        selected = candidate[key]
        _require(len(rows) == 1 and rows[0].get("id") == selected["id"] and rows[0].get("run_attempt") == selected["attempt"] and rows[0].get("status") == "completed" and rows[0].get("conclusion") == "success", f"selected exact-main {label} run {selected['id']} attempt {selected['attempt']} is missing, ambiguous, superseded, or no longer successful")


def _unreleased_commits(config: DeployConfig, released_sha: str, target_sha: str, runner: Runner) -> dict[str, dict[str, Any]]:
    """Commits in the target that the running release does not contain, bounded."""
    commits: dict[str, dict[str, Any]] = {}
    for page in range(1, MAX_RELEASE_COMMITS // 100 + 1):
        value = _gh_json(config, f"repos/{config.repository}/compare/{released_sha}...{target_sha}?per_page=100&page={page}", runner)
        _require(isinstance(value, dict) and value.get("status") in {"ahead", "identical"}, "origin/main does not contain the running release; unreleased validation cannot be established")
        total, rows = value.get("total_commits"), value.get("commits")
        _require(type(total) is int and total <= MAX_RELEASE_COMMITS and isinstance(rows, list), "unreleased commit range is malformed or exceeds the bounded check")
        for row in rows:
            commits[row["sha"]] = {"parents": [item["sha"] for item in row["parents"]], "date": _timestamp(row["commit"]["committer"]["date"])}
        if len(commits) >= total:
            return commits
        if not rows:
            break
    _fail("unreleased commit range could not be listed completely")


def _dev_push_runs(config: DeployConfig, workflow: str, commits: dict[str, dict[str, Any]], runner: Runner) -> dict[str, dict[str, Any]]:
    """The one dev push run per unreleased commit that has one."""
    if not commits:
        return {}
    oldest = min(item["date"] for item in commits.values())
    found: dict[str, dict[str, Any]] = {}
    for page in range(1, MAX_DEV_RUN_PAGES + 1):
        value = _gh_json(config, f"repos/{config.repository}/actions/workflows/{Path(workflow).name}/runs?branch=dev&event=push&per_page=100&page={page}", runner)
        rows = value.get("workflow_runs") if isinstance(value, dict) else None
        _require(isinstance(rows, list), "GitHub workflow run listing is malformed")
        for row in rows:
            sha = row.get("head_sha")
            if sha in commits and row.get("event") == "push" and row.get("head_branch") == "dev":
                _require(row.get("path") == workflow, f"dev push {workflow} run {row.get('id')} path does not match the required workflow")
                prior = found.get(sha)
                _require(prior is None or all(prior.get(key) == row.get(key) for key in ("id", "run_attempt", "path", "event", "head_branch", "head_sha", "status", "conclusion")), f"dev push {workflow} evidence for {sha} has ambiguous run or attempt history")
                found[sha] = row
        if len(rows) < 100 or _timestamp(rows[-1]["created_at"]) < oldest:
            return found
    _fail(f"dev push {workflow} history exceeds the bounded check")


def _descends_from(commits: dict[str, dict[str, Any]], descendant: str, ancestor: str) -> bool:
    pending, seen = list(commits[descendant]["parents"]), set()
    while pending:
        sha = pending.pop()
        if sha == ancestor:
            return True
        if sha in commits and sha not in seen:
            seen.add(sha)
            pending.extend(commits[sha]["parents"])
    return False


def _run_attempt_jobs(config: DeployConfig, workflow: str, run: dict[str, Any], attempt: int, runner: Runner, cache: dict[tuple[str, int, int], list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Read complete, unique jobs and steps for one immutable attempt."""
    run_id = run.get("id")
    cache_key = (workflow, run_id, attempt)
    if cache_key in cache:
        return cache[cache_key]
    all_jobs: list[dict[str, Any]] = []
    total_count: int | None = None
    for page in range(1, MAX_ATTEMPT_JOB_PAGES + 1):
        value = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100&page={page}", runner)
        jobs = value.get("jobs") if isinstance(value, dict) else None
        listed_total = value.get("total_count") if isinstance(value, dict) else None
        _require(type(listed_total) is int and 0 < listed_total <= MAX_ATTEMPT_JOB_PAGES * 100 and isinstance(jobs, list), f"workflow {workflow} run {run_id} attempt {attempt} job listing is incomplete or malformed")
        _require(total_count in (None, listed_total), f"workflow {workflow} run {run_id} attempt {attempt} job listing changed during pagination")
        total_count = listed_total
        all_jobs.extend(jobs)
        _require(len(all_jobs) <= total_count, f"workflow {workflow} run {run_id} attempt {attempt} returned duplicate or excess jobs")
        if len(all_jobs) == total_count:
            break
        _require(bool(jobs), f"workflow {workflow} run {run_id} attempt {attempt} job listing ended before all jobs were read")
    _require(total_count is not None and len(all_jobs) == total_count, f"workflow {workflow} run {run_id} attempt {attempt} job listing exceeded the page bound")
    _require(run.get("event") == "push" and run.get("head_branch") == "dev" and GIT_SHA_RE.fullmatch(str(run.get("head_sha"))) is not None, f"workflow {workflow} run {run_id} is not bound to a dev push SHA")
    _require(run.get("path") == workflow, f"workflow run {run_id} path does not match {workflow}")
    job_ids: set[int] = set()
    job_names: set[str] = set()
    valid_conclusions = {"success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"}
    for job in all_jobs:
        _require(isinstance(job, dict) and job.get("run_id") == run_id and job.get("run_attempt") == attempt, f"workflow {workflow} job evidence does not match run {run_id} attempt {attempt}")
        job_id, name, conclusion, steps = job.get("id"), job.get("name"), job.get("conclusion"), job.get("steps")
        _require(type(job_id) is int and job_id > 0 and job_id not in job_ids and isinstance(name, str) and name and name not in job_names, f"workflow {workflow} run {run_id} attempt {attempt} has a duplicate or incomplete job identity")
        _require(conclusion in valid_conclusions and isinstance(steps, list), f"workflow {workflow} run {run_id} attempt {attempt} has incomplete job evidence")
        job_ids.add(job_id)
        job_names.add(name)
        step_numbers: set[int] = set()
        step_names: set[str] = set()
        for step in steps:
            _require(isinstance(step, dict), f"workflow {workflow} job {name} has malformed step evidence")
            number, step_name = step.get("number"), step.get("name")
            _require(type(number) is int and number > 0 and number not in step_numbers and isinstance(step_name, str) and step_name and step_name not in step_names, f"workflow {workflow} job {name} has a duplicate or incomplete step identity")
            _require(step.get("conclusion") in valid_conclusions, f"workflow {workflow} job {name} step {step_name} has an unknown or incomplete conclusion")
            step_numbers.add(number)
            step_names.add(step_name)
    cache[cache_key] = all_jobs
    return all_jobs


def _github_file_at(config: DeployConfig, revision: str, path: str, runner: Runner, cache: dict[tuple[str, str], bytes]) -> bytes:
    """Read and verify a repository blob at an exact commit for selection proof."""
    key = (revision, path)
    if key in cache:
        return cache[key]
    value = _gh_json(config, f"repos/{config.repository}/contents/{path}?ref={revision}", runner)
    _require(isinstance(value, dict) and value.get("path") == path and value.get("encoding") == "base64" and type(value.get("size")) is int and 0 < value["size"] <= 262144 and isinstance(value.get("content"), str), f"{path} selection evidence is incomplete at {revision}")
    try:
        encoded = value["content"]
        _require(re.fullmatch(r"[A-Za-z0-9+/=\s]+", encoded) is not None, f"{path} selection evidence is malformed at {revision}")
        content = base64.b64decode("".join(encoded.split()), validate=True)
    except (ValueError, binascii.Error):
        _fail(f"{path} selection evidence is malformed at {revision}")
    _require(len(content) == value["size"], f"{path} selection evidence is truncated at {revision}")
    blob_sha = hashlib.sha1(b"blob " + str(len(content)).encode("ascii") + b"\0" + content).hexdigest()
    _require(value.get("sha") == blob_sha, f"{path} selection blob does not match its GitHub identity at {revision}")
    cache[key] = content
    return content


def _verify_ci_test_selection(config: DeployConfig, source_sha: str, target_sha: str, runner: Runner, cache: dict[tuple[str, str], bytes]) -> tuple[bool, str]:
    """Verify the reviewed retained Test selection: #2429, or one unchanged current workflow."""
    paths = (".github/workflows/ci.yml", "package.json", "vitest.config.ts")
    source_files = {path: _github_file_at(config, source_sha, path, runner, cache) for path in paths}
    target_files = {path: _github_file_at(config, target_sha, path, runner, cache) for path in paths}
    if any(source_files[path] != target_files[path] for path in paths[1:]):
        return False, "package or Vitest selection changed between source and descendant"
    source_workflow, target_workflow = source_files[paths[0]], target_files[paths[0]]
    route_env = b"        env:\n          CI_VITEST_EXCLUDE: tests/deploy-prod-docker.integration.test.ts\n"
    if source_workflow != target_workflow and (target_workflow.count(route_env) != 1 or target_workflow.replace(route_env, b"", 1) != source_workflow):
        return False, "CI workflow differs beyond the reviewed Docker-suite relocation"
    test_prefix = b"      - name: Test\n        if: steps.changes.outputs.run_full == 'true' && !(github.event_name == 'pull_request' && github.base_ref == 'dev')\n"
    test_commands = b"        run: |\n          set -euo pipefail\n          npm run test\n          python -m unittest tests.test_ci_validation\n          python -m unittest tests.test_deploy_prod\n"
    # The tested-tree reuse condition is reviewed only for an unchanged workflow;
    # it never extends the #2429 relocation across two workflow versions.
    reuse_test_step = b"      - name: Test\n        if: steps.changes.outputs.run_full == 'true' && steps.reuse.outputs.run_reuse != 'true' && !(github.event_name == 'pull_request' && github.base_ref == 'dev')\n" + route_env + test_commands
    if source_workflow != target_workflow or reuse_test_step not in target_workflow:
        source_selection_ok = test_prefix + test_commands in source_workflow or test_prefix + route_env + test_commands in source_workflow
        target_selection_ok = test_prefix + test_commands in target_workflow or test_prefix + route_env + test_commands in target_workflow
        if not source_selection_ok or not target_selection_ok:
            return False, "general Test step does not match the reviewed retained-check selection"
        if source_workflow != target_workflow and (test_prefix + test_commands not in source_workflow or test_prefix + route_env + test_commands not in target_workflow):
            return False, "source-to-target CI test selection is not the reviewed Docker-only relocation"
    try:
        package_value = json.loads(target_files["package.json"])
    except (UnicodeError, json.JSONDecodeError):
        return False, "npm test selection is malformed"
    if not isinstance(package_value, dict) or package_value.get("scripts", {}).get("test") != "vitest run":
        return False, "npm test selection is not the reviewed Vitest entry point"
    vitest = target_files["vitest.config.ts"]
    if not all(token in vitest for token in (b"process.env.CI_VITEST_EXCLUDE", b'include: ["src/**/*.test.ts", "tests/**/*.test.ts"]', b"exclude: [...configDefaults.exclude, ...ciExcluded]")):
        return False, "Vitest no longer applies the reviewed CI exclusion to the general suite"
    docker_job = b"  docker-lifecycle:\n    name: Real Docker lifecycle\n"
    docker_step = b"      - name: Run production wrapper lifecycle tests\n        if: steps.changes.outputs.run_full == 'true'\n        env:\n          REQUIRE_DOCKER_LIFECYCLE: \"1\"\n          DEPLOY_TEST_IMAGE: ${{ vars.DEPLOY_TEST_IMAGE || 'node:20-bookworm' }}\n        run: npx vitest run tests/deploy-prod-docker.integration.test.ts\n"
    if docker_job not in target_workflow or docker_step not in target_workflow:
        return False, "dedicated Docker job selection differs from the reviewed mapping"
    return True, "source and target retain the same general suite; only the reviewed Docker file moved to its dedicated job"


def _verify_tested_tree_dev_attempt(config: DeployConfig, workflow: str, run: dict[str, Any], attempt: int, runner: Runner, cache: dict[tuple[str, int, int], list[dict[str, Any]]]) -> None:
    """Require either a complete full fallback or the exact all-skipped reuse shape."""
    jobs = _run_attempt_jobs(config, workflow, run, attempt, runner, cache)
    checks = [job for job in jobs if job.get("name") == "checks"]
    docker = [job for job in jobs if job.get("name") == "Real Docker lifecycle"]
    _require(len(checks) == 1 and checks[0].get("conclusion") == "success", "tested-tree dev attempt lacks one successful checks job")
    _require(len(docker) == 1 and docker[0].get("conclusion") == "success", "tested-tree dev attempt lacks one successful Docker lifecycle job")
    def conclusion(job: dict[str, Any], name: str) -> str | None:
        found = [step.get("conclusion") for step in job["steps"] if step.get("name") == name]
        _require(len(found) == 1, f"tested-tree dev attempt lacks unique {name} step evidence")
        return found[0]
    core = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")
    states = [conclusion(checks[0], name) for name in core]
    if all(state == "success" for state in states):
        return
    _require(all(state == "skipped" for state in states), "tested-tree dev attempt has partial or failed core validation")
    reuse = [step for step in checks[0]["steps"] if step.get("name") == "Check exact merged PR validation evidence"]
    _require(len(reuse) == 1 and reuse[0].get("conclusion") == "success", "skipped core validation lacks successful exact evidence admission")
    docker_step = conclusion(docker[0], "Run production wrapper lifecycle tests")
    _require(docker_step == "success", "tested-tree reuse attempt skipped production wrapper lifecycle tests")


def _supported_failure_steps(workflow: str, name: Any) -> set[str] | None:
    """Return the reviewed job-to-check map; exact names preserve matrix legs."""
    if Path(workflow).name == "ci.yml":
        return {
            "checks": {"Lint", "Test", "Build", "Lint, test and build in parallel"},
            "Real Docker lifecycle": {"Run production wrapper lifecycle tests", "Run disposable observability runtime acceptance", "Run disposable Grafana ingress acceptance"},
        }.get(name)
    if Path(workflow).name != "runtime-artifact.yml":
        return None
    fixed = {
        "Build SHA-bound runtime artifact": {"Build runtime artifact in pinned Linux environment"},
        "Generate authenticated runtime artifact attestation": {"Generate GitHub-native provenance attestation"},
        "Validate runtime artifact bytes and provenance": {
            "Download published artifact into a fresh job",
            "Run Linux descriptor-boundary regressions", "Run provenance contract regressions",
            "Run trusted SSH delivery boundary regressions", "Run durable retention and readiness regressions",
            "Run durable activation transaction regressions", "Run production wrapper and singleton regressions",
            "Run immutable preparation and legacy custody regressions", "Run mandatory genuine immutable runtime lifecycle integration",
            "Run candidate authorization and custody fixture regressions", "Run mandatory existing-schema baseline migration rehearsal",
            "Run mandatory migration-bearing wrapper lifecycle rehearsal", "Run mandatory public lifecycle integration",
            "Run mandatory genuine Linux/OpenSSH receiver integration", "Verify retained artifact offline after genuine delivery",
            "Run required coordinator tests for this measured group",
        },
        "Retrieve and validate runtime artifact": {"Require every validation group to succeed"},
        "Publish validated production candidate handoff": {"Create validation-gated candidate handoff"},
    }
    if name in fixed:
        return fixed[name]
    if name in {"Public lifecycle integration", *(f"Public lifecycle integration ({suffix})" for suffix in ("migration-interruption", "partial-history-repair", "partial-history-roster", "signed-activation", "raid-noop", "host-transition"))}:
        return {"Run mandatory public lifecycle integration"}
    if name in {f"Coordinator integration group {group}" for group in "ABCD"}:
        return {"Run required coordinator tests for this measured group"}
    return None


def _failure_checks(workflow: str, run: dict[str, Any], attempt: int, jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Extract only explicitly mapped failing check steps from an attempt."""
    failures: list[dict[str, Any]] = []
    for job in jobs:
        if job.get("conclusion") not in {"failure", "timed_out", "cancelled", "action_required"}:
            continue
        name = job.get("name")
        supported_steps = _supported_failure_steps(workflow, name)
        if supported_steps is None:
            failures.append({"job": str(name or "unknown job"), "step": "unmapped job", "reason": "failure is outside the recognized Standard CI coverage map"})
            continue
        steps = job.get("steps")
        if not isinstance(steps, list):
            failures.append({"job": name, "step": "unknown steps", "reason": "job step evidence is malformed"})
            continue
        failed_steps = [step.get("name") for step in steps if isinstance(step, dict) and step.get("conclusion") in {"failure", "timed_out", "cancelled", "action_required"}]
        if not failed_steps or any(step not in supported_steps for step in failed_steps):
            failures.append({"job": name, "step": ", ".join(str(step) for step in failed_steps) or "unknown step", "reason": "failure has no recognized executed check step"})
            continue
        for step_name in failed_steps:
            failure = {"job": name, "step": step_name, "reason": "failed check step"}
            if Path(workflow).name == "ci.yml":
                failure["selectionPolicy"] = "ci-workflow-selection-2429"
            failures.append(failure)
            if Path(workflow).name == "ci.yml" and name == "checks" and step_name == "Test":
                # #2429 removed this Docker suite from Test, so require its relocated job too.
                failures.append({"job": "Real Docker lifecycle", "step": "Run production wrapper lifecycle tests", "reason": "required coverage for the relocated Docker suite", "selectionPolicy": "ci-workflow-selection-2429"})
    return failures


def _attempt_covers(config: DeployConfig, workflow: str, source: dict[str, Any], source_attempt: int, target: dict[str, Any], target_attempt: int, failures: list[dict[str, Any]], runner: Runner, selection_cache: dict[tuple[str, str], bytes], job_cache: dict[tuple[str, int, int], list[dict[str, Any]]]) -> tuple[bool, str]:
    """Prove a later exact workflow attempt ran each mapped failed check successfully."""
    if not failures or any(item["reason"] not in {"failed check step", "required coverage for the relocated Docker suite"} for item in failures):
        return False, "; ".join(f"{item['job']} / {item['step']}: {item['reason']}" for item in failures) or "no failed check evidence"
    if source.get("event") != "push" or source.get("head_branch") != "dev" or target.get("event") != "push" or target.get("head_branch") != "dev":
        return False, "run identity is not a dev push"
    if source.get("path") != workflow or target.get("path") != workflow:
        return False, "workflow path does not match the required workflow"
    if Path(workflow).name == "runtime-artifact.yml" and source.get("head_sha") != target.get("head_sha"):
        return False, "runtime-artifact descendant selection has no reviewed source-to-target mapping"
    for check in failures:
        if check.get("selectionPolicy") == "ci-workflow-selection-2429":
            verified, reason = _verify_ci_test_selection(config, str(source["head_sha"]), str(target["head_sha"]), runner, selection_cache)
            if not verified:
                return False, reason
    target_jobs = _run_attempt_jobs(config, workflow, target, target_attempt, runner, job_cache)
    by_name = {job.get("name"): job for job in target_jobs if isinstance(job, dict)}
    for check in failures:
        job = by_name.get(check["job"])
        if job is None or job.get("conclusion") != "success":
            return False, f"{check['job']} did not complete successfully (job or matrix leg missing)"
        steps = {step.get("name"): step.get("conclusion") for step in job.get("steps", []) if isinstance(step, dict)}
        if steps.get(check["step"]) != "success":
            return False, f"{check['job']} / {check['step']} was not executed successfully (profile or step coverage differs)"
    return True, "all failed job and step identities passed on this attempt"


def _assert_release_current(config: DeployConfig, candidate: dict[str, Any], released_sha: str, runner: Runner) -> dict[str, Any]:
    """Require current main and resolve failures only with matched check evidence."""
    target_sha = candidate["targetSha"]
    _require(_git_origin_main_sha(config, runner) == target_sha, "origin/main moved after this release was selected; start again for the current main")
    _assert_selected_main_runs(config, candidate, runner)
    commit = _gh_json(config, f"repos/{config.repository}/commits/{target_sha}", runner)
    parents = commit.get("parents") if isinstance(commit, dict) else None
    _require(isinstance(parents, list) and len(parents) == 2 and isinstance(parents[1], dict) and GIT_SHA_RE.fullmatch(str(parents[1].get("sha"))) is not None, "origin/main is not a promotion merge commit; known dev validation failures cannot be ruled out")
    dev_sha = parents[1]["sha"]
    lineage = _gh_json(config, f"repos/{config.repository}/compare/{dev_sha}...dev?per_page=1", runner)
    _require(isinstance(lineage, dict) and lineage.get("status") in {"ahead", "identical"}, "origin/main did not promote a dev revision")
    commits = _unreleased_commits(config, released_sha, target_sha, runner)
    states: dict[str, str] = {}
    superseded: list[dict[str, Any]] = []
    selection_cache: dict[tuple[str, str], bytes] = {}
    job_cache: dict[tuple[str, int, int], list[dict[str, Any]]] = {}
    for workflow, label in MAIN_VALIDATION_WORKFLOWS:
        runs = _dev_push_runs(config, workflow, commits, runner)
        succeeded = [sha for sha, row in runs.items() if row.get("status") == "completed" and row.get("conclusion") == "success"]
        for sha, row in sorted(runs.items()):
            if row.get("status") != "completed":
                _require(row.get("run_attempt") in (None, 1), f"dev push {workflow} run {row.get('id')} is being re-run; wait for it to succeed")
                continue
            if row.get("conclusion") in {"skipped", "neutral"}:
                continue
            _require(row.get("conclusion") in {"success", "failure", "timed_out", "cancelled", "action_required"}, f"dev push {workflow} run {row.get('id')} for {sha} has an unknown conclusion {row.get('conclusion')!r}")
            run_attempt = row.get("run_attempt")
            _require(type(run_attempt) is int and run_attempt > 0 and isinstance(row.get("id"), int), f"dev push {workflow} run identity or attempt is malformed for {sha}")
            if row.get("conclusion") == "success" and workflow == ".github/workflows/ci.yml" and sha == dev_sha:
                target_workflow = _github_file_at(config, sha, workflow, runner, selection_cache)
                blob = hashlib.sha1(b"blob " + str(len(target_workflow)).encode("ascii") + b"\0" + target_workflow).hexdigest()
                if blob == _TESTED_TREE_REUSE_WORKFLOW_BLOB:
                    for path, expected in (("scripts/ci_validation.py", _TESTED_TREE_REUSE_CLASSIFIER_BLOB),
                                           ("scripts/ci_tested_tree_admission.py", _TESTED_TREE_REUSE_ADMISSION_BLOB),
                                           ("scripts/related-tests.cjs", _TESTED_TREE_REUSE_SELECTOR_BLOB)):
                        content = _github_file_at(config, sha, path, runner, selection_cache)
                        code_blob = hashlib.sha1(b"blob " + str(len(content)).encode("ascii") + b"\0" + content).hexdigest()
                        _require(code_blob == expected, f"tested-tree reuse {path} differs from its exact reviewed blob")
                    _verify_tested_tree_dev_attempt(config, workflow, row, run_attempt, runner, job_cache)
                elif blob != _LEGACY_FULL_CI_WORKFLOW_BLOB:
                    _fail("CI workflow is not an approved current dev validation shape")
            if row.get("conclusion") == "success" and run_attempt == 1:
                continue
            failed_attempts: list[tuple[int, list[dict[str, Any]]]] = []
            for prior_attempt in range(1, run_attempt + 1):
                attempt_jobs = _run_attempt_jobs(config, workflow, row, prior_attempt, runner, job_cache)
                checks = _failure_checks(workflow, row, prior_attempt, attempt_jobs)
                if checks:
                    failed_attempts.append((prior_attempt, checks))
            if row.get("conclusion") == "success" and failed_attempts:
                for failed_attempt, checks in failed_attempts:
                    covered, reason = _attempt_covers(config, workflow, row, failed_attempt, row, run_attempt, checks, runner, selection_cache, job_cache)
                    if covered:
                        continue
                    descendants = [later_sha for later_sha in succeeded if later_sha != sha and _descends_from(commits, later_sha, sha)]
                    _require(descendants, f"known validation failure: dev push {workflow} run {row['id']} attempt {failed_attempt} for unreleased {sha} has no later successful run on a descendant")
                    resolved, reasons = False, [f"same-SHA attempt {run_attempt} did not cover failed checks: {reason}"]
                    for later_sha in descendants:
                        later = runs[later_sha]
                        later_attempt = later.get("run_attempt")
                        _require(type(later_attempt) is int and later_attempt > 0, f"successful descendant {workflow} run {later.get('id')} has an unknown attempt")
                        descendant_covered, descendant_reason = _attempt_covers(config, workflow, row, failed_attempt, later, later_attempt, checks, runner, selection_cache, job_cache)
                        if descendant_covered:
                            resolved = True
                            break
                        reasons.append(descendant_reason)
                    if not resolved:
                        superseded.append({"workflow": Path(workflow).name, "runId": row["id"], "attempt": failed_attempt, "sha": sha, "reason": "; ".join(sorted(set(reasons)))})
            elif row.get("conclusion") != "success":
                if not failed_attempts:
                    failed_attempts = [(run_attempt, [{"job": "unknown", "step": "unknown", "reason": "failed workflow has no identifiable failed check evidence"}])]
                for failed_attempt, checks in failed_attempts:
                    resolved = False
                    reasons: list[str] = []
                    descendants = [later_sha for later_sha in succeeded if later_sha != sha and _descends_from(commits, later_sha, sha)]
                    _require(descendants, f"known validation failure: dev push {workflow} run {row['id']} attempt {failed_attempt} for unreleased {sha} did not succeed and no later run on a descendant has succeeded")
                    for later_sha in descendants:
                        later = runs[later_sha]
                        later_attempt = later.get("run_attempt")
                        _require(type(later_attempt) is int and later_attempt > 0, f"successful descendant {workflow} run {later.get('id')} has an unknown attempt")
                        covered, reason = _attempt_covers(config, workflow, row, failed_attempt, later, later_attempt, checks, runner, selection_cache, job_cache)
                        if covered:
                            resolved = True
                            break
                        reasons.append(reason)
                    if not resolved:
                        detail = "; ".join(sorted(set(reasons))) or "no successful descendant in the promoted lineage ran this check"
                        superseded.append({"workflow": Path(workflow).name, "runId": row["id"], "attempt": failed_attempt, "sha": sha, "reason": detail})
        tip = runs.get(dev_sha)
        states[label] = "success" if dev_sha in succeeded else "pending" if tip is not None and tip.get("status") != "completed" else "not-observed"
    return {"devSha": dev_sha, "releasedSha": released_sha, "devPushRuns": states, "supersededFailures": superseded}


def _assert_release_current_with_retries(config: DeployConfig, candidate: dict[str, Any], confirmed: dict[str, Any], runner: Runner, *, sleep_fn: Callable[[float], None] | None = None) -> dict[str, Any]:
    """Recheck after confirmation. Retry unanswered reads only; a refusal is final."""
    for attempt in range(1, MAX_CONSECUTIVE_POLL_ERRORS + 1):
        try:
            current = _assert_release_current(config, candidate, confirmed["releasedSha"], runner)
        except GitHubQueryError:
            if attempt == MAX_CONSECUTIVE_POLL_ERRORS:
                raise
            (sleep_fn or time.sleep)(CI_POLL_INTERVAL_SECONDS)
            continue
        _require(all(item in confirmed["supersededFailures"] for item in current["supersededFailures"]), "a dev validation failure appeared after the release confirmation")
        return current
    _fail("release state could not be confirmed")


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


def resolve_candidate(config: DeployConfig, workspace: Path, runner: Runner = _run, *, on_target: Callable[[str], None] | None = None) -> dict[str, Any]:
    target_sha = _git_origin_main_sha(config, runner)
    if on_target is not None:
        on_target(target_sha)
    wait_started = time.perf_counter()
    standard_run, candidate_run = _await_main_validation(config, target_sha, runner)
    ci_wait_seconds = time.perf_counter() - wait_started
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
    _require(all(isinstance(request.get(field), str) and request[field] != "" for field in ("producer_revision", "signer_revision", "signer_workflow")), "proposed candidate revisions are incomplete; no receiver change or signing is permitted", EXIT_AUTHORIZATION)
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
    provenance._write_private_bytes(identity_path, provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n", "candidate identity")
    provenance._write_private_bytes(context_path, provenance._canonical_json(context) + b"\n", "candidate verification context")
    identity_digest = provenance._identity_fingerprint(identity)
    verification_metadata = _verified_repository_metadata(config, candidate_run, identity, runner)
    return {"targetSha": target_sha, "identity": identity, "identityPath": identity_path, "contextPath": context_path, "verificationContext": context, "verificationMetadata": verification_metadata, "identityDigest": identity_digest, "contextDigest": context_digest, "serviceZip": workspace / "artifact-service.zip", "attestation": workspace / "attestation-bundle.json", "selection": selection, "candidateRun": {"id": candidate_run["id"], "attempt": candidate_run["run_attempt"]}, "standardCiRun": {"id": standard_run["id"], "attempt": standard_run["run_attempt"]}, "allowlistPlan": allowlist_plan, "verificationAllowlist": verification_allowlist, "allowlistSha256": allowlist_sha256, "allowlistBytes": allowlist_bytes, "ciWaitSeconds": ci_wait_seconds}


def _confirm(prompt: str, input_fn: Callable[[str], str]) -> bool:
    try:
        return input_fn(prompt).strip().lower() in {"y", "yes"}
    except EOFError:
        return False


def _ssh_args(config: DeployConfig, *, scp: bool = False, connect_timeout_seconds: int | None = None, master: bool = False, control_action: str | None = None) -> list[str]:
    executable = str(config.local.get("scp_executable" if scp else "ssh_executable", "scp" if scp else "ssh"))
    known_hosts = config.operator_path("known_hosts")
    identity = config.operator_path("ssh_identity")
    _require(known_hosts is not None and identity is not None, "SSH trust files are required", EXIT_AUTHORIZATION)
    host = f"{config.local.get('ssh_user')}@{config.local.get('ssh_host')}"
    configured_connect_timeout = int(config.local.get("ssh_connect_timeout_seconds", 10))
    if connect_timeout_seconds is not None:
        configured_connect_timeout = min(configured_connect_timeout, connect_timeout_seconds)
    control_path = config.transport.get("ssh_control_path")
    if master or control_action is not None:
        _require(isinstance(control_path, str) and control_path != "", "automatic SSH control socket is unavailable", EXIT_RECONCILIATION)
    if control_action is not None:
        _require(control_action in {"check", "exit"}, "automatic SSH control action is invalid", EXIT_RECONCILIATION)
    reused = isinstance(control_path, str) and control_path != ""
    proxy_command = "none" if master or not reused else "/bin/false"
    args = [executable, "-F", "none", "-o", "BatchMode=yes", "-o", "RequestTTY=no", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", f"ProxyCommand={proxy_command}", "-o", "ProxyJump=none"]
    # -M enables ControlMaster itself. Supplying ControlMaster=yes as well
    # makes OpenSSH toggle the already-enabled state to ask on some clients.
    if not master:
        args.extend(["-o", "ControlMaster=no"])
    args.extend(["-o", "GlobalKnownHostsFile=none", "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known_hosts}", "-o", f"IdentityFile={identity}", "-o", "IdentitiesOnly=yes", "-o", "ConnectionAttempts=1", "-o", f"ConnectTimeout={configured_connect_timeout}"])
    if reused:
        args.extend(["-o", f"ControlPath={control_path}", "-o", "ControlPersist=no", "-o", "IdentityAgent=none"])
        if master:
            args.extend(["-o", "StreamLocalBindMask=0177", "-o", "StreamLocalBindUnlink=no", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2"])
    if master:
        args.extend(["-M", "-N"])
    args.extend(["-P" if scp else "-p", str(int(config.local.get("ssh_port", 22)))])
    if not scp:
        if control_action is not None:
            args.extend(["-O", control_action])
        args.append(host)
    return args


def _write_shared_ssh_client(directory: Path, ssh_executable: str, control_path: str) -> Path:
    executable = shutil.which(ssh_executable)
    _require(executable is not None, "automatic SSH executable is unavailable", EXIT_RECONCILIATION)
    wrapper = directory / "ssh-stream"
    source = "\n".join((
        f"#!{sys.executable}",
        "import os, sys",
        f"ssh = {executable!r}",
        f"control_path = {control_path!r}",
        "args = sys.argv[1:]",
        "for index in range(len(args) - 1):",
        "    if args[index] == '-o' and args[index + 1] == 'ProxyCommand=none':",
        "        args[index + 1] = 'ProxyCommand=/bin/false'",
        "        break",
        "else:",
        "    raise SystemExit('unexpected OpenSSH command shape')",
        "try:",
        "    port_index = args.index('-p')",
        "except ValueError:",
        "    raise SystemExit('explicit OpenSSH port is required')",
        "args[port_index:port_index] = ['-o', 'ControlPath=' + control_path, '-o', 'ControlPersist=no', '-o', 'IdentityAgent=none']",
        "os.execv(ssh, [ssh, *args])",
        "",
    ))
    descriptor = os.open(wrapper, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o700)
    with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as output:
        output.write(source)
        output.flush()
        os.fsync(output.fileno())
    os.chmod(wrapper, 0o700)
    return wrapper


@contextmanager
def _automatic_ssh_transport(config: DeployConfig, *, enabled: bool = True):
    """Own one pinned OpenSSH master for the automatic Linux runner lifetime."""
    if not enabled or sys.platform != "linux" or config.transport.get("ssh_connection_reuse") is not True:
        yield
        return
    _require("ssh_control_path" not in config.transport, "automatic SSH transport is already active", EXIT_RECONCILIATION)
    with tempfile.TemporaryDirectory(prefix="cc-ssh-") as directory:
        socket_path = str(Path(directory) / "c")
        config.transport["ssh_control_path"] = socket_path
        process: subprocess.Popen[bytes] | None = None
        try:
            config.transport["ssh_stream_executable"] = str(_write_shared_ssh_client(Path(directory), str(config.local.get("ssh_executable", "ssh")), socket_path))
            command = _ssh_args(config, master=True, connect_timeout_seconds=int(SSH_MASTER_STARTUP_TIMEOUT_SECONDS))
            try:
                process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            except OSError as error:
                _fail(f"automatic SSH transport could not start: {type(error).__name__}", EXIT_RECONCILIATION)
            deadline = time.monotonic() + SSH_MASTER_STARTUP_TIMEOUT_SECONDS
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    _fail("automatic SSH transport setup failed before authentication", EXIT_RECONCILIATION)
                try:
                    checked = subprocess.run(_ssh_args(config, control_action="check"), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=min(1.0, max(0.1, deadline - time.monotonic())), check=False)
                except (OSError, subprocess.TimeoutExpired):
                    checked = None
                if checked is not None and checked.returncode == 0:
                    break
                time.sleep(0.05)
            else:
                _fail("automatic SSH transport setup exceeded its bounded startup deadline", EXIT_RECONCILIATION)
            yield
        finally:
            try:
                if process is not None and process.poll() is None:
                    try:
                        subprocess.run(_ssh_args(config, control_action="exit"), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=SSH_MASTER_SHUTDOWN_TIMEOUT_SECONDS, check=False)
                    except (OSError, subprocess.TimeoutExpired):
                        pass
                    try:
                        process.wait(timeout=SSH_MASTER_SHUTDOWN_TIMEOUT_SECONDS)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(process.pid, signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                        try:
                            process.wait(timeout=1.0)
                        except subprocess.TimeoutExpired:
                            try:
                                os.killpg(process.pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                            try:
                                process.wait(timeout=1.0)
                            except subprocess.TimeoutExpired:
                                _fail("automatic SSH transport process could not be reaped", EXIT_RECONCILIATION)
            finally:
                config.transport.pop("ssh_control_path", None)
                config.transport.pop("ssh_stream_executable", None)


def _remote(config: DeployConfig, command: Sequence[str], runner: Runner, *, timeout: int = 1800, input_text: str | None = None, describe_failure: Callable[[CommandResult], str] | None = None, retry_read_only_transport: bool = False, label: str = "receiver read-only probe") -> CommandResult:
    args = _ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS if retry_read_only_transport else None)
    args.append(" ".join(shlex.quote(str(part)) for part in command))
    # SSH must never inherit the launcher's console input: without a payload it
    # gets an empty, closed pipe.
    run = lambda: runner(args, cwd=config.repository_root, timeout=timeout, input_text=input_text if input_text is not None else "")
    result = _run_read_only_ssh_with_retries(run, label=label) if retry_read_only_transport else run()
    if result.returncode != 0:
        failure = describe_failure(result) if describe_failure else (_safe_ssh_failure(label, result) if retry_read_only_transport else _safe_failure("receiver operation", result))
        _fail(failure, EXIT_RECONCILIATION)
    return result


def _remote_shell(config: DeployConfig, command: str, runner: Runner, *, timeout: int = 1800, label: str = "receiver operation", retry_read_only_transport: bool = False) -> CommandResult:
    """Run one locally constructed, path-quoted receiver shell expression."""
    args = _ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS if retry_read_only_transport else None)
    args.append(command)
    run = lambda: runner(args, cwd=config.repository_root, timeout=timeout, input_text="")
    result = _run_read_only_ssh_with_retries(run, label=label) if retry_read_only_transport else run()
    failure = _safe_ssh_failure(label, result) if retry_read_only_transport else _safe_failure(label, result)
    _require(result.returncode == 0, failure, EXIT_RECONCILIATION)
    return result


def _write_manifest(workspace: Path, manifest: dict[str, Any]) -> None:
    manifest.setdefault("contract", EVIDENCE_CONTRACT)
    manifest.setdefault("version", 1)
    manifest["updatedAt"] = _now_stamp()
    _write_json(workspace / "orchestration.json", manifest)


def _prepare_authorization(provenance: Any, identity: Any, *, authorization_id: str, scope: str, verification_digest: str, destination: str | None, verification_completed_at: str | None, config: DeployConfig, workspace: Path, runner: Runner, revision_allowlist: Any = None) -> Path:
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
    provenance._write_private_bytes(record_path, provenance._canonical_json(record), "owner authorization record")
    # OpenSSL truncates this private pre-created file instead of creating one
    # with umask-derived permissions.
    provenance._write_private_bytes(signature_path, b"", "owner authorization signature")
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
    if revision_allowlist is None:
        revision_allowlist = provenance.authorization_revision_allowlist_from_json(_read_json(allowlist_path, "revision allowlist"))
    provenance.verify_signed_authorization_record(envelope, trust, identity, revision_allowlist)
    provenance._write_private_bytes(envelope_path, provenance._canonical_json(envelope) + b"\n", "owner authorization envelope")
    return envelope_path


def _load_retained_authorization(config: DeployConfig, path: Path, candidate: dict[str, Any], *, scope: str, verification_digest: str, destination: str | None) -> dict[str, Any]:
    envelope = _read_canonical_json(path, f"retained {scope} authorization")
    public_key = config.operator_path("signing_public_key")
    allowlist_path = config.operator_path("allowlist")
    _require(public_key is not None and allowlist_path is not None, "local authorization verification custody is incomplete", EXIT_RECONCILIATION)
    trust = provenance.AuthorizationTrustConfig(public_key, str(config.local["signing_key_id"]), str(config.local["signing_key_fingerprint"]), config.repository_root)
    allowlist = provenance.authorization_revision_allowlist_from_json(_read_canonical_json(allowlist_path, "revision allowlist"))
    try:
        authorization = provenance.verify_signed_authorization_record(envelope, trust, candidate["identity"], allowlist, historical=True)
    except (provenance.ProvenanceError, TypeError, ValueError) as error:
        _fail(f"retained {scope} authorization failed canonical validation: {error}", EXIT_RECONCILIATION)
    _require(authorization.scope == scope and authorization.verification_context_sha256 == verification_digest and authorization.delivery_destination == destination, f"retained {scope} authorization is not bound to the exact request evidence", EXIT_RECONCILIATION)
    return envelope


def _endpoint(config: DeployConfig, sender_module: Any, receiver_paths: dict[str, str] | None = None) -> Any:
    paths = receiver_paths or {}
    return sender_module.SshDeliveryEndpoint(host=str(config.local["ssh_host"]), user=str(config.local["ssh_user"]), known_hosts=config.operator_path("known_hosts"), identity_file=config.operator_path("ssh_identity"), destination=config.receiver_path("destination"), remote_repository_root=config.receiver_path("repository_root"), remote_receiving_root=config.receiver_path("receiving_root"), remote_publication_root=config.receiver_path("publication_root"), remote_expected_identity=paths.get("expected_identity", config.receiver_path("expected_identity")), remote_trusted_root=config.receiver_path("trusted_root"), remote_offline_expectation=paths.get("offline_expectation", config.receiver_path("offline_expectation")), remote_attestation_cli=config.receiver_path("attestation_cli"), remote_authorization_policy=config.receiver_path("authorization_policy"), port=int(config.local.get("ssh_port", 22)), connect_timeout_seconds=int(config.local.get("ssh_connect_timeout_seconds", 10)), execution_timeout_seconds=int(config.local.get("ssh_execution_timeout_seconds", sender_module.MAX_RECEIVING_SECONDS)), ssh_executable=str(config.transport.get("ssh_stream_executable", config.local.get("ssh_executable", "ssh"))))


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
check(policy.get("contract") == "clashcookies.receiver-authorization-policy" and policy.get("version") in {1, 2}, "receiver authorization policy contract is invalid")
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
        os.environ[dispatch.APPROVED_PROVENANCE_SHA_ENV] = parity["provenance_sha256"]
        dispatch.verify_installed_parity(wrapper_path=Path.home() / "deploy-prod.sh", adapter_path=installed_adapter,
                                         provenance_path=installed_adapter.with_name("runtime_artifact_provenance.py"),
                                         dispatch_path=Path.home() / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py")
        finding("installed-parity", "PASS", "exact-approved-main-material", "installed wrapper, immutable adapter, provenance validator, and dispatch helper match the exact approved main workflow pins")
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
    result = _remote(config, command, runner, timeout=60, retry_read_only_transport=True, label="receiver policy inspection")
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


_INCUMBENT_PROBE = r'''import hashlib, importlib.util, json, sys
from importlib.machinery import PathFinder
from pathlib import Path
from types import SimpleNamespace
sys.dont_write_bytecode = True
args = json.loads(sys.argv[1])
checks = []
def finding(name, status, code, diagnostic):
    checks.append({"name": name, "status": status, "code": code, "diagnostic": diagnostic})
def report(incumbent=None):
    statuses = [item["status"] for item in checks]
    status = "BLOCKED" if "BLOCKED" in statuses else "UNKNOWN" if "UNKNOWN" in statuses else "PASS"
    print(json.dumps({"status": status, "checks": checks, "incumbent": incumbent}, sort_keys=True))
    raise SystemExit(0)
def require(ok):
    if not ok:
        raise ValueError("requirement not met")

# Drift is established with the standard library only, before any installed import.
# Each module is resolved the way its canonical entry point would resolve it.
adapter = Path(args["adapterScript"])
adapter_dir = adapter.parent
preparation = Path(args["preparationScript"])
delivery = importlib.util.find_spec("trusted_ssh_artifact_delivery")
entries = {
    "production_wrapper_immutable_runtime.py": (adapter, [str(adapter_dir)] + sys.path[1:]),
    "production_workflow_dispatch.py": (adapter_dir / "production_workflow_dispatch.py", [str(adapter_dir)] + sys.path[1:]),
    "immutable_runtime_preparation.py": (preparation, [str(preparation.parent)] + sys.path[1:]),
    "trusted_ssh_artifact_delivery.py": (Path(delivery.origin) if delivery and delivery.origin else None, list(sys.path)),
}
drift = set()
def check_blob(path, name):
    if path is None or not path.is_file():
        drift.add(name)
        return
    raw = path.read_bytes()
    if hashlib.sha1(b"blob " + str(len(raw)).encode("ascii") + bytes(1) + raw).hexdigest() != args["modules"][name]:
        drift.add(name)
for entry, (script, search) in entries.items():
    check_blob(script, entry)
    resolved = {entry: script}
    for name in args["entries"][entry]:
        if name not in (entry, "validate-runtime-artifact.py"):
            spec = PathFinder.find_spec(name[:-3], search)
            resolved[name] = Path(spec.origin) if spec and spec.origin else None
            check_blob(resolved[name], name)
    # The validator is loaded from beside whichever module imports it.
    for importer in ("runtime_artifact_provenance.py", "trusted_ssh_artifact_delivery.py"):
        if resolved.get(importer) is not None:
            check_blob(resolved[importer].with_name("validate-runtime-artifact.py"), "validate-runtime-artifact.py")
if drift:
    finding("receiver-tooling", "BLOCKED", "receiver-drift", "installed receiver modules differ from, or are missing for, the exact approved main revision: " + ", ".join(sorted(drift)))
    report()
finding("receiver-tooling", "PASS", "exact-approved-main-modules", "installed receiver modules match the exact approved main revision")

try:
    sys.path.insert(0, str(adapter_dir))
    import durable_artifact_retention as retention
    import immutable_runtime_lifecycle as lifecycle
    import migration_compatibility as migrations
    import production_wrapper_immutable_runtime as wrapper
    store = retention.RetentionStore(Path(args["publicationRoot"]), repository_root=Path(args["repositoryRoot"]))
    state = store.load()
    active = state.get("active_release")
    require(active and active != retention.LEGACY_BASELINE_ID)
except Exception:
    finding("incumbent-state", "UNKNOWN", "incumbent-unavailable", "no immutable incumbent could be read from receiver retention state")
    report()

inspected = None
try:
    config = lifecycle.LifecycleConfig(container_name=args["containerName"], network=args["network"], host_port=args["hostPort"], health_path=args["healthPath"], health_timeout_seconds=10.0, poll_interval_seconds=0.5)
    coordinator = lifecycle.ImmutableRuntimeLifecycle(SimpleNamespace(store=store), config)
    ids = coordinator.docker.container_ids(name=config.container_name, timeout=config.docker_timeout_seconds)
    require(len(ids) == 1)
    inspected = coordinator.docker.inspect_container(ids[0], timeout=config.docker_timeout_seconds)
    require((inspected.get("State") or {}).get("Running") is True)
    coordinator._assert_singleton(exact_id=str(inspected.get("Id")))
    finding("incumbent-singleton", "PASS", "single-running-runtime", "exactly one application runtime is running")
except Exception as error:
    # Lifecycle messages name only sanitized container names, short ids, states and evidence kinds.
    detail = str(error)[:800] if isinstance(error, lifecycle.LifecycleError) else ""
    finding("incumbent-singleton", "BLOCKED", "singleton-not-proven", "a single running application runtime could not be proven" + (": " + detail if detail else ""))

source_sha = None
try:
    # The durable record of the activation or rollback that produced the
    # incumbent supplies the identity; the canonical lifecycle check verifies it.
    records = []
    for item in state["activation_operations"].values():
        for phase, key, observed in (("successful-activation", "candidate_release", "candidate-health-verified"), ("successful-rollback", "rollback_target", "rollback-observed")):
            if item.get("phase") == phase and item.get(key) == active:
                records.append((item.get("updated_at", ""), item["observations"][observed]["evidence"]))
    evidence = sorted(records, key=lambda record: record[0])[-1][1]
    runtime = evidence["health"]["runtime"]
    require(inspected is not None and inspected.get("Id") == coordinator._expected_incumbent_id({"incumbent_release": active}))
    require(inspected.get("Image") == evidence["image_id"])
    contract = SimpleNamespace(release_id=active, preparation_metadata_sha256=runtime["preparation_metadata_sha256"], operation_id=runtime["operation_id"], source_sha=runtime["build_sha"])
    coordinator._health(contract, inspected)
    require(len(runtime["build_sha"]) == 40 and set(runtime["build_sha"]) <= set("0123456789abcdef"))
    source_sha = runtime["build_sha"]
    finding("incumbent-health", "PASS", "canonical-application-health", "the exact incumbent container passes the canonical identity-bound health check")
except Exception:
    finding("incumbent-health", "BLOCKED", "incumbent-unhealthy", "the incumbent did not pass the canonical identity-bound application health check")

incumbent = None
try:
    wrapper._rollback_target_metadata(store, state, {"rollback_target": active}, store.root)
    runtime_root = wrapper._incumbent_runtime_root(SimpleNamespace(store=store, prepared_root=Path(args["preparedRoot"])), state)
    inventory = migrations.migration_inventory(runtime_root)
    incumbent = {"release": active, "sourceSha": source_sha, "inventorySha256": migrations.inventory_digest(inventory), "schemaSha256": migrations.schema_digest(runtime_root), "migrationNames": [item["name"] for item in inventory]}
    finding("rollback-material", "PASS", "incumbent-retained", "incumbent publication and runtime material are retained for rollback")
except Exception:
    finding("rollback-material", "BLOCKED", "rollback-not-ready", "incumbent retained publication or runtime material could not be verified")
report(incumbent)
'''


def _receiver_module_pins(config: DeployConfig, approved_main_sha: str, runner: Runner) -> dict[str, str]:
    """Git blob digests of the receiver modules at the exact approved main."""
    value = _gh_json(config, f"repos/{config.repository}/contents/scripts?ref={approved_main_sha}", runner)
    _require(isinstance(value, list), "approved main script listing is malformed", EXIT_AUTHORIZATION)
    listed = {item.get("name"): item.get("sha") for item in value if isinstance(item, dict) and item.get("type") == "file"}
    _require(all(GIT_SHA_RE.fullmatch(str(listed.get(name))) is not None for name in RECEIVER_MODULES), "approved main receiver module listing is incomplete", EXIT_AUTHORIZATION)
    return {name: listed[name] for name in RECEIVER_MODULES}


def _inspect_incumbent(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> dict[str, Any]:
    """Read-only receiver drift, incumbent health, and rollback material checks."""
    arguments = {"modules": _receiver_module_pins(config, candidate["identity"].source_sha, runner), "entries": RECEIVER_ENTRY_MODULES, "adapterScript": config.receiver_path("adapter_script"), "preparationScript": config.receiver_path("preparation_script"), "publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}
    command = [str(config.receiver.get("receiver_python_executable", "python3")), "-", json.dumps(arguments, sort_keys=True, separators=(",", ":"))]
    result = _remote(config, command, runner, timeout=120, input_text=_INCUMBENT_PROBE, retry_read_only_transport=True, label="receiver incumbent inspection")
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        _fail("receiver incumbent inspection returned malformed evidence", EXIT_AUTHORIZATION)
    _require(isinstance(value, dict) and value.get("status") in {"PASS", "BLOCKED", "UNKNOWN"} and isinstance(value.get("checks"), list), "receiver incumbent inspection is incomplete", EXIT_AUTHORIZATION)
    if value["status"] != "PASS":
        reasons = "; ".join(str(item.get("diagnostic")) for item in value["checks"] if isinstance(item, dict) and item.get("status") != "PASS")
        _fail(f"receiver incumbent preflight is {value['status']}: {reasons or 'no actionable evidence was returned'}", EXIT_AUTHORIZATION)
    incumbent = value.get("incumbent")
    _require(isinstance(incumbent, dict) and all(SHA256_RE.fullmatch(str(incumbent.get(key))) is not None for key in ("release", "inventorySha256", "schemaSha256")) and GIT_SHA_RE.fullmatch(str(incumbent.get("sourceSha"))) is not None and isinstance(incumbent.get("migrationNames"), list), "receiver incumbent evidence is incomplete", EXIT_AUTHORIZATION)
    return value


def _candidate_migration_summary(candidate: dict[str, Any]) -> dict[str, Any]:
    """Digest the verified artifact's Prisma inputs with the canonical functions."""
    wanted = re.compile(r"prisma/(schema\.prisma|migrations/[0-9]{14}_[A-Za-z0-9_]+/migration\.sql)")
    try:
        with tempfile.TemporaryDirectory() as directory, zipfile.ZipFile(candidate["serviceZip"]) as service:
            root = Path(directory)
            with service.open(candidate["identity"].archive_name) as stream, tarfile.open(fileobj=stream, mode="r|gz") as archive:
                for member in archive:
                    name = member.name.removeprefix("./")
                    if member.isfile() and wanted.fullmatch(name):
                        target = root / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(archive.extractfile(member).read())
            inventory = migrations.migration_inventory(root)
            unsupported = []
            for item in inventory:
                sql = (root / "prisma" / "migrations" / item["name"] / "migration.sql").read_text(encoding="utf-8")
                eligible, _reason = migrations.automatic_migration_sql_eligible(sql)
                if not eligible:
                    unsupported.append(item["name"])
            return {"inventorySha256": migrations.inventory_digest(inventory), "schemaSha256": migrations.schema_digest(root), "migrationNames": [item["name"] for item in inventory], "unsupportedAutomaticMigrations": unsupported}
    except (OSError, KeyError, ValueError, tarfile.TarError, zipfile.BadZipFile, migrations.MigrationCompatibilityError) as error:
        _fail(f"candidate migration inputs could not be read from the verified artifact: {type(error).__name__}")


def _migration_expectation(candidate: dict[str, Any], incumbent: dict[str, Any]) -> dict[str, Any]:
    summary = _candidate_migration_summary(candidate)
    required = summary["inventorySha256"] != incumbent["inventorySha256"] or summary["schemaSha256"] != incumbent["schemaSha256"]
    new = sorted(set(summary["migrationNames"]) - set(incumbent["migrationNames"]))
    unsupported = sorted(set(summary.get("unsupportedAutomaticMigrations", [])) & set(new))
    return {"expected": required, "candidateInventorySha256": summary["inventorySha256"], "incumbentInventorySha256": incumbent["inventorySha256"], "candidateSchemaSha256": summary["schemaSha256"], "incumbentSchemaSha256": incumbent["schemaSha256"], "newMigrations": new, "unsupportedAutomaticMigrations": unsupported}


def _inspect_schema_compatibility(config: DeployConfig, expectation: dict[str, Any], runner: Runner, *, database_observation_sha256: str | None = None) -> dict[str, Any]:
    """Refuse pending migrations the live schema cannot accept, while the incumbent still runs.

    Runs read-only inside the incumbent container, so no container is created that
    a singleton check could count. After binding, the database it read must also
    be the one the receiver bound for the migration.
    """
    pending = list(expectation["newMigrations"])
    guarded = [name for name in pending if name in schema_preflight.GUARDED]
    evidence = {"check": "migration-schema-preflight", "guarded": guarded, "withoutSchemaCheck": [name for name in pending if name not in guarded]}
    if not guarded:
        return {**evidence, "status": "NOT_APPLICABLE"}
    container = str(config.receiver.get("container_name", "clashcookies-app"))
    command = ["docker", "container", "exec", "--interactive", "--workdir", "/app", container, "node", "-"]
    result = _remote(config, command, runner, timeout=120, input_text=schema_preflight.script(pending), retry_read_only_transport=True, label="receiver schema preflight")
    try:
        problems, server = schema_preflight.parse(result.stdout, pending)
        observed = migrations.database_observation_identity(server)
    except (ValueError, migrations.MigrationCompatibilityError):
        _fail("receiver schema preflight returned incomplete evidence", EXIT_AUTHORIZATION)
    _require(not problems, "production schema cannot accept this release's migrations, and the incumbent was not stopped: " + "; ".join(problems), EXIT_AUTHORIZATION)
    _require(database_observation_sha256 is None or observed == database_observation_sha256, "receiver schema preflight read a different database from the one bound for migration", EXIT_AUTHORIZATION)
    return {**evidence, "status": "PASS"}


def _migration_is_covered(migration: dict[str, Any], expectation: dict[str, Any]) -> bool:
    """Whether the release confirmation covered the receiver's exact migration."""
    if not migration["required"]:
        return True
    pairs = (("candidate_inventory_sha256", "candidateInventorySha256"), ("incumbent_inventory_sha256", "incumbentInventorySha256"), ("candidate_schema_sha256", "candidateSchemaSha256"), ("incumbent_schema_sha256", "incumbentSchemaSha256"))
    return expectation["expected"] and all(migration.get(bound) == expectation[confirmed] for bound, confirmed in pairs)


def _release_confirmation_prompt(target_sha: str, expectation: dict[str, Any], validation: dict[str, Any]) -> str:
    lines = [
        "",
        f"Release confirmation for {target_sha}.",
        "The launcher has NOT verified backup evidence (#2151). Answer y only if all of these are true:",
        "  - you have checked actual evidence of a sufficiently recent, recoverable production database backup;",
        "  - the staging gate is satisfied, or you waive it for this release;",
        "  - you have checked that the production host has enough free memory and disk for this release (#2259; the launcher does not measure memory);",
        "  - you accept that a failed activation can leave production unavailable until manual recovery (#2270).",
    ]
    incomplete = sorted(label for label, state in validation["devPushRuns"].items() if state != "success")
    if incomplete:
        lines.append(f"  - dev push validation is NOT complete ({', '.join(incomplete)}): every change in this release merged through an independently reviewed, green PR with verified tested-tree equivalence;")
    for item in validation["supersededFailures"]:
        lines.append(f"  - you have reviewed unresolved {item['workflow']} run {item['runId']} attempt {item.get('attempt', 1)} on unreleased {item['sha']}: {item.get('reason', 'failed checks remain unresolved')}.")
    if expectation["expected"]:
        names = ", ".join(expectation["newMigrations"]) or "schema or migration content changed without a new migration name"
        lines.append(f"  - you approve this release's DATABASE MIGRATION: {names}.")
        if expectation.get("unsupportedAutomaticMigrations"):
            lines.append("  - the migration SQL is outside the automatic allowlisted additive grammar; this is an exceptional owner-operated migration decision.")
    else:
        lines.append("No database migration is expected.")
    lines.append("Proceed with this release? [y/N] ")
    return "\n".join(lines)


def _warn_production_may_be_unavailable(workspace: Path, operation_id: str) -> None:
    print(f"[deploy-prod] WARNING: production may be unavailable. Activation of {operation_id} was not verified and the incumbent may already be stopped.", file=sys.stderr)
    print(f"[deploy-prod] Check the bot now. Do not dispatch again. Follow {RECOVERY_PROCEDURE}. Evidence: {workspace}", file=sys.stderr)


class _Timings:
    """Best-effort stage durations; never changes a deployment outcome."""

    def __init__(self) -> None:
        self.stages: dict[str, float] = {}
        self._current: tuple[str, float] | None = None

    def start(self, name: str) -> None:
        self.stop()
        self._current = (name, time.perf_counter())

    def stop(self) -> None:
        if self._current is not None:
            self.add(self._current[0], time.perf_counter() - self._current[1])
            self._current = None

    def add(self, name: str, seconds: float) -> None:
        self.stages[name] = round(self.stages.get(name, 0.0) + max(0.0, seconds), 3)

    def report(self, workspace: Path) -> None:
        try:
            self.stop()
            record = {"check": "timings", "stageSeconds": self.stages}
            print(json.dumps(record, sort_keys=True))
            _write_json(workspace / "timings.json", record)
        except Exception:
            print("[deploy-prod] timing evidence could not be recorded.", file=sys.stderr)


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
    result = runner(_ssh_args(config, scp=True) + [str(local_path), f"{host}:{remote_temp}"], cwd=config.repository_root, timeout=120, input_text="")
    _require(result.returncode == 0, _safe_failure(f"{label} staging", result), EXIT_RECONCILIATION)
    finalize = _private_no_replace_shell(remote_temp, remote_final, digest, size)
    _remote_shell(config, finalize, runner, timeout=60, label=f"{label} publication")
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
    _remote_shell(config, f"set -eu; umask 077; mkdir -m 700 -p -- {shlex.quote(remote_parent)}; test -d {shlex.quote(remote_parent)}; test ! -L {shlex.quote(remote_parent)}; test \"$(stat -c '%a' -- {shlex.quote(remote_parent)})\" = 700; test ! -e {shlex.quote(remote_dir)}; mkdir -m 700 -- {shlex.quote(remote_dir)}; test \"$(stat -c '%a' -- {shlex.quote(remote_dir)})\" = 700", runner, timeout=60, label="receiver expectation directory creation")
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
import migration_compatibility as migrations
import production_wrapper_immutable_runtime as wrapper

tx, config, stack, identity, _envelope, store = wrapper._transaction("activate", require_inherited_lock=False)
try:
 with tx._locked():
    identity_sha = os.environ["CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256"]
    metadata_sha = os.environ["CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256"]
    tx.verify_prepared_candidate(identity_sha, metadata_sha)
    plan = wrapper._migration_plan(tx, identity_sha, metadata_sha, env_file=config.env_file, docker=lifecycle.DockerClient(), network=config.network)
    prepared = tx.verify_prepared_candidate(identity_sha, metadata_sha)
    runtime_root = prepared.preparation_path.parent / "runtime"
    docker = lifecycle.DockerClient()
    _, inspector = migrations.docker_command_runner(docker_run=docker.run, image=str(tx._candidate(identity_sha)[0]["image"]), network=config.network, runtime_root=runtime_root, env_file=config.env_file, operation_id=f"backup-identity-{identity_sha[:16]}")
    observed_database = migrations.inspect_database(runtime_root, config.env_file, timeout_seconds=30.0, inspector=inspector)
    if observed_database.identity_sha256 != plan.get("database_identity_sha256"):
        raise SystemExit("database identity changed during receiver binding inspection")
    database_observation_sha256 = migrations.database_observation_identity(observed_database.server)
    state = store.load()
    active = state.get("active_release")
    rollback = active or retention.LEGACY_BASELINE_ID
    binding = activation.activation_binding(operation_id=os.environ["CC_IMMUTABLE_RUNTIME_OPERATION_ID"], retry_key=os.environ["CC_IMMUTABLE_RUNTIME_RETRY_KEY"], candidate_release=identity_sha, preparation_metadata_sha256=metadata_sha, incumbent_release=active, previous_known_good_release=state.get("previous_known_good_release"), rollback_target=rollback, expected_pointer_generation=state["pointer_generation"], destination=str(tx.prepared_root), execution_mode="operational", migration=plan)
    print(json.dumps({"binding": binding, "bindingDigest": activation.activation_binding_digest(binding), "databaseIdentitySha256": observed_database.identity_sha256, "databaseObservationSha256": database_observation_sha256, "state": {"pointerGeneration": state["pointer_generation"], "activeRelease": active, "previousKnownGoodRelease": state.get("previous_known_good_release"), "rollbackTarget": rollback}}, sort_keys=True))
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
    _require(isinstance(value, dict) and isinstance(value.get("binding"), dict) and isinstance(value.get("bindingDigest"), str) and SHA256_RE.fullmatch(str(value.get("databaseIdentitySha256", ""))) is not None and SHA256_RE.fullmatch(str(value.get("databaseObservationSha256", ""))) is not None, "receiver binding inspection is incomplete", EXIT_RECONCILIATION)
    _require(activation.activation_binding_digest(value["binding"]) == value["bindingDigest"], "receiver binding digest failed local canonical revalidation", EXIT_RECONCILIATION)
    return value


def _build_request(config: DeployConfig, candidate: dict[str, Any], delivery_envelope: Path, activation_envelope: Path, operation_id: str, retry_key: str, binding: dict[str, Any], *, automatic_migration_backup: dict[str, Any] | None = None) -> dict[str, Any]:
    delivery = _read_json(delivery_envelope, "delivery authorization envelope")
    activation = _read_json(activation_envelope, "activation authorization envelope")
    identity = candidate["identity"]
    if automatic_migration_backup is None:
        automatic_migration_backup = binding.get("automaticMigrationBackup")
    return {"contract": "clashcookies.production-activation-request", "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": candidate["standardCiRun"]["id"], "runAttempt": candidate["standardCiRun"]["attempt"], "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success"}}, "candidate": {"identitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": candidate["preparationMetadataSha256"]}, "operation": {"id": operation_id, "retryKey": retry_key, "incumbentPointerGeneration": binding["expected_pointer_generation"], "deliveryAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(delivery["record"])).hexdigest(), "activationAuthorizationRecordSha256": hashlib.sha256(provenance._canonical_json(activation["record"])).hexdigest()}, "automaticMigrationBackup": automatic_migration_backup, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "trustedRoot": config.receiver_path("trusted_root"), "activationJournal": config.receiver_path("activation_journal"), "authorizationPolicy": config.receiver_path("authorization_policy"), "trustedRootVersion": str(config.receiver["trusted_root_version"]), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}}


def _validate_activation_request_binding(request: dict[str, Any], candidate: dict[str, Any], operation_id: str, retry_key: str, binding: dict[str, Any], *, delivery_envelope: dict[str, Any], activation_envelope: dict[str, Any], config: DeployConfig | None = None) -> None:
    _require(set(request) == {"contract", "version", "requestId", "mode", "approvedMain", "candidate", "preparation", "operation", "automaticMigrationBackup", "activationAuthorizationFile", "runtime"}, "activation request schema is incomplete or ambiguous", EXIT_RECONCILIATION)
    _require(request.get("contract") == "clashcookies.production-activation-request" and request.get("version") == 1 and request.get("requestId") == operation_id and request.get("mode") == "activate", "activation request identity or contract is not exact", EXIT_RECONCILIATION)
    identity = candidate["identity"]
    approved = request["approvedMain"]
    _require(isinstance(approved, dict) and set(approved) == {"sourceSha", "sourceRef", "event", "producerRunId", "producerRunAttempt", "artifactServiceZipSha256", "archiveSha256", "standardCi"} and approved.get("sourceSha") == identity.source_sha and approved.get("sourceRef") == provenance.RELEASE_SOURCE_REF and approved.get("event") == provenance.RELEASE_EVENT and type(approved.get("producerRunId")) is int and approved.get("producerRunId") == identity.run_id and type(approved.get("producerRunAttempt")) is int and approved.get("producerRunAttempt") == identity.run_attempt and approved.get("artifactServiceZipSha256") == identity.artifact_service_zip_sha256 and approved.get("archiveSha256") == identity.archive_sha256, "activation request producer identity is not exact", EXIT_RECONCILIATION)
    standard = approved.get("standardCi")
    producer = candidate["candidateRun"]
    expected_standard = candidate["standardCiRun"]
    _require(isinstance(standard, dict) and set(standard) == {"workflow", "runId", "runAttempt", "sourceSha", "status", "conclusion"} and standard.get("workflow") == provenance.STANDARD_CI_WORKFLOW and type(standard.get("runId")) is int and standard.get("runId") == expected_standard["id"] and type(standard.get("runAttempt")) is int and standard.get("runAttempt") == expected_standard["attempt"] and standard.get("sourceSha") == identity.source_sha and standard.get("status") == "completed" and standard.get("conclusion") == "success" and (producer.get("id"), producer.get("attempt")) != (standard.get("runId"), standard.get("runAttempt")), "activation request Standard CI binding is not distinct and exact", EXIT_RECONCILIATION)
    candidate_binding = request["candidate"]
    _require(isinstance(candidate_binding, dict) and set(candidate_binding) == {"identitySha256", "verificationContextSha256", "artifactServiceZipSha256", "archiveSha256"} and candidate_binding.get("identitySha256") == candidate["identityDigest"] and candidate_binding.get("verificationContextSha256") == candidate["contextDigest"] and candidate_binding.get("artifactServiceZipSha256") == identity.artifact_service_zip_sha256 and candidate_binding.get("archiveSha256") == identity.archive_sha256, "activation request candidate evidence binding is not exact", EXIT_RECONCILIATION)
    _require(isinstance(request.get("preparation"), dict) and set(request["preparation"]) == {"metadataSha256"} and request["preparation"].get("metadataSha256") == candidate["preparationMetadataSha256"], "activation request preparation binding is not exact", EXIT_RECONCILIATION)
    operation = request["operation"]
    _require(isinstance(operation, dict) and set(operation) == {"id", "retryKey", "incumbentPointerGeneration", "deliveryAuthorizationRecordSha256", "activationAuthorizationRecordSha256"} and operation.get("id") == operation_id and operation.get("retryKey") == retry_key and type(operation.get("incumbentPointerGeneration")) is int and operation.get("incumbentPointerGeneration") == binding.get("expected_pointer_generation") and SHA256_RE.fullmatch(str(operation.get("deliveryAuthorizationRecordSha256"))) is not None and SHA256_RE.fullmatch(str(operation.get("activationAuthorizationRecordSha256"))) is not None, "activation request operation binding is not exact", EXIT_RECONCILIATION)
    _require(operation.get("deliveryAuthorizationRecordSha256") == activation.authorization_record_digest(delivery_envelope) and operation.get("activationAuthorizationRecordSha256") == activation.authorization_record_digest(activation_envelope), "activation request signed authority binding is not exact", EXIT_RECONCILIATION)
    _require(request.get("automaticMigrationBackup") == binding.get("automaticMigrationBackup"), "activation request migration backup evidence does not match the signed binding", EXIT_RECONCILIATION)
    _require(request.get("activationAuthorizationFile") == "activation-authorization.json", "activation request authorization filename is not receiver-fixed", EXIT_RECONCILIATION)
    if config is not None:
        runtime = request.get("runtime")
        expected_runtime = {"publicationRoot": config.receiver_path("publication_root"), "preparedRoot": config.receiver_path("prepared_root"), "repositoryRoot": config.receiver_path("repository_root"), "trustedRoot": config.receiver_path("trusted_root"), "activationJournal": config.receiver_path("activation_journal"), "authorizationPolicy": config.receiver_path("authorization_policy"), "trustedRootVersion": str(config.receiver["trusted_root_version"]), "containerName": str(config.receiver.get("container_name", "clashcookies-app")), "network": str(config.receiver.get("network", "clashcookies-prod_default")), "hostPort": int(config.receiver.get("host_port", 8085)), "healthPath": str(config.receiver.get("health_path", "/healthz"))}
        _require(runtime == expected_runtime, "activation request runtime custody binding is not exact", EXIT_RECONCILIATION)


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


def _validate_preserved_dispatch(preserved: dict[str, Any] | None, *, operation_id: str, target_sha: str, workflow: str, run_name: str, run_id: int | None = None, run_attempt: int | None = None) -> None:
    if preserved is None:
        return
    _require(isinstance(preserved, dict), "preserved dispatch evidence is malformed", EXIT_RECONCILIATION)
    for field in ("runId", "runAttempt"):
        value = preserved.get(field)
        _require(value is None or (type(value) is int and value > 0), f"preserved dispatch {field} is malformed", EXIT_RECONCILIATION)
    expected = {
        "requestId": operation_id,
        "targetSha": target_sha,
        "workflow": workflow,
        "runName": run_name,
        "runId": run_id,
        "runAttempt": run_attempt,
    }
    for field, actual in expected.items():
        retained = preserved.get(field)
        if retained is not None and actual is not None:
            _require(retained == actual, f"discovered workflow identity conflicts with preserved dispatch evidence ({field})", EXIT_RECONCILIATION)


def _dispatch_workflow(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner, *, receipt_path: Path | None = None, sleep_fn: Callable[[float], None] = time.sleep, allow_dispatch: bool = True, preserved_dispatch: dict[str, Any] | None = None, on_identified: Callable[[], None] | None = None) -> dict[str, Any]:
    """Correlate one exact request-bound run; never dispatch when continuation is uncertain."""
    workflow = str(config.transport.get("workflow_name", "Deploy Production"))
    request_run_name = f"Deploy Production {operation_id}"
    def receipt(value: dict[str, Any]) -> None:
        if receipt_path is not None:
            _write_json(receipt_path, value)
    def matches(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [item for item in rows if item.get("headSha") == target_sha and item.get("displayTitle") == request_run_name and item.get("workflowName") in {None, workflow}]
    receipt({"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "dispatch-started", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": None, "runAttempt": None})
    listed = _workflow_runs(config, workflow, runner)
    preserved_run_id = preserved_dispatch.get("runId") if isinstance(preserved_dispatch, dict) else None
    if type(preserved_run_id) is int:
        preserved_rows = [item for item in listed if item.get("databaseId") == preserved_run_id]
        for item in preserved_rows:
            _validate_preserved_dispatch(preserved_dispatch, operation_id=operation_id, target_sha=item.get("headSha", ""), workflow=str(item.get("workflowName") or workflow), run_name=str(item.get("displayTitle") or request_run_name))
    existing = matches(listed)
    if len(existing) > 1:
        _fail("multiple ambiguous exact request-bound workflow runs were observed; refusing to assume latest", EXIT_RECONCILIATION)
    run_id = existing[0].get("databaseId") if existing else None
    _validate_preserved_dispatch(preserved_dispatch, operation_id=operation_id, target_sha=target_sha, workflow=workflow, run_name=request_run_name, run_id=run_id)
    if run_id is None:
        if not allow_dispatch:
            _fail("no exact existing request-bound workflow run was discoverable; refusing to redispatch", EXIT_RECONCILIATION)
        result = runner([str(config.local.get("gh_executable", "gh")), "workflow", "run", workflow, "--repo", config.repository, "--ref", "main", "-f", f"request_id={operation_id}", "-f", f"approved_main_sha={target_sha}"], cwd=config.repository_root, timeout=120)
        if result.returncode != 0:
            discovered = matches(_workflow_runs(config, workflow, runner))
            if len(discovered) == 1:
                run_id = discovered[0].get("databaseId")
            else:
                _fail(_safe_failure("main-only workflow dispatch", result), EXIT_ACTIVATION)
        if run_id is None:
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                discovered = matches(_workflow_runs(config, workflow, runner))
                if len(discovered) > 1:
                    _fail("multiple ambiguous exact request-bound workflow runs were observed after dispatch; refusing to assume latest", EXIT_RECONCILIATION)
                if discovered:
                    run_id = discovered[0].get("databaseId")
                    break
                sleep_fn(1.0)
    _require(type(run_id) is int and run_id > 0, "workflow dispatch did not establish an exact request-bound run identity", EXIT_RECONCILIATION)
    metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}", runner, timeout=60)
    exact = isinstance(metadata, dict) and metadata.get("id") == run_id and metadata.get("path") == ".github/workflows/deploy-prod.yml" and metadata.get("event") == "workflow_dispatch" and metadata.get("head_branch") == "main" and metadata.get("head_sha") == target_sha and metadata.get("display_title") == request_run_name
    _require(exact and type(metadata.get("run_attempt")) is int and metadata["run_attempt"] > 0, "workflow run identity is not exact", EXIT_RECONCILIATION)
    _validate_preserved_dispatch(preserved_dispatch, operation_id=operation_id, target_sha=target_sha, workflow=workflow, run_name=request_run_name, run_id=run_id, run_attempt=metadata["run_attempt"])
    identified = {"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "run-identified", "requestId": operation_id, "targetSha": target_sha, "workflow": workflow, "runId": run_id, "runAttempt": metadata["run_attempt"], "headSha": target_sha, "createdAt": metadata.get("created_at"), "runName": request_run_name, "url": metadata.get("html_url")}
    receipt(identified)
    if on_identified is not None:
        on_identified()
    watched = runner([str(config.local.get("gh_executable", "gh")), "run", "watch", str(run_id), "--repo", config.repository, "--exit-status"], cwd=config.repository_root, timeout=10800)
    if watched.returncode != 0:
        receipt({**identified, "status": "watch-failed", "failure": "exact correlated workflow did not complete successfully"})
        _fail(_safe_failure("main-only workflow run", watched), EXIT_RECONCILIATION)
    metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{run_id}", runner, timeout=60)
    _require(isinstance(metadata, dict) and metadata.get("id") == run_id and metadata.get("path") == ".github/workflows/deploy-prod.yml" and metadata.get("event") == "workflow_dispatch" and metadata.get("head_branch") == "main" and metadata.get("head_sha") == target_sha and metadata.get("display_title") == request_run_name and metadata.get("run_attempt") == identified["runAttempt"] and metadata.get("status") == "completed" and metadata.get("conclusion") == "success", "workflow run identity or terminal result is not exact", EXIT_RECONCILIATION)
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
  if migration.get("required"):
      # The coordinator records migration results on the operation's migration
      # record; it never writes a "migration-observed" runtime observation.
      if migration.get("phase") != "observed":
          raise SystemExit("required migration was not durably observed")
      if migration.get("outcome") not in {"applied", "already-applied", "no-op"}:
          raise SystemExit("required migration outcome is not an accepted success")
      if retention.provenance.SHA256_RE.fullmatch(str(migration.get("evidence_sha256"))) is None:
          raise SystemExit("required migration evidence digest is missing or malformed")
      try:
          retention.provenance._parse_timestamp(migration.get("observed_at"), "migration.observed_at")
      except retention.provenance.ProvenanceError:
          raise SystemExit("required migration observation timestamp is missing or malformed")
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

# Receiver exception text can carry secrets in any shape, so none of it is
# echoed. A report is built only from strings written here: the probe's own
# fixed refusals, a receiver exception class, and an exactly matching message.
_VERIFY_PROBE_REFUSALS = frozenset(re.findall(r'raise SystemExit\("([^"]+)"\)', _VERIFY_PROBE))
_RECEIVER_ERROR_RE = re.compile(r"(?:[a-z_]+\.)?(ActivationError|LifecycleError|MigrationCompatibilityError|PreparationError|ProvenanceError|RetentionError|WrapperError): (.+)")
_RECEIVER_ERROR_MESSAGES = frozenset({
    "candidate container is not running",
    "container command is not the migration-independent compiled entry point",
    "container configuration digest is not bound to actual inspected configuration",
    "container host port binding is not exact",
    "container identity is not exact",
    "container image ID is not the approved local image",
    "container labels are not the exact lifecycle binding",
    "container network is not exact",
    "container runtime environment is substituted",
    "container runtime mount source is substituted",
    "database destination or effective schema identity changed",
    "health response is not bound to the exact runtime operation",
    "health response is not from the inspected container",
    "health response is stale or from the future",
    "historical Raid admission evidence changed after authorization",
    "receiver request activation authorization digest does not match signed authority",
    "receiver request candidate verification context digest does not match retained context",
    "receiver request delivery authorization digest does not match retained authority",
    "receiver request preparation metadata binding changed",
    "runtime configuration file is not private",
    "runtime configuration file is unavailable",
    "runtime health is not application-ready",
})
# Messages with a variable tail are reported by their fixed category alone.
_RECEIVER_ERROR_CATEGORIES = ("runtime health is not fresh and healthy",)


def _safe_verification_failure(result: CommandResult) -> str:
    """Name the failed final check without echoing arbitrary receiver output."""
    lines = [line.strip() for line in (result.stderr or "").splitlines() if line.strip()]
    last = lines[-1] if lines else ""
    # Lock contention keeps its canonical wording so the bounded retry applies.
    if "deployment lock acquisition deadline exceeded" not in (result.stderr or "").lower():
        if last in _VERIFY_PROBE_REFUSALS:
            return f"final receiver verification failed: {last}"
        match = _RECEIVER_ERROR_RE.fullmatch(last)
        if match:
            kind, detail = match.groups()
            category = next((value for value in _RECEIVER_ERROR_CATEGORIES if detail.startswith(f"{value}: ")), None)
            if detail in _RECEIVER_ERROR_MESSAGES:
                suffix = f": {detail}"
            else:
                suffix = f": {category} (detail withheld)" if category else " (detail withheld)"
            return f"final receiver verification failed with receiver {kind}{suffix}"
    return _safe_failure("final receiver verification", result)


def _verify_final(config: DeployConfig, candidate: dict[str, Any], operation_id: str, dispatch: dict[str, Any], runner: Runner) -> dict[str, Any]:
    module_root = str(PurePosixPath(config.receiver_path("adapter_script")).parent)
    env = {"CC_RECEIVER_MODULE_ROOT": module_root, "CC_IMMUTABLE_RUNTIME_MODE": "activate", "CC_IMMUTABLE_RUNTIME_REQUEST_ID": operation_id, "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": config.receiver_path("activation_request_root"), "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_RETRY_KEY": operation_id, "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": candidate["identityDigest"], "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": candidate["preparationMetadataSha256"], "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": candidate["targetSha"], "CC_IMMUTABLE_RUNTIME_APPROVED_BINDING_SHA256": candidate["bindingDigest"], "CC_IMMUTABLE_RUNTIME_EXPECTED_POINTER_GENERATION": str(candidate["binding"]["expected_pointer_generation"]), "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": config.receiver_path("publication_root"), "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": config.receiver_path("prepared_root"), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": config.receiver_path("repository_root"), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": config.receiver_path("trusted_root"), "CC_RECEIVER_TRUSTED_ROOT": config.receiver_path("trusted_root"), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": str(config.receiver["trusted_root_version"]), "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"), "CC_RECEIVER_ACTIVATION_JOURNAL": config.receiver_path("activation_journal"), "CC_RECEIVER_AUTHORIZATION_POLICY": config.receiver_path("authorization_policy"), "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE": config.receiver_path("legacy_source"), "DEPLOY_LOCK_FILE": config.receiver_path("deployment_lock_file"), "DEPLOY_RUNTIME_ENV_FILE": config.receiver.get("runtime_env_file") or f"{config.receiver_path('repository_root')}/.env", "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(config.receiver.get("container_name", "clashcookies-app")), "CC_IMMUTABLE_RUNTIME_NETWORK": str(config.receiver.get("network", "clashcookies-prod_default")), "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(int(config.receiver.get("host_port", 8085))), "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": str(config.receiver.get("health_path", "/healthz"))}
    result = _remote(config, ["env", *[f"{key}={value}" for key, value in env.items()], str(config.receiver.get("receiver_python_executable", "python3")), "-"], runner, timeout=120, input_text=_VERIFY_PROBE, describe_failure=_safe_verification_failure)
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


def _verify_final_with_retries(config: DeployConfig, candidate: dict[str, Any], operation_id: str, dispatch: dict[str, Any], runner: Runner, *, sleep_fn: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    for attempt, delay in enumerate((1.0, 2.0, None), start=1):
        try:
            return _verify_final(config, candidate, operation_id, dispatch, runner)
        except DeployProdError as error:
            message = " ".join(str(error).split()).lower()
            if delay is None or DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC not in message:
                raise
            print(f"Final verification is waiting for the receiver deployment lock (bounded retry {attempt}/2).")
            sleep_fn(delay)
    _fail("final receiver verification did not complete", EXIT_RECONCILIATION)


_TERMINAL_PHASES = {"verified", "declined", "reconciled", "manual-reconciled"}
_SAFE_PRE_MUTATION_PHASES = {"started", "invocation-authorized", "preflight-passed", "candidate-verified", "read-only-inspection-permission-requested", "read-only-inspection-authorized", "receiver-policy-verified", "delivery-authorized"}
_DISPATCH_PHASES = {"request-published", "dispatch-started", "activation-dispatched"}
_MUTATION_PHASES = {"receiver-allowlist-update-started", "receiver-expectations-started", "receiver-expectations-published", "delivered", "prepared", "binding-inspected", "activation-authorized", "request-publication-started", "request-published", "dispatch-started", "activation-dispatched", "reconciliation-required", "reconciled", "manual-reconciled"}


def _dispatch_resume_phase(manifest: dict[str, Any]) -> str | None:
    phase = manifest.get("phase")
    return manifest.get("uncertainFromPhase") if phase == "reconciliation-required" else phase


def _manifest_mutation_started(manifest: dict[str, Any]) -> bool | None:
    if "mutationStarted" not in manifest:
        return None
    value = manifest["mutationStarted"]
    _require(type(value) is bool, "prior operation manifest mutationStarted must be boolean when present; use the existing recovery runbook", EXIT_RECONCILIATION)
    return value


def _classify_prior_manifest(manifest: dict[str, Any]) -> str:
    phase = manifest.get("phase")
    _require(isinstance(phase, str) and phase != "", "prior operation manifest has an unknown phase; use the existing recovery runbook", EXIT_RECONCILIATION)
    mutation_started = _manifest_mutation_started(manifest)
    if phase == "declined":
        _require(mutation_started is not True, "declined operation manifest contradicts its mutation state; use the existing recovery runbook", EXIT_RECONCILIATION)
        return "terminal"
    if phase in _TERMINAL_PHASES - {"declined"}:
        _require(mutation_started is True, "terminal receiver operation manifest contradicts its mutation state; use the existing recovery runbook", EXIT_RECONCILIATION)
        return "terminal"
    if phase in _SAFE_PRE_MUTATION_PHASES:
        _require(mutation_started is not True, "pre-mutation operation manifest contradicts its mutation state; use the existing recovery runbook", EXIT_RECONCILIATION)
        return "safe-pre-mutation"
    if phase == "reconciliation-required":
        _require(mutation_started is True and _dispatch_resume_phase(manifest) in _DISPATCH_PHASES, f"unresolved operation {manifest.get('operationId', 'unknown')} is outside the bounded dispatch continuation; use the existing recovery runbook", EXIT_RECONCILIATION)
        return "dispatch"
    if phase in _DISPATCH_PHASES:
        _require(mutation_started is True, f"dispatch operation {manifest.get('operationId', 'unknown')} has contradictory mutation state; use the existing recovery runbook", EXIT_RECONCILIATION)
        return "dispatch"
    _fail(f"unresolved operation {manifest.get('operationId', 'unknown')} has an unknown or unsafe phase; use the existing recovery runbook", EXIT_RECONCILIATION)


def _find_dispatch_operation(workspace_root: Path) -> tuple[Path, dict[str, Any]] | None:
    eligible: list[tuple[Path, dict[str, Any]]] = []
    for manifest_path in workspace_root.glob("activate-*/orchestration.json"):
        manifest = _read_json(manifest_path, "prior operation evidence")
        try:
            classification = _classify_prior_manifest(manifest)
        except DeployProdError:
            if _dispatch_resume_phase(manifest) in _DISPATCH_PHASES:
                _warn_production_may_be_unavailable(manifest_path.parent, str(manifest.get("operationId")))
            raise
        if classification == "dispatch":
            eligible.append((manifest_path, manifest))
    if len(eligible) > 1:
        for manifest_path, manifest in eligible:
            _warn_production_may_be_unavailable(manifest_path.parent, str(manifest.get("operationId")))
        _fail("multiple unresolved dispatch operations exist; use the existing recovery runbook", EXIT_RECONCILIATION)
    return eligible[0] if eligible else None


def _path_in_workspace(value: Any, workspace: Path, label: str) -> Path:
    _require(isinstance(value, str) and value != "", f"{label} is missing", EXIT_RECONCILIATION)
    path = Path(value)
    if not path.is_absolute():
        path = workspace / path
    _safe_local(path, label, directory=False)
    return path


def _load_dispatch_candidate(workspace: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    identity_path = workspace / "candidate-identity.json"
    identity_payload = _read_canonical_json(identity_path, "retained candidate identity")
    try:
        identity = provenance.TrustedReleaseIdentity(**identity_payload)
        provenance.validate_trusted_release_identity(identity)
    except (TypeError, ValueError, provenance.ProvenanceError) as error:
        _fail(f"retained candidate identity is malformed: {error}", EXIT_RECONCILIATION)
    _require(identity_payload == provenance._authorization_identity_payload(identity), "retained candidate identity is not canonical", EXIT_RECONCILIATION)
    context_path = workspace / "verification-context.json"
    service_zip = workspace / "artifact-service.zip"
    attestation = workspace / "attestation-bundle.json"
    for path, label in ((context_path, "retained verification context"), (service_zip, "retained artifact-service ZIP"), (attestation, "retained attestation bundle")):
        _safe_local(path, label, directory=False)
    try:
        context, context_digest, _verified_at = provenance.load_owner_approval_context(context_path, identity)
    except (OSError, TypeError, ValueError, provenance.ProvenanceError) as error:
        _fail(f"retained verification context failed canonical validation: {error}", EXIT_RECONCILIATION)
    identity_digest = provenance._identity_fingerprint(identity)
    _require(manifest.get("candidateIdentitySha256") == identity_digest and manifest.get("verificationContextSha256") == context_digest, "retained candidate identity or context conflicts with the original operation", EXIT_RECONCILIATION)
    candidate_run = manifest.get("candidateRun")
    standard_run = manifest.get("standardCiRun")
    _require(isinstance(candidate_run, dict) and isinstance(standard_run, dict) and (candidate_run.get("id"), candidate_run.get("attempt")) != (standard_run.get("id"), standard_run.get("attempt")) and candidate_run.get("id") == identity.run_id and candidate_run.get("attempt") == identity.run_attempt, "retained producer and Standard CI identities are missing or not distinct", EXIT_RECONCILIATION)
    retained_standard = context.get("standardCi")
    if isinstance(retained_standard, dict):
        _require(retained_standard.get("workflow") == provenance.STANDARD_CI_WORKFLOW and retained_standard.get("runId") == standard_run.get("id") and retained_standard.get("runAttempt") == standard_run.get("attempt") and retained_standard.get("sourceSha") == identity.source_sha and retained_standard.get("status") == "completed" and retained_standard.get("conclusion") == "success", "retained Standard CI identity conflicts with the original operation", EXIT_RECONCILIATION)
    metadata_sha = manifest.get("preparationMetadataSha256")
    _require(isinstance(metadata_sha, str) and SHA256_RE.fullmatch(metadata_sha) is not None, "retained preparation metadata is unavailable or malformed", EXIT_RECONCILIATION)
    operation_id = manifest.get("operationId")
    retry_key = manifest.get("retryKey")
    _require(isinstance(operation_id, str) and REQUEST_ID_RE.fullmatch(operation_id) is not None and isinstance(retry_key, str) and retry_key != "", "retained operation identity is malformed", EXIT_RECONCILIATION)
    binding = _read_canonical_json(workspace / "activation-binding.json", "retained activation binding")
    binding_digest = activation.activation_binding_digest(binding)
    _require(binding.get("operation_id") == operation_id and binding.get("retry_key") == retry_key and binding.get("candidate_release") == identity_digest and binding.get("preparation_metadata_sha256") == metadata_sha and manifest.get("activationBindingSha256") == binding_digest, "retained activation binding is not exact", EXIT_RECONCILIATION)
    delivery_path = _path_in_workspace(manifest.get("deliveryAuthorization"), workspace, "retained delivery authorization")
    activation_path = _path_in_workspace(manifest.get("activationAuthorization"), workspace, "retained activation authorization")
    candidate = {"targetSha": manifest.get("targetSha"), "identity": identity, "identityPath": identity_path, "contextPath": context_path, "verificationContext": context, "identityDigest": identity_digest, "contextDigest": context_digest, "serviceZip": service_zip, "attestation": attestation, "candidateRun": candidate_run, "standardCiRun": standard_run, "preparationMetadataSha256": metadata_sha, "binding": binding, "bindingDigest": binding_digest}
    _require(candidate["targetSha"] == identity.source_sha, "retained source revision conflicts with the original operation", EXIT_RECONCILIATION)
    return candidate | {"deliveryPath": delivery_path, "activationPath": activation_path}


def _record_terminal_inspection(workspace: Path, manifest: dict[str, Any], candidate: dict[str, Any], operation_id: str) -> None:
    manifest["terminalVerificationPermission"] = {"scope": "terminal-verification", "operationId": operation_id, "candidateIdentitySha256": candidate["identityDigest"], "status": "authorized", "source": "owner-invoked-launcher", "authorizedAt": _now_stamp()}
    _write_manifest(workspace, manifest)


def _continue_dispatch_locked(config: DeployConfig, manifest_path: Path, manifest: dict[str, Any], context: dict[str, Any], *, runner: Runner) -> int:
    workspace = manifest_path.parent
    resume_phase = _dispatch_resume_phase(manifest)
    _require(resume_phase in {"request-published", "dispatch-started", "activation-dispatched"}, "prior operation is unresolved before exact dispatch observation; use the existing recovery runbook", EXIT_RECONCILIATION)
    operation_id = str(manifest.get("operationId"))
    try:
        candidate = _load_dispatch_candidate(workspace, manifest)
        context["candidate"] = candidate
        delivery_envelope = _load_retained_authorization(config, candidate["deliveryPath"], candidate, scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"))
        activation_envelope = _load_retained_authorization(config, candidate["activationPath"], candidate, scope="activation-forward", verification_digest=candidate["bindingDigest"], destination=None)
        request_path = _path_in_workspace(manifest.get("request"), workspace, "retained activation request")
        request = _read_canonical_json(request_path, "retained activation request")
        _validate_activation_request_binding(request, candidate, operation_id, manifest["retryKey"], candidate["binding"], delivery_envelope=delivery_envelope, activation_envelope=activation_envelope, config=config)
        delivery_result = _read_json(workspace / "delivery-result.json", "retained delivery result")
        _require(delivery_result.get("identitySha256") == candidate["identityDigest"], "retained delivery result names a different candidate", EXIT_RECONCILIATION)
        _record_terminal_inspection(workspace, manifest, candidate, operation_id)
        preserved_dispatch = manifest.get("dispatch")
        original_receipt = workspace / "activation-dispatch-receipt.json"
        if preserved_dispatch is None and original_receipt.is_file() and not original_receipt.is_symlink():
            preserved_dispatch = _read_json(original_receipt, "original dispatch evidence")
    except Exception:
        _warn_production_may_be_unavailable(workspace, operation_id)
        raise
    observation_path = workspace / "continuation-dispatch-observation.json"
    try:
        dispatch = _dispatch_workflow(config, operation_id, candidate["targetSha"], runner, receipt_path=observation_path, allow_dispatch=False, preserved_dispatch=preserved_dispatch)
        verification = _verify_final_with_retries(config, candidate, operation_id, dispatch, runner)
    except DeployProdError as error:
        _mark_reconciliation(workspace, manifest, f"exact workflow discovery or canonical terminal verification did not prove successful completion: {error}")
        _warn_production_may_be_unavailable(workspace, operation_id)
        raise
    _write_json(workspace / "verification-evidence.json", verification)
    manifest.update({"phase": "verified", "verification": "verification-evidence.json", "continuationDispatchObservation": str(observation_path), "dispatch": dispatch})
    _write_manifest(workspace, manifest)
    if manifest.get("releaseSlot") == "claimed":
        try:
            _release_release_slot(config, operation_id, runner)
        except DeployProdError:
            _fail(f"{candidate['targetSha']} is deployed and verified, but the receiver release marker for {operation_id} could not be removed; clear it with --clear-in-flight", EXIT_RECONCILIATION)
    print(f"Verified continued deployment result for {candidate['targetSha']} (operation {operation_id}).")
    return EXIT_OK


def _ensure_no_unresolved_operations(workspace_root: Path) -> None:
    for manifest_path in workspace_root.glob("activate-*/orchestration.json"):
        value = _read_json(manifest_path, "prior operation evidence")
        classification = _classify_prior_manifest(value)
        if classification not in {"terminal", "safe-pre-mutation"}:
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
    manifest.setdefault("failedPhase", previous)
    manifest.update({"phase": "reconciliation-required" if uncertain else "declined", "stopReason": reason, "mutationStarted": uncertain})
    if uncertain and "uncertainFromPhase" not in manifest:
        manifest["uncertainFromPhase"] = previous
    _write_manifest(workspace, manifest)


def _mark_reconciliation(workspace: Path, manifest: dict[str, Any], reason: str) -> None:
    previous = manifest.get("phase")
    original_uncertain_phase = manifest.get("uncertainFromPhase")
    manifest.setdefault("failedPhase", previous)
    manifest.update({"phase": "reconciliation-required", "failure": reason, "mutationStarted": True})
    if original_uncertain_phase is None:
        manifest["uncertainFromPhase"] = previous
    _write_manifest(workspace, manifest)


def _record_interrupted_operation(workspace_root: Path) -> None:
    manifests = sorted(workspace_root.glob("activate-*/orchestration.json"), key=lambda path: path.stat().st_mtime, reverse=True)
    for manifest_path in manifests:
        manifest = _read_json(manifest_path, "interrupted operation evidence")
        mutation_started = _manifest_mutation_started(manifest)
        if manifest.get("phase") in {"verified", "declined", "reconciled", "manual-reconciled"}:
            continue
        uncertain = mutation_started is True or manifest.get("phase") in {"receiver-expectations-started", "receiver-expectations-published", "delivered", "prepared", "binding-inspected", "activation-authorized", "request-publication-started", "request-published", "dispatch-started", "activation-dispatched"}
        dispatched = _dispatch_resume_phase(manifest) in _DISPATCH_PHASES
        _record_stop(manifest_path.parent, manifest, uncertain=uncertain, reason="launcher interrupted; follow the existing canonical reconciliation procedure")
        if dispatched:
            _warn_production_may_be_unavailable(manifest_path.parent, str(manifest.get("operationId")))
        return


def _release_slot(config: DeployConfig) -> str:
    return shlex.quote(f"{str(config.receiver_path('activation_request_root')).rstrip('/')}/{RELEASE_SLOT_NAME}")


def _release_history(config: DeployConfig, target_sha: str) -> tuple[str, str]:
    _require(GIT_SHA_RE.fullmatch(target_sha) is not None, "release SHA is malformed", EXIT_RECONCILIATION)
    directory = f"{str(config.receiver_path('activation_request_root')).rstrip('/')}/{RELEASE_HISTORY_NAME}"
    return shlex.quote(directory), shlex.quote(f"{directory}/{target_sha}")


def _claim_release_slot(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner) -> None:
    """Take exclusive release ownership, unless this SHA already mutated the receiver."""
    slot = _release_slot(config)
    claim = shlex.quote(f"{str(config.receiver_path('activation_request_root')).rstrip('/')}/.release-claim.XXXXXX")
    _directory, record = _release_history(config, target_sha)
    owner = f"printf '%s %s\\n' {shlex.quote(operation_id)} {shlex.quote(target_sha)}"
    # The marker appears atomically with its owner: a crash leaves no unowned marker.
    command = f'set -eu; umask 077; claim=$(mktemp -d -- {claim}); {owner} > "$claim/operation"; if ! mv -T -- "$claim" {slot} 2>/dev/null; then rm -- "$claim/operation"; rmdir -- "$claim"; cat -- {slot}/operation 2>/dev/null || true; exit 3; fi; if [ -e {record} ]; then cat -- {record}; rm -- {slot}/operation; rmdir -- {slot}; exit 4; fi'
    result = runner([*_ssh_args(config), command], cwd=config.repository_root, timeout=60, input_text="")
    if result.returncode in {3, 4}:
        holder = result.stdout.strip()
        holder = holder if RELEASE_SLOT_HOLDER_RE.fullmatch(holder) else "unreadable"
        if result.returncode == 4:
            _fail(f"same-candidate deployment is not retryable after receiver mutation (operation and SHA: {holder}); promote a new revision", EXIT_RECONCILIATION, "sha-already-released")
        _fail(f"another release is in flight or unresolved on the receiver (operation and SHA: {holder}); reconcile it, then clear it with --clear-in-flight", EXIT_RECONCILIATION, "release-in-flight")
    _require(result.returncode == 0, _safe_failure("receiver release marker", result), EXIT_RECONCILIATION)


def _record_release_mutation(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner) -> None:
    """Durably note, before the first receiver change, that this SHA was used."""
    directory, record = _release_history(config, target_sha)
    owner = shlex.quote(f"{operation_id} {target_sha}")
    command = f"set -eu; umask 077; mkdir -p -- {directory}; if ! (set -C; printf '%s\\n' {owner} > {record}) 2>/dev/null; then test \"$(cat -- {record})\" = {owner}; fi; sync"
    _remote_shell(config, command, runner, timeout=60, label="receiver release history")


def _release_release_slot(config: DeployConfig, operation_id: str, runner: Runner) -> None:
    slot = _release_slot(config)
    command = f'set -eu; test "$(cut -d" " -f1 -- {slot}/operation)" = {shlex.quote(operation_id)}; rm -- {slot}/operation; rmdir -- {slot}'
    _remote_shell(config, command, runner, timeout=60, label="receiver release marker removal")


def _release_pre_mutation_slot(config: DeployConfig, operation_id: str, target_sha: str, runner: Runner) -> None:
    """Remove this operation's pre-mutation marker once; reconcile uncertain outcomes read-only."""
    slot = _release_slot(config)
    _history_directory, history_record = _release_history(config, target_sha)
    expected_owner = shlex.quote(f"{operation_id} {target_sha}")
    command = (
        f"set -eu; if [ -e {history_record} ] || [ -L {history_record} ]; then exit 4; fi; "
        f"if [ ! -e {slot} ] && [ ! -L {slot} ]; then exit 0; fi; "
        f"test -d {slot} && test ! -L {slot}; "
        f"test -f {slot}/operation && test ! -L {slot}/operation; "
        f"test \"$(cat -- {slot}/operation)\" = {expected_owner} || exit 3; "
        f"rm -- {slot}/operation; rmdir -- {slot}"
    )
    result = runner([*_ssh_args(config), command], cwd=config.repository_root, timeout=60, input_text="")
    if result.returncode == 0:
        return
    if result.returncode == 3:
        _fail("pre-mutation marker cleanup refused: the receiver marker belongs to another operation; owner reconciliation is required", EXIT_RECONCILIATION)
    if result.returncode == 4:
        _fail("pre-mutation marker cleanup refused: receiver release history proves a mutation boundary was crossed; release reconciliation is required", EXIT_RECONCILIATION)

    if not result.timeout_seconds and result.returncode != 255:
        _fail(_safe_ssh_failure("pre-mutation receiver release marker cleanup", result), EXIT_RECONCILIATION)

    print("[deploy-prod] pre-mutation marker cleanup response is uncertain; checking marker state once without further mutation.", file=sys.stderr)
    reconcile = (
        f"set -eu; if [ -e {history_record} ] || [ -L {history_record} ]; then printf 'history-present\\n'; "
        f"elif [ ! -e {slot} ] && [ ! -L {slot} ]; then printf 'absent-no-history\\n'; "
        f"elif [ -d {slot} ] && [ ! -L {slot} ] && [ -f {slot}/operation ] && [ ! -L {slot}/operation ]; then "
        f"if [ \"$(cat -- {slot}/operation)\" = {expected_owner} ]; then printf 'owned-marker\\n'; "
        f"else printf 'other-owner-marker\\n'; fi; "
        f"else printf 'unknown-marker\\n'; fi"
    )
    checked = _run_read_only_ssh_with_retries(
        lambda: runner([*_ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS), reconcile], cwd=config.repository_root, timeout=30, input_text=""),
        label="pre-mutation marker read-only reconciliation",
    )
    state = checked.stdout.strip() if checked.returncode == 0 else ""
    if state == "absent-no-history":
        print("[deploy-prod] pre-mutation marker absence confirmed; receiver release history is absent.", file=sys.stderr)
        return
    if state == "owned-marker":
        _fail("pre-mutation marker is retained by this operation; owner reconciliation is required", EXIT_RECONCILIATION)
    if state == "other-owner-marker":
        _fail("pre-mutation marker is retained by another operation; owner reconciliation is required", EXIT_RECONCILIATION)
    if state == "history-present":
        _fail("pre-mutation marker state requires release reconciliation: receiver release history is present", EXIT_RECONCILIATION)
    _fail("pre-mutation marker state is unknown; receiver owner reconciliation is required", EXIT_RECONCILIATION)


def clear_in_flight(config: DeployConfig, operation_id: str, evidence_path: Path, *, runner: Runner = _run, input_fn: Callable[[str], str] = input) -> int:
    _require(REQUEST_ID_RE.fullmatch(operation_id) is not None, "operation ID is malformed")
    _require(evidence_path.is_file() and not evidence_path.is_symlink(), "local reconciliation evidence is unavailable")
    _require(_confirm(f"Confirm {operation_id} is reconciled on the receiver and a new release may start? [y/N] ", input_fn), "owner did not acknowledge completed reconciliation", EXIT_DECLINED)
    _release_release_slot(config, operation_id, runner)
    print(f"Cleared the receiver release marker for {operation_id}; nothing else was changed.")
    return EXIT_OK


_CUSTODY_PROBE = r'''import base64, json, sys
from pathlib import Path
policy = json.loads(Path(sys.argv[1]).read_bytes())
allowlist = Path(policy["allowlist_path"]).read_bytes()
if len(allowlist) > 262144:
    raise SystemExit("allowlist too large")
print(json.dumps({"version": policy.get("version"), "routineKeyId": policy.get("routine_key_id"), "routineKeyFingerprint": policy.get("routine_key_fingerprint"), "allowlist": base64.b64encode(allowlist).decode("ascii")}))
'''


def _prepare_automatic_custody(config: DeployConfig, runner: Runner) -> None:
    """Require the configured key to be the receiver's routine key; copy its allowlist."""
    command = [str(config.receiver.get("receiver_python_executable", "python3")), "-", config.receiver_path("authorization_policy")]
    result = _remote(config, command, runner, timeout=60, input_text=_CUSTODY_PROBE)
    try:
        value = json.loads(result.stdout)
        allowlist = base64.b64decode(value["allowlist"], validate=True)
    except (ValueError, KeyError, TypeError):
        _fail("receiver authorization custody returned malformed evidence", EXIT_AUTHORIZATION)
    _require(value.get("version") == 2 and value.get("routineKeyId") == config.local.get("signing_key_id") and value.get("routineKeyFingerprint") == config.local.get("signing_key_fingerprint"), "the configured signing key is not the receiver's routine key; automatic release is refused", EXIT_AUTHORIZATION)
    path = config.operator_path("allowlist")
    path.write_bytes(allowlist)
    path.chmod(0o600)


def _read_backup_unit_status(config: DeployConfig, runner: Runner, *, now: datetime | None = None, require_timer: bool = True) -> dict[str, str]:
    """Read and validate one bounded, receiver-reported backup run snapshot."""
    args = _ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS)
    args.append(BACKUP_UNIT_STATUS_COMMAND)
    result = _run_read_only_ssh_with_retries(
        lambda: runner(args, cwd=config.repository_root, timeout=60, input_text=""),
        label="production backup unit inspection",
    )
    if result.returncode != 0:
        _fail(_safe_ssh_failure("production backup unit inspection", result), EXIT_RECONCILIATION)
    sections = [dict(line.split("=", 1) for line in part.splitlines() if "=" in line) for part in result.stdout.split("---")]
    _require(len(sections) == 2, "production backup unit evidence is malformed", EXIT_AUTHORIZATION)
    timer, service = sections
    if require_timer:
        _require(timer.get("ActiveState") == "active" and timer.get("UnitFileState") == "enabled", "production backup timer is not active and enabled", EXIT_AUTHORIZATION)
    _require(service.get("ActiveState") == "inactive" and service.get("Result") == "success" and service.get("ExecMainStatus") == "0", "the last production backup run did not finish successfully, or one is running", EXIT_AUTHORIZATION)
    times = []
    for name in ("ExecMainStartTimestamp", "ExecMainExitTimestamp"):
        match = re.search(r"(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$", service.get(name, ""))
        _require(match is not None, "the production host reports no completed backup run since it started", EXIT_AUTHORIZATION)
        times.append(datetime.fromisoformat(f"{match[1]}T{match[2]}+00:00"))
    started, finished = times
    age = ((now or datetime.now(timezone.utc)) - finished).total_seconds()
    _require(started <= finished and -300 <= age <= BACKUP_MAX_AGE_SECONDS, "the last successful production backup is too old or contradictory", EXIT_AUTHORIZATION)
    return {"startedAt": started.isoformat().replace("+00:00", "Z"), "finishedAt": finished.isoformat().replace("+00:00", "Z")}


def _read_backup_success_receipt(config: DeployConfig, runner: Runner, *, now: datetime | None = None, allow_missing: bool = False, max_age_seconds: int | None = BACKUP_SUCCESS_RECEIPT_MAX_AGE_SECONDS) -> dict[str, Any] | None:
    """Read the fixed receipt with remote and local bounds; only ENOENT is bootstrap absence."""
    read_script = f'''import os, stat, sys
path = {BACKUP_SUCCESS_RECEIPT_PATH!r}
try:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
except FileNotFoundError:
    sys.stdout.write({(BACKUP_SUCCESS_RECEIPT_ABSENT + chr(10))!r})
    sys.exit(0)
try:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0 or info.st_size > 4096:
        sys.exit(73)
    chunks = []
    remaining = 4097
    while remaining:
        chunk = os.read(fd, remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    data = b"".join(chunks)
    if len(data) > 4096 or len(data) != info.st_size:
        sys.exit(74)
    sys.stdout.buffer.write(data)
finally:
    os.close(fd)
'''
    command = f"python3 -c {shlex.quote(read_script)}"
    result = _run_read_only_ssh_with_retries(lambda: runner([*_ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS), command], cwd=config.repository_root, timeout=60, input_text=""), label="backup success receipt inspection")
    _require(result.returncode == 0, _safe_ssh_failure("backup success receipt inspection", result), EXIT_AUTHORIZATION)
    raw = result.stdout
    _require(isinstance(raw, str) and 0 < len(raw.encode("utf-8")) <= 4096, "receiver backup success receipt is missing or exceeds its bound", EXIT_AUTHORIZATION)
    if raw == BACKUP_SUCCESS_RECEIPT_ABSENT + "\n":
        _require(allow_missing, "receiver backup success receipt is missing; receiver backup runner is old or unprovisioned", EXIT_AUTHORIZATION)
        return None
    def unique_object(pairs):
        value = {}
        for key, item in pairs:
            _require(key not in value, "receiver backup success receipt contains duplicate fields", EXIT_AUTHORIZATION)
            value[key] = item
        return value
    try:
        receipt = json.loads(raw, object_pairs_hook=unique_object)
    except (ValueError, TypeError):
        _fail("receiver backup success receipt is malformed", EXIT_AUTHORIZATION)
    required = {"contract", "version", "receiptId", "completedAt", "backupId", "createdAt", "bytes", "sha256", "databaseIdentitySha256", "objects"}
    _require(isinstance(receipt, dict) and required <= set(receipt) and set(receipt) <= required | {"invocationId"}, "receiver backup success receipt schema is unsupported", EXIT_AUTHORIZATION)
    _require(receipt.get("contract") == "clashcookies.backup-success-receipt" and receipt.get("version") == 1, "receiver backup success receipt contract is unsupported", EXIT_AUTHORIZATION)
    _require(re.fullmatch(r"[a-f0-9]{32}", str(receipt.get("receiptId"))) is not None and ("invocationId" not in receipt or re.fullmatch(r"[a-f0-9]{32}", str(receipt["invocationId"])) is not None), "receiver backup success receipt identity is malformed", EXIT_AUTHORIZATION)
    backup_id = receipt.get("backupId")
    _require(isinstance(backup_id, str) and re.fullmatch(r"[0-9]{8}T[0-9]{9}Z-[A-Za-z0-9._-]+", backup_id) is not None, "receiver backup success receipt backup identity is malformed", EXIT_AUTHORIZATION)
    _require(type(receipt.get("bytes")) is int and receipt["bytes"] > 0 and re.fullmatch(r"[a-f0-9]{64}", str(receipt.get("sha256"))) is not None and re.fullmatch(r"[a-f0-9]{64}", str(receipt.get("databaseIdentitySha256"))) is not None, "receiver backup success receipt digest evidence is malformed", EXIT_AUTHORIZATION)
    timestamps = []
    for name in ("createdAt", "completedAt"):
        value = receipt.get(name)
        _require(isinstance(value, str) and value.endswith("Z"), "receiver backup success receipt timestamp is malformed", EXIT_AUTHORIZATION)
        try:
            timestamps.append(datetime.fromisoformat(value[:-1] + "+00:00"))
        except ValueError:
            _fail("receiver backup success receipt timestamp is malformed", EXIT_AUTHORIZATION)
    created, completed = timestamps
    capture = datetime.strptime(backup_id[:18], "%Y%m%dT%H%M%S%f").replace(tzinfo=timezone.utc)
    age = ((now or datetime.now(timezone.utc)) - completed).total_seconds()
    duration = (completed - created).total_seconds()
    _require(created == capture and created <= completed and 0 <= duration <= BACKUP_SUCCESS_RECEIPT_MAX_RUN_SECONDS and age >= -300, "receiver backup success receipt is stale or contradictory", EXIT_AUTHORIZATION)
    if max_age_seconds is not None:
        _require(age <= max_age_seconds, "receiver backup success receipt is too old for this run", EXIT_AUTHORIZATION)
    objects = receipt.get("objects")
    _require(isinstance(objects, list) and 1 <= len(objects) <= 3, "receiver backup success receipt object evidence is malformed", EXIT_AUTHORIZATION)
    classes = set()
    for item in objects:
        _require(isinstance(item, dict) and set(item) == {"key", "retentionClass", "bytes", "sha256"}, "receiver backup success receipt object schema is unsupported", EXIT_AUTHORIZATION)
        retention_class = item.get("retentionClass")
        key = item.get("key")
        capture_date = f"{backup_id[:4]}/{backup_id[4:6]}/{backup_id[6:8]}"
        _require(retention_class in {"daily", "weekly", "monthly"} and retention_class not in classes and isinstance(key, str) and re.fullmatch(rf"clashcookies-prod/{retention_class}/{capture_date}/clashcookies-prod-{re.escape(backup_id)}\.dump\.age", key) is not None, "receiver backup success receipt object identity is malformed", EXIT_AUTHORIZATION)
        _require(type(item.get("bytes")) is int and item["bytes"] == receipt["bytes"] and item.get("sha256") == receipt["sha256"], "receiver backup success receipt object digest is contradictory", EXIT_AUTHORIZATION)
        classes.add(retention_class)
    _require("daily" in classes, "receiver backup success receipt has no daily object", EXIT_AUTHORIZATION)
    receipt = dict(receipt)
    receipt["_createdAtUtc"] = created
    receipt["_completedAtUtc"] = completed
    return receipt


def _run_migration_backup(config: DeployConfig, *, target_sha: str, operation_id: str, database_observation_sha256: str, runner: Runner) -> dict[str, str]:
    """Run the one fixed systemd backup unit, then require its exact DB identity in protected B2 evidence."""
    _require(GIT_SHA_RE.fullmatch(target_sha) is not None and REQUEST_ID_RE.fullmatch(operation_id) is not None, "migration backup release identity is malformed", EXIT_AUTHORIZATION)
    _require(SHA256_RE.fullmatch(database_observation_sha256) is not None, "receiver database observation identity is unavailable", EXIT_AUTHORIZATION)
    # A structurally valid old receipt is only a freshness baseline. Definitive
    # ENOENT is allowed for first-run bootstrap; transport, permission, and parse
    # failures remain refusals. The post-start receipt must always be fresh.
    previous_receipt = _read_backup_success_receipt(config, runner, allow_missing=True, max_age_seconds=None)
    # This starts a real backup. Never retry it: a lost acknowledgment may
    # mean the unit is still active and must be reconciled by read-only state.
    result = runner([*_ssh_args(config), "sudo -n /usr/bin/systemctl start clashcookies-backup.service"], cwd=config.repository_root, timeout=16 * 60, input_text="")
    _require(result.returncode == 0, _safe_ssh_failure("fixed migration backup unit start", result), EXIT_AUTHORIZATION)
    receipt = _read_backup_success_receipt(config, runner, allow_missing=True, max_age_seconds=BACKUP_SUCCESS_RECEIPT_MAX_AGE_SECONDS)
    _require(receipt is not None, "receiver backup success receipt is missing after the fixed backup start", EXIT_AUTHORIZATION)
    _require(isinstance(receipt.get("invocationId"), str) and re.fullmatch(r"[a-f0-9]{32}", receipt["invocationId"]) is not None, "fixed backup unit receipt lacks its exact systemd invocation ID", EXIT_AUTHORIZATION)
    if previous_receipt is not None:
        _require(receipt["receiptId"] != previous_receipt["receiptId"] and receipt["backupId"] != previous_receipt["backupId"], "migration backup success receipt was not refreshed by a new run", EXIT_AUTHORIZATION)
        _require(receipt["_createdAtUtc"] >= previous_receipt["_completedAtUtc"] and receipt["_completedAtUtc"] > previous_receipt["_completedAtUtc"], "migration backup receipt timestamps did not advance from the previous successful run", EXIT_AUTHORIZATION)
    _require(receipt["databaseIdentitySha256"] == database_observation_sha256, "migration backup receipt database identity does not match the prepared candidate", EXIT_AUTHORIZATION)
    window = [receipt["createdAt"], receipt["completedAt"], database_observation_sha256, receipt["backupId"]]
    verified = runner([str(config.local.get("node_executable", "node")), str(config.repository_root / "scripts" / "backup-freshness-monitor.js"), "--captured-between", *window], cwd=config.repository_root, timeout=90)
    code = re.search(r"failure code=([a-z0-9_]+)", verified.stderr)
    _require(verified.returncode == 0, "fresh encrypted off-host migration backup could not be verified: " + (code[1] if code else "monitor_failed"), EXIT_AUTHORIZATION)
    match = re.search(r"success date=[0-9-]+ backupId=([A-Za-z0-9._-]+) bytes=([0-9]+) sha256=([a-f0-9]{64}) databaseIdentitySha256=([a-f0-9]{64}) objects=([0-9]+)", verified.stdout)
    _require(match is not None and match[1] == receipt["backupId"] and int(match[2]) == receipt["bytes"] and match[3] == receipt["sha256"] and match[4] == database_observation_sha256 and int(match[5]) == 1, "off-host migration backup evidence is incomplete or mismatched", EXIT_AUTHORIZATION)
    daily = next(item for item in receipt["objects"] if item["retentionClass"] == "daily")
    return {"startedAt": receipt["createdAt"], "finishedAt": receipt["completedAt"], "verifiedAt": _now_stamp(), "receiptId": receipt["receiptId"], "backupId": receipt["backupId"], "invocationId": receipt["invocationId"], "backupSha256": receipt["sha256"], "databaseObservationSha256": receipt["databaseIdentitySha256"], "bytes": str(receipt["bytes"]), "dailyObjectKey": daily["key"], "targetSha": target_sha, "operationId": operation_id}


def _assert_backup_current(config: DeployConfig, runner: Runner, *, now: datetime | None = None) -> dict[str, str]:
    """Verify the receiver's recent run and its protected off-host object before locking."""
    evidence = _read_backup_unit_status(config, runner, now=now)
    window = [evidence["startedAt"], evidence["finishedAt"]]
    monitor = runner([str(config.local.get("node_executable", "node")), str(config.repository_root / "scripts" / "backup-freshness-monitor.js"), "--captured-between", *window], cwd=config.repository_root, timeout=90)
    # The monitor prints only its own fixed failure codes.
    code = re.search(r"failure code=([a-z0-9_]+)", monitor.stderr)
    _require(monitor.returncode == 0, "no verified off-host object matches the production backup run: " + (code[1] if code else "monitor_failed"), EXIT_AUTHORIZATION)
    return evidence


def _revalidate_backup_under_ownership(config: DeployConfig, expected: dict[str, str], runner: Runner) -> None:
    """Re-read receiver state under the release marker and bind it to pre-lock B2 evidence."""
    current = _read_backup_unit_status(config, runner)
    _require(current == expected, "the receiver backup run changed after its off-host object was verified; restart preflight", EXIT_AUTHORIZATION)


def _assert_host_admission(
    config: DeployConfig,
    candidate: dict[str, Any],
    runner: Runner,
    *,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> None:
    """Run the installed wrapper's own admission policy, only after proving its bytes."""
    pin = _workflow_parity_pins(config, candidate["targetSha"], runner)["wrapper_sha256"]
    command = f'set -eu; test "$(sha256sum -- "$HOME/deploy-prod.sh" | cut -d" " -f1)" = {shlex.quote(pin)}; CC_DEPLOY_ADMISSION_ONLY=1 exec "$HOME/deploy-prod.sh"'
    result = _run_read_only_ssh_with_retries(
        lambda: runner([*_ssh_args(config, connect_timeout_seconds=READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS), command], cwd=config.repository_root, timeout=120, input_text=""),
        label="production host admission-only probe",
        sleep_fn=sleep_fn,
        clock=clock,
    )
    reason = re.search(r"resource_admission=denied reason=([a-z_]+)", result.stdout + result.stderr)
    if result.returncode != 0 and reason:
        _fail(f"production host resource admission refused: {reason[1]}", EXIT_AUTHORIZATION, "host-admission-refused")
    if result.returncode != 0:
        _fail(_safe_ssh_failure("production host admission-only probe", result), EXIT_RECONCILIATION)
    _require(result.returncode == 0 and "resource_admission=approved" in result.stdout + result.stderr, "production host resource admission refused: " + (reason[1] if reason else "admission probe did not complete"), EXIT_AUTHORIZATION)


def _await_dev_validation(config: DeployConfig, candidate: dict[str, Any], released_sha: str, validation: dict[str, Any], runner: Runner, *, sleep_fn: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic) -> dict[str, Any]:
    """Unattended releases need the promoted dev head's runs to have succeeded."""
    deadline = clock() + CI_WAIT_TIMEOUT_SECONDS
    while any(state == "pending" for state in validation["devPushRuns"].values()) and clock() < deadline:
        sleep_fn(CI_POLL_INTERVAL_SECONDS)
        validation = _assert_release_current(config, candidate, released_sha, runner)
    incomplete = sorted(label for label, state in validation["devPushRuns"].items() if state != "success")
    _require(not incomplete, "dev push validation of the promoted revision has not succeeded: " + ", ".join(incomplete))
    failed = "; ".join(f"run {item.get('runId')} attempt {item.get('attempt', 1)}: {item.get('reason', 'checks unresolved')}" for item in validation["supersededFailures"])
    _require(not failed, f"earlier dev validation failures remain unresolved: {failed}; use the manual release path")
    return validation


def _automatic_gates(config: DeployConfig, candidate: dict[str, Any], expectation: dict[str, Any], backup_evidence: dict[str, str], runner: Runner) -> dict[str, Any]:
    """Mechanical replacements for the owner's release confirmation; all fail closed."""
    for name in ("database_headroom_bytes", "host_headroom_bytes"):
        _require(type(config.receiver.get(name)) is int and config.receiver[name] > 0, f"receiver.{name} is required for automatic release", EXIT_AUTHORIZATION)
    _assert_host_admission(config, candidate, runner)
    if expectation["expected"]:
        return {"migration": expectation, "backup": "verified-after-preparation-and-binding"}
    _revalidate_backup_under_ownership(config, backup_evidence, runner)
    return {"backup": backup_evidence}


def build_automatic_config(environment: Any, root: Path, repository_root: Path, *, runner: Runner = _run) -> Path:
    """Write the runner's configuration and key files from environment secrets."""
    def secret(name: str) -> str:
        value = environment.pop(name, "")
        _require(isinstance(value, str) and value.strip() != "", f"{name} is not configured for automatic release")
        return value.replace("\r\n", "\n").strip() + "\n"

    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    directories = {name: root / name for name in ("keys", "workspace", "evidence")}
    for directory in directories.values():
        directory.mkdir(mode=0o700, exist_ok=True)

    def private(name: str, content: bytes) -> Path:
        path = directories["keys"] / name
        path.touch(mode=0o600)
        path.chmod(0o600)
        path.write_bytes(content)
        return path

    try:
        receiver = json.loads(secret("DEPLOY_RECEIVER_CONFIG"))
    except json.JSONDecodeError:
        _fail("DEPLOY_RECEIVER_CONFIG is not valid JSON")
    _require(isinstance(receiver, dict), "DEPLOY_RECEIVER_CONFIG must be the configuration's receiver object")
    signing_key = private("routine-private.pem", secret("DEPLOY_ROUTINE_PRIVATE_KEY").encode("utf-8"))
    public_key = private("routine-public.pem", b"")
    der = directories["keys"] / "routine-public.der"
    for form, output in (("PEM", public_key), ("DER", der)):
        result = runner(["openssl", "pkey", "-in", str(signing_key), "-pubout", "-outform", form, "-out", str(output)], timeout=30)
        _require(result.returncode == 0, "routine signing key could not be read", EXIT_AUTHORIZATION)
    port = environment.pop("SSH_PORT", "") or "22"
    _require(port.isdigit(), "SSH_PORT is malformed")
    local = {
        "ssh_identity": str(private("ssh-identity", secret("SSH_PRIVATE_KEY").encode("utf-8"))),
        "known_hosts": str(private("known-hosts", secret("SSH_KNOWN_HOSTS").encode("utf-8"))),
        "ssh_host": secret("SSH_HOST").strip(), "ssh_user": secret("SSH_USER").strip(), "ssh_port": int(port),
        "signing_private_key": str(signing_key), "signing_public_key": str(public_key),
        "signing_key_id": secret("DEPLOY_ROUTINE_KEY_ID").strip(), "signing_key_fingerprint": _local_digest(der)[0],
        "allowlist": str(private("revision-allowlist.json", b"")),
        "ssh_executable": "ssh", "openssl_executable": "openssl", "gh_executable": "gh", "git_executable": "git", "python_executable": "python3",
    }
    value = {"contract": CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "local": local, "receiver": receiver, "custody": {"workspace": str(directories["workspace"]), "evidence_root": str(directories["evidence"])}, "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production", "ssh_connection_reuse": True}}
    path = root / "deploy-main.json"
    _write_json(path, value)
    _require(load_config(path, repository_root) is not None, "automatic configuration was not written")
    return path


def _checkout_head_sha(config: DeployConfig, runner: Runner) -> str:
    result = runner([str(config.local.get("git_executable", "git")), "rev-parse", "--verify", "HEAD"], cwd=config.repository_root, timeout=30)
    _require(result.returncode == 0, _safe_failure("checkout revision", result))
    return result.stdout.strip()


def _assert_promoted_revision(config: DeployConfig, promoted_sha: str, runner: Runner) -> None:
    """An unattended run releases only the push it was started for, with that code."""
    _require(GIT_SHA_RE.fullmatch(promoted_sha) is not None, "GITHUB_SHA of the promotion push is required for automatic release")
    _require(_checkout_head_sha(config, runner) == promoted_sha, "the checked-out revision is not the promoted GITHUB_SHA")
    _require(_git_origin_main_sha(config, runner) == promoted_sha, "this run was superseded: origin/main is no longer its GITHUB_SHA", reason="run-superseded")


# Failure report: one fixed-vocabulary line saying why a release stopped and what
# that left running. Only strings written here are printed.
_PHASE_REASON_CODES = {
    "started": "candidate-verification-failed",
    "candidate-verified": "preflight-refused",
    "invocation-authorized": "preflight-refused",
    "preflight-passed": "release-gate-refused",
    "receiver-allowlist-update-started": "receiver-allowlist-update-failed",
    "receiver-policy-verified": "release-history-write-failed",
    "delivery-authorized": "release-history-write-failed",
    "receiver-expectations-started": "expectation-publication-failed",
    "receiver-expectations-published": "delivery-failed",
    "delivered": "preparation-failed",
    "prepared": "binding-inspection-failed",
    "binding-inspected": "activation-gate-refused",
    "activation-authorized": "request-publication-failed",
    "request-publication-started": "request-publication-failed",
    "request-published": "activation-dispatch-failed",
    "dispatch-started": "activation-dispatch-failed",
    "activation-dispatched": "final-verification-failed",
    "verified": "release-marker-cleanup-failed",
}
_REASON_ACTIONS = {
    "migration-requires-manual-release": "run the owner-approved manual release",
    "release-in-flight": "reconcile the release that holds the receiver marker",
    "sha-already-released": "promote a new revision",
    "run-superseded": "follow the run for the newer main revision",
    "host-admission-refused": "free production host resources, then retry",
}
_UNCHANGED_ACTION = "read the blocked message below and fix its cause, then retry"
_CHANGED_ACTION = "read the blocked message below, then follow " + RECOVERY_PROCEDURE

_JOURNAL_PROBE = r'''import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import durable_artifact_retention as retention
state = retention.RetentionStore(Path(sys.argv[2]), repository_root=Path(sys.argv[3])).load()
item = state["activation_operations"].get(sys.argv[4])
if item is None:
    print(json.dumps({"present": False, "phase": None, "stopObserved": False, "rollbackStarted": False}))
else:
    observed = (item.get("observations") or {}).get("incumbent-stop-observed") or {}
    print(json.dumps({"present": True, "phase": item.get("phase"), "stopObserved": observed.get("outcome") == "stopped", "rollbackStarted": item.get("rollback_authorization_record_sha256") is not None}))
'''


def _read_incumbent_journal(config: DeployConfig, operation_id: str, runner: Runner) -> dict[str, Any]:
    """Read what the receiver durably recorded about one operation; change nothing."""
    command = [str(config.receiver.get("receiver_python_executable", "python3")), "-", str(PurePosixPath(config.receiver_path("adapter_script")).parent), config.receiver_path("publication_root"), config.receiver_path("repository_root"), operation_id]
    result = _remote(config, command, runner, timeout=60, input_text=_JOURNAL_PROBE)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError:
        value = None
    _require(isinstance(value, dict) and all(type(value.get(key)) is bool for key in ("present", "stopObserved", "rollbackStarted")) and (value.get("phase") is None or value.get("phase") in retention.ACTIVATION_PHASES), "receiver journal evidence is malformed", EXIT_RECONCILIATION)
    return {key: value.get(key) for key in ("present", "phase", "stopObserved", "rollbackStarted")}


def _incumbent_state(config: DeployConfig, candidate: dict[str, Any] | None, operation_id: str, reason_code: str, dispatched: bool, runner: Runner) -> str:
    """stopped: the receiver recorded the stop. healthy: verified now. Else unknown."""
    # Another release may be acting on the receiver while its marker is held.
    if candidate is None or reason_code == "release-in-flight":
        return "unknown"
    try:
        journal = _read_incumbent_journal(config, operation_id, runner)
        restored = journal["phase"] == "successful-rollback"
        if journal["stopObserved"] and not restored:
            return "unknown" if journal["rollbackStarted"] else "stopped"
        # A dispatched activation may still stop the incumbent unless it ended.
        if dispatched and not (restored or journal["phase"] == "recovery-required"):
            return "unknown"
        _inspect_incumbent(config, candidate, runner)
        return "healthy"
    except Exception:
        # The report must never replace the original failure.
        return "unknown"


def _print_failure_report(reason_code: str, incumbent: str, mutation: str, operation_id: str) -> None:
    line = f"failure reason_code={reason_code} incumbent={incumbent} receiver_mutation={mutation} operation={operation_id}"
    action = _REASON_ACTIONS.get(reason_code, _UNCHANGED_ACTION if mutation == "no" else _CHANGED_ACTION)
    print(f"[deploy-prod] {line} next_action={action!r}", file=sys.stderr)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::error title=Production release failed::{line}", flush=True)


def _report_failure(config: DeployConfig, workspace: Path, manifest: dict[str, Any], error: BaseException, candidate: dict[str, Any] | None, runner: Runner) -> None:
    if isinstance(error, DeployProdError):
        error.reported = True
        # The owner said no; that is not a failure.
        if error.code == EXIT_DECLINED:
            return
    phase = manifest.get("failedPhase") or manifest.get("phase")
    reason_code = getattr(error, "reason", None) or _PHASE_REASON_CODES.get(str(phase), "release-failed")
    operation_id = str(manifest.get("operationId"))
    dispatched = phase in {"dispatch-started", "activation-dispatched"}
    incumbent = _incumbent_state(config, candidate, operation_id, reason_code, dispatched, runner)
    mutation = "yes" if manifest.get("mutationStarted") is True else "no"
    _print_failure_report(reason_code, incumbent, mutation, operation_id)
    try:
        # Beside the manifest, which stays exactly as recovery expects it.
        _write_json(workspace / "failure-report.json", {"reasonCode": reason_code, "incumbent": incumbent})
    except OSError:
        print("[deploy-prod] failure report could not be recorded.", file=sys.stderr)


def _new_operation_id() -> str:
    return f"activate-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"


def _deploy_locked(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input, promoted_sha: str | None = None) -> int:
    blockers = _validate_config(config)
    if blockers:
        _fail("configuration refused: " + "; ".join(blockers))
    workspace_root = config.custody_path("workspace")
    evidence_root = config.custody_path("evidence_root")
    _require(workspace_root is not None and evidence_root is not None, "owner-local custody is incomplete")
    workspace_root.mkdir(parents=True, exist_ok=True)
    prior_dispatch = _find_dispatch_operation(workspace_root)
    if prior_dispatch is not None:
        manifest_path, manifest = prior_dispatch
        context: dict[str, Any] = {}
        try:
            return _continue_dispatch_locked(config, manifest_path, manifest, context, runner=runner)
        except (DeployProdError, OSError, ValueError, KeyError) as error:
            _report_failure(config, manifest_path.parent, manifest, error, context.get("candidate"), runner)
            raise
    _ensure_no_unresolved_operations(workspace_root)
    operation_id = _new_operation_id()
    retry_key = operation_id
    workspace = workspace_root / operation_id
    workspace.mkdir(mode=0o700, parents=False, exist_ok=False)
    manifest: dict[str, Any] = {"phase": "started", "operationId": operation_id, "retryKey": retry_key, "repository": config.repository, "mutationStarted": False}
    _write_manifest(workspace, manifest)
    timings = _Timings()
    context: dict[str, Any] = {}
    try:
        return _release_locked(config, workspace_root, workspace, manifest, timings, context, runner=runner, input_fn=input_fn, promoted_sha=promoted_sha)
    except (DeployProdError, OSError, ValueError, KeyError) as error:
        _report_failure(config, workspace, manifest, error, context.get("candidate"), runner)
        raise
    finally:
        if manifest.get("releaseSlot") == "claimed" and manifest.get("mutationStarted") is False:
            try:
                _release_pre_mutation_slot(config, operation_id, str(manifest.get("targetSha", "")), runner)
                print("[deploy-prod] pre-mutation receiver marker cleanup confirmed; mutation history is absent.", file=sys.stderr)
            except DeployProdError as error:
                print(f"[deploy-prod] pre-mutation marker cleanup requires reconciliation; release remains blocked: {error}", file=sys.stderr)
        timings.report(workspace)


def _receiver_policy_preflight(config: DeployConfig, candidate: dict[str, Any], runner: Runner) -> dict[str, Any]:
    policy_evidence = _verify_receiver_revision_policy(config, candidate, runner)
    if policy_evidence.get("status") is None and policy_evidence.get("allowlistReady") is True:
        policy_evidence["status"] = "PASS"
    mechanical_status = policy_evidence.get("status", "UNKNOWN")
    mechanical_code = policy_evidence.get("code", "operational-preflight")
    if mechanical_status != "PASS" and not (mechanical_status == "BLOCKED" and mechanical_code == "missing-exact-revision"):
        _fail(f"receiver preflight is {mechanical_status}: {policy_evidence.get('message', 'fresh actionable evidence is required')}", EXIT_AUTHORIZATION)
    return policy_evidence


def _early_preflight(config: DeployConfig, target_sha: str, runner: Runner, *, capacity: bool) -> dict[str, Any]:
    """Read-only receiver, migration and capacity checks run while exact-main validation is pending.

    Advisory only: nothing here refuses or authorizes a release. A problem is
    reported early, and the gate that owns it reads again and decides. Capacity
    is read only where such a gate exists (an automatic release).
    """
    started = time.perf_counter()

    def attempt(check: str, action: Callable[[], Any]) -> Any:
        try:
            return action()
        except Exception as error:
            # DeployProdError text is sanitized at its source; anything else is not.
            detail = str(error) if isinstance(error, DeployProdError) else type(error).__name__
            print(f"[deploy-prod] early warning ({check}): {detail}", file=sys.stderr)
            return None

    def migration_notice(incumbent: dict[str, Any]) -> None:
        listing = _gh_json(config, f"repos/{config.repository}/contents/prisma/migrations?ref={target_sha}", runner)
        _require(isinstance(listing, list), "migration listing is malformed")
        names = {item["name"] for item in listing if item.get("type") == "dir"}
        pending = sorted(names - set(incumbent["migrationNames"]))
        if pending:
            mode = "automatic release will verify and bind these migrations with a fresh protected backup" if capacity else "the owner-operated release will ask for confirmation"
            print(f"[deploy-prod] early warning (migration): pending database migrations: {', '.join(pending)}; {mode}.", file=sys.stderr)
            _inspect_schema_compatibility(config, {"newMigrations": pending}, runner)

    probe = {"targetSha": target_sha, "identity": SimpleNamespace(source_sha=target_sha)}
    incumbent = attempt("receiver", lambda: _inspect_incumbent(config, probe, runner))
    read_at = time.perf_counter()
    if incumbent is not None:
        attempt("migration", lambda: migration_notice(incumbent["incumbent"]))
    if capacity:
        attempt("capacity", lambda: _assert_host_admission(config, probe, runner))
    return {"targetSha": target_sha, "incumbent": incumbent, "readAt": read_at, "seconds": time.perf_counter() - started}


def _release_locked(config: DeployConfig, workspace_root: Path, workspace: Path, manifest: dict[str, Any], timings: _Timings, context: dict[str, Any], *, runner: Runner, input_fn: Callable[[str], str], promoted_sha: str | None = None) -> int:
    operation_id = manifest["operationId"]
    retry_key = manifest["retryKey"]
    mutation_started = False
    automatic = promoted_sha is not None
    backup_evidence: dict[str, str] | None = None

    def approve(prompt: str, reason: str) -> None:
        if _confirm(prompt, input_fn):
            return
        _record_stop(workspace, manifest, uncertain=mutation_started, reason=reason)
        _fail(reason, EXIT_RECONCILIATION if mutation_started else EXIT_DECLINED)

    try:
        if promoted_sha is not None:
            _assert_promoted_revision(config, promoted_sha, runner)
        resolve_started = time.perf_counter()
        # Leaving the executor joins the probes, so none outlives this step or the
        # shared SSH transport, including when candidate resolution fails.
        with ThreadPoolExecutor(max_workers=1) as executor:
            probes: list[Any] = []
            candidate = resolve_candidate(config, workspace, runner, on_target=lambda sha: probes.append(executor.submit(_early_preflight, config, sha, runner, capacity=automatic)))
            context["candidate"] = candidate
            resolve_seconds = time.perf_counter() - resolve_started
        join_seconds = time.perf_counter() - resolve_started - resolve_seconds
        early = probes[0].result() if probes else None
        if early is not None:
            timings.add("earlyPreflight", early["seconds"])
            timings.add("earlyPreflightJoin", join_seconds)
        _validate_local_delivery_inputs(candidate, config.repository_root)
        _require(promoted_sha is None or candidate["targetSha"] == promoted_sha, "this run was superseded: the selected release is not its GITHUB_SHA")
        ci_wait = float(candidate.get("ciWaitSeconds", 0.0))
        timings.add("ciWait", ci_wait)
        timings.add("verification", resolve_seconds - ci_wait)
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
    # Invoking the launcher, or approving the promotion to main, authorizes this
    # exact release's routine steps. Neither certifies a fact: backup and host
    # evidence come from the confirmation or the automatic gates.
    manifest.update({"phase": "invocation-authorized", "invocationAuthorization": {"source": "approved-main-promotion" if automatic else "owner-invoked-launcher", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "scope": ["read-only-receiver-inspection", "exact-revision-allowlist-append", "delivery-preparation", "activation", "terminal-verification"], "recordedAt": _now_stamp()}})
    _write_manifest(workspace, manifest)
    try:
        timings.start("preflight")
        # An unattended release reuses the read taken during the CI wait, since
        # nothing is approved from it and ownership reads it again below. A
        # manual release confirms facts to a person, so it always reads fresh.
        reusable = early["incumbent"] if automatic and early is not None and early["targetSha"] == candidate["targetSha"] and time.perf_counter() - early["readAt"] <= EARLY_READ_REUSE_SECONDS else None
        incumbent_evidence = reusable if reusable is not None else _inspect_incumbent(config, candidate, runner)
        dev_validation = _assert_release_current(config, candidate, incumbent_evidence["incumbent"]["sourceSha"], runner)
        policy_evidence = _receiver_policy_preflight(config, candidate, runner)
        policy_evidence["exactRevisionUpdatePlan"] = {"producerRevision": identity.producer_revision, "signerRevision": identity.signer_revision, "missing": policy_evidence.get("missing", []), "local": allowlist_plan, "receiver": {"policySha256": policy_evidence.get("policySha256"), "allowlistSha256": policy_evidence.get("allowlistSha256")}}
        incumbent = incumbent_evidence["incumbent"]
        expectation = _migration_expectation(candidate, incumbent)
        _require(not automatic or not expectation["unsupportedAutomaticMigrations"], "automatic release blocked: migration SQL is outside the allowlisted additive grammar; use the owner-operated exceptional migration path for review: " + ", ".join(expectation["unsupportedAutomaticMigrations"]), EXIT_AUTHORIZATION)
        print(json.dumps(_inspect_schema_compatibility(config, expectation, runner), sort_keys=True))
        print(json.dumps({"check": "receiver-preflight", "devValidation": dev_validation, "incumbent": {"release": incumbent["release"], "checks": incumbent_evidence["checks"]}, "evidence": policy_evidence, "migrationExpectation": expectation, "enforcedLaterByReceiver": ["preparation headroom admission", "database identity and migration admission", "binding, replay, and pointer checks under lock"], "notVerified": ["recent recoverable backup", "staging gate or waiver", "host memory headroom"]}, sort_keys=True))
        manifest.update({"phase": "preflight-passed", "devValidation": dev_validation, "migrationExpectation": expectation})
        _write_manifest(workspace, manifest)
        if automatic:
            dev_validation = _await_dev_validation(config, candidate, incumbent["sourceSha"], dev_validation, runner)
            # Migration releases obtain a new database-bound backup after
            # preparation; code-only releases reuse the current freshness gate.
            if not expectation["expected"]:
                backup_evidence = _assert_backup_current(config, runner)
        else:
            timings.stop()
            approve(_release_confirmation_prompt(candidate["targetSha"], expectation, dev_validation), "owner declined the release confirmation; nothing was changed on the receiver")
            manifest["releaseConfirmation"] = {"status": "OWNER_CONFIRMED", "independentlyVerified": False, "dispositionedFailures": dev_validation["supersededFailures"], "scope": ["recent-recoverable-backup", "staging-gate-or-waiver", "host-memory-and-disk-headroom", "activation-failure-risk", *(["database-migration"] if expectation["expected"] else [])], "confirmedAt": _now_stamp()}
            timings.start("preflight")
        _write_manifest(workspace, manifest)
        _claim_release_slot(config, operation_id, candidate["targetSha"], runner)
        manifest["releaseSlot"] = "claimed"
        _write_manifest(workspace, manifest)
        # Everything read before ownership may be stale: read it again under it.
        _assert_release_current_with_retries(config, candidate, dev_validation, runner)
        _require(_inspect_incumbent(config, candidate, runner)["incumbent"] == incumbent, "the incumbent changed before this release took ownership; start again")
        _inspect_schema_compatibility(config, expectation, runner)
        owned_policy = _receiver_policy_preflight(config, candidate, runner)
        policy_evidence = {**owned_policy, "exactRevisionUpdatePlan": policy_evidence["exactRevisionUpdatePlan"]}
        if automatic:
            if expectation["expected"]:
                for name in ("database_headroom_bytes", "host_headroom_bytes"):
                    _require(type(config.receiver.get(name)) is int and config.receiver[name] > 0, f"receiver.{name} is required for automatic migration release", EXIT_AUTHORIZATION)
                _assert_host_admission(config, candidate, runner)
                manifest["releaseConfirmation"] = {"status": "MIGRATION_BACKUP_PENDING", "targetSha": candidate["targetSha"], "migration": expectation}
            else:
                manifest["releaseConfirmation"] = {"status": "AUTOMATIC_GATES_PASSED", **_automatic_gates(config, candidate, expectation, backup_evidence, runner), "confirmedAt": _now_stamp()}
            _write_manifest(workspace, manifest)
        delivery_envelope = _prepare_authorization(
            provenance,
            candidate["identity"],
            authorization_id=f"delivery-{operation_id}",
            scope="forward-release",
            verification_digest=candidate["contextDigest"],
            destination=config.receiver_path("destination"),
            verification_completed_at=candidate["verificationContext"]["verificationCompletedAt"],
            config=config,
            workspace=workspace,
            runner=runner,
            revision_allowlist=candidate.get("verificationAllowlist"),
        )
        _validate_local_delivery_inputs(candidate, config.repository_root, delivery_envelope)
    except (DeployProdError, OSError, ValueError, KeyError) as error:
        if manifest.get("phase") != "declined":
            _record_stop(workspace, manifest, uncertain=False, reason=f"preflight refused before receiver mutation: {error}")
        raise
    timings.start("delivery")
    receiver_allowlist_update = None
    if policy_evidence.get("status") == "BLOCKED":
        _require(policy_evidence.get("code") == "missing-exact-revision", "receiver preflight is blocked: " + str(policy_evidence.get("message", "actionable prerequisite is missing")), EXIT_AUTHORIZATION)
        try:
            _record_release_mutation(config, operation_id, candidate["targetSha"], runner)
        except DeployProdError:
            _record_stop(workspace, manifest, uncertain=False, reason="receiver release history could not be written before the first mutation")
            raise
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
    manifest.update({"phase": "delivery-authorized", "deliveryAuthorization": str(delivery_envelope)})
    _write_manifest(workspace, manifest)
    try:
        _record_release_mutation(config, operation_id, candidate["targetSha"], runner)
    except DeployProdError:
        _record_stop(workspace, manifest, uncertain=mutation_started, reason="receiver release history could not be written before expectation publication")
        raise
    mutation_started = True
    manifest.update({"phase": "receiver-expectations-started", "mutationStarted": True})
    _write_manifest(workspace, manifest)
    try:
        receiver_expectations = _prepare_receiver_expectations(config, candidate, operation_id, workspace, runner)
    except Exception as error:
        # DeployProdError text is sanitized at its source; anything else is not.
        detail = str(error) if isinstance(error, DeployProdError) else type(error).__name__
        _mark_reconciliation(workspace, manifest, f"receiver expectation publication did not complete: {detail}")
        _fail(f"receiver expectation publication requires reconciliation: {detail}", EXIT_RECONCILIATION)
    candidate["receiverExpectationPaths"] = receiver_expectations
    manifest.update({"phase": "receiver-expectations-published", "receiverExpectationPaths": receiver_expectations})
    _write_manifest(workspace, manifest)
    try:
        delivery_result = _deliver_candidate_over_ssh(_endpoint(config, sender, receiver_expectations), candidate, config.repository_root, delivery_envelope)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "trusted delivery failed after authorization")
        _fail(f"trusted delivery failed after authorization; reconcile the exact operation: {_safe_delivery_failure(error)}", EXIT_RECONCILIATION)
    delivery_evidence = {"status": delivery_result.status, "publication": delivery_result.publication, "identitySha256": delivery_result.identity_sha256, "artifactServiceZipSha256": delivery_result.artifact_service_zip_sha256, "artifactServiceZipBytes": delivery_result.artifact_service_zip_bytes, "archiveSha256": delivery_result.archive_sha256, "archiveBytes": delivery_result.archive_bytes, "offlineAttestation": delivery_result.offline_attestation, "authorizationReserved": delivery_result.authorization_reserved}
    delivery_evidence_path = workspace / "delivery-result.json"
    _write_json(delivery_evidence_path, delivery_evidence)
    delivery_evidence_sha256, _ = _local_digest(delivery_evidence_path)
    manifest.update({"phase": "delivered", "deliveryEvidence": "delivery-result.json", "deliveryEvidenceSha256": delivery_evidence_sha256})
    _write_manifest(workspace, manifest)
    timings.start("preparation")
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
    _require(binding.get("operation_id") == operation_id and binding.get("retry_key") == retry_key, "receiver binding operation identity does not match the fresh local operation", EXIT_RECONCILIATION)
    candidate["binding"] = binding
    candidate["bindingDigest"] = binding_digest
    _write_json(workspace / "activation-binding.json", binding)
    manifest.update({"phase": "binding-inspected", "activationBindingSha256": binding_digest, "incumbentPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")})
    _write_manifest(workspace, manifest)
    print(json.dumps({"targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "operationId": operation_id, "preparationMetadataSha256": candidate["preparationMetadataSha256"], "activationBindingSha256": binding_digest, "incumbentRelease": binding.get("incumbent_release"), "previousKnownGoodRelease": binding.get("previous_known_good_release"), "rollbackTarget": binding.get("rollback_target"), "expectedPointerGeneration": binding["expected_pointer_generation"], "migration": binding.get("migration")}, sort_keys=True))
    migration = binding.get("migration")
    if binding.get("incumbent_release") != incumbent["release"] or not isinstance(migration, dict) or type(migration.get("required")) is not bool:
        _mark_reconciliation(workspace, manifest, "receiver binding does not match the preflight incumbent or omits the migration plan")
        _fail("receiver binding does not match the preflight incumbent or omits the migration plan; activation was not authorized", EXIT_RECONCILIATION)
    if automatic and migration["required"]:
        if not _migration_is_covered(migration, expectation):
            _mark_reconciliation(workspace, manifest, "receiver binding requires a migration outside the exact reviewed candidate expectation")
            _fail("receiver binding requires a migration outside the exact candidate expectation; activation was not authorized", EXIT_RECONCILIATION)
        try:
            migration_backup = _run_migration_backup(config, target_sha=candidate["targetSha"], operation_id=operation_id, database_observation_sha256=binding_result["databaseObservationSha256"], runner=runner)
        except (DeployProdError, OSError, ValueError, KeyError) as error:
            _mark_reconciliation(workspace, manifest, "migration backup was not verified; activation remains unauthorized")
            _fail(f"migration backup was not verified; activation was not authorized: {error}", EXIT_RECONCILIATION, "migration-backup-unverified")
        _require(migration.get("database_identity_sha256") == binding_result["databaseIdentitySha256"], "migration binding database identity changed before backup authorization", EXIT_RECONCILIATION)
        automatic_backup_proof = {
            "contract": "clashcookies.automatic-migration-backup-proof",
            "version": 1,
            "target_sha": candidate["targetSha"],
            "operation_id": operation_id,
            "preparation_metadata_sha256": candidate["preparationMetadataSha256"],
            "candidate_inventory_sha256": migration.get("candidate_inventory_sha256"),
            "candidate_schema_sha256": migration.get("candidate_schema_sha256"),
            "database_identity_sha256": binding_result["databaseIdentitySha256"],
            "database_observation_sha256": binding_result["databaseObservationSha256"],
            "invocation_id": migration_backup["invocationId"],
            "receipt_id": migration_backup["receiptId"],
            "backup_id": migration_backup["backupId"],
            "backup_sha256": migration_backup["backupSha256"],
            "bytes": int(migration_backup["bytes"]),
            "created_at": migration_backup["startedAt"],
            "completed_at": migration_backup["finishedAt"],
            "verified_at": migration_backup["verifiedAt"],
            "daily_object_key": migration_backup["dailyObjectKey"],
        }
        binding["automaticMigrationBackup"] = automatic_backup_proof
        binding_digest = activation.activation_binding_digest(binding)
        candidate["bindingDigest"] = binding_digest
        _write_json(workspace / "activation-binding.json", binding)
        manifest.update({"activationBindingSha256": binding_digest, "automaticMigrationBackup": {"receiptId": migration_backup["receiptId"], "backupId": migration_backup["backupId"], "backupSha256": migration_backup["backupSha256"], "databaseIdentitySha256": migration_backup["databaseObservationSha256"]}})
        manifest["releaseConfirmation"] = {"status": "AUTOMATIC_MIGRATION_BACKUP_VERIFIED", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "activationBindingSha256": binding_digest, "databaseIdentitySha256": migration.get("database_identity_sha256"), "backup": migration_backup, "confirmedAt": _now_stamp()}
        _write_manifest(workspace, manifest)
    elif automatic and expectation["expected"]:
        # The candidate inventory and the receiver's prepared binding are two
        # independently sourced views of the schema transition. A receiver
        # claiming no migration cannot waive the backup gate for a candidate
        # that introduced one: this may be stale or contradictory evidence.
        _mark_reconciliation(workspace, manifest, "receiver binding contradicts the candidate migration expectation")
        _fail("receiver binding says no migration is required for a migration-bearing candidate; activation was not authorized", EXIT_RECONCILIATION)
    if not _migration_is_covered(migration, expectation):
        timings.stop()
        approve("\nUNEXPECTED DATABASE MIGRATION: the receiver binding requires a migration that your release confirmation did not cover. Review the binding above and your backup evidence. Approve this migration and continue to activation? [y/N] ", "owner declined an unexpected database migration after preparation")
        manifest["unexpectedMigrationConfirmation"] = {"status": "OWNER_CONFIRMED", "activationBindingSha256": binding_digest, "confirmedAt": _now_stamp()}
        _write_manifest(workspace, manifest)
    timings.start("dispatch")
    try:
        _assert_release_current_with_retries(config, candidate, dev_validation, runner)
        _inspect_schema_compatibility(config, expectation, runner, database_observation_sha256=binding_result["databaseObservationSha256"])
    except (DeployProdError, OSError, ValueError, KeyError) as error:
        _mark_reconciliation(workspace, manifest, f"release changed or validation failed before activation: {error}")
        _fail(f"activation was not authorized or dispatched; reconcile the prepared operation: {error}", EXIT_RECONCILIATION)
    try:
        activation_envelope = _prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, runner=runner)
    except Exception as error:
        _mark_reconciliation(workspace, manifest, "activation authorization signing did not complete")
        _fail(f"activation authorization requires reconciliation: {type(error).__name__}", EXIT_RECONCILIATION)
    request = _build_request(config, candidate, delivery_envelope, activation_envelope, operation_id, retry_key, binding)
    request_path = workspace / "activation-request.json"
    _write_json(request_path, request)
    _validate_activation_request_binding(request, candidate, operation_id, retry_key, binding, delivery_envelope=_read_canonical_json(delivery_envelope, "delivery authorization"), activation_envelope=_read_canonical_json(activation_envelope, "activation authorization"), config=config)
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
        dispatch = _dispatch_workflow(config, operation_id, candidate["targetSha"], runner, receipt_path=workspace / "activation-dispatch-receipt.json", on_identified=lambda: timings.start("activation"))
    except DeployProdError:
        _mark_reconciliation(workspace, manifest, "activation dispatch did not produce a verified terminal result")
        _warn_production_may_be_unavailable(workspace, operation_id)
        raise
    _write_json(workspace / "activation-dispatch-receipt.json", dispatch)
    manifest.update({"phase": "activation-dispatched", "dispatch": dispatch})
    _write_manifest(workspace, manifest)
    timings.start("finalVerification")
    try:
        verification = _verify_final_with_retries(config, candidate, operation_id, dispatch, runner)
    except Exception as error:
        # DeployProdError text is sanitized at its source; anything else is not.
        detail = str(error) if isinstance(error, DeployProdError) else type(error).__name__
        _mark_reconciliation(workspace, manifest, f"final receiver verification did not complete: {detail}")
        _warn_production_may_be_unavailable(workspace, operation_id)
        _fail(f"final receiver verification requires reconciliation: {detail}", EXIT_RECONCILIATION)
    _write_json(workspace / "verification-evidence.json", verification)
    manifest.update({"phase": "verified", "verification": "verification-evidence.json"})
    _write_manifest(workspace, manifest)
    try:
        _release_release_slot(config, operation_id, runner)
    except DeployProdError:
        _fail(f"{candidate['targetSha']} is deployed and verified, but the receiver release marker for {operation_id} could not be removed; clear it with --clear-in-flight", EXIT_RECONCILIATION)
    print(f"Verified deployment result for {candidate['targetSha']} (operation {operation_id}).")
    return EXIT_OK


def deploy(config: DeployConfig, *, runner: Runner = _run, input_fn: Callable[[str], str] = input, promoted_sha: str | None = None) -> int:
    blockers = _validate_config(config)
    if blockers:
        _fail("configuration refused: " + "; ".join(blockers))
    workspace_root = config.custody_path("workspace")
    _require(workspace_root is not None, "owner-local custody is incomplete")
    workspace_root.mkdir(parents=True, exist_ok=True)
    with _local_orchestration_lock(workspace_root):
        try:
            use_shared_transport = promoted_sha is not None and config.transport.get("ssh_connection_reuse") is True
            with _automatic_ssh_transport(config, enabled=use_shared_transport):
                if promoted_sha is not None:
                    _prepare_automatic_custody(config, runner)
                return _deploy_locked(config, runner=runner, input_fn=input_fn, promoted_sha=promoted_sha)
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
        _manifest_mutation_started(manifest)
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
    parser.add_argument("--clear-in-flight")
    parser.add_argument("--automatic", action="store_true", help="unattended release for the main promotion workflow")
    args = parser.parse_args(argv)
    try:
        repository_root = _absolute(args.repository_root, "repository root").resolve()
        if args.automatic:
            _require(not (args.config or args.status or args.resolve_operation or args.resolution_evidence or args.clear_in_flight), "--automatic takes no other operation or configuration")
            root = _absolute(os.environ.get(AUTOMATIC_ROOT_ENV), AUTOMATIC_ROOT_ENV)
            config = load_config(build_automatic_config(os.environ, root, repository_root), repository_root)
            # An unattended run must never wait for, or assume, an answer.
            return deploy(config, input_fn=lambda _prompt: "", promoted_sha=os.environ.get("GITHUB_SHA", ""))
        config = load_config(_absolute(args.config, "--config") if args.config else default_config_path(), repository_root)
        if args.status:
            return status(config)
        if args.clear_in_flight:
            _require(args.resolution_evidence and not args.resolve_operation, "--clear-in-flight requires --resolution-evidence alone")
            return clear_in_flight(config, args.clear_in_flight, _absolute(args.resolution_evidence, "--resolution-evidence"))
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
        releasing = not (args.status or args.resolve_operation or args.clear_in_flight)
        if releasing and code != EXIT_DECLINED and not getattr(error, "reported", False):
            _print_failure_report(getattr(error, "reason", None) or "setup-failed", "unknown", "unknown", "none")
        print(f"[deploy-prod] blocked: {error}", file=sys.stderr)
        return code


if __name__ == "__main__":
    raise SystemExit(main())
