#!/usr/bin/env python3
"""Receiver-side preflight for the explicit immutable production dispatch.

This is orchestration glue only.  It validates the main-only dispatch, exact
reviewed wrapper/adapter/provenance parity, and receiver-owned request custody before
``execve`` hands control to the established ``deploy-prod.sh`` wrapper.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import stat
import sys
from typing import Any

MAX_PARITY_FILE_BYTES = 16 * 1024 * 1024
MODE_ENV = "CC_IMMUTABLE_RUNTIME_MODE"
REQUEST_ID_ENV = "CC_IMMUTABLE_RUNTIME_REQUEST_ID"
REQUEST_ROOT_ENV = "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT"
APPROVED_MAIN_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA"
WORKFLOW_REVISION_ENV = "CC_IMMUTABLE_RUNTIME_WORKFLOW_REVISION"
DISPATCH_REF_ENV = "CC_IMMUTABLE_RUNTIME_GITHUB_REF"
APPROVED_WRAPPER_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_WRAPPER_SHA256"
APPROVED_ADAPTER_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_ADAPTER_SHA256"
APPROVED_DISPATCH_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_DISPATCH_SHA256"
APPROVED_PROVENANCE_SHA_ENV = "CC_IMMUTABLE_RUNTIME_APPROVED_PROVENANCE_SHA256"
REQUEST_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
GIT_SHA_RE = re.compile(r"[0-9a-f]{40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")


class DispatchError(RuntimeError):
    """Raised when the dispatch cannot safely reach the existing wrapper."""


def _fail(message: str) -> None:
    raise DispatchError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def validate_dispatch_inputs(*, ref: str, request_id: str, approved_main_sha: str, workflow_revision: str) -> None:
    _require(ref == "refs/heads/main", "immutable activation dispatch is main-only")
    _require(REQUEST_ID_RE.fullmatch(request_id) is not None, "receiver request ID is malformed")
    _require(GIT_SHA_RE.fullmatch(approved_main_sha) is not None, "approved main SHA is malformed")
    _require(GIT_SHA_RE.fullmatch(workflow_revision) is not None, "dispatch workflow revision is malformed")
    _require(approved_main_sha == workflow_revision, "approved candidate SHA does not match the dispatch workflow revision")


def _safe_ancestors(path: Path, label: str) -> None:
    current = path.parent
    depth = 0
    while True:
        metadata = os.lstat(current)
        _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} ancestor is unsafe")
        depth += 1
        _require(depth <= 64, f"{label} ancestor chain is unbounded")
        if current.parent == current:
            return
        current = current.parent


def _bounded_digest(path: Path, expected: str, label: str) -> None:
    _require(path.is_absolute() and not path.is_symlink() and path.is_file(), f"{label} is missing or substituted")
    _safe_ancestors(path, label)
    metadata = os.lstat(path)
    _require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1 and metadata.st_size <= MAX_PARITY_FILE_BYTES, f"{label} is not a bounded regular file")
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    digest = hashlib.sha256()
    try:
        opened = os.fstat(descriptor)
        _require((opened.st_dev, opened.st_ino, opened.st_size) == (metadata.st_dev, metadata.st_ino, metadata.st_size), f"{label} changed before read")
        while True:
            chunk = os.read(descriptor, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        after = os.fstat(descriptor)
        _require((after.st_dev, after.st_ino, after.st_size) == (opened.st_dev, opened.st_ino, opened.st_size), f"{label} changed during read")
    finally:
        os.close(descriptor)
    _require(digest.hexdigest() == expected, f"{label} does not match exact reviewed material")


def verify_installed_parity(*, wrapper_path: Path, adapter_path: Path, provenance_path: Path, dispatch_path: Path | None = None) -> None:
    """Require exact reviewed digests for every receiver module used here."""
    expected_wrapper = os.environ.get(APPROVED_WRAPPER_SHA_ENV)
    expected_adapter = os.environ.get(APPROVED_ADAPTER_SHA_ENV)
    _require(isinstance(expected_wrapper, str) and SHA256_RE.fullmatch(expected_wrapper) is not None, f"{APPROVED_WRAPPER_SHA_ENV} is missing or malformed")
    _require(isinstance(expected_adapter, str) and SHA256_RE.fullmatch(expected_adapter) is not None, f"{APPROVED_ADAPTER_SHA_ENV} is missing or malformed")
    _bounded_digest(wrapper_path, expected_wrapper, "installed deploy wrapper")
    _bounded_digest(adapter_path, expected_adapter, "installed immutable adapter")
    expected_provenance = os.environ.get(APPROVED_PROVENANCE_SHA_ENV)
    _require(isinstance(expected_provenance, str) and SHA256_RE.fullmatch(expected_provenance) is not None, f"{APPROVED_PROVENANCE_SHA_ENV} is missing or malformed")
    _bounded_digest(provenance_path, expected_provenance, "installed runtime provenance module")
    if dispatch_path is not None:
        expected_dispatch = os.environ.get(APPROVED_DISPATCH_SHA_ENV)
        _require(isinstance(expected_dispatch, str) and SHA256_RE.fullmatch(expected_dispatch) is not None, f"{APPROVED_DISPATCH_SHA_ENV} is missing or malformed")
        _bounded_digest(dispatch_path, expected_dispatch, "installed immutable dispatch preflight")


def prepare_dispatch_environment() -> tuple[Path, dict[str, Any]]:
    request_id = os.environ.get(REQUEST_ID_ENV)
    approved_main_sha = os.environ.get(APPROVED_MAIN_SHA_ENV)
    workflow_revision = os.environ.get(WORKFLOW_REVISION_ENV)
    validate_dispatch_inputs(ref=os.environ.get(DISPATCH_REF_ENV, ""), request_id=request_id or "", approved_main_sha=approved_main_sha or "", workflow_revision=workflow_revision or "")
    wrapper_path = Path.home() / "deploy-prod.sh"
    adapter_path = Path.home() / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
    dispatch_path = Path.home() / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
    provenance_path = adapter_path.with_name("runtime_artifact_provenance.py")
    verify_installed_parity(wrapper_path=wrapper_path, adapter_path=adapter_path, provenance_path=provenance_path, dispatch_path=dispatch_path)
    import immutable_runtime_preparation as preparation
    import production_wrapper_immutable_runtime as wrapper

    os.environ[MODE_ENV] = "activate"
    os.environ[REQUEST_ROOT_ENV] = os.environ.get(REQUEST_ROOT_ENV, str(Path.home() / ".config" / "clashcookies" / "immutable-activation-requests"))
    try:
        request = wrapper._load_receiver_request("activate")
    except (wrapper.WrapperError, preparation.PreparationError, wrapper.provenance.ProvenanceError, OSError) as error:
        _fail(f"receiver-owned activation request refused: {error}")
    _require(request is not None, "receiver-owned activation request was not loaded")
    return wrapper_path, request


def main() -> int:
    wrapper_path, _request = prepare_dispatch_environment()
    os.execve(str(wrapper_path), [str(wrapper_path)], os.environ.copy())
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (DispatchError, OSError, ValueError) as error:
        print(f"[production-workflow-dispatch] refused: {error}", file=sys.stderr)
        raise SystemExit(1)
