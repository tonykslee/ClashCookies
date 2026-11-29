#!/usr/bin/env python3
"""Bounded Prisma migration admission and the one known historical repair.

The historical migration files are immutable.  The compatibility action is a
preflight against the exact database state, followed by the unchanged Prisma
migration chain.  It is deliberately narrow: it only repairs the constraint
left behind by the 20260303170000 table rename and refuses every other state.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from typing import Any, Callable
from urllib.parse import urlsplit


HISTORICAL_RENAME = "20260303170000_rename_war_tables"
HISTORICAL_PK_REPAIR = "20260305010000_currentwar_clantag_pk"
HISTORICAL_PREDECESSOR = "20260226183000_add_war_event_log_subscription"
OLD_CONSTRAINT = "WarEventLogSubscription_pkey"
NEW_CONSTRAINT = "CurrentWar_pkey"
MAX_OUTPUT_BYTES = 256 * 1024
MAX_MIGRATION_ENTRIES = 4096


class MigrationCompatibilityError(RuntimeError):
    """Raised when migration state is missing, conflicting, or unsafe."""


def _fail(message: str) -> None:
    raise MigrationCompatibilityError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"migration evidence is not canonical JSON: {error}")


def migration_inventory(runtime_root: Path) -> list[dict[str, str]]:
    """Return the authenticated application migration inventory."""
    root = runtime_root / "prisma" / "migrations"
    _require(root.is_dir() and not root.is_symlink(), "candidate Prisma migration directory is unavailable")
    entries: list[dict[str, str]] = []
    for directory in sorted(root.iterdir(), key=lambda item: item.name):
        if not directory.is_dir() or directory.is_symlink():
            continue
        migration = directory / "migration.sql"
        if not migration.exists():
            continue
        _require(migration.is_file() and not migration.is_symlink(), "candidate Prisma migration entry is unsafe")
        _require(re.fullmatch(r"[0-9]{14}_[A-Za-z0-9_]+", directory.name) is not None, "candidate Prisma migration name is malformed")
        entries.append({"name": directory.name, "path": f"prisma/migrations/{directory.name}/migration.sql", "sha256": hashlib.sha256(migration.read_bytes()).hexdigest()})
    _require(0 < len(entries) <= MAX_MIGRATION_ENTRIES, "candidate Prisma migration inventory is empty or oversized")
    return entries


def inventory_digest(inventory: list[dict[str, str]]) -> str:
    _require(isinstance(inventory, list) and 0 < len(inventory) <= MAX_MIGRATION_ENTRIES, "migration inventory is invalid")
    return hashlib.sha256(_canonical(inventory)).hexdigest()


def database_identity(database_url: str) -> str:
    """Hash only the database destination; credentials never enter evidence."""
    _require(isinstance(database_url, str) and database_url != "", "DATABASE_URL is required for migration admission")
    parsed = urlsplit(database_url)
    _require(parsed.scheme in {"postgres", "postgresql"} and parsed.hostname, "DATABASE_URL is not a PostgreSQL destination")
    destination = {"scheme": parsed.scheme, "host": parsed.hostname, "port": parsed.port or 5432, "database": (parsed.path or "/").lstrip("/")}
    return hashlib.sha256(_canonical(destination)).hexdigest()


def compatibility_sql() -> str:
    """Return the exact, fail-closed repair for the known historical state."""
    return f"""
DO $$
DECLARE
  applied_rename boolean;
  applied_target boolean;
  applied_predecessor boolean;
  old_count integer;
  new_count integer;
  old_attached boolean;
  current_columns integer;
BEGIN
  IF to_regclass('public._prisma_migrations') IS NULL THEN
    RAISE EXCEPTION 'migration compatibility requires Prisma migration history';
  END IF;
  SELECT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_RENAME}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL) INTO applied_rename;
  SELECT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_PK_REPAIR}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL) INTO applied_target;
  SELECT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_PREDECESSOR}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL) INTO applied_predecessor;
  IF applied_target THEN
    IF to_regclass('public."CurrentWar"') IS NULL THEN RAISE EXCEPTION 'historical target is recorded but CurrentWar is absent'; END IF;
    SELECT count(*) INTO new_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}';
    IF new_count <> 1 THEN RAISE EXCEPTION 'historical target is recorded without exactly one CurrentWar_pkey'; END IF;
    RETURN;
  END IF;
  IF NOT applied_predecessor OR NOT applied_rename THEN RAISE EXCEPTION 'historical compatibility precondition migration history is not exact'; END IF;
  IF to_regclass('public."CurrentWar"') IS NULL THEN RAISE EXCEPTION 'historical compatibility precondition CurrentWar is absent'; END IF;
  SELECT count(*) INTO old_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'CurrentWar' AND c.conname = '{OLD_CONSTRAINT}';
  SELECT count(*) INTO new_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}';
  IF old_count <> 1 OR new_count <> 0 THEN RAISE EXCEPTION 'historical compatibility precondition constraint state is ambiguous'; END IF;
  SELECT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'CurrentWar' AND c.conname = '{OLD_CONSTRAINT}' AND c.contype = 'p'
  ) INTO old_attached;
  IF NOT old_attached THEN RAISE EXCEPTION 'historical compatibility precondition old primary key is not attached to CurrentWar'; END IF;
  SELECT count(*) INTO current_columns FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name IN ('id','guildId','clanTag');
  IF current_columns <> 3 THEN RAISE EXCEPTION 'historical compatibility precondition CurrentWar columns are unexpected'; END IF;
  ALTER TABLE "CurrentWar" RENAME CONSTRAINT "{OLD_CONSTRAINT}" TO "{NEW_CONSTRAINT}";
END $$;
""".strip() + "\n"


@dataclass(frozen=True)
class DatabaseMigrationState:
    identity_sha256: str
    applied: tuple[dict[str, str], ...]


def inspect_database(runtime_root: Path, env_file: Path | None, *, timeout_seconds: float = 30.0) -> DatabaseMigrationState:
    """Read destination identity and completed Prisma history through Prisma's client."""
    environment = _env_from_file(env_file)
    identity = database_identity(environment.get("DATABASE_URL", ""))
    script = (
        "const {PrismaClient}=require('@prisma/client');"
        "(async()=>{const p=new PrismaClient();"
        "const rows=await p.$queryRawUnsafe(`SELECT migration_name, checksum, finished_at, rolled_back_at FROM \"_prisma_migrations\" WHERE rolled_back_at IS NULL ORDER BY started_at, id`);"
        "process.stdout.write(JSON.stringify(rows.map(r=>({name:r.migration_name,checksum:r.checksum,pending:r.finished_at===null}))));"
        "await p.$disconnect();})().catch(async e=>{process.stderr.write('database inspection failed');process.exitCode=1;});"
    )
    try:
        result = subprocess.run(["node", "-e", script], cwd=str(runtime_root), env=environment, text=True, capture_output=True, timeout=timeout_seconds, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"bounded database inspection failed: {type(error).__name__}")
    if result.returncode != 0 or len(result.stdout.encode("utf-8")) > MAX_OUTPUT_BYTES:
        _fail("bounded database inspection failed")
    try:
        rows = json.loads(result.stdout)
    except (TypeError, json.JSONDecodeError):
        _fail("database migration history is not machine-readable")
    _require(isinstance(rows, list) and len(rows) <= MAX_MIGRATION_ENTRIES, "database migration history is oversized")
    applied = []
    for row in rows:
        _require(isinstance(row, dict) and isinstance(row.get("name"), str) and isinstance(row.get("checksum"), str) and row.get("pending") is False, "database migration history contains an incomplete migration")
        applied.append({"name": row["name"], "checksum": row["checksum"]})
    return DatabaseMigrationState(identity, tuple(applied))


def reconcile_migration_state(runtime_root: Path, env_file: Path | None, *, incumbent_inventory: list[dict[str, str]], candidate_inventory: list[dict[str, str]], expected_database_identity_sha256: str, timeout_seconds: float = 30.0) -> str:
    state = inspect_database(runtime_root, env_file, timeout_seconds=timeout_seconds)
    _require(state.identity_sha256 == expected_database_identity_sha256, "database destination changed during migration recovery")
    validate_candidate_history(list(state.applied), candidate_inventory)
    names = [item["name"] for item in state.applied]
    incumbent_names = [item["name"] for item in incumbent_inventory]
    candidate_names = [item["name"] for item in candidate_inventory]
    if names == candidate_names:
        return "already-applied"
    if names == incumbent_names:
        return "retry-safe"
    _fail("database migration state is partial or uncertain; manual reconciliation is required")


def validate_applied_history(applied: list[dict[str, str]], expected: list[dict[str, str]]) -> None:
    """Require the database to be an exact prefix of the incumbent inventory."""
    _require(len(applied) <= len(expected), "database contains migrations unknown to the authenticated incumbent")
    expected_by_name = {item["name"]: item for item in expected}
    seen: set[str] = set()
    for item in applied:
        name = item.get("name")
        _require(isinstance(name, str) and name not in seen and name in expected_by_name, "database migration history is missing or ambiguous")
        _require(item.get("checksum") == expected_by_name[name]["sha256"], f"database migration checksum differs for {name}")
        seen.add(name)
    _require([item["name"] for item in applied] == [item["name"] for item in expected[:len(applied)]], "database migration history is not an exact historical prefix")


def validate_candidate_history(applied: list[dict[str, str]], candidate: list[dict[str, str]]) -> str:
    """Classify the database after an interrupted candidate migration."""
    expected = {item["name"]: item["sha256"] for item in candidate}
    _require(len(applied) <= len(candidate), "database contains an unknown migration")
    for item in applied:
        _require(item.get("name") in expected and item.get("checksum") == expected[item["name"]], "database migration state has an incompatible checksum")
    names = [item["name"] for item in applied]
    candidate_names = [item["name"] for item in candidate]
    _require(names == candidate_names[:len(names)], "database migration state is not an exact candidate prefix")
    return "complete" if len(names) == len(candidate_names) else "partial"


def _env_from_file(path: Path | None) -> dict[str, str]:
    values = dict(os.environ)
    if path is None:
        return values
    _require(path.is_file() and not path.is_symlink(), "runtime environment file is unavailable")
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            values[key] = value.strip().strip('"').strip("'")
    return values


def load_environment(path: Path | None) -> dict[str, str]:
    """Load deployment environment values without ever returning diagnostics."""
    return _env_from_file(path)


def _prisma_binary(runtime_root: Path) -> Path:
    candidates = [runtime_root / "node_modules" / ".bin" / "prisma"]
    if os.name == "nt":
        candidates.insert(0, runtime_root / "node_modules" / ".bin" / "prisma.cmd")
    for candidate in candidates:
        if candidate.is_file() and not candidate.is_symlink():
            return candidate
    _fail("retained Prisma tooling is unavailable")


def _run_prisma(runtime_root: Path, env_file: Path | None, args: list[str], *, timeout_seconds: float, runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    binary = _prisma_binary(runtime_root)
    env = _env_from_file(env_file)
    env["PRISMA_HIDE_UPDATE_MESSAGE"] = "1"
    try:
        result = runner([str(binary), *args], cwd=str(runtime_root), env=env, input=input_text, text=True, capture_output=True, timeout=timeout_seconds, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"bounded Prisma migration operation failed: {type(error).__name__}")
    if result.returncode != 0:
        _fail(f"bounded Prisma migration operation failed with exit code {result.returncode}")
    return result


def execute_migrations(runtime_root: Path, env_file: Path | None, *, timeout_seconds: float = 300.0) -> dict[str, Any]:
    """Repair the known state, then invoke the exact retained Prisma CLI."""
    _require(0 < timeout_seconds <= 900, "migration timeout is outside the bound")
    _run_prisma(runtime_root, env_file, ["db", "execute", "--schema", "prisma/schema.prisma", "--stdin"], timeout_seconds=timeout_seconds, input_text=compatibility_sql())
    _run_prisma(runtime_root, env_file, ["migrate", "deploy", "--schema", "prisma/schema.prisma"], timeout_seconds=timeout_seconds)
    return {"status": "completed", "tool": "retained-prisma", "compatibility": HISTORICAL_PK_REPAIR}


__all__ = [
    "DatabaseMigrationState", "HISTORICAL_PK_REPAIR", "MigrationCompatibilityError",
    "compatibility_sql", "database_identity", "execute_migrations", "inventory_digest",
    "load_environment", "migration_inventory", "validate_applied_history", "validate_candidate_history",
    "inspect_database", "reconcile_migration_state",
]
