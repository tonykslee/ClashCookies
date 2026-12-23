from __future__ import annotations

import hashlib
import json
import os
import copy
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import unittest
from typing import Callable
import uuid

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import migration_compatibility as compatibility
from immutable_runtime_lifecycle import DockerClient


ROOT = Path(__file__).resolve().parents[1]
POSTGRES_TOOLS = {name: shutil.which(name) for name in ("initdb", "pg_ctl", "createdb", "psql")}
POSTGRES_REHEARSAL_AVAILABLE = os.name == "posix" and all(POSTGRES_TOOLS.values())
POSTGRES_CATALOG_INSPECTION_AVAILABLE = os.name == "posix" and all(POSTGRES_TOOLS.values()) and shutil.which("postgres") is not None
class MigrationCompatibilityContractTests(unittest.TestCase):
    def test_database_observation_identity_matches_backup_runner_contract(self) -> None:
        server = {"database": "clashcookies", "schema": "public", "server_address": "172.18.0.2", "server_port": 5432, "server_version": "170009"}
        self.assertEqual(compatibility.database_observation_identity(server), "61b8bd6bdc8557453d86612f8d3aa5a80c507c5575c7571de702729686841dda")
        self.assertEqual(compatibility.database_observation_identity({**server, "database": "clashcookies_é", "schema": "公😀"}), "b7dbad3c5ee641778b5129e5f91d4bfd342724f9d14f5ddb83c3f3c24d9c306f")
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.database_observation_identity({**server, "server_address": ""})

    @unittest.skipUnless(
        POSTGRES_CATALOG_INSPECTION_AVAILABLE
        and shutil.which("node")
        and (ROOT / "node_modules/ts-node/register/transpile-only.js").is_file(),
        "disposable PostgreSQL and the Node/TypeScript test dependencies are required",
    )
    def test_real_tcp_backup_probe_matches_receiver_postgres_identity(self) -> None:
        # Boot our own cluster. Never use DATABASE_URL or libpq configuration from the test host.
        with tempfile.TemporaryDirectory(prefix="clashcookies-backup-identity-") as temp:
            directory = Path(temp)
            data = directory / "data"
            cluster_name = f"cc-backup-identity-{uuid.uuid4().hex}"
            env = {"PATH": os.environ.get("PATH", ""), "HOME": temp, "LANG": "C.UTF-8"}

            def run(args: list[str]) -> str:
                result = subprocess.run(args, cwd=ROOT, env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout.strip()

            username = "identity_fixture"
            tools = {key: str(value) for key, value in POSTGRES_TOOLS.items()}
            run([tools["initdb"], "-D", str(data), "-U", username, "-A", "trust", "--locale=C", "--encoding=UTF8"])
            with socket.socket() as reserve:
                reserve.bind(("127.0.0.1", 0))
                port = reserve.getsockname()[1]
            postgres_options = f"-h 127.0.0.1 -p {port} -c unix_socket_directories= -c cluster_name={cluster_name}"
            connect = ["-h", "127.0.0.1", "-p", str(port), "-U", username]
            try:
                log = directory / "postgres.log"
                try:
                    run([tools["pg_ctl"], "-D", str(data), "-l", str(log), "-o", postgres_options, "-w", "-t", "10", "start"])
                except AssertionError as error:
                    if log.is_file():
                        self.fail(f"{error}\n{log.read_text(encoding='utf-8')}")
                    raise
                # Confirm the loopback endpoint is our own test cluster before creating anything in it.
                self.assertEqual(run([tools["psql"], *connect, "-d", "postgres", "-XAtw", "-c", "SHOW cluster_name"]), cluster_name)
                database = "identity_fixture_db"
                run([tools["createdb"], *connect, database])
                service = directory / "pg_service.conf"
                service.write_text(
                    f"[identity_fixture]\nhost=127.0.0.1\nport={port}\nuser={username}\ndbname={database}\n",
                    encoding="utf-8",
                )
                pgpass = directory / "pgpass"
                pgpass.touch(mode=0o600)
                env.update({
                    "DATABASE_URL": f"postgresql://{username}@127.0.0.1:{port}/{database}?schema=public",
                    "BACKUP_IDENTITY_TEST_PSQL": tools["psql"],
                    "BACKUP_IDENTITY_TEST_SERVICE_FILE": str(service),
                    "BACKUP_IDENTITY_TEST_PGPASS_FILE": str(pgpass),
                })
                # Execute the real receiver inspection query via Prisma and the actual backup probe via psql.
                observation = json.loads(run(["node", "-e", compatibility._inspection_script()]))["meta"]
                producer = run(["node", "-r", "ts-node/register/transpile-only", "-e", """
const { createDatabaseIdentityProbe } = require("./src/backup/BackupService");
createDatabaseIdentityProbe({
  psqlPath: process.env.BACKUP_IDENTITY_TEST_PSQL,
  databaseService: "identity_fixture",
  pgServiceFile: process.env.BACKUP_IDENTITY_TEST_SERVICE_FILE,
  pgPassFile: process.env.BACKUP_IDENTITY_TEST_PGPASS_FILE,
})().then(console.log, (error) => { console.error(error); process.exitCode = 1; });
"""])
                human_version = run([tools["psql"], *connect, "-d", database, "-XAtw", "-c", "SHOW server_version"])
                self.assertNotEqual(human_version, observation["server_version"])
                self.assertEqual(observation["database"], database)
                self.assertEqual(observation["schema"], "public")
                self.assertEqual(observation["server_address"], "127.0.0.1/32")
                self.assertEqual(observation["server_port"], port)
                self.assertRegex(observation["server_version"], r"^[0-9]+$")
                legacy = compatibility.database_observation_identity({**observation, "server_version": human_version})
                expected = compatibility.database_observation_identity(observation)
                self.assertNotEqual(producer, legacy)
                self.assertEqual(producer, expected)
            finally:
                if (data / "postmaster.pid").is_file():
                    run([tools["pg_ctl"], "-D", str(data), "-m", "fast", "-w", "-t", "10", "stop"])

    def test_ci_dusk_baseline_fixture_tracks_canonical_foundation_catalog(self) -> None:
        foundation = ROOT / "prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql"
        fixture = ROOT / "tests/fixtures/dusk-pre-tb7-catalog.sql"
        post_migration_assertion = ROOT / "tests/fixtures/assert-dusk-immutable-triggers.sql"
        canonical = foundation.read_text(encoding="utf-8")
        restored = fixture.read_text(encoding="utf-8")
        asserted = post_migration_assertion.read_text(encoding="utf-8")

        # A changed foundation requires an intentional fixture review. The fixture
        # must restore all SQL-only objects omitted by the historical db-push setup.
        self.assertEqual(
            hashlib.sha256(compatibility._migration_bytes(foundation)).hexdigest(),
            "b887c82411d26b5dc2802a954e973f26ce1ce87691f23c70a63c3c811564f633",
        )
        for name in (
            "DuskWallet_balance_nonnegative",
            "DuskLedgerEntry_amount_nonzero",
            "DuskLedgerEntry_beneficiary_shape",
            "DuskLedgerEntry_earning_positive",
            "DuskLedgerEntry_spend_negative",
            "DuskLedgerEntry_reversal_reference",
            "DuskLedgerReversalRequest_requestedAmount_nonzero",
            "DuskLedgerEntry_wallet_source_single_key",
            "DuskLedgerEntry_wallet_source_multi_key",
            "DuskLedgerSourceEventClaim_single_event_key",
            "DuskLedgerSourceEventClaim_multi_event_beneficiary_key",
            "DuskLedgerEntry_immutable",
            "DuskRewardPolicyVersion_immutable",
            "DuskLedgerSourceEvent_immutable",
            "DuskLedgerSourceEventClaim_immutable",
            "DuskLedgerReversalRequest_immutable",
            "DuskLedgerReversalResolution_immutable",
        ):
            with self.subTest(catalog_object=name):
                self.assertIn(f'"{name}"', canonical)
                self.assertIn(f'"{name}"', restored)
        for function_name in (
            "dusk_ledger_entry_immutable",
            "dusk_policy_version_immutable",
            "dusk_source_event_immutable",
        ):
            with self.subTest(trigger_function=function_name):
                self.assertIn(f'FUNCTION "{function_name}"()', canonical)
                self.assertIn(f'FUNCTION public."{function_name}"()', restored)
        for trigger_name in (
            "DuskLedgerEntry_immutable",
            "DuskRewardPolicyVersion_immutable",
            "DuskLedgerSourceEvent_immutable",
            "DuskLedgerSourceEventClaim_immutable",
            "DuskLedgerReversalRequest_immutable",
            "DuskLedgerReversalResolution_immutable",
        ):
            with self.subTest(post_migration_trigger=trigger_name):
                self.assertIn(f"'{trigger_name}'", asserted)

    def test_restored_raid_migration_matches_authenticated_successful_bytes(self) -> None:
        migration = ROOT / "prisma/migrations/20260508110000_add_raid_intel_layout_marks/migration.sql"
        self.assertEqual(hashlib.sha256(compatibility._migration_bytes(migration)).hexdigest(), "269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd")
        text = migration.read_text(encoding="utf-8")
        self.assertEqual(text.count('"RaidIntelLayoutMark_scope_key"'), 1)
        self.assertEqual(text.count('"RaidIntelLayoutMark_scope_idx"'), 1)
        self.assertEqual(text.count('"RaidIntelLayoutMark_defender_idx"'), 1)
        self.assertNotIn('"RaidIntelDistrictLayoutMark_guildId_sourceClanTag_raidSeasonStartTime_defenderTag_districtName_key"', text)

    def test_prisma_failure_exposes_sanitized_migration_and_sqlstate(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = Path(directory)
            with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, r"migration=20260618120000_add_cwl_event_instances; sqlstate=42P01") as raised:
                compatibility._run_prisma(
                    runtime,
                    None,
                    ["migrate", "deploy"],
                    timeout_seconds=10,
                    command_runner=lambda *_args: subprocess.CompletedProcess(
                        ["prisma"], 1,
                        "Migration name: 20260618120000_add_cwl_event_instances\nSqlState(E42P01)\nDATABASE_URL=postgresql://user:secret@db:5432/app",
                        "",
                    ),
                )
            self.assertNotIn("secret@db", str(raised.exception))
            self.assertIn("error_class=command-failed", str(raised.exception))

    def test_inspection_failure_exposes_only_allowlisted_stage_and_codes(self) -> None:
        diagnostic = compatibility._inspection_failure_diagnostic(json.dumps({
            "contract": "clashcookies.migration-inspection-failure",
            "version": 1,
            "stage": "cwl-catalog",
            "prisma_code": "P2010",
            "sqlstate": "42883",
            "error_class": "PrismaClientKnownRequestError",
            "message": "DATABASE_URL=postgresql://user:secret@db/app",
        }))
        self.assertEqual(diagnostic, "stage=cwl-catalog; prisma_code=P2010; sqlstate=42883; error_class=PrismaClientKnownRequestError")
        self.assertNotIn("secret", diagnostic)

    def test_existing_schema_cwl_checksum_requires_exact_catalog_evidence(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        cwl = next(item for item in inventory if item["name"] == compatibility.HISTORICAL_CWL_BASELINE)
        applied = [{"name": item["name"], "checksum": item["sha256"]} for item in inventory]
        applied[[item["name"] for item in inventory].index(compatibility.HISTORICAL_CWL_BASELINE)]["checksum"] = compatibility.HISTORICAL_CWL_BASELINE_CHECKSUM
        evidence = {
            "contract": compatibility.CWL_BASELINE_COMPATIBILITY,
            "version": 1,
            "migration_name": compatibility.HISTORICAL_CWL_BASELINE,
            "checksum": compatibility.HISTORICAL_CWL_BASELINE_CHECKSUM,
            "authenticated_checksum": compatibility.CWL_BASELINE_AUTHENTICATED_CHECKSUM,
            "required_columns": True,
            "partial_unique_current_clan_index": True,
            "event_instance_fk_valid": True,
            "current_duplicate_clan_tags": 0,
            "orphan_event_instance_ids": 0,
        }
        compatibility.validate_exact_history(applied, inventory, compatibility=evidence)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(applied, inventory)
        invalid = dict(evidence, current_duplicate_clan_tags=1)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(applied, inventory, compatibility=invalid)
        invalid_index = dict(evidence, partial_unique_current_clan_index=False)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(applied, inventory, compatibility=invalid_index)
        invalid_fk = dict(evidence, event_instance_fk_valid=False)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(applied, inventory, compatibility=invalid_fk)
        invalid_checksum = dict(evidence, authenticated_checksum="0" * 64)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(applied, inventory, compatibility=invalid_checksum)
        inspection_script = compatibility._inspection_script()
        self.assertIn("x.indnatts = 1", inspection_script)
        self.assertIn("x.indkey", inspection_script)
        self.assertIn("rn.nspname = 'public'", inspection_script)
        self.assertNotIn("pg_get_indexdef", inspection_script)
        self.assertEqual(cwl["historical_compatibility"], compatibility.CWL_BASELINE_COMPATIBILITY)

    def test_repair_is_narrow_and_does_not_edit_historical_files(self) -> None:
        migration = ROOT / "prisma/migrations/20260305010000_currentwar_clantag_pk/migration.sql"
        before = hashlib.sha256(compatibility._migration_bytes(migration)).hexdigest()
        sql = compatibility.compatibility_sql()
        self.assertIn("WarEventLogSubscription_pkey", sql)
        self.assertIn("CurrentWar_pkey", sql)
        self.assertIn("current_columns <> 3", sql)
        self.assertIn("applied_target", sql)
        self.assertEqual(before, hashlib.sha256(compatibility._migration_bytes(migration)).hexdigest())

    def test_migration_inventory_matches_prisma_checksum_across_checkout_line_endings(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = Path(directory)
            migration = runtime / "prisma" / "migrations" / "20260101000000_line_endings" / "migration.sql"
            migration.parent.mkdir(parents=True)
            migration.write_bytes(b"CREATE TABLE example (id integer);\r\n")
            inventory = compatibility.migration_inventory(runtime)
            self.assertEqual(inventory[0]["sha256"], hashlib.sha256(b"CREATE TABLE example (id integer);\n").hexdigest())

    def test_history_accepts_only_current_content_with_checkout_line_endings(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            migration = Path(directory) / "migration.sql"
            migration.write_bytes(b"CREATE TABLE example (id integer);\r\n")
            expected = [{
                "name": "20260101000000_line_endings",
                "path": str(migration),
                "sha256": hashlib.sha256(b"CREATE TABLE example (id integer);\n").hexdigest(),
                "checksum_variants": compatibility._migration_checksum_variants(migration.read_bytes()),
            }]
            compatibility.validate_applied_history([{
                "name": expected[0]["name"],
                "checksum": hashlib.sha256(migration.read_bytes()).hexdigest(),
            }], expected)
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                compatibility.validate_applied_history([{
                    "name": expected[0]["name"],
                    "checksum": "0" * 64,
                }], expected)

    def test_history_and_candidate_guards_reject_unexpected_states(self) -> None:
        incumbent = [
            {"name": "20260226183000_add_war_event_log_subscription", "path": "prisma/migrations/a/migration.sql", "sha256": "a" * 64},
            {"name": "20260303170000_rename_war_tables", "path": "prisma/migrations/b/migration.sql", "sha256": "b" * 64},
        ]
        candidate = incumbent + [{"name": "20260305010000_currentwar_clantag_pk", "path": "prisma/migrations/c/migration.sql", "sha256": "c" * 64}]
        compatibility.validate_applied_history([{"name": incumbent[0]["name"], "checksum": "a" * 64}], incumbent)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history([{"name": incumbent[0]["name"], "checksum": "a" * 64}], incumbent)
        compatibility.validate_candidate_extends_incumbent(incumbent, candidate)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_applied_history([{"name": incumbent[0]["name"], "checksum": "0" * 64}], incumbent)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_candidate_extends_incumbent(incumbent, [{"name": incumbent[0]["name"], "path": incumbent[0]["path"], "sha256": "0" * 64}])

    def test_completed_out_of_order_history_is_admitted_but_partial_history_stays_ordered(self) -> None:
        candidate = compatibility.migration_inventory(ROOT)
        incumbent = copy.deepcopy(candidate)
        raid_incumbent = next(item for item in incumbent if item["name"] == compatibility.HISTORICAL_RAID)
        raid_incumbent["sha256"] = compatibility.RAID_INCUMBENT_CHECKSUM
        raid_incumbent["checksum_variants"] = [compatibility.RAID_INCUMBENT_CHECKSUM]
        applied = [{"name": item["name"], "checksum": item["sha256"]} for item in candidate]
        applied[20], applied[21] = applied[21], applied[20]

        compatibility.validate_exact_history(applied, candidate)
        self.assertEqual(compatibility.validate_candidate_history(applied, candidate), "complete")
        with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "exact historical prefix"):
            compatibility.validate_applied_history(applied, candidate)

        extension = candidate + [{"name": "20261201000000_future_extension", "path": "prisma/migrations/20261201000000_future_extension/migration.sql", "sha256": "a" * 64}]
        self.assertEqual(compatibility.validate_candidate_history(applied, extension, completed_baseline=candidate), "incumbent-complete")

    def _interrupted_history(self) -> tuple[list[dict[str, object]], list[dict[str, object]], Callable[..., list[dict[str, str]]]]:
        """(incumbent, candidate, rows) where rows(k) is the incumbent, applied out of name order, plus k pending migrations."""
        candidate = compatibility.migration_inventory(ROOT)
        incumbent = candidate[:[item["name"] for item in candidate].index("20261223005000_normalize_legacy_clan_notify_config_timestamps")]

        def rows(pending: int) -> list[dict[str, str]]:
            applied = [{"name": item["name"], "checksum": item["sha256"]} for item in candidate[:len(incumbent) + pending]]
            applied[20], applied[21] = applied[21], applied[20]
            return applied

        return incumbent, candidate, rows

    def test_interrupted_history_is_admitted_only_when_resuming(self) -> None:
        incumbent, candidate, rows = self._interrupted_history()
        for pending in range(1, len(candidate) - len(incumbent)):
            with self.subTest(pending=pending):
                self.assertEqual(compatibility.validate_candidate_history(rows(pending), candidate, completed_baseline=incumbent, resuming=True), "interrupted")
                self.assertEqual(compatibility.validate_candidate_history(list(reversed(rows(pending))), candidate, completed_baseline=incumbent, resuming=True), "interrupted")
                with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "exact historical prefix"):
                    compatibility.validate_candidate_history(rows(pending), candidate, completed_baseline=incumbent)
                # Rollback still demands exactly the incumbent's history.
                with self.assertRaises(compatibility.MigrationCompatibilityError):
                    compatibility.validate_exact_history(rows(pending), incumbent)
        self.assertEqual(compatibility.validate_candidate_history(rows(0), candidate, completed_baseline=incumbent, resuming=True), "incumbent-complete")
        self.assertEqual(compatibility.validate_candidate_history(rows(len(candidate) - len(incumbent)), candidate, completed_baseline=incumbent, resuming=True), "complete")

    def test_interrupted_history_rejects_every_other_shape(self) -> None:
        incumbent, candidate, rows = self._interrupted_history()
        first, second = ({"name": item["name"], "checksum": item["sha256"]} for item in candidate[len(incumbent):len(incumbent) + 2])
        unknown = {"name": "20261223015000_unknown", "checksum": "a" * 64}
        base = rows(0)
        cases = {
            "gap: second pending migration without the first": [*base, second],
            "unknown migration": [*base, unknown],
            "unknown migration beside a valid one": [*base, first, unknown],
            "missing incumbent migration": [*base[1:], first],
            "missing incumbent migration beside two pending": [*base[1:], first, second],
            "incomplete incumbent alone": base[:-1],
            "duplicate": [*base, first, first],
            "duplicate replacing an incumbent migration": [*base[:-1], first, first],
            "wrong checksum on a pending migration": [*base, {**first, "checksum": "0" * 64}],
            "wrong checksum on an incumbent migration": [{**base[0], "checksum": "0" * 64}, *base[1:], first],
        }
        for label, applied in cases.items():
            with self.subTest(label), self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "not the complete authenticated incumbent"):
                compatibility.validate_candidate_history(applied, candidate, completed_baseline=incumbent, resuming=True)
        with self.subTest("no authenticated incumbent"), self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "requires the authenticated incumbent"):
            compatibility.validate_candidate_history(rows(1), candidate, resuming=True)
        with self.subTest("candidate rewrites incumbent history"), self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "does not preserve"):
            compatibility.validate_candidate_history(rows(1), candidate, completed_baseline=[{**incumbent[0], "sha256": "0" * 64}, *incumbent[1:]], resuming=True)

    def test_execute_completes_interrupted_history_only_when_resuming(self) -> None:
        incumbent, candidate, rows = self._interrupted_history()
        complete = rows(len(candidate) - len(incumbent))
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test?schema=public\n", encoding="utf-8")

            def run(first: list[dict[str, str]], *, resuming: bool, unfinished: bool = False) -> tuple[dict[str, object], list[list[str]]]:
                observations = [first, complete]
                commands: list[list[str]] = []

                def inspector(_script: str, _timeout: float) -> str:
                    applied = observations.pop(0)
                    shape = [{**item, "pending": False} for item in applied] + ([{"name": candidate[len(incumbent) + 1]["name"], "checksum": "a" * 64, "pending": True}] if unfinished else [])
                    return json.dumps({"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": 1}, "historyExists": True, "rows": shape})

                def runner(args: list[str], _input: str | None, _root: Path, _timeout: float) -> subprocess.CompletedProcess[str]:
                    commands.append(args)
                    return subprocess.CompletedProcess(args, 0, "", "")

                try:
                    return compatibility.execute_migrations(ROOT, env_file, command_runner=runner, inspector=inspector, completed_baseline=incumbent, resuming=resuming), commands
                except compatibility.MigrationCompatibilityError:
                    self.assertEqual(commands, [], "a refused history must not reach Prisma")
                    raise

            result, commands = run(rows(1), resuming=True)
            self.assertEqual((result["status"], result["compatibility"], result["observed_history_count"]), ("completed", None, len(candidate)))
            self.assertEqual([command[:2] for command in commands], [["migrate", "deploy"]])
            with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "exact historical prefix"):
                run(rows(1), resuming=False)
            with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "unfinished migration"):
                run(rows(1), resuming=True, unfinished=True)

    def test_observed_raid_transition_is_noop_only_with_exact_catalog_evidence(self) -> None:
        candidate = compatibility.migration_inventory(ROOT)
        incumbent = copy.deepcopy(candidate)
        raid_incumbent = next(item for item in incumbent if item["name"] == compatibility.HISTORICAL_RAID)
        raid_incumbent["sha256"] = compatibility.RAID_INCUMBENT_CHECKSUM
        raid_incumbent["checksum_variants"] = [compatibility.RAID_INCUMBENT_CHECKSUM]
        applied = [{"name": item["name"], "checksum": item["sha256"]} for item in candidate]
        catalog = {
            "contract": compatibility.RAID_CATALOG_COMPATIBILITY,
            "version": 1,
            "migration_name": compatibility.HISTORICAL_RAID,
            "table": compatibility.RAID_TABLE,
            "table_exists": True,
            "columns": compatibility.RAID_TABLE_COLUMNS,
            "indexes": compatibility.RAID_INDEX_LAYOUTS["candidate"],
        }
        result = compatibility.validate_raid_inventory_transition(applied=applied, incumbent=incumbent, candidate=candidate, incumbent_schema_sha256="b" * 64, candidate_schema_sha256="b" * 64, compatibility={"raid_catalog": catalog})
        self.assertEqual(result["observed_layout"], "candidate")
        self.assertFalse(result["database_migration_required"])
        self.assertEqual(result["compatible_runtimes"], ["incumbent", "candidate"])

        for mutation in (
            {"raid_catalog": dict(catalog, indexes=[])},
            {"raid_catalog": dict(catalog, table_exists=False)},
            {"raid_catalog": dict(catalog, columns=[])},
        ):
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                compatibility.validate_raid_inventory_transition(applied=applied, incumbent=incumbent, candidate=candidate, incumbent_schema_sha256="b" * 64, candidate_schema_sha256="b" * 64, compatibility=mutation)

        wrong_checksum = copy.deepcopy(applied)
        wrong_checksum[next(i for i, item in enumerate(wrong_checksum) if item["name"] == compatibility.HISTORICAL_RAID)]["checksum"] = "0" * 64
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_raid_inventory_transition(applied=wrong_checksum, incumbent=incumbent, candidate=candidate, incumbent_schema_sha256="b" * 64, candidate_schema_sha256="b" * 64, compatibility={"raid_catalog": catalog})

        unrelated = copy.deepcopy(candidate)
        unrelated[0]["sha256"] = "0" * 64
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_raid_inventory_transition(applied=applied, incumbent=incumbent, candidate=unrelated, incumbent_schema_sha256="b" * 64, candidate_schema_sha256="b" * 64, compatibility={"raid_catalog": catalog})

    def test_completed_out_of_order_history_requires_no_migration_execution(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        applied = [{"name": item["name"], "checksum": item["sha256"]} for item in inventory]
        applied[20], applied[21] = applied[21], applied[20]
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test?schema=public\n", encoding="utf-8")
            observed = {
                "meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)},
                "historyExists": True,
                "rows": [{"name": item["name"], "checksum": item["checksum"], "pending": False} for item in applied],
            }
            def unexpected_runner(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
                raise AssertionError("completed history must not execute Prisma")
            result = compatibility.execute_migrations(ROOT, env_file, command_runner=unexpected_runner, inspector=lambda _script, _timeout: json.dumps(observed))
            self.assertEqual(result["status"], "no-op")
            self.assertEqual(result["observed_history_count"], len(inventory))

    def test_complete_history_rejects_duplicate_missing_and_unfinished_shape(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        applied = [{"name": item["name"], "checksum": item["sha256"]} for item in inventory]
        duplicate = applied[:-1] + [dict(applied[0])]
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(duplicate, inventory)
        missing = applied[:-1]
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_exact_history(missing, inventory)
        pending = applied + [{"name": "20261201000000_pending", "checksum": "a" * 64}]
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_candidate_history(pending, inventory)

    def test_existing_schema_baseline_and_second_migration_bearing_release_use_actual_orchestration(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        prefix = inventory[: [item["name"] for item in inventory].index(compatibility.SUPPORTED_BASELINE_FIRST_DELTA)]
        image = "registry.example/clashcookies@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test?schema=public\n", encoding="utf-8")
            baseline_states = iter([
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(prefix)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in prefix]},
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory]},
            ])
            commands: list[tuple[list[str], str | None, Path]] = []
            def inspector(_script: str, _timeout: float) -> str:
                return json.dumps(next(baseline_states))
            def runner(args: list[str], input_text: str | None, schema_root: Path, _timeout: float) -> subprocess.CompletedProcess[str]:
                commands.append((args, input_text, schema_root))
                return subprocess.CompletedProcess(args, 0, "", "")
            result = compatibility.execute_migrations(ROOT, env_file, command_runner=runner, inspector=inspector)
            self.assertFalse(result["historical_prefix_bootstrapped"])
            self.assertEqual(result["observed_history_count"], len(inventory))
            self.assertEqual(commands[0][0][0:2], ["migrate", "deploy"])
            self.assertTrue(commands[0][2].is_absolute())
            self.assertNotIn("--stdin", commands[0][0])

            ordinary_states = iter([
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory) - 1}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory[:-1]]},
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory]},
            ])
            ordinary_commands: list[tuple[list[str], str | None, Path]] = []
            ordinary_result = compatibility.execute_migrations(ROOT, env_file, command_runner=lambda args, input_text, schema_root, timeout: (ordinary_commands.append((args, input_text, schema_root)) or subprocess.CompletedProcess(args, 0, "", "")), inspector=lambda _script, _timeout: json.dumps(next(ordinary_states)))
            self.assertEqual(ordinary_result["compatibility"], None)
            self.assertEqual(len(ordinary_commands), 1)
            self.assertNotIn("db", ordinary_commands[0][0])

    def test_execute_rejects_history_before_supported_baseline_without_replay(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        boundary = [item["name"] for item in inventory].index(compatibility.SUPPORTED_BASELINE_FIRST_DELTA)
        early = inventory[: boundary - 1]
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test?schema=public\n", encoding="utf-8")
            observed = {
                "meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(early)},
                "historyExists": True,
                "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in early],
            }
            with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "supported existing-schema baseline"):
                compatibility.execute_migrations(ROOT, env_file, command_runner=lambda *_args: subprocess.CompletedProcess([], 0, "", ""), inspector=lambda _script, _timeout: json.dumps(observed))

    def test_docker_runner_forwards_stdin_and_never_removes_collisions(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "b" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            calls: list[tuple[list[str], str | None]] = []
            container_id = "c" * 64
            removed = False
            def runner(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                nonlocal removed
                calls.append((args, input_text))
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    if removed:
                        return subprocess.CompletedProcess(args, 1, "", "not found")
                    return subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-test", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "test", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "rm", "--force"]:
                    removed = True
                return subprocess.CompletedProcess(args, 0, "", "")
            command, _ = compatibility.docker_command_runner(docker_run=runner, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="test")
            command(["db", "execute", "--stdin"], "SELECT 1", root, 10)
            start = next(item for item in calls if item[0][:3] == ["container", "start", "--attach"])
            self.assertEqual(start[1], "SELECT 1")
            create_args = next(item for item in calls if item[0][:2] == ["container", "create"])[0]
            self.assertIn("--pull=never", create_args)
            self.assertIn("--interactive", create_args)

            collision_calls: list[list[str]] = []
            def collision(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                collision_calls.append(args)
                return subprocess.CompletedProcess(args, 1, "", "name is already in use") if args[:2] == ["container", "create"] else subprocess.CompletedProcess(args, 0, "", "")
            collision_command, _ = compatibility.docker_command_runner(docker_run=collision, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="collision")
            collision_command(["migrate", "deploy"], None, root, 10)
            self.assertFalse(any(args[:2] == ["container", "rm"] for args in collision_calls))

            daemon_calls: list[list[str]] = []
            def daemon_failure(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                daemon_calls.append(args)
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    return subprocess.CompletedProcess(args, 1, "", "daemon unavailable")
                return subprocess.CompletedProcess(args, 0, "", "")
            daemon_command, _ = compatibility.docker_command_runner(docker_run=daemon_failure, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="daemon")
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                daemon_command(["migrate", "deploy"], None, root, 10)
            self.assertFalse(any(args[:3] == ["container", "start", "--attach"] for args in daemon_calls))

            cleanup_state = {"removed": False}
            def cleanup_failure(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    return subprocess.CompletedProcess(args, 1, "", "not found") if cleanup_state["removed"] else subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-cleanup", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "cleanup", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "rm", "--force"]:
                    return subprocess.CompletedProcess(args, 1, "", "daemon unavailable")
                return subprocess.CompletedProcess(args, 0, "", "")
            cleanup_command, _ = compatibility.docker_command_runner(docker_run=cleanup_failure, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="cleanup")
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                cleanup_command(["migrate", "deploy"], None, root, 10)

            interrupted_state = {"removed": False}
            def interrupted(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    return subprocess.CompletedProcess(args, 1, "", "not found") if interrupted_state["removed"] else subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-interrupted", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "interrupted", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "start", "--attach"]:
                    raise subprocess.TimeoutExpired(args, 1)
                if args[:3] == ["container", "rm", "--force"]:
                    interrupted_state["removed"] = True
                return subprocess.CompletedProcess(args, 0, "", "")
            interrupted_command, _ = compatibility.docker_command_runner(docker_run=interrupted, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="interrupted")
            with self.assertRaises(subprocess.TimeoutExpired):
                interrupted_command(["migrate", "deploy"], None, root, 10)

    def test_docker_runner_uses_the_real_docker_client_keyword_interface(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "c" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            container_id = "d" * 64
            calls: list[tuple[list[str], dict[str, object]]] = []
            removed = False

            def subprocess_runner(arguments: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                nonlocal removed
                docker_args = arguments[1:]
                calls.append((docker_args, kwargs))
                if docker_args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(arguments, 0, container_id + "\n", "")
                if docker_args[:3] == ["container", "inspect", "--format"]:
                    if removed:
                        return subprocess.CompletedProcess(arguments, 1, "", "No such container")
                    return subprocess.CompletedProcess(arguments, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-adapter", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "adapter", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if docker_args[:2] == ["container", "rm"]:
                    removed = True
                    return subprocess.CompletedProcess(arguments, 0, "", "")
                return subprocess.CompletedProcess(arguments, 0, "", "")

            client = DockerClient(runner=subprocess_runner)
            command, _ = compatibility.docker_command_runner(docker_run=client.run, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="adapter")
            command(["db", "execute", "--stdin"], "SELECT 1;", root, 10)
            start = next(kwargs for args, kwargs in calls if args[:3] == ["container", "start", "--attach"])
            self.assertEqual(start["input"], "SELECT 1;")
            self.assertEqual(start["timeout"], 10)

    def test_inspection_reconciles_exact_owned_stale_mutator_and_rejects_daemon_errors(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "d" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            container_id = "a" * 64
            state = {"create": 0, "removed": False}

            def subprocess_runner(arguments: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                docker_args = arguments[1:]
                if docker_args[:2] == ["container", "create"]:
                    state["create"] += 1
                    if state["create"] == 1:
                        return subprocess.CompletedProcess(arguments, 1, "", "name is already in use")
                    state["removed"] = False
                    return subprocess.CompletedProcess(arguments, 0, container_id + "\n", "")
                if docker_args[:3] == ["container", "ls", "-aq"]:
                    return subprocess.CompletedProcess(arguments, 0, "" if state["removed"] else container_id + "\n", "")
                if docker_args[:3] == ["container", "inspect", "--format"]:
                    if state["removed"]:
                        return subprocess.CompletedProcess(arguments, 1, "", "No such container")
                    purpose = "mutating" if state["create"] == 1 else "inspection"
                    return subprocess.CompletedProcess(arguments, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-inspect", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "inspect", "com.clashcookies.migration-purpose": purpose}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if docker_args[:2] == ["container", "rm"]:
                    state["removed"] = True
                return subprocess.CompletedProcess(arguments, 0, "{}\n", "")

            client = DockerClient(runner=subprocess_runner)
            _, inspector = compatibility.docker_command_runner(docker_run=client.run, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="inspect")
            self.assertEqual(inspector("process.stdout.write('{}')", 10).strip(), "{}")
            self.assertEqual(state["create"], 2)

    def test_generated_inspector_passes_real_docker_client_argument_validation(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "f" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            calls: list[tuple[list[str], dict[str, object]]] = []
            container_id = "1" * 64
            owned: dict[str, object] | None = None

            def subprocess_runner(arguments: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                nonlocal owned
                docker_args = arguments[1:]
                calls.append((docker_args, kwargs))
                if docker_args[:2] == ["container", "create"]:
                    labels = [docker_args[index + 1] for index, value in enumerate(docker_args[:-1]) if value == "--label"]
                    owned = {"name": docker_args[docker_args.index("--name") + 1], "operation": labels[0].split("=", 1)[1], "purpose": labels[1].split("=", 1)[1]}
                    return subprocess.CompletedProcess(arguments, 0, container_id + "\n", "")
                if docker_args[:3] == ["container", "inspect", "--format"]:
                    if owned is None:
                        return subprocess.CompletedProcess(arguments, 1, "", "No such container")
                    return subprocess.CompletedProcess(arguments, 0, json.dumps({"Id": container_id, "Name": "/" + str(owned["name"]), "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": owned["operation"], "com.clashcookies.migration-purpose": owned["purpose"]}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if docker_args[:2] == ["container", "rm"]:
                    owned = None
                return subprocess.CompletedProcess(arguments, 0, "{}", "")

            client = DockerClient(runner=subprocess_runner)
            _, inspector = compatibility.docker_command_runner(docker_run=client.run, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="generated-inspector")
            script = compatibility._inspection_script()
            self.assertNotIn("\r", script)
            self.assertNotIn("\n", script)
            self.assertEqual(inspector(script, 10), "{}")
            create = next(args for args, _kwargs in calls if args[:2] == ["container", "create"])
            self.assertIn(script, create)

            def daemon_runner(arguments: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                docker_args = arguments[1:]
                if docker_args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(arguments, 1, "", "name is already in use")
                if docker_args[:3] == ["container", "ls", "-aq"]:
                    return subprocess.CompletedProcess(arguments, 1, "", "daemon unavailable")
                return subprocess.CompletedProcess(arguments, 0, "", "")

            daemon_client = DockerClient(runner=daemon_runner)
            command, _ = compatibility.docker_command_runner(docker_run=daemon_client.run, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="daemon-collision")
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                command(["migrate", "deploy"], None, root, 10)

            post_cleanup_state = {"removed": False}
            def post_cleanup_daemon_runner(arguments: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                docker_args = arguments[1:]
                if docker_args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(arguments, 1, "", "name is already in use")
                if docker_args[:3] == ["container", "ls", "-aq"]:
                    return subprocess.CompletedProcess(arguments, 0, container_id + "\n", "")
                if docker_args[:3] == ["container", "inspect", "--format"]:
                    if post_cleanup_state["removed"]:
                        return subprocess.CompletedProcess(arguments, 1, "", "daemon unavailable")
                    return subprocess.CompletedProcess(arguments, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-post-cleanup", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "post-cleanup", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if docker_args[:2] == ["container", "rm"]:
                    post_cleanup_state["removed"] = True
                return subprocess.CompletedProcess(arguments, 0, "", "")

            post_cleanup_client = DockerClient(runner=post_cleanup_daemon_runner)
            post_cleanup_command, _ = compatibility.docker_command_runner(docker_run=post_cleanup_client.run, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="post-cleanup")
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                post_cleanup_command(["migrate", "deploy"], None, root, 10)

    def test_docker_runner_reconciles_only_an_exact_stale_interruption(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "e" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            container_id = "f" * 64
            state = {"create": 0, "removed": False}

            def runner(args: list[str], *, timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                if args[:2] == ["container", "create"]:
                    state["create"] += 1
                    if state["create"] == 1:
                        return subprocess.CompletedProcess(args, 1, "", "name is already in use")
                    state["removed"] = False
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "ls", "-aq"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    if state["removed"]:
                        return subprocess.CompletedProcess(args, 1, "", "No such container")
                    return subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-reconcile", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "reconcile", "com.clashcookies.migration-purpose": "mutating"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "rm", "--force"]:
                    state["removed"] = True
                return subprocess.CompletedProcess(args, 0, "", "")

            command, _ = compatibility.docker_command_runner(docker_run=runner, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="reconcile")
            result = command(["migrate", "deploy"], None, root, 10)

            self.assertEqual(result.returncode, 0)
            self.assertEqual(state["create"], 2)
            self.assertTrue(state["removed"])

    def test_partial_interruption_is_classified_uncertain(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        env = tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8")
        try:
            env.write("DATABASE_URL=postgresql://postgres:password@db:5432/test\n")
            env.close()
            partial = [{"name": item["name"], "checksum": item["sha256"]} for item in inventory[:-1]]
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                compatibility.reconcile_migration_state(ROOT, Path(env.name), incumbent_inventory=inventory[:-2], candidate_inventory=inventory, expected_database_identity_sha256=compatibility.database_identity("postgresql://postgres:password@db:5432/test", server={"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000"}), inspector=lambda _script, _timeout: json.dumps({"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["checksum"], "pending": False} for item in partial]}))
        finally:
            Path(env.name).unlink(missing_ok=True)

    def test_inspection_surfaces_unfinished_prisma_history_for_safe_refusal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            inventory = compatibility.migration_inventory(ROOT)
            payload = lambda _script, _timeout: json.dumps({
                "meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)},
                "historyExists": True,
                "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory] + [{"name": "20261130120000_future_delta", "checksum": "a" * 64, "pending": True}],
            })
            with self.assertRaisesRegex(compatibility.MigrationCompatibilityError, "unfinished migration"):
                compatibility.inspect_database(ROOT, env_file, inspector=payload)
            state = compatibility.inspect_database(ROOT, env_file, inspector=payload, allow_unfinished=True)
            self.assertTrue(state.unfinished_history)
            self.assertEqual(len(state.applied), len(inventory))

    @unittest.skipUnless(os.environ.get("CC_REAL_MIGRATION_REHEARSAL") == "1", "mandatory Linux migration rehearsal")
    def test_real_existing_schema_baseline_and_repeated_deployment(self) -> None:
        runtime_root = Path(os.environ["CC_MIGRATION_RUNTIME_ROOT"])
        env_file = Path(os.environ["CC_MIGRATION_ENV_FILE"])
        network = os.environ["CC_RUNTIME_ARTIFACT_DOCKER_NETWORK"]
        image = os.environ["RUNTIME_ARTIFACT_IMAGE"]
        operation_id = "ci-existing-schema-baseline"

        docker = DockerClient()
        command_runner, inspector = compatibility.docker_command_runner(docker_run=docker.run, image=image, network=network, runtime_root=runtime_root, env_file=env_file, operation_id=operation_id)
        first = compatibility.execute_migrations(runtime_root, env_file, command_runner=command_runner, inspector=inspector)
        second = compatibility.execute_migrations(runtime_root, env_file, command_runner=command_runner, inspector=inspector)
        self.assertFalse(first["historical_prefix_bootstrapped"])
        self.assertFalse(second["historical_prefix_bootstrapped"])
        self.assertEqual(first["observed_history_count"], len(compatibility.migration_inventory(runtime_root)))
        self.assertEqual(second["observed_history_count"], first["observed_history_count"])

    @unittest.skipUnless(POSTGRES_REHEARSAL_AVAILABLE, "bounded disposable PostgreSQL rehearsal is Linux CI scoped")
    def test_actual_postgres_reproduces_then_repairs_historical_failure(self) -> None:
        initdb = POSTGRES_TOOLS["initdb"]
        pg_ctl = POSTGRES_TOOLS["pg_ctl"]
        createdb = POSTGRES_TOOLS["createdb"]
        psql = POSTGRES_TOOLS["psql"]
        port = 55470 + (uuid.uuid4().int % 100)
        with tempfile.TemporaryDirectory(prefix="clashcookies-migration-") as directory:
            root = Path(directory)
            data = root / "data"
            subprocess.run([initdb, "-D", str(data), "-A", "trust", "-U", "postgres", "--no-locale"], check=True, capture_output=True, text=True, timeout=30)
            subprocess.run(
                [pg_ctl, "-D", str(data), "-l", str(data / "startup.log"),
                 "-o", f"-h 127.0.0.1 -p {port} -c unix_socket_directories=", "-w", "start"],
                check=True, capture_output=True, text=True, timeout=30,
            )
            try:
                subprocess.run([createdb, "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", "cc_migration_compat"], check=True, capture_output=True, text=True, timeout=30)
                env = {"PGHOST": "127.0.0.1", "PGPORT": str(port), "PGUSER": "postgres", "PGDATABASE": "cc_migration_compat"}
                setup = f"""
CREATE TABLE "_prisma_migrations" (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, finished_at TIMESTAMP NULL, migration_name TEXT NOT NULL, rolled_back_at TIMESTAMP NULL, started_at TIMESTAMP NOT NULL);
CREATE TABLE "CurrentWar" ("id" SERIAL NOT NULL, "guildId" TEXT NOT NULL, "clanTag" TEXT NOT NULL, CONSTRAINT "WarEventLogSubscription_pkey" PRIMARY KEY ("id"));
INSERT INTO "_prisma_migrations" VALUES ('a','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_PREDECESSOR]}',now(),'{compatibility.HISTORICAL_PREDECESSOR}',NULL,now()),('b','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_RENAME]}',now(),'{compatibility.HISTORICAL_RENAME}',NULL,now());
"""
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=setup, env=env, check=True, capture_output=True, text=True, timeout=30)
                target = ROOT / "prisma/migrations/20260305010000_currentwar_clantag_pk/migration.sql"
                failed = subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-f", str(target)], env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(failed.returncode, 0)
                self.assertIn("CurrentWar_pkey", failed.stderr + failed.stdout)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=env, check=True, capture_output=True, text=True, timeout=30)
                corrected = subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-f", str(target)], env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(corrected.returncode, 0, corrected.stderr)
                verify = subprocess.run([psql, "-At", "-v", "ON_ERROR_STOP=1", "-c", 'SELECT conname, array_to_string(ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = ANY(c.conkey) ORDER BY array_position(c.conkey, attnum)), \',\') FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = \'CurrentWar\';'], env=env, check=True, capture_output=True, text=True, timeout=30)
                self.assertIn("CurrentWar_pkey|clanTag,guildId", verify.stdout)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-c", f"INSERT INTO \"_prisma_migrations\" VALUES ('c','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_PK_REPAIR]}',now(),'{compatibility.HISTORICAL_PK_REPAIR}',NULL,now());"], env=env, check=True, capture_output=True, text=True, timeout=30)
                repeated = subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(repeated.returncode, 0, repeated.stderr)

                renamed_db = "cc_migration_compat_renamed"
                subprocess.run([createdb, "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", renamed_db], check=True, capture_output=True, text=True, timeout=30)
                renamed_env = {**env, "PGDATABASE": renamed_db}
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=setup, env=renamed_env, check=True, capture_output=True, text=True, timeout=30)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-c", 'ALTER TABLE "CurrentWar" RENAME CONSTRAINT "WarEventLogSubscription_pkey" TO "CurrentWar_pkey";'], env=renamed_env, check=True, capture_output=True, text=True, timeout=30)
                renamed_preflight = subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=renamed_env, capture_output=True, text=True, timeout=30)
                self.assertEqual(renamed_preflight.returncode, 0, renamed_preflight.stderr)
                renamed_target = subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-f", str(target)], env=renamed_env, capture_output=True, text=True, timeout=30)
                self.assertEqual(renamed_target.returncode, 0, renamed_target.stderr)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-c", f"DELETE FROM \"_prisma_migrations\" WHERE migration_name = '{compatibility.HISTORICAL_PK_REPAIR}'; DROP TABLE \"CurrentWar\"; CREATE TABLE \"CurrentWar\" (\"id\" SERIAL NOT NULL, \"guildId\" TEXT NOT NULL, \"clanTag\" TEXT NOT NULL, CONSTRAINT \"CurrentWar_pkey\" PRIMARY KEY (\"clanTag\", \"guildId\"));"], env=renamed_env, check=True, capture_output=True, text=True, timeout=30)
                ambiguous = subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=renamed_env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(ambiguous.returncode, 0)
            finally:
                subprocess.run([pg_ctl, "-D", str(data), "-m", "fast", "-w", "stop"], check=False, capture_output=True, text=True, timeout=30)

    @unittest.skipUnless(POSTGRES_CATALOG_INSPECTION_AVAILABLE, "disposable PostgreSQL catalog inspection tooling is unavailable")
    def test_actual_postgres_catalog_inspection_returns_exact_raid_index_shape(self) -> None:
        initdb = POSTGRES_TOOLS["initdb"]
        pg_ctl = POSTGRES_TOOLS["pg_ctl"]
        createdb = POSTGRES_TOOLS["createdb"]
        psql = POSTGRES_TOOLS["psql"]
        port = 55570 + (uuid.uuid4().int % 100)
        with tempfile.TemporaryDirectory(prefix="clashcookies-raid-catalog-") as directory:
            root = Path(directory)
            data = root / "data"
            env_file = root / "runtime.env"
            subprocess.run([initdb, "-D", str(data), "-A", "trust", "-U", "postgres", "--no-locale"], check=True, capture_output=True, text=True, timeout=30)
            subprocess.run(
                [pg_ctl, "-D", str(data), "-l", str(data / "startup.log"),
                 "-o", f"-h 127.0.0.1 -p {port} -c unix_socket_directories=", "-w", "start"],
                check=True, capture_output=True, text=True, timeout=30,
            )
            try:
                database = "cc_raid_catalog"
                subprocess.run([createdb, "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", database], check=True, capture_output=True, text=True, timeout=30)
                setup = '''
CREATE TYPE "RaidIntelLayoutGrade" AS ENUM ('DEFAULT', 'CUSTOM_HARD', 'CUSTOM_MEDIUM', 'CUSTOM_EASY');
CREATE TABLE "RaidIntelDistrictLayoutMark" ("id" SERIAL NOT NULL, "guildId" TEXT NOT NULL, "sourceClanTag" VARCHAR(16) NOT NULL, "raidSeasonStartTime" TIMESTAMP(3) NOT NULL, "defenderTag" VARCHAR(16) NOT NULL, "districtName" TEXT NOT NULL, "districtHallLevel" INTEGER, "layoutGrade" "RaidIntelLayoutGrade" NOT NULL, "markedByDiscordUserId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "RaidIntelDistrictLayoutMark_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "RaidIntelLayoutMark_scope_key" ON "RaidIntelDistrictLayoutMark"("guildId", "sourceClanTag", "raidSeasonStartTime", "defenderTag", "districtName");
CREATE INDEX "RaidIntelLayoutMark_scope_idx" ON "RaidIntelDistrictLayoutMark"("guildId", "sourceClanTag", "raidSeasonStartTime");
CREATE INDEX "RaidIntelLayoutMark_defender_idx" ON "RaidIntelDistrictLayoutMark"("guildId", "defenderTag");
'''
                env = {"PGHOST": "127.0.0.1", "PGPORT": str(port), "PGUSER": "postgres", "PGDATABASE": database}
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=setup, env=env, check=True, capture_output=True, text=True, timeout=30)
                env_file.write_text(f"DATABASE_URL=postgresql://postgres@127.0.0.1:{port}/{database}?schema=public\n", encoding="utf-8")
                observed = compatibility.inspect_database(ROOT, env_file)
                self.assertIsNotNone(observed.compatibility)
                assert observed.compatibility is not None
                self.assertEqual(observed.compatibility["raid_catalog"]["columns"], compatibility.RAID_TABLE_COLUMNS)
                self.assertEqual(observed.compatibility["raid_catalog"]["indexes"], compatibility.RAID_INDEX_LAYOUTS["candidate"])
            finally:
                subprocess.run([pg_ctl, "-D", str(data), "-m", "fast", "-w", "stop"], check=False, capture_output=True, text=True, timeout=30)

    @unittest.skipUnless(os.environ.get("CC_REAL_MIGRATION_REHEARSAL") == "1" and os.environ.get("CC_RUNTIME_ARTIFACT_POSTGRES"), "mandatory Docker PostgreSQL migration rehearsal")
    def test_real_docker_historical_failure_and_rename_idempotence(self) -> None:
        """Reproduce the historical failure against the real CI PostgreSQL service."""
        postgres = os.environ["CC_RUNTIME_ARTIFACT_POSTGRES"]
        suffix = uuid.uuid4().hex[:12]
        databases = [f"cc_migration_review_{suffix}", f"cc_migration_renamed_{suffix}"]
        target = ROOT / "prisma/migrations/20260305010000_currentwar_clantag_pk/migration.sql"
        setup = f"""
CREATE TABLE "_prisma_migrations" (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, finished_at TIMESTAMP NULL, migration_name TEXT NOT NULL, rolled_back_at TIMESTAMP NULL, started_at TIMESTAMP NOT NULL);
CREATE TABLE "CurrentWar" ("id" SERIAL NOT NULL, "guildId" TEXT NOT NULL, "clanTag" TEXT NOT NULL, CONSTRAINT "WarEventLogSubscription_pkey" PRIMARY KEY ("id"));
INSERT INTO "_prisma_migrations" VALUES ('a','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_PREDECESSOR]}',now(),'{compatibility.HISTORICAL_PREDECESSOR}',NULL,now()),('b','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_RENAME]}',now(),'{compatibility.HISTORICAL_RENAME}',NULL,now());
"""

        def sql(database: str, statement: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(["docker", "exec", "-i", "-e", "PGPASSWORD=artifact-test-password", postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1"], input=statement, capture_output=True, text=True, check=False, timeout=30)

        try:
            for database in databases:
                created = subprocess.run(["docker", "exec", "-e", "PGPASSWORD=artifact-test-password", postgres, "createdb", "-h", "127.0.0.1", "-U", "postgres", database], capture_output=True, text=True, check=False, timeout=30)
                self.assertEqual(created.returncode, 0, created.stderr)
            first = databases[0]
            self.assertEqual(sql(first, setup).returncode, 0)
            failed = sql(first, target.read_text(encoding="utf-8"))
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("CurrentWar_pkey", failed.stderr + failed.stdout)
            repaired = sql(first, compatibility.compatibility_sql())
            self.assertEqual(repaired.returncode, 0, repaired.stderr)
            applied = sql(first, target.read_text(encoding="utf-8"))
            self.assertEqual(applied.returncode, 0, applied.stderr)
            self.assertEqual(sql(first, f"INSERT INTO \"_prisma_migrations\" VALUES ('c','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_PK_REPAIR]}',now(),'{compatibility.HISTORICAL_PK_REPAIR}',NULL,now());\n{compatibility.compatibility_sql()}").returncode, 0)

            renamed = databases[1]
            self.assertEqual(sql(renamed, setup).returncode, 0)
            self.assertEqual(sql(renamed, 'ALTER TABLE "CurrentWar" RENAME CONSTRAINT "WarEventLogSubscription_pkey" TO "CurrentWar_pkey";').returncode, 0)
            self.assertEqual(sql(renamed, compatibility.compatibility_sql()).returncode, 0)
            self.assertEqual(sql(renamed, target.read_text(encoding="utf-8")).returncode, 0)
            ambiguous = 'DELETE FROM "_prisma_migrations" WHERE migration_name = \'20260305010000_currentwar_clantag_pk\'; DROP TABLE "CurrentWar"; CREATE TABLE "CurrentWar" ("id" SERIAL NOT NULL, "guildId" TEXT NOT NULL, "clanTag" TEXT NOT NULL, CONSTRAINT "CurrentWar_pkey" PRIMARY KEY ("clanTag", "guildId"));'
            self.assertNotEqual(sql(renamed, ambiguous + "\n" + compatibility.compatibility_sql()).returncode, 0)
        finally:
            for database in databases:
                subprocess.run(["docker", "exec", postgres, "dropdb", "-U", "postgres", database], capture_output=True, text=True, check=False, timeout=30)


if __name__ == "__main__":
    unittest.main()
