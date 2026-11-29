from __future__ import annotations

import hashlib
import json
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

    def test_fresh_prefix_staging_and_ordinary_delta_use_actual_orchestration(self) -> None:
        inventory = compatibility.migration_inventory(ROOT)
        prefix = inventory[: [item["name"] for item in inventory].index(compatibility.HISTORICAL_PK_REPAIR)]
        image = "registry.example/clashcookies@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test?schema=public\n", encoding="utf-8")
            fresh_states = iter([
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": None, "application_object_count": 0}, "historyExists": False, "rows": []},
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(prefix)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in prefix]},
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory]},
            ])
            commands: list[tuple[list[str], str | None, Path]] = []
            def inspector(_script: str, _timeout: float) -> str:
                return json.dumps(next(fresh_states))
            def runner(args: list[str], input_text: str | None, schema_root: Path, _timeout: float) -> subprocess.CompletedProcess[str]:
                commands.append((args, input_text, schema_root))
                return subprocess.CompletedProcess(args, 0, "", "")
            result = compatibility.execute_migrations(ROOT, env_file, command_runner=runner, inspector=inspector)
            self.assertTrue(result["historical_prefix_bootstrapped"])
            self.assertEqual(result["observed_history_count"], len(inventory))
            self.assertEqual(commands[0][0][0:2], ["migrate", "deploy"])
            self.assertTrue(commands[0][2].is_absolute())
            self.assertIn("--stdin", commands[1][0])
            self.assertEqual(commands[1][1], compatibility.compatibility_sql())

            ordinary_states = iter([
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory) - 1}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory[:-1]]},
                {"meta": {"database": "test", "schema": "public", "server_address": "db", "server_port": 5432, "server_version": "170000", "history_table": "public._prisma_migrations", "application_object_count": len(inventory)}, "historyExists": True, "rows": [{"name": item["name"], "checksum": item["sha256"], "pending": False} for item in inventory]},
            ])
            ordinary_commands: list[tuple[list[str], str | None, Path]] = []
            ordinary_result = compatibility.execute_migrations(ROOT, env_file, command_runner=lambda args, input_text, schema_root, timeout: (ordinary_commands.append((args, input_text, schema_root)) or subprocess.CompletedProcess(args, 0, "", "")), inspector=lambda _script, _timeout: json.dumps(next(ordinary_states)))
            self.assertEqual(ordinary_result["compatibility"], None)
            self.assertEqual(len(ordinary_commands), 1)
            self.assertNotIn("db", ordinary_commands[0][0])

    def test_docker_runner_forwards_stdin_and_never_removes_collisions(self) -> None:
        image = "registry.example/clashcookies@sha256:" + "b" * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "runtime.env"
            env_file.write_text("DATABASE_URL=postgresql://postgres:password@db:5432/test\n", encoding="utf-8")
            calls: list[tuple[list[str], str | None]] = []
            container_id = "c" * 64
            removed = False
            def runner(args: list[str], _timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                nonlocal removed
                calls.append((args, input_text))
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    if removed:
                        return subprocess.CompletedProcess(args, 1, "", "not found")
                    return subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-test", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "test"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "rm", "--force"]:
                    removed = True
                return subprocess.CompletedProcess(args, 0, "", "")
            command, _ = compatibility.docker_command_runner(docker_run=runner, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="test")
            command(["db", "execute", "--stdin"], "SELECT 1", root, 10)
            start = next(item for item in calls if item[0][:3] == ["container", "start", "--attach"])
            self.assertEqual(start[1], "SELECT 1")
            self.assertIn("--pull=never", next(item for item in calls if item[0][:2] == ["container", "create"])[0])

            collision_calls: list[list[str]] = []
            def collision(args: list[str], _timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                collision_calls.append(args)
                return subprocess.CompletedProcess(args, 1, "", "name is already in use") if args[:2] == ["container", "create"] else subprocess.CompletedProcess(args, 0, "", "")
            collision_command, _ = compatibility.docker_command_runner(docker_run=collision, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="collision")
            collision_command(["migrate", "deploy"], None, root, 10)
            self.assertFalse(any(args[:2] == ["container", "rm"] for args in collision_calls))

            cleanup_state = {"removed": False}
            def cleanup_failure(args: list[str], _timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    return subprocess.CompletedProcess(args, 1, "", "not found") if cleanup_state["removed"] else subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-cleanup", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "cleanup"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "rm", "--force"]:
                    return subprocess.CompletedProcess(args, 1, "", "daemon unavailable")
                return subprocess.CompletedProcess(args, 0, "", "")
            cleanup_command, _ = compatibility.docker_command_runner(docker_run=cleanup_failure, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="cleanup")
            with self.assertRaises(compatibility.MigrationCompatibilityError):
                cleanup_command(["migrate", "deploy"], None, root, 10)

            interrupted_state = {"removed": False}
            def interrupted(args: list[str], _timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
                if args[:2] == ["container", "create"]:
                    return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
                if args[:3] == ["container", "inspect", "--format"]:
                    return subprocess.CompletedProcess(args, 1, "", "not found") if interrupted_state["removed"] else subprocess.CompletedProcess(args, 0, json.dumps({"Id": container_id, "Name": "/clashcookies-migration-interrupted", "Config": {"Image": image, "Labels": {"com.clashcookies.migration-operation": "interrupted"}}, "HostConfig": {"NetworkMode": "private-net"}}), "")
                if args[:3] == ["container", "start", "--attach"]:
                    raise subprocess.TimeoutExpired(args, 1)
                if args[:3] == ["container", "rm", "--force"]:
                    interrupted_state["removed"] = True
                return subprocess.CompletedProcess(args, 0, "", "")
            interrupted_command, _ = compatibility.docker_command_runner(docker_run=interrupted, image=image, network="private-net", runtime_root=root, env_file=env_file, operation_id="interrupted")
            with self.assertRaises(subprocess.TimeoutExpired):
                interrupted_command(["migrate", "deploy"], None, root, 10)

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
                verify = subprocess.run([psql, "-At", "-v", "ON_ERROR_STOP=1", "-c", 'SELECT conname, array_to_string(ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = ANY(c.conkey) ORDER BY array_position(c.conkey, attnum)), \'[,]\') FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = \'CurrentWar\';'], env=env, check=True, capture_output=True, text=True, timeout=30)
                self.assertIn("CurrentWar_pkey|clanTag,guildId", verify.stdout)
                subprocess.run([psql, "-v", "ON_ERROR_STOP=1", "-c", f"INSERT INTO \"_prisma_migrations\" VALUES ('c','{compatibility.HISTORICAL_CHECKSUMS[compatibility.HISTORICAL_PK_REPAIR]}',now(),'{compatibility.HISTORICAL_PK_REPAIR}',NULL,now());"], env=env, check=True, capture_output=True, text=True, timeout=30)
                repeated = subprocess.run([psql, "-v", "ON_ERROR_STOP=1"], input=compatibility.compatibility_sql(), env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(repeated.returncode, 0, repeated.stderr)
            finally:
                subprocess.run([pg_ctl, "-D", str(data), "-m", "fast", "-w", "stop"], check=False, capture_output=True, text=True, timeout=30)


if __name__ == "__main__":
    unittest.main()
