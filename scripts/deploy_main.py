#!/usr/bin/env python3
"""Owner-operated Windows orchestration for the existing production authorities.

This module intentionally does not implement a receiver, signer, runtime
executor, retention store, or workflow.  It validates owner-local custody and
coordinates the already reviewed provenance, trusted SSH, preparation, and
activation boundaries.  The default configuration lives outside the checkout.
"""

from __future__ import annotations

import argparse
import base64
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
import textwrap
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
MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024
MAX_WORKFLOW_RUN_PAGES = 128
CANDIDATE_WORKFLOW = ".github/workflows/runtime-artifact.yml"
STANDARD_CI_WORKFLOW = ".github/workflows/ci.yml"
RECEIVER_PREFLIGHT_CONTRACT = "clashcookies.receiver-deployment-preflight"
PREPARATION_READBACK_CONTRACT = "clashcookies.immutable-preparation-readback"
ACTIVATION_VERIFICATION_CONTRACT = "clashcookies.receiver-activation-verification"
WINDOWS_RECOVERY_EVIDENCE_CONTRACT = "clashcookies.windows-disposable-restore-observation"
RECEIVER_AUTHORIZATION_POLICY_FIELDS = frozenset({
    "contract", "version", "repository", "destination", "artifact_class",
    "authorization_context", "public_key_path", "key_id", "key_fingerprint",
    "allowlist_path", "journal_path",
})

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
    if len(completed.stdout.encode("utf-8", errors="replace")) > MAX_COMMAND_OUTPUT_BYTES or len(completed.stderr.encode("utf-8", errors="replace")) > MAX_COMMAND_OUTPUT_BYTES:
        return CommandResult(1, "", "command output exceeded the bounded orchestration limit")
    return CommandResult(completed.returncode, completed.stdout, completed.stderr)


def _load_module(path: Path, name: str) -> Any:
    import importlib.util
    resolved = str(path.resolve())
    for loaded in list(sys.modules.values()):
        if loaded is None:
            continue
        loaded_path = getattr(loaded, "__file__", None)
        if isinstance(loaded_path, str) and str(Path(loaded_path).resolve()) == resolved:
            return loaded
    spec = importlib.util.spec_from_file_location(name, path)
    _require(spec is not None and spec.loader is not None, f"unable to load {name}")
    module = importlib.util.module_from_spec(spec)
    # Dataclasses and sibling dynamic imports consult sys.modules while the
    # module is being executed.  Register it before exec so native Windows
    # loading exercises the same import contract as normal Python imports.
    sys.modules[name] = module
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


def _load_windows_recovery_evidence(config: "DeployConfig", backup_id: str, *, now: datetime, max_age_seconds: int) -> dict[str, Any]:
    """Consume the owner-local output of the established Windows restore procedure."""
    path = config.custody_path("recovery_evidence", required=False)
    _require(path is not None, "independent Windows recovery evidence is unavailable; run ops/backup/verify-windows-recovery.ps1 and set custody.recovery_evidence to its output")
    _outside(path, config.repository_root, "custody.recovery_evidence")
    _safe_local_path(path, "custody.recovery_evidence", directory=False)
    try:
        raw = path.read_bytes()
        value = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail(f"custody.recovery_evidence is unreadable: {error}")
    _require(raw == _canonical(value) + b"\n", "custody.recovery_evidence is not canonical JSON")
    _require(isinstance(value, dict) and set(value) == {"contract", "version", "source", "status", "backup", "restore"}, "custody.recovery_evidence contract is unsupported")
    _require(value.get("contract") == WINDOWS_RECOVERY_EVIDENCE_CONTRACT and value.get("version") == 1 and value.get("status") == "verified", "custody.recovery_evidence is not an authenticated Windows restore observation")
    backup = value.get("backup")
    restore = value.get("restore")
    _require(isinstance(backup, dict) and set(backup) == {"backupId", "archivePath", "archiveSha256", "archiveBytes", "objectKey", "objectSha256", "objectBytes"}, "custody.recovery_evidence backup binding is incomplete")
    source = value.get("source")
    _require(isinstance(source, dict) and set(source) == {"authority", "databaseIdentitySha256"} and source.get("authority") == "existing-production-wrapper-operational-preflight", "custody.recovery_evidence source binding is incomplete")
    _require(isinstance(restore, dict) and set(restore) == {"status", "mode", "observedAt", "freshUntil", "destinationDatabaseIdentitySha256", "pgRestoreList", "transactionalRestore"}, "custody.recovery_evidence restore binding is incomplete")
    _require(backup.get("backupId") == backup_id, "Windows recovery evidence is not bound to the latest successful backup")
    archive_path = _absolute(backup.get("archivePath"), "custody.recovery_evidence.backup.archivePath")
    _outside(archive_path, config.repository_root, "recovery archive")
    _safe_local_path(archive_path, "recovery archive", directory=False)
    _require(archive_path.name == f"clashcookies-prod-{backup_id}.dump.age", "recovery archive filename is not bound to the latest backup ID")
    archive_bytes = archive_path.read_bytes()
    archive_sha = hashlib.sha256(archive_bytes).hexdigest()
    _require(type(backup.get("archiveBytes")) is int and backup["archiveBytes"] == len(archive_bytes), "recovery archive size does not match retained evidence")
    _require(backup.get("archiveSha256") == archive_sha and backup.get("objectSha256") == archive_sha, "recovery archive digest does not match the retained object and local bytes")
    _require(type(backup.get("objectBytes")) is int and backup["objectBytes"] == len(archive_bytes), "recovery object size does not match the retained archive")
    _require(isinstance(backup.get("objectKey"), str) and backup["objectKey"].endswith(archive_path.name), "recovery object key is not bound to the retained archive")
    _require(restore.get("status") == "verified" and restore.get("mode") == "disposable" and restore.get("pgRestoreList") == "verified" and restore.get("transactionalRestore") == "verified", "Windows recovery procedure did not verify the disposable restore")
    observed = _timestamp(restore.get("observedAt"), "Windows recovery evidence observedAt")
    fresh_until = _timestamp(restore.get("freshUntil"), "Windows recovery evidence freshUntil")
    _require(observed <= now < fresh_until and (now - observed).total_seconds() <= max_age_seconds and (fresh_until - observed).total_seconds() <= max_age_seconds, "Windows recovery evidence is stale, future-dated, or outside its freshness bound")
    source_identity = source.get("databaseIdentitySha256")
    destination_identity = restore.get("destinationDatabaseIdentitySha256")
    _require(isinstance(source_identity, str) and SHA256_RE.fullmatch(source_identity) is not None, "Windows recovery evidence source database identity is malformed")
    _require(isinstance(destination_identity, str) and SHA256_RE.fullmatch(destination_identity) is not None, "Windows recovery evidence disposable database identity is malformed")
    return {"status": "verified", "mode": "disposable", "backupId": backup_id, "sourceDatabaseIdentitySha256": source_identity, "destinationDatabaseIdentitySha256": destination_identity, "archiveSha256": archive_sha, "observedAt": restore["observedAt"], "freshUntil": restore["freshUntil"], "evidenceSha256": hashlib.sha256(raw).hexdigest(), "archivePath": str(archive_path), "objectKey": backup["objectKey"]}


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


def _json_command_result(result: CommandResult, label: str) -> Any:
    _require(result.returncode == 0, f"{label} failed: {result.stderr.strip() or result.stdout.strip()}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        _fail(f"{label} returned malformed JSON: {error}")


def _gh_json(config: DeployConfig, endpoint: str, *, runner: Runner, timeout: int = 120) -> Any:
    gh = str(config.local.get("gh_executable", "gh"))
    result = runner([gh, "api", endpoint], cwd=config.repository_root, timeout=timeout)
    return _json_command_result(result, f"authenticated GitHub API request {endpoint}")


def _gh_workflow_runs(config: DeployConfig, workflow: str, *, head_sha: str, runner: Runner) -> list[dict[str, Any]]:
    """Read bounded complete pages without treating page size as total history."""
    all_runs: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    expected_total: int | None = None
    for page in range(1, MAX_WORKFLOW_RUN_PAGES + 1):
        workflow_file = workflow.rsplit("/", 1)[-1]
        _require(GIT_SHA_RE.fullmatch(head_sha) is not None, "workflow discovery head SHA is malformed", EXIT_AUTHORIZATION)
        response = _gh_json(config, f"repos/{config.repository}/actions/workflows/{workflow_file}/runs?branch=main&event=push&head_sha={head_sha}&per_page=100&page={page}", runner=runner)
        _require(isinstance(response, dict) and isinstance(response.get("workflow_runs"), list), f"{workflow} workflow-run response is malformed", EXIT_AUTHORIZATION)
        total = response.get("total_count")
        page_runs = response["workflow_runs"]
        _require(type(total) is int and total >= 0 and len(page_runs) <= 100, f"{workflow} workflow-run pagination metadata is malformed", EXIT_AUTHORIZATION)
        if expected_total is None:
            expected_total = total
        _require(total == expected_total, f"{workflow} workflow-run pagination total changed", EXIT_AUTHORIZATION)
        _require(all(isinstance(item, dict) for item in page_runs), f"{workflow} workflow-run page contains malformed metadata", EXIT_AUTHORIZATION)
        for item in page_runs:
            run_id = item.get("id")
            _require(type(run_id) is int and run_id > 0 and run_id not in seen_ids, f"{workflow} workflow-run pagination contains duplicate or malformed IDs", EXIT_AUTHORIZATION)
            seen_ids.add(run_id)
            all_runs.append(item)
        if len(all_runs) >= expected_total or not page_runs:
            return all_runs
    _fail(f"{workflow} workflow-run pagination exceeded its bound", EXIT_AUTHORIZATION)


def _remote_json(config: DeployConfig, code: str, arguments: dict[str, Any], *, runner: Runner, timeout: int = 1800, label: str) -> dict[str, Any]:
    encoded = json.dumps(arguments, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    remote_command = "python3 -c " + shlex.quote(code) + " " + shlex.quote(encoded)
    result = _remote(config, [remote_command], runner=runner, timeout=timeout)
    value = _json_command_result(result, label)
    _require(isinstance(value, dict), f"{label} must return an object")
    return value


def _source_database_identity(config: DeployConfig, *, runner: Runner) -> str:
    """Read the incumbent database identity through the existing migration authority."""
    code = textwrap.dedent(
        r'''
        import json, sys
        from pathlib import Path

        args = json.loads(sys.argv[1])
        sys.path.insert(0, str(Path(args["repository_root"]) / "scripts"))
        import migration_compatibility as migrations

        state = migrations.inspect_database(Path(args["repository_root"]), Path(args["runtime_env_file"]), timeout_seconds=30.0)
        print(json.dumps({"database_identity_sha256": state.identity_sha256}, sort_keys=True))
        ''').strip()
    repository_root = config.receiver_path("repository_root")
    runtime_env_file = config.receiver.get("runtime_env_file", repository_root + "/.env")
    value = _remote_json(config, code, {"repository_root": repository_root, "runtime_env_file": runtime_env_file}, runner=runner, timeout=120, label="production source database identity inspection")
    identity = value.get("database_identity_sha256")
    _require(isinstance(identity, str) and SHA256_RE.fullmatch(identity) is not None, "production source database identity inspection returned a malformed digest")
    return identity


def _receiver_preflight(config: DeployConfig, target_sha: str, *, identity_sha: str | None = None, preparation_sha: str | None = None, operation_id: str | None = None, runner: Runner) -> dict[str, Any]:
    """Read current receiver-owned retention, trust, allowlist, and journals."""
    code = textwrap.dedent(
        r'''
        import hashlib, json, os, stat, subprocess, sys
        from datetime import datetime, timedelta, timezone
        from pathlib import Path

        args = json.loads(sys.argv[1])
        def regular(path, label):
            path = Path(path)
            meta = os.lstat(path)
            if not stat.S_ISREG(meta.st_mode) or stat.S_ISLNK(meta.st_mode):
                raise RuntimeError(label + " is not a regular file")
            raw = path.read_bytes()
            if not raw or len(raw) > 4 * 1024 * 1024:
                raise RuntimeError(label + " is empty or oversized")
            return raw
        def directory(path, label):
            meta = os.lstat(path)
            if not stat.S_ISDIR(meta.st_mode) or stat.S_ISLNK(meta.st_mode):
                raise RuntimeError(label + " is not a real directory")
        def obj(path, label):
            raw = regular(path, label)
            value = json.loads(raw.decode("utf-8"))
            if not isinstance(value, dict):
                raise RuntimeError(label + " is not an object")
            return value, hashlib.sha256(raw).hexdigest()
        publication = args["publication_root"]
        policy_path = args["authorization_policy"]
        state_path = str(Path(publication) / "retention-state.json")
        policy_raw = regular(policy_path, "authorization policy")
        policy = json.loads(policy_raw.decode("utf-8"))
        if not isinstance(policy, dict) or policy_raw != json.dumps(policy, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("utf-8"):
            raise RuntimeError("authorization policy is not canonical")
        policy_sha = hashlib.sha256(policy_raw).hexdigest()
        if set(policy) != {"contract", "version", "repository", "destination", "artifact_class", "authorization_context", "public_key_path", "key_id", "key_fingerprint", "allowlist_path", "journal_path"} or policy.get("contract") != "clashcookies.receiver-authorization-policy" or policy.get("version") != 1:
            raise RuntimeError("authorization policy contract is unsupported")
        allowlist_path = policy.get("allowlist_path")
        if not isinstance(allowlist_path, str) or not allowlist_path.startswith("/"):
            raise RuntimeError("receiver allowlist path is not an absolute POSIX path")
        allowlist, allowlist_sha = obj(allowlist_path, "receiver authorization allowlist")
        state, state_sha = obj(state_path, "retention state")
        expected_identity = None
        expected_identity_sha = None
        offline_expectation = None
        offline_expectation_sha = None
        expected_identity_path = Path(args["expected_identity"])
        offline_expectation_path = Path(args["offline_expectation"])
        if expected_identity_path.exists() or expected_identity_path.is_symlink():
            expected_identity, expected_identity_sha = obj(expected_identity_path, "receiver expected candidate identity")
        if offline_expectation_path.exists() or offline_expectation_path.is_symlink():
            offline_expectation, offline_expectation_sha = obj(offline_expectation_path, "receiver offline verification expectation")
        if args.get("candidate_identity_sha256"):
            if expected_identity is None or offline_expectation is None:
                raise RuntimeError("candidate-specific receiver expectations are not installed")
            if expected_identity.get("source_sha") != args["expected_target_sha"]:
                raise RuntimeError("receiver expected identity is not bound to the requested candidate")
        now = datetime.now(timezone.utc)
        def command(argv, label):
            result = subprocess.run(argv, capture_output=True, text=True, check=False, timeout=30)
            if result.returncode != 0:
                raise RuntimeError(label + " failed: " + (result.stderr or result.stdout).strip())
            return result.stdout
        service = args["backup_service"]
        show = command([args["systemctl"], "show", service, "--property=Result,ActiveState,ExecMainStatus", "--no-page"], "backup service inspection")
        journal = command([args["journalctl"], "-u", service, "--output=json", "--no-pager", "-n", "100"], "backup journal inspection")
        successful_backup = None
        for line in journal.splitlines():
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            message = str(entry.get("MESSAGE", ""))
            if "[backup] completed backupId=" in message:
                backup_id = message.split("backupId=", 1)[1].split()[0]
                successful_backup = {"backupId": backup_id, "message": message, "observedAt": datetime.fromtimestamp(int(entry.get("__REALTIME_TIMESTAMP", "0")) / 1000000, tz=timezone.utc).isoformat().replace("+00:00", "Z")}
        if successful_backup is None or "Result=success" not in show:
            raise RuntimeError("backup freshness is not proven by the established backup service")
        backup_observed = datetime.fromisoformat(successful_backup["observedAt"].replace("Z", "+00:00"))
        if backup_observed > now or (now - backup_observed).total_seconds() > args["backup_max_age_seconds"]:
            raise RuntimeError("established backup success evidence is stale or future-dated")
        container_ids = [item.strip() for item in command([args["docker"], "ps", "--filter", "name=^" + args["container_name"] + "$", "--format", "{{.ID}}"], "singleton inspection").splitlines() if item.strip()]
        if len(container_ids) != 1:
            raise RuntimeError("current production singleton ownership is not exactly one")
        inspected = json.loads(command([args["docker"], "inspect", container_ids[0]], "runtime inspection"))
        if not isinstance(inspected, list) or len(inspected) != 1 or not isinstance(inspected[0], dict):
            raise RuntimeError("runtime inspection response is malformed")
        container = inspected[0]
        labels = ((container.get("Config") or {}).get("Labels") or {})
        health_raw = command([args["curl"], "--fail", "--silent", "--show-error", "--max-time", "5", "http://127.0.0.1:" + str(args["host_port"]) + args["health_path"]], "current production health inspection")
        health = json.loads(health_raw)
        health_runtime = health.get("runtime") if isinstance(health, dict) else None
        if not isinstance(health, dict) or health.get("status") != "ok" or health.get("service") != "clashcookies" or not isinstance(health_runtime, dict) or health_runtime.get("runtime_identity_sha256") != state.get("active_release"):
            raise RuntimeError("current production health is not ready")
        storage_rows = command([args["df"], "-Pk", args["publication_root"], args["prepared_root"]], "storage capacity inspection").splitlines()
        storage = {"capacitySufficient": True, "source": "df", "headroomBytes": args["host_headroom_bytes"], "availableInodes": {}}
        if len(storage_rows) < 3:
            raise RuntimeError("receiver storage capacity response is incomplete")
        for row in storage_rows[1:]:
            fields = row.split()
            if len(fields) < 6 or int(fields[3]) * 1024 < args["host_headroom_bytes"]:
                raise RuntimeError("receiver storage capacity is insufficient")
            mount = fields[5]
            statvfs = os.statvfs(mount)
            storage["availableInodes"][mount] = statvfs.f_favail
            if statvfs.f_favail < args["host_headroom_inodes"]:
                raise RuntimeError("receiver inode headroom is insufficient")
        parity = {}
        for name in ("wrapper_script", "adapter_script", "dispatch_script"):
            path = args[name]
            expected = args["approved_" + name + "_sha256"]
            digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()
            if digest != expected:
                raise RuntimeError(name + " parity does not match the approved receiver material")
            parity[name] = {"path": path, "sha256": digest}
        backup = {"fresh": True, "recoverable": False, "source": "systemd-backup-service", **successful_backup}
        singleton = {"count": 1, "containerId": container_ids[0], "labels": labels, "source": "docker-inspection"}
        migration = None
        journal = {}
        for name, path_text in (("activation", args["activation_journal"]), ("delivery", policy.get("journal_path"))):
            if not isinstance(path_text, str):
                raise RuntimeError(name + " journal path is missing")
            directory(path_text, name + " journal")
            entries = []
            for child in sorted(Path(path_text).iterdir()):
                if child.name.startswith(".") or child.name.endswith(".lock"):
                    continue
                if not child.is_file() or child.is_symlink():
                    raise RuntimeError(name + " journal contains unsafe material")
                try:
                    entry = json.loads(child.read_text(encoding="utf-8"))
                except Exception as error:
                    raise RuntimeError(name + " journal entry is malformed: " + str(error))
                if not isinstance(entry, dict):
                    raise RuntimeError(name + " journal entry is not an object")
                entries.append({key: entry.get(key) for key in ("authorization_id", "record_sha256", "retry_key", "scope", "operation", "state", "observed_at")})
            journal[name] = entries
        operations = {}
        for operation_id, operation in (state.get("activation_operations") or {}).items():
            if not isinstance(operation, dict):
                raise RuntimeError("retention activation operation is malformed")
            operations[operation_id] = {
                key: operation.get(key)
                for key in ("operation_id", "phase", "candidate_release", "preparation_metadata_sha256", "incumbent_release", "previous_known_good_release", "rollback_target", "expected_pointer_generation", "rollback_expected_pointer_generation", "observations")
            }
        print(json.dumps({
            "contract": "clashcookies.receiver-deployment-preflight",
            "version": 1,
            "observedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "targetSha": args["target_sha"],
            "retention": {
                "statePath": state_path,
                "stateSha256": state_sha,
                "activeRelease": state.get("active_release"),
                "previousKnownGoodRelease": state.get("previous_known_good_release"),
                "pointerGeneration": state.get("pointer_generation"),
                "activationOperations": operations,
            },
            "authorizationPolicy": {
                "path": policy_path,
                "sha256": policy_sha,
                "contract": policy.get("contract"),
                "repository": policy.get("repository"),
                "destination": policy.get("destination"),
                "artifactClass": policy.get("artifact_class"),
                "authorizationContext": policy.get("authorization_context"),
                "publicKeyPath": policy.get("public_key_path"),
                "keyId": policy.get("key_id"),
                "keyFingerprint": policy.get("key_fingerprint"),
                "allowlistPath": allowlist_path,
                "allowlistSha256": allowlist_sha,
                "allowlist": allowlist,
            },
            "expectations": {"identityPath": args["expected_identity"], "identitySha256": expected_identity_sha, "expectationPath": args["offline_expectation"], "expectationSha256": offline_expectation_sha, "offlineExpectation": offline_expectation},
            "operational": {"contract": "clashcookies.receiver-operational-observation", "version": 2, "authenticated": True, "source": "receiver-established-operational-inspection", "observedAt": now.isoformat().replace("+00:00", "Z"), "freshUntil": (now + timedelta(seconds=args["backup_max_age_seconds"])).isoformat().replace("+00:00", "Z"), "targetSha": args["target_sha"], "candidateIdentitySha256": args.get("candidate_identity_sha256"), "preparationMetadataSha256": args.get("preparation_sha256"), "incumbentRelease": state.get("active_release"), "pointerGeneration": state.get("pointer_generation"), "backup": backup, "health": health, "singleton": singleton, "storage": storage, "migrationPlan": migration, "parity": parity},
            "journals": journal,
        }, sort_keys=True))
        ''').strip()
    response = _remote_json(config, code, {
        "target_sha": target_sha,
        "publication_root": config.receiver_path("publication_root"),
        "authorization_policy": config.receiver_path("authorization_policy"),
        "activation_journal": config.receiver_path("activation_journal"),
        "expected_identity": config.receiver_path("expected_identity"),
        "offline_expectation": config.receiver_path("offline_expectation"),
        "expected_target_sha": target_sha,
        "candidate_identity_sha256": identity_sha,
        "preparation_sha256": preparation_sha,
        "backup_service": str(config.receiver.get("backup_service", "clashcookies-backup.service")),
        "backup_max_age_seconds": int(config.receiver.get("backup_max_age_seconds", 172800)),
        "systemctl": str(config.receiver.get("systemctl_executable", "systemctl")),
        "journalctl": str(config.receiver.get("journalctl_executable", "journalctl")),
        "docker": str(config.receiver.get("docker_executable", "docker")),
        "curl": str(config.receiver.get("curl_executable", "curl")),
        "df": str(config.receiver.get("df_executable", "df")),
        "container_name": str(config.receiver.get("container_name", "clashcookies-app")),
        "host_port": int(config.receiver.get("host_port", 8085)),
        "health_path": str(config.receiver.get("health_path", "/healthz")),
        "publication_root": config.receiver_path("publication_root"),
        "prepared_root": config.receiver_path("prepared_root"),
        "host_headroom_bytes": int(config.receiver.get("host_headroom_bytes", 0)),
        "host_headroom_inodes": int(config.receiver.get("host_headroom_inodes", 4096)),
        "wrapper_script": config.receiver_path("wrapper_script", required=False) or "/home/owner/deploy-prod.sh",
        "adapter_script": config.receiver_path("adapter_script"),
        "dispatch_script": config.receiver_path("dispatch_script"),
        "approved_wrapper_script_sha256": str(config.receiver.get("approved_wrapper_sha256", "")),
        "approved_adapter_script_sha256": str(config.receiver.get("approved_adapter_sha256", "")),
        "approved_dispatch_script_sha256": str(config.receiver.get("approved_dispatch_sha256", "")),
    }, runner=runner, timeout=180, label="receiver deployment preflight")
    remote_backup = ((response.get("operational") or {}).get("backup") or {})
    remote_backup_id = remote_backup.get("backupId")
    _require(isinstance(remote_backup_id, str) and remote_backup_id != "", "receiver backup service did not disclose the latest successful backup identity", EXIT_RESUME)
    recovery = _load_windows_recovery_evidence(config, remote_backup_id, now=datetime.now(timezone.utc), max_age_seconds=int(config.receiver.get("backup_max_age_seconds", 172800)))
    remote_backup.update({"recoverable": True, "source": "owner-operated-windows-disposable-restore", "restore": recovery, "recoveryEvidenceSha256": recovery["evidenceSha256"]})
    response["operational"]["backup"] = remote_backup
    if identity_sha is not None:
        wrapper_probe = textwrap.dedent(
            r'''
            import json, os, subprocess, sys
            args = json.loads(sys.argv[1])
            env = os.environ.copy()
            env.update({
                "CC_IMMUTABLE_RUNTIME_MODE": "preflight",
                "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": args["identity_sha256"],
                "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": args["preparation_sha256"],
                "CC_IMMUTABLE_RUNTIME_OPERATION_ID": args["operation_id"],
                "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": args["publication_root"],
                "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": args["prepared_root"],
                "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": args["repository_root"],
                "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": args["trusted_root"],
                "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": args["trusted_root_version"],
                "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": args["activation_journal"],
                "CC_RECEIVER_TRUSTED_ROOT": args["trusted_root"],
                "CC_RECEIVER_ACTIVATION_JOURNAL": args["activation_journal"],
                "CC_RECEIVER_AUTHORIZATION_POLICY": args["authorization_policy"],
                "DEPLOY_LOCK_FILE": args["deployment_lock_file"],
                "DEPLOY_RUNTIME_ENV_FILE": args["runtime_env_file"],
                "CC_DATABASE_HEADROOM_BYTES": str(args["database_headroom_bytes"]),
                "CC_HOST_HEADROOM_BYTES": str(args["host_headroom_bytes"]),
                "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": args["container_name"],
                "CC_IMMUTABLE_RUNTIME_NETWORK": args["network"],
                "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(args["host_port"]),
                "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": args["health_path"],
            })
            result = subprocess.run([args["python_executable"], args["adapter_script"], "--mode", "preflight"], capture_output=True, text=True, env=env, check=False, timeout=300)
            if result.returncode != 0:
                raise RuntimeError("production wrapper operational preflight failed: " + (result.stderr or result.stdout).strip())
            print(result.stdout)
            ''').strip()
        migration_probe = _remote_json(config, wrapper_probe, {
            "adapter_script": config.receiver_path("adapter_script"),
            "python_executable": str(config.receiver.get("receiver_python_executable", "python3")),
            "identity_sha256": identity_sha,
            "preparation_sha256": preparation_sha,
            "operation_id": operation_id or "preflight",
            "publication_root": config.receiver_path("publication_root"),
            "prepared_root": config.receiver_path("prepared_root"),
            "repository_root": config.receiver_path("repository_root"),
            "trusted_root": config.receiver_path("trusted_root"),
            "trusted_root_version": str(config.receiver["trusted_root_version"]),
            "activation_journal": config.receiver_path("activation_journal"),
            "authorization_policy": config.receiver_path("authorization_policy"),
            "deployment_lock_file": config.receiver_path("deployment_lock_file"),
            "runtime_env_file": config.receiver.get("runtime_env_file", config.receiver_path("repository_root") + "/.env"),
            "database_headroom_bytes": int(config.receiver.get("database_headroom_bytes", 0)),
            "host_headroom_bytes": int(config.receiver.get("host_headroom_bytes", 0)),
            "container_name": str(config.receiver.get("container_name", "clashcookies-app")),
            "network": str(config.receiver.get("network", "clashcookies-prod_default")),
            "host_port": int(config.receiver.get("host_port", 8085)),
            "health_path": str(config.receiver.get("health_path", "/healthz")),
        }, runner=runner, timeout=360, label="production wrapper migration preflight")
        _require(migration_probe.get("contract") == "clashcookies.production-wrapper-operational-preflight" and migration_probe.get("candidateIdentitySha256") == identity_sha and migration_probe.get("preparationMetadataSha256") == preparation_sha, "production wrapper migration preflight is not bound to the exact candidate", EXIT_RESUME)
        response["operational"]["migrationPlan"] = migration_probe.get("migrationPlan")
        response["operational"]["incumbentRelease"] = migration_probe.get("incumbentRelease")
        response["operational"]["pointerGeneration"] = migration_probe.get("pointerGeneration")
        recovery_identity = ((response["operational"].get("backup") or {}).get("restore") or {}).get("sourceDatabaseIdentitySha256")
        _require(recovery_identity == (response["operational"].get("migrationPlan") or {}).get("database_identity_sha256"), "backup recovery evidence is not bound to the wrapper-observed source database identity", EXIT_RESUME)
    _require(response.get("contract") == RECEIVER_PREFLIGHT_CONTRACT and response.get("version") == 1, "receiver preflight contract is unsupported", EXIT_RESUME)
    _require(response.get("targetSha") == target_sha, "receiver preflight target binding changed", EXIT_RESUME)
    policy = response.get("authorizationPolicy")
    retention = response.get("retention")
    operational = response.get("operational")
    expectations = response.get("expectations")
    _require(isinstance(policy, dict) and isinstance(retention, dict) and isinstance(operational, dict) and isinstance(expectations, dict), "receiver preflight omitted trust, retention, expectation, or operational observations", EXIT_RESUME)
    _require(policy.get("repository") == config.repository and policy.get("destination") == config.receiver_path("publication_root"), "receiver authorization policy is bound to the wrong release domain", EXIT_RESUME)
    _require(policy.get("artifactClass") == "production-candidate-runtime-evidence-v1" and policy.get("authorizationContext") == "owner-approved-production-candidate-delivery-v1", "receiver authorization policy is bound to the wrong authorization context", EXIT_RESUME)
    _require(type(retention.get("pointerGeneration")) is int and retention["pointerGeneration"] >= 0, "receiver pointer generation is missing or malformed", EXIT_RESUME)
    operational_observed = _timestamp(operational.get("observedAt"), "receiver operational evidence observedAt")
    operational_expires = _timestamp(operational.get("freshUntil"), "receiver operational evidence freshUntil")
    _require(operational_observed <= datetime.now(timezone.utc) < operational_expires, "receiver operational evidence is stale or future-dated", EXIT_RESUME)
    _require(operational.get("authenticated") is True and operational.get("source") == "receiver-established-operational-inspection" and operational.get("targetSha") == target_sha and operational.get("incumbentRelease") == retention.get("activeRelease") and operational.get("pointerGeneration") == retention.get("pointerGeneration"), "receiver operational evidence is not authenticated and release-bound", EXIT_RESUME)
    _require(operational.get("backup", {}).get("fresh") is True and operational.get("backup", {}).get("recoverable") is True, "receiver backup evidence is not current and recoverable", EXIT_RESUME)
    _require(operational.get("health", {}).get("status") == "ok" and operational.get("singleton", {}).get("count") == 1, "receiver current health/singleton evidence is not authoritative", EXIT_RESUME)
    _require(operational.get("storage", {}).get("capacitySufficient") is True and operational.get("parity"), "receiver operational observations are incomplete", EXIT_RESUME)
    migration = operational.get("migrationPlan")
    if identity_sha is not None:
        _require(isinstance(migration, dict), "receiver migration compatibility plan is missing", EXIT_RESUME)
        activation = _load_module(ROOT / "scripts" / "durable_activation_transaction.py", "deploy_main_preflight_activation_contract")
        try:
            activation.activation_binding(operation_id=operation_id or "preflight", retry_key=operation_id or "preflight", candidate_release=identity_sha, preparation_metadata_sha256=preparation_sha or "b" * 64, incumbent_release=retention.get("activeRelease"), previous_known_good_release=retention.get("previousKnownGoodRelease"), rollback_target=retention.get("activeRelease") or "legacy-runtime-baseline", expected_pointer_generation=retention["pointerGeneration"], destination=config.receiver_path("prepared_root"), execution_mode="operational", migration=migration)
        except Exception as error:
            _fail(f"receiver migration compatibility plan does not match the durable transaction contract: {error}", EXIT_RESUME)
    return response


def _discover_selection_request(config: DeployConfig, target_sha: str, *, runner: Runner) -> dict[str, Any]:
    """Discover the unique successful candidate and exact Standard CI attempts."""
    provenance = _load_module(PROVENANCE, "deploy_main_discovery_provenance")
    candidates = [item for item in _gh_workflow_runs(config, CANDIDATE_WORKFLOW, head_sha=target_sha, runner=runner) if item.get("head_sha") == target_sha and item.get("head_branch") == "main" and item.get("event") == "push" and item.get("status") == "completed" and item.get("conclusion") == "success" and item.get("path") == CANDIDATE_WORKFLOW]
    ci_runs = [item for item in _gh_workflow_runs(config, STANDARD_CI_WORKFLOW, head_sha=target_sha, runner=runner) if item.get("head_sha") == target_sha and item.get("head_branch") == "main" and item.get("event") == "push" and item.get("status") == "completed" and item.get("conclusion") == "success" and item.get("path") == STANDARD_CI_WORKFLOW]
    _require(len(candidates) == 1, "exact main candidate workflow run is missing or ambiguous", EXIT_AUTHORIZATION)
    _require(len(ci_runs) == 1, "exact main Standard CI run is missing or ambiguous", EXIT_AUTHORIZATION)
    candidate = candidates[0]
    standard_ci = ci_runs[0]
    candidate_id = candidate.get("id")
    candidate_attempt = candidate.get("run_attempt")
    ci_id = standard_ci.get("id")
    ci_attempt = standard_ci.get("run_attempt")
    _require(type(candidate_id) is int and type(candidate_attempt) is int and type(ci_id) is int and type(ci_attempt) is int, "discovered workflow run identity is malformed", EXIT_AUTHORIZATION)
    candidate_metadata = _gh_json(config, f"repos/{config.repository}/actions/runs/{candidate_id}/attempts/{candidate_attempt}", runner=runner)
    _require(candidate_metadata.get("head_sha") == target_sha and candidate_metadata.get("run_attempt") == candidate_attempt, "candidate exact-attempt metadata changed", EXIT_AUTHORIZATION)
    repository = candidate_metadata.get("repository")
    owner = repository.get("owner") if isinstance(repository, dict) else None
    head_repository = candidate_metadata.get("head_repository")
    _require(isinstance(repository, dict) and isinstance(owner, dict) and isinstance(head_repository, dict), "candidate exact-attempt repository identity is incomplete", EXIT_AUTHORIZATION)
    revision = candidate_metadata.get("workflow_sha") or target_sha
    _require(isinstance(revision, str) and GIT_SHA_RE.fullmatch(revision) is not None, "candidate workflow revision is missing", EXIT_AUTHORIZATION)
    request = {
        "repository": config.repository,
        "repository_id": int(repository["id"]),
        "repository_owner_id": int(owner["id"]),
        "source_ref": "refs/heads/main",
        "source_sha": target_sha,
        "event": "push",
        "signer_workflow": CANDIDATE_WORKFLOW,
        "signer_revision": revision,
        "producer_revision": revision,
        "run_id": candidate_id,
        "run_attempt": candidate_attempt,
        "artifact_name": provenance.expected_artifact_name(candidate_id, candidate_attempt),
        "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        "archive_name": f"clashcookies-runtime-{target_sha}.tar.gz",
        "platform": provenance.RELEASE_PLATFORM,
        "image": provenance.RELEASE_IMAGE,
        "image_digest": provenance.RELEASE_IMAGE.split("@", 1)[1],
        "authorization_context": provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        "run_head_repository": head_repository.get("full_name"),
        "run_head_repository_id": int(head_repository["id"]),
        "run_head_repository_owner_id": int(head_repository.get("owner", {}).get("id")),
        "run_head_ref": "refs/heads/main",
        "run_head_sha": target_sha,
        "pull_request_number": None,
        "pull_request_head_sha": None,
        "pull_request_head_ref": None,
        "pull_request_base_sha": None,
        "pull_request_base_ref": None,
        "standard_ci_run_id": ci_id,
        "standard_ci_run_attempt": ci_attempt,
    }
    provenance.selection_request_from_json(request)
    return request


def _intake_candidate(config: DeployConfig, target_sha: str, selection_request: dict[str, Any], allowlist: Path, *, runner: Runner) -> dict[str, Any]:
    """Run the existing exact-run/provenance intake and stage its outputs externally."""
    workspace = config.custody_path("workspace")
    assert workspace is not None
    intake = workspace / f"candidate-{target_sha}"
    intake.mkdir(parents=True, exist_ok=True)
    request_path = intake / "selection-request.json"
    _write_json(request_path, selection_request)
    identity_path = intake / "candidate-identity.json"
    context_path = intake / "verification-context.json"
    service_zip = intake / "artifact-service.zip"
    attestation = intake / "attestation-bundle.json"
    _safe_local_path(allowlist, "revision allowlist", directory=False)
    python_executable = str(config.local.get("python_executable", sys.executable))
    result = runner([python_executable, str(PROVENANCE), "--verify-completed-candidate", "--selection-request", str(request_path), "--candidate-service-zip-output", str(service_zip), "--candidate-attestation-bundle-output", str(attestation), "--candidate-verification-context-output", str(context_path), "--candidate-identity-output", str(identity_path), "--authorization-allowlist", str(allowlist)], cwd=config.repository_root, timeout=3600)
    _require(result.returncode == 0, f"exact candidate intake failed: {result.stderr.strip() or result.stdout.strip()}", EXIT_AUTHORIZATION)
    output = _json_command_result(result, "exact candidate intake")
    _require(output.get("authoritative") is False and output.get("independentlyCompleted") is True, "candidate intake output is not the existing non-authoritative contract", EXIT_AUTHORIZATION)
    for path, label in ((identity_path, "candidate identity"), (context_path, "candidate verification context"), (service_zip, "candidate service ZIP"), (attestation, "candidate attestation bundle")):
        _safe_local_path(path, label, directory=False)
    identity_value = _read_json(identity_path, "candidate identity")
    _require(identity_value.get("source_sha") == target_sha and identity_value.get("producer_revision") == selection_request.get("producer_revision") and identity_value.get("signer_revision") == selection_request.get("signer_revision"), "candidate intake identity does not match the discovered exact workflow revision", EXIT_AUTHORIZATION)
    return {"request": request_path, "candidate_identity": identity_path, "verification_context": context_path, "service_zip": service_zip, "attestation_bundle": attestation, "allowlist": allowlist, "output": output}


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
        capture(lambda: _require(isinstance(config.release.get("candidate_identity"), str), "release.candidate_identity is required after automated candidate intake"))
        for name in ("candidate_identity", "verification_context", "service_zip", "attestation_bundle", "selection_request"):
            value = config.release.get(name)
            if value is not None:
                capture(lambda value=value, name=name: _safe_local_path(_absolute(value, f"release.{name}"), f"release.{name}", directory=False))
        allowlist = config.release.get("allowlist") or config.custody.get("allowlist")
        capture(lambda: _safe_local_path(_absolute(allowlist, "revision allowlist"), "revision allowlist", directory=False))
        capture(lambda: _require(GIT_SHA_RE.fullmatch(_git_origin_main_sha(config, runner)) is not None, "origin/main SHA is not a full commit"))
    return blockers


def preflight(config: DeployConfig, *, runner: Runner = _run, bound_target_sha: str | None = None, reuse_persisted_selection: bool = False) -> dict[str, Any]:
    blockers = _validate_local_config(config, runner=runner, require_release=False)
    target_sha = None
    incumbent = None
    receiver = None
    selection_request = None
    try:
        target_sha = bound_target_sha or _git_origin_main_sha(config, runner)
        _require(GIT_SHA_RE.fullmatch(target_sha) is not None, "deployment target SHA is not a full commit", EXIT_AUTHORIZATION)
    except DeployMainError as error:
        if str(error) not in blockers:
            blockers.append(str(error))
    state = _state(config)
    incumbent = state.get("incumbent") or state.get("activeRelease") or "unknown"
    if target_sha:
        try:
            receiver = _receiver_preflight(config, target_sha, runner=runner)
        except DeployMainError as error:
            blockers.append(str(error))
    if target_sha and receiver is not None and reuse_persisted_selection:
        try:
            state = _state(config)
            persisted = state.get("selectionRequestPath")
            if isinstance(persisted, str):
                selection_request = _read_json(_absolute(persisted, "persisted selection request"), "persisted selection request")
        except DeployMainError as error:
            blockers.append(str(error))
    elif target_sha and receiver is not None and config.value.get("auto_intake", True):
        try:
            selection_request = _discover_selection_request(config, target_sha, runner=runner)
        except DeployMainError as error:
            blockers.append(str(error))
    candidate = config.release.get("candidate_identity")
    replacing_verified_target = state.get("phase") == "verified" and state.get("targetSha") != target_sha
    if isinstance(candidate, str) and not replacing_verified_target:
        try:
            identity = _read_json(_absolute(candidate, "release.candidate_identity"), "candidate identity")
            _require(GIT_SHA_RE.fullmatch(str(identity.get("source_sha", identity.get("sourceSha", "")))) is not None, "candidate identity source SHA is malformed")
            if target_sha and identity.get("source_sha", identity.get("sourceSha")) != target_sha:
                blockers.append(f"candidate SHA does not match exact origin/main: candidate={identity.get('source_sha', identity.get('sourceSha'))} origin/main={target_sha}")
        except DeployMainError as error:
            blockers.append(str(error))
    result = {"contract": "clashcookies.deploy-main-preflight", "version": 3, "status": "BLOCKED" if blockers else "PASS", "blockers": sorted(set(blockers)), "incumbent": incumbent, "targetSha": target_sha, "receiver": receiver, "selectionRequest": selection_request, "config": str(config.path)}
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


def _install_remote_allowlist(config: DeployConfig, local_path: Path, receiver: dict[str, Any], operation_id: str, *, runner: Runner) -> dict[str, Any]:
    policy = receiver["authorizationPolicy"]
    remote_path = policy.get("allowlistPath")
    _require(isinstance(remote_path, str), "receiver preflight did not disclose the guarded allowlist path", EXIT_AUTHORIZATION)
    validate_remote_linux_path(remote_path, "receiver.allowlist_path")
    expected_old = policy.get("allowlistSha256")
    _require(isinstance(expected_old, str) and SHA256_RE.fullmatch(expected_old) is not None, "receiver preflight did not disclose the current allowlist digest", EXIT_AUTHORIZATION)
    raw_local = local_path.read_bytes()
    expected_new = hashlib.sha256(raw_local).hexdigest()
    code = textwrap.dedent(
        r'''
        import base64, fcntl, hashlib, json, os, stat, sys
        from pathlib import Path
        args = json.loads(sys.argv[1])
        target = Path(args["target"])
        expected_old = args["expected_old_sha256"]
        expected_new = args["expected_new_sha256"]
        payload = base64.b64decode(args["payload"])
        def private_custody_parent(path, label):
            owner_uid = os.getuid()
            current = path
            found_private = False
            for _ in range(64):
                meta = os.lstat(current)
                if not stat.S_ISDIR(meta.st_mode) or stat.S_ISLNK(meta.st_mode):
                    raise RuntimeError(label + " ancestor is unsafe")
                if meta.st_uid == owner_uid:
                    if meta.st_mode & 0o077:
                        raise RuntimeError(label + " private custody ancestor is too broad")
                    found_private = True
                elif meta.st_uid == 0:
                    if meta.st_mode & 0o022 and not (meta.st_mode & 0o1000 and meta.st_mode & 0o002):
                        raise RuntimeError(label + " trusted system ancestor is writable")
                else:
                    raise RuntimeError(label + " ancestor is not trusted system or private custody")
                if current.parent == current:
                    break
                current = current.parent
            if not found_private:
                raise RuntimeError(label + " has no private owner-controlled custody ancestor")

        def safe_file(path, label):
            if not path.is_absolute() or path.name in {"", ".", ".."}:
                raise RuntimeError(label + " path is unsafe")
            private_custody_parent(path.parent, label)
            if path.exists() or path.is_symlink():
                meta = os.lstat(path)
                if not stat.S_ISREG(meta.st_mode) or stat.S_ISLNK(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_nlink != 1 or meta.st_mode & 0o077:
                    raise RuntimeError(label + " is not a private owner file")
        safe_file(target, "receiver allowlist")
        policy_path = Path(args["policy"])
        safe_file(policy_path, "receiver authorization policy")
        lock_path = target.with_name(target.name + ".deploy-main.lock")
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            lock_meta = os.fstat(lock_fd)
            if not stat.S_ISREG(lock_meta.st_mode) or lock_meta.st_uid != os.getuid() or lock_meta.st_nlink != 1 or lock_meta.st_mode & 0o077:
                raise RuntimeError("receiver allowlist lock custody is unsafe")
            os.fchmod(lock_fd, 0o600)
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            policy = json.loads(policy_path.read_text(encoding="utf-8"))
            if policy.get("contract") != "clashcookies.receiver-authorization-policy" or policy.get("allowlist_path") != str(target):
                raise RuntimeError("receiver authorization policy changed during allowlist installation")
            current_raw = target.read_bytes()
            current_sha = hashlib.sha256(current_raw).hexdigest()
            if current_sha == expected_new:
                idempotent = current_raw == payload
                if not idempotent:
                    raise RuntimeError("existing receiver allowlist has the requested digest but different bytes")
            elif current_sha == expected_old:
                staged = target.with_name(target.name + ".deploy-main-" + args["operation_id"] + ".tmp")
                try:
                    fd = os.open(staged, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(payload)
                        stream.flush()
                        os.fsync(stream.fileno())
                    staged_meta = os.lstat(staged)
                    if staged_meta.st_uid != os.getuid() or staged_meta.st_mode & 0o077 or hashlib.sha256(staged.read_bytes()).hexdigest() != expected_new:
                        raise RuntimeError("staged receiver allowlist custody is unsafe")
                    candidate = json.loads(staged.read_text(encoding="utf-8"))
                    if not isinstance(candidate, dict) or set(candidate) != {"producer_workflow", "producer_revisions", "signer_workflow", "signer_revisions"}:
                        raise RuntimeError("staged receiver allowlist is malformed")
                    os.replace(staged, target)
                    idempotent = False
                except FileExistsError:
                    if staged.read_bytes() != payload:
                        raise RuntimeError("existing staged allowlist differs; refusing overwrite")
                    os.replace(staged, target)
            else:
                raise RuntimeError("receiver allowlist compare-and-swap failed")
            installed = target.read_bytes()
            if hashlib.sha256(installed).hexdigest() != expected_new:
                raise RuntimeError("receiver allowlist readback digest changed")
            policy_after = json.loads(policy_path.read_text(encoding="utf-8"))
            for key in ("public_key_path", "key_id", "key_fingerprint", "repository", "destination", "artifact_class", "authorization_context"):
                if policy_after.get(key) != policy.get(key):
                    raise RuntimeError("receiver trust policy changed during allowlist installation")
            print(json.dumps({"contract": "clashcookies.receiver-allowlist-installation", "version": 1, "allowlistPath": str(target), "allowlistSha256": expected_new, "trustPreserved": True, "compareAndSwap": True, "idempotent": idempotent}, sort_keys=True))
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
            os.close(lock_fd)
        ''').strip()
    installed = _remote_json(config, code, {"target": remote_path, "expected_old_sha256": expected_old, "expected_new_sha256": expected_new, "payload": base64.b64encode(raw_local).decode("ascii"), "operation_id": operation_id, "policy": policy["path"]}, runner=runner, timeout=120, label="receiver authorization allowlist installation")
    _require(installed.get("contract") == "clashcookies.receiver-allowlist-installation" and installed.get("trustPreserved") is True and installed.get("compareAndSwap") is True, "receiver allowlist installation did not prove compare-and-swap trust preservation", EXIT_AUTHORIZATION)
    return installed


def _allowlist_for_revisions(config: DeployConfig, producer_revision: str, signer_revision: str, receiver: dict[str, Any], operation_id: str, *, input_fn: Callable[[str], str], runner: Runner) -> Path:
    provenance = _load_module(PROVENANCE, "deploy_main_allowlist")
    path = _absolute(config.release.get("allowlist") or config.custody.get("allowlist"), "revision allowlist")
    value = _read_json(path, "revision allowlist")
    try:
        allowlist = provenance.authorization_revision_allowlist_from_json(value)
    except provenance.ProvenanceError as error:
        _fail(f"revision allowlist is invalid: {error}")
    remote_policy = receiver.get("authorizationPolicy")
    _require(isinstance(remote_policy, dict), "receiver trust preflight is missing", EXIT_AUTHORIZATION)
    try:
        remote_allowlist = provenance.authorization_revision_allowlist_from_json(remote_policy.get("allowlist"))
    except provenance.ProvenanceError as error:
        _fail(f"receiver revision allowlist is invalid: {error}", EXIT_AUTHORIZATION)
    _require(remote_allowlist.producer_workflow == allowlist.producer_workflow and remote_allowlist.signer_workflow == allowlist.signer_workflow, "local and receiver authorization workflow policy differ", EXIT_AUTHORIZATION)
    # The receiver is the trust authority.  Preserve every revision already
    # trusted there and use its observed digest for the compare-and-swap below.
    value = {"producer_workflow": remote_allowlist.producer_workflow, "producer_revisions": list(remote_allowlist.producer_revisions), "signer_workflow": remote_allowlist.signer_workflow, "signer_revisions": list(remote_allowlist.signer_revisions)}
    allowlist = remote_allowlist
    _write_json(path, value)
    missing = []
    if producer_revision not in allowlist.producer_revisions:
        missing.append(("producer_revisions", producer_revision))
    if signer_revision not in allowlist.signer_revisions:
        missing.append(("signer_revisions", signer_revision))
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
    original_bytes = path.read_bytes()
    _write_json(path, proposed)
    try:
        installed = _install_remote_allowlist(config, path, receiver, operation_id, runner=runner)
    except Exception:
        # A failed receiver CAS must not leave owner-local custody claiming a
        # trust extension that the receiver did not install.
        path.write_bytes(original_bytes)
        raise
    _require(installed.get("allowlistSha256") == hashlib.sha256(path.read_bytes()).hexdigest(), "receiver allowlist installation readback does not match the owner-approved bytes", EXIT_AUTHORIZATION)
    return path


def _allowlist_for_identity(config: DeployConfig, identity: Any, receiver: dict[str, Any], operation_id: str, *, input_fn: Callable[[str], str], runner: Runner) -> Path:
    return _allowlist_for_revisions(config, identity.producer_revision, identity.signer_revision, receiver, operation_id, input_fn=input_fn, runner=runner)


def _offline_expectation(identity: Any, provenance: Any) -> dict[str, Any]:
    """Construct the established verifier expectation from one exact identity."""
    fields = (
        "repository", "repository_id", "repository_owner_id", "source_ref", "source_sha", "event",
        "producer_workflow", "producer_revision", "signer_workflow", "signer_revision", "run_id", "run_attempt",
        "artifact_id", "artifact_name", "artifact_class", "artifact_service_zip_sha256", "artifact_service_zip_bytes",
        "archive_name", "archive_sha256", "archive_bytes", "platform", "image", "image_digest", "authorization_context",
    )
    value = {field: getattr(identity, field) for field in fields}
    value["verifier_version"] = provenance.SUPPORTED_GH_VERSION
    provenance.validate_expectation_identity_binding(identity, value)
    return value


def _install_remote_expectations(config: DeployConfig, identity: Any, receiver: dict[str, Any], operation_id: str, *, runner: Runner) -> dict[str, Any]:
    """Install exact per-candidate identity and verifier expectation under receiver custody."""
    provenance = _load_module(PROVENANCE, "deploy_main_expectation_provenance")
    policy = receiver.get("authorizationPolicy")
    _require(isinstance(policy, dict), "receiver authorization policy is unavailable", EXIT_AUTHORIZATION)
    expected = receiver.get("expectations")
    _require(isinstance(expected, dict), "receiver expectation custody readback is unavailable", EXIT_AUTHORIZATION)
    identity_path = expected.get("identityPath")
    expectation_path = expected.get("expectationPath")
    old_identity = expected.get("identitySha256")
    old_expectation = expected.get("expectationSha256")
    for value, label in ((identity_path, "receiver expected identity path"), (expectation_path, "receiver offline expectation path")):
        _require(isinstance(value, str) and value != "", f"{label} is missing", EXIT_AUTHORIZATION)
    validate_remote_linux_path(identity_path, "receiver.expected_identity")
    validate_remote_linux_path(expectation_path, "receiver.offline_expectation")
    for value, label in ((old_identity, "receiver expected identity digest"), (old_expectation, "receiver offline expectation digest")):
        _require(value is None or (isinstance(value, str) and SHA256_RE.fullmatch(value) is not None), f"{label} is malformed", EXIT_AUTHORIZATION)
    identity_bytes = provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n"
    expectation_bytes = provenance._canonical_json(_offline_expectation(identity, provenance)) + b"\n"
    code = textwrap.dedent(
        r'''
        import base64, fcntl, hashlib, json, os, stat, sys
        from pathlib import Path
        args = json.loads(sys.argv[1])
        owner_uid = os.getuid()
        def private_parent(path, label):
            current = path.parent
            found_private = False
            for _ in range(64):
                meta = os.lstat(current)
                if not stat.S_ISDIR(meta.st_mode) or stat.S_ISLNK(meta.st_mode):
                    raise RuntimeError(label + " ancestor is unsafe")
                if meta.st_uid == owner_uid:
                    if meta.st_mode & 0o077:
                        raise RuntimeError(label + " private custody ancestor is too broad")
                    found_private = True
                elif meta.st_uid == 0:
                    if meta.st_mode & 0o022 and not (meta.st_mode & 0o1000 and meta.st_mode & 0o002):
                        raise RuntimeError(label + " trusted system ancestor is writable")
                else:
                    raise RuntimeError(label + " ancestor is not trusted system or private custody")
                if current.parent == current:
                    break
                current = current.parent
            if not found_private:
                raise RuntimeError(label + " has no private owner-controlled custody ancestor")
        def check_file(path, label):
            private_parent(path, label)
            if path.exists() or path.is_symlink():
                meta = os.lstat(path)
                if not stat.S_ISREG(meta.st_mode) or stat.S_ISLNK(meta.st_mode) or meta.st_uid != owner_uid or meta.st_nlink != 1 or meta.st_mode & 0o077:
                    raise RuntimeError(label + " is not a private owner file")
        def install(path, payload, expected_old, expected_new, label):
            check_file(path, label)
            current = path.read_bytes() if path.exists() else None
            current_sha = hashlib.sha256(current).hexdigest() if current is not None else None
            if current_sha == expected_new:
                if current != payload:
                    raise RuntimeError(label + " has the requested digest but different bytes")
                return True
            if current_sha != expected_old:
                raise RuntimeError(label + " compare-and-swap failed")
            staged = path.with_name(path.name + ".deploy-main-" + args["operation_id"] + ".tmp")
            try:
                descriptor = os.open(staged, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0), 0o600)
                with os.fdopen(descriptor, "wb") as stream:
                    stream.write(payload)
                    stream.flush()
                    os.fsync(stream.fileno())
                meta = os.lstat(staged)
                if meta.st_uid != owner_uid or meta.st_nlink != 1 or meta.st_mode & 0o077 or hashlib.sha256(staged.read_bytes()).hexdigest() != expected_new:
                    raise RuntimeError(label + " staged custody is unsafe")
                json.loads(staged.read_text(encoding="utf-8"))
                os.replace(staged, path)
                return False
            except FileExistsError:
                if staged.read_bytes() != payload:
                    raise RuntimeError(label + " existing staged bytes differ")
                os.replace(staged, path)
                return False
        identity_path = Path(args["identity_path"])
        expectation_path = Path(args["expectation_path"])
        policy_path = Path(args["policy"])
        check_file(policy_path, "receiver authorization policy")
        lock_path = identity_path.with_name(identity_path.name + ".deploy-main.lock")
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            meta = os.fstat(lock_fd)
            if not stat.S_ISREG(meta.st_mode) or meta.st_uid != owner_uid or meta.st_nlink != 1 or meta.st_mode & 0o077:
                raise RuntimeError("receiver expectation lock custody is unsafe")
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            policy_before = json.loads(policy_path.read_text(encoding="utf-8"))
            if policy_before.get("contract") != "clashcookies.receiver-authorization-policy":
                raise RuntimeError("receiver authorization policy contract changed")
            identity_payload = base64.b64decode(args["identity"])
            expectation_payload = base64.b64decode(args["expectation"])
            previous_identity = identity_path.read_bytes() if identity_path.exists() else None
            previous_expectation = expectation_path.read_bytes() if expectation_path.exists() else None
            try:
                identity_idempotent = install(identity_path, identity_payload, args["identity_old"], args["identity_new"], "receiver expected identity")
                expectation_idempotent = install(expectation_path, expectation_payload, args["expectation_old"], args["expectation_new"], "receiver offline expectation")
            except Exception:
                for path, payload in ((identity_path, previous_identity), (expectation_path, previous_expectation)):
                    if payload is None:
                        path.unlink(missing_ok=True)
                        continue
                    staged_restore = path.with_name(path.name + ".deploy-main-restore.tmp")
                    staged_restore.unlink(missing_ok=True)
                    descriptor = os.open(staged_restore, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0), 0o600)
                    with os.fdopen(descriptor, "wb") as stream:
                        stream.write(payload)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(staged_restore, path)
                raise
            if hashlib.sha256(identity_path.read_bytes()).hexdigest() != args["identity_new"] or hashlib.sha256(expectation_path.read_bytes()).hexdigest() != args["expectation_new"]:
                raise RuntimeError("receiver expectation readback digest changed")
            policy_after = json.loads(policy_path.read_text(encoding="utf-8"))
            for key in ("public_key_path", "key_id", "key_fingerprint", "repository", "destination", "artifact_class", "authorization_context", "allowlist_path"):
                if policy_after.get(key) != policy_before.get(key):
                    raise RuntimeError("receiver trust policy changed during expectation installation")
            print(json.dumps({"contract": "clashcookies.receiver-expectation-installation", "version": 1, "identitySha256": args["identity_new"], "expectationSha256": args["expectation_new"], "trustPreserved": True, "idempotent": identity_idempotent and expectation_idempotent}, sort_keys=True))
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
            os.close(lock_fd)
        ''').strip()
    result = _remote_json(config, code, {"identity_path": identity_path, "expectation_path": expectation_path, "policy": policy["path"], "identity_old": old_identity, "identity_new": hashlib.sha256(identity_bytes).hexdigest(), "expectation_old": old_expectation, "expectation_new": hashlib.sha256(expectation_bytes).hexdigest(), "identity": base64.b64encode(identity_bytes).decode("ascii"), "expectation": base64.b64encode(expectation_bytes).decode("ascii"), "operation_id": operation_id}, runner=runner, timeout=120, label="receiver candidate expectation installation")
    _require(result.get("contract") == "clashcookies.receiver-expectation-installation" and result.get("trustPreserved") is True and result.get("identitySha256") == hashlib.sha256(identity_bytes).hexdigest() and result.get("expectationSha256") == hashlib.sha256(expectation_bytes).hexdigest(), "receiver candidate expectation installation was not verified", EXIT_AUTHORIZATION)
    return result


def _invoke_provenance(config: DeployConfig, args: list[str], *, runner: Runner) -> CommandResult:
    python_executable = str(config.local.get("python_executable", sys.executable))
    result = runner([python_executable, str(PROVENANCE), *args], cwd=config.repository_root, timeout=1800)
    _require(result.returncode == 0, f"provenance operation failed: {result.stderr.strip() or result.stdout.strip()}", EXIT_AUTHORIZATION)
    return result


def _sign_and_assemble(config: DeployConfig, identity_path: Path, context_path: Path, allowlist_path: Path, output_stem: Path, *, scope: str, destination: str | None, input_fn: Callable[[str], str], runner: Runner, activation_binding: dict[str, Any] | None = None) -> Path:
    provenance = _load_module(PROVENANCE, "deploy_main_signing_provenance")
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
    authorization_id = f"{scope}-{int(time.time())}"
    identity_value = _read_json(identity_path, "candidate identity")
    identity = provenance.TrustedReleaseIdentity(**identity_value)
    issued_at = datetime.now(timezone.utc).replace(microsecond=0)
    verification_completed_at: str | None = None
    if scope.startswith("activation-"):
        _require(activation_binding is not None, "activation authorization requires the exact durable activation binding", EXIT_AUTHORIZATION)
        activation = _load_module(ROOT / "scripts" / "durable_activation_transaction.py", "deploy_main_activation_contract")
        verification_digest = activation.activation_binding_digest(activation_binding)
        verification_digest_value = verification_digest
    else:
        _require(destination is not None, "delivery authorization requires its receiver destination", EXIT_AUTHORIZATION)
        _context, verification_digest_value, verification_completed_at = provenance.load_owner_approval_context(context_path, identity)
        completed_at = _timestamp(verification_completed_at, "verification_completed_at")
        if issued_at < completed_at:
            issued_at = completed_at
    issued = issued_at.isoformat().replace("+00:00", "Z")
    expires = (issued_at + timedelta(seconds=provenance.AUTHORIZATION_FORWARD_VALIDITY_SECONDS)).isoformat().replace("+00:00", "Z")
    record_value = provenance.prepare_owner_authorization_record(identity, authorization_id=authorization_id, issued_at=issued, expires_at=expires, signing_key_id=key_id, scope=scope, verification_context_sha256=verification_digest_value, delivery_destination=None if scope.startswith("activation-") else destination, verification_completed_at=verification_completed_at)
    record.write_bytes(provenance._canonical_json(record_value))
    print(json.dumps({"contract": "clashcookies.authorization-review", "scope": scope, "record": record_value, "binding": activation_binding, "recordPath": str(record), "destination": destination}, indent=2, sort_keys=True))
    _require(_confirm(f"Sign and authorize {scope} now? [y/N] ", input_fn), f"owner declined {scope} authorization", EXIT_DECLINED)
    openssl = str(config.local.get("openssl_executable", "openssl"))
    result = runner([openssl, "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record), "-out", str(signature)], cwd=config.repository_root, timeout=60)
    _require(result.returncode == 0, f"local signing failed: {result.stderr.strip()}", EXIT_AUTHORIZATION)
    envelope_value = provenance.assemble_owner_authorization_envelope(record_value, signature.read_bytes(), key_id)
    trust = provenance.AuthorizationTrustConfig(public_key, key_id, fingerprint, config.repository_root)
    allowlist = provenance.authorization_revision_allowlist_from_json(_read_json(allowlist_path, "revision allowlist"))
    provenance.verify_signed_authorization_record(envelope_value, trust, identity, allowlist)
    envelope.write_bytes(provenance._canonical_json(envelope_value) + b"\n")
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
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        _fail(f"immutable preparation did not return complete structured metadata: {error}", EXIT_RESUME)
    _require(isinstance(payload, dict) and payload.get("contract") == "clashcookies.immutable-runtime-preparation" and payload.get("version") == 1, "immutable preparation output contract is unsupported", EXIT_RESUME)
    candidate = payload.get("candidate")
    _require(isinstance(candidate, dict) and candidate.get("identity_sha256") == identity_sha and payload.get("status") == "prepared-not-activated", "immutable preparation output is not bound to the exact retained candidate", EXIT_RESUME)
    readback_code = textwrap.dedent(
        r'''
        import hashlib, json, os, sys
        from pathlib import Path
        args = json.loads(sys.argv[1])
        path = Path(args["prepared_root"]) / ("candidate-" + args["identity_sha256"]) / "preparation.json"
        if not path.is_file() or path.is_symlink():
            raise RuntimeError("retained preparation metadata is unavailable")
        raw = path.read_bytes()
        metadata = json.loads(raw.decode("utf-8"))
        if not isinstance(metadata, dict) or metadata.get("contract") != "clashcookies.immutable-runtime-preparation" or metadata.get("version") != 1:
            raise RuntimeError("retained preparation metadata contract is unsupported")
        if metadata.get("status") != "prepared-not-activated" or metadata.get("candidate", {}).get("identity_sha256") != args["identity_sha256"]:
            raise RuntimeError("retained preparation metadata is not bound to the exact candidate")
        print(json.dumps({"contract": "clashcookies.immutable-preparation-readback", "version": 1, "metadataPath": str(path), "metadataSha256": hashlib.sha256(raw).hexdigest(), "candidateIdentitySha256": args["identity_sha256"], "status": metadata["status"]}, sort_keys=True))
        ''').strip()
    readback = _remote_json(config, readback_code, {"prepared_root": config.receiver_path("prepared_root"), "identity_sha256": identity_sha}, runner=runner, timeout=120, label="retained preparation metadata readback")
    _require(readback.get("contract") == PREPARATION_READBACK_CONTRACT and readback.get("candidateIdentitySha256") == identity_sha and readback.get("status") == "prepared-not-activated", "retained preparation metadata readback contract is unsupported", EXIT_RESUME)
    metadata = readback.get("metadataSha256")
    _require(isinstance(metadata, str) and SHA256_RE.fullmatch(metadata) is not None, "retained preparation metadata digest is missing", EXIT_RESUME)
    return metadata, json.dumps({"preparation": payload, "readback": readback}, sort_keys=True)[-8192:]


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
    request_digest = hashlib.sha256(request_path.read_bytes()).hexdigest()
    authorization_digest = hashlib.sha256(activation_envelope.read_bytes()).hexdigest()
    readback = _remote_json(config, textwrap.dedent(r'''
        import base64, hashlib, json, os, stat, sys
        from pathlib import Path
        args = json.loads(sys.argv[1])
        root = Path(args["root"])
        if not root.is_absolute():
            raise RuntimeError("activation request root is not absolute")
        owner_uid = os.getuid()
        current = root if root.exists() else root.parent
        found_private = False
        for _ in range(64):
            meta = os.lstat(current)
            if not stat.S_ISDIR(meta.st_mode) or stat.S_ISLNK(meta.st_mode):
                raise RuntimeError("activation request ancestor is unsafe")
            if meta.st_uid == owner_uid:
                if meta.st_mode & 0o077:
                    raise RuntimeError("activation request private custody ancestor is too broad")
                found_private = True
            elif meta.st_uid == 0:
                if meta.st_mode & 0o022 and not (meta.st_mode & 0o1000 and meta.st_mode & 0o002):
                    raise RuntimeError("activation request trusted system ancestor is writable")
            else:
                raise RuntimeError("activation request ancestor is not trusted system or private custody")
            if current.parent == current:
                break
            current = current.parent
        if not found_private:
            raise RuntimeError("activation request has no private owner-controlled custody ancestor")
        if root.exists():
            meta = os.lstat(root)
            if not stat.S_ISDIR(meta.st_mode) or stat.S_ISLNK(meta.st_mode) or meta.st_uid != owner_uid or meta.st_mode & 0o077:
                raise RuntimeError("activation request directory is unsafe")
        else:
            os.mkdir(root, 0o700)
        def write_exact(path, encoded, expected, label):
            payload = base64.b64decode(encoded)
            if hashlib.sha256(payload).hexdigest() != expected:
                raise RuntimeError(label + " digest input changed")
            if path.exists() or path.is_symlink():
                meta = os.lstat(path)
                if not stat.S_ISREG(meta.st_mode) or stat.S_ISLNK(meta.st_mode) or meta.st_uid != owner_uid or meta.st_nlink != 1 or meta.st_mode & 0o077:
                    raise RuntimeError(label + " existing custody is unsafe")
                if path.read_bytes() != payload:
                    raise RuntimeError(label + " overwrite refused: existing bytes differ")
                return True
            descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                with os.fdopen(descriptor, "wb") as stream:
                    stream.write(payload)
                    stream.flush()
                    os.fsync(stream.fileno())
            except Exception:
                path.unlink(missing_ok=True)
                raise
            return False
        request_idempotent = write_exact(root / "request.json", args["request"], args["request_sha256"], "activation request")
        authorization_idempotent = write_exact(root / "activation-authorization.json", args["authorization"], args["authorization_sha256"], "activation authorization")
        print(json.dumps({"contract": "clashcookies.receiver-activation-request-custody", "version": 1, "requestSha256": args["request_sha256"], "authorizationSha256": args["authorization_sha256"], "private": True, "idempotent": request_idempotent and authorization_idempotent}, sort_keys=True))
    ''').strip(), {"root": remote_dir, "request": base64.b64encode(request_path.read_bytes()).decode("ascii"), "authorization": base64.b64encode(activation_envelope.read_bytes()).decode("ascii"), "request_sha256": request_digest, "authorization_sha256": authorization_digest}, runner=runner, timeout=120, label="receiver activation request custody readback")
    _require(readback.get("contract") == "clashcookies.receiver-activation-request-custody" and readback.get("private") is True, "receiver activation request custody contract is unsupported", EXIT_RESUME)
    return request_path


def _invoke_activation(config: DeployConfig, operation_id: str, target_sha: str, *, runner: Runner) -> str:
    transport = config.transport.get("activation", "workflow")
    if transport == "workflow":
        gh = str(config.local.get("gh_executable", "gh"))
        workflow = str(config.transport.get("workflow_name", "Deploy Production"))
        dispatched_at = datetime.now(timezone.utc)
        result = runner([gh, "workflow", "run", workflow, "--repo", config.repository, "--ref", "main", "-f", f"request_id={operation_id}", "-f", f"approved_main_sha={target_sha}"], cwd=config.repository_root, timeout=120)
        _require(result.returncode == 0, f"main-only workflow dispatch failed: {result.stderr.strip()}", EXIT_ACTIVATION)
        run_id = ""
        deadline = time.monotonic() + int(config.activation.get("workflow_correlation_timeout_seconds", 120))
        while time.monotonic() < deadline:
            listed = runner([gh, "run", "list", "--workflow", workflow, "--repo", config.repository, "--event", "workflow_dispatch", "--branch", "main", "--limit", "20", "--json", "databaseId,headSha,headBranch,event,status,conclusion,createdAt,workflowName"], cwd=config.repository_root, timeout=60)
            if listed.returncode == 0:
                try:
                    rows = json.loads(listed.stdout)
                    matches = []
                    for row in rows if isinstance(rows, list) else []:
                        created = _timestamp(row.get("createdAt"), "workflow dispatch createdAt")
                        if row.get("databaseId") and row.get("headSha") == target_sha and row.get("headBranch") == "main" and row.get("event") == "workflow_dispatch" and created >= dispatched_at - timedelta(seconds=5):
                            matches.append(row)
                    if len(matches) == 1:
                        run_id = str(matches[0]["databaseId"])
                        break
                    if len(matches) > 1:
                        _fail("workflow dispatch correlation is ambiguous; no activation was retried", EXIT_ACTIVATION)
                except (json.JSONDecodeError, KeyError, TypeError):
                    pass
            time.sleep(1)
        _require(run_id.isdigit(), "workflow dispatch returned no uniquely correlated exact run identity", EXIT_ACTIVATION)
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


def _verify_activation(config: DeployConfig, identity: Any, identity_sha: str, target_sha: str, preparation_sha: str, operation_id: str, expected_generation: int, activation_output: str, *, runner: Runner) -> dict[str, Any]:
    code = textwrap.dedent(
        r'''
        import json, os, subprocess, sys
        from pathlib import Path
        args = json.loads(sys.argv[1])
        def read(path, label):
            candidate = Path(path)
            if not candidate.is_file() or candidate.is_symlink():
                raise RuntimeError(label + " is unavailable")
            value = json.loads(candidate.read_text(encoding="utf-8"))
            if not isinstance(value, dict):
                raise RuntimeError(label + " is not an object")
            return value
        state = read(str(Path(args["publication_root"]) / "retention-state.json"), "retention state")
        operation = (state.get("activation_operations") or {}).get(args["operation_id"])
        if not isinstance(operation, dict) or operation.get("phase") != "successful-activation":
            raise RuntimeError("receiver has not durably committed successful activation")
        if operation.get("candidate_release") != args["identity_sha256"] or operation.get("preparation_metadata_sha256") != args["preparation_sha256"]:
            raise RuntimeError("receiver operation is not bound to the exact candidate and preparation metadata")
        if state.get("active_release") != args["identity_sha256"] or state.get("pointer_generation") != args["expected_generation"] + 1:
            raise RuntimeError("receiver active pointer did not advance exactly once")
        observation = (operation.get("observations") or {}).get("candidate-health-verified")
        if not isinstance(observation, dict) or observation.get("source") != "trusted-runtime-inspection" or observation.get("outcome") != "healthy":
            raise RuntimeError("receiver candidate health observation is missing or unauthenticated")
        singleton_name = args["container_name"]
        ps = subprocess.run(["docker", "ps", "--filter", "name=^" + singleton_name + "$", "--format", "{{.ID}}"], capture_output=True, text=True, check=False)
        if ps.returncode != 0:
            raise RuntimeError("docker singleton inspection failed")
        containers = [line for line in ps.stdout.splitlines() if line.strip()]
        if len(containers) != 1:
            raise RuntimeError("runtime singleton ownership is not exactly one container")
        inspected = subprocess.run(["docker", "inspect", containers[0]], capture_output=True, text=True, check=False)
        if inspected.returncode != 0:
            raise RuntimeError("docker image identity inspection failed")
        inventory = json.loads(inspected.stdout)
        if not isinstance(inventory, list) or len(inventory) != 1 or not isinstance(inventory[0], dict):
            raise RuntimeError("docker image identity response is malformed")
        container = inventory[0]
        config = container.get("Config") or {}
        labels = config.get("Labels") or {}
        if labels.get("com.clashcookies.runtime") != "immutable" or labels.get("com.clashcookies.release") != args["identity_sha256"] or labels.get("com.clashcookies.preparation") != args["preparation_sha256"] or labels.get("com.clashcookies.activation-operation") != args["operation_id"] or labels.get("com.clashcookies.source-sha") != args["target_sha"]:
            raise RuntimeError("singleton container labels are not bound to the committed operation")
        image_result = subprocess.run(["docker", "image", "inspect", args["image"]], capture_output=True, text=True, check=False)
        if image_result.returncode != 0:
            raise RuntimeError("pinned runtime image inspection failed")
        images = json.loads(image_result.stdout)
        if not isinstance(images, list) or len(images) != 1 or not isinstance(images[0], dict):
            raise RuntimeError("pinned runtime image response is malformed")
        image = images[0]
        repo_digests = image.get("RepoDigests") or []
        if image.get("Id") != container.get("Image") or image.get("Architecture") != "amd64" or image.get("Os") != "linux" or not any(str(item).endswith("@" + args["image_digest"]) for item in repo_digests):
            raise RuntimeError("running singleton image is not the approved pinned image identity")
        health_result = subprocess.run(["curl", "--fail", "--silent", "--show-error", "--max-time", "5", "http://127.0.0.1:" + str(args["host_port"]) + args["health_path"]], capture_output=True, text=True, check=False)
        if health_result.returncode != 0:
            raise RuntimeError("authoritative health endpoint failed")
        health = json.loads(health_result.stdout)
        if not isinstance(health, dict) or health.get("status") != "ok" or health.get("service") != "clashcookies":
            raise RuntimeError("authoritative health response is not an object")
        health_timestamp = health.get("timestamp")
        try:
            observed_at = __import__("datetime").datetime.fromisoformat(str(health_timestamp).replace("Z", "+00:00"))
            age = (__import__("datetime").datetime.now(__import__("datetime").timezone.utc) - observed_at).total_seconds()
        except (TypeError, ValueError):
            raise RuntimeError("authoritative health timestamp is malformed")
        if age < -2 or age > args["health_max_age_seconds"]:
            raise RuntimeError("authoritative health response is stale or future-dated")
        health_runtime = health.get("runtime")
        health_container_id = health_runtime.get("container_id") if isinstance(health_runtime, dict) else None
        container_id = container.get("Id")
        if not isinstance(health_runtime, dict) or health_runtime.get("provenance") != "application" or not isinstance(health_container_id, str) or not health_container_id or not isinstance(container_id, str) or not (container_id.startswith(health_container_id) or health_container_id.startswith(container_id[:12])):
            raise RuntimeError("authoritative health response is not bound to the inspected container")
        checks = health.get("checks")
        if not isinstance(checks, dict) or checks.get("database") != "ok" or checks.get("discord") != "ok":
            raise RuntimeError("authoritative health checks are not application-ready")
        rollback_target = operation.get("rollback_target")
        rollback_retained = rollback_target == "legacy-runtime-baseline" or (isinstance(rollback_target, str) and rollback_target in (state.get("releases") or {}))
        if not rollback_retained:
            raise RuntimeError("rollback target is not retained by the retention owner")
        print(json.dumps({
            "contract": "clashcookies.receiver-activation-verification",
            "version": 1,
            "observedAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat().replace("+00:00", "Z"),
            "durableActivation": {"phase": operation.get("phase"), "operationId": operation.get("operation_id"), "candidateRelease": operation.get("candidate_release"), "preparationMetadataSha256": operation.get("preparation_metadata_sha256")},
            "pointer": {"activeRelease": state.get("active_release"), "previousKnownGoodRelease": state.get("previous_known_good_release"), "pointerGeneration": state.get("pointer_generation")},
            "singleton": {"containerId": containers[0], "containerCount": len(containers), "labels": labels},
            "image": {"configImage": config.get("Image"), "imageId": container.get("Image"), "repoDigests": container.get("RepoDigests"), "pinnedImage": args["image"]},
            "rollbackRetention": {"target": rollback_target, "retained": rollback_retained},
            "observation": observation,
            "health": health,
        }, sort_keys=True))
        ''').strip()
    provenance = _load_module(PROVENANCE, "deploy_main_verification_provenance")
    observed = _remote_json(config, code, {"publication_root": config.receiver_path("publication_root"), "identity_sha256": identity_sha, "target_sha": target_sha, "preparation_sha256": preparation_sha, "operation_id": operation_id, "expected_generation": expected_generation, "container_name": str(config.receiver.get("container_name", "clashcookies-app")), "host_port": int(config.receiver.get("host_port", 8085)), "health_path": str(config.receiver.get("health_path", "/healthz")), "health_max_age_seconds": int(config.activation.get("health_max_age_seconds", 305)), "image": provenance.RELEASE_IMAGE, "image_digest": provenance.RELEASE_IMAGE.split("@", 1)[1]}, runner=runner, timeout=120, label="authoritative receiver activation verification")
    _require(observed.get("contract") == ACTIVATION_VERIFICATION_CONTRACT and observed.get("version") == 1, "receiver activation verification contract is unsupported", EXIT_ACTIVATION)
    health = observed.get("health")
    _require(isinstance(health, dict), "authoritative health response is missing", EXIT_ACTIVATION)
    checks = health.get("checks")
    runtime = health.get("runtime")
    _require(health.get("status") in {"ok", "ready", "healthy"} or health.get("ready") is True, "application health is not ready", EXIT_ACTIVATION)
    _require(health.get("service") == "clashcookies" and isinstance(health.get("timestamp"), str), "authoritative health response contract is incomplete", EXIT_ACTIVATION)
    _require(isinstance(checks, dict) and checks.get("database") == "ok" and checks.get("discord") == "ok", "database/Discord readiness is not proven", EXIT_ACTIVATION)
    _require(isinstance(runtime, dict) and runtime.get("provenance") == "application" and runtime.get("build_sha") == target_sha and runtime.get("runtime_identity_sha256") == identity_sha and runtime.get("preparation_metadata_sha256") == preparation_sha and runtime.get("operation_id") == operation_id, "health runtime identity is not bound to the exact activation", EXIT_ACTIVATION)
    provenance = _load_module(PROVENANCE, "deploy_main_verification_contract")
    _require(observed.get("image", {}).get("pinnedImage") == provenance.RELEASE_IMAGE, "authoritative image observation is not the approved pinned image", EXIT_ACTIVATION)
    _require(observed.get("durableActivation", {}).get("phase") == "successful-activation" and observed.get("pointer", {}).get("activeRelease") == identity_sha, "durable activation or pointer advancement was not observed", EXIT_ACTIVATION)
    _require(observed.get("singleton", {}).get("containerCount") == 1 and observed.get("rollbackRetention", {}).get("retained") is True, "singleton ownership or rollback retention was not observed", EXIT_ACTIVATION)
    verification = {"contract": "clashcookies.deploy-main-verification", "version": 2, "durableActivation": observed["durableActivation"], "buildSha": target_sha, "runtimeIdentitySha256": identity_sha, "preparationMetadataSha256": preparation_sha, "image": observed.get("image"), "health": health, "checks": {"database": True, "discord": True, "singleton": observed["singleton"], "pointer": observed["pointer"], "rollbackRetention": observed["rollbackRetention"]}, "observation": observed.get("observation"), "activationOutput": activation_output, "observedAt": observed.get("observedAt")}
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
    initial_state = _state(config)
    resumable = initial_state.get("phase") not in {None, "new", "verified"} and isinstance(initial_state.get("targetSha"), str)
    check = preflight(config, runner=runner, bound_target_sha=initial_state.get("targetSha") if resumable and getattr(config, "resume_requested", False) else None, reuse_persisted_selection=resumable and getattr(config, "resume_requested", False))
    print(json.dumps(check, indent=2, sort_keys=True))
    if check["status"] != "PASS":
        return EXIT_BLOCKED
    state = _state(config)
    target_sha = check["targetSha"]
    if state.get("phase") == "verified" and state.get("targetSha") == target_sha:
        print("Existing exact target is already verified; use --status for read-only confirmation.")
        return EXIT_OK
    history_for_new: list[dict[str, Any]] | None = None
    if state.get("phase") == "verified" and state.get("targetSha") != target_sha:
        history_for_new = list(state.get("history") or [])
        history_for_new.append({key: state.get(key) for key in ("operationId", "targetSha", "candidateIdentitySha256", "phase", "verification")})
        # Work from a clean in-memory operation state, but do not persist the
        # replacement until trust approval and candidate intake succeed.  A
        # declined approval or blocked preflight must leave the prior verified
        # release intact.
        state = {"contract": STATE_CONTRACT, "version": 1, "phase": "new", "history": history_for_new}
    if state.get("phase") != "new" and state.get("targetSha") and state.get("targetSha") != target_sha and history_for_new is None:
        _fail("persisted deployment state is bound to a different exact target; inspect --status before resuming", EXIT_RESUME)
    receiver = check.get("receiver")
    _require(isinstance(receiver, dict), "receiver preflight evidence is unavailable", EXIT_RESUME)
    operation_id = str((None if history_for_new is not None else state.get("operationId")) or config.activation.get("operation_id") or f"activate-{target_sha[:12]}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}")
    _require(REQUEST_ID_RE.fullmatch(operation_id) is not None, "activation operation ID is malformed", EXIT_AUTHORIZATION)
    persisted_candidate = None if state.get("phase") in {"new", "verified"} else (state.get("candidateIdentityPath") or config.release.get("candidate_identity"))
    if state.get("phase") not in {"new", "verified"}:
        _require(isinstance(persisted_candidate, str) and _absolute(persisted_candidate, "retained candidate identity").is_file(), "persisted operation has no retained candidate identity; refusing re-intake", EXIT_RESUME)
    if isinstance(persisted_candidate, str):
        config.release.update({"selection_request": state.get("selectionRequestPath", config.release.get("selection_request")), "candidate_identity": state.get("candidateIdentityPath", persisted_candidate), "verification_context": state.get("verificationContextPath", config.release.get("verification_context")), "service_zip": state.get("serviceZipPath", config.release.get("service_zip")), "attestation_bundle": state.get("attestationBundlePath", config.release.get("attestation_bundle")), "allowlist": state.get("allowlistPath", config.release.get("allowlist"))})
    else:
        selection_request = check.get("selectionRequest")
        _require(isinstance(selection_request, dict), "exact candidate discovery did not produce a selection request", EXIT_AUTHORIZATION)
        allowlist = _allowlist_for_revisions(config, str(selection_request.get("producer_revision")), str(selection_request.get("signer_revision")), receiver, operation_id, input_fn=input_fn, runner=runner)
        intake = _intake_candidate(config, target_sha, selection_request, allowlist, runner=runner)
        config.release.update({"selection_request": str(intake["request"]), "candidate_identity": str(intake["candidate_identity"]), "verification_context": str(intake["verification_context"]), "service_zip": str(intake["service_zip"]), "attestation_bundle": str(intake["attestation_bundle"]), "allowlist": str(intake["allowlist"])})
        state.update({"phase": "candidate-intake-complete", "targetSha": target_sha, "operationId": operation_id, "selectionRequestPath": str(intake["request"]), "candidateIdentityPath": str(intake["candidate_identity"]), "verificationContextPath": str(intake["verification_context"]), "serviceZipPath": str(intake["service_zip"]), "attestationBundlePath": str(intake["attestation_bundle"]), "allowlistPath": str(intake["allowlist"])})
        if history_for_new is not None:
            state["history"] = history_for_new
        _save_state(config, state)
    release_blockers = _validate_local_config(config, runner=runner, require_release=True)
    _require(not release_blockers, "; ".join(sorted(set(release_blockers))), EXIT_AUTHORIZATION)
    identity_path = _absolute(config.release["candidate_identity"], "release.candidate_identity")
    identity, identity_sha = _identity_from_path(identity_path)
    _require(identity.source_sha == target_sha, "candidate identity is not the exact resolved origin/main SHA")
    selection_value = _read_json(_absolute(config.release["selection_request"], "release.selection_request"), "selection request")
    _require(identity.producer_revision == selection_value.get("producer_revision") and identity.signer_revision == selection_value.get("signer_revision"), "retained candidate identity revision differs from the exact discovered selection", EXIT_AUTHORIZATION)
    if isinstance(persisted_candidate, str):
        allowlist = _absolute(config.release.get("allowlist") or config.custody.get("allowlist"), "revision allowlist")
        _load_module(PROVENANCE, "deploy_main_resume_allowlist").authorization_revision_allowlist_from_json(_read_json(allowlist, "revision allowlist"))
        remote_allowlist = _load_module(PROVENANCE, "deploy_main_resume_remote_allowlist").authorization_revision_allowlist_from_json((receiver.get("authorizationPolicy") or {}).get("allowlist"))
        _require(identity.producer_revision in remote_allowlist.producer_revisions and identity.signer_revision in remote_allowlist.signer_revisions, "receiver trust policy no longer authorizes the retained candidate", EXIT_AUTHORIZATION)
    context_path = _absolute(config.release["verification_context"], "release.verification_context")
    provenance = _load_module(PROVENANCE, "deploy_main_context_provenance")
    try:
        provenance.load_owner_approval_context(context_path, identity)
    except provenance.ProvenanceError as error:
        _fail(f"verification context is not authenticated for this exact candidate: {error}")
    expectation_record = state.get("receiverExpectations")
    if state.get("phase") in {"candidate-intake-complete", "new"} or not isinstance(expectation_record, dict):
        expectation_record = _install_remote_expectations(config, identity, receiver, operation_id, runner=runner)
        state.update({"candidateIdentitySha256": identity_sha, "receiverExpectations": expectation_record})
        _save_state(config, state)
    else:
        _require(expectation_record.get("identitySha256") == (receiver.get("expectations") or {}).get("identitySha256") and expectation_record.get("expectationSha256") == (receiver.get("expectations") or {}).get("expectationSha256"), "receiver expectation custody changed during resume", EXIT_RESUME)
    service_zip = _absolute(config.release["service_zip"], "release.service_zip")
    attestation = _absolute(config.release["attestation_bundle"], "release.attestation_bundle")
    workspace = config.custody_path("workspace")
    assert workspace is not None
    delivery_envelope = Path(state["deliveryEnvelope"]) if state.get("deliveryEnvelope") else None
    if state.get("phase") in {"delivery-recovery-required", "recovery-required", "activation-dispatched"} and not getattr(config, "resume_requested", False):
        _fail("the last operation was interrupted after an authority boundary; rerun with --resume to reconcile the exact reserved operation", EXIT_RESUME)
    if history_for_new is None and state.get("phase") != "verified" and state.get("candidateIdentitySha256") and state.get("candidateIdentitySha256") != identity_sha:
        _fail("persisted deployment state is bound to a different candidate; inspect --status before starting a new operation", EXIT_RESUME)
    if state.get("phase") == "delivery-recovery-required":
        _require(getattr(config, "resume_requested", False), "delivery reconciliation requires --resume", EXIT_RESUME)
        delivery_record = _read_json(delivery_envelope, "delivery authorization envelope").get("record", {}).get("authorization", {}) if delivery_envelope else {}
        delivery_id = delivery_record.get("authorization_id")
        journal_entries = ((receiver.get("journals") or {}).get("delivery") or [])
        matching = [entry for entry in journal_entries if entry.get("authorization_id") == delivery_id]
        _require(len(matching) == 1 and matching[0].get("state") in {"reserved", "consumed"}, "receiver delivery journal cannot reconcile the exact authorized operation", EXIT_RESUME)
        if matching[0].get("state") == "consumed":
            state.update({"phase": "delivered", "deliveryReconciled": matching[0]})
            _save_state(config, state)
        else:
            state.update({"phase": "delivery-authorized"})
            _save_state(config, state)
    if state.get("phase") not in {"delivered", "prepared", "activation-binding-pending", "activation-authorized", "activation-request-staged", "activation-dispatched", "verified", "recovery-required"}:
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
        state.update({"phase": "delivered", "candidateIdentitySha256": identity_sha, "targetSha": target_sha, "delivery": dict(result.__dict__), "deliveryEnvelope": str(delivery_envelope), "allowlist": str(allowlist), "operationId": operation_id})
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
    if state.get("phase") in {"prepared", "activation-binding-pending"}:
        receiver = _receiver_preflight(config, target_sha, identity_sha=identity_sha, preparation_sha=metadata_sha, operation_id=operation_id, runner=runner)
        retry_key = str(config.activation.get("retry_key") or f"deploy-main-{operation_id}")
        retention = receiver.get("retention")
        _require(isinstance(retention, dict), "receiver retention preflight evidence is unavailable", EXIT_AUTHORIZATION)
        pointer_generation = int(state.get("pointerGeneration", retention["pointerGeneration"]))
        incumbent_release = state.get("incumbentRelease", retention.get("activeRelease"))
        previous_known_good = state.get("previousKnownGoodRelease", retention.get("previousKnownGoodRelease"))
        rollback_target = state.get("rollbackTarget", incumbent_release or "legacy-runtime-baseline")
        operational = receiver.get("operational") or {}
        migration_plan = operational.get("migrationPlan")
        _require(isinstance(migration_plan, dict), "receiver did not return the exact migration compatibility plan", EXIT_AUTHORIZATION)
        migration_digest = hashlib.sha256(provenance._canonical_json(migration_plan)).hexdigest()
        _require(not state.get("migrationPlanSha256") or state.get("migrationPlanSha256") == migration_digest, "receiver migration compatibility plan changed during resume", EXIT_RESUME)
        binding = state.get("activationBinding")
        if not isinstance(binding, dict):
            activation_module = _load_module(ROOT / "scripts" / "durable_activation_transaction.py", "deploy_main_activation_binding")
            binding = activation_module.activation_binding(operation_id=operation_id, retry_key=retry_key, candidate_release=identity_sha, preparation_metadata_sha256=metadata_sha, incumbent_release=incumbent_release, previous_known_good_release=previous_known_good, rollback_target=rollback_target, expected_pointer_generation=pointer_generation, destination=config.receiver_path("prepared_root"), execution_mode="operational", migration=migration_plan)
        state.update({"phase": "activation-binding-pending", "operationId": operation_id, "retryKey": retry_key, "pointerGeneration": pointer_generation, "incumbentRelease": incumbent_release, "previousKnownGoodRelease": previous_known_good, "rollbackTarget": rollback_target, "migrationPlanSha256": migration_digest, "migrationPlan": migration_plan, "activationBinding": binding})
        _save_state(config, state)
        activation_envelope = _sign_and_assemble(config, identity_path, context_path, allowlist, workspace / f"activation-{operation_id}", scope="activation-forward", destination=None, activation_binding=binding, input_fn=input_fn, runner=runner)
        request = _build_activation_request(config, identity, identity_sha, context_path, metadata_sha, delivery_envelope, activation_envelope, operation_id, retry_key, pointer_generation)
        state.update({"phase": "activation-authorized", "activationEnvelope": str(activation_envelope), "activationRequest": request})
        _save_state(config, state)
        _stage_request(config, request, activation_envelope, operation_id, runner=runner)
        state.update({"phase": "activation-request-staged"})
        _save_state(config, state)
    _require(activation_envelope is not None and activation_envelope.is_file(), "activation authorization is unavailable; resume requires the exact unconsumed envelope", EXIT_RESUME)
    if state.get("phase") == "activation-authorized":
        request = state.get("activationRequest")
        _require(isinstance(request, dict), "persisted activation request is unavailable; refusing to cross the receiver boundary", EXIT_RESUME)
        _stage_request(config, request, activation_envelope, operation_id, runner=runner)
        state.update({"phase": "activation-request-staged"})
        _save_state(config, state)

    receiver = _receiver_preflight(config, target_sha, identity_sha=identity_sha, preparation_sha=metadata_sha, operation_id=operation_id, runner=runner)
    remote_operations = (receiver.get("retention") or {}).get("activationOperations") or {}
    remote_operation = remote_operations.get(operation_id)
    if state.get("phase") in {"recovery-required", "activation-dispatched"}:
        _require(getattr(config, "resume_requested", False), "activation reconciliation requires --resume", EXIT_RESUME)
        _require(isinstance(remote_operation, dict), "receiver journal has no exact operation for reconciliation", EXIT_RESUME)
        if remote_operation.get("phase") != "successful-activation":
            _fail("receiver journal does not prove a terminal successful activation; no activation retry was attempted", EXIT_RESUME)
        state.update({"phase": "activation-committed", "receiverOperation": remote_operation})
        _save_state(config, state)
    elif state.get("phase") in {"activation-authorized", "activation-request-staged"}:
        operation_id = str(state["operationId"])
        authorization = _read_json(activation_envelope, "activation authorization envelope").get("record", {}).get("authorization", {})
        expires_at = authorization.get("expires_at")
        _require(isinstance(expires_at, str) and datetime.now(timezone.utc) < _timestamp(expires_at, "activation authorization"), "activation authorization is expired; do not replay it; create a new operation", EXIT_AUTHORIZATION)
        state.update({"phase": "activation-dispatched"})
        _save_state(config, state)
        try:
            activation_output = _invoke_activation(config, operation_id, target_sha, runner=runner)
        except DeployMainError as error:
            state.update({"phase": "recovery-required", "lastError": str(error)})
            _save_state(config, state)
            raise DeployMainError(f"activation did not complete durably; rerun with --resume to reconcile the exact operation: {error}", EXIT_RESUME)
        state.update({"phase": "activation-dispatched", "activationOutput": activation_output})
        _save_state(config, state)

    if state.get("phase") in {"activation-dispatched", "activation-committed"}:
        verification = _verify_activation(config, identity, identity_sha, target_sha, metadata_sha, operation_id, int(state["pointerGeneration"]), str(state.get("activationOutput", "")), runner=runner)
        state.update({"phase": "verified", "verification": verification})
        _save_state(config, state)
    print(json.dumps(state, indent=2, sort_keys=True))
    return EXIT_OK


def status(config: DeployConfig) -> int:
    print(json.dumps(_state(config), indent=2, sort_keys=True))
    return EXIT_OK


def init_config(path: Path) -> int:
    _require(not path.exists(), f"refusing to overwrite existing configuration: {path}")
    value = {"contract": CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "local": {"signing_private_key": "C:\\Users\\OWNER\\.clashcookies\\owner-private.pem", "signing_public_key": "C:\\Users\\OWNER\\.clashcookies\\owner-public.pem", "signing_key_id": "owner-ed25519-2026", "signing_key_fingerprint": "", "ssh_executable": "C:\\Windows\\System32\\OpenSSH\\ssh.exe", "scp_executable": "C:\\Windows\\System32\\OpenSSH\\scp.exe", "ssh_identity": "C:\\Users\\OWNER\\.clashcookies\\receiver-ed25519", "known_hosts": "C:\\Users\\OWNER\\.clashcookies\\known_hosts", "ssh_host": "receiver.example.invalid", "ssh_user": "owner", "ssh_port": 22}, "custody": {"workspace": "C:\\Users\\OWNER\\.clashcookies\\workspace", "evidence_root": "C:\\Users\\OWNER\\.clashcookies\\evidence", "allowlist": "C:\\Users\\OWNER\\.clashcookies\\revision-allowlist.json", "backup_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\backup.json", "recovery_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\recovery.json", "health_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\health.json", "singleton_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\singleton.json", "migration_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\migration.json", "verification_evidence": "C:\\Users\\OWNER\\.clashcookies\\evidence\\verification.json"}, "receiver": {"destination": "/srv/clashcookies/retention/publication", "repository_root": "/home/owner/apps/clashcookies-prod", "receiving_root": "/srv/clashcookies/receiving", "publication_root": "/srv/clashcookies/retention/publication", "prepared_root": "/srv/clashcookies/retention/prepared", "expected_identity": "/srv/clashcookies/receiving/candidate-identity.json", "trusted_root": "/srv/clashcookies/custody/trusted-root.jsonl", "offline_expectation": "/srv/clashcookies/custody/offline-verification-expectation.json", "attestation_cli": "/usr/local/bin/gh", "authorization_policy": "/srv/clashcookies/custody/receiver-authorization-policy.json", "activation_journal": "/srv/clashcookies/custody/activation-journal", "operational_preflight": "/srv/clashcookies/custody/operational-preflight.json", "activation_request_root": "/home/owner/.config/clashcookies/immutable-activation-requests", "preparation_script": "/home/owner/.local/lib/clashcookies/immutable_runtime_preparation.py", "dispatch_script": "/home/owner/.local/lib/clashcookies/production_workflow_dispatch.py", "adapter_script": "/home/owner/.local/lib/clashcookies/production_wrapper_immutable_runtime.py", "trusted_root_version": "", "deployment_lock_file": "/srv/clashcookies/run/deploy.lock", "legacy_source": "/srv/clashcookies/legacy", "database_headroom_bytes": 1610612736, "host_headroom_bytes": 1610612736}, "release": {"selection_request": "C:\\Users\\OWNER\\.clashcookies\\evidence\\selection-request.json", "candidate_identity": "C:\\Users\\OWNER\\.clashcookies\\evidence\\candidate-identity.json", "verification_context": "C:\\Users\\OWNER\\.clashcookies\\evidence\\verification-context.json", "service_zip": "C:\\Users\\OWNER\\.clashcookies\\evidence\\artifact-service.zip", "attestation_bundle": "C:\\Users\\OWNER\\.clashcookies\\evidence\\attestation-bundle.json", "allowlist": "C:\\Users\\OWNER\\.clashcookies\\revision-allowlist.json"}, "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production"}, "activation": {"operation_id": "", "retry_key": "", "incumbent_pointer_generation": 0}}
    value["receiver"].pop("operational_preflight", None)
    value["receiver"].pop("operational_custody_root", None)
    for name in ("backup_evidence", "recovery_evidence", "health_evidence", "singleton_evidence", "migration_evidence", "verification_evidence"):
        value["custody"].pop(name, None)
    value["receiver"]["wrapper_script"] = "/home/owner/deploy-prod.sh"
    value["receiver"]["receiver_python_executable"] = "/usr/bin/python3"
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
    parser.add_argument("--source-database-identity", action="store_true")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args(argv)
    try:
        repository_root = _absolute(args.repository_root, "repository root").resolve()
        path = _absolute(args.config, "--config") if args.config else default_config_path()
        if args.init_config:
            return init_config(path)
        config = load_config(path, repository_root)
        if args.source_database_identity:
            print(_source_database_identity(config, runner=_run))
            return EXIT_OK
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
