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
