#!/usr/bin/env python3
"""Real-PostgreSQL verification of scripts/fresh_bootstrap.py (#2216).

Two results are reported separately:
  MECHANICS   the staged replay runs the committed files safely. A failure exits 1.
  ACCEPTANCE  the resulting schema matches prisma/schema.prisma. Known gaps make this FAILED; it is
              reported, and only gates the exit code with --require-acceptance (exit 2).

The server must be freshly provisioned and disposable, started with cluster_name=cc-disposable-<32 hex>,
logging_collector=on, log_destination=csvlog, log_rotation_age=0 and log_rotation_size=0. The URL must
name a superuser. This script creates databases and never drops one: discard the server afterwards.
Migrations are read from the Git blobs of HEAD, so line-ending conversion in the checkout cannot matter.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fresh_bootstrap as fresh  # noqa: E402

REPOSITORY = fresh.REPOSITORY
FIXTURES = REPOSITORY / "tests" / "fixtures"
RESULTS: list[tuple[bool, str]] = []
csv.field_size_limit(10_000_000)


def check(label: str, ok: object, detail: str = "") -> None:
    RESULTS.append((bool(ok), label))
    print(f"{'PASS' if ok else 'FAIL'}  {label}" + (f"  [{detail}]" if detail else ""), flush=True)


def expect_error(kind: type[Exception], action) -> str | None:
    try:
        action()
    except kind as error:
        return str(error)
    return None


def committed_prisma(destination: Path) -> Path:
    listing = subprocess.run(["git", "ls-tree", "-r", "-z", "HEAD", "--", "prisma/schema.prisma", "prisma/migrations"],
                             cwd=REPOSITORY, capture_output=True, check=True).stdout
    for entry in filter(None, listing.split(b"\0")):
        meta, path = entry.split(b"\t", 1)
        target = destination / path.decode("utf-8")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(subprocess.run(["git", "cat-file", "blob", meta.split()[2].decode()],
                                          cwd=REPOSITORY, capture_output=True, check=True).stdout)
    return destination / "prisma"


class Server:
    def __init__(self, url: str, server_id: str) -> None:
        self.url, self.id = fresh.parse_server_url(url), server_id
        fresh.check_identity(server_id, fresh.psql(f"{self.url}/postgres",
            "SELECT current_setting('cluster_name') || '|' || (SELECT source FROM pg_settings WHERE name='cluster_name');", read_only=True))

    def create(self, name: str, *, marked: bool = True) -> str:
        admin = f"{self.url}/postgres"
        fresh.psql(admin, f'CREATE DATABASE "{name}";')
        if marked:
            fresh.psql(admin, f"COMMENT ON DATABASE \"{name}\" IS '{fresh.MARKER}';")
        fresh.psql(admin, f"ALTER DATABASE \"{name}\" SET log_statement = 'all';")
        return f"{self.url}/{name}"

    def bootstrap(self, name: str, prisma_dir: Path, **options) -> str:
        return fresh.bootstrap(self.url, name, self.id, prisma_dir, **options)

    def log_rows(self, database: str) -> list[tuple[str, str]]:
        """(severity, message) of every server log entry for one database, in order."""
        fresh.psql(f"{self.url}/postgres", "SELECT pg_sleep(1);")  # let the log collector flush
        text = fresh.psql(f"{self.url}/postgres", "SELECT pg_read_file(pg_current_logfile('csvlog'));")
        return [(row[11], row[13].replace("\r", "")) for row in csv.reader(io.StringIO(text))
                if len(row) > 13 and row[2] == database]


def fingerprint(url: str) -> str:
    """Catalog definitions of the public schema, in a stable order."""
    return fresh.psql(url, """
WITH ns AS (SELECT 'public'::regnamespace AS oid)
SELECT line FROM (
  SELECT format('column %s.%s %s notnull=%s default=%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                pg_get_expr(d.adbin, d.adrelid)) AS line
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relnamespace = (SELECT oid FROM ns) AND c.relkind IN ('r','p','v','m')
  UNION ALL SELECT format('constraint %s %s %s', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = (SELECT oid FROM ns)
  UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
  UNION ALL SELECT 'trigger ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = (SELECT oid FROM ns)
  UNION ALL SELECT 'function ' || pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = (SELECT oid FROM ns) AND prokind = 'f'
  UNION ALL SELECT format('enum %s %s %s', t.typname, e.enumsortorder, e.enumlabel) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typnamespace = (SELECT oid FROM ns)
  UNION ALL SELECT 'view ' || viewname || ' ' || definition FROM pg_views WHERE schemaname = 'public'
  UNION ALL SELECT 'sequence ' || sequencename FROM pg_sequences WHERE schemaname = 'public'
) x ORDER BY line COLLATE "C";""")


def history(url: str) -> list[dict]:
    if fresh.psql(url, "SELECT to_regclass('public._prisma_migrations') IS NULL;") == "t":
        return []
    return json.loads(fresh.psql(url, """SELECT COALESCE(json_agg(json_build_object(
        'name', migration_name, 'checksum', checksum, 'finished', finished_at IS NOT NULL,
        'rolled_back', rolled_back_at IS NOT NULL, 'steps', applied_steps_count) ORDER BY started_at, migration_name), '[]')
        FROM "_prisma_migrations";"""))


def executed(log: list[tuple[str, str]], prisma_dir: Path, names: list[str]) -> list[str]:
    """Names whose committed SQL does not appear exactly once, in order, in the server's statement log."""
    statements = [message for severity, message in log if severity == "LOG" and message.startswith("statement: ")]
    positions, problems = [], []
    for name in names:
        sql = (prisma_dir / "migrations" / name / "migration.sql").read_bytes().decode("utf-8").replace("\r", "")  # the server's log writer may add carriage returns
        found = [index for index, message in enumerate(statements) if message == "statement: " + sql]
        if len(found) != 1:
            problems.append(f"{name} x{len(found)}")
        else:
            positions.append(found[0])
    if positions != sorted(positions):
        problems.append("out of order")
    return problems


def verify_refusals(server: Server, prisma_dir: Path) -> None:
    print("\n== Refusals (nothing may be written)")
    url = server.create("refuse_identity")
    for label, server_id in (("another disposable server id", "cc-disposable-" + secrets.token_hex(16)), ("no server id", "")):
        refused = expect_error(fresh.BootstrapRefused, lambda: fresh.bootstrap(server.url, "refuse_identity", server_id, prisma_dir))
        check(f"refuses {label}", refused and fingerprint(url) == "")
    for bad in ("postgresql://postgres@db.example.com:5432", f"{server.url}?host=db.example.com", f"{server.url}/postgres"):
        check(f"refuses server URL {bad.split('@')[1]!r}", expect_error(fresh.BootstrapRefused,
              lambda: fresh.bootstrap(bad, "refuse_identity", server.id, prisma_dir)))
    url = server.create("refuse_unmarked", marked=False)
    refused = expect_error(fresh.BootstrapRefused, lambda: server.bootstrap("refuse_unmarked", prisma_dir))
    check("refuses a database without the disposable marker", refused and "marked" in refused and fingerprint(url) == "")
    for label, sql in {
        "table": "CREATE TABLE t (id int);",
        "enum type": "CREATE TYPE e AS ENUM ('a');",
        "function": "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';",
        "extra schema": "CREATE SCHEMA other;",
        "empty migration history": 'CREATE TABLE "_prisma_migrations" (id text);',
        "interrupted-bootstrap claim": f"CREATE SCHEMA {fresh.CLAIM_SCHEMA};",
    }.items():
        name = "refuse_" + re.sub(r"\W", "_", label)
        url = server.create(name)
        fresh.psql(url, sql)
        before = fingerprint(url)
        refused = expect_error(fresh.BootstrapRefused, lambda: server.bootstrap(name, prisma_dir))
        check(f"refuses a non-empty database ({label})", refused and "not empty" in refused and fingerprint(url) == before)
    altered = prisma_dir.parent / "altered"
    shutil.copytree(prisma_dir, altered)
    target = altered / "migrations" / fresh.ATTACKS_PK / "migration.sql"
    target.write_bytes(target.read_bytes().replace(b"\n", b"\r\n"))
    url = server.create("refuse_altered")
    refused = expect_error(fresh.BootstrapRefused, lambda: server.bootstrap("refuse_altered", altered))
    check("refuses a pinned migration whose bytes differ (CRLF)", refused and fingerprint(url) == "")


def verify_replay(server: Server, prisma_dir: Path) -> str:
    print("\n== Staged replay: execution, history, determinism, no-op")
    names = fresh.migration_names(prisma_dir)
    boundaries: dict[str, tuple[str, list[dict]]] = {}
    server.create("fresh_one")
    url = server.bootstrap("fresh_one", prisma_dir, hook=lambda label, u: boundaries.__setitem__(label, (fingerprint(u), history(u))))
    rows = history(url)
    check("one history row per migration, in order", [r["name"] for r in rows] == names, f"{len(rows)}/{len(names)}")
    check("every row finished with one applied step and none rolled back",
          all(r["finished"] and r["steps"] == 1 and not r["rolled_back"] for r in rows))
    check("every checksum equals the committed file", all(r["checksum"] == fresh.checksum(prisma_dir, r["name"]) for r in rows))
    log = server.log_rows("fresh_one")
    problems = executed(log, prisma_dir, names)
    check(f"PostgreSQL logged all {len(names)} committed SQL files executing, once each, in order", not problems, "; ".join(problems[:4]))
    check("no server error during the replay", not [m for s, m in log if s == "ERROR"])
    for before, after in (("before-current-war-step", "after-current-war-step"), ("before-war-attacks-step", "after-war-attacks-step"),
                          ("before-cwl-step", "after-cwl-step")):
        check(f"{after.removeprefix('after-')} changes the catalog but not migration history",
              boundaries[before][0] != boundaries[after][0] and boundaries[before][1] == boundaries[after][1])
    check("compatibility view and claim schema removed", fresh.psql(url,
          f"SELECT to_regclass('public.{fresh.CWL_VIEW}') IS NULL AND to_regnamespace('{fresh.CLAIM_SCHEMA}') IS NULL;") == "t")

    # Negative control for the execution proof: a history row without execution must be detected.
    control = server.create("resolve_control")
    with tempfile.TemporaryDirectory() as temporary:
        root = fresh.stage(prisma_dir, Path(temporary) / "stage", names[0])
        result = fresh.run_prisma(control, root, "migrate", "resolve", "--applied", names[0], "--schema", str(root / "schema.prisma"))
    check("negative control: a row recorded by `migrate resolve` is not counted as executed",
          result.returncode == 0 and executed(server.log_rows("resolve_control"), prisma_dir, names[:1]) == [f"{names[0]} x0"],
          f"steps={history(control)[0]['steps']}")

    server.create("fresh_two")
    other = server.bootstrap("fresh_two", prisma_dir)
    check("two replays produce identical catalogs", fingerprint(url) == fingerprint(other))
    steps = [fresh.current_war_step(), fresh.war_attacks_step(), fresh.cwl_view_step(prisma_dir)]
    check("step SQL is a pure function of the pinned files",
          steps == [fresh.current_war_step(), fresh.war_attacks_step(), fresh.cwl_view_step(prisma_dir)])

    before, rows = fingerprint(url), history(url)
    with tempfile.TemporaryDirectory() as temporary:
        output = fresh.deploy(url, prisma_dir, Path(temporary))
    check("repeat deploy is a no-op", "No pending migrations to apply" in output and fingerprint(url) == before and history(url) == rows)
    check("bootstrap refuses its own completed database",
          expect_error(fresh.BootstrapRefused, lambda: server.bootstrap("fresh_one", prisma_dir)))
    fresh.psql(url, steps[0])
    check("re-running the CurrentWar step is a verified no-op", fingerprint(url) == before)
    for label, sql in (("WarAttacks", steps[1]), ("CWL view", steps[2])):
        refused = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, sql))
        check(f"re-running the {label} step is refused and changes nothing",
              refused and "fresh bootstrap precondition" in refused and fingerprint(url) == before and history(url) == rows)
    return url


def verify_failures(server: Server, prisma_dir: Path) -> None:
    print("\n== Failure injection (history must not claim anything that did not happen)")
    names = fresh.migration_names(prisma_dir)
    cases = [
        # (database, hook label, sabotage SQL, target migration, the step itself must refuse)
        ("fail_step_war", "before-current-war-step", 'ALTER TABLE "CurrentWar" RENAME CONSTRAINT "WarEventLogSubscription_pkey" TO other;', fresh.WAR_PK, True),
        ("fail_step_attacks", "before-war-attacks-step", 'ALTER TABLE "WarAttacks" RENAME CONSTRAINT "WarHistoryAttack_pkey" TO other;', fresh.ATTACKS_PK, True),
        ("fail_step_cwl", "before-cwl-step", f'CREATE TABLE "{fresh.CWL_VIEW}" (id int);', fresh.CWL, True),
        ("fail_sql_war", "after-current-war-step", 'CREATE VIEW blocker AS SELECT "id" FROM "CurrentWar";', fresh.WAR_PK, False),
        ("fail_sql_attacks", "after-war-attacks-step", 'CREATE VIEW blocker AS SELECT "id" FROM "WarAttacks";', fresh.ATTACKS_PK, False),
        # An index name the CWL file creates near its end, so most of the file has run when it fails.
        ("fail_sql_cwl", "before-cwl-step", 'CREATE INDEX "CwlRoundMemberHistory_eventInstanceId_playerTag_idx" ON "BotSetting"("key");', fresh.CWL, False),
    ]
    for name, label, sabotage, target, step_refuses in cases:
        url = server.create(name)
        seen: dict[str, str] = {}

        def hook(current: str, u: str) -> None:
            if current == label:
                fresh.psql(u, sabotage)
                seen["catalog"] = fingerprint(u)

        error = expect_error(fresh.BootstrapFailed, lambda: server.bootstrap(name, prisma_dir, hook=hook))
        rows = history(url)
        applied = [r["name"] for r in rows if r["finished"] and not r["rolled_back"]]
        unfinished = [r for r in rows if not r["finished"]]
        check(f"{name}: stops with nothing recorded as applied at or after {target[:14]}",
              error and applied == names[:names.index(target)])
        if step_refuses:
            check(f"{name}: the step refuses, leaving no row and an unchanged catalog",
                  "precondition" in error and not unfinished and fingerprint(url) == seen["catalog"])
        else:
            check(f"{name}: the failed file left one unfinished row with zero applied steps",
                  [(r["name"], r["steps"]) for r in unfinished] == [(target, 0)])
            # Includes the CWL case: the bootstrap must also have removed its own view.
            check(f"{name}: the failed file rolled back completely", fingerprint(url) == seen["catalog"])
        check(f"{name}: the partial database cannot be bootstrapped again",
              expect_error(fresh.BootstrapRefused, lambda: server.bootstrap(name, prisma_dir)))
    explicit = [n for n in names if re.search(r"(?m)^BEGIN;", (prisma_dir / "migrations" / n / "migration.sql").read_text("utf-8"))]
    check("none of the three boundary migrations manages its own transaction",
          not {fresh.WAR_PK, fresh.ATTACKS_PK, fresh.CWL} & set(explicit), f"files with explicit BEGIN elsewhere: {len(explicit)}")


CWL_TABLES = ["CwlEventInstance", "CwlEventClan", "CurrentCwlRound", "CwlRoundMemberCurrent", "CurrentCwlPrepSnapshot",
              "CwlRoundHistory", "CwlRoundMemberHistory", "CwlPlayerClanSeason", "CwlSeasonRosterState", "CwlRotationPlan"]


def rows_of(url: str, table: str) -> list[dict]:
    if fresh.psql(url, f"SELECT to_regclass('public.\"{table}\"') IS NULL;") == "t":
        return []
    return json.loads(fresh.psql(url, f'SELECT COALESCE(json_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text COLLATE "C"), \'[]\') FROM "{table}" t;'))


def verify_populated(server: Server, prisma_dir: Path) -> None:
    print("\n== Populated pre-CWL fixture: data and ownership")
    seed = (FIXTURES / "fresh-bootstrap-pre-cwl-seed.sql").read_text("utf-8")
    golden = json.loads((FIXTURES / "fresh-bootstrap-pre-cwl-expected.json").read_text("utf-8"))

    class Stop(Exception):
        pass

    def stop(label: str, url: str) -> None:
        if label == "before-cwl-step":
            raise Stop

    urls = {}
    for name in ("populated_view", "populated_reference"):
        urls[name] = server.create(name)
        expect_error(Stop, lambda: server.bootstrap(name, prisma_dir, hook=stop))
        fresh.psql(urls[name], seed)
    url = urls["populated_view"]
    original = {table: rows_of(url, table) for table in CWL_TABLES}

    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary)
        # The unchanged file on populated data, without the step: it must fail without touching anything.
        unaided = server.create("populated_unaided")
        expect_error(Stop, lambda: server.bootstrap("populated_unaided", prisma_dir, hook=stop))
        fresh.psql(unaided, seed)
        untouched = fingerprint(unaided), {t: rows_of(unaided, t) for t in CWL_TABLES}
        error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(unaided, prisma_dir, work, fresh.CWL))
        check("without the step the unchanged CWL file fails with 42P01", error and "42P01" in error)
        check("that failure keeps every seeded row and definition",
              (fingerprint(unaided), {t: rows_of(unaided, t) for t in CWL_TABLES}) == untouched)

        # Route under test: view step plus the unchanged file.
        fresh.psql(url, fresh.cwl_view_step(prisma_dir))
        fresh.deploy(url, prisma_dir, work, fresh.CWL)
        fresh.psql(url, fresh.CWL_VIEW_CLEANUP)
        fresh.deploy(url, prisma_dir, work)

        # Independent reference: a throwaway copy with the CTE repeated in SQL, no view.
        reference = prisma_dir.parent / "reference"
        shutil.copytree(prisma_dir, reference)
        path = reference / "migrations" / fresh.CWL / "migration.sql"
        text = path.read_bytes().decode("utf-8")
        chain = text[text.index("WITH legacy_event_scope AS ("):text.index('INSERT INTO "CwlEventInstance"')].rstrip()
        text = text.replace("WITH ranked_legacy_events AS (", chain + ",\nranked_legacy_events AS (")
        path.write_bytes(text.replace(', "eventInstanceId" DESC\n', "\n").encode("utf-8"))
        fresh.deploy(urls["populated_reference"], reference, work)

    actual = {table: rows_of(url, table) for table in CWL_TABLES}
    expected_reference = {table: rows_of(urls["populated_reference"], table) for table in CWL_TABLES}
    differing = [t for t in CWL_TABLES if actual[t] != expected_reference[t]]
    check("every row of every CWL table equals the independent reference", not differing and any(actual.values()), ",".join(differing))

    for table, keys in (("CwlEventInstance", ["id", "season", "anchorWarTag", "firstObservedAt", "lastObservedAt"]),
                        ("CwlEventClan", ["eventInstanceId", "season", "clanTag", "isCurrent", "firstObservedAt", "lastObservedAt"])):
        got = sorted([row[key] for key in keys] for row in actual[table])
        check(f"{table} rows equal the hand-written expectation", got == sorted(golden[table]),
              "" if got == sorted(golden[table]) else json.dumps(got))

    for table, expected in golden["ownership"].items():
        tag = "cwlClanTag" if table == "CwlPlayerClanSeason" else "clanTag"
        columns = list(original[table][0])
        unchanged = sorted(json.dumps({k: row[k] for k in columns if k != "eventInstanceId"}, sort_keys=True) for row in actual[table]) == \
            sorted(json.dumps({k: row[k] for k in columns if k != "eventInstanceId"}, sort_keys=True) for row in original[table])
        check(f"{table}: every pre-existing value is preserved", unchanged, f"{len(original[table])} rows")
        owners = {f"{row['season']} {row[tag]}": row["eventInstanceId"] for row in actual[table]}
        check(f"{table}: each row is owned by the expected event", owners == expected, "" if owners == expected else json.dumps(owners))

    error = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url,
        'UPDATE "CwlEventClan" SET "isCurrent" = true WHERE "clanTag" = \'#A\';'))
    check("the database rejects a second current owner for a clan", error and "CwlEventClan_current_clan_key" in error)


def acceptance_findings(drift: str) -> list[str]:
    """Summarize a `prisma migrate diff` script (database to schema.prisma). Any statement at all is a finding."""
    tables = re.findall(r'CREATE TABLE "(\w+)"', drift)
    indexes = [name for name, table in re.findall(r'CREATE (?:UNIQUE )?INDEX "([^"]+)" ON "(\w+)"', drift) if table not in tables]
    dropped = set(re.findall(r'DROP CONSTRAINT "([^"]+)"', drift))  # dropped and re-added means altered, not missing
    keys = [name for name in re.findall(r'ADD CONSTRAINT "([^"]+)" FOREIGN KEY', drift) if name not in dropped]
    findings = [f"missing table: {name}" for name in tables] + [f"missing foreign key: {name}" for name in keys]
    findings += [f"missing index: {name}" for name in indexes]
    statements = [part for part in re.sub(r"(?m)^--.*$", "", drift).split(";") if part.strip()]
    if statements:
        findings.append(f"schema drift: {len(statements)} statements in total (drift.sql)")
    return findings


def report_acceptance(url: str, prisma_dir: Path, report_dir: Path) -> list[str]:
    print("\n== Schema acceptance (chain result against prisma/schema.prisma)")
    with tempfile.TemporaryDirectory() as temporary:
        result = fresh.run_prisma(url, Path(temporary), "migrate", "diff", "--from-url", f"{url}?schema=public",
                                  "--to-schema-datamodel", str(prisma_dir / "schema.prisma"), "--script")
    if result.returncode:
        raise RuntimeError(result.stderr)
    drift = result.stdout
    (report_dir / "drift.sql").write_text(drift, encoding="utf-8")
    findings = acceptance_findings(drift)
    verdict = "FAILED" if findings else "PASSED"
    lines = [f"ACCEPTANCE: {verdict}"] + [f"  - {item}" for item in findings]
    print("\n".join(lines))
    (report_dir / "acceptance.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--server-url", required=True)
    parser.add_argument("--report-dir", type=Path, required=True)
    parser.add_argument("--require-acceptance", action="store_true")
    arguments = parser.parse_args(argv)
    arguments.report_dir.mkdir(parents=True, exist_ok=True)
    server = Server(arguments.server_url, os.environ.get("CC_BOOTSTRAP_SERVER_ID", ""))
    with tempfile.TemporaryDirectory(prefix="cc-committed-prisma-") as temporary:
        prisma_dir = committed_prisma(Path(temporary))
        verify_refusals(server, prisma_dir)
        url = verify_replay(server, prisma_dir)
        verify_failures(server, prisma_dir)
        verify_populated(server, prisma_dir)
        findings = report_acceptance(url, prisma_dir, arguments.report_dir)

    failed = [label for ok, label in RESULTS if not ok]
    mechanics = f"MECHANICS: {'FAILED' if failed else 'PASSED'} ({len(RESULTS) - len(failed)} passed, {len(failed)} failed)"
    print(f"\n{mechanics}\nACCEPTANCE: {'FAILED' if findings else 'PASSED'}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(f"### Fresh database bootstrap (#2216)\n\n{mechanics}\n\n"
                         f"**ACCEPTANCE: {'FAILED' if findings else 'PASSED'}**\n\n" + "".join(f"- {f}\n" for f in findings))
        if findings:
            print(f"::warning title=Fresh database acceptance FAILED::{'; '.join(findings)}")
    if failed:
        return 1
    return 2 if findings and arguments.require_acceptance else 0


if __name__ == "__main__":
    raise SystemExit(main())
