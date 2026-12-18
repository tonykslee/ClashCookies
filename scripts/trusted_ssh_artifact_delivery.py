#!/usr/bin/env python3
"""Bounded, repository-only SSH artifact delivery and receiving boundary.

This module is intentionally a delivery primitive, not a deployment wrapper.
It never activates a runtime, consumes deployment authorization, or decides
production eligibility.  The sender uses standard OpenSSH with an explicit
private known_hosts file and identity.  The receiver accepts a small framed
stream, validates it into a private workspace, and publishes one immutable
identity directory without replacement.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
import errno
import hashlib
import importlib.util
import json
import os
import posixpath
from pathlib import Path, PurePosixPath
import queue
import re
import secrets
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from typing import BinaryIO, Iterator, Any, Callable
from zipfile import ZipFile, BadZipFile

import runtime_artifact_provenance as provenance
import durable_artifact_retention as retention


DELIVERY_CONTRACT = "clashcookies.trusted-ssh-artifact-delivery"
DELIVERY_VERSION = 1
FRAME_MAGIC = b"CCSSH-ARTIFACT-1\n"
MAX_HEADER_BYTES = 256 * 1024
MAX_FILE_COUNT = 8
MAX_FILE_BYTES = provenance.MAX_BUNDLE_BYTES
MAX_SERVICE_ZIP_BYTES = provenance.MAX_ARTIFACT_BYTES
MAX_BUNDLE_BYTES = provenance.MAX_BUNDLE_BYTES
MAX_VERIFICATION_CONTEXT_BYTES = provenance.MAX_BUNDLE_BYTES
MAX_AGGREGATE_BYTES = MAX_SERVICE_ZIP_BYTES + provenance.MAX_BUNDLE_BYTES + provenance.MAX_AUTHORIZATION_RECORD_BYTES + MAX_VERIFICATION_CONTEXT_BYTES
MAX_RECEIVING_SECONDS = 180
MAX_SSH_OUTPUT_BYTES = 64 * 1024
MAX_CHECKSUM_BYTES = 512
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_SIDECAR_BYTES = MAX_CHECKSUM_BYTES + MAX_MANIFEST_BYTES
MAX_REPLAY_RECORD_BYTES = provenance.MAX_ARTIFACT_JSON_BYTES
MAX_CANDIDATE_CONTEXT_COPIES = 2
MAX_REPLAY_JOURNAL_COPIES = 2
MAX_REPLAY_JOURNAL_INODES = 3  # lock, durable entry, and one atomic-replace temporary
# This is a fixed framing/snapshot overhead bound for low-level callers.
# Production admission adds the exact authenticated extraction allocation after
# archive validation instead of reserving a global validator expansion maximum.
MAX_FRAME_WORKSPACE_BYTES = MAX_AGGREGATE_BYTES + MAX_SIDECAR_BYTES + MAX_HEADER_BYTES
DEFAULT_DATABASE_HEADROOM_BYTES = 512 * 1024 * 1024
DEFAULT_HOST_HEADROOM_BYTES = 256 * 1024 * 1024
DEFAULT_INCREMENTAL_PRESERVATION_BYTES = 0
RECEIVER_AUTHORIZATION_POLICY_ENV = "CC_RECEIVER_AUTHORIZATION_POLICY"
RECEIVER_EXPECTATION_ROOT_ENV = "CC_RECEIVER_EXPECTATION_ROOT"
RECEIVER_CONFIG_ENV = {
    "repository_root": "CC_RECEIVER_REPOSITORY_ROOT",
    "receiving_root": "CC_RECEIVER_RECEIVING_ROOT",
    "publication_root": "CC_RECEIVER_PUBLICATION_ROOT",
    "expected_identity": "CC_RECEIVER_EXPECTED_IDENTITY",
    "trusted_root": "CC_RECEIVER_TRUSTED_ROOT",
    "offline_expectation": "CC_RECEIVER_OFFLINE_EXPECTATION",
    "attestation_cli": "CC_RECEIVER_ATTESTATION_CLI",
}
ALLOWED_FILES = {"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json"}
OPERATION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


class DeliveryError(RuntimeError):
    """Raised for transport, boundary, content, or publication failure."""


@dataclass(frozen=True)
class DeliveryLimits:
    max_service_zip_bytes: int = MAX_SERVICE_ZIP_BYTES
    max_bundle_bytes: int = provenance.MAX_BUNDLE_BYTES
    max_authorization_bytes: int = provenance.MAX_AUTHORIZATION_RECORD_BYTES
    max_file_count: int = MAX_FILE_COUNT
    max_aggregate_bytes: int = MAX_AGGREGATE_BYTES
    max_elapsed_seconds: int = MAX_RECEIVING_SECONDS
    max_subprocess_output_bytes: int = MAX_SSH_OUTPUT_BYTES
    # This is a strict fallback workspace cap for low-level callers. Production
    # admission replaces it with an artifact-specific plan before bytes arrive.
    max_temporary_bytes: int = MAX_FRAME_WORKSPACE_BYTES
    database_headroom_bytes: int = DEFAULT_DATABASE_HEADROOM_BYTES
    host_headroom_bytes: int = DEFAULT_HOST_HEADROOM_BYTES
    incremental_preservation_bytes: int = DEFAULT_INCREMENTAL_PRESERVATION_BYTES


@dataclass(frozen=True)
class DeliveryStoragePlan:
    temporary_bytes: int
    persistent_bytes: int
    incremental_preservation_bytes: int = 0
    temporary_inodes: int = retention.DEFAULT_TEMP_INODES
    persistent_inodes: int = retention.DEFAULT_PERSISTENT_INODES


@dataclass(frozen=True)
class SshDeliveryEndpoint:
    host: str
    user: str
    known_hosts: Path
    identity_file: Path
    destination: str
    remote_repository_root: str = ""
    remote_receiving_root: str = ""
    remote_publication_root: str = ""
    remote_expected_identity: str = ""
    remote_trusted_root: str = ""
    remote_offline_expectation: str = ""
    remote_attestation_cli: str = ""
    remote_authorization_policy: str = ""
    port: int = 22
    connect_timeout_seconds: int = 10
    execution_timeout_seconds: int = MAX_RECEIVING_SECONDS
    ssh_executable: str = "ssh"


@dataclass(frozen=True)
class DeliveryResult:
    status: str
    publication: str
    identity_sha256: str
    artifact_service_zip_sha256: str
    artifact_service_zip_bytes: int
    archive_sha256: str
    archive_bytes: int
    offline_attestation: bool
    authorization_reserved: bool


@dataclass(frozen=True)
class DevelopmentDeliveryIdentity:
    """Exact non-authoritative development artifact identity from intake."""

    repository: str
    repository_id: int
    repository_owner_id: int
    source_ref: str
    source_sha: str
    event: str
    producer_workflow: str
    producer_revision: str
    signer_workflow: str
    signer_revision: str
    run_id: int
    run_attempt: int
    artifact_id: int
    artifact_name: str
    artifact_class: str
    artifact_service_zip_sha256: str
    artifact_service_zip_bytes: int
    archive_name: str
    archive_sha256: str
    archive_bytes: int
    platform: str
    image: str
    image_digest: str
    authorization_context: str


def _fail(message: str) -> None:
    raise DeliveryError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _load_validator() -> Any:
    path = Path(__file__).with_name("validate-runtime-artifact.py")
    spec = importlib.util.spec_from_file_location("validate_runtime_artifact_delivery", path)
    if spec is None or spec.loader is None:
        _fail("hardened runtime-artifact validator cannot be loaded")
    module = importlib.util.module_from_spec(spec)
    # The validator declares dataclasses whose decorator resolves the module
    # through sys.modules while the module is executing.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _validate_delivery_identity(identity: Any) -> None:
    _require(isinstance(identity, (provenance.TrustedReleaseIdentity, DevelopmentDeliveryIdentity)), "delivery identity has an unsupported type")
    if isinstance(identity, provenance.TrustedReleaseIdentity):
        provenance.validate_trusted_release_identity(identity)
        return
    _require(identity.artifact_class == provenance.DEVELOPMENT_ARTIFACT_CLASS, "development delivery identity has an unsupported artifact class")
    _require(provenance.GIT_SHA_RE.fullmatch(identity.source_sha) and provenance.GIT_SHA_RE.fullmatch(identity.producer_revision) and provenance.GIT_SHA_RE.fullmatch(identity.signer_revision), "development identity revision is malformed")
    _require(provenance.SHA256_RE.fullmatch(identity.artifact_service_zip_sha256) and provenance.SHA256_RE.fullmatch(identity.archive_sha256), "development identity digest is malformed")
    _require(identity.repository != "" and identity.source_ref != "" and identity.archive_name != "", "development identity is incomplete")
    _require(identity.artifact_service_zip_bytes > 0 and identity.archive_bytes > 0, "development identity byte counts are invalid")


def _identity_payload(identity: Any) -> dict[str, Any]:
    _validate_delivery_identity(identity)
    return asdict(identity)


def identity_from_json(value: Any) -> Any:
    _require(isinstance(value, dict), "trusted release identity must be an object")
    fields = set(provenance.TrustedReleaseIdentity.__dataclass_fields__)
    _require(set(value) == fields, "trusted release identity has missing or unexpected fields")
    try:
        identity_class = DevelopmentDeliveryIdentity if value.get("artifact_class") == provenance.DEVELOPMENT_ARTIFACT_CLASS else provenance.TrustedReleaseIdentity
        identity = identity_class(**value)
    except (TypeError, ValueError) as error:
        _fail(f"trusted release identity is malformed: {error}")
    _validate_delivery_identity(identity)
    return identity


def _identity_digest(identity: Any) -> str:
    return hashlib.sha256(provenance._canonical_json(_identity_payload(identity))).hexdigest()


def _assert_external_directory(path: Path, repository_root: Path, label: str) -> None:
    _require(path.is_absolute() and repository_root.is_absolute(), f"{label} paths must be absolute")
    provenance._require_external_path(path, repository_root, label)
    _assert_safe_ancestors(path, label)
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a real directory")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid(), f"{label} is not owner-controlled")
        _require(stat.S_IMODE(metadata.st_mode) & 0o077 == 0, f"{label} is not private")


def _assert_safe_ancestors(path: Path, label: str) -> None:
    current = path if path.is_dir() else path.parent
    for ancestor in (current, *current.parents):
        try:
            metadata = os.lstat(ancestor)
        except OSError as error:
            _fail(f"{label} ancestor is unavailable: {error}")
        _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} ancestor is not a real directory")


def _assert_non_overlapping(paths: list[tuple[Path, str]]) -> None:
    absolute = [(Path(os.path.abspath(os.path.normpath(path))), label) for path, label in paths]
    for index, (left, left_label) in enumerate(absolute):
        for right, right_label in absolute[index + 1:]:
            try:
                left.relative_to(right)
                overlap = True
            except ValueError:
                try:
                    right.relative_to(left)
                    overlap = True
                except ValueError:
                    overlap = False
            _require(not overlap, f"{left_label} and {right_label} overlap")


def _attempt_bytes(root: Path, maximum: int) -> int:
    total = 0
    for path in root.rglob("*"):
        metadata = os.lstat(path)
        if stat.S_ISLNK(metadata.st_mode):
            target = os.readlink(path)
            _require(not os.path.isabs(target), "receiving attempt contains an absolute symlink")
            target_path = Path(os.path.normpath(os.path.join(str(path.parent), target)))
            _require(target_path == root or root in target_path.parents, "receiving attempt symlink escapes its workspace")
            total += len(os.fsencode(target))
            _require(total <= maximum, "receiving temporary storage exceeds the limit")
            continue
        if stat.S_ISREG(metadata.st_mode):
            total += metadata.st_size
            _require(total <= maximum, "receiving temporary storage exceeds the limit")
        else:
            _require(stat.S_ISDIR(metadata.st_mode), "receiving attempt contains a special file")
    return total


def _assert_private_input(path: Path, repository_root: Path, label: str, maximum: int) -> None:
    provenance._require_external_path(path, repository_root, label)
    _assert_safe_ancestors(path, label)
    try:
        metadata = os.lstat(path)
        parent = os.lstat(path.parent)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a regular non-symlink file")
    _require(metadata.st_size <= maximum, f"{label} exceeds the size limit")
    _require(stat.S_ISDIR(parent.st_mode) and not stat.S_ISLNK(parent.st_mode), f"{label} parent must be a real directory")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid() and parent.st_uid == os.geteuid(), f"{label} is not owner-controlled")
        _require(stat.S_IMODE(metadata.st_mode) & 0o077 == 0 and stat.S_IMODE(parent.st_mode) & 0o077 == 0, f"{label} is not private")


@contextmanager
def _receiver_lock(root: Path, timeout_seconds: int = 5) -> Iterator[None]:
    """Serialize bounded receiving activity without deleting the lock file."""
    lock_path = root / ".receiver.lock"
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(lock_path, flags, 0o600)
    except OSError as error:
        _fail(f"receiver activity lock failed: {error}")
    try:
        try:
            metadata = os.fstat(descriptor)
            _require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1, "receiver lock must be a single regular file")
            if os.name == "posix":
                import fcntl
                _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, "receiver lock ownership or permissions are unsafe")
                deadline = time.monotonic() + timeout_seconds
                while True:
                    try:
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            _fail("receiver activity lock acquisition deadline exceeded")
                        time.sleep(0.01)
        except OSError as error:
            _fail(f"receiver activity lock failed: {error}")
        try:
            yield
        finally:
            if os.name == "posix":
                import fcntl
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_UN)
                except OSError:
                    pass
    finally:
        try:
            os.close(descriptor)
        except OSError:
            pass


def _bounded_copy(source: Path, destination: Path, maximum: int, label: str) -> tuple[str, int]:
    """Copy a regular input through a private descriptor-backed snapshot."""
    descriptor, size = provenance._open_nofollow_regular(source, maximum, label)
    digest = hashlib.sha256()
    try:
        with destination.open("xb") as output:
            if hasattr(os, "fchmod"):
                os.fchmod(output.fileno(), 0o600)
            remaining = size
            while remaining:
                chunk = os.read(descriptor, min(1024 * 1024, remaining))
                _require(chunk, f"{label} changed while snapshotting")
                output.write(chunk)
                digest.update(chunk)
                remaining -= len(chunk)
            _require(os.fstat(descriptor).st_size == size, f"{label} changed during snapshot")
            output.flush()
            os.fsync(output.fileno())
    except OSError as error:
        destination.unlink(missing_ok=True)
        _fail(f"{label} snapshot failed: {error}")
    finally:
        os.close(descriptor)
    return digest.hexdigest(), size


def _validate_endpoint(endpoint: SshDeliveryEndpoint, repository_root: Path) -> None:
    _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}", endpoint.host or "") is not None, "SSH host is malformed")
    _require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}", endpoint.user or "") is not None, "SSH user is malformed")
    _require(all(ord(ch) >= 0x20 and ch not in "\r\n\x7f" for ch in endpoint.host + endpoint.user), "SSH host or user contains control characters")
    _require(1 <= endpoint.port <= 65535, "SSH port is out of range")
    _require(1 <= endpoint.connect_timeout_seconds <= 60, "SSH connect timeout is out of bounds")
    _require(1 <= endpoint.execution_timeout_seconds <= MAX_RECEIVING_SECONDS, "SSH execution timeout is out of bounds")
    _require(isinstance(endpoint.ssh_executable, str) and endpoint.ssh_executable != "", "SSH executable is required")
    if Path(endpoint.ssh_executable).is_absolute():
        _assert_private_input(Path(endpoint.ssh_executable), repository_root, "OpenSSH executable", 16 * 1024 * 1024)
    else:
        _require(re.fullmatch(r"[A-Za-z0-9_.-]+", endpoint.ssh_executable) is not None, "SSH executable name is malformed")
    _assert_private_input(endpoint.known_hosts, repository_root, "trusted known_hosts", 1024 * 1024)
    _assert_private_input(endpoint.identity_file, repository_root, "disposable SSH identity", 1024 * 1024)
    def strict_remote_path(value: str, label: str) -> None:
        _require(isinstance(value, str) and re.fullmatch(r"/[A-Za-z0-9_./:-]*", value) is not None, f"{label} must be an explicit normalized absolute path")
        remote_path = PurePosixPath(value)
        _require(posixpath.normpath(value) == value and remote_path.is_absolute() and ".." not in remote_path.parts, f"{label} must be an explicit normalized absolute path")

    strict_remote_path(endpoint.destination, "SSH destination")
    for value, label in ((endpoint.remote_repository_root, "remote repository root"), (endpoint.remote_receiving_root, "remote receiving root"), (endpoint.remote_publication_root, "remote publication root"), (endpoint.remote_expected_identity, "remote expected identity"), (endpoint.remote_trusted_root, "remote trusted root"), (endpoint.remote_offline_expectation, "remote offline expectation"), (endpoint.remote_attestation_cli, "remote attestation verifier")):
        strict_remote_path(value, label)
    if endpoint.remote_authorization_policy:
        strict_remote_path(endpoint.remote_authorization_policy, "remote authorization policy")
    _require(endpoint.destination == endpoint.remote_publication_root, "SSH destination does not match the explicit receiver publication directory")


def _sha256_path(path: Path, expected_size: int) -> str:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            size += len(chunk)
            _require(size <= expected_size, f"file changed while hashing: {path.name}")
            digest.update(chunk)
    _require(size == expected_size, f"file size changed while hashing: {path.name}")
    return digest.hexdigest()


def _write_frame(stream: BinaryIO, header: bytes, files: list[tuple[str, Path, int]]) -> None:
    _require(len(header) <= MAX_HEADER_BYTES, "delivery frame header exceeds the limit")
    try:
        descriptors = {item["name"]: item for item in json.loads(header.decode("utf-8"))["files"]}
    except (UnicodeDecodeError, KeyError, TypeError, json.JSONDecodeError) as error:
        _fail(f"delivery frame header cannot be checked before transfer: {error}")
    stream.write(FRAME_MAGIC)
    stream.write(len(header).to_bytes(4, "big"))
    stream.write(header)
    for name, path, size in files:
        sent = 0
        digest = hashlib.sha256()
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                sent += len(chunk)
                _require(sent <= size, f"file changed during SSH transfer: {path.name}")
                digest.update(chunk)
                stream.write(chunk)
        _require(sent == size, f"file truncated during SSH transfer: {path.name}")
        _require(digest.hexdigest() == descriptors[name]["sha256"], f"file changed during SSH transfer: {name}")
    stream.flush()


@contextmanager
def _receiver_deadline(seconds: int) -> Iterator[float]:
    deadline = time.monotonic() + seconds
    old_handler = None
    old_timer = (0.0, 0.0)
    enabled = os.name == "posix" and threading.current_thread() is threading.main_thread() and hasattr(signal, "setitimer")
    if enabled:
        def timeout_handler(_signum: int, _frame: Any) -> None:
            _fail("receiver elapsed-time deadline exceeded")
        old_handler = signal.signal(signal.SIGALRM, timeout_handler)
        old_timer = signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield deadline
    finally:
        if enabled:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, old_handler)
            if old_timer[0] > 0:
                signal.setitimer(signal.ITIMER_REAL, old_timer[0], old_timer[1])


def _read_exact(stream: BinaryIO, size: int, deadline: float | None = None) -> bytes:
    chunks: list[bytes] = []
    remaining = size
    while remaining:
        if deadline is not None:
            remaining_time = deadline - time.monotonic()
            _require(remaining_time > 0, "delivery stream read deadline exceeded")
            try:
                fileno = stream.fileno()
            except (AttributeError, OSError):
                fileno = None
            if fileno is not None:
                readable, _, _ = select.select([fileno], [], [], remaining_time)
                _require(readable, "delivery stream read deadline exceeded")
        chunk = stream.read(remaining)
        if not chunk:
            _fail("delivery stream ended before the bounded frame completed")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _read_optional_byte(stream: BinaryIO, deadline: float | None = None) -> bytes:
    if deadline is not None:
        remaining_time = deadline - time.monotonic()
        _require(remaining_time > 0, "delivery stream end-of-frame deadline exceeded")
        try:
            fileno = stream.fileno()
        except (AttributeError, OSError):
            fileno = None
        if fileno is not None:
            readable, _, _ = select.select([fileno], [], [], remaining_time)
            _require(readable, "delivery stream end-of-frame deadline exceeded")
    return stream.read(1)


def _validate_frame_header(header: Any, limits: DeliveryLimits) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    _require(isinstance(header, dict), "delivery frame header must be an object")
    _require(set(header) == {"contract", "version", "destination", "identity", "identitySha256", "files"}, "delivery frame header has unexpected fields")
    _require(header["contract"] == DELIVERY_CONTRACT and header["version"] == DELIVERY_VERSION, "delivery frame contract is unsupported")
    _require(isinstance(header["destination"], str) and header["destination"] != "" and "\x00" not in header["destination"], "delivery destination is malformed")
    identity = identity_from_json(header["identity"])
    _require(header["identitySha256"] == _identity_digest(identity), "delivery identity digest mismatch")
    files = header["files"]
    _require(isinstance(files, list) and 0 < len(files) <= limits.max_file_count, "delivery file count is out of bounds")
    names: set[str] = set()
    aggregate = 0
    for item in files:
        _require(isinstance(item, dict) and set(item) == {"name", "bytes", "sha256"}, "delivery file descriptor is malformed")
        name = item["name"]
        _require(name in ALLOWED_FILES and name not in names, "delivery file name is not allowed or is duplicated")
        _require(isinstance(item["bytes"], int) and item["bytes"] > 0, "delivery file size is malformed")
        maximum = limits.max_service_zip_bytes if name == "artifact-service.zip" else limits.max_bundle_bytes if name in {"attestation-bundle.json", "independent-verification-context.json"} else limits.max_authorization_bytes
        _require(item["bytes"] <= maximum, f"delivery file {name} exceeds its limit")
        _require(isinstance(item["sha256"], str) and provenance.SHA256_RE.fullmatch(item["sha256"]), f"delivery file {name} digest is malformed")
        names.add(name)
        aggregate += item["bytes"]
    _require("artifact-service.zip" in names, "delivery frame does not contain the original artifact-service ZIP")
    _require(aggregate <= limits.max_aggregate_bytes, "delivery aggregate bytes exceed the limit")
    return _identity_payload(identity), files


def _read_frame(
    stream: BinaryIO,
    attempt_root: Path,
    limits: DeliveryLimits,
    deadline: float | None = None,
    *,
    expected_identity: Any | None = None,
    before_copy: Callable[[int], None] | None = None,
) -> tuple[dict[str, Any], dict[str, Path], str]:
    _require(_read_exact(stream, len(FRAME_MAGIC), deadline) == FRAME_MAGIC, "delivery frame magic is invalid")
    header_size = int.from_bytes(_read_exact(stream, 4, deadline), "big")
    _require(0 < header_size <= MAX_HEADER_BYTES, "delivery frame header size is out of bounds")
    try:
        header = json.loads(_read_exact(stream, header_size, deadline).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"delivery frame header is malformed: {error}")
    identity_payload, descriptors = _validate_frame_header(header, limits)
    if expected_identity is not None:
        _require(identity_from_json(header["identity"]) == expected_identity, "delivery frame identity does not match the independently expected identity")
        service_descriptor = next(item for item in descriptors if item["name"] == "artifact-service.zip")
        _require(service_descriptor["bytes"] == expected_identity.artifact_service_zip_bytes, "delivery artifact-service ZIP size does not match the independently expected identity")
    if before_copy is not None:
        before_copy(sum(item["bytes"] for item in descriptors))
    files: dict[str, Path] = {}
    for item in descriptors:
        name = item["name"]
        destination = attempt_root / f"{secrets.token_hex(8)}-{name}"
        digest = hashlib.sha256()
        remaining = item["bytes"]
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        descriptor = os.open(destination, flags, 0o600)
        with os.fdopen(descriptor, "wb", closefd=True) as output:
            while remaining:
                chunk = _read_exact(stream, min(1024 * 1024, remaining), deadline)
                output.write(chunk)
                digest.update(chunk)
                remaining -= len(chunk)
            output.flush()
            os.fsync(output.fileno())
        _require(digest.hexdigest() == item["sha256"], f"delivery file {name} digest mismatch")
        files[name] = destination
        _attempt_bytes(attempt_root, limits.max_temporary_bytes)
    # The sender must close its input after exactly the declared frame.  This
    # rejects appended frames, padding, and unexpected control data.
    _require(_read_optional_byte(stream, deadline) == b"", "delivery frame contains trailing data")
    return identity_payload, files, header["destination"]


def _load_identity_file(path: Path, repository_root: Path) -> Any:
    _assert_private_input(path, repository_root, "independently expected release identity", 128 * 1024)
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"independently expected release identity is malformed: {error}")
    return identity_from_json(value)


def _extract_original_entries(snapshot: provenance.ZipSnapshot, identity: Any, output_root: Path) -> tuple[Path, Path, Path]:
    """Extract only the named archive and its two validator sidecars."""
    names = {identity.archive_name, f"{identity.archive_name}.sha256", f"{identity.archive_name}.manifest.json"}
    outputs: dict[str, Path] = {}
    try:
        provenance._preflight_zip_snapshot(snapshot)
        duplicate = os.dup(snapshot.fd)
        os.lseek(duplicate, 0, os.SEEK_SET)
        with os.fdopen(duplicate, "rb", closefd=True) as stream, ZipFile(stream) as archive:
            infos = {info.filename: info for info in archive.infolist()}
            _require(set(names).issubset(infos), "artifact-service ZIP is missing required attestation/manifest evidence")
            for name in names:
                info = infos[name]
                _require(not info.is_dir() and ".." not in name.split("/") and not name.startswith("/"), "required ZIP entry is unsafe")
                maximum = identity.archive_bytes if name == identity.archive_name else MAX_CHECKSUM_BYTES if name.endswith(".sha256") else MAX_MANIFEST_BYTES
                _require(info.file_size <= maximum, f"required ZIP entry {name} exceeds its limit")
                destination = output_root / name
                with archive.open(info, "r") as source, destination.open("xb") as target:
                    remaining = info.file_size
                    digest = hashlib.sha256()
                    while remaining:
                        chunk = source.read(min(1024 * 1024, remaining))
                        _require(chunk, f"required ZIP entry {name} was truncated")
                        target.write(chunk)
                        digest.update(chunk)
                        remaining -= len(chunk)
                    target.flush()
                    os.fsync(target.fileno())
                outputs[name] = destination
    except BadZipFile as error:
        _fail(f"artifact-service ZIP is malformed: {error}")
    return outputs[identity.archive_name], outputs[f"{identity.archive_name}.sha256"], outputs[f"{identity.archive_name}.manifest.json"]


def _validate_inner_archive(
    archive: Path,
    checksum: Path,
    manifest: Path,
    identity: Any,
    staging: Path,
    expected_context: dict[str, Any] | None = None,
    snapshot_root: Path | None = None,
    storage_admission: Callable[[dict[str, int]], None] | None = None,
) -> dict[str, int]:
    validator = _load_validator()
    limits = validator.Limits()
    snapshot = validator.snapshot_source(archive, limits, workspace_root=snapshot_root)
    try:
        _require(snapshot.digest == identity.archive_sha256 and snapshot.size == identity.archive_bytes, "inner archive identity does not match independently expected bytes")
        validator.validate_checksum(archive, checksum, snapshot.digest)
        validator.preflight_metadata(snapshot, limits)
        entries, metadata_files, file_hashes = validator.collect_entries(snapshot, limits)
        embedded = validator.read_json_bytes(metadata_files["runtime-artifact-manifest.json"], "embedded manifest")
        external = validator.read_sidecar_json(manifest, limits, "published manifest")
        context = expected_context or {}
        expected = validator.make_manifest_expectation(
            expected_sha=identity.source_sha,
            expected_platform=identity.platform,
            expected_repository=identity.repository,
            expected_repository_id=str(identity.repository_id),
            expected_repository_owner_id=str(identity.repository_owner_id),
            expected_workflow=context.get("workflow_name"),
            expected_run_id=str(context.get("run_id", identity.run_id)),
            expected_run_attempt=str(context.get("run_attempt", identity.run_attempt)),
            expected_event=context.get("event", identity.event),
            expected_source_ref=context.get("source_ref", identity.source_ref),
            expected_artifact_class=identity.artifact_class,
            expected_signer_workflow=identity.signer_workflow,
            expected_signer_revision=identity.signer_revision,
            expected_base_image=identity.image,
            expected_base_image_digest=identity.image_digest,
        )
        validator.validate_manifest(embedded, archive.name, snapshot.size, snapshot.digest, expected, embedded=True)
        validator.validate_manifest(external, archive.name, snapshot.size, snapshot.digest, expected, embedded=False)
        validator.compare_manifests(embedded, external)
        _require(validator.archive_input_hashes(metadata_files, entries) == external["inputs"], "packaged input hashes or migration inventory do not match manifest")
        if hasattr(validator, "extracted_footprint_bytes"):
            footprint = validator.extracted_footprint_bytes(entries)
            _require(external["measurements"]["extractedFootprintBytes"] == footprint, "manifest extracted footprint does not match archive")
            measurement = {
                "extracted_footprint_bytes": footprint,
                "extracted_allocation_bytes": validator.extracted_allocation_bytes(entries),
                "entries": len(entries),
            }
        else:
            measurement = {"extracted_footprint_bytes": 0, "extracted_allocation_bytes": 0, "entries": len(entries)}
        if storage_admission is not None:
            storage_admission(measurement)
        validator.extract_archive(snapshot, entries, file_hashes, staging, limits, snapshot.digest)
    finally:
        validator.cleanup_snapshot(snapshot)
    return measurement


def _validate_provenance_binding(identity: Any, expectation: dict[str, Any], verified: Any) -> None:
    """Bind the independent delivery identity, verifier expectation, and receipt as one tuple."""
    try:
        provenance.validate_expectation_identity_binding(identity, expectation)
    except provenance.ProvenanceError as error:
        _fail(str(error))
    _require(isinstance(verified, provenance.AuthenticatedProvenance), "official verifier result is not a typed authenticated provenance result")
    try:
        if isinstance(identity, provenance.TrustedReleaseIdentity):
            provenance.validate_authenticated_provenance_binding(verified, identity)
        else:
            for field in ("repository", "source_ref", "source_sha", "event", "signer_workflow", "signer_revision", "run_id", "run_attempt", "artifact_class", "platform", "image", "image_digest", "archive_name", "archive_sha256", "archive_bytes"):
                _require(getattr(verified, field) == getattr(identity, field), f"authenticated provenance {field} mismatch")
            _require(str(verified.repository_id) == str(identity.repository_id), "authenticated provenance repository ID mismatch")
            _require(verified.receipt.subject_digest == identity.archive_sha256, "authenticated provenance receipt digest mismatch")
            _require(verified.receipt.run_invocation_uri.endswith(f"/actions/runs/{identity.run_id}/attempts/{identity.run_attempt}"), "authenticated provenance receipt run mismatch")
    except provenance.ProvenanceError as error:
        _fail(str(error))


def _enforce_receiver_configuration(args: argparse.Namespace) -> dict[str, str]:
    """Require SSH entry arguments to use receiver-owned expectation custody."""
    def canonical_path(value: Any, label: str) -> str:
        _require(isinstance(value, str) and re.fullmatch(r"/[A-Za-z0-9_./:-]*", value) is not None, f"{label} must be an explicit normalized absolute path")
        parsed = PurePosixPath(value)
        _require(parsed.is_absolute() and posixpath.normpath(value) == value and ".." not in parsed.parts, f"{label} must be an explicit normalized absolute path")
        return value

    def is_below(path: str, root: str) -> bool:
        try:
            PurePosixPath(path).relative_to(PurePosixPath(root))
            return True
        except ValueError:
            return False

    for argument, variable in RECEIVER_CONFIG_ENV.items():
        configured = os.environ.get(variable)
        _require(isinstance(configured, str) and configured != "", f"receiver configuration {variable} is not set")
        configured = canonical_path(configured, f"receiver configuration {variable}")
        if argument in {"attestation_cli", "expected_identity", "offline_expectation"}:
            continue
        supplied = str(getattr(args, argument))
        _require(canonical_path(supplied, f"receiver argument {argument}") == configured, f"receiver argument {argument} does not match receiver-owned configuration")
    configured_cli = os.environ.get(RECEIVER_CONFIG_ENV["attestation_cli"])
    _require(os.environ.get("GH_ATTESTATION_CLI") == configured_cli, "SSH verifier executable is not the receiver-owned pinned executable")
    configured_identity = canonical_path(os.environ[RECEIVER_CONFIG_ENV["expected_identity"]], "receiver configured expected identity")
    configured_offline = canonical_path(os.environ[RECEIVER_CONFIG_ENV["offline_expectation"]], "receiver configured offline expectation")
    supplied_identity = canonical_path(str(args.expected_identity), "receiver argument expected identity")
    supplied_offline = canonical_path(str(args.offline_expectation), "receiver argument offline expectation")
    root_value = os.environ.get(RECEIVER_EXPECTATION_ROOT_ENV)
    root = canonical_path(root_value, f"receiver expectation root {RECEIVER_EXPECTATION_ROOT_ENV}") if root_value is not None else None
    fixed_identity = configured_identity == supplied_identity
    fixed_offline = configured_offline == supplied_offline
    _require(fixed_identity == fixed_offline, "receiver expectation selection mixes fixed and operation-specific paths")
    if fixed_identity:
        if root is not None:
            _require(not is_below(configured_identity, root) and not is_below(configured_offline, root), "receiver fixed expectation paths must remain outside the operation-specific root")
        return {"mode": "fixed"}
    _require(root is not None, f"receiver expectation root {RECEIVER_EXPECTATION_ROOT_ENV} is not configured")
    identity_path = supplied_identity
    offline_path = supplied_offline
    identity_relative = posixpath.relpath(identity_path, root)
    offline_relative = posixpath.relpath(offline_path, root)
    identity_parts = PurePosixPath(identity_relative).parts
    offline_parts = PurePosixPath(offline_relative).parts
    _require(len(identity_parts) == 2 and identity_parts[1] == "expected-identity.json", "receiver expected identity is outside the configured expectation root")
    _require(len(offline_parts) == 2 and offline_parts[1] == "offline-expectation.json", "receiver offline expectation is outside the configured expectation root")
    _require(identity_parts[0] == offline_parts[0] and OPERATION_ID_RE.fullmatch(identity_parts[0]) is not None, "receiver expectation pair is not operation-specific")
    return {"mode": "operation", "root": root, "operation_id": identity_parts[0]}


def _validate_operation_expectation_custody(selection: dict[str, str], repository_root: Path, receiving_root: Path, publication_root: Path) -> None:
    if selection.get("mode") != "operation":
        return
    root = Path(selection["root"])
    operation_root = root / selection["operation_id"]
    _assert_external_directory(root, repository_root, "receiver expectation root")
    _assert_external_directory(operation_root, repository_root, "receiver operation expectation directory")
    _require(stat.S_IMODE(os.lstat(root).st_mode) & 0o077 == 0, "receiver expectation root is not private")
    _require(stat.S_IMODE(os.lstat(operation_root).st_mode) & 0o077 == 0, "receiver operation expectation directory is not private")
    _assert_non_overlapping([(root, "receiver expectation root"), (receiving_root, "receiving workspace"), (publication_root, "publication directory")])


def _bind_operation_expectations_to_authorization(selection: dict[str, str], authorization: Any) -> None:
    if selection.get("mode") != "operation":
        return
    authorization_id = getattr(authorization, "authorization_id", "")
    retry_key = getattr(authorization, "retry_key", "")
    _require(authorization_id.startswith("delivery-"), "operation expectation path is not bound to a delivery authorization")
    operation_id = authorization_id.removeprefix("delivery-")
    _require(operation_id == selection["operation_id"] and retry_key == authorization_id, "operation expectation path does not match the verified delivery authorization")


_RECEIVER_REASON_CODES = frozenset({
    "receiver.configuration_rejected",
    "receiver.expectation_rejected",
    "receiver.allowlist_rejected",
    "receiver.authorization_rejected",
    "receiver.attestation_rejected",
    "receiver.publication_rejected",
    "receiver.timed_out",
    "receiver.deadline_exceeded",
    "receiver.rejected",
    "transport.host_key_rejected",
    "authorization.key_untrusted",
    "authorization.signature_invalid",
    "authorization.key_fingerprint_mismatch",
    "authorization.producer_revision_unlisted",
    "authorization.signer_revision_unlisted",
    "authorization.workflow_unlisted",
    "authorization.routine_scope_forbidden",
    "authorization.context_mismatch",
    "authorization.context_digest_mismatch",
    "authorization.operation_binding_mismatch",
    "authorization.retry_binding_mismatch",
    "authorization.expired_or_not_yet_valid",
    "authorization.custody_rejected",
    "authorization.replay_journal_rejected",
    "transport.acknowledgment_unknown",
})


def _receiver_reason_code(raw: bytes | str) -> str:
    """Map private receiver exceptions to a bounded, non-sensitive reason code."""
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    text = " ".join(text.split()).lower()
    specific = (
        ("host key verification failed", "transport.host_key_rejected"),
        ("receiver-side routine authorization public key", "authorization.custody_rejected"),
        ("receiver-side authorization public key", "authorization.custody_rejected"),
        ("trusted public-key custody", "authorization.custody_rejected"),
        ("authorization journal_path", "authorization.replay_journal_rejected"),
        ("authorization replay journal", "authorization.replay_journal_rejected"),
        ("authorization signing key is not the independently trusted key", "authorization.key_untrusted"),
        ("ed25519 authorization signature is invalid", "authorization.signature_invalid"),
        ("trusted public-key fingerprint does not match policy", "authorization.key_fingerprint_mismatch"),
        ("authorization producer revision is not allowlisted", "authorization.producer_revision_unlisted"),
        ("authorization signer revision is not allowlisted", "authorization.signer_revision_unlisted"),
        ("authorization workflow is not allowlisted", "authorization.workflow_unlisted"),
        ("routine authorization key cannot authorize this scope", "authorization.routine_scope_forbidden"),
        ("authorization context does not match release identity", "authorization.context_mismatch"),
        ("candidate authorization is not bound to the exact verification context bytes", "authorization.context_digest_mismatch"),
        ("candidate authorization is not an independently approved forward authorization bound", "authorization.context_mismatch"),
        ("operation expectation path does not match the verified delivery authorization", "authorization.operation_binding_mismatch"),
        ("operation expectation path is not bound to a delivery authorization", "authorization.operation_binding_mismatch"),
        ("authorization retry key must be stable and identity-bound", "authorization.retry_binding_mismatch"),
        ("authorization is stale or not yet valid", "authorization.expired_or_not_yet_valid"),
    )
    for marker, code in specific:
        if marker in text:
            return code
    categories = (
        ("receiver-owned configuration", "receiver.configuration_rejected"),
        ("expectation", "receiver.expectation_rejected"),
        ("allowlist", "receiver.allowlist_rejected"),
        ("authorization", "receiver.authorization_rejected"),
        ("attestation", "receiver.attestation_rejected"),
        ("publication", "receiver.publication_rejected"),
        ("timed out", "receiver.timed_out"),
        ("deadline", "receiver.deadline_exceeded"),
    )
    return next((code for marker, code in categories if marker in text), "receiver.rejected")


def _safe_receiver_diagnostic(raw: bytes | str) -> str:
    """Return one bounded, non-sensitive receiver reason code."""
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    match = re.search(r"reason_code=([a-z0-9_.-]{1,64})", text)
    code = match.group(1) if match and match.group(1) in _RECEIVER_REASON_CODES else _receiver_reason_code(text)
    return f"receiver refused delivery (reason_code={code})"


def _safe_ssh_failure_diagnostic(raw: bytes | str) -> str:
    """Keep explicit receiver refusals; otherwise preserve transport ambiguity."""
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    match = re.search(r"reason_code=([a-z0-9_.-]{1,64})", text)
    code = match.group(1) if match and match.group(1) in _RECEIVER_REASON_CODES else None
    if code is None and "host key verification failed" in " ".join(text.split()).lower():
        code = "transport.host_key_rejected"
    if code and (code.startswith("authorization.") or code.startswith("receiver.")):
        return f"receiver refused delivery (reason_code={code})"
    if code:
        return f"SSH delivery failed (reason_code={code})"
    return "SSH delivery outcome is unknown (reason_code=transport.acknowledgment_unknown)"


def _safe_publication_name(identity: Any) -> str:
    token = _identity_digest(identity)
    return f"release-{token}"


def _fsync_tree(root: Path) -> None:
    for path in sorted(root.rglob("*")):
        _require(not path.is_symlink(), "publication staging contains a symlink")
        if path.is_file():
            with path.open("rb") as stream:
                os.fsync(stream.fileno())
    for path in sorted([root, *root.rglob("*")], key=lambda p: len(p.parts), reverse=True):
        if path.is_dir():
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)


def _rename_noreplace(directory_fd: int, source_name: str, destination_name: str) -> None:
    if os.name != "posix":
        _fail("atomic no-replacement directory publication requires Linux")
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = getattr(libc, "renameat2")
        renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        renameat2.restype = ctypes.c_int
        result = renameat2(directory_fd, os.fsencode(source_name), directory_fd, os.fsencode(destination_name), 1)
        if result == 0:
            return
        error = ctypes.get_errno()
        if error == errno.EEXIST:
            raise FileExistsError(destination_name)
        raise OSError(error, os.strerror(error))
    except AttributeError:
        _fail("Linux renameat2 no-replacement publication is unavailable")


def _read_json_file(path: Path, maximum: int, label: str) -> Any:
    _require(path.is_file() and not path.is_symlink() and path.stat().st_size <= maximum, f"{label} is missing, substituted, or oversized")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"{label} is malformed: {error}")


def _payload_matches(path: Path, identity: Any, expected_bundle: tuple[str, int] | None = None, expected_authorization: tuple[str, int] | None = None, expected_verification: dict[str, tuple[str, int]] | None = None, expected_candidate_context: tuple[str, int] | None = None) -> bool:
    try:
        metadata = os.lstat(path)
        if not stat.S_ISDIR(metadata.st_mode) or stat.S_ISLNK(metadata.st_mode):
            return False
        if os.name == "posix" and (metadata.st_uid != os.geteuid() or stat.S_IMODE(metadata.st_mode) & 0o077):
            return False
        expected_names = {"identity.json", "artifact-service.zip"} | ({"attestation-bundle.json"} if expected_bundle is not None else set()) | ({"authorization-envelope.json"} if expected_authorization is not None else set()) | ({"independent-verification-context.json"} if expected_candidate_context is not None else set()) | (set(expected_verification) if expected_verification is not None else set())
        if {child.name for child in path.iterdir()} != expected_names:
            return False
        actual = identity_from_json(_read_json_file(path / "identity.json", 128 * 1024, "published identity"))
        if actual != identity:
            return False
        service_zip = path / "artifact-service.zip"
        digest, size = provenance._sha256_file(service_zip, MAX_SERVICE_ZIP_BYTES, "published artifact-service ZIP")
        if digest != identity.artifact_service_zip_sha256 or size != identity.artifact_service_zip_bytes:
            return False
        if expected_bundle is not None:
            bundle_digest, bundle_size = provenance._sha256_file(path / "attestation-bundle.json", MAX_BUNDLE_BYTES, "published attestation bundle")
            if (bundle_digest, bundle_size) != expected_bundle:
                return False
        if expected_authorization is not None:
            authorization_digest, authorization_size = provenance._sha256_file(path / "authorization-envelope.json", provenance.MAX_AUTHORIZATION_RECORD_BYTES, "published authorization envelope")
            if (authorization_digest, authorization_size) != expected_authorization:
                return False
        if expected_candidate_context is not None:
            context_digest, context_size = provenance._sha256_file(path / "independent-verification-context.json", MAX_VERIFICATION_CONTEXT_BYTES, "published candidate verification context")
            if (context_digest, context_size) != expected_candidate_context:
                return False
        if expected_verification is not None:
            for name, expected in expected_verification.items():
                if provenance._sha256_file(path / name, MAX_BUNDLE_BYTES, f"published {name}") != expected:
                    return False
        with _owned_temp_directory(path.parent, "clashcookies-publication-verify-") as verification_owner:
            verification = verification_owner.path
            assert verification is not None
            snapshot = provenance.open_zip_snapshot(service_zip, directory=verification)
            try:
                provenance.verify_artifact_service_zip_snapshot(snapshot, identity.artifact_service_zip_sha256, identity.artifact_service_zip_bytes)
                provenance.inspect_artifact_service_zip_snapshot(snapshot, identity.archive_name, identity.archive_sha256, identity.archive_bytes)
            finally:
                provenance.close_zip_snapshot(snapshot)
        return True
    except (DeliveryError, provenance.ProvenanceError, OSError):
        return False


def _fsync_existing_publication(path: Path, expected_bundle: tuple[str, int] | None, expected_authorization: tuple[str, int] | None, expected_verification: dict[str, tuple[str, int]] | None = None, expected_candidate_context: tuple[str, int] | None = None) -> None:
    names = ["identity.json", "artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json"] + list(expected_verification or {})
    for name in names:
        candidate = path / name
        if candidate.exists():
            descriptor = os.open(candidate, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
    if expected_bundle is not None:
        _require((provenance._sha256_file(path / "attestation-bundle.json", MAX_BUNDLE_BYTES, "published attestation bundle")) == expected_bundle, "published attestation bundle changed before retry acknowledgment")
    if expected_authorization is not None:
        _require((provenance._sha256_file(path / "authorization-envelope.json", provenance.MAX_AUTHORIZATION_RECORD_BYTES, "published authorization envelope")) == expected_authorization, "published authorization evidence changed before retry acknowledgment")
    if expected_candidate_context is not None:
        _require(provenance._sha256_file(path / "independent-verification-context.json", MAX_VERIFICATION_CONTEXT_BYTES, "published candidate verification context") == expected_candidate_context, "published candidate verification context changed before retry acknowledgment")
    if expected_verification is not None:
        for name, expected in expected_verification.items():
            _require(provenance._sha256_file(path / name, MAX_BUNDLE_BYTES, f"published {name}") == expected, f"published {name} changed before retry acknowledgment")
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _publish_payload(staging: Path, publication_root: Path, identity: Any, expected_bundle: tuple[str, int] | None = None, expected_authorization: tuple[str, int] | None = None, expected_verification: dict[str, tuple[str, int]] | None = None, expected_candidate_context: tuple[str, int] | None = None, staging_owner: _OwnedTempDirectory | None = None, workspace_limit: int = MAX_FRAME_WORKSPACE_BYTES) -> tuple[Path, bool]:
    destination = publication_root / _safe_publication_name(identity)
    _require(staging.parent.absolute() == publication_root.absolute(), "publication staging must be directly inside the configured publication directory")
    _attempt_bytes(staging, workspace_limit)
    _fsync_tree(staging)
    root_metadata = os.lstat(publication_root)
    root_descriptor = os.open(publication_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
    try:
        opened_metadata = os.fstat(root_descriptor)
        _require((opened_metadata.st_dev, opened_metadata.st_ino) == (root_metadata.st_dev, root_metadata.st_ino), "publication directory changed during open")
        _rename_noreplace(root_descriptor, staging.name, destination.name)
        if staging_owner is not None:
            staging_owner.mark_published(destination)
        os.fsync(root_descriptor)
        current_metadata = os.lstat(publication_root)
        _require((current_metadata.st_dev, current_metadata.st_ino) == (root_metadata.st_dev, root_metadata.st_ino), "publication directory changed during publication")
        _require(_payload_matches(destination, identity, expected_bundle, expected_authorization, expected_verification, expected_candidate_context), "new publication failed retained-content verification")
        return destination, False
    except FileExistsError:
        _require(_payload_matches(destination, identity, expected_bundle, expected_authorization, expected_verification, expected_candidate_context), "conflicting existing publication or incomplete publication")
        _fsync_existing_publication(destination, expected_bundle, expected_authorization, expected_verification, expected_candidate_context)
        os.fsync(root_descriptor)
        return destination, True
    finally:
        os.close(root_descriptor)


def _write_snapshot(snapshot: provenance.ZipSnapshot, destination: Path) -> None:
    descriptor = os.dup(snapshot.fd)
    try:
        os.lseek(descriptor, 0, os.SEEK_SET)
        digest = hashlib.sha256()
        size = 0
        with os.fdopen(descriptor, "rb", closefd=True) as source, destination.open("xb") as target:
            if hasattr(os, "fchmod"):
                os.fchmod(target.fileno(), 0o600)
            while chunk := source.read(1024 * 1024):
                target.write(chunk)
                digest.update(chunk)
                size += len(chunk)
            _require(size == snapshot.size and digest.hexdigest() == snapshot.sha256, "verified artifact snapshot changed while copying")
            target.flush()
            os.fsync(target.fileno())
    except (OSError, DeliveryError) as error:
        destination.unlink(missing_ok=True)
        _fail(f"verified artifact snapshot copy failed: {error}")


def _publication_payload(staging: Path, identity: Any, service_zip_snapshot: provenance.ZipSnapshot, bundle: Path | None, authorization_envelope: Any | None = None, candidate_verification_context: Path | None = None, *, verification_expectation: dict[str, Any] | None = None, verification_receipt: dict[str, Any] | None = None, trusted_root: Path | None = None, trusted_root_expected: tuple[str, int] | None = None) -> tuple[tuple[str, int] | None, tuple[str, int] | None, dict[str, tuple[str, int]] | None, tuple[str, int] | None]:
    identity_payload = json.dumps(_identity_payload(identity), sort_keys=True, separators=(",", ":")).encode("utf-8") + b"\n"
    provenance._write_private_bytes(staging / "identity.json", identity_payload, "published identity")
    target = staging / "artifact-service.zip"
    _write_snapshot(service_zip_snapshot, target)
    if bundle is not None:
        bundle_copy = staging / "attestation-bundle.json"
        bundle_result = _bounded_copy(bundle, bundle_copy, MAX_BUNDLE_BYTES, "attestation bundle")
    else:
        bundle_result = None
    if authorization_envelope is not None:
        authorization_copy = staging / "authorization-envelope.json"
        payload = provenance._canonical_json(authorization_envelope) + b"\n"
        provenance._write_private_bytes(authorization_copy, payload, "published authorization envelope")
        authorization_result = hashlib.sha256(payload).hexdigest(), len(payload)
    else:
        authorization_result = None
    candidate_context_result = None
    if candidate_verification_context is not None:
        candidate_context_result = _bounded_copy(candidate_verification_context, staging / "independent-verification-context.json", MAX_VERIFICATION_CONTEXT_BYTES, "independent candidate verification context")
    verification_result = None
    if verification_expectation is not None and verification_receipt is not None and trusted_root is not None:
        expectation_copy = staging / "verification-expectation.json"
        expectation_payload = provenance._canonical_json(verification_expectation) + b"\n"
        provenance._write_private_bytes(expectation_copy, expectation_payload, "published verification expectation")
        receipt_copy = staging / "verification-receipt.json"
        receipt_payload = provenance._canonical_json(verification_receipt) + b"\n"
        provenance._write_private_bytes(receipt_copy, receipt_payload, "published verification receipt")
        root_result = _bounded_copy(trusted_root, staging / "trusted-root.jsonl", MAX_BUNDLE_BYTES, "published trusted root")
        if trusted_root_expected is not None:
            _require(root_result == trusted_root_expected, "trusted root changed after authenticated verification")
        verification_result = {
            "verification-expectation.json": (hashlib.sha256(expectation_payload).hexdigest(), len(expectation_payload)),
            "verification-receipt.json": (hashlib.sha256(receipt_payload).hexdigest(), len(receipt_payload)),
            "trusted-root.jsonl": root_result,
        }
    return bundle_result, authorization_result, verification_result, candidate_context_result


def _default_delivery_storage_plan(limits: DeliveryLimits) -> DeliveryStoragePlan:
    return DeliveryStoragePlan(
        temporary_bytes=limits.max_temporary_bytes,
        persistent_bytes=limits.max_service_zip_bytes + (4 * limits.max_bundle_bytes) + limits.max_authorization_bytes + MAX_REPLAY_RECORD_BYTES,
        incremental_preservation_bytes=limits.incremental_preservation_bytes,
        temporary_inodes=retention.DEFAULT_TEMP_INODES + MAX_CANDIDATE_CONTEXT_COPIES + MAX_REPLAY_JOURNAL_COPIES,
        persistent_inodes=retention.DEFAULT_PERSISTENT_INODES + 1 + MAX_REPLAY_JOURNAL_INODES,
    )


def _delivery_storage_plan(identity: Any, *, frame_bytes: int, extracted_allocation_bytes: int = 0, extracted_entries: int = 0) -> DeliveryStoragePlan:
    """Calculate only the bytes that coexist for this exact artifact.

    The frame and snapshots are transient. The retained publication is counted
    once as persistent evidence. Existing retained releases are observed by `assess_storage`
    and are not added again.
    """
    _validate_delivery_identity(identity)
    _require(type(frame_bytes) is int and frame_bytes >= identity.artifact_service_zip_bytes, "delivery frame byte count is invalid")
    _require(type(extracted_allocation_bytes) is int and extracted_allocation_bytes >= 0, "extracted allocation byte count is invalid")
    _require(type(extracted_entries) is int and extracted_entries >= 0, "extracted entry count is invalid")
    evidence_bytes = frame_bytes - identity.artifact_service_zip_bytes
    transient = (
        frame_bytes
        + identity.artifact_service_zip_bytes
        + (2 * identity.archive_bytes)
        + MAX_SIDECAR_BYTES
        + extracted_allocation_bytes
        + MAX_HEADER_BYTES
    )
    persistent = (
        identity.artifact_service_zip_bytes
        + evidence_bytes
        + (3 * MAX_BUNDLE_BYTES)
        + (MAX_REPLAY_RECORD_BYTES if identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS else 0)
        + MAX_HEADER_BYTES
    )
    return DeliveryStoragePlan(
        temporary_bytes=transient,
        persistent_bytes=persistent,
        temporary_inodes=retention.DEFAULT_TEMP_INODES + extracted_entries + MAX_CANDIDATE_CONTEXT_COPIES + MAX_REPLAY_JOURNAL_COPIES,
        persistent_inodes=retention.DEFAULT_PERSISTENT_INODES + 4 + (MAX_REPLAY_JOURNAL_INODES if identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS else 0),
    )


def _assert_delivery_storage(receiving_root: Path, limits: DeliveryLimits, publication_root: Path | None = None, *, additional_paths: tuple[Path, ...] = (), storage_plan: DeliveryStoragePlan | None = None) -> None:
    plan = storage_plan or _default_delivery_storage_plan(limits)
    admission_paths = tuple(path for path in (receiving_root, publication_root, *additional_paths) if path is not None)
    for root in admission_paths:
        if root is None:
            continue
        try:
            free = shutil.disk_usage(root).free
        except OSError as error:
            _fail(f"delivery storage availability cannot be checked: {error}")
        _require(free >= plan.temporary_bytes, "delivery storage does not have enough artifact-specific temporary capacity")
    if publication_root is not None:
        assessment = retention.assess_storage(
            list(admission_paths),
            temporary_bytes=plan.temporary_bytes,
            persistent_bytes=plan.persistent_bytes,
            preserved_runtime_bytes=retention.retained_bytes(publication_root),
            incremental_preservation_bytes=plan.incremental_preservation_bytes,
            database_headroom_bytes=limits.database_headroom_bytes,
            host_headroom_bytes=limits.host_headroom_bytes,
            temporary_inodes=plan.temporary_inodes,
            persistent_inodes=plan.persistent_inodes,
        )
        _require(assessment.status == "PASS", "delivery storage admission is insufficient for artifact-specific temporary and retained evidence capacity")


def _register_retained_delivery(publication_root: Path, repository_root: Path, destination: Path, identity: Any, *, authorization_envelope: Any = None, authorization_journal: Any = None, authorization_revision_allowlist: Any = None, authorization_trust: Any = None, authorization_operation: str | None = None, excluded_roots: tuple[Path, ...] = (), synthetic_test: bool = False) -> None:
    store = retention.RetentionStore(publication_root, repository_root=repository_root)
    store.load()
    store.register_delivery(_identity_payload(identity), destination, authorization_envelope=authorization_envelope, authorization_journal=authorization_journal, authorization_revision_allowlist=authorization_revision_allowlist, authorization_trust=authorization_trust, authorization_operation=authorization_operation, assume_locked=True, excluded_roots=excluded_roots, allow_synthetic_test=synthetic_test)


@contextmanager
def _initialized_retention(publication_root: Path, repository_root: Path) -> Iterator[None]:
    retention.RetentionStore(publication_root, repository_root=repository_root).initialize(assume_locked=True)
    yield


def _candidate_revision_allowlist(path: Path, repository_root: Path) -> provenance.AuthorizationRevisionAllowlist:
    """Load only owner-configured immutable revision policy from outside checkout."""
    _assert_private_input(path, repository_root, "candidate authorization revision allowlist", MAX_HEADER_BYTES)
    value = _read_json_file(path, MAX_HEADER_BYTES, "candidate authorization revision allowlist")
    _require(isinstance(value, dict) and set(value) == {"producer_workflow", "producer_revisions", "signer_workflow", "signer_revisions"}, "candidate authorization revision allowlist is malformed")
    try:
        allowlist = provenance.AuthorizationRevisionAllowlist(
            producer_workflow=value["producer_workflow"],
            producer_revisions=tuple(value["producer_revisions"]),
            signer_workflow=value["signer_workflow"],
            signer_revisions=tuple(value["signer_revisions"]),
        )
        provenance.validate_authorization_revision_allowlist(allowlist)
    except (TypeError, provenance.ProvenanceError) as error:
        _fail(f"candidate authorization revision allowlist is invalid: {error}")
    return allowlist


def _load_receiver_authorization_policy(path: Path, repository_root: Path, receiving_root: Path, publication_root: Path, expected_identity: provenance.TrustedReleaseIdentity) -> tuple[provenance.AuthorizationTrustConfig, provenance.AuthorizationRevisionAllowlist, Path]:
    """Load receiver-owned candidate authorization custody, never sender-selected trust."""
    configured = os.environ.get(RECEIVER_AUTHORIZATION_POLICY_ENV)
    _require(isinstance(configured, str) and configured != "", f"receiver-side authorization policy environment {RECEIVER_AUTHORIZATION_POLICY_ENV} is not configured")
    _require(os.path.abspath(configured) == os.path.abspath(str(path)), "candidate authorization policy is not the receiver-configured policy")
    _assert_private_input(path, repository_root, "receiver-side authorization policy", MAX_HEADER_BYTES)
    raw = path.read_bytes()
    policy = _read_json_file(path, MAX_HEADER_BYTES, "receiver-side authorization policy")
    _require(raw == provenance._canonical_json(policy), "receiver-side authorization policy is not canonical")
    fields = {"contract", "version", "repository", "destination", "artifact_class", "authorization_context", "public_key_path", "key_id", "key_fingerprint", "allowlist_path", "journal_path"}
    _require(isinstance(policy, dict) and policy.get("version") in {1, 2}, "receiver-side authorization policy is malformed")
    routine = policy["version"] == 2
    _require(set(policy) == (fields | provenance.ROUTINE_POLICY_FIELDS if routine else fields) and policy.get("contract") == "clashcookies.receiver-authorization-policy", "receiver-side authorization policy is malformed")
    _require(policy["repository"] == expected_identity.repository and policy["destination"] == str(publication_root) and policy["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS and policy["authorization_context"] == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT, "receiver-side authorization policy is bound to the wrong delivery domain")
    _require(re.fullmatch(r"[A-Za-z0-9._:+@-]{1,128}", policy["key_id"] or "") is not None, "receiver-side authorization key ID is not shell-safe")
    _require(provenance.SHA256_RE.fullmatch(policy["key_fingerprint"] or "") is not None, "receiver-side authorization key fingerprint is malformed")
    paths = {name: Path(policy[name]) for name in ("public_key_path", "allowlist_path", "journal_path", *(("routine_public_key_path",) if routine else ()))}
    for name, candidate in paths.items():
        _require(candidate.is_absolute(), f"receiver-side authorization {name} must be absolute")
        _assert_non_overlapping([(candidate, f"receiver-side authorization {name}"), (repository_root, "mutable checkout"), (receiving_root, "receiving workspace"), (publication_root, "publication directory"), (path, "receiver-side authorization policy")])
    _assert_private_input(paths["public_key_path"], repository_root, "receiver-side authorization public key", provenance.MAX_AUTHORIZATION_PUBLIC_KEY_BYTES)
    _assert_private_input(paths["allowlist_path"], repository_root, "receiver-side authorization revision allowlist", MAX_HEADER_BYTES)
    _assert_external_directory(paths["journal_path"], repository_root, "receiver-side authorization replay journal")
    if routine:
        _assert_private_input(paths["routine_public_key_path"], repository_root, "receiver-side routine authorization public key", provenance.MAX_AUTHORIZATION_PUBLIC_KEY_BYTES)
        _require(re.fullmatch(r"[A-Za-z0-9._:+@-]{1,128}", policy["routine_key_id"] or "") is not None, "receiver-side routine authorization key ID is not shell-safe")
        _require(provenance.SHA256_RE.fullmatch(policy["routine_key_fingerprint"] or "") is not None, "receiver-side routine authorization key fingerprint is malformed")
    allowlist = _candidate_revision_allowlist(paths["allowlist_path"], repository_root)
    trust = provenance.AuthorizationTrustConfig(paths["public_key_path"], policy["key_id"], policy["key_fingerprint"], repository_root, paths.get("routine_public_key_path"), policy.get("routine_key_id"), policy.get("routine_key_fingerprint"))
    return trust, allowlist, paths["journal_path"]


def _candidate_context_file(path: Path, identity: provenance.TrustedReleaseIdentity, authorization: provenance.IndependentReleaseAuthorization | None = None) -> tuple[dict[str, Any], str, int]:
    """Parse canonical retained context; it is evidence, never authority."""
    raw = provenance._read_bounded_bytes(path, MAX_VERIFICATION_CONTEXT_BYTES, "independent candidate verification context")
    context = _read_json_file(path, MAX_VERIFICATION_CONTEXT_BYTES, "independent candidate verification context")
    canonical = provenance._canonical_json(context) + b"\n"
    _require(raw == canonical, "independent candidate verification context is not canonical")
    provenance.validate_candidate_verification_context(context, identity)
    digest = hashlib.sha256(raw).hexdigest()
    if authorization is not None:
        _require(authorization.verification_context_sha256 == digest, "candidate authorization is not bound to the exact verification context bytes")
    return context, digest, len(raw)


class _OwnedTempDirectory:
    """Own one temporary directory until cleanup or an explicit publication handoff."""

    def __init__(self, parent: Path, prefix: str) -> None:
        self.parent = parent
        self.prefix = prefix
        self.path: Path | None = None
        self._parent_fd: int | None = None
        self._parent_identity: tuple[int, int, int, int] | None = None
        self._directory_fd: int | None = None
        self._directory_identity: tuple[int, int, int, int] | None = None
        self._published_path: Path | None = None
        self._published_identity: tuple[int, int, int, int] | None = None

    @staticmethod
    def _identity(metadata: os.stat_result) -> tuple[int, int, int, int]:
        return metadata.st_dev, metadata.st_ino, metadata.st_mode, metadata.st_uid

    def __enter__(self) -> "_OwnedTempDirectory":
        parent_metadata = os.lstat(self.parent)
        _require(stat.S_ISDIR(parent_metadata.st_mode) and not stat.S_ISLNK(parent_metadata.st_mode), "temporary directory parent is not a real directory")
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        self._parent_fd = os.open(self.parent, flags)
        try:
            opened = os.fstat(self._parent_fd)
            self._parent_identity = self._identity(opened)
            _require(self._parent_identity == self._identity(parent_metadata), "temporary directory parent changed during open")
            self.path = Path(tempfile.mkdtemp(prefix=self.prefix, dir=self.parent))
            self._directory_fd = os.open(self.path, flags)
            directory_metadata = os.fstat(self._directory_fd)
            _require(stat.S_ISDIR(directory_metadata.st_mode) and not stat.S_ISLNK(directory_metadata.st_mode), "attempt-owned temporary directory is not a real directory")
            self._directory_identity = self._identity(directory_metadata)
            current = os.lstat(self.parent)
            _require(self._identity(current) == self._parent_identity, "temporary directory parent changed during allocation")
            return self
        except BaseException:
            self._close_descriptors()
            raise

    def mark_published(self, destination: Path) -> None:
        _require(self.path is not None and self._directory_fd is not None and self._directory_identity is not None, "temporary directory is not active")
        _require(destination.parent.absolute() == self.parent.absolute(), "published directory escaped its owned parent")
        metadata = os.lstat(destination)
        opened = os.fstat(self._directory_fd)
        _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), "published directory is not a real directory")
        _require(self._identity(opened) == self._directory_identity, "owned staging directory descriptor changed before publication")
        _require(self._identity(metadata) == self._directory_identity, "published directory inode does not match owned staging directory")
        self._published_path = destination
        self._published_identity = self._directory_identity

    def _close_descriptors(self) -> None:
        if self._directory_fd is not None:
            os.close(self._directory_fd)
            self._directory_fd = None
        if self._parent_fd is not None:
            os.close(self._parent_fd)
            self._parent_fd = None

    def __exit__(self, _exc_type: Any, _exc_value: Any, _traceback: Any) -> bool:
        try:
            _require(self._parent_fd is not None and self._parent_identity is not None, "temporary directory parent descriptor is unavailable")
            current_parent = os.lstat(self.parent)
            opened_parent = os.fstat(self._parent_fd)
            _require(self._identity(current_parent) == self._parent_identity, "temporary directory parent changed during cleanup")
            _require(self._identity(opened_parent) == self._parent_identity, "temporary directory parent descriptor changed during cleanup")
            if self._published_path is not None:
                _require(self._published_identity is not None and self._directory_fd is not None, "published directory identity is unavailable")
                published_metadata = os.lstat(self._published_path)
                opened_directory = os.fstat(self._directory_fd)
                _require(stat.S_ISDIR(published_metadata.st_mode) and not stat.S_ISLNK(published_metadata.st_mode), "published directory was substituted")
                _require(self._identity(published_metadata) == self._published_identity, "published directory was substituted")
                _require(self._identity(opened_directory) == self._published_identity, "published directory descriptor changed")
            else:
                _require(self.path is not None and self._directory_fd is not None and self._directory_identity is not None, "attempt-owned temporary directory identity is unavailable")
                _require(os.path.lexists(self.path), "attempt-owned temporary directory disappeared")
                metadata = os.lstat(self.path)
                opened_directory = os.fstat(self._directory_fd)
                _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), "attempt-owned temporary directory was substituted")
                _require(self._identity(metadata) == self._directory_identity, "attempt-owned temporary directory was substituted")
                _require(self._identity(opened_directory) == self._directory_identity, "attempt-owned temporary directory descriptor changed")
                shutil.rmtree(self.path)
        finally:
            self._close_descriptors()
        return False


def _owned_temp_directory(parent: Path, prefix: str) -> _OwnedTempDirectory:
    return _OwnedTempDirectory(parent, prefix)


def publish_development_delivery(
    *,
    service_zip: Path,
    attestation_bundle: Path,
    expected_identity: Any,
    trusted_root: Path,
    repository_root: Path,
    receiving_root: Path,
    publication_root: Path,
    offline_expectation: dict[str, Any],
    limits: DeliveryLimits = DeliveryLimits(),
) -> DeliveryResult:
    """Verify and publish isolated development evidence; never production."""
    _validate_delivery_identity(expected_identity)
    _require(expected_identity.artifact_class == provenance.DEVELOPMENT_ARTIFACT_CLASS, "development delivery cannot accept a production artifact class")
    _assert_external_directory(receiving_root, repository_root, "receiving workspace")
    _assert_external_directory(publication_root, repository_root, "publication directory")
    _assert_non_overlapping([(receiving_root, "receiving workspace"), (publication_root, "publication directory"), (trusted_root, "trusted root")])
    storage_plan = _delivery_storage_plan(expected_identity, frame_bytes=service_zip.stat().st_size + attestation_bundle.stat().st_size)
    limits = replace(limits, max_temporary_bytes=storage_plan.temporary_bytes)
    _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)
    _assert_private_input(service_zip, repository_root, "received artifact-service ZIP", limits.max_service_zip_bytes)
    _assert_private_input(attestation_bundle, repository_root, "received attestation bundle", limits.max_bundle_bytes)
    _assert_private_input(trusted_root, repository_root, "independently configured trusted root", limits.max_bundle_bytes)
    with _receiver_lock(receiving_root), retention.activity_lock(publication_root), _initialized_retention(publication_root, repository_root), _owned_temp_directory(receiving_root, "clashcookies-delivery-") as attempt_owner:
        _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)
        attempt = attempt_owner.path
        assert attempt is not None
        snapshot = provenance.open_zip_snapshot(service_zip, directory=attempt)
        try:
            provenance.verify_artifact_service_zip_snapshot(snapshot, expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes)
            provenance.inspect_artifact_service_zip_snapshot(snapshot, expected_identity.archive_name, expected_identity.archive_sha256, expected_identity.archive_bytes)
            archive, checksum, manifest = _extract_original_entries(snapshot, expected_identity, attempt)
            staging = attempt / "validated-runtime"
            def admit(measurement: dict[str, int]) -> None:
                nonlocal limits, storage_plan
                storage_plan = _delivery_storage_plan(
                    expected_identity,
                    frame_bytes=service_zip.stat().st_size + attestation_bundle.stat().st_size,
                    extracted_allocation_bytes=measurement["extracted_allocation_bytes"],
                    extracted_entries=measurement["entries"],
                )
                limits = replace(limits, max_temporary_bytes=storage_plan.temporary_bytes)
                _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)

            _validate_inner_archive(archive, checksum, manifest, expected_identity, staging, offline_expectation, snapshot_root=attempt, storage_admission=admit)
            # The offline verifier is called only after the received bytes have
            # been snapshotted.  The caller's API-correlation metadata is kept
            # separate and must not be reconstructed from this payload.
            verified = provenance.run_gh_attestation_verify(
                archive,
                bundle=attestation_bundle,
                repository=offline_expectation["repository"],
                signer_workflow=offline_expectation["signer_workflow"],
                signer_revision=offline_expectation["signer_revision"],
                source_ref=offline_expectation["source_ref"],
                source_sha=offline_expectation["source_sha"],
                verifier_version=offline_expectation.get("verifier_version", provenance.SUPPORTED_GH_VERSION),
                custom_trusted_root=trusted_root,
                offline=True,
                repository_root=repository_root,
                excluded_roots=(receiving_root, publication_root),
            )
            authenticated = provenance.validate_verified_result(verified, archive_name=expected_identity.archive_name, archive_digest=expected_identity.archive_sha256, archive_bytes=expected_identity.archive_bytes, expected=offline_expectation, run_metadata=None, require_run_metadata=False)
            _validate_provenance_binding(expected_identity, offline_expectation, authenticated)
            _attempt_bytes(attempt, limits.max_temporary_bytes)
            with _owned_temp_directory(publication_root, "clashcookies-publication-") as payload_owner:
                payload = payload_owner.path
                assert payload is not None
                root_digest = verified.get("_trustedRootSha256")
                root_bytes = verified.get("_trustedRootBytes")
                _require(isinstance(root_digest, str) and provenance.SHA256_RE.fullmatch(root_digest) is not None and type(root_bytes) is int and root_bytes > 0, "authenticated verifier did not return the exact trusted-root snapshot identity")
                retained_expectation = dict(offline_expectation)
                retained_expectation.update({"contract": "clashcookies.retained-verification-expectation", "version": 1, "identity_sha256": _identity_digest(expected_identity), "trusted_root_sha256": root_digest, "trusted_root_bytes": root_bytes, "trusted_root_version": root_digest[:16], "verifier_version": offline_expectation.get("verifier_version", provenance.SUPPORTED_GH_VERSION)})
                expected_bundle, _, expected_verification, _ = _publication_payload(payload, expected_identity, snapshot, attestation_bundle, verification_expectation=retained_expectation, verification_receipt=authenticated.diagnostic_json(), trusted_root=trusted_root, trusted_root_expected=(root_digest, root_bytes))
                destination, retry = _publish_payload(payload, publication_root, expected_identity, expected_bundle, expected_verification=expected_verification, staging_owner=payload_owner, workspace_limit=limits.max_temporary_bytes)
                _register_retained_delivery(publication_root, repository_root, destination, expected_identity)
        finally:
            provenance.close_zip_snapshot(snapshot)
    return DeliveryResult("retry-success" if retry else "published", str(destination), _identity_digest(expected_identity), expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes, expected_identity.archive_sha256, expected_identity.archive_bytes, True, False)


def publish_synthetic_authorized_delivery_for_test(
    *,
    service_zip: Path,
    expected_identity: provenance.TrustedReleaseIdentity,
    authorization_envelope: Any,
    trust: provenance.AuthorizationTrustConfig,
    revision_allowlist: provenance.AuthorizationRevisionAllowlist,
    journal: provenance.AuthorizationReplayJournal,
    repository_root: Path,
    receiving_root: Path,
    publication_root: Path,
    operation: str = "forward-release",
    now: Any = None,
    attestation_bundle: Path | None = None,
    candidate_verification_context: Path | None = None,
    verification_expectation: dict[str, Any] | None = None,
    verification_receipt: dict[str, Any] | None = None,
    trusted_root: Path | None = None,
    trusted_root_expected: tuple[str, int] | None = None,
) -> DeliveryResult:
    """Synthetic Ed25519 delivery seam used only by isolated regression tests.

    It reserves the existing journal before publication and deliberately never
    calls ``consume``.  No CLI or production eligibility path invokes this
    helper.
    """
    _require(operation in {"forward-release", "recovery-release"}, "synthetic authorization operation is invalid")
    _require(expected_identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "synthetic authorization requires the production-shaped test identity")
    _assert_external_directory(receiving_root, repository_root, "receiving workspace")
    _assert_external_directory(publication_root, repository_root, "publication directory")
    _assert_non_overlapping([(receiving_root, "receiving workspace"), (publication_root, "publication directory")])
    _assert_delivery_storage(receiving_root, DeliveryLimits(), publication_root, additional_paths=(journal.root,))
    _assert_private_input(service_zip, repository_root, "received artifact-service ZIP", MAX_SERVICE_ZIP_BYTES)
    with _receiver_lock(receiving_root), retention.activity_lock(publication_root), _initialized_retention(publication_root, repository_root), _owned_temp_directory(receiving_root, "clashcookies-synthetic-delivery-") as attempt_owner:
        _assert_delivery_storage(receiving_root, DeliveryLimits(), publication_root, additional_paths=(journal.root,))
        attempt = attempt_owner.path
        assert attempt is not None
        snapshot = provenance.open_zip_snapshot(service_zip, directory=attempt)
        try:
            provenance.verify_artifact_service_zip_snapshot(snapshot, expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes)
            provenance.inspect_artifact_service_zip_snapshot(snapshot, expected_identity.archive_name, expected_identity.archive_sha256, expected_identity.archive_bytes)
            journal.reserve(authorization_envelope, expected_identity, revision_allowlist, trust, operation=operation, now=now)
            with _owned_temp_directory(publication_root, "clashcookies-publication-") as payload_owner:
                payload = payload_owner.path
                assert payload is not None
                expected_bundle, expected_authorization, expected_verification, expected_context = _publication_payload(payload, expected_identity, snapshot, attestation_bundle, authorization_envelope, candidate_verification_context, verification_expectation=verification_expectation, verification_receipt=verification_receipt, trusted_root=trusted_root, trusted_root_expected=trusted_root_expected)
                destination, retry = _publish_payload(payload, publication_root, expected_identity, expected_bundle=expected_bundle, expected_authorization=expected_authorization, expected_verification=expected_verification, expected_candidate_context=expected_context, staging_owner=payload_owner)
                _register_retained_delivery(publication_root, repository_root, destination, expected_identity, authorization_envelope=authorization_envelope, authorization_journal=journal, authorization_revision_allowlist=revision_allowlist, authorization_trust=trust, authorization_operation=operation, excluded_roots=(receiving_root,), synthetic_test=True)
        finally:
            provenance.close_zip_snapshot(snapshot)
    return DeliveryResult("retry-success" if retry else "published", str(destination), _identity_digest(expected_identity), expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes, expected_identity.archive_sha256, expected_identity.archive_bytes, False, True)


def _ssh_stream(endpoint: SshDeliveryEndpoint, repository_root: Path, header: bytes, files: list[tuple[str, Path, int]], limits: DeliveryLimits) -> dict[str, Any]:
    _validate_endpoint(endpoint, repository_root)
    command = [
        endpoint.ssh_executable, "-T", "-F", "none", "-o", "BatchMode=yes", "-o", "RequestTTY=no", "-o", "ForwardAgent=no",
        "-o", "ClearAllForwardings=yes", "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ControlMaster=no",
        "-o", "PermitLocalCommand=no", "-o", "GlobalKnownHostsFile=none",
        "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={endpoint.known_hosts}",
        "-o", f"IdentityFile={endpoint.identity_file}", "-o", "IdentitiesOnly=yes", "-o", "ConnectionAttempts=1",
        "-o", f"ConnectTimeout={endpoint.connect_timeout_seconds}", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=1",
        "-p", str(endpoint.port), f"{endpoint.user}@{endpoint.host}", "python3", "-m", "trusted_ssh_artifact_delivery", "receive",
        "--repository-root", endpoint.remote_repository_root,
        "--receiving-root", endpoint.remote_receiving_root,
        "--publication-root", endpoint.remote_publication_root,
        "--expected-identity", endpoint.remote_expected_identity,
        "--trusted-root", endpoint.remote_trusted_root,
        "--offline-expectation", endpoint.remote_offline_expectation,
    ]
    if endpoint.remote_authorization_policy:
        command.extend(["--authorization-policy", endpoint.remote_authorization_policy])
    command[command.index("python3"):command.index("python3")] = ["env", f"GH_ATTESTATION_CLI={endpoint.remote_attestation_cli}"]
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=(os.name == "posix"))
    except OSError as error:
        _fail(f"OpenSSH transport is unavailable: {error}")
    assert process.stdin and process.stdout and process.stderr
    output_queues: dict[str, queue.Queue[bytes | None]] = {"stdout": queue.Queue(maxsize=32), "stderr": queue.Queue(maxsize=32)}
    output_done = {"stdout": False, "stderr": False}
    output_errors: list[BaseException] = []
    write_error: list[BaseException] = []
    stop = threading.Event()

    def writer() -> None:
        try:
            _write_frame(process.stdin, header, files)
            process.stdin.close()
        except BaseException as error:
            write_error.append(error)
            try:
                process.stdin.close()
            except OSError:
                pass

    def drain(label: str, stream: BinaryIO) -> None:
        output_queue = output_queues[label]
        try:
            while not stop.is_set():
                chunk = stream.read(64 * 1024)
                if not chunk:
                    break
                while not stop.is_set():
                    try:
                        output_queue.put(chunk, timeout=0.05)
                        break
                    except queue.Full:
                        continue
        except BaseException as error:
            output_errors.append(error)
        finally:
            while True:
                try:
                    output_queue.put_nowait(None)
                    break
                except queue.Full:
                    if stop.is_set():
                        break
                    time.sleep(0.01)

    writer_thread = threading.Thread(target=writer, name="trusted-ssh-artifact-writer", daemon=True)
    reader_threads = [threading.Thread(target=drain, args=(label, stream), name=f"trusted-ssh-artifact-{label}", daemon=True) for label, stream in (("stdout", process.stdout), ("stderr", process.stderr))]
    writer_thread.start()
    for reader_thread in reader_threads:
        reader_thread.start()
    deadline = time.monotonic() + endpoint.execution_timeout_seconds
    collected = {"stdout": bytearray(), "stderr": bytearray()}
    cleanup_error: BaseException | None = None
    try:
        while not all(output_done.values()):
            remaining = deadline - time.monotonic()
            _require(remaining > 0, "bounded SSH artifact delivery timed out")
            for label in ("stdout", "stderr"):
                if output_done[label]:
                    continue
                try:
                    item = output_queues[label].get(timeout=min(0.05, remaining))
                except queue.Empty:
                    continue
                if item is None:
                    output_done[label] = True
                    continue
                collected[label].extend(item)
                _require(len(collected[label]) <= limits.max_subprocess_output_bytes, "SSH receiver output exceeds the limit")
        writer_thread.join(timeout=max(0.0, min(1.0, deadline - time.monotonic())))
        _require(not writer_thread.is_alive(), "SSH artifact writer did not terminate within the transport deadline")
        process.wait(timeout=max(0.1, min(1.0, deadline - time.monotonic())))
        if write_error:
            diagnostics = bytes(collected["stderr"]).decode("utf-8", "replace")[-400:]
            _fail(f"SSH artifact stream failed; {_safe_ssh_failure_diagnostic(diagnostics)}")
        if output_errors:
            _fail(f"SSH receiver output drain failed: {output_errors[0]}")
        _require(process.returncode == 0, _safe_ssh_failure_diagnostic(bytes(collected["stderr"])))
        try:
            acknowledgment = json.loads(bytes(collected["stdout"]).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            _fail(f"SSH receiver acknowledgment is not structured JSON: {error}")
        _require(isinstance(acknowledgment, dict), "SSH receiver acknowledgment must be an object")
        return acknowledgment
    finally:
        try:
            if os.name == "posix":
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    pass
                try:
                    # The direct child may already have exited while a
                    # descendant retains stdout/stderr.  Kill the whole
                    # session regardless of the child's current state.
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            elif process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired) as error:
            cleanup_error = cleanup_error or error
        stop.set()
        for stream in (process.stdin, process.stdout, process.stderr):
            try:
                stream.close()
            except OSError as error:
                cleanup_error = cleanup_error or error
        writer_thread.join(timeout=1)
        for reader_thread in reader_threads:
            reader_thread.join(timeout=1)
        if writer_thread.is_alive() or any(reader_thread.is_alive() for reader_thread in reader_threads):
            cleanup_error = cleanup_error or DeliveryError("SSH transport worker cleanup exceeded its bound")
        if cleanup_error is not None:
            _fail(f"SSH transport cleanup failed: {cleanup_error}")


def _validate_acknowledgment(acknowledgment: dict[str, Any], identity: Any, endpoint: SshDeliveryEndpoint) -> DeliveryResult:
    expected_fields = set(DeliveryResult.__dataclass_fields__)
    _require(set(acknowledgment) == expected_fields, "SSH receiver acknowledgment has unexpected fields")
    _require(acknowledgment["status"] in {"published", "retry-success"}, "SSH receiver acknowledgment status is not a successful publication result")
    _require(acknowledgment["identity_sha256"] == _identity_digest(identity), "SSH receiver acknowledgment identity does not match the request")
    _require(acknowledgment["artifact_service_zip_sha256"] == identity.artifact_service_zip_sha256 and acknowledgment["artifact_service_zip_bytes"] == identity.artifact_service_zip_bytes, "SSH receiver acknowledgment ZIP identity does not match the request")
    _require(acknowledgment["archive_sha256"] == identity.archive_sha256 and acknowledgment["archive_bytes"] == identity.archive_bytes, "SSH receiver acknowledgment archive identity does not match the request")
    _require(acknowledgment["offline_attestation"] is True, "SSH receiver acknowledgment does not prove offline authentication")
    if identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS:
        _require(acknowledgment["authorization_reserved"] is True, "candidate acknowledgment does not prove durable authorization reservation")
    else:
        _require(acknowledgment["authorization_reserved"] is False, "development acknowledgment has an unexpected authorization reservation")
    expected_publication = endpoint.destination.rstrip("/") + "/" + _safe_publication_name(identity)
    _require(acknowledgment["publication"] == expected_publication, "SSH receiver acknowledgment publication is not the requested identity directory")
    try:
        return DeliveryResult(**acknowledgment)
    except TypeError as error:
        _fail(f"SSH receiver acknowledgment is malformed: {error}")


def deliver_exact_artifact_over_ssh(endpoint: SshDeliveryEndpoint, service_zip: Path, identity: Any, repository_root: Path, *, attestation_bundle: Path | None = None, authorization_envelope: Path | None = None, candidate_verification_context: Path | None = None, limits: DeliveryLimits = DeliveryLimits()) -> DeliveryResult:
    """Transfer the original ZIP and bounded evidence through fixed OpenSSH args."""
    _validate_delivery_identity(identity)
    _validate_endpoint(endpoint, repository_root)
    if identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS:
        _require(attestation_bundle is not None and authorization_envelope is not None and candidate_verification_context is not None, "candidate SSH delivery requires attestation, authorization, and independent verification context")
        _require(endpoint.remote_authorization_policy, "candidate SSH delivery requires explicit receiver-side authorization policy configuration")
    else:
        _require(identity.artifact_class == provenance.DEVELOPMENT_ARTIFACT_CLASS, "SSH delivery identity has an unsupported artifact class")
        _require(authorization_envelope is None and candidate_verification_context is None, "development SSH delivery cannot carry candidate authorization evidence")
    _assert_private_input(service_zip, repository_root, "original artifact-service ZIP", limits.max_service_zip_bytes)
    snapshot = provenance.open_zip_snapshot(service_zip)
    try:
        provenance.verify_artifact_service_zip_snapshot(snapshot, identity.artifact_service_zip_sha256, identity.artifact_service_zip_bytes)
        provenance.inspect_artifact_service_zip_snapshot(snapshot, identity.archive_name, identity.archive_sha256, identity.archive_bytes)
    finally:
        provenance.close_zip_snapshot(snapshot)
    files: list[tuple[str, Path, int]] = [("artifact-service.zip", service_zip, snapshot.size)]
    if attestation_bundle is not None:
        _assert_private_input(attestation_bundle, repository_root, "attestation bundle", limits.max_bundle_bytes)
        files.append(("attestation-bundle.json", attestation_bundle, attestation_bundle.stat().st_size))
    if authorization_envelope is not None:
        _assert_private_input(authorization_envelope, repository_root, "authorization envelope", limits.max_authorization_bytes)
        files.append(("authorization-envelope.json", authorization_envelope, authorization_envelope.stat().st_size))
    if candidate_verification_context is not None:
        _assert_private_input(candidate_verification_context, repository_root, "independent candidate verification context", limits.max_bundle_bytes)
        files.append(("independent-verification-context.json", candidate_verification_context, candidate_verification_context.stat().st_size))
    header = _frame_header_without_destination(identity, files, endpoint.destination)
    acknowledgment = _ssh_stream(endpoint, repository_root, header, files, limits)
    return _validate_acknowledgment(acknowledgment, identity, endpoint)


def _frame_header_without_destination(identity: provenance.TrustedReleaseIdentity, files: list[tuple[str, Path, int]], destination: str) -> bytes:
    value = {
        "contract": DELIVERY_CONTRACT,
        "version": DELIVERY_VERSION,
        "destination": destination,
        "identity": _identity_payload(identity),
        "identitySha256": _identity_digest(identity),
        "files": [{"name": name, "bytes": size, "sha256": _sha256_path(path, size)} for name, path, size in files],
    }
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")


def receive_command(args: argparse.Namespace) -> int:
    repository_root = Path(args.repository_root)
    receiving_root = Path(args.receiving_root)
    publication_root = Path(args.publication_root)
    expectation_selection = _enforce_receiver_configuration(args)
    _assert_external_directory(receiving_root, repository_root, "receiving workspace")
    _assert_external_directory(publication_root, repository_root, "publication directory")
    _validate_operation_expectation_custody(expectation_selection, repository_root, receiving_root, publication_root)
    expected_identity_path = Path(args.expected_identity)
    expected_identity = _load_identity_file(expected_identity_path, repository_root)
    candidate_delivery = expected_identity.artifact_class == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS
    authorization_policy_path = Path(args.authorization_policy) if getattr(args, "authorization_policy", None) else None
    authorization_public_key = authorization_allowlist_path = authorization_journal_path = None
    if candidate_delivery:
        _require(authorization_policy_path is not None, "candidate receiver requires an explicit receiver-side authorization policy")
    _require(expectation_selection.get("mode") != "operation" or candidate_delivery, "operation-specific receiver expectations require a production-candidate authorization")
    _assert_non_overlapping([(receiving_root, "receiving workspace"), (publication_root, "publication directory"), (expected_identity_path, "expected identity"), *([(authorization_policy_path, "authorization policy")] if candidate_delivery else [])])
    limits = DeliveryLimits()
    maximum_evidence = limits.max_bundle_bytes + (limits.max_authorization_bytes + limits.max_bundle_bytes if candidate_delivery else 0)
    storage_plan = _delivery_storage_plan(expected_identity, frame_bytes=expected_identity.artifact_service_zip_bytes + maximum_evidence)
    limits = replace(limits, max_temporary_bytes=storage_plan.temporary_bytes)
    _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)
    with _receiver_deadline(limits.max_elapsed_seconds) as deadline, _receiver_lock(receiving_root), retention.activity_lock(publication_root), _initialized_retention(publication_root, repository_root), _owned_temp_directory(receiving_root, "clashcookies-receive-") as attempt_owner:
        _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)
        attempt = attempt_owner.path
        assert attempt is not None
        actual_frame_bytes = 0

        def before_copy(frame_bytes: int) -> None:
            nonlocal actual_frame_bytes, limits, storage_plan
            actual_frame_bytes = frame_bytes
            storage_plan = _delivery_storage_plan(expected_identity, frame_bytes=frame_bytes)
            limits = replace(limits, max_temporary_bytes=storage_plan.temporary_bytes)
            _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)

        identity_payload, files, frame_destination = _read_frame(
            sys.stdin.buffer,
            attempt,
            limits,
            deadline,
            expected_identity=expected_identity,
            before_copy=before_copy,
        )
        _require(identity_payload == _identity_payload(expected_identity), "received identity is not the independently expected identity")
        # The destination is data, not shell syntax.  It is still bound to the
        # owner-configured receiver root before any bytes are accepted.
        _require(frame_destination == str(publication_root), "received destination is not the owner-configured publication directory")
        service_zip = files["artifact-service.zip"]
        _require("attestation-bundle.json" in files, "delivery requires an attestation bundle")
        if candidate_delivery:
            _require("authorization-envelope.json" in files and "independent-verification-context.json" in files, "candidate delivery requires authorization and independent verification context")
            _require(set(files) == {"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json"}, "candidate delivery frame evidence set is incomplete or has unexpected files")
        else:
            _require(expected_identity.artifact_class == provenance.DEVELOPMENT_ARTIFACT_CLASS, "development delivery received an unsupported artifact class")
            _require(set(files) == {"artifact-service.zip", "attestation-bundle.json"}, "development delivery frame evidence set is incomplete or has unexpected files")
        _require(args.trusted_root is not None and args.offline_expectation is not None, "receiver requires independently configured offline trust inputs")
        trusted_root = Path(args.trusted_root)
        expectation_path = Path(args.offline_expectation)
        _assert_private_input(trusted_root, repository_root, "independently configured trusted root", MAX_BUNDLE_BYTES)
        _assert_private_input(expectation_path, repository_root, "offline verification expectation", MAX_HEADER_BYTES)
        _assert_non_overlapping([(receiving_root, "receiving workspace"), (publication_root, "publication directory"), (trusted_root, "trusted root"), (expectation_path, "offline expectation"), *([(authorization_policy_path, "authorization policy")] if candidate_delivery else [])])
        expectation = _read_json_file(expectation_path, MAX_HEADER_BYTES, "offline verification expectation")
        _require(isinstance(expectation, dict), "offline verification expectation must be an object")
        snapshot = provenance.open_zip_snapshot(service_zip, directory=attempt)
        try:
            provenance.verify_artifact_service_zip_snapshot(snapshot, expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes)
            provenance.inspect_artifact_service_zip_snapshot(snapshot, expected_identity.archive_name, expected_identity.archive_sha256, expected_identity.archive_bytes)
            archive, checksum, manifest = _extract_original_entries(snapshot, expected_identity, attempt)
            staging = attempt / "validated-runtime"
            def admit(measurement: dict[str, int]) -> None:
                nonlocal limits, storage_plan
                storage_plan = _delivery_storage_plan(
                    expected_identity,
                    frame_bytes=actual_frame_bytes,
                    extracted_allocation_bytes=measurement["extracted_allocation_bytes"],
                    extracted_entries=measurement["entries"],
                )
                limits = replace(limits, max_temporary_bytes=storage_plan.temporary_bytes)
                _assert_delivery_storage(receiving_root, limits, publication_root, storage_plan=storage_plan)

            _validate_inner_archive(archive, checksum, manifest, expected_identity, staging, expectation, snapshot_root=attempt, storage_admission=admit)
            verified = provenance.run_gh_attestation_verify(
                archive,
                bundle=files["attestation-bundle.json"],
                repository=expectation["repository"],
                signer_workflow=expectation["signer_workflow"],
                signer_revision=expectation["signer_revision"],
                source_ref=expectation["source_ref"],
                source_sha=expectation["source_sha"],
                verifier_version=expectation.get("verifier_version", provenance.SUPPORTED_GH_VERSION),
                custom_trusted_root=trusted_root,
                offline=True,
                repository_root=repository_root,
                excluded_roots=(receiving_root, publication_root),
                deadline=deadline,
            )
            authenticated = provenance.validate_verified_result(verified, archive_name=expected_identity.archive_name, archive_digest=expected_identity.archive_sha256, archive_bytes=expected_identity.archive_bytes, expected=expectation, run_metadata=None, require_run_metadata=False)
            _validate_provenance_binding(expected_identity, expectation, authenticated)
            authorization = None
            candidate_context_path = files.get("independent-verification-context.json")
            candidate_context_result = None
            candidate_context_digest = None
            if candidate_delivery:
                _require(candidate_context_path is not None, "candidate verification context is missing")
                assert authorization_policy_path is not None
                trust, allowlist, authorization_journal_path = _load_receiver_authorization_policy(authorization_policy_path, repository_root, receiving_root, publication_root, expected_identity)
                authorization_public_key = trust.public_key_path
                candidate_context_result, candidate_context_digest, _ = _candidate_context_file(candidate_context_path, expected_identity)
                envelope = _read_json_file(files["authorization-envelope.json"], provenance.MAX_AUTHORIZATION_RECORD_BYTES, "authorization envelope")
                _require(files["authorization-envelope.json"].read_bytes() == provenance._canonical_json(envelope) + b"\n", "authorization envelope is not canonical")
                authorization = provenance.verify_signed_authorization_record(envelope, trust, expected_identity, allowlist)
                _require(authorization.scope == "forward-release" and authorization.context == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT and authorization.verification_context_sha256 == candidate_context_digest and authorization.delivery_destination == str(publication_root), "candidate authorization is not an independently approved forward authorization bound to the exact verification context and receiver destination")
                _bind_operation_expectations_to_authorization(expectation_selection, authorization)
                _candidate_context_file(candidate_context_path, expected_identity, authorization)
                journal = provenance.AuthorizationReplayJournal(authorization_journal_path, repository_root=repository_root)
                _assert_delivery_storage(receiving_root, limits, publication_root, additional_paths=(authorization_journal_path,), storage_plan=storage_plan)
            _attempt_bytes(attempt, limits.max_temporary_bytes)
            with _owned_temp_directory(publication_root, "clashcookies-publication-") as payload_owner:
                payload = payload_owner.path
                assert payload is not None
                root_digest = verified.get("_trustedRootSha256")
                root_bytes = verified.get("_trustedRootBytes")
                _require(isinstance(root_digest, str) and provenance.SHA256_RE.fullmatch(root_digest) is not None and type(root_bytes) is int and root_bytes > 0, "authenticated verifier did not return the exact trusted-root snapshot identity")
                retained_expectation = dict(expectation)
                retained_expectation.update({"contract": "clashcookies.retained-verification-expectation", "version": 1, "identity_sha256": _identity_digest(expected_identity), "trusted_root_sha256": root_digest, "trusted_root_bytes": root_bytes, "trusted_root_version": root_digest[:16], "verifier_version": expectation.get("verifier_version", provenance.SUPPORTED_GH_VERSION)})
                expected_bundle, expected_authorization, expected_verification, expected_context = _publication_payload(payload, expected_identity, snapshot, files["attestation-bundle.json"], envelope if candidate_delivery else None, candidate_context_path if candidate_delivery else None, verification_expectation=retained_expectation, verification_receipt=authenticated.diagnostic_json(), trusted_root=trusted_root, trusted_root_expected=(root_digest, root_bytes))
                if candidate_delivery:
                    assert authorization is not None
                    destination = publication_root / _safe_publication_name(expected_identity)
                    if destination.exists():
                        _require(_payload_matches(destination, expected_identity, expected_bundle, expected_authorization, expected_verification, expected_context), "conflicting existing candidate publication or incomplete publication")
                    journal.reserve(envelope, expected_identity, allowlist, trust, operation="forward-release")
                destination, retry = _publish_payload(payload, publication_root, expected_identity, expected_bundle, expected_authorization=expected_authorization, expected_verification=expected_verification, expected_candidate_context=expected_context, staging_owner=payload_owner, workspace_limit=limits.max_temporary_bytes)
                _register_retained_delivery(publication_root, repository_root, destination, expected_identity, authorization_envelope=envelope if candidate_delivery else None, authorization_journal=journal if candidate_delivery else None, authorization_revision_allowlist=allowlist if candidate_delivery else None, authorization_trust=trust if candidate_delivery else None, authorization_operation="forward-release" if candidate_delivery else None, excluded_roots=(receiving_root,))
            result = DeliveryResult("retry-success" if retry else "published", str(destination), _identity_digest(expected_identity), expected_identity.artifact_service_zip_sha256, expected_identity.artifact_service_zip_bytes, expected_identity.archive_sha256, expected_identity.archive_bytes, True, candidate_delivery)
            print(json.dumps(asdict(result), sort_keys=True))
            return 0
        finally:
            provenance.close_zip_snapshot(snapshot)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    receiver = subparsers.add_parser("receive")
    receiver.add_argument("--repository-root", required=True)
    receiver.add_argument("--receiving-root", required=True)
    receiver.add_argument("--publication-root", required=True)
    receiver.add_argument("--expected-identity", required=True)
    receiver.add_argument("--trusted-root")
    receiver.add_argument("--offline-expectation")
    receiver.add_argument("--authorization-policy")
    return parser.parse_args()


if __name__ == "__main__":
    try:
        args = parse_args()
        if args.command == "receive":
            raise SystemExit(receive_command(args))
    except (DeliveryError, provenance.ProvenanceError, OSError, ValueError, BadZipFile) as error:
        # Exception text can contain private paths or untrusted input. Emit
        # only the fixed vocabulary; the sender preserves this code safely.
        print(f"[trusted-ssh-artifact-delivery] refused reason_code={_receiver_reason_code(error)}", file=sys.stderr)
        raise SystemExit(1)
