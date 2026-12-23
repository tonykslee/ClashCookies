#!/usr/bin/env python3
"""Real-PostgreSQL verification of scripts/fresh_bootstrap.py and the #2216 forward repair.

Two results are reported separately:
  MECHANICS   the staged replay runs the committed files safely. A failure exits 1.
  ACCEPTANCE  the migrated schema has no missing object and its remaining drift from prisma/schema.prisma is
              exactly the reviewed manifest. Anything else is FAILED; --require-acceptance makes that exit 2.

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
import migration_schema_preflight as preflight  # noqa: E402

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

    def copy(self, source: str, name: str) -> str:
        fresh.psql(f"{self.url}/postgres", f'CREATE DATABASE "{name}" TEMPLATE "{source}";')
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
    weight_bounds_check = fresh.psql(url, """
SELECT EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public."Roster"'::regclass
    AND conname = 'Roster_weight_bounds_check'
    AND contype = 'c'
);""") == "t"
    check("roster weight bounds constraint is installed", weight_bounds_check)
    rejected_concurrent_bounds = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, """
DO $$
BEGIN
  INSERT INTO "Roster" ("id", "guildId", "rosterType", "title", "timezone", "minimumWeight", "maximumWeight", "createdAt", "updatedAt")
  VALUES ('roster_weight_bounds_control', 'guild-weight-bounds-control', 'CWL', 'Constraint control', 'UTC', 150000, 150000, now(), now());
  BEGIN
    UPDATE "Roster" SET "minimumWeight" = 150001 WHERE "id" = 'roster_weight_bounds_control';
    RAISE EXCEPTION 'the weight bounds constraint accepted minimum greater than maximum';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  DELETE FROM "Roster" WHERE "id" = 'roster_weight_bounds_control';
END $$;"""))
    check("roster weight bounds constraint rejects a concurrent invalid effective range",
          rejected_concurrent_bounds is None,
          "the UPDATE was rejected inside a PostgreSQL check_violation handler")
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


REPAIR = "20261223010000_repair_missing_schema_objects_2216"
REPAIR_INDEXES = ["ClanNotifyConfig_guildId_idx", "ClanNotifyConfig_guildId_clanTag_key",
                  "DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx",
                  "DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key", "DuskLedgerSourceEvent_createdAt_idx"]
REPAIR_FK = "HomeAwaySyncAlertDelivery_alertScheduleId_fkey"
WALLET = "00000000-0000-0000-0000-000000000001"
ACTOR = "00000000-0000-0000-0000-000000000009"
# Synthetic rows. Foreign keys are bypassed for the ledger rows only (session_replication_role): this checks that
# index creation keeps rows, not ledger integrity.
REPAIR_SEED = f"""
INSERT INTO "HomeAwaySyncAlertSchedule" (id, "guildId", "scheduledSyncPostId", "syncTime", "fireAt", "updatedAt")
  VALUES ('s1', 'g1', 'p1', '2026-12-01', '2026-12-01', now()), ('s2', 'g1', 'p2', '2026-12-02', '2026-12-02', now());
INSERT INTO "HomeAwaySyncAlertDelivery" (id, "alertScheduleId", "guildId", "discordUserId", "messageContent", "updatedAt")
  VALUES ('d1', 's1', 'g1', 'u1', 'm', now()), ('d2', 's1', 'g1', 'u2', 'm', now()), ('d3', 's2', 'g1', 'u1', 'm', now());
SET session_replication_role = replica;
INSERT INTO "DuskLedgerSourceEvent" (id, "sourceEventType", "sourceEventId", "beneficiaryMode", "responsibleGuildId")
  VALUES ('e1', 'T', 'x1', 'SINGLE_RECIPIENT', 'g1'), ('e2', 'T', 'x2', 'SINGLE_RECIPIENT', 'g1');
INSERT INTO "DuskLedgerReversalResolution" (id, "reversalRequestId", "resolutionEntryId", "resolutionType", reason, "guildId", "walletId", "actorIdentityId")
  VALUES ('r1', 'q1', 'en1', 'APPLIED', 'x', 'g1', '{WALLET}', '{ACTOR}'),
         ('r2', 'q2', 'en2', 'APPLIED', 'x', 'g1', '{WALLET}', '{ACTOR}');
"""
REPAIR_TABLES = ["HomeAwaySyncAlertSchedule", "HomeAwaySyncAlertDelivery", "DuskLedgerSourceEvent", "DuskLedgerReversalResolution"]
REPAIR_EXISTING = f"""
CREATE TABLE "ClanNotifyConfig" ("clanTag" TEXT NOT NULL, "guildId" TEXT NOT NULL, "channelId" TEXT NOT NULL, "roleId" TEXT,
  "pingEnabled" BOOLEAN NOT NULL DEFAULT true, "embedEnabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE INDEX "ClanNotifyConfig_guildId_idx" ON "ClanNotifyConfig"("guildId");
CREATE UNIQUE INDEX "ClanNotifyConfig_guildId_clanTag_key" ON "ClanNotifyConfig"("guildId", "clanTag");
CREATE INDEX "DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx" ON "DuskLedgerEntry"("walletId", "sourceEventType", "sourceEventId", "beneficiaryIdentityId");
CREATE UNIQUE INDEX "DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key" ON "DuskLedgerReversalResolution"("resolutionEntryId", "guildId", "walletId");
CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerSourceEvent"("createdAt");
ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "{REPAIR_FK}" FOREIGN KEY ("alertScheduleId") REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;
"""
ORPHAN = ('INSERT INTO "HomeAwaySyncAlertDelivery" (id, "alertScheduleId", "guildId", "discordUserId", "messageContent", "updatedAt") '
          "VALUES ('{id}', 'gone', 'g1', 'u-{id}', 'm', now());")


def repair_objects(url: str) -> dict:
    """Existence, identity (oid) and validity of the repaired objects."""
    names = ",".join("'" + n + "'" for n in REPAIR_INDEXES)
    return json.loads(fresh.psql(url, f"""SELECT json_build_object(
      'table', (SELECT oid::int FROM pg_class WHERE oid = to_regclass('public."ClanNotifyConfig"')),
      'indexes', COALESCE((SELECT json_object_agg(c.relname, c.oid::int) FROM pg_class c
                            WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY (ARRAY[{names}])), '{{}}'::json),
      'fk', (SELECT json_build_object('oid', oid::int, 'validated', convalidated) FROM pg_constraint WHERE conname = '{REPAIR_FK}'));"""))


def before_repair(server: Server, prisma_dir: Path, name: str, prepare: str = "", omit: tuple[str, ...] = (REPAIR,)) -> str:
    """A database holding the committed chain without the `omit` migrations, plus `prepare`."""
    before = prisma_dir.parent / f"before-{name}"
    shutil.copytree(prisma_dir, before)
    for migration in omit:
        shutil.rmtree(before / "migrations" / migration)
    url = server.create(name)
    server.bootstrap(name, before)
    if prepare:
        fresh.psql(url, prepare)
    return url


def verify_repair(server: Server, prisma_dir: Path) -> None:
    print(f"\n== Forward repair {REPAIR}")
    repair_sql = (prisma_dir / "migrations" / REPAIR / "migration.sql").read_text("utf-8")
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary)

        # Control: without the repair the objects are absent (this is the defect).
        url = before_repair(server, prisma_dir, "repair_without", REPAIR_SEED)
        absent = repair_objects(url)
        check("control: without the repair the table, indexes and foreign key are absent",
              absent["table"] is None and not absent["indexes"] and absent["fk"] is None)

        # Retained data: upgrade this database with the real `migrate deploy`.
        rows = {t: rows_of(url, t) for t in REPAIR_TABLES}
        check("seeded rows exist before the upgrade", all(rows.values()), ",".join(f"{t}={len(r)}" for t, r in rows.items()))
        fresh.deploy(url, prisma_dir, work)
        state = repair_objects(url)
        check("after the upgrade the table, five indexes and the validated foreign key exist",
              state["table"] and sorted(state["indexes"]) == sorted(REPAIR_INDEXES) and state["fk"] and state["fk"]["validated"])
        recorded = [h for h in history(url) if h["name"] == REPAIR]
        check("history records the repair once, finished", len(recorded) == 1 and recorded[0]["finished"] and not recorded[0]["rolled_back"])
        check("every seeded row is unchanged", {t: rows_of(url, t) for t in REPAIR_TABLES} == rows)
        catalog = fingerprint(url)
        fresh.psql(url, repair_sql)
        check("running the repair SQL again changes nothing", fingerprint(url) == catalog and repair_objects(url) == state)
        check("repeat migrate deploy is a no-op", "No pending migrations" in fresh.deploy(url, prisma_dir, work))
        refused = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, ORPHAN.format(id="dx")))
        check("a delivery for a missing schedule is rejected", refused and REPAIR_FK in refused)
        fresh.psql(url, "DELETE FROM \"HomeAwaySyncAlertSchedule\" WHERE id = 's1';")
        check("deleting a schedule cascades to its deliveries",
              fresh.psql(url, 'SELECT string_agg(id, \',\' ORDER BY id) FROM "HomeAwaySyncAlertDelivery";') == "d3")

        # A database that already has the objects (created outside the chain): same objects afterwards.
        url = before_repair(server, prisma_dir, "repair_existing", REPAIR_SEED + REPAIR_EXISTING)
        existing = repair_objects(url)
        catalog = fingerprint(url)
        error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(url, prisma_dir, work))
        check("objects that already exist with the expected definitions are accepted", error is None, error or "")
        check("they are left untouched (same objects, same catalog)", repair_objects(url) == existing and fingerprint(url) == catalog)

        # Orphans: kept, the foreign key stays NOT VALID, new orphans are refused.
        url = before_repair(server, prisma_dir, "repair_orphan", REPAIR_SEED + ORPHAN.format(id="o1"))
        error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(url, prisma_dir, work))
        state = repair_objects(url)
        check("orphaned deliveries do not block the repair", error is None, error or "")
        check("the orphan row is kept and the foreign key is NOT VALID",
              bool(state["fk"]) and state["fk"]["validated"] is False and
              fresh.psql(url, 'SELECT count(*) FROM "HomeAwaySyncAlertDelivery" WHERE id = \'o1\';') == "1")
        refused = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, ORPHAN.format(id="o2")))
        check("a new orphan is still refused", refused and REPAIR_FK in refused)

        # Negative controls: each must fail, say why, and leave the database and history unchanged. (Duplicates cannot
        # block the new unique index: DuskLedgerReversalResolution.resolutionEntryId is already unique on its own.)
        guild_text_clan = REPAIR_EXISTING.split("CREATE INDEX")[0].replace('"guildId" TEXT', '"guildId" VARCHAR(10)')
        negatives = {
            "different columns": (guild_text_clan, "unexpected columns"),
            "same-named index with another definition": ('CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerSourceEvent"("responsibleGuildId");',
                                                         "different definition"),
            "foreign key with another rule": (f'ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "{REPAIR_FK}" FOREIGN KEY ("alertScheduleId") '
                                              'REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE RESTRICT;', "different definition"),
        }
        # Existing indexes must be usable, not merely well-described: valid, ready and live in pg_index, on the expected table.
        notify = REPAIR_EXISTING.split("CREATE INDEX")[0]
        ledger_idx = 'CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerSourceEvent"("createdAt");'
        flag = lambda column: (ledger_idx + f' SET allow_system_table_mods = on; UPDATE pg_index SET {column} = false '
                               "WHERE indexrelid = 'public.\"DuskLedgerSourceEvent_createdAt_idx\"'::regclass;")

        def interrupted_build(url: str) -> None:
            """A real failed CREATE UNIQUE INDEX CONCURRENTLY: duplicate rows leave an INVALID index with the right definition."""
            fresh.psql(url, notify + "INSERT INTO \"ClanNotifyConfig\" VALUES ('#A','g','c',NULL,true,true,now(),now()),('#A','g','c',NULL,true,true,now(),now());")
            error = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(
                url, 'CREATE UNIQUE INDEX CONCURRENTLY "ClanNotifyConfig_guildId_clanTag_key" ON "ClanNotifyConfig"("guildId", "clanTag");'))
            if not error or fresh.psql(url, "SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.\"ClanNotifyConfig_guildId_clanTag_key\"'::regclass;") != "f":
                raise AssertionError("fixture did not leave an invalid index")

        negatives.update({
            "invalid index (interrupted concurrent build)": (interrupted_build, "not valid"),
            "index not ready (synthetic catalog edit)": (flag("indisready"), "not ready"),
            "index not live (synthetic catalog edit)": (flag("indislive"), "not live"),
            "same foreign key under another name": (
                'ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "other_name_fk" FOREIGN KEY ("alertScheduleId") '
                'REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;', "another name"),
            "name taken by a table": ('CREATE TABLE "DuskLedgerSourceEvent_createdAt_idx" (x int);', "not an index"),
            "same name on another table": ('CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerSourceEvent"("createdAt");'
                                           ' ALTER INDEX "DuskLedgerSourceEvent_createdAt_idx" RENAME TO "tmp_x";'
                                           ' CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerEntry"("createdAt");', "wrong relation"),
        })
        for label, (prepare, expected) in negatives.items():
            name = "repair_neg_" + re.sub(r"\W+", "_", label)
            url = before_repair(server, prisma_dir, name, "" if callable(prepare) else prepare)
            if callable(prepare):
                prepare(url)
            catalog, applied = fingerprint(url), history(url)
            error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(url, prisma_dir, work))
            check(f"negative control ({label}): the repair fails with its reason", bool(error) and expected in error, (error or "")[-200:])
            check(f"negative control ({label}): the whole repair rolled back", fingerprint(url) == catalog)
            check(f"negative control ({label}): it is not recorded as applied",
                  not [h for h in history(url) if h["name"] == REPAIR and h["finished"]] and
                  [h["name"] for h in history(url) if h["finished"]] == [h["name"] for h in applied if h["finished"]])


# Production's table before #2216: created outside the chain, with a UNIQUE constraint and timestamptz timestamps.
LEGACY_NOTIFY = """
CREATE TABLE "ClanNotifyConfig" ("clanTag" TEXT NOT NULL, "guildId" TEXT NOT NULL, "channelId" TEXT NOT NULL, "roleId" TEXT,
  "pingEnabled" BOOLEAN NOT NULL DEFAULT true, "embedEnabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "ClanNotifyConfig_guildId_clanTag_key" UNIQUE ("guildId", "clanTag"));
CREATE INDEX "ClanNotifyConfig_guildId_idx" ON "ClanNotifyConfig"("guildId");
INSERT INTO "ClanNotifyConfig" ("clanTag", "guildId", "channelId", "roleId", "createdAt", "updatedAt") VALUES
  ('A', 'g1', 'c1', NULL, '2026-03-06 04:05:06.123987+00', '2026-05-20 23:59:59.999999+00'),
  ('B', 'g1', 'c2', 'r1', '2026-03-08 02:30:00.0005-08', '2026-03-08 03:30:00.9995-07'),
  ('C', 'g2', 'c3', NULL, '2026-04-01 00:00:00+05:30', '2026-04-01 12:00:00.5+00');
"""
SEQUENCE = (preflight.NORMALIZE, REPAIR, preflight.ROSTER_WEIGHT)
NOTIFY_ROWS = """SELECT string_agg(concat_ws('|', "guildId", "clanTag", "channelId", coalesce("roleId", '-'), "pingEnabled", "embedEnabled",
  to_char({created}, 'YYYY-MM-DD HH24:MI:SS.US'), to_char({updated}, 'YYYY-MM-DD HH24:MI:SS.US')), E'\\n' ORDER BY "guildId", "clanTag") FROM "ClanNotifyConfig";"""
UTC_MILLISECONDS = NOTIFY_ROWS.format(**{key: f"""date_trunc('milliseconds', "{key}At" AT TIME ZONE 'UTC')""" for key in ("created", "updated")})
STORED = NOTIFY_ROWS.format(created='"createdAt"', updated='"updatedAt"')
PRISMA_ROWS = """const { PrismaClient } = require('@prisma/client'); const p = new PrismaClient();
p.clanNotifyConfig.findMany({ orderBy: [{ guildId: 'asc' }, { clanTag: 'asc' }] }).then((rows) => { process.stdout.write(JSON.stringify(rows)); return p.$disconnect(); });"""


def run_node(url: str, program: str) -> str:
    """Run a program as the launcher does: on stdin, resolving the installed Prisma client."""
    result = subprocess.run(["node", "-"], input=program, cwd=REPOSITORY, capture_output=True, text=True, encoding="utf-8", timeout=120,
                            env=dict(os.environ, DATABASE_URL=f"{url}?schema=public"))
    if result.returncode:
        raise RuntimeError(result.stderr[-600:])
    return result.stdout


def schema_problems(url: str, pending: tuple[str, ...]) -> list[str]:
    return preflight.parse(run_node(url, preflight.script(list(pending))), list(pending))[0]


def verify_normalization(server: Server, prisma_dir: Path) -> None:
    print(f"\n== Production's legacy ClanNotifyConfig and {preflight.NORMALIZE}")
    normalize_sql = (prisma_dir / "migrations" / preflight.NORMALIZE / "migration.sql").read_bytes().decode("utf-8")
    before_repair(server, prisma_dir, "sequence_base", REPAIR_SEED, SEQUENCE)
    legacy = server.copy("sequence_base", "sequence_legacy")
    fresh.psql(legacy, LEGACY_NOTIFY)
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary)

        # The incident: the same sequence without the normalization.
        original = prisma_dir.parent / "original-sequence"
        shutil.copytree(prisma_dir, original)
        shutil.rmtree(original / "migrations" / preflight.NORMALIZE)
        url = server.copy("sequence_legacy", "sequence_incident")
        catalog = fingerprint(url)
        found = schema_problems(url, SEQUENCE[1:])
        check("control: the preflight refuses the original sequence on the legacy table", len(found) == 1 and "unsupported shape" in found[0], "; ".join(found)[:120])
        error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(url, original, work))
        check("control: the original sequence fails on the legacy table and changes nothing",
              error and "unexpected columns" in error and fingerprint(url) == catalog)

        # The complete three-migration sequence.
        url = server.copy("sequence_legacy", "sequence_full")
        catalog, applied, seeded = fingerprint(url), history(url), {t: rows_of(url, t) for t in REPAIR_TABLES}
        expected, observed = fresh.psql(url, UTC_MILLISECONDS), run_node(url, PRISMA_ROWS)
        check("the preflight accepts the legacy table and writes nothing", schema_problems(url, SEQUENCE) == [] and fingerprint(url) == catalog)
        fresh.deploy(url, prisma_dir, work)
        rows = history(url)
        check("the three migrations are recorded once each, in order, with the committed checksums",
              rows[:len(applied)] == applied and [(r["name"], r["checksum"], r["finished"], r["steps"]) for r in rows[len(applied):]]
              == [(name, fresh.checksum(prisma_dir, name), True, 1) for name in SEQUENCE], f"{len(applied)} + {len(rows) - len(applied)}")
        check("every ClanNotifyConfig row holds its UTC instant truncated to milliseconds", fresh.psql(url, STORED) == expected)
        check("Prisma reads exactly the values it read before", run_node(url, PRISMA_ROWS) == observed and len(json.loads(observed)) == 3)
        check("the seeded rows of the other affected tables are unchanged", {t: rows_of(url, t) for t in REPAIR_TABLES} == seeded)
        after = fingerprint(url).splitlines()
        check("the UNIQUE constraint and index definitions survive", all(line in after for line in catalog.splitlines()
              if line.startswith(("constraint", "index")) and "ClanNotifyConfig" in line))
        refused = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, """INSERT INTO "ClanNotifyConfig" ("clanTag", "guildId", "channelId", "updatedAt") VALUES ('A', 'g1', 'x', now());"""))
        check("a duplicate guild and clan is still rejected", refused and "ClanNotifyConfig_guildId_clanTag_key" in refused)
        state = repair_objects(url)
        refused = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, ORPHAN.format(id="nx")))
        check("the foreign key is validated and rejects an orphan", state["fk"]["validated"] and refused and REPAIR_FK in refused)
        fresh.psql(url, "DELETE FROM \"HomeAwaySyncAlertSchedule\" WHERE id = 's1';")
        check("deleting a schedule still cascades to its deliveries", fresh.psql(url, 'SELECT string_agg(id, \',\') FROM "HomeAwaySyncAlertDelivery";') == "d3")
        catalog = fingerprint(url)
        check("repeat migrate deploy is a no-op", "No pending migrations" in fresh.deploy(url, prisma_dir, work) and fingerprint(url) == catalog)
        fresh.psql(url, normalize_sql)
        check("re-running the normalization on the declared shape changes nothing", fingerprint(url) == catalog and fresh.psql(url, STORED) == expected)

        # The table is absent, as in a fresh database.
        url = server.copy("sequence_base", "sequence_absent")
        catalog = fingerprint(url)
        fresh.psql(url, normalize_sql)
        check("the normalization leaves an absent table absent", fingerprint(url) == catalog and repair_objects(url)["table"] is None)
        check("the preflight accepts an absent table with or without the normalization",
              schema_problems(url, SEQUENCE) == [] and schema_problems(url, SEQUENCE[1:]) == [])
        fresh.deploy(url, prisma_dir, work)
        check("the sequence then creates it", repair_objects(url)["table"] is not None)

    # Conversion does not depend on the session time zone, and the comparison can detect a wrong one.
    url = legacy
    expected = fresh.psql(url, UTC_MILLISECONDS)
    alter = 'ALTER TABLE "ClanNotifyConfig" ALTER COLUMN "createdAt" TYPE TIMESTAMP(3) USING {0}"createdAt"{1}, ALTER COLUMN "updatedAt" TYPE TIMESTAMP(3) USING {0}"updatedAt"{1};'
    session = "BEGIN; SET LOCAL TimeZone = 'America/Los_Angeles';\n{0}\n" + STORED + "\nROLLBACK;"
    check("a non-UTC session converts to the same instants", fresh.psql(url, session.format(normalize_sql)) == expected)
    check("control: a cast in the session time zone is detected", fresh.psql(url, session.format(alter.format("", ""))) != expected)
    check("control: rounding instead of truncating is detected", fresh.psql(url, session.format(alter.format("(", " AT TIME ZONE 'UTC')"))) != expected)

    # Unexpected shapes: refused by the migration, rolled back, and reported by the preflight beforehand.
    column = 'ALTER TABLE "ClanNotifyConfig" '
    shapes = {
        "only one column converted": column + 'ALTER "createdAt" DROP DEFAULT, ALTER "createdAt" TYPE TIMESTAMP(3), ALTER "createdAt" SET DEFAULT CURRENT_TIMESTAMP;',
        "no default on updatedAt": column + 'ALTER "updatedAt" DROP DEFAULT;',
        "nullable createdAt": column + 'ALTER "createdAt" DROP NOT NULL;',
        "timestamptz(3)": column + 'ALTER "createdAt" TYPE TIMESTAMPTZ(3);',
        "another key type": column + 'ALTER "guildId" TYPE VARCHAR(32);',
        "an extra column": column + 'ADD "x" INTEGER;',
    }
    catalog = fingerprint(url)
    for index, (label, change) in enumerate(shapes.items()):
        error = expect_error(fresh.BootstrapFailed, lambda: fresh.psql(url, f"BEGIN;\n{change}\n{normalize_sql}\nCOMMIT;"))
        other = server.copy("sequence_legacy", f"sequence_shape_{index}")
        fresh.psql(other, change)
        found = schema_problems(other, SEQUENCE)
        check(f"negative control ({label}): migration and preflight both refuse", error and "unrecognized shape" in error and any("unsupported shape" in p for p in found))
    check("the refused migrations changed nothing", fingerprint(url) == catalog and fresh.psql(url, UTC_MILLISECONDS) == expected)

    # Everything else the pending migrations would refuse.
    conflicts = {
        "view on a converted column": ('CREATE VIEW v AS SELECT "createdAt" FROM "ClanNotifyConfig";', "depends on ClanNotifyConfig.createdAt"),
        "index with another definition": ('CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON "DuskLedgerSourceEvent"("responsibleGuildId");', "not the expected usable index"),
        "foreign key with another rule": (f'ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "{REPAIR_FK}" FOREIGN KEY ("alertScheduleId") '
                                          'REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE RESTRICT;', "conflicts with"),
        "same foreign key under another name": ('ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "other_fk" FOREIGN KEY ("alertScheduleId") '
                                                'REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;', "conflicts with"),
        "duplicate rows without the unique key": ('ALTER TABLE "ClanNotifyConfig" DROP CONSTRAINT "ClanNotifyConfig_guildId_clanTag_key"; '
                                                  'INSERT INTO "ClanNotifyConfig" SELECT * FROM "ClanNotifyConfig";', "duplicate"),
        "roster column already present": ('ALTER TABLE "Roster" ADD "maximumWeight" INTEGER;', "maximumWeight already exists"),
    }
    with tempfile.TemporaryDirectory() as temporary:
        for index, (label, (change, reason)) in enumerate(conflicts.items()):
            other = server.copy("sequence_legacy", f"sequence_conflict_{index}")
            fresh.psql(other, change)
            found = schema_problems(other, SEQUENCE)
            error = expect_error(fresh.BootstrapFailed, lambda: fresh.deploy(other, prisma_dir, Path(temporary)))
            check(f"negative control ({label}): the preflight reports what migrate deploy then refuses", error and any(reason in p for p in found), "; ".join(found)[:120])


CLASSIFICATION = FIXTURES / "fresh-bootstrap-drift-classification.json"
# intentional_sql_only: the database holds more or different integrity than schema.prisma can express, on purpose.
# historical_discrepancy: names, defaults or declarations left by earlier migrations; behavior is unchanged.
# production_decision: closing the gap changes a table that may hold production data, so it waits for the
#   read-only production catalog capture (G0) and an owner decision. Reported on every run, never silently passing.
ACCEPTED_CLASSES = ("intentional_sql_only", "historical_discrepancy")
DEFERRED_CLASS = "production_decision"


def drift_statements(drift: str) -> list[str]:
    """The statements of a `prisma migrate diff` script, whitespace-normalized."""
    return [" ".join(part.split()) for part in re.sub(r"(?m)^--.*$", "", drift).split(";") if part.strip()]


def load_classification() -> dict[str, str]:
    """Statement -> class, from the reviewed manifest."""
    document = json.loads(CLASSIFICATION.read_text("utf-8"))
    result: dict[str, str] = {}
    for name, statements in document["classes"].items():
        for statement in statements:
            if statement in result:
                raise ValueError(f"statement classified twice: {statement}")
            result[statement] = name
    return result


def acceptance_findings(drift: str, classification: dict[str, str] | None = None) -> list[str]:
    """Findings for a `prisma migrate diff` script (database to schema.prisma); none means accepted.

    A missing object always fails. So does any statement the reviewed manifest does not list (new drift) and any
    manifest entry that no longer appears (stale: the manifest must shrink when drift is repaired)."""
    classification = load_classification() if classification is None else classification
    tables = re.findall(r'CREATE TABLE "(\w+)"', drift)
    indexes = [name for name, table in re.findall(r'CREATE (?:UNIQUE )?INDEX "([^"]+)" ON "(\w+)"', drift) if table not in tables]
    dropped = set(re.findall(r'DROP CONSTRAINT "([^"]+)"', drift))  # dropped and re-added means altered, not missing
    keys = [name for name in re.findall(r'ADD CONSTRAINT "([^"]+)" FOREIGN KEY', drift) if name not in dropped]
    findings = [f"missing table: {name}" for name in tables] + [f"missing foreign key: {name}" for name in keys]
    findings += [f"missing index: {name}" for name in indexes]
    statements = drift_statements(drift)
    findings += [f"unclassified drift: {statement[:200]}" for statement in statements if statement not in classification]
    findings += [f"stale classification (no longer drifting): {statement[:200]}" for statement in classification if statement not in statements]
    return findings


def deferred_statements(drift: str, classification: dict[str, str] | None = None) -> list[str]:
    classification = load_classification() if classification is None else classification
    return [statement for statement in drift_statements(drift) if classification.get(statement) == DEFERRED_CLASS]


def acceptance_verdict(findings: list[str], deferred: list[str]) -> str:
    """Green classified-drift validation is not fully resolved acceptance while production decisions stay deferred."""
    if findings:
        return "FAILED"
    if deferred:
        return f"CLASSIFIED-DRIFT VALIDATION PASSED; NOT FULLY RESOLVED ({len(deferred)} deferred production decisions)"
    return "PASSED (fully resolved)"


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
    classification = load_classification()
    counts = {name: sum(1 for statement in drift_statements(drift) if classification.get(statement) == name)
              for name in (*ACCEPTED_CLASSES, DEFERRED_CLASS)}
    deferred = deferred_statements(drift)
    verdict = acceptance_verdict(findings, deferred)
    lines = [f"ACCEPTANCE: {verdict}"] + [f"  - {item}" for item in findings]
    lines += [f"  classified drift: {json.dumps(counts)}"]
    lines += [f"  DEFERRED (not accepted; needs a production decision): {statement[:160]}" for statement in deferred]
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
        verify_repair(server, prisma_dir)
        verify_normalization(server, prisma_dir)
        findings = report_acceptance(url, prisma_dir, arguments.report_dir)

    failed = [label for ok, label in RESULTS if not ok]
    verdict_line = (arguments.report_dir / "acceptance.txt").read_text("utf-8").splitlines()[0].removeprefix("ACCEPTANCE: ")
    mechanics = f"MECHANICS: {'FAILED' if failed else 'PASSED'} ({len(RESULTS) - len(failed)} passed, {len(failed)} failed)"
    print(f"\n{mechanics}\nACCEPTANCE: {verdict_line}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(f"### Fresh database bootstrap (#2216)\n\n{mechanics}\n\n"
                         f"**ACCEPTANCE: {verdict_line}**\n\n```\n"
                         + (arguments.report_dir / "acceptance.txt").read_text("utf-8") + "```\n")
        if findings:
            print(f"::warning title=Fresh database acceptance FAILED::{'; '.join(findings)}")
        elif "NOT FULLY RESOLVED" in verdict_line:
            print(f"::warning title=Schema acceptance not fully resolved::{verdict_line}. Green means classified-drift validation only.")
    if failed:
        return 1
    return 2 if findings and arguments.require_acceptance else 0


if __name__ == "__main__":
    raise SystemExit(main())
