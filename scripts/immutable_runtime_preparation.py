"""Prepare immutable candidate and legacy runtime material without activation.

This module is intentionally a consumer of the existing provenance, replay,
retention, and hardened archive-validation contracts.  It does not select an
artifact, issue or consume authorization, move active pointers, start Docker,
run Prisma, or decide production eligibility.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
from pathlib import PurePosixPath
import posixpath
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
from typing import Any, Iterable, Iterator

import durable_artifact_retention as retention
import runtime_artifact_provenance as provenance


PREPARATION_CONTRACT = "clashcookies.immutable-runtime-preparation"
PREPARATION_VERSION = 1
LEGACY_SOURCE_CONTRACT = "clashcookies.legacy-runtime-source"
LEGACY_SOURCE_VERSION = 1
MAX_SOURCE_METADATA_BYTES = 256 * 1024
MAX_RUNTIME_BYTES = 2 * 1024 * 1024 * 1024
MAX_RUNTIME_ENTRIES = 500_000
MAX_LEGACY_BYTES = 2 * 1024 * 1024 * 1024
MAX_LEGACY_ENTRIES = 500_000
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
ALLOCATION_BLOCK_BYTES = 4096
PREPARATION_VALIDATION_SIDECAR_BYTES = 2 * provenance.MAX_BUNDLE_BYTES
MAX_VOLUME_TAR_SECONDS = 180


class PreparationError(RuntimeError):
    """Raised when preparation cannot safely establish durable custody."""


def _fail(message: str) -> None:
    raise PreparationError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _canonical(value: Any) -> bytes:
    try:
        return provenance._canonical_json(value)
    except (TypeError, ValueError) as error:
        _fail(f"preparation metadata is not canonical JSON: {error}")


def _inventory_digest(rows: Iterable[dict[str, Any]]) -> str:
    """Hash canonical inventory rows incrementally without an authorization-size buffer."""
    digest = hashlib.sha256()
    for row in rows:
        raw = json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
        digest.update(len(raw).to_bytes(8, "big"))
        digest.update(raw)
    return digest.hexdigest()


def _read_json(path: Path, maximum: int, label: str, *, newline: bool = False) -> Any:
    try:
        raw = provenance._read_bounded_bytes(path, maximum, label)
        value = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, provenance.ProvenanceError) as error:
        _fail(f"{label} is malformed: {error}")
    if newline:
        _require(raw == _canonical(value) + b"\n", f"{label} is not canonical")
    else:
        _require(raw in {_canonical(value), _canonical(value) + b"\n"}, f"{label} is not canonical")
    return value


def _private_dir(path: Path, label: str, *, create: bool = False) -> None:
    _require(path.is_absolute(), f"{label} must be absolute")
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"{label} must be a real directory")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, f"{label} is not private or owner-controlled")


def _external_dir(path: Path, repository_root: Path, label: str, *, create: bool = False) -> None:
    _private_dir(path, label, create=create)
    try:
        path.resolve().relative_to(repository_root.resolve())
    except ValueError:
        return
    _fail(f"{label} must be outside the mutable checkout")


def _paths_overlap(left: Path, right: Path) -> bool:
    left_resolved = left.resolve()
    right_resolved = right.resolve()
    try:
        left_resolved.relative_to(right_resolved)
        return True
    except ValueError:
        try:
            right_resolved.relative_to(left_resolved)
            return True
        except ValueError:
            return False


def _require_disjoint(left: Path, right: Path, label: str) -> None:
    _require(not _paths_overlap(left, right), f"custody roots overlap: {label}")


def _safe_ancestors(path: Path, label: str) -> None:
    current = path if path.exists() else path.parent
    depth = 0
    while True:
        try:
            metadata = os.lstat(current)
        except OSError as error:
            _fail(f"{label} ancestor is unavailable: {error}")
        _require(not stat.S_ISLNK(metadata.st_mode), f"{label} ancestor is a symlink")
        depth += 1
        _require(depth <= 64, f"{label} ancestor chain is unbounded")
        if current.parent == current:
            break
        current = current.parent


def _private_file(path: Path, label: str) -> None:
    _safe_ancestors(path, label)
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"{label} is unavailable: {error}")
    _require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode) and metadata.st_nlink == 1, f"{label} must be a private regular file")
    if os.name == "posix":
        _require(metadata.st_uid == os.geteuid() and stat.S_IMODE(metadata.st_mode) & 0o077 == 0, f"{label} is not private or owner-controlled")


def _stable_file(path: Path, maximum: int, label: str) -> tuple[bytes, os.stat_result]:
    try:
        before = os.lstat(path)
        _require(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode), f"{label} must be a regular file")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
        try:
            opened = os.fstat(descriptor)
            _require((opened.st_dev, opened.st_ino, opened.st_size) == (before.st_dev, before.st_ino, before.st_size), f"{label} changed during open")
            _require(opened.st_size <= maximum, f"{label} exceeds its bound")
            chunks: list[bytes] = []
            remaining = opened.st_size
            while remaining:
                chunk = os.read(descriptor, min(1024 * 1024, remaining))
                _require(chunk, f"{label} was truncated during read")
                chunks.append(chunk)
                remaining -= len(chunk)
            after = os.fstat(descriptor)
        finally:
            os.close(descriptor)
        _require((after.st_dev, after.st_ino, after.st_size) == (opened.st_dev, opened.st_ino, opened.st_size), f"{label} changed during read")
        return b"".join(chunks), before
    except OSError as error:
        _fail(f"{label} cannot be read safely: {error}")


def _stream_file(path: Path, maximum: int, label: str, *, output: Any = None) -> tuple[str, int, os.stat_result]:
    """Hash a stable regular file without retaining its contents in memory."""
    try:
        before = os.lstat(path)
        _require(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode), f"{label} must be a regular file")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
        digest = hashlib.sha256()
        total = 0
        try:
            opened = os.fstat(descriptor)
            _require((opened.st_dev, opened.st_ino, opened.st_size) == (before.st_dev, before.st_ino, before.st_size), f"{label} changed during open")
            _require(opened.st_size <= maximum, f"{label} exceeds its bound")
            while True:
                chunk = os.read(descriptor, min(1024 * 1024, maximum - total + 1))
                if not chunk:
                    break
                total += len(chunk)
                _require(total <= maximum, f"{label} exceeds its bound")
                digest.update(chunk)
                if output is not None:
                    output.write(chunk)
            after = os.fstat(descriptor)
        finally:
            os.close(descriptor)
        _require((after.st_dev, after.st_ino, after.st_size) == (opened.st_dev, opened.st_ino, opened.st_size) and total == opened.st_size, f"{label} changed during read")
        return digest.hexdigest(), total, before
    except OSError as error:
        _fail(f"{label} cannot be read safely: {error}")


def _fsync_directory(path: Path, *, required: bool) -> None:
    if os.name != "posix":
        if required:
            _fail("directory durability is unavailable on this platform")
        return
    descriptor = None
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
        os.fsync(descriptor)
    except OSError as error:
        if required:
            _fail(f"directory fsync failed: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def _fsync_tree(path: Path, *, required: bool) -> None:
    def visit(current: Path) -> None:
        for entry in sorted(current.iterdir(), key=lambda item: item.name):
            metadata = os.lstat(entry)
            if stat.S_ISDIR(metadata.st_mode):
                visit(entry)
            elif stat.S_ISREG(metadata.st_mode):
                if os.name == "posix":
                    descriptor = os.open(entry, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                    try:
                        os.fsync(descriptor)
                    finally:
                        os.close(descriptor)
            elif stat.S_ISLNK(metadata.st_mode):
                target = os.readlink(entry)
                _require(target and not os.path.isabs(target) and "\\" not in target, f"runtime symlink target is unsafe: {entry}")
            else:
                _fail(f"runtime tree contains an unsupported entry type: {entry}")
        _fsync_directory(current, required=required)
    visit(path)


def _runtime_rows(root: Path, *, maximum_bytes: int, maximum_entries: int) -> tuple[list[dict[str, Any]], int]:
    _private_dir(root, "runtime material")
    rows: list[dict[str, Any]] = []
    total_bytes = 0
    for current, directories, files in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        directories[:] = sorted(directories)
        files[:] = sorted(files)
        for name in directories + files:
            path = current_path / name
            relative = path.relative_to(root).as_posix()
            metadata = os.lstat(path)
            if stat.S_ISDIR(metadata.st_mode):
                rows.append({"path": relative, "kind": "directory", "mode": _runtime_directory_mode(metadata)})
            elif stat.S_ISLNK(metadata.st_mode):
                target = os.readlink(path)
                _require(target and not os.path.isabs(target) and "\\" not in target, f"runtime symlink target is unsafe: {relative}")
                resolved = (path.parent / target).resolve()
                try:
                    resolved.relative_to(root.resolve())
                except ValueError:
                    _fail(f"runtime symlink escapes its root: {relative}")
                rows.append({"path": relative, "kind": "symlink", "mode": stat.S_IMODE(metadata.st_mode), "target": target})
            elif stat.S_ISREG(metadata.st_mode):
                digest, size, opened = _stream_file(path, maximum_bytes - total_bytes, f"runtime file {relative}")
                total_bytes += size
                rows.append({"path": relative, "kind": "file", "mode": stat.S_IMODE(opened.st_mode), "bytes": size, "sha256": digest})
            else:
                _fail(f"runtime material contains an unsupported entry type: {relative}")
            _require(len(rows) <= maximum_entries, "runtime material exceeds the entry bound")
            _require(total_bytes <= maximum_bytes, "runtime material exceeds the byte bound")
    rows.sort(key=lambda item: item["path"])
    return rows, total_bytes


def _integrity(root: Path, *, maximum_bytes: int = MAX_RUNTIME_BYTES, maximum_entries: int = MAX_RUNTIME_ENTRIES) -> dict[str, Any]:
    rows, total_bytes = _runtime_rows(root, maximum_bytes=maximum_bytes, maximum_entries=maximum_entries)
    return {"tree_sha256": _inventory_digest(rows), "bytes": total_bytes, "entries": len(rows)}


def _runtime_directory_mode(metadata: os.stat_result) -> int:
    """Return comparable directory permissions on native Windows and Linux."""
    return 0o755 if os.name != "posix" else stat.S_IMODE(metadata.st_mode)


def _runtime_executable(path: Path) -> bool:
    """Check a Linux runtime entrypoint without treating Windows mode bits as authoritative."""
    if os.name == "posix":
        return bool(stat.S_IMODE(path.stat().st_mode) & 0o111)
    try:
        with path.open("rb") as stream:
            return stream.read(2) == b"#!"
    except OSError:
        return False


def _validate_legacy_runtime_contents(root: Path, startup: dict[str, Any]) -> None:
    """Require the concrete restart inputs, not a caller's file-presence claim."""
    entrypoint = startup.get("entrypoint") if isinstance(startup, dict) else None
    startup_relative = entrypoint if entrypoint in {"startup/container-start.sh", "ops/deploy/container-start.sh"} else ""
    _require(startup_relative, "legacy startup entrypoint is not the repository runtime wrapper")
    required_files = (
        "dist/ClashCookies.js",
        "node_modules/@prisma/client/default.js",
        "node_modules/.prisma/client/index.js",
        "node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node",
        "node_modules/prisma/build/index.js",
        "prisma/schema.prisma",
        "package.json",
        "yarn.lock",
        startup_relative,
    )
    for relative in required_files:
        path = root / relative
        _require(path.is_file() and not path.is_symlink(), f"legacy runtime is missing required regular input: {relative}")
        _require(path.stat().st_size > 0, f"legacy runtime required input is empty: {relative}")
    package_raw, _ = _stable_file(root / "package.json", 4 * 1024 * 1024, "legacy package.json")
    try:
        package = json.loads(package_raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"legacy package.json is malformed: {error}")
    _require(isinstance(package, dict) and isinstance(package.get("scripts"), dict) and isinstance(package["scripts"].get("start:runtime"), str) and package["scripts"]["start:runtime"], "legacy package/startup contract is incomplete")
    startup_path = root / startup_relative
    _require(_runtime_executable(startup_path), "legacy startup input is not executable")
    migrations = root / "prisma/migrations"
    _require(migrations.is_dir() and any(path.is_file() and path.name == "migration.sql" for path in migrations.rglob("migration.sql")), "legacy runtime has no Prisma migration material")
    prisma_link = root / "node_modules/.bin/prisma"
    _require(prisma_link.is_symlink(), "legacy runtime Prisma CLI entry is not a symlink")
    target = prisma_link.resolve()
    _require(target.is_file() and _runtime_executable(target), "legacy runtime Prisma CLI symlink target is not executable")


def _publish_directory_no_replace(source: Path, destination: Path, *, durable: bool) -> None:
    _require(not destination.exists() and not destination.is_symlink(), f"publication destination already exists: {destination}")
    if os.name == "posix" and hasattr(ctypes.CDLL(None), "syscall"):
        libc = ctypes.CDLL(None, use_errno=True)
        syscall = libc.syscall
        syscall.restype = ctypes.c_long
        # Linux x86_64 and arm64 both use these stable syscall numbers.
        number = 316 if os.uname().machine in {"x86_64", "amd64"} else 276
        result = syscall(number, ctypes.c_int(-100), ctypes.c_char_p(os.fsencode(source)), ctypes.c_int(-100), ctypes.c_char_p(os.fsencode(destination)), ctypes.c_uint(1))
        if result != 0:
            error = ctypes.get_errno()
            if error == errno.EEXIST:
                _fail("immutable publication destination appeared during no-replacement publication")
            _fail(f"immutable directory publication failed: {os.strerror(error)}")
    else:
        _require(not durable, "descriptor-safe no-replacement publication is unavailable on this platform")
        try:
            os.rename(source, destination)
        except OSError as error:
            _fail(f"immutable directory publication failed: {error}")
    _fsync_directory(destination, required=durable)
    _fsync_directory(destination.parent, required=durable)


def _write_private(path: Path, value: Any, *, durable: bool) -> None:
    payload = _canonical(value) + b"\n"
    temporary = path.parent / f".{path.name}.tmp-{os.getpid()}-{time.time_ns()}"
    descriptor = None
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        os.write(descriptor, payload)
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = None
        os.link(temporary, path)
        temporary.unlink(missing_ok=True)
        _fsync_directory(path.parent, required=durable)
    except FileExistsError:
        _fail(f"metadata destination already exists: {path}")
    except OSError as error:
        _fail(f"metadata publication failed: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)
        temporary.unlink(missing_ok=True)


def _safe_component(path: Path, label: str) -> None:
    _require(path.is_absolute(), f"{label} must be absolute")
    metadata = os.lstat(path)
    _require(not stat.S_ISLNK(metadata.st_mode), f"{label} must not be a symlink")
    _require(stat.S_ISDIR(metadata.st_mode) or stat.S_ISREG(metadata.st_mode), f"{label} must be a directory or regular file")


def _volume_relative_path(raw_name: str) -> str:
    _require(isinstance(raw_name, str) and raw_name and "\x00" not in raw_name and "\\" not in raw_name, "Docker volume archive entry name is malformed")
    _require(not raw_name.startswith("/"), "Docker volume archive entry is absolute")
    normalized = posixpath.normpath(raw_name)
    parts = PurePosixPath(normalized).parts
    _require(".." not in parts, "Docker volume archive entry escapes its root")
    if normalized in {"", "."}:
        return ""
    return "/".join(parts)


def _volume_link_target(relative: str, target: str) -> str:
    _require(isinstance(target, str) and target and "\x00" not in target and "\\" not in target and not target.startswith("/"), f"Docker volume symlink is unsafe: {relative}")
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(relative), target))
    _require(resolved not in {"", ".", ".."} and not resolved.startswith("../"), f"Docker volume symlink escapes its root: {relative}")
    return target


def _volume_tar_command(image: str, name: str, helper_name: str) -> list[str]:
    _require(isinstance(image, str) and "@sha256:" in image, "Docker volume reader image is not digest-pinned")
    _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", name or "") is not None, "Docker volume name is malformed")
    _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", helper_name or "") is not None, "Docker volume helper name is malformed")
    return [
        "docker", "run", "--name", helper_name, "--rm", "--pull=never", "--read-only", "--network", "none",
        "--cap-drop=ALL", "--security-opt", "no-new-privileges",
        "--mount", f"type=volume,source={name},target=/source,readonly",
        "--entrypoint", "tar", image, "-C", "/source", "-cf", "-", ".",
    ]


def _cleanup_volume_helper(helper_name: str) -> None:
    try:
        result = subprocess.run(
            ["docker", "rm", "--force", helper_name],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"Docker read-only volume helper cleanup failed: {error}")
    diagnostics = f"{result.stdout}\n{result.stderr}".strip()
    if result.returncode != 0 and "no such container" not in diagnostics.lower():
        _fail(f"Docker read-only volume helper cleanup failed: {diagnostics[-512:]}")


def _run_volume_tar(image: str, name: str, consumer: Any) -> Any:
    helper_name = f"clashcookies-legacy-volume-reader-{os.getpid()}-{time.time_ns()}"
    deadline = time.monotonic() + MAX_VOLUME_TAR_SECONDS
    process: subprocess.Popen[bytes] | None = None
    stderr_thread: threading.Thread | None = None
    watchdog_thread: threading.Thread | None = None
    stop_watchdog = threading.Event()
    timed_out = threading.Event()
    stderr_buffer = bytearray()
    primary_error: BaseException | None = None
    cleanup_error: BaseException | None = None
    result: Any = None

    def drain_stderr() -> None:
        assert process is not None and process.stderr is not None
        try:
            while True:
                chunk = process.stderr.read(64 * 1024)
                if not chunk:
                    return
                if len(stderr_buffer) < 64 * 1024:
                    stderr_buffer.extend(chunk[: 64 * 1024 - len(stderr_buffer)])
        except (OSError, ValueError):
            return

    def enforce_deadline() -> None:
        remaining = deadline - time.monotonic()
        if remaining > 0 and stop_watchdog.wait(remaining):
            return
        timed_out.set()
        if process is not None and process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass

    try:
        try:
            process = subprocess.Popen(_volume_tar_command(image, name, helper_name), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except OSError as error:
            _fail(f"Docker read-only volume access is unavailable: {error}")
        assert process.stdout and process.stderr
        stderr_thread = threading.Thread(target=drain_stderr, name="clashcookies-volume-stderr", daemon=True)
        stderr_thread.start()
        watchdog_thread = threading.Thread(target=enforce_deadline, name="clashcookies-volume-deadline", daemon=True)
        watchdog_thread.start()
        try:
            with tarfile.open(fileobj=process.stdout, mode="r|", bufsize=512, errorlevel=2) as archive:
                result = consumer(archive)
            _require(not timed_out.is_set(), "Docker read-only volume access exceeded its bounded timeout")
            remaining = deadline - time.monotonic()
            _require(remaining > 0, "Docker read-only volume access exceeded its bounded timeout")
            try:
                return_code = process.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                timed_out.set()
                process.kill()
                _fail("Docker read-only volume access exceeded its bounded timeout")
            _require(not timed_out.is_set(), "Docker read-only volume access exceeded its bounded timeout")
            diagnostics = bytes(stderr_buffer).decode("utf-8", "replace")
            _require(return_code == 0, f"Docker read-only volume access failed: {diagnostics[-512:]}")
        except BaseException as error:
            primary_error = PreparationError("Docker read-only volume access exceeded its bounded timeout") if timed_out.is_set() else error
    finally:
        stop_watchdog.set()
        if process is not None:
            if process.poll() is None:
                try:
                    process.kill()
                except OSError:
                    pass
            try:
                process.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                pass
            if stderr_thread is not None:
                stderr_thread.join(timeout=1)
            try:
                if process.stdout is not None:
                    process.stdout.close()
                if process.stderr is not None:
                    process.stderr.close()
            except OSError:
                pass
        if watchdog_thread is not None:
            watchdog_thread.join(timeout=1)
        try:
            _cleanup_volume_helper(helper_name)
        except BaseException as error:
            cleanup_error = error
    if primary_error is not None:
        if cleanup_error is not None:
            raise PreparationError(f"{primary_error}; disposable Docker helper cleanup also failed: {cleanup_error}") from primary_error
        raise primary_error
    if cleanup_error is not None:
        raise cleanup_error
    return result


def _volume_snapshot(image: str, name: str) -> dict[str, Any]:
    def consume(archive: tarfile.TarFile) -> dict[str, Any]:
        rows: dict[str, dict[str, Any]] = {}
        total_bytes = 0
        total_entries = 0
        root_mode = 0o755
        for info in archive:
            relative = _volume_relative_path(info.name)
            _require(relative not in rows, f"Docker volume archive contains a duplicate entry: {relative or '.'}")
            mode = stat.S_IMODE(info.mode)
            _require(not info.mode & ~0o7777, f"Docker volume entry has unsupported permission bits: {relative or '.'}")
            if relative == "":
                _require(info.isdir(), "Docker volume archive root is not a directory")
                root_mode = mode
                rows[relative] = {"path": relative, "kind": "directory", "mode": mode}
            elif info.isdir():
                rows[relative] = {"path": relative, "kind": "directory", "mode": mode}
            elif info.isfile():
                extracted = archive.extractfile(info)
                _require(extracted is not None, f"Docker volume file cannot be read: {relative}")
                digest = hashlib.sha256()
                size = 0
                while True:
                    chunk = extracted.read(min(1024 * 1024, MAX_LEGACY_BYTES - size + 1))
                    if not chunk:
                        break
                    size += len(chunk)
                    total_bytes += len(chunk)
                    _require(size <= MAX_LEGACY_BYTES and total_bytes <= MAX_LEGACY_BYTES, "Docker volume exceeds bounded preservation limits")
                    digest.update(chunk)
                rows[relative] = {"path": relative, "kind": "file", "mode": mode, "bytes": size, "sha256": digest.hexdigest()}
            elif info.issym():
                rows[relative] = {"path": relative, "kind": "symlink", "mode": mode, "target": _volume_link_target(relative, info.linkname)}
            else:
                _fail(f"Docker volume contains an unsupported entry type: {relative or '.'}")
            total_entries += 1
            _require(total_entries <= MAX_LEGACY_ENTRIES, "Docker volume exceeds bounded preservation limits")
        if "" not in rows:
            rows[""] = {"path": "", "kind": "directory", "mode": root_mode}
            total_entries += 1
        for relative, row in rows.items():
            current = PurePosixPath(relative)
            for parent in current.parents:
                parent_name = "" if str(parent) == "." else str(parent)
                _require(parent_name in rows and rows[parent_name]["kind"] == "directory", f"Docker volume entry has a missing or non-directory parent: {relative}")
        ordered = [rows[key] for key in sorted(rows)]
        return {"rows": ordered, "bytes": total_bytes, "entries": len(ordered)}

    snapshot = _run_volume_tar(image, name, consume)
    snapshot["tree_sha256"] = _inventory_digest(snapshot["rows"])
    return snapshot


def _volume_rows_for_destination(snapshot: dict[str, Any], destination: str) -> list[dict[str, Any]]:
    rows = []
    for row in snapshot["rows"]:
        path = destination if row["path"] == "" else f"{destination}/{row['path']}"
        rows.append({**row, "path": path})
    return rows


def _volume_snapshot_bounds(snapshot: dict[str, Any], *, destination_root: Path) -> dict[str, int]:
    try:
        allocation_block = max(ALLOCATION_BLOCK_BYTES, int(os.statvfs(destination_root).f_frsize))
    except OSError as error:
        _fail(f"legacy destination filesystem allocation cannot be measured: {error}")
    allocated_bytes = 0
    destination_allocated_bytes = 0
    for row in snapshot["rows"]:
        logical = max(int(row.get("bytes", 0)), 1) if row["kind"] == "file" else 1
        allocated_bytes += ((logical + allocation_block - 1) // allocation_block) * allocation_block
        destination_allocated_bytes += ((logical + allocation_block - 1) // allocation_block) * allocation_block
    return {"bytes": int(snapshot["bytes"]), "allocated_bytes": allocated_bytes, "destination_allocated_bytes": destination_allocated_bytes, "entries": int(snapshot["entries"]), "inodes": int(snapshot["entries"])}


def _materialize_volume_snapshot(image: str, name: str, snapshot: dict[str, Any], target: Path) -> None:
    expected = {row["path"]: row for row in snapshot["rows"]}
    target.mkdir(mode=snapshot["rows"][0].get("mode", 0o700), parents=False, exist_ok=False)
    seen: set[str] = set()
    directories: list[Path] = [target]
    symlinks: list[tuple[Path, str]] = []

    def consume(archive: tarfile.TarFile) -> None:
        total_bytes = 0
        for info in archive:
            relative = _volume_relative_path(info.name)
            _require(relative in expected and relative not in seen, f"Docker volume changed during read: {relative or '.'}")
            expected_row = expected[relative]
            mode = stat.S_IMODE(info.mode)
            _require(info.isdir() == (expected_row["kind"] == "directory") and info.isfile() == (expected_row["kind"] == "file") and info.issym() == (expected_row["kind"] == "symlink") and mode == expected_row["mode"], f"Docker volume metadata changed during read: {relative or '.'}")
            seen.add(relative)
            if relative == "":
                continue
            path = target / Path(*relative.split("/"))
            parent = path.parent
            _require(parent.is_dir() and not parent.is_symlink(), f"Docker volume archive parent is unsafe: {relative}")
            if info.isdir():
                path.mkdir(mode=mode, exist_ok=False)
                directories.append(path)
            elif info.isfile():
                extracted = archive.extractfile(info)
                _require(extracted is not None, f"Docker volume file cannot be read: {relative}")
                descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
                digest = hashlib.sha256()
                size = 0
                try:
                    while True:
                        chunk = extracted.read(min(1024 * 1024, MAX_LEGACY_BYTES - size + 1))
                        if not chunk:
                            break
                        size += len(chunk)
                        total_bytes += len(chunk)
                        _require(size <= MAX_LEGACY_BYTES and total_bytes <= MAX_LEGACY_BYTES, "Docker volume exceeds bounded preservation limits")
                        digest.update(chunk)
                        pending = memoryview(chunk)
                        while pending:
                            pending = pending[os.write(descriptor, pending):]
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
                os.chmod(path, mode)
                _require(size == expected_row["bytes"] and digest.hexdigest() == expected_row["sha256"], f"Docker volume file changed during read: {relative}")
            else:
                symlinks.append((path, _volume_link_target(relative, info.linkname)))
        _require(seen == set(expected), "Docker volume contents changed during read")

    _run_volume_tar(image, name, consume)
    for path, target_value in symlinks:
        _require(not path.exists() and not path.is_symlink(), f"Docker volume symlink destination appeared: {path}")
        os.symlink(target_value, path)
    for directory in sorted(directories, key=lambda item: len(item.parts), reverse=True):
        os.chmod(directory, stat.S_IMODE(expected["" if directory == target else str(directory.relative_to(target).as_posix())]["mode"]))


def _copy_entry(source: Path, destination: Path, *, max_bytes: int, counters: dict[str, int], source_root: Path) -> None:
    metadata = os.lstat(source)
    _require(not stat.S_ISLNK(metadata.st_mode) or source != source_root, f"legacy source root is a symlink: {source}")
    if stat.S_ISDIR(metadata.st_mode):
        destination.mkdir(mode=stat.S_IMODE(metadata.st_mode), parents=False, exist_ok=False)
        for child in sorted(source.iterdir(), key=lambda item: item.name):
            _copy_entry(child, destination / child.name, max_bytes=max_bytes, counters=counters, source_root=source_root)
        os.chmod(destination, stat.S_IMODE(metadata.st_mode))
    elif stat.S_ISREG(metadata.st_mode):
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IMODE(metadata.st_mode))
        try:
            with os.fdopen(descriptor, "wb", closefd=False) as output:
                digest, size, opened = _stream_file(source, max_bytes - counters["bytes"], f"legacy source {source}", output=output)
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        os.chmod(destination, stat.S_IMODE(opened.st_mode))
        counters["bytes"] += size
    elif stat.S_ISLNK(metadata.st_mode):
        target = os.readlink(source)
        _require(target and not os.path.isabs(target) and "\\" not in target, f"legacy source symlink is unsafe: {source}")
        resolved = (source.parent / target).resolve()
        try:
            resolved.relative_to(source_root.resolve())
        except ValueError:
            _fail(f"legacy source symlink escapes its source root: {source}")
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.symlink(target, destination)
    else:
        _fail(f"legacy source contains an unsupported entry type: {source}")
    counters["entries"] += 1
    _require(counters["entries"] <= MAX_LEGACY_ENTRIES and counters["bytes"] <= max_bytes, "legacy source exceeds bounded preservation limits")


def _legacy_components(source: dict[str, Any], repository_root: Path) -> dict[str, Path]:
    _require(set(source) >= {"contract", "version", "container_id", "checkout_revision", "image", "image_digest", "platform", "startup", "components"}, "legacy source evidence is incomplete")
    _require(source["contract"] == LEGACY_SOURCE_CONTRACT and source["version"] == LEGACY_SOURCE_VERSION, "legacy source evidence contract is unsupported")
    _require(isinstance(source["container_id"], str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", source["container_id"]), "legacy container identity is malformed")
    _require(isinstance(source["checkout_revision"], str) and GIT_SHA_RE.fullmatch(source["checkout_revision"]), "legacy checkout revision is not an exact SHA")
    _require(isinstance(source["platform"], str) and source["platform"] == "linux/amd64", "legacy runtime platform is unsupported")
    _require(isinstance(source["image"], str) and "@sha256:" in source["image"], "legacy image identity must be digest-pinned")
    image_digest = source["image"].rsplit("@", 1)[1]
    _require(source["image_digest"] == image_digest and bool(re.fullmatch(r"sha256:[0-9a-f]{64}", image_digest)), "legacy image digest does not match the exact image identity")
    startup = source["startup"]
    _require(isinstance(startup, dict) and startup.get("prebuilt") is True and startup.get("migrations") == "deferred" and isinstance(startup.get("entrypoint"), str) and startup["entrypoint"], "legacy startup contract is incomplete")
    components = source["components"]
    _require(isinstance(components, dict), "legacy runtime components are missing")
    aliases = {"package_json": "package.json", "yarn_lock": "yarn.lock", "container_start": "startup/container-start.sh"}
    required = {"dist", "node_modules", "prisma", "package.json", "yarn.lock", "startup"}
    mount_destinations = source.get("mount_destinations")
    if not isinstance(mount_destinations, dict):
        mount_destinations = {}
    normalized: dict[str, Path] = {}
    for raw_name, value in components.items():
        name = aliases.get(raw_name, raw_name)
        destination = "startup/container-start.sh" if name == "startup" else name
        if isinstance(value, dict):
            _require(set(value) == {"source", "destination"}, f"legacy component {raw_name} is malformed")
            destination = value["destination"]
            value = value["source"]
        _require(isinstance(value, str) and isinstance(destination, str) and destination and ".." not in Path(destination).parts and not Path(destination).is_absolute(), f"legacy component {raw_name} is malformed")
        path = Path(value)
        claim = mount_destinations.get(destination)
        if not isinstance(claim, dict) or claim.get("type") != "volume":
            _safe_component(path, f"legacy component {raw_name}")
        else:
            _require(path.is_absolute(), f"legacy volume component {raw_name} must be absolute")
        _require(destination not in normalized, f"legacy source has an ambiguous component destination: {destination}")
        normalized[destination] = path
    allowed = {"dist", "node_modules", "prisma", "package.json", "yarn.lock", "startup/container-start.sh", "ops/deploy/container-start.sh"}
    _require(set(normalized) >= allowed - {"startup/container-start.sh", "ops/deploy/container-start.sh"}, "legacy source does not describe the bounded restartable runtime")
    _require(len(set(normalized) & {"startup/container-start.sh", "ops/deploy/container-start.sh"}) == 1, "legacy source must describe exactly one runtime startup wrapper")
    return normalized


def _mapped_integrity(components: dict[str, Path], volume_snapshots: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    rows_by_path: dict[str, dict[str, Any]] = {}
    total_bytes = 0
    total_entries = 0

    def add_synthesized_parents(destination: str) -> None:
        parts = destination.split("/")
        for index in range(1, len(parts)):
            parent = "/".join(parts[:index])
            # Windows does not expose POSIX directory mode changes through
            # chmod.  Development-side integrity must compare the native
            # representation while the Linux receiver still requires 0700.
            rows_by_path.setdefault(parent, {"path": parent, "kind": "directory", "mode": 0o700 if os.name == "posix" else 0o755})

    def visit(source: Path, destination: str, source_root: Path) -> None:
        nonlocal total_bytes, total_entries
        metadata = os.lstat(source)
        if stat.S_ISDIR(metadata.st_mode):
            rows_by_path[destination] = {"path": destination, "kind": "directory", "mode": _runtime_directory_mode(metadata)}
            for child in sorted(source.iterdir(), key=lambda item: item.name):
                visit(child, f"{destination}/{child.name}", source_root)
        elif stat.S_ISREG(metadata.st_mode):
            digest, size, opened = _stream_file(source, MAX_LEGACY_BYTES - total_bytes, f"legacy source {source}")
            total_bytes += size
            rows_by_path[destination] = {"path": destination, "kind": "file", "mode": stat.S_IMODE(opened.st_mode), "bytes": size, "sha256": digest}
        elif stat.S_ISLNK(metadata.st_mode):
            target = os.readlink(source)
            _require(target and not os.path.isabs(target) and "\\" not in target, f"legacy source symlink is unsafe: {source}")
            resolved = (source.parent / target).resolve()
            try:
                resolved.relative_to(source_root.resolve())
            except ValueError:
                _fail(f"legacy source symlink escapes its source root: {source}")
            rows_by_path[destination] = {"path": destination, "kind": "symlink", "mode": stat.S_IMODE(metadata.st_mode), "target": target}
        else:
            _fail(f"legacy source contains an unsupported entry type: {source}")
        total_entries += 1
        _require(total_entries <= MAX_LEGACY_ENTRIES and total_bytes <= MAX_LEGACY_BYTES, "legacy source exceeds bounded inventory limits")

    for destination, source in sorted(components.items()):
        add_synthesized_parents(destination)
        snapshot = (volume_snapshots or {}).get(destination)
        if snapshot is not None:
            for row in _volume_rows_for_destination(snapshot, destination):
                rows_by_path[row["path"]] = row
                if row["kind"] == "file":
                    total_bytes += int(row["bytes"])
            continue
        visit(source, destination, source if source.is_dir() else source.parent)
    rows = sorted(rows_by_path.values(), key=lambda item: item["path"])
    total_entries = len(rows)
    _require(total_entries <= MAX_LEGACY_ENTRIES, "legacy source exceeds bounded inventory limits")
    return {"tree_sha256": _inventory_digest(rows), "bytes": total_bytes, "entries": total_entries}


def _mapped_bounds(components: dict[str, Path], *, destination_root: Path | None = None, volume_snapshots: dict[str, dict[str, Any]] | None = None) -> dict[str, int]:
    """Bound source allocation needs without copying or hashing source bytes."""
    total_bytes = 0
    allocated_bytes = 0
    destination_allocated_bytes = 0
    total_entries = 0
    temporary_access_bytes = 0
    temporary_access_inodes = 0
    synthesized_parents: set[str] = set()
    allocation_block = ALLOCATION_BLOCK_BYTES
    if destination_root is not None and hasattr(os, "statvfs"):
        try:
            allocation_block = max(ALLOCATION_BLOCK_BYTES, int(os.statvfs(destination_root).f_frsize))
        except OSError:
            _fail("legacy destination filesystem allocation cannot be measured")

    for destination in components:
        parts = destination.split("/")
        synthesized_parents.update("/".join(parts[:index]) for index in range(1, len(parts)))

    def visit(source: Path, source_root: Path, destination: str) -> None:
        nonlocal total_bytes, allocated_bytes, destination_allocated_bytes, total_entries
        metadata = os.lstat(source)
        entry_allocated = int(getattr(metadata, "st_blocks", 0)) * 512
        if entry_allocated <= 0:
            entry_allocated = max(int(metadata.st_size), 1)
        allocated_bytes += entry_allocated
        logical = max(int(metadata.st_size), 1) if stat.S_ISREG(metadata.st_mode) else 1
        destination_allocated_bytes += ((logical + allocation_block - 1) // allocation_block) * allocation_block
        if stat.S_ISDIR(metadata.st_mode):
            for child in sorted(source.iterdir(), key=lambda item: item.name):
                visit(child, source_root, f"{destination}/{child.name}")
        elif stat.S_ISREG(metadata.st_mode):
            total_bytes += metadata.st_size
        elif stat.S_ISLNK(metadata.st_mode):
            target = os.readlink(source)
            _require(target and not os.path.isabs(target) and "\\" not in target, f"legacy source symlink is unsafe: {source}")
            try:
                (source.parent / target).resolve().relative_to(source_root.resolve())
            except ValueError:
                _fail(f"legacy source symlink escapes its source root: {source}")
        else:
            _fail(f"legacy source contains an unsupported entry type: {source}")
        total_entries += 1
        _require(total_entries <= MAX_LEGACY_ENTRIES and total_bytes <= MAX_LEGACY_BYTES, "legacy source exceeds bounded admission limits")

    for destination, source in components.items():
        snapshot = (volume_snapshots or {}).get(destination)
        if snapshot is not None:
            bounds = _volume_snapshot_bounds(snapshot, destination_root=destination_root or source.parent)
            total_bytes += bounds["bytes"]
            allocated_bytes += bounds["allocated_bytes"]
            destination_allocated_bytes += bounds["destination_allocated_bytes"]
            total_entries += bounds["entries"]
            temporary_access_bytes += bounds["destination_allocated_bytes"]
            temporary_access_inodes += bounds["inodes"]
            continue
        visit(source, source if source.is_dir() else source.parent, destination)
    total_entries += len(synthesized_parents)
    allocated_bytes += len(synthesized_parents) * 4096
    destination_allocated_bytes += len(synthesized_parents) * allocation_block
    _require(total_entries <= MAX_LEGACY_ENTRIES, "legacy source exceeds bounded admission limits")
    return {"bytes": total_bytes, "allocated_bytes": allocated_bytes, "destination_allocated_bytes": destination_allocated_bytes, "entries": total_entries, "inodes": total_entries, "temporary_access_bytes": temporary_access_bytes, "temporary_access_inodes": temporary_access_inodes}


def _preparation_storage_requirements(
    identity: dict[str, Any],
    candidate_measurement: dict[str, int],
    source_estimate: dict[str, int],
    image_observation: dict[str, Any],
    legacy_image_observation: dict[str, Any],
) -> dict[str, int]:
    """Account for exact candidate material without reserving global maxima."""
    candidate_runtime_bytes = int(candidate_measurement["extracted_allocation_bytes"])
    candidate_entries = int(candidate_measurement["entries"])
    source_allocated = int(source_estimate.get("destination_allocated_bytes", source_estimate["allocated_bytes"]))
    source_inodes = int(source_estimate["inodes"])
    candidate_image_bytes = int(image_observation["bytes"])
    candidate_digest = str(image_observation["digest"])
    legacy_digest = str(legacy_image_observation.get("digest", ""))
    # The incumbent image is already allocated and protected. A candidate
    # using the same exact digest adds no image storage; a different candidate
    # image contributes only its observed allocation once.
    new_image_bytes = 0 if candidate_digest == legacy_digest else candidate_image_bytes
    sidecars = int(candidate_measurement.get("validation_sidecar_bytes", 0))
    temporary_bytes = int(identity["artifact_service_zip_bytes"]) + (2 * int(identity["archive_bytes"])) + sidecars + int(source_estimate.get("temporary_access_bytes", 0))
    persistent_bytes = candidate_runtime_bytes + source_allocated + new_image_bytes + (4 * 1024 * 1024)
    return {
        "temporary_bytes": temporary_bytes,
        "persistent_bytes": persistent_bytes,
        "incremental_preservation_bytes": 0,
        "temporary_inodes": retention.DEFAULT_TEMP_INODES + 8 + int(source_estimate.get("temporary_access_inodes", 0)),
        "persistent_inodes": retention.DEFAULT_PERSISTENT_INODES + candidate_entries + source_inodes,
        "candidate_runtime_bytes": candidate_runtime_bytes,
        "new_image_bytes": new_image_bytes,
    }


def _preparation_measurement_requirements(
    identity: dict[str, Any],
    source_estimate: dict[str, int],
    image_observation: dict[str, Any],
    legacy_image_observation: dict[str, Any],
) -> dict[str, int]:
    """Reserve only authenticated archive-measurement copies before probing."""
    candidate_digest = str(image_observation["digest"])
    legacy_digest = str(legacy_image_observation.get("digest", ""))
    new_image_bytes = 0 if candidate_digest == legacy_digest else int(image_observation["bytes"])
    legacy_copy_bytes = int(source_estimate.get("destination_allocated_bytes", source_estimate["allocated_bytes"]))
    return {
        "temporary_bytes": int(identity["artifact_service_zip_bytes"]) + (2 * int(identity["archive_bytes"])) + PREPARATION_VALIDATION_SIDECAR_BYTES + int(source_estimate.get("temporary_access_bytes", 0)),
        "persistent_bytes": legacy_copy_bytes + new_image_bytes + (4 * 1024 * 1024),
        "incremental_preservation_bytes": 0,
        "temporary_inodes": retention.DEFAULT_TEMP_INODES + 8 + int(source_estimate.get("temporary_access_inodes", 0)),
        "persistent_inodes": retention.DEFAULT_PERSISTENT_INODES + int(source_estimate["inodes"]),
    }


def _assert_preparation_measurement_storage(
    storage_paths: list[Path],
    publication_root: Path,
    identity: dict[str, Any],
    source_estimate: dict[str, int],
    image_observation: dict[str, Any],
    legacy_image_observation: dict[str, Any],
    database_headroom_bytes: int,
    host_headroom_bytes: int,
) -> None:
    requirements = _preparation_measurement_requirements(identity, source_estimate, image_observation, legacy_image_observation)
    _assert_preparation_storage_admission(storage_paths, publication_root, requirements, database_headroom_bytes, host_headroom_bytes, "candidate archive measurement storage admission is insufficient")


def _assert_preparation_storage_admission(
    storage_paths: list[Path],
    publication_root: Path,
    requirements: dict[str, int],
    database_headroom_bytes: int,
    host_headroom_bytes: int,
    failure_message: str,
) -> None:
    assessment = retention.assess_storage(
        storage_paths,
        temporary_bytes=requirements["temporary_bytes"],
        persistent_bytes=requirements["persistent_bytes"],
        preserved_runtime_bytes=retention.retained_bytes(publication_root),
        incremental_preservation_bytes=requirements["incremental_preservation_bytes"],
        database_headroom_bytes=database_headroom_bytes,
        host_headroom_bytes=host_headroom_bytes,
        temporary_inodes=requirements["temporary_inodes"],
        persistent_inodes=requirements["persistent_inodes"],
    )
    _require(assessment.status == "PASS", failure_message)


def _assert_preparation_retained_verification_storage(
    storage_paths: list[Path],
    publication_root: Path,
    identity: dict[str, Any],
    source_estimate: dict[str, int],
    image_observation: dict[str, Any],
    legacy_image_observation: dict[str, Any],
    database_headroom_bytes: int,
    host_headroom_bytes: int,
) -> None:
    requirements = _preparation_measurement_requirements(identity, source_estimate, image_observation, legacy_image_observation)
    # verify_retained_offline creates the extracted archive under publication
    # storage and run_gh_attestation_verify snapshots the trusted root under
    # the system temporary filesystem. These copies happen before archive
    # measurement, so the first gate must protect their peak as well.
    requirements["temporary_bytes"] = int(identity["archive_bytes"]) + provenance.MAX_BUNDLE_BYTES + int(source_estimate.get("temporary_access_bytes", 0))
    _assert_preparation_storage_admission(storage_paths, publication_root, requirements, database_headroom_bytes, host_headroom_bytes, "retained artifact verification storage admission is insufficient")


def _wrapper_tree_digest(root: Path) -> str:
    """Reproduce deploy-prod.sh's bounded digest_tree contract."""
    files: list[tuple[str, Path]] = []
    for current, _directories, names in os.walk(root, topdown=True, followlinks=False):
        for name in sorted(names):
            path = Path(current) / name
            metadata = os.lstat(path)
            if stat.S_ISREG(metadata.st_mode) and name != ".clashcookies-artifact":
                files.append((path.relative_to(root).as_posix(), path))
    digest = hashlib.sha256()
    total = 0
    for relative, path in sorted(files):
        file_digest, size, _ = _stream_file(path, MAX_LEGACY_BYTES - total, f"legacy wrapper digest input {relative}")
        total += size
        digest.update(f"{file_digest}  {relative}\n".encode("utf-8"))
        _require(total <= MAX_LEGACY_BYTES, "legacy wrapper digest inputs exceed the preservation bound")
    return digest.hexdigest()


def _read_legacy_runtime_marker(path: Path, expected_revision: str) -> dict[str, str]:
    try:
        metadata = os.lstat(path)
    except OSError as error:
        _fail(f"legacy runtime identity marker is unavailable: {path}: {error}")
    _require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"legacy runtime identity marker is not a private regular file: {path}")
    raw, _ = _stable_file(path, 64 * 1024, "legacy runtime identity marker")
    match = re.fullmatch(rb"revision=([0-9a-f]{40})\ndist_digest=([0-9a-f]{64})\nnode_modules_digest=([0-9a-f]{64})\n", raw)
    _require(match is not None, f"legacy runtime identity marker is malformed: {path}")
    values = {"revision": match.group(1).decode("ascii"), "dist_digest": match.group(2).decode("ascii"), "node_modules_digest": match.group(3).decode("ascii")}
    _require(values["revision"] == expected_revision, f"legacy runtime marker revision does not match the observed checkout revision: {path}")
    return values


def _validate_legacy_runtime_revision_markers(runtime: Path, expected_revision: str) -> None:
    """Require both exact deploy-prod.sh markers and corroborate their digests."""
    _require(GIT_SHA_RE.fullmatch(expected_revision) is not None, "legacy checkout revision is malformed")
    marker_paths = (runtime / "dist/.clashcookies-artifact", runtime / "node_modules/.clashcookies-artifact")
    values = [_read_legacy_runtime_marker(marker, expected_revision) for marker in marker_paths]
    _require(values[0] == values[1], "legacy runtime overlay markers contradict one another")
    _require(values[0]["dist_digest"] == _wrapper_tree_digest(runtime / "dist"), "legacy dist wrapper digest does not match the observed overlay")
    _require(values[0]["node_modules_digest"] == _wrapper_tree_digest(runtime / "node_modules"), "legacy node_modules wrapper digest does not match the observed overlay")


def _legacy_custody_ref(digest: str) -> str:
    return f"clashcookies/legacy-custody:{digest.removeprefix('sha256-').replace(':', '-')[:128]}"


def _inspect_legacy_custody_anchor(name: str) -> dict[str, Any] | None:
    try:
        result = subprocess.run(["docker", "container", "inspect", "--format", "{{json .}}", name], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"legacy exact image custody anchor inspection failed: {error}")
    if result.returncode != 0:
        return None
    try:
        value = json.loads(result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"legacy exact image custody anchor inspection is malformed: {error}")
    _require(isinstance(value, dict), "legacy exact image custody anchor inspection is malformed")
    return value


def _protect_legacy_image_custody(observation: dict[str, Any]) -> dict[str, Any]:
    """Create exact no-replacement image custody after operation ownership."""
    image_id = observation.get("image_id")
    digest = observation.get("image_digest")
    image_bytes = observation.get("image_bytes")
    _require(isinstance(image_id, str) and image_id and isinstance(digest, str) and isinstance(image_bytes, int) and image_bytes > 0, "legacy image observation is incomplete for custody")
    protected_ref = _legacy_custody_ref(digest)
    try:
        tag_result = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", protected_ref], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"legacy protected image inspection failed: {error}")
    tagged: dict[str, Any] | None = None
    if tag_result.returncode == 0:
        try:
            tagged = json.loads(tag_result.stdout)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            _fail(f"legacy protected image inspection is malformed: {error}")
        _require(isinstance(tagged, dict) and tagged.get("Id") == image_id, "existing legacy protected image tag conflicts with the observed image")
    protected_name = f"clashcookies-legacy-custody-{digest.split(':', 1)[1][:32]}"
    anchor = _inspect_legacy_custody_anchor(protected_name)
    if anchor is not None:
        _require(anchor.get("Name") == "/" + protected_name and anchor.get("Image") == image_id, "existing legacy custody anchor conflicts with the observed image")
    if tagged is None:
        try:
            tagged_result = subprocess.run(["docker", "image", "tag", image_id, protected_ref], capture_output=True, text=True, timeout=20, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            _fail(f"legacy protected image custody failed: {error}")
        _require(tagged_result.returncode == 0, "legacy exact image could not be durably protected")
        tagged_result = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", protected_ref], capture_output=True, text=True, timeout=20, check=False)
        _require(tagged_result.returncode == 0, "legacy protected image is unavailable after custody creation")
        try:
            tagged = json.loads(tagged_result.stdout)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            _fail(f"legacy protected image inspection is malformed after custody creation: {error}")
        _require(isinstance(tagged, dict) and tagged.get("Id") == image_id, "legacy protected image identity changed during custody creation")
    if anchor is None:
        try:
            anchor_result = subprocess.run(["docker", "container", "create", "--name", protected_name, protected_ref, "true"], capture_output=True, text=True, timeout=20, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            _fail(f"legacy exact image custody anchor creation failed: {error}")
        _require(anchor_result.returncode == 0, "legacy exact image custody anchor could not be created")
        anchor = _inspect_legacy_custody_anchor(protected_name)
    _require(isinstance(tagged, dict) and tagged.get("Id") == image_id and tagged.get("Architecture") == "amd64" and tagged.get("Os") == "linux" and type(tagged.get("Size")) is int and tagged["Size"] == image_bytes, "legacy protected image identity is not exact")
    _require(isinstance(anchor, dict) and anchor.get("Name") == "/" + protected_name and anchor.get("Image") == image_id, "legacy exact image custody anchor is not bound to the recorded image")
    return {"protected_image_ref": protected_ref, "protected_container_id": anchor.get("Id"), "protected_container_name": protected_name}


def _copy_legacy_runtime(source: dict[str, Any], destination: Path, repository_root: Path, *, durable: bool, verify_docker: bool = True) -> dict[str, Any]:
    components = _legacy_components(source, repository_root)
    volume_workspace: Path | None = None
    stage: Path | None = None
    try:
        if verify_docker:
            initial_observation = _observe_legacy_container(source, components, repository_root)
            volume_snapshots = initial_observation.get("volume_snapshots", {})
        else:
            volume_snapshots = {}
        access_components = dict(components)
        if volume_snapshots:
            volume_workspace = Path(tempfile.mkdtemp(prefix=".legacy-volume-", dir=str(destination.parent)))
            for name, snapshot in sorted(volume_snapshots.items()):
                access_path = volume_workspace / hashlib.sha256(name.encode("utf-8")).hexdigest()[:16]
                _materialize_volume_snapshot(source["image"], source["mount_destinations"][name]["name"], snapshot, access_path)
                access_components[name] = access_path
        before = _mapped_integrity(access_components)
        for name, snapshot in volume_snapshots.items():
            volume_integrity = _mapped_integrity({name: access_components[name]})
            expected = _inventory_digest(_volume_rows_for_destination(snapshot, name))
            _require(volume_integrity["tree_sha256"] == expected, f"legacy Docker volume snapshot integrity is malformed: {name}")
        stage = Path(tempfile.mkdtemp(prefix=".legacy-runtime-", dir=destination.parent))
        try:
            counters = {"bytes": 0, "entries": 0}
            for name, component in sorted(access_components.items()):
                target = stage / name
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                # The source inventory deliberately records parents synthesized by
                # the component mapping as private 0700 directories.  Make the
                # destination agree explicitly; mkdir's mode is affected by the
                # process umask and is not a sufficient integrity guarantee.
                parent = target.parent
                while parent != stage:
                    metadata = os.lstat(parent)
                    _require(stat.S_ISDIR(metadata.st_mode), f"legacy staging parent is not a directory: {parent}")
                    os.chmod(parent, 0o700)
                    parent = parent.parent
                _copy_entry(component, target, max_bytes=MAX_LEGACY_BYTES, counters=counters, source_root=component if component.is_dir() else component.parent)
            if verify_docker:
                final_observation = _observe_legacy_container(source, components, repository_root)
                final_volume_snapshots = final_observation.get("volume_snapshots", {})
                _require(set(final_volume_snapshots) == set(volume_snapshots), "legacy Docker volume inventory changed during preservation")
                for name, snapshot in volume_snapshots.items():
                    _require(snapshot["tree_sha256"] == final_volume_snapshots[name]["tree_sha256"], f"legacy Docker volume changed during preservation: {name}")
            after = _mapped_integrity(access_components)
            _require(before == after, "legacy source changed during bounded preservation")
            _validate_legacy_runtime_contents(stage, source["startup"])
            actual = _integrity(stage, maximum_bytes=MAX_LEGACY_BYTES, maximum_entries=MAX_LEGACY_ENTRIES)
            _require(actual == before, "legacy preserved runtime does not match the read-only source snapshot")
            _validate_legacy_runtime_revision_markers(stage, source["checkout_revision"])
            _fsync_tree(stage, required=durable)
            _publish_directory_no_replace(stage, destination, durable=durable)
            return {"tree_sha256": actual["tree_sha256"], "bytes": actual["bytes"], "entries": actual["entries"]}
        except BaseException:
            if stage.exists():
                # Keep the staging directory on interruption or publication failure
                # for explicit recovery classification; ordinary validation errors
                # are also fail-closed and never remove protected material.
                pass
            raise
    finally:
        if volume_workspace is not None and volume_workspace.exists():
            shutil.rmtree(volume_workspace)


RECEIVER_AUTHORIZATION_POLICY_ENV = "CC_RECEIVER_AUTHORIZATION_POLICY"


def _load_policy(path: Path, repository_root: Path, publication_root: Path, prepared_root: Path, trusted_root: Path) -> tuple[provenance.AuthorizationTrustConfig, provenance.AuthorizationRevisionAllowlist, Path, Path]:
    configured_policy = os.environ.get(RECEIVER_AUTHORIZATION_POLICY_ENV)
    _require(configured_policy == str(path), f"authorization policy must be selected by receiver-owned {RECEIVER_AUTHORIZATION_POLICY_ENV}")
    _private_file(path, "authorization policy")
    policy = _read_json(path, 256 * 1024, "authorization policy")
    fields = {"contract", "version", "repository", "destination", "artifact_class", "authorization_context", "public_key_path", "key_id", "key_fingerprint", "allowlist_path", "journal_path"}
    _require(isinstance(policy, dict) and policy.get("version") in {1, 2}, "authorization policy is malformed")
    routine = policy["version"] == 2
    _require(set(policy) == (fields | provenance.ROUTINE_POLICY_FIELDS if routine else fields), "authorization policy is malformed")
    _require(policy["contract"] == "clashcookies.receiver-authorization-policy", "authorization policy contract is unsupported")
    _require(policy["repository"] == provenance.RELEASE_REPOSITORY and policy["destination"] == str(publication_root) and policy["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS and policy["authorization_context"] == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT, "authorization policy is bound to the wrong domain")
    paths = {key: Path(policy[key]) for key in ("public_key_path", "allowlist_path", "journal_path", *(("routine_public_key_path",) if routine else ()))}
    forbidden_roots = {
        "mutable checkout": repository_root,
        "retained-evidence root": publication_root,
        "prepared-runtime root": prepared_root,
        "trusted-root": trusted_root,
        "policy file": path,
    }
    for label, candidate in paths.items():
        _require(candidate.is_absolute(), f"authorization {label} must be absolute")
        _safe_ancestors(candidate, f"authorization {label}")
        for root_label, root in forbidden_roots.items():
            try:
                candidate.resolve().relative_to(root.resolve())
            except ValueError:
                try:
                    root.resolve().relative_to(candidate.resolve())
                except ValueError:
                    continue
            _fail(f"authorization {label} overlaps the {root_label}")
    _private_file(paths["public_key_path"], "authorization public key")
    _private_file(paths["allowlist_path"], "authorization revision allowlist")
    _private_dir(paths["journal_path"], "authorization replay journal")
    if routine:
        _private_file(paths["routine_public_key_path"], "routine authorization public key")
        _require(bool(re.fullmatch(r"[A-Za-z0-9._:+@-]{1,128}", policy["routine_key_id"])), "routine authorization key ID is malformed")
        _require(bool(SHA256_RE.fullmatch(policy["routine_key_fingerprint"])), "routine authorization key fingerprint is malformed")
    public_key_raw, _ = _stable_file(paths["public_key_path"], provenance.MAX_AUTHORIZATION_PUBLIC_KEY_BYTES, "authorization public key")
    _require(public_key_raw, "authorization public key is empty")
    allowlist_value = _read_json(paths["allowlist_path"], 256 * 1024, "authorization revision allowlist")
    try:
        allowlist = provenance.authorization_revision_allowlist_from_json(allowlist_value)
        provenance.validate_authorization_revision_allowlist(allowlist)
    except (TypeError, provenance.ProvenanceError) as error:
        _fail(f"authorization revision allowlist is invalid: {error}")
    _require(bool(re.fullmatch(r"[A-Za-z0-9._:+@-]{1,128}", policy["key_id"])), "authorization key ID is malformed")
    _require(bool(SHA256_RE.fullmatch(policy["key_fingerprint"])), "authorization key fingerprint is malformed")
    trust = provenance.AuthorizationTrustConfig(paths["public_key_path"], policy["key_id"], policy["key_fingerprint"], repository_root, paths.get("routine_public_key_path"), policy.get("routine_key_id"), policy.get("routine_key_fingerprint"))
    return trust, allowlist, paths["allowlist_path"], paths["journal_path"]


def _observe_legacy_container(source: dict[str, Any], components: dict[str, Path], repository_root: Path) -> dict[str, Any]:
    """Read-only correlation of caller metadata with Docker and the checkout."""
    checkout_path = Path(source.get("checkout_path", ""))
    _safe_component(checkout_path, "legacy checkout path")
    mount_destinations = source.get("mount_destinations")
    _require(isinstance(mount_destinations, dict), "legacy source is missing Docker mount correlation")
    _require(set(mount_destinations) == set(components), "legacy Docker mount claims do not exactly cover the bounded runtime components")
    try:
        revision = subprocess.run(["git", "-C", str(checkout_path), "rev-parse", "--verify", "HEAD"], capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"legacy checkout revision inspection failed: {error}")
    _require(revision.returncode == 0 and revision.stdout.strip() == source["checkout_revision"], "legacy source checkout revision is not observed from the checkout")
    try:
        image_result = subprocess.run(["docker", "image", "inspect", "--platform", source["platform"], "--format", "{{json .}}", source["image"]], capture_output=True, text=True, timeout=20, check=False)
        container_result = subprocess.run(["docker", "container", "inspect", "--format", "{{json .}}", source["container_id"]], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"legacy Docker inspection failed: {error}")
    _require(image_result.returncode == 0 and container_result.returncode == 0, "legacy Docker container or image is unavailable")
    try:
        image = json.loads(image_result.stdout)
        container = json.loads(container_result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"legacy Docker inspection is malformed: {error}")
    _require(isinstance(image, dict) and isinstance(container, dict), "legacy Docker inspection is malformed")
    state = container.get("State")
    _require(isinstance(state, dict) and state.get("Running") is True, "legacy container is not running during correlated capture")
    digest = source["image_digest"]
    _require(isinstance(image.get("RepoDigests"), list) and any(isinstance(item, str) and item.endswith("@" + digest) for item in image["RepoDigests"]), "legacy Docker image digest is not the observed image")
    _require(image.get("Architecture") == "amd64" and image.get("Os") == "linux", "legacy Docker image platform is incompatible")
    _require(type(image.get("Size")) is int and image["Size"] > 0, "legacy Docker image size is unavailable")
    config = container.get("Config")
    _require(isinstance(config, dict) and config.get("Image") in {source["image"], source["image"].split("@", 1)[0], digest}, "legacy container config is not bound to the digest-pinned image")
    container_image_id = container.get("Image")
    _require(isinstance(container_image_id, str) and container_image_id, "legacy container image ID is unavailable")
    if container_image_id != image.get("Id"):
        try:
            container_image_result = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", container_image_id], capture_output=True, text=True, timeout=20, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            _fail(f"legacy container image ID inspection failed: {error}")
        _require(container_image_result.returncode == 0, "legacy container image ID is not available in Docker")
        try:
            container_image = json.loads(container_image_result.stdout)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            _fail(f"legacy container image ID inspection is malformed: {error}")
        _require(isinstance(container_image, dict) and container_image.get("Id") == container_image_id, "legacy container image ID is not self-consistent")
        _require(isinstance(container_image.get("RepoDigests"), list) and any(isinstance(item, str) and item.endswith("@" + digest) for item in container_image["RepoDigests"]), "legacy container image ID is not bound to the exact digest")
        _require(container_image.get("Architecture") == "amd64" and container_image.get("Os") == "linux" and type(container_image.get("Size")) is int and container_image["Size"] > 0, "legacy container image ID platform or size is unavailable")
    _require(container.get("Id") == source["container_id"] or str(container.get("Id", "")).startswith(source["container_id"]), "legacy container identity is not observed")
    _require(container.get("Os") in {None, "linux"} and container.get("Architecture") in {None, "amd64"}, "legacy container platform is incompatible")
    mounts = container.get("Mounts")
    _require(isinstance(mounts, list), "legacy container mount inventory is unavailable")
    observed: dict[str, dict[str, Any]] = {}
    volume_snapshots: dict[str, dict[str, Any]] = {}
    for mount in mounts:
        if isinstance(mount, dict) and isinstance(mount.get("Destination"), str):
            observed[mount["Destination"]] = mount
    for destination, component in components.items():
        container_path = "/app/" + destination
        candidates = [mount for mount_destination, mount in observed.items() if container_path == mount_destination or container_path.startswith(mount_destination.rstrip("/") + "/")]
        mount = max(candidates, key=lambda item: len(str(item.get("Destination", ""))), default=None)
        claim = mount_destinations.get(destination)
        _require(isinstance(claim, dict) and claim.get("type") in {"bind", "volume"} and isinstance(claim.get("destination"), str) and isinstance(claim.get("source"), str), f"legacy mount claim is incomplete for {destination}")
        _require(mount is not None and mount.get("Destination") == claim["destination"], f"legacy Docker effective mount is missing for {destination}")
        _require(mount.get("Type") == claim["type"], f"legacy Docker mount type is not bound to {destination}")
        relative = container_path[len(str(mount["Destination"]).rstrip("/")):].lstrip("/")
        if claim["type"] == "bind":
            effective_source = Path(str(mount.get("Source", ""))) / relative
        else:
            _require(isinstance(claim.get("name"), str) and mount.get("Name") == claim["name"], f"legacy named volume identity is not bound to {destination}")
            try:
                volume_result = subprocess.run(["docker", "volume", "inspect", "--format", "{{json .}}", claim["name"]], capture_output=True, text=True, timeout=20, check=False)
            except (OSError, subprocess.TimeoutExpired) as error:
                _fail(f"legacy named volume inspection failed: {error}")
            _require(volume_result.returncode == 0, f"legacy named volume is unavailable: {claim['name']}")
            try:
                volume = json.loads(volume_result.stdout)
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                _fail(f"legacy named volume inspection is malformed: {error}")
            options = volume.get("Options") if isinstance(volume, dict) else None
            _require(isinstance(volume, dict) and volume.get("Name") == claim["name"] and volume.get("Driver") == "local", f"legacy named volume identity is unavailable: {claim['name']}")
            mountpoint = volume.get("Mountpoint")
            _require(isinstance(mountpoint, str) and Path(mountpoint).is_absolute(), f"legacy named volume mountpoint is malformed: {claim['name']}")
            if options is None:
                effective_source = Path(mountpoint) / relative
            else:
                _require(isinstance(options, dict) and options.get("type") == "none" and "bind" in str(options.get("o", "")).split(","), f"legacy named volume options are unsupported: {claim['name']}")
                effective_source = Path(str(options.get("device", ""))) / relative
        _require(Path(claim["source"]).resolve() == component.resolve() and effective_source.resolve() == component.resolve(), f"legacy Docker effective mount source is not bound to {destination}")
        if claim["type"] == "volume":
            mountpoint = volume.get("Mountpoint")
            options = volume.get("Options")
            if options is None:
                # Ordinary Docker-managed local named volumes are intentionally
                # read through a disposable :ro helper container. The daemon's
                # host mountpoint is not made readable and is never chmod'ed.
                _require(isinstance(mountpoint, str) and Path(mountpoint).is_absolute() and Path(mountpoint).resolve() == Path(claim["source"]).resolve(), f"legacy named volume mountpoint is not the claimed source: {destination}")
            else:
                _require(isinstance(options, dict) and options.get("type") == "none" and "bind" in str(options.get("o", "")).split(","), f"legacy named volume options are unsupported: {claim['name']}")
                _require(Path(str(options.get("device"))).resolve() == Path(claim["source"]).resolve(), f"legacy named volume device is not the claimed source: {destination}")
            volume_snapshots[destination] = _volume_snapshot(source["image"], claim["name"])
    startup = source["startup"]["entrypoint"]
    command_values = [*(config.get("Entrypoint") or []), *(config.get("Cmd") or [])]
    _require(any(isinstance(value, str) and (value == startup or value.endswith("/" + startup) or value.endswith(startup)) for value in command_values), "legacy container startup command is not the declared runtime wrapper")
    return {"container_id": source["container_id"], "image": source["image"], "image_digest": digest, "image_id": container_image_id, "image_bytes": image["Size"], "checkout_revision": source["checkout_revision"], "mounts": sorted(observed), "volume_snapshots": volume_snapshots}


def _legacy_observation_metadata(observation: dict[str, Any]) -> dict[str, Any]:
    """Exclude ephemeral volume inventory rows from durable preparation metadata."""
    return {key: value for key, value in observation.items() if key != "volume_snapshots"}


def _verify_pinned_image(image: str, platform: str, *, protected_fallback: str | None = None) -> dict[str, Any]:
    """Verify the actual local image store, never mutable tag equivalence."""
    _require(image == provenance.RELEASE_IMAGE and platform == provenance.RELEASE_PLATFORM, "candidate image or platform is not the approved pinned contract")
    try:
        completed = subprocess.run(
            ["docker", "image", "inspect", "--platform", platform, "--format", "{{json .}}", image],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"pinned runtime image inspection failed: {error}")
    inspected_ref = image
    if completed.returncode != 0 and protected_fallback is not None:
        # A full Docker prune may remove the original digest reference while
        # the independently recorded exact legacy custody tag retains the same
        # content-addressed image.  The fallback is accepted only after the
        # protected tag is checked against this exact candidate contract.
        completed = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", protected_fallback], capture_output=True, text=True, timeout=20, check=False)
        inspected_ref = protected_fallback
    _require(completed.returncode == 0, "pinned runtime image is not durably available in the Docker image store")
    try:
        inspected = json.loads(completed.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"pinned runtime image inspection is malformed: {error}")
    _require(isinstance(inspected, dict), "pinned runtime image inspection is malformed")
    digest = provenance.RELEASE_IMAGE.split("@", 1)[1]
    repo_digests = inspected.get("RepoDigests")
    _require(isinstance(repo_digests, list) and any(isinstance(value, str) and value.endswith("@" + digest) for value in repo_digests), "Docker image store does not expose the approved pinned digest")
    _require(inspected.get("Architecture") == "amd64" and inspected.get("Os") == "linux", "pinned runtime image platform is incompatible")
    size = inspected.get("Size", 0)
    _require(type(size) is int and size > 0, "pinned runtime image size is unavailable")
    return {"image": image, "store_ref": inspected_ref, "platform": platform, "digest": digest, "bytes": size, "architecture": inspected["Architecture"], "os": inspected["Os"]}


def _docker_storage_root() -> Path:
    try:
        completed = subprocess.run(["docker", "info", "--format", "{{json .DockerRootDir}}"], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"Docker storage inspection failed: {error}")
    _require(completed.returncode == 0, "Docker storage root is unavailable")
    try:
        value = json.loads(completed.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"Docker storage inspection is malformed: {error}")
    _require(isinstance(value, str) and value.startswith("/"), "Docker storage root is malformed")
    path = Path(value)
    _require(path.is_dir() and not path.is_symlink(), "Docker storage root is unavailable")
    return path


def _verify_legacy_image_available(identity: dict[str, Any]) -> dict[str, Any]:
    image = (identity.get("image_observation") or {}).get("protected_image_ref")
    platform = identity.get("platform")
    digest = identity.get("image_digest")
    _require(isinstance(image, str) and isinstance(platform, str) and isinstance(digest, str), "preserved legacy image custody identity is incomplete")
    try:
        # The custody tag names the exact platform image ID captured from the
        # running container.  Asking Docker to resolve a platform again can
        # select a manifest-list child instead of that recorded local ID.
        completed = subprocess.run(["docker", "image", "inspect", "--format", "{{json .}}", image], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"preserved legacy image inspection failed: {error}")
    _require(completed.returncode == 0, "preserved legacy protected image is no longer available in the Docker image store")
    try:
        inspected = json.loads(completed.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"preserved legacy protected image inspection is malformed: {error}")
    _require(isinstance(inspected, dict), "preserved legacy image inspection is malformed")
    expected_image_id = (identity.get("image_observation") or {}).get("image_id")
    _require(isinstance(expected_image_id, str) and expected_image_id and inspected.get("Id") == expected_image_id, "preserved legacy protected image tag no longer names the exact recorded image")
    _require(isinstance(inspected.get("RepoDigests"), list) and any(isinstance(item, str) and item.endswith("@" + digest) for item in inspected["RepoDigests"]), "preserved legacy protected image digest is not available")
    _require(inspected.get("Architecture") == "amd64" and inspected.get("Os") == "linux" and type(inspected.get("Size")) is int and inspected["Size"] > 0, "preserved legacy image platform or size is unavailable")
    protected_container_id = (identity.get("image_observation") or {}).get("protected_container_id")
    protected_container_name = (identity.get("image_observation") or {}).get("protected_container_name")
    _require(isinstance(protected_container_id, str) and protected_container_id and isinstance(protected_container_name, str) and protected_container_name, "preserved legacy image custody anchor identity is incomplete")
    try:
        anchor_result = subprocess.run(["docker", "container", "inspect", "--format", "{{json .}}", protected_container_name], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"preserved legacy image custody anchor inspection failed: {error}")
    _require(anchor_result.returncode == 0, "preserved legacy image custody anchor is no longer available")
    try:
        anchor = json.loads(anchor_result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"preserved legacy image custody anchor inspection is malformed: {error}")
    _require(isinstance(anchor, dict) and anchor.get("Id") == protected_container_id and anchor.get("Image") == expected_image_id, "preserved legacy image custody anchor changed")
    return {"image": image, "platform": platform, "digest": digest, "bytes": inspected["Size"], "image_id": inspected.get("Id"), "architecture": inspected["Architecture"], "os": inspected["Os"]}


def _candidate_record(store: retention.RetentionStore, identity_sha256: str, identity_file: Path | None, *, verify_publication: bool = True) -> tuple[dict[str, Any], Path, dict[str, Any]]:
    _require(bool(SHA256_RE.fullmatch(identity_sha256)), "candidate identity digest is malformed")
    state = store.load()
    record = state["releases"].get(identity_sha256)
    _require(record is not None, "exact retained candidate identity is unknown")
    identity = record["identity"]
    _require(identity["artifact_class"] == provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "development artifacts cannot enter immutable candidate preparation")
    candidate = provenance.TrustedReleaseIdentity(**identity)
    provenance.validate_trusted_release_identity(candidate)
    _require(retention.identity_digest(identity) == identity_sha256, "retained candidate identity digest is contradictory")
    if identity_file is not None:
        supplied = _read_json(identity_file, retention.MAX_IDENTITY_BYTES, "candidate identity", newline=True)
        _require(supplied == identity, "candidate identity file conflicts with retained identity evidence")
    release_path = store.root / record["publication_name"]
    if verify_publication:
        store._verify_owned_release(release_path, record)
    required = {"artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"}
    _require(required.issubset(record["evidence"]), "retained candidate evidence is incomplete")
    return identity, release_path, record


def _verify_current_candidate_authorization(release_path: Path, identity: dict[str, Any], trust: provenance.AuthorizationTrustConfig, allowlist: provenance.AuthorizationRevisionAllowlist, journal_path: Path, publication_root: Path, *, now: datetime) -> None:
    envelope_path = release_path / "authorization-envelope.json"
    envelope = _read_json(envelope_path, provenance.MAX_AUTHORIZATION_RECORD_BYTES, "retained authorization envelope", newline=True)
    context_path = release_path / "independent-verification-context.json"
    context_raw, _ = _stable_file(context_path, provenance.MAX_BUNDLE_BYTES, "retained candidate verification context")
    context = _read_json(context_path, provenance.MAX_BUNDLE_BYTES, "retained candidate verification context", newline=True)
    candidate = provenance.TrustedReleaseIdentity(**identity)
    provenance.validate_candidate_verification_context(context, candidate)
    context_digest = hashlib.sha256(context_raw).hexdigest()
    authorization = provenance.verify_signed_authorization_record(envelope, trust, candidate, allowlist, now=now)
    _require(authorization.context == provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT and authorization.scope == "forward-release", "candidate authorization is not a current forward authorization")
    _require(authorization.verification_context_sha256 == context_digest and authorization.delivery_destination == str(publication_root), "candidate authorization is not bound to the retained context and delivery destination")
    journal = provenance.AuthorizationReplayJournal(journal_path, repository_root=trust.repository_root)
    try:
        journal.assert_reserved(envelope, candidate, allowlist, trust, operation="forward-release", now=now)
    finally:
        journal.close()


def _read_preparation(path: Path) -> dict[str, Any]:
    value = _read_json(path, 4 * 1024 * 1024, "preparation metadata", newline=True)
    _require(isinstance(value, dict) and value.get("contract") == PREPARATION_CONTRACT and value.get("version") == PREPARATION_VERSION, "preparation metadata contract is unsupported")
    return value


def _measure_candidate_archive(service_zip: Path, identity: dict[str, Any], run_metadata: dict[str, Any], prepared_root: Path) -> dict[str, int]:
    """Authenticate archive measurements without materializing runtime files."""
    measurement: dict[str, int] = {}
    with tempfile.TemporaryDirectory(prefix=".storage-probe-", dir=str(prepared_root)) as probe:
        provenance.validate_candidate_archive_contents(
            service_zip,
            provenance.TrustedReleaseIdentity(**identity),
            run_metadata,
            workspace=Path(probe),
            extract=False,
            measurement=measurement,
        )
    _require(measurement.get("extracted_allocation_bytes", 0) > 0, "candidate archive allocation measurement is missing")
    return measurement


def _verify_existing_preparation(candidate_dir: Path, identity: dict[str, Any], identity_sha256: str, service_zip: Path, run_metadata: dict[str, Any], *, expected_metadata_sha256: str | None = None, durable: bool) -> dict[str, Any]:
    metadata_path = candidate_dir / "preparation.json"
    _require(metadata_path.is_file() and not metadata_path.is_symlink(), "existing candidate material has no durable preparation metadata; recovery is required")
    metadata_raw, _ = _stable_file(metadata_path, 4 * 1024 * 1024, "preparation metadata")
    if expected_metadata_sha256 is not None:
        _require(hashlib.sha256(metadata_raw).hexdigest() == expected_metadata_sha256, "existing preparation metadata digest changed")
    metadata = _read_preparation(metadata_path)
    _require(metadata.get("candidate", {}).get("identity_sha256") == identity_sha256 and metadata.get("candidate", {}).get("identity") == identity, "existing candidate preparation metadata conflicts with the exact identity")
    runtime = candidate_dir / "runtime"
    actual = _integrity(runtime)
    _require(actual == metadata["candidate"]["runtime_integrity"], "existing prepared candidate runtime integrity changed")
    _require(metadata["candidate"].get("image") == identity["image"] and metadata["candidate"].get("image_digest") == identity["image_digest"] and metadata["candidate"].get("platform") == identity["platform"], "existing preparation image or platform metadata conflicts with the authenticated identity")
    with tempfile.TemporaryDirectory(prefix=".retry-", dir=str(candidate_dir.parent)) as retry_name:
        validation = provenance.validate_candidate_archive_contents(service_zip, provenance.TrustedReleaseIdentity(**identity), run_metadata, workspace=Path(retry_name))
        extracted = Path(retry_name) / "extracted-runtime"
        _require(_integrity(extracted) == actual, "existing prepared runtime does not match the retained authenticated archive contents")
        _require(validation == metadata["candidate"].get("archive_validation"), "existing preparation archive-validation evidence changed")
    _require(metadata.get("status") == "prepared-not-activated", "existing candidate preparation is not a preparation-only result")
    _fsync_tree(candidate_dir, required=durable)
    return metadata


def _cleanup_candidate_validation_inputs(stage: Path, identity: dict[str, Any]) -> None:
    """Remove only the exact validator sidecars from a candidate stage."""
    archive_name = identity.get("archive_name")
    _require(isinstance(archive_name, str) and archive_name and Path(archive_name).name == archive_name, "candidate archive identity is malformed")
    names = {archive_name, f"{archive_name}.sha256", f"{archive_name}.manifest.json"}
    for name in names:
        path = stage / name
        if not path.exists() and not path.is_symlink():
            continue
        metadata = os.lstat(path)
        _require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), f"candidate validation sidecar is not a private regular file: {name}")
        path.unlink()


def _recover_candidate_stage(stage: Path, service_zip: Path, identity: dict[str, Any], identity_sha256: str, run_metadata: dict[str, Any], *, durable: bool) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
    """Adopt only an exact, archive-bound interrupted stage; leave ambiguity intact."""
    _require(stage.is_dir() and not stage.is_symlink(), "interrupted candidate workspace is not a real directory")
    _cleanup_candidate_validation_inputs(stage, identity)
    entries = {child.name for child in stage.iterdir()}
    _require(entries <= {"extracted-runtime", "runtime", "preparation.json"}, "interrupted candidate workspace contains ambiguous material")
    _require("runtime" in entries or "extracted-runtime" in entries, "interrupted candidate workspace has no runtime material")
    with tempfile.TemporaryDirectory(prefix=".retry-", dir=str(stage.parent)) as retry_name:
        validation = provenance.validate_candidate_archive_contents(service_zip, provenance.TrustedReleaseIdentity(**identity), run_metadata, workspace=Path(retry_name))
        expected_runtime = Path(retry_name) / "extracted-runtime"
        expected_integrity = _integrity(expected_runtime)
    actual_runtime = stage / ("runtime" if (stage / "runtime").exists() else "extracted-runtime")
    actual_integrity = _integrity(actual_runtime)
    _require(actual_integrity == expected_integrity, "interrupted candidate workspace does not match retained archive contents")
    if actual_runtime.name == "extracted-runtime":
        os.rename(actual_runtime, stage / "runtime")
    _fsync_tree(stage / "runtime", required=durable)
    recovered_metadata = _read_preparation(stage / "preparation.json") if (stage / "preparation.json").exists() else None
    if recovered_metadata is not None:
        _require(recovered_metadata.get("candidate", {}).get("identity_sha256") == identity_sha256 and recovered_metadata.get("candidate", {}).get("identity") == identity, "interrupted candidate metadata identity is malformed")
        _require(recovered_metadata.get("candidate", {}).get("runtime_integrity") == expected_integrity and recovered_metadata.get("status") == "prepared-not-activated", "interrupted candidate metadata is not bound to the recovered runtime")
        _require(recovered_metadata.get("candidate", {}).get("archive_validation") == validation, "interrupted candidate metadata archive validation changed")
    return validation, expected_integrity, recovered_metadata


@contextmanager
def _operation_lock(deployment_lock_file: Path | None, *, timeout_seconds: float = 5.0) -> Iterator[None]:
    """Acquire FB-027's outer deployment lock before retention activity."""
    _require(deployment_lock_file is not None, "FB-027 deployment lock is required for every immutable preparation")
    _require(deployment_lock_file.is_absolute(), "deployment lock file must be absolute")
    configured = os.environ.get("DEPLOY_LOCK_FILE")
    if configured is None:
        app_dir = os.environ.get("APP_DIR", "/home/tilo/apps/clashcookies-prod")
        lock_path = os.environ.get("DEPLOY_LOCK_PATH", f"{app_dir}-deploy.lock")
        canonical = Path(f"{lock_path}.flock")
        _require(canonical.is_absolute() and canonical.resolve() == deployment_lock_file.resolve(), "preparation lock must be the canonical FB-027 wrapper lock when DEPLOY_LOCK_FILE is absent")
    else:
        _require(Path(configured).is_absolute() and Path(configured).resolve() == deployment_lock_file.resolve(), "preparation lock is not the wrapper's DEPLOY_LOCK_FILE")
    _require(deployment_lock_file.parent.is_dir() and not deployment_lock_file.parent.is_symlink(), "FB-027 deployment lock parent is unavailable or unsafe")

    # The production wrapper owns the canonical flock before it dispatches to
    # the immutable adapter.  Adopt that inherited descriptor instead of
    # opening the same lock a second time: a separate open-file description
    # would contend with the wrapper's non-reentrant flock.  The wrapper is
    # responsible for keeping the descriptor alive until this process exits;
    # this boundary only proves that the inherited descriptor is the exact
    # canonical lock object.
    handoff_fd = os.environ.get("DEPLOY_LOCK_FD")
    if handoff_fd is not None:
        _require(handoff_fd.isdigit(), "FB-027 lock handoff descriptor is malformed")
        descriptor = int(handoff_fd)
        try:
            opened = os.fstat(descriptor)
            path_stat = os.lstat(deployment_lock_file)
        except OSError as error:
            _fail(f"FB-027 lock handoff descriptor is unavailable: {error}")
        _require(stat.S_ISREG(opened.st_mode) and opened.st_nlink == 1 and (opened.st_dev, opened.st_ino) == (path_stat.st_dev, path_stat.st_ino), "FB-027 lock handoff descriptor identity changed")
        if os.name == "posix":
            _require(opened.st_uid == os.geteuid() and stat.S_IMODE(opened.st_mode) & 0o077 == 0, "FB-027 lock handoff descriptor is not private or owner-controlled")
            import fcntl
            try:
                # Re-locking the inherited open-file description is an
                # ownership assertion, not a recursive acquisition.
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                _fail(f"FB-027 lock handoff is not owned by the wrapper: {error}")
        yield
        return

    existed = deployment_lock_file.exists()
    if existed:
        _require(deployment_lock_file.is_file() and not deployment_lock_file.is_symlink(), "FB-027 deployment lock is not a regular file")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    descriptor = os.open(deployment_lock_file, flags, 0o600)
    try:
        opened = os.fstat(descriptor)
        path_stat = os.lstat(deployment_lock_file)
        _require(stat.S_ISREG(opened.st_mode) and opened.st_nlink == 1 and (opened.st_dev, opened.st_ino) == (path_stat.st_dev, path_stat.st_ino), "FB-027 deployment lock descriptor identity changed")
        if os.name == "posix":
            _require(opened.st_uid == os.geteuid() and stat.S_IMODE(opened.st_mode) & 0o077 == 0, "FB-027 deployment lock is not private or owner-controlled")
        if not existed and os.name == "posix":
            os.fsync(descriptor)
        if os.name == "posix":
            import fcntl
            deadline = time.monotonic() + timeout_seconds
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        _fail("FB-027 deployment lock acquisition deadline exceeded")
                    time.sleep(0.01)
        yield
    finally:
        if os.name == "posix":
            import fcntl
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def prepare_immutable_runtime(*, publication_root: Path, prepared_root: Path, repository_root: Path, identity_sha256: str, identity_file: Path | None, authorization_policy: Path, trusted_root: Path, trusted_root_version: str, legacy_source: Path, deployment_lock_file: Path | None = None, database_headroom_bytes: int | None = None, host_headroom_bytes: int | None = None, require_durable: bool | None = None) -> dict[str, Any]:
    """Prepare one exact retained candidate and the first legacy baseline."""
    durable = os.name == "posix" if require_durable is None else require_durable
    if database_headroom_bytes is None:
        raw = os.environ.get("CC_DATABASE_HEADROOM_BYTES")
        _require(raw is not None and raw.isdigit(), "database storage headroom is required")
        database_headroom_bytes = int(raw)
    if host_headroom_bytes is None:
        raw = os.environ.get("CC_HOST_HEADROOM_BYTES")
        _require(raw is not None and raw.isdigit(), "host storage headroom is required")
        host_headroom_bytes = int(raw)
    _require(deployment_lock_file is not None, "canonical FB-027 deployment lock is required")
    for label, root in (("checkout", repository_root), ("publication", publication_root), ("prepared runtime", prepared_root), ("trusted root", trusted_root)):
        _require(not _paths_overlap(deployment_lock_file, root), f"FB-027 deployment lock overlaps the {label}")
    _external_dir(publication_root, repository_root, "publication root")
    _external_dir(prepared_root, repository_root, "prepared runtime root", create=True)
    _require_disjoint(publication_root, prepared_root, "publication and prepared runtime roots")
    _require_disjoint(trusted_root, publication_root, "trusted root and publication root")
    _require_disjoint(trusted_root, prepared_root, "trusted root and prepared runtime root")
    _private_dir(publication_root, "publication root")
    _private_dir(prepared_root, "prepared runtime root")
    _private_file(trusted_root, "offline trusted root")
    store = retention.RetentionStore(publication_root, repository_root=repository_root, require_durable=durable)
    store.initialize()
    identity, release_path, retained_record = _candidate_record(store, identity_sha256, identity_file, verify_publication=False)
    trust, allowlist, allowlist_path, journal_path = _load_policy(authorization_policy, repository_root, publication_root, prepared_root, trusted_root)
    candidate_dir = prepared_root / f"candidate-{identity_sha256}"
    legacy_dir = prepared_root / "legacy-runtime-baseline"
    expectation = _read_json(release_path / "verification-expectation.json", retention.MAX_EVIDENCE_BYTES, "retained verification expectation")
    run_metadata = {"name": expectation.get("workflow_name", "")}
    _require(run_metadata["name"], "retained verification expectation omits the exact workflow name")
    existing_baseline = store.legacy_baseline_status()
    protected_candidate_fallback = None
    if existing_baseline.get("status") == "preserved-verified":
        protected_candidate_fallback = (existing_baseline.get("identity", {}).get("image_observation", {}) or {}).get("protected_image_ref")
    image_observation = _verify_pinned_image(identity["image"], identity["platform"], protected_fallback=protected_candidate_fallback)
    preflight_operation = store.load()["operations"].get(f"prepare-{identity_sha256}")
    _require(not (isinstance(preflight_operation, dict) and isinstance(preflight_operation.get("metadata_sha256"), str) and not candidate_dir.exists()), "committed preparation metadata is present but candidate material is missing; explicit recovery reconciliation is required")
    source_value: dict[str, Any] | None = None
    components: dict[str, Path] = {}
    legacy_image_observation: dict[str, Any] = {"bytes": 0}
    legacy_observation: dict[str, Any] | None = None
    volume_snapshots: dict[str, dict[str, Any]] = {}
    if existing_baseline.get("status") == "preserved-verified":
        _require(Path(existing_baseline["runtime_path"]).resolve() == legacy_dir.resolve(), "existing legacy baseline points to a different runtime")
        _validate_legacy_runtime_contents(legacy_dir, existing_baseline["identity"].get("startup", {}))
        _validate_legacy_runtime_revision_markers(legacy_dir, existing_baseline["identity"]["checkout_revision"])
        _require(_integrity(legacy_dir, maximum_bytes=MAX_LEGACY_BYTES, maximum_entries=MAX_LEGACY_ENTRIES) == existing_baseline["integrity"], "existing legacy baseline runtime integrity changed")
        legacy_integrity = existing_baseline["integrity"]
        legacy_identity = existing_baseline["identity"]
        legacy_image_observation = _verify_legacy_image_available(legacy_identity)
        if isinstance(legacy_identity.get("image_observation"), dict):
            _require(legacy_identity["image_observation"].get("digest") == legacy_image_observation["digest"] and legacy_identity["image_observation"].get("image_id") == legacy_image_observation.get("image_id"), "preserved legacy image observation changed")
    else:
        _require(deployment_lock_file is not None, "first legacy runtime capture requires the canonical FB-027 deployment lock file")
        source_value = _read_json(legacy_source, MAX_SOURCE_METADATA_BYTES, "legacy source evidence", newline=True)
        components = _legacy_components(source_value, repository_root)
        observed_legacy = _observe_legacy_container(source_value, components, repository_root)
        volume_snapshots = observed_legacy.get("volume_snapshots", {})
        legacy_observation = _legacy_observation_metadata(observed_legacy)
        legacy_image_observation = {"image": source_value["image"], "platform": source_value["platform"], "digest": source_value["image_digest"], "bytes": legacy_observation["image_bytes"], "image_id": legacy_observation.get("image_id"), "protected_image_ref": legacy_observation.get("protected_image_ref"), "protected_container_id": legacy_observation.get("protected_container_id"), "protected_container_name": legacy_observation.get("protected_container_name"), "architecture": "amd64", "os": "linux"}
        legacy_integrity = None
        legacy_identity = None
    source_estimate = _mapped_bounds(components, destination_root=prepared_root, volume_snapshots=volume_snapshots) if components else {"bytes": 0, "allocated_bytes": 0, "destination_allocated_bytes": 0, "entries": 0, "inodes": 0, "temporary_access_bytes": 0, "temporary_access_inodes": 0}
    docker_store_root = _docker_storage_root()
    system_temp_root = Path(tempfile.gettempdir())
    storage_paths = [publication_root, prepared_root, system_temp_root, docker_store_root, *(path for name, path in components.items() if name not in volume_snapshots), trusted_root, trust.public_key_path, allowlist_path, journal_path]
    # Protect the publication and verifier temporary files before retained
    # authority verification creates its bounded archive/trusted-root copies.
    _assert_preparation_retained_verification_storage(storage_paths, publication_root, identity, source_estimate, image_observation, legacy_image_observation, database_headroom_bytes, host_headroom_bytes)
    store.verify_retained_offline(identity_sha256, trusted_root=trusted_root, trusted_root_version=trusted_root_version, authorization_public_key=trust.public_key_path, authorization_key_id=trust.expected_key_id, authorization_key_fingerprint=trust.expected_public_key_sha256, authorization_allowlist=allowlist_path, authorization_trust=trust)
    # The retained verifier has cleaned up before this second gate. Protect
    # the separate archive-measurement peak before creating its snapshots.
    _assert_preparation_measurement_storage(storage_paths, publication_root, identity, source_estimate, image_observation, legacy_image_observation, database_headroom_bytes, host_headroom_bytes)
    candidate_measurement = _measure_candidate_archive(release_path / "artifact-service.zip", identity, run_metadata, prepared_root)
    storage_requirements = _preparation_storage_requirements(identity, candidate_measurement, source_estimate, image_observation, legacy_image_observation)
    initial_assessment = retention.assess_storage(
        storage_paths,
        temporary_bytes=storage_requirements["temporary_bytes"],
        persistent_bytes=storage_requirements["persistent_bytes"],
        preserved_runtime_bytes=retention.retained_bytes(publication_root),
        incremental_preservation_bytes=storage_requirements["incremental_preservation_bytes"],
        database_headroom_bytes=database_headroom_bytes,
        host_headroom_bytes=host_headroom_bytes,
        temporary_inodes=storage_requirements["temporary_inodes"],
        persistent_inodes=storage_requirements["persistent_inodes"],
    )
    _require(initial_assessment.status == "PASS", "simultaneous candidate and legacy storage/inode admission is insufficient")
    # Historical evidence is explicitly reverified through the existing official
    # verifier before publication. It is not authority; current authority is
    # checked again under the retention lock.
    with _operation_lock(deployment_lock_file), retention.activity_lock(publication_root):
        # Retained state, evidence, and admission are revalidated under the
        # lock before any materialization. Replay verification is inside the retention lock so the preparation
        # order is FB-027 deployment lock -> retention lock -> replay journal,
        # matching delivery and avoiding a retention/journal lock inversion.
        state = store.load()
        current_record = state["releases"].get(identity_sha256)
        _require(current_record == retained_record, "retained candidate state changed during preparation")
        store._verify_owned_release(release_path, current_record)
        locked_baseline = store.legacy_baseline_status()
        _require(locked_baseline == existing_baseline, "legacy baseline state changed during preparation")
        source_estimate = _mapped_bounds(components, destination_root=prepared_root, volume_snapshots=volume_snapshots) if components else {"bytes": 0, "allocated_bytes": 0, "destination_allocated_bytes": 0, "entries": 0, "inodes": 0, "temporary_access_bytes": 0, "temporary_access_inodes": 0}
        if source_value is not None:
            observed_legacy = _observe_legacy_container(source_value, components, repository_root)
            volume_snapshots = observed_legacy.get("volume_snapshots", {})
            legacy_observation = _legacy_observation_metadata(observed_legacy)
            legacy_image_observation = {"image": source_value["image"], "platform": source_value["platform"], "digest": source_value["image_digest"], "bytes": legacy_observation["image_bytes"], "image_id": legacy_observation.get("image_id"), "protected_image_ref": legacy_observation.get("protected_image_ref"), "protected_container_id": legacy_observation.get("protected_container_id"), "protected_container_name": legacy_observation.get("protected_container_name"), "architecture": "amd64", "os": "linux"}
            source_estimate = _mapped_bounds(components, destination_root=prepared_root, volume_snapshots=volume_snapshots)
        _assert_preparation_measurement_storage(storage_paths, publication_root, identity, source_estimate, image_observation, legacy_image_observation, database_headroom_bytes, host_headroom_bytes)
        _verify_current_candidate_authorization(release_path, identity, trust, allowlist, journal_path, publication_root, now=provenance._now_utc())
        candidate_measurement = _measure_candidate_archive(release_path / "artifact-service.zip", identity, run_metadata, prepared_root)
        storage_requirements = _preparation_storage_requirements(identity, candidate_measurement, source_estimate, image_observation, legacy_image_observation)
        assessment = retention.assess_storage(
            storage_paths,
            temporary_bytes=storage_requirements["temporary_bytes"],
            persistent_bytes=storage_requirements["persistent_bytes"],
            preserved_runtime_bytes=retention.retained_bytes(publication_root),
            incremental_preservation_bytes=storage_requirements["incremental_preservation_bytes"],
            database_headroom_bytes=database_headroom_bytes,
            host_headroom_bytes=host_headroom_bytes,
            temporary_inodes=storage_requirements["temporary_inodes"],
            persistent_inodes=storage_requirements["persistent_inodes"],
        )
        _require(assessment.status == "PASS", "simultaneous candidate and legacy storage/inode admission is insufficient")
        operation_id = f"prepare-{identity_sha256}"
        previous_operation = state["operations"].get(operation_id)
        expected_metadata_sha256 = previous_operation.get("metadata_sha256") if isinstance(previous_operation, dict) else None
        _require(not (isinstance(previous_operation, dict) and isinstance(previous_operation.get("metadata_sha256"), str) and not candidate_dir.exists()), "committed preparation metadata is present but candidate material is missing; explicit recovery reconciliation is required")
        store.mark_operation(operation_id, identity_sha256, kind="immutable-runtime-preparation", phase="admission-approved", recovery_required=False, assume_locked=True)
        if source_value is not None:
            # Docker custody is the first mutating step.  It is deliberately
            # after the canonical lock, current authorization, both storage
            # admissions, and durable operation ownership.
            try:
                custody = _protect_legacy_image_custody(legacy_observation or {})
                legacy_image_observation.update(custody)
                if legacy_observation is not None:
                    legacy_observation.update(custody)
            except BaseException:
                store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                raise
        _require(not (isinstance(previous_operation, dict) and previous_operation.get("phase") == "completed" and not candidate_dir.exists()), "completed preparation operation is missing its published candidate material")
        if candidate_dir.exists() or candidate_dir.is_symlink():
            try:
                candidate_metadata = _verify_existing_preparation(candidate_dir, identity, identity_sha256, release_path / "artifact-service.zip", run_metadata, expected_metadata_sha256=expected_metadata_sha256, durable=durable)
            except BaseException:
                store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                raise
            _require(existing_baseline.get("status") == "preserved-verified", "existing candidate preparation has no durable legacy baseline; recovery is required")
            _require(candidate_metadata.get("legacy", {}).get("integrity") == existing_baseline["integrity"], "existing candidate preparation is not bound to the preserved legacy baseline")
            metadata_digest = hashlib.sha256(_stable_file(candidate_dir / "preparation.json", 4 * 1024 * 1024, "preparation metadata")[0]).hexdigest()
            store.update_operation(operation_id, phase="completed", metadata_sha256=metadata_digest, assume_locked=True)
        else:
            interrupted = sorted(path for path in prepared_root.iterdir() if path.name.startswith(".prepare-"))
            interrupted_legacy = sorted(path for path in prepared_root.iterdir() if path.name.startswith(".legacy-runtime-"))
            interrupted_volume = sorted(path for path in prepared_root.iterdir() if path.name.startswith(".legacy-volume-"))
            _require(len(interrupted) <= 1, "multiple interrupted candidate workspaces remain ambiguous")
            _require(len(interrupted_legacy) <= 1, "multiple interrupted legacy workspaces remain ambiguous")
            _require(not interrupted_volume, "interrupted legacy volume access requires explicit recovery cleanup")
            legacy_metadata = None
            if legacy_integrity is None:
                _require(source_value is not None, "legacy source evidence is unavailable for the first baseline capture")
                if legacy_dir.exists() or legacy_dir.is_symlink():
                    _require(legacy_dir.is_dir() and not legacy_dir.is_symlink(), "interrupted legacy publication is not a real directory")
                    try:
                        observed_legacy = _observe_legacy_container(source_value, components, repository_root)
                        source_integrity = _mapped_integrity(components, volume_snapshots=observed_legacy.get("volume_snapshots", {}))
                        _validate_legacy_runtime_contents(legacy_dir, source_value["startup"])
                        _validate_legacy_runtime_revision_markers(legacy_dir, source_value["checkout_revision"])
                        legacy_integrity = _integrity(legacy_dir, maximum_bytes=MAX_LEGACY_BYTES, maximum_entries=MAX_LEGACY_ENTRIES)
                        _require(legacy_integrity == source_integrity, "interrupted legacy publication does not match the observed source")
                    except BaseException:
                        store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                        raise
                    store.update_operation(operation_id, phase="legacy-published", assume_locked=True)
                elif interrupted_legacy:
                    legacy_stage = interrupted_legacy[0]
                    try:
                        observed_legacy = _observe_legacy_container(source_value, components, repository_root)
                        source_integrity = _mapped_integrity(components, volume_snapshots=observed_legacy.get("volume_snapshots", {}))
                        _validate_legacy_runtime_contents(legacy_stage, source_value["startup"])
                        _validate_legacy_runtime_revision_markers(legacy_stage, source_value["checkout_revision"])
                        legacy_integrity = _integrity(legacy_stage, maximum_bytes=MAX_LEGACY_BYTES, maximum_entries=MAX_LEGACY_ENTRIES)
                        _require(legacy_integrity == source_integrity, "interrupted legacy workspace does not match the observed source")
                        _fsync_tree(legacy_stage, required=durable)
                        _publish_directory_no_replace(legacy_stage, legacy_dir, durable=durable)
                    except BaseException:
                        store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                        raise
                    store.update_operation(operation_id, phase="legacy-published", assume_locked=True)
                else:
                    try:
                        legacy_integrity = _copy_legacy_runtime(source_value, legacy_dir, repository_root, durable=durable)
                    except BaseException:
                        store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                        raise
                    store.update_operation(operation_id, phase="legacy-published", assume_locked=True)
                legacy_identity = {"container_id": source_value["container_id"], "checkout_revision": source_value["checkout_revision"], "image": source_value["image"], "image_digest": source_value["image_digest"], "platform": source_value["platform"], "startup": source_value["startup"], "image_observation": legacy_image_observation, "container_observation": legacy_observation}
                legacy_record = {"contract": "clashcookies.legacy-runtime-baseline", "version": 1, "id": retention.LEGACY_BASELINE_ID, "authenticated": False, "protected": True, "status": "preserved-verified", "runtime_path": str(legacy_dir), "integrity": legacy_integrity, "identity": legacy_identity}
                try:
                    store.register_legacy_baseline(legacy_record, assume_locked=True)
                except BaseException:
                    store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                    raise
                store.update_operation(operation_id, phase="legacy-registered", assume_locked=True)
            stage = interrupted[0] if interrupted else Path(tempfile.mkdtemp(prefix=".prepare-", dir=prepared_root))
            try:
                recovered_metadata = None
                if interrupted:
                    validation, runtime_integrity, recovered_metadata = _recover_candidate_stage(stage, release_path / "artifact-service.zip", identity, identity_sha256, run_metadata, durable=durable)
                else:
                    validation = provenance.validate_candidate_archive_contents(release_path / "artifact-service.zip", provenance.TrustedReleaseIdentity(**identity), run_metadata, workspace=stage)
                    runtime_integrity = _integrity(stage / "extracted-runtime")
                    _cleanup_candidate_validation_inputs(stage, identity)
                store.update_operation(operation_id, phase="candidate-extracted", assume_locked=True)
                if recovered_metadata is None:
                    recovered_runtime = stage / "runtime"
                    extracted_runtime = stage / "extracted-runtime"
                    _fsync_tree(recovered_runtime if interrupted else extracted_runtime, required=durable)
                    metadata = {
                    "contract": PREPARATION_CONTRACT,
                    "version": PREPARATION_VERSION,
                    "status": "prepared-not-activated",
                    "candidate": {"identity_sha256": identity_sha256, "identity": identity, "runtime_integrity": runtime_integrity, "runtime_layout": "runtime", "image": identity["image"], "image_digest": identity["image_digest"], "platform": identity["platform"], "archive_validation": validation},
                    "legacy": {"status": "preserved-verified", "authenticated": False, "baseline_id": retention.LEGACY_BASELINE_ID, "runtime_layout": "legacy-runtime-baseline", "identity": legacy_identity, "integrity": legacy_integrity},
                    "retention": {"publication": str(release_path), "operation_id": f"prepare-{identity_sha256}", "registered": True, "active_pointer_changed": False, "previous_pointer_changed": False},
                    "recovery": {"state": "none", "protected": True},
                    "resource_measurements": {"candidate_archive_bytes": identity["archive_bytes"], "candidate_archive": candidate_measurement, "storage_requirements": storage_requirements, "retained_evidence_bytes": retention.retained_bytes(publication_root), "image": image_observation, "legacy_image": legacy_image_observation, "docker_storage_root": str(docker_store_root), "database_headroom_bytes": database_headroom_bytes, "host_headroom_bytes": host_headroom_bytes, "source_bounds": source_estimate, "storage": {"status": assessment.status, "required_bytes": assessment.required_bytes, "required_inodes": assessment.required_inodes, "filesystems": list(assessment.filesystems)}},
                    }
                    final_runtime = recovered_runtime
                    if not interrupted:
                        os.rename(extracted_runtime, final_runtime)
                else:
                    metadata = recovered_metadata
                    _require(metadata.get("legacy", {}).get("integrity") == legacy_integrity, "interrupted preparation legacy binding changed")
                    final_runtime = stage / "runtime"
                for child in list(stage.iterdir()):
                    if child == final_runtime:
                        continue
                    if recovered_metadata is not None and child.name == "preparation.json":
                        continue
                    _require(child.is_file() and not child.is_symlink(), "candidate staging workspace contains unexpected material")
                    child.unlink()
                if recovered_metadata is None:
                    _write_private(stage / "preparation.json", {**metadata, "candidate": {**metadata["candidate"], "runtime_path": str(candidate_dir / "runtime")}, "legacy": {**metadata["legacy"], "runtime_path": str(legacy_dir)}, "resource_measurements": {**metadata["resource_measurements"], "prepared_runtime_root": str(prepared_root)}}, durable=durable)
                _fsync_tree(stage, required=durable)
                _publish_directory_no_replace(stage, candidate_dir, durable=durable)
                candidate_metadata = _read_preparation(candidate_dir / "preparation.json")
                store.update_operation(operation_id, phase="candidate-published", assume_locked=True)
                metadata_digest = hashlib.sha256(_stable_file(candidate_dir / "preparation.json", 4 * 1024 * 1024, "preparation metadata")[0]).hexdigest()
                store.update_operation(operation_id, phase="completed", metadata_sha256=metadata_digest, assume_locked=True)
            except BaseException:
                store.update_operation(operation_id, phase="recovery-required", assume_locked=True)
                raise
            finally:
                # A failed process leaves the stage for exact archive-bound
                # recovery; a successful no-replacement publish consumes it.
                pass
        return candidate_metadata


def main() -> int:
    parser = argparse.ArgumentParser(description="prepare an exact retained runtime without activation")
    parser.add_argument("prepare", nargs="?")
    parser.add_argument("--publication-root", required=True)
    parser.add_argument("--prepared-root", required=True)
    parser.add_argument("--repository-root", required=True)
    parser.add_argument("--identity-sha256", required=True)
    parser.add_argument("--identity-file")
    parser.add_argument("--authorization-policy", required=True)
    parser.add_argument("--trusted-root", required=True)
    parser.add_argument("--trusted-root-version", required=True)
    parser.add_argument("--legacy-source", required=True)
    parser.add_argument("--deployment-lock-file", required=True)
    parser.add_argument("--database-headroom-bytes", type=int, required=True)
    parser.add_argument("--host-headroom-bytes", type=int, required=True)
    args = parser.parse_args()
    result = prepare_immutable_runtime(publication_root=Path(args.publication_root), prepared_root=Path(args.prepared_root), repository_root=Path(args.repository_root), identity_sha256=args.identity_sha256, identity_file=Path(args.identity_file) if args.identity_file else None, authorization_policy=Path(args.authorization_policy), trusted_root=Path(args.trusted_root), trusted_root_version=args.trusted_root_version, legacy_source=Path(args.legacy_source), deployment_lock_file=Path(args.deployment_lock_file), database_headroom_bytes=args.database_headroom_bytes, host_headroom_bytes=args.host_headroom_bytes)
    print(json.dumps(result, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (PreparationError, retention.RetentionError, provenance.ProvenanceError, OSError, ValueError) as error:
        print(f"[immutable-runtime-preparation] blocked: {error}", file=__import__("sys").stderr)
        raise SystemExit(1)
