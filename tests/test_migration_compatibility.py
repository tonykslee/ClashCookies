from __future__ import annotations

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import uuid

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import migration_compatibility as compatibility


ROOT = Path(__file__).resolve().parents[1]
POSTGRES_TOOLS = {name: shutil.which(name) for name in ("initdb", "pg_ctl", "createdb", "psql")}
POSTGRES_REHEARSAL_AVAILABLE = os.name == "posix" and all(POSTGRES_TOOLS.values())
class MigrationCompatibilityContractTests(unittest.TestCase):
    def test_repair_is_narrow_and_does_not_edit_historical_files(self) -> None:
        migration = ROOT / "prisma/migrations/20260305010000_currentwar_clantag_pk/migration.sql"
        before = hashlib.sha256(migration.read_bytes()).hexdigest()
        sql = compatibility.compatibility_sql()
        self.assertIn("WarEventLogSubscription_pkey", sql)
        self.assertIn("CurrentWar_pkey", sql)
        self.assertIn("current_columns <> 3", sql)
        self.assertIn("applied_target", sql)
        self.assertEqual(before, hashlib.sha256(migration.read_bytes()).hexdigest())

    def test_history_and_candidate_guards_reject_unexpected_states(self) -> None:
        incumbent = [
            {"name": "20260226183000_add_war_event_log_subscription", "path": "prisma/migrations/a/migration.sql", "sha256": "a" * 64},
            {"name": "20260303170000_rename_war_tables", "path": "prisma/migrations/b/migration.sql", "sha256": "b" * 64},
        ]
        candidate = incumbent + [{"name": "20260305010000_currentwar_clantag_pk", "path": "prisma/migrations/c/migration.sql", "sha256": "c" * 64}]
        compatibility.validate_applied_history([{"name": incumbent[0]["name"], "checksum": "a" * 64}], incumbent)
        compatibility.validate_candidate_extends_incumbent(incumbent, candidate)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_applied_history([{"name": incumbent[0]["name"], "checksum": "0" * 64}], incumbent)
        with self.assertRaises(compatibility.MigrationCompatibilityError):
            compatibility.validate_candidate_extends_incumbent(incumbent, [{"name": incumbent[0]["name"], "path": incumbent[0]["path"], "sha256": "0" * 64}])

    @unittest.skipUnless(os.environ.get("CC_REAL_MIGRATION_REHEARSAL") == "1", "mandatory Linux migration rehearsal")
    def test_real_clean_chain_and_repeated_deployment(self) -> None:
        runtime_root = Path(os.environ["CC_MIGRATION_RUNTIME_ROOT"])
        env_file = Path(os.environ["CC_MIGRATION_ENV_FILE"])
        network = os.environ["CC_RUNTIME_ARTIFACT_DOCKER_NETWORK"]
        image = os.environ["RUNTIME_ARTIFACT_IMAGE"]
        operation_id = "ci-fresh-chain"

        def docker_run(arguments: list[str], timeout: float) -> subprocess.CompletedProcess[str]:
            return subprocess.run(["docker", *arguments], capture_output=True, text=True, timeout=timeout, check=False)

        command_runner, inspector = compatibility.docker_command_runner(docker_run=docker_run, image=image, network=network, runtime_root=runtime_root, env_file=env_file, operation_id=operation_id)
        first = compatibility.execute_migrations(runtime_root, env_file, command_runner=command_runner, inspector=inspector)
        second = compatibility.execute_migrations(runtime_root, env_file, command_runner=command_runner, inspector=inspector)
        self.assertTrue(first["historical_prefix_bootstrapped"])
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
            subprocess.run([pg_ctl, "-D", str(data), "-o", f"-p {port}", "-w", "start"], check=True, capture_output=True, text=True, timeout=30)
            try:
                subprocess.run([createdb, "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", "cc_migration_compat"], check=True, capture_output=True, text=True, timeout=30)
                env = {"PGHOST": "127.0.0.1", "PGPORT": str(port), "PGUSER": "postgres", "PGDATABASE": "cc_migration_compat"}
                setup = """
CREATE TABLE "_prisma_migrations" (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, finished_at TIMESTAMP NULL, migration_name TEXT NOT NULL, rolled_back_at TIMESTAMP NULL, started_at TIMESTAMP NOT NULL);
CREATE TABLE "CurrentWar" ("id" SERIAL NOT NULL, "guildId" TEXT NOT NULL, "clanTag" TEXT NOT NULL, CONSTRAINT "WarEventLogSubscription_pkey" PRIMARY KEY ("id"));
INSERT INTO "_prisma_migrations" VALUES ('a','historical-checksum',now(),'20260226183000_add_war_event_log_subscription',NULL,now()),('b','historical-checksum',now(),'20260303170000_rename_war_tables',NULL,now());
"""
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=setup, env=env, check=True, capture_output=True, text=True, timeout=30)
                target = ROOT / "prisma/migrations/20260305010000_currentwar_clantag_pk/migration.sql"
                failed = subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-f", str(target)], env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(failed.returncode, 0)
                self.assertIn("CurrentWar_pkey", failed.stderr + failed.stdout)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=env, check=True, capture_output=True, text=True, timeout=30)
                corrected = subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-f", str(target)], env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(corrected.returncode, 0, corrected.stderr)
                verify = subprocess.run([psql, "-At", "-v", "ON_ERROR_STOP=1", "-c", 'SELECT conname, array_to_string(ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = ANY(c.conkey) ORDER BY array_position(c.conkey, attnum)), \'[,]\') FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = \'CurrentWar\';'], env=env, check=True, capture_output=True, text=True, timeout=30)
                self.assertIn("CurrentWar_pkey|clanTag,guildId", verify.stdout)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-c", "INSERT INTO \"_prisma_migrations\" VALUES ('c','historical-checksum',now(),'20260305010000_currentwar_clantag_pk',NULL,now());"], env=env, check=True, capture_output=True, text=True, timeout=30)
                repeated = subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(repeated.returncode, 0, repeated.stderr)
            finally:
                subprocess.run([pg_ctl, "-D", str(data), "-m", "fast", "-w", "stop"], check=False, capture_output=True, text=True, timeout=30)


if __name__ == "__main__":
    unittest.main()
