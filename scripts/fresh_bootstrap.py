#!/usr/bin/env python3
"""Initialize an empty, disposable PostgreSQL database from the unchanged migration chain (#2216).

Three migrations cannot run on an empty database as committed. This replays the chain in stages and
runs one guarded step outside the migration file at each of those boundaries. Migration files are
copied byte for byte and Prisma records their history; this script never writes _prisma_migrations.

It only accepts a loopback server that names itself as disposable and an empty database marked as
disposable. It is not an upgrade, repair or production tool. After any failure, discard the database.

  CC_BOOTSTRAP_SERVER_ID=cc-disposable-<32 hex> python scripts/fresh_bootstrap.py \\
      --server-url postgresql://user:password@127.0.0.1:5432 --database <name>
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
import migration_compatibility as migrations  # noqa: E402

REPOSITORY = Path(__file__).resolve().parents[1]
MARKER = "clashcookies:disposable-test-database"
CLAIM_SCHEMA = "cc_fresh_bootstrap_claim"
WAR_PK = migrations.HISTORICAL_PK_REPAIR
ATTACKS_PK = "20260305033000_warattacks_pk_and_indexes"
CWL = migrations.HISTORICAL_CWL_BASELINE
# The steps below are only correct for these exact committed bytes (LF, as Git stores them).
PINNED = {
    **migrations.HISTORICAL_CHECKSUMS,
    ATTACKS_PK: "cae5cb86d6936c13fffaf5dd7b0df855905dd9b1d5d91b757f0afec056c3b974",
    CWL: migrations.CWL_BASELINE_AUTHENTICATED_CHECKSUM,
}
CWL_VIEW = "legacy_event_bounds"


class BootstrapRefused(RuntimeError):
    """The destination or the migration files are not what this tool is allowed to act on."""


class BootstrapFailed(RuntimeError):
    """A migration or step failed. The database is partially initialized and must be discarded."""


def migration_names(prisma_dir: Path) -> list[str]:
    return sorted(path.name for path in (prisma_dir / "migrations").iterdir() if path.is_dir())


def checksum(prisma_dir: Path, name: str) -> str:
    return hashlib.sha256((prisma_dir / "migrations" / name / "migration.sql").read_bytes()).hexdigest()


def verify_pinned(prisma_dir: Path) -> None:
    for name, expected in PINNED.items():
        actual = checksum(prisma_dir, name)
        if actual != expected:
            raise BootstrapRefused(
                f"{name} is not the pinned file (sha256 {actual}). A CRLF checkout changes these bytes; "
                "export with core.autocrlf=false.")


def parse_server_url(url: str) -> str:
    # No query string: host=, hostaddr= or service= could send the connection somewhere else.
    if not re.fullmatch(r"postgresql://[^/?#@\s]+@(127\.0\.0\.1|localhost|\[::1\]):[0-9]+", url):
        raise BootstrapRefused("server URL must be a loopback postgresql://user@host:port without database or query")
    return url


def check_identity(expected_id: str, reported: str) -> None:
    if not re.fullmatch(r"cc-disposable-[0-9a-f]{32}", expected_id):
        raise BootstrapRefused("CC_BOOTSTRAP_SERVER_ID must be cc-disposable-<32 hex digits>, set at server start")
    if reported != f"{expected_id}|command line":
        raise BootstrapRefused("the server is not the disposable server named by CC_BOOTSTRAP_SERVER_ID")


def _clean_env() -> dict[str, str]:
    env = {key: value for key, value in os.environ.items()
           if key not in {"PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS"}}
    env["PGCLIENTENCODING"] = "UTF8"
    return env


def psql(url: str, sql: str, *, read_only: bool = False) -> str:
    env = _clean_env()
    if read_only:
        env["PGOPTIONS"] = "-c default_transaction_read_only=on"
    result = subprocess.run(["psql", url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                            input=sql.encode("utf-8"), capture_output=True, env=env, timeout=600)
    if result.returncode:
        raise BootstrapFailed(result.stderr.decode("utf-8", "replace").strip())
    return result.stdout.decode("utf-8", "replace").replace("\r\n", "\n").strip()


def prisma_cli() -> str:
    return str(REPOSITORY / "node_modules" / ".bin" / ("prisma.CMD" if os.name == "nt" else "prisma"))


def run_prisma(url: str, cwd: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    env = dict(_clean_env(), DATABASE_URL=f"{url}?schema=public", CHECKPOINT_DISABLE="1", PRISMA_HIDE_UPDATE_MESSAGE="1")
    # cwd is a staging directory, so Prisma cannot pick up a repository .env file.
    return subprocess.run([prisma_cli(), *arguments], cwd=cwd, env=env, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=900)


def stage(prisma_dir: Path, root: Path, upto: str | None) -> Path:
    """An exact copy of the chain up to and including `upto` (None: the whole chain)."""
    shutil.rmtree(root, ignore_errors=True)
    (root / "migrations").mkdir(parents=True)
    shutil.copyfile(prisma_dir / "schema.prisma", root / "schema.prisma")
    shutil.copyfile(prisma_dir / "migrations" / "migration_lock.toml", root / "migrations" / "migration_lock.toml")
    for name in migration_names(prisma_dir):
        if upto is None or name <= upto:
            shutil.copytree(prisma_dir / "migrations" / name, root / "migrations" / name)
    return root


def deploy(url: str, prisma_dir: Path, work: Path, upto: str | None = None) -> str:
    root = stage(prisma_dir, work / "stage", upto)
    result = run_prisma(url, root, "migrate", "deploy", "--schema", str(root / "schema.prisma"))
    if result.returncode:
        raise BootstrapFailed((result.stdout + result.stderr)[-3000:])
    return result.stdout


def _history_guard(finished: str, unrecorded: str) -> str:
    return f"""  IF NOT EXISTS (SELECT 1 FROM public."_prisma_migrations" WHERE migration_name = '{finished}' AND finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN
    RAISE EXCEPTION 'fresh bootstrap precondition: {finished} is not recorded as applied';
  END IF;
  IF EXISTS (SELECT 1 FROM public."_prisma_migrations" WHERE migration_name = '{unrecorded}') THEN
    RAISE EXCEPTION 'fresh bootstrap precondition: {unrecorded} is already recorded';
  END IF;"""


def current_war_step() -> str:
    # The deployment guard already owns this repair and its preconditions.
    return migrations.compatibility_sql()


def war_attacks_step() -> str:
    """Give the surrogate key kept across the table rename the name the next migration drops."""
    return f"""DO $$
BEGIN
{_history_guard(WAR_PK, ATTACKS_PK)}
  IF (SELECT array_agg(a.attname::text) FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.conrelid = to_regclass('public."WarAttacks"') AND c.contype = 'p' AND c.conname = 'WarHistoryAttack_pkey') IS DISTINCT FROM ARRAY['id'] THEN
    RAISE EXCEPTION 'fresh bootstrap precondition: WarAttacks does not have the exact WarHistoryAttack_pkey surrogate key';
  END IF;
  ALTER TABLE public."WarAttacks" RENAME CONSTRAINT "WarHistoryAttack_pkey" TO "WarAttacks_pkey";
END $$;
"""


def cwl_view_step(prisma_dir: Path) -> str:
    """Expose the migration's own CTE chain under the name its second statement cannot otherwise see."""
    text = (prisma_dir / "migrations" / CWL / "migration.sql").read_bytes().decode("utf-8")
    chain = text[text.index("WITH legacy_event_scope AS ("):text.index('INSERT INTO "CwlEventInstance"')].rstrip()
    return f"""BEGIN;
DO $$
BEGIN
{_history_guard("20260618120000_add_cwl_alliance_baseline", CWL)}
  IF to_regclass('public."CwlEventInstance"') IS NOT NULL OR to_regclass('public.{CWL_VIEW}') IS NOT NULL THEN
    RAISE EXCEPTION 'fresh bootstrap precondition: CWL event objects already exist';
  END IF;
END $$;
CREATE VIEW public."{CWL_VIEW}" AS
{chain}
SELECT b.*, 'legacy:' || b."season" || ':' || b."clanTag" AS "eventInstanceId"
FROM {CWL_VIEW} b;
COMMIT;
"""


CWL_VIEW_CLEANUP = f'DROP VIEW public."{CWL_VIEW}";'

# Everything a database can hold besides what initdb and CREATE DATABASE put there.
EMPTINESS_SQL = f"""
SELECT (SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema', '{CLAIM_SCHEMA}') AND nspname NOT LIKE 'pg\\_%')
     + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
     + (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public')
     + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public')
     + (SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql')
     + (SELECT count(*) FROM pg_event_trigger)
     + (SELECT count(*) FROM pg_largeobject_metadata);
"""


def admit(server_url: str, database: str, server_id: str) -> str:
    """Read-only. Returns the database URL only for an empty, marked database on a disposable server."""
    server = parse_server_url(server_url)
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", database) or database in {"postgres", "template0", "template1"}:
        raise BootstrapRefused("database name is not acceptable")
    identity = psql(f"{server}/postgres",
                    "SELECT current_setting('cluster_name') || '|' || (SELECT source FROM pg_settings WHERE name = 'cluster_name');",
                    read_only=True)
    check_identity(server_id, identity)
    url = f"{server}/{database}"
    marker = psql(url, "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database();", read_only=True)
    if marker != MARKER:
        raise BootstrapRefused(f"database is not marked disposable (COMMENT ON DATABASE ... IS '{MARKER}')")
    if psql(url, EMPTINESS_SQL, read_only=True) != "0" or \
            psql(url, f"SELECT to_regnamespace('{CLAIM_SCHEMA}') IS NULL;", read_only=True) != "t":
        raise BootstrapRefused("database is not empty")
    return url


Hook = Callable[[str, str], None]


def bootstrap(server_url: str, database: str, server_id: str, prisma_dir: Path, *,
              hook: Hook = lambda label, url: None, cwl_migration_dir: Path | None = None) -> str:
    """Run the staged replay. `hook(label, url)` lets the verifier observe and fault-inject each boundary."""
    verify_pinned(prisma_dir)
    url = admit(server_url, database, server_id)
    # Atomic claim: a second run against the same database fails here. Left behind on failure.
    psql(url, f"CREATE SCHEMA {CLAIM_SCHEMA};")
    if psql(url, EMPTINESS_SQL) != "0":
        raise BootstrapRefused("database is not empty")
    names = migration_names(prisma_dir)
    before = lambda name: names[names.index(name) - 1]
    with tempfile.TemporaryDirectory(prefix="cc-fresh-bootstrap-") as temporary:
        work = Path(temporary)
        deploy(url, prisma_dir, work, before(WAR_PK))
        hook("before-current-war-step", url)
        psql(url, current_war_step())
        hook("after-current-war-step", url)
        deploy(url, prisma_dir, work, before(ATTACKS_PK))
        hook("before-war-attacks-step", url)
        psql(url, war_attacks_step())
        hook("after-war-attacks-step", url)
        deploy(url, prisma_dir, work, before(CWL))
        hook("before-cwl-step", url)
        psql(url, cwl_view_step(prisma_dir))
        try:
            hook("after-cwl-step", url)
            deploy(url, prisma_dir, work, CWL)
        except BaseException:
            psql(url, CWL_VIEW_CLEANUP)
            raise
        psql(url, CWL_VIEW_CLEANUP)
        hook("after-cwl-migration", url)
        deploy(url, prisma_dir, work)
    psql(url, f"DROP SCHEMA {CLAIM_SCHEMA};")
    return url


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--server-url", required=True)
    parser.add_argument("--database", required=True)
    parser.add_argument("--prisma-dir", type=Path, default=REPOSITORY / "prisma")
    arguments = parser.parse_args(argv)
    try:
        bootstrap(arguments.server_url, arguments.database, os.environ.get("CC_BOOTSTRAP_SERVER_ID", ""),
                  arguments.prisma_dir.resolve())
    except BootstrapRefused as error:
        print(f"Refused; nothing was initialized: {error}", file=sys.stderr)
        return 2
    except BootstrapFailed as error:
        print(f"Failed; discard this database:\n{error}", file=sys.stderr)
        return 1
    print("Fresh bootstrap applied the full migration chain. Schema acceptance is checked separately; "
          "see docs/diagnostics/fresh-database-bootstrap-2216.md.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
