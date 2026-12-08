"""Real Linux/Docker host transition (#2273); Linux CI is authoritative.

Source and target are synthetic but distinct: different machine identity,
different PostgreSQL 17 servers, and a recreated legacy custody anchor.  The
custody tree is archived and restored at the same absolute paths.  Release
activation, restart and rollback use the production wrapper unchanged, and the
transition steps use the operator CLI.  As in the activation integration suite,
only the GitHub attestation verifier and the candidate's health dependencies
are test seams.
"""

from __future__ import annotations

import contextlib
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit, urlunsplit


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

_HARNESS_SPEC = importlib.util.spec_from_file_location("host_transition_activation_harness", ROOT / "tests" / "test_durable_activation_transaction_integration.py")
assert _HARNESS_SPEC and _HARNESS_SPEC.loader
harness = importlib.util.module_from_spec(_HARNESS_SPEC)
sys.modules[_HARNESS_SPEC.name] = harness
_HARNESS_SPEC.loader.exec_module(harness)

import durable_artifact_retention as retention  # noqa: E402
import host_transition  # noqa: E402
import production_wrapper_immutable_runtime as production_wrapper  # noqa: E402
import runtime_artifact_provenance as provenance  # noqa: E402
import immutable_runtime_lifecycle as lifecycle  # noqa: E402


RECONCILIATION_SQL = ROOT / "ops" / "deploy" / "host-transition-reconciliation.sql"


def _docker(*arguments: str, check: bool = True, input_bytes: bytes | None = None) -> subprocess.CompletedProcess[bytes]:
    result = subprocess.run(["docker", *arguments], capture_output=True, input=input_bytes, timeout=180, check=False)
    if check and result.returncode != 0:
        raise AssertionError(f"docker {arguments[:3]} failed: {result.stderr.decode(errors='replace')[:400]}")
    return result


@unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RECEIVER") == "1" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux host transition integration")
class HostTransitionIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.helpers = harness.DurableActivationIntegrationTests()
        self.addCleanup(self.helpers.doCleanups)
        environment = patch.dict(os.environ, {})
        environment.start()
        self.addCleanup(environment.stop)
        self.token = secrets.token_hex(6)

    # -- synthetic hosts -----------------------------------------------------

    def _custody_anchor(self, name: str, image_ref: str) -> str:
        created = _docker("container", "create", "--name", name, image_ref, "true").stdout.decode().strip()
        self.addCleanup(_docker, "rm", "-f", created, check=False)
        return created

    def _use_strict_legacy_anchor(self, fixture: dict) -> None:
        """Replace the harness's placeholder with production's exact custody shape."""
        image_ref = f"clashcookies-legacy-custody-test:{self.token}"
        _docker("image", "tag", fixture["identity"].image, image_ref)
        self.addCleanup(_docker, "image", "rm", image_ref, check=False)
        name = f"clashcookies-legacy-custody-{self.token}"
        anchor = self._custody_anchor(name, image_ref)
        path = Path(fixture["publication"]) / retention.LEGACY_BASELINE_METADATA_FILENAME
        record = json.loads(path.read_text(encoding="utf-8"))
        _docker("rm", "-f", record["identity"]["image_observation"]["protected_container_id"])
        record["identity"]["image_observation"].update({"protected_image_ref": image_ref, "protected_container_id": anchor, "protected_container_name": name})
        path.write_bytes(provenance._canonical_json(record) + b"\n")
        fixture["legacy_identity"] = record["identity"]

    def _target_database(self, source_url: str) -> tuple[str, str]:
        parsed = urlsplit(source_url)
        name = f"cc-transition-target-pg-{self.token}"
        _docker("run", "-d", "--name", name, "--network", os.environ["CC_RUNTIME_ARTIFACT_DOCKER_NETWORK"], "-e", f"POSTGRES_PASSWORD={parsed.password}", "-e", f"POSTGRES_DB={parsed.path.lstrip('/')}", "postgres:17-alpine")
        self.addCleanup(_docker, "rm", "-f", name, check=False)
        deadline = time.monotonic() + 90
        while _docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", parsed.username, check=False).returncode != 0:
            self.assertLess(time.monotonic(), deadline, "target PostgreSQL did not become ready")
            time.sleep(1)
        netloc = f"{parsed.username}:{parsed.password}@{name}:{parsed.port or 5432}"
        return name, urlunsplit((parsed.scheme, netloc, parsed.path, parsed.query, parsed.fragment))

    def _psql(self, container: str, database: str, script: bytes) -> bytes:
        return _docker("exec", "-i", container, "psql", "-X", "-q", "-At", "-h", "127.0.0.1", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", input_bytes=script).stdout

    def _seed_privileges(self, container: str, database: str) -> str:
        """A role, a column grant and a row, so parity covers more than defaults."""
        role = f"cc_transition_{self.token}"
        table = f"public.cc_transition_probe_{self.token}"
        self._psql(container, database, f"CREATE ROLE {role} NOLOGIN; CREATE TABLE {table} (id serial PRIMARY KEY, kind text CHECK (kind IN ('a', 'b'))); INSERT INTO {table} (kind) VALUES ('a'), ('b'); GRANT SELECT (kind) ON {table} TO {role}; GRANT INSERT ON {table} TO {role};".encode())
        self.addCleanup(self._psql, container, database, f"DROP TABLE IF EXISTS {table}; DROP OWNED BY {role}; DROP ROLE {role};".encode())
        return role

    def _copy_database(self, source: str, target: str, database: str) -> bytes:
        """Global roles first, then a custom-format dump keeping owners and grants."""
        roles = _docker("exec", source, "pg_dumpall", "-h", "127.0.0.1", "-U", "postgres", "--roles-only", "--no-role-passwords").stdout
        # The bootstrap role already exists on the target; parity is checked below.
        _docker("exec", "-i", target, "psql", "-X", "-q", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", input_bytes=roles)
        dump = _docker("exec", source, "pg_dump", "-h", "127.0.0.1", "-U", "postgres", "-Fc", database).stdout
        _docker("exec", "-i", target, "pg_restore", "-h", "127.0.0.1", "-U", "postgres", "-d", database, "--exit-on-error", "--single-transaction", input_bytes=dump)
        return dump

    def _reopen(self, fixture: dict) -> None:
        for key in ("activation_journal", "delivery_journal"):
            fixture[key] = provenance.AuthorizationReplayJournal(fixture[key].root, repository_root=fixture["checkout"])

    def _restore(self, fixture: dict, archive: Path) -> None:
        root = Path(fixture["root"])
        subprocess.run(["chmod", "-R", "u+w", str(root)], check=True)
        subprocess.run(["rm", "-rf", str(root)], check=True)
        root.mkdir(mode=0o700)
        subprocess.run(["tar", "-C", str(root), "-xpf", str(archive)], check=True)
        self._reopen(fixture)

    def _archive(self, fixture: dict, archive: Path) -> None:
        subprocess.run(["tar", "-C", str(fixture["root"]), "-cpf", str(archive), "."], check=True)

    # -- operator surface ----------------------------------------------------

    def _receiver_environment(self, fixture: dict, port: int) -> dict[str, str]:
        trusted = Path(fixture["trusted_root"])
        return {
            "GH_ATTESTATION_CLI": str(fixture["gh_wrapper"]),
            "CC_SYNTHETIC_VERIFIER_OUTPUT": str(fixture["verifier_output"]),
            "DEPLOY_LOCK_FILE": str(fixture["deployment_lock"]),
            "DEPLOY_RUNTIME_ENV_FILE": str(fixture["runtime_env"]),
            "CC_RECEIVER_AUTHORIZATION_POLICY": str(fixture["policy_path"]),
            "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": str(fixture["activation_journal"].root),
            "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": str(fixture["publication"]),
            "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": str(fixture["prepared"]),
            "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": str(fixture["checkout"]),
            "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": str(trusted),
            "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": hashlib.sha256(trusted.read_bytes()).hexdigest()[:16],
            "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": str(fixture["lifecycle_container_name"]),
            "CC_IMMUTABLE_RUNTIME_NETWORK": str(fixture["lifecycle_network"]),
            "CC_IMMUTABLE_RUNTIME_HOST_PORT": str(port),
        }

    def _target_cli(self, fixture: dict, port: int, *arguments: str, refused: str | None = None) -> dict:
        """Run the operator CLI as the target: this runner's real machine identity."""
        result = subprocess.run([sys.executable, str(ROOT / "scripts" / "host_transition.py"), *arguments], cwd=ROOT, env={**os.environ, **self._receiver_environment(fixture, port)}, capture_output=True, text=True, timeout=420, check=False)
        if refused is not None:
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn(refused, result.stderr)
            return {}
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        return json.loads(result.stdout)

    def _source_cli(self, fixture: dict, port: int, source_machine: Path, *arguments: str) -> dict:
        """Run the same CLI as the synthetic source machine."""
        output = io.StringIO()
        with patch.dict(os.environ, self._receiver_environment(fixture, port)), patch.object(retention, "HOST_IDENTITY_PATH", source_machine), contextlib.redirect_stdout(output):
            self.assertEqual(host_transition.main(list(arguments)), 0)
        return json.loads(output.getvalue().strip().splitlines()[-1])

    def _wrapper(self, fixture: dict, *, mode: str, operation_id: str, retry_key: str, port: int, envelope: dict | None = None, refused: bool = False) -> None:
        result = self.helpers._run_production_wrapper(fixture, mode=mode, operation_id=operation_id, retry_key=retry_key, port=port, envelope=envelope)
        diagnostic = harness._sanitized_wrapper_diagnostic(result.stdout, result.stderr)
        if refused:
            self.assertNotEqual(result.returncode, 0, diagnostic)
        else:
            self.assertEqual(result.returncode, 0, diagnostic)

    def _operational_plan(self, fixture: dict) -> dict:
        tx = self.helpers._transaction(fixture)
        return production_wrapper._migration_plan(tx, fixture["identity_digest"], fixture["metadata_digest"], env_file=Path(fixture["runtime_env"]), docker=lifecycle.DockerClient(), network=str(fixture["lifecycle_network"]))

    # -- the transition ------------------------------------------------------

    def test_real_host_transition_restart_rollback_and_next_release(self) -> None:
        source_url = os.environ["CC_PREPARED_CANDIDATE_DATABASE_URL"]
        database = urlsplit(source_url).path.lstrip("/")
        source_postgres = os.environ["CC_RUNTIME_ARTIFACT_POSTGRES"]
        with TemporaryDirectory() as directory_name:
            directory = Path(directory_name)
            fixture = self.helpers._fixture(directory / "host")
            self._use_strict_legacy_anchor(fixture)
            second_source = self.helpers._fixture(directory / "second", candidate_nonce="transition-second", legacy_baseline=fixture)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            runtime_name = str(fixture["lifecycle_container_name"])
            self.addCleanup(_docker, "rm", "-f", runtime_name, check=False)
            source_machine = directory / "source-machine-id"
            source_machine.write_text(f"synthetic-source-{self.token}\n", encoding="utf-8")

            # Ordinary first activation on the source.
            operation_id = "transition-source-release"
            retry_key = "transition-source-forward"
            state = self.helpers._transaction(fixture).store.load()
            fixture.update({"forward_retry_key": retry_key, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            plan = self._operational_plan(fixture)
            forward, _ = self.helpers._activation_authorization(fixture, operation_id, retry_key, state["pointer_generation"], retention.LEGACY_BASELINE_ID, None, "activation-forward", execution_mode="operational", migration=plan)
            self._wrapper(fixture, mode="activate", operation_id=operation_id, retry_key=retry_key, port=port, envelope=forward)
            store = self.helpers._transaction(fixture).store
            activated = store.load()
            source_pointer = activated["pointer_generation"]
            source_evidence = activated["activation_operations"][operation_id]["observations"]["candidate-health-verified"]["evidence"]

            # Fencing requires the writer to be stopped.
            with self.assertRaisesRegex(RuntimeError, "still running"):
                self._source_cli(fixture, port, source_machine, "fence")
            _docker("stop", runtime_name)
            self._source_cli(fixture, port, source_machine, "fence")
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port, refused=True)

            # Pre-write return: retiring a target copy releases nothing.  Only the
            # runbook's owner recovery moves the source fence aside.
            fenced_archive = directory / "fenced.tar"
            self._archive(fixture, fenced_archive)
            _docker("rm", runtime_name)  # the target copy has no source containers
            self.assertFalse(self._target_cli(fixture, port, "abort")["releases_source"])
            self._restore(fixture, fenced_archive)
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port, refused=True)
            fence_path = Path(fixture["publication"]) / retention.HOST_FENCE_FILENAME
            fence_path.rename(fence_path.with_name("host-fence.released-owner-recovery.json"))
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
            _docker("stop", runtime_name)
            self._source_cli(fixture, port, source_machine, "fence")

            # Final backup, transfer and restore onto a distinct PostgreSQL 17 server.
            snapshot_started = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            self._seed_privileges(source_postgres, database)
            target_postgres, target_url = self._target_database(source_url)
            dump = self._copy_database(source_postgres, target_postgres, database)
            restored_at = datetime.now(timezone.utc)
            sql = RECONCILIATION_SQL.read_bytes()
            source_reconciliation = directory / "source-reconciliation.txt"
            target_reconciliation = directory / "target-reconciliation.txt"
            source_reconciliation.write_bytes(self._psql(source_postgres, database, sql))
            target_reconciliation.write_bytes(self._psql(target_postgres, database, sql))
            self.assertEqual(source_reconciliation.read_bytes(), target_reconciliation.read_bytes())
            # Real PostgreSQL 17: a lost grant and a changed row are both visible.
            probe_table = f"public.cc_transition_probe_{self.token}"
            for change, undo in (
                (f"REVOKE INSERT ON {probe_table} FROM cc_transition_{self.token};", f"GRANT INSERT ON {probe_table} TO cc_transition_{self.token};"),
                (f"UPDATE {probe_table} SET kind = 'b' WHERE id = 1;", f"UPDATE {probe_table} SET kind = 'a' WHERE id = 1;"),
            ):
                self._psql(target_postgres, database, change.encode())
                self.assertNotEqual(self._psql(target_postgres, database, sql), source_reconciliation.read_bytes())
                self._psql(target_postgres, database, undo.encode())
                self.assertEqual(self._psql(target_postgres, database, sql), source_reconciliation.read_bytes())
            digest = hashlib.sha256(dump).hexdigest()
            stamp = restored_at.strftime("%Y-%m-%dT%H:%M:%SZ")
            backup = directory / "backup-receipt.json"
            backup.write_text(json.dumps({
                "contract": host_transition.BACKUP_CONTRACT, "version": 1, "snapshot_started_at": snapshot_started,
                "object": {"bucket": "synthetic", "key": "daily/final.dump.age", "version_id": self.token, "bytes": len(dump), "sha256": digest, "retention_mode": "GOVERNANCE", "retain_until": (restored_at + timedelta(days=15)).strftime("%Y-%m-%dT%H:%M:%SZ")},
                "retrieval": {"bytes": len(dump), "sha256": digest, "retrieved_at": stamp},
                "restore": {"archive_sha256": digest, "target_host_sha256": retention.current_host_identity(), "pg_restore_exit_status": 0, "completed_at": stamp, "reconciliation_sha256": hashlib.sha256(target_reconciliation.read_bytes()).hexdigest()},
            }), encoding="utf-8")

            # Transfer: same absolute paths, no source containers, new anchor.
            observation = fixture["legacy_identity"]["image_observation"]
            transfer = directory / "transfer.tar"
            self._archive(fixture, transfer)
            source_copy = directory / "source-copy"
            source_copy.mkdir(mode=0o700)
            subprocess.run(["tar", "-C", str(source_copy), "-xpf", str(transfer)], check=True)
            _docker("rm", "-f", runtime_name)
            _docker("rm", "-f", observation["protected_container_id"])
            target_anchor = self._custody_anchor(observation["protected_container_name"], observation["protected_image_ref"])
            self.assertNotEqual(target_anchor, observation["protected_container_id"])
            self._restore(fixture, transfer)
            Path(fixture["runtime_env"]).write_text(f"DATABASE_URL={target_url}\n", encoding="utf-8")
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port, refused=True)

            evidence_arguments = ("--backup-receipt", str(backup), "--source-reconciliation", str(source_reconciliation), "--target-reconciliation", str(target_reconciliation))
            record_path = directory / "authority.json"
            record = self._target_cli(fixture, port, "plan", "--transition-id", f"ci-{self.token}", "--tooling-revision", "0" * 40, "--record-out", str(record_path), *evidence_arguments)
            self.assertNotEqual(record["source"]["host_sha256"], record["target"]["host_sha256"])
            self.assertNotEqual(record["source"]["database_identity_sha256"], record["target"]["database_identity_sha256"])
            self.assertEqual(record["release"]["identity_sha256"], fixture["identity_digest"])
            signature = directory / "authority.sig"
            subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(Path(fixture["custody"]) / "integration-key-private.pem"), "-in", str(record_path), "-out", str(signature)], check=True, capture_output=True)
            adopt = ("adopt", "--record", str(record_path), "--signature", str(signature), *evidence_arguments)
            self.assertEqual(self._target_cli(fixture, port, *adopt)["phase"], "adopted")
            self.assertEqual(self._target_cli(fixture, port, *adopt)["phase"], "adopted")
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port, refused=True)

            # A real interrupted first start: the port is occupied.
            with socket.socket() as occupied:
                occupied.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                occupied.bind(("127.0.0.1", port))
                occupied.listen()
                self._target_cli(fixture, port, "activate", refused="host transition refused")
            self.assertEqual(self._target_cli(fixture, port, "status")["phase"], "writes-possible")
            self._target_cli(fixture, port, "abort", refused="writes may have occurred")
            self.assertEqual(self._target_cli(fixture, port, "activate")["phase"], "committed")

            store = self.helpers._transaction(fixture).store
            committed = store.load()
            operation = committed["activation_operations"][operation_id]
            self.assertEqual(committed["pointer_generation"], source_pointer)
            self.assertEqual(committed["active_release"], fixture["identity_digest"])
            self.assertEqual(operation["migration"]["database_identity_sha256"], record["source"]["database_identity_sha256"])
            history = [item["evidence"]["container_id"] for item in operation["observation_history"]["candidate-health-verified"]]
            self.assertIn(source_evidence["container_id"], history)
            self.assertNotEqual(operation["observations"]["candidate-health-verified"]["evidence"]["container_id"], source_evidence["container_id"])
            self.assertEqual(fixture["activation_journal"].inspect(forward, fixture["identity"], fixture["allowlist"], fixture["trust"], operation="activation-forward", allow_consumed=True)["state"], "consumed")
            with self.assertRaisesRegex(RuntimeError, "fenced"):
                retention.RetentionStore(source_copy / "publication", repository_root=source_copy / "checkout").assert_host_operations_permitted()

            # Ordinary target restart, then the next ordinary release and its rollback.
            self._wrapper(fixture, mode="restart", operation_id=operation_id, retry_key=retry_key, port=port)
            second = self.helpers._import_candidate_into_store(fixture, second_source)
            second.update({"runtime_env": fixture["runtime_env"], "lifecycle_container_name": runtime_name, "lifecycle_network": fixture["lifecycle_network"]})
            second_operation = "transition-next-release"
            second_retry = "transition-next-forward"
            state = self.helpers._transaction(second).store.load()
            second.update({"forward_retry_key": second_retry, "incumbent_release": state["active_release"], "previous_known_good_release": state["previous_known_good_release"]})
            second_plan = self._operational_plan(second)
            self.assertEqual(second_plan["database_identity_sha256"], record["target"]["database_identity_sha256"])
            second_forward, _ = self.helpers._activation_authorization(second, second_operation, second_retry, state["pointer_generation"], state["active_release"], None, "activation-forward", execution_mode="operational", migration=second_plan)
            self._wrapper(second, mode="activate", operation_id=second_operation, retry_key=second_retry, port=port, envelope=second_forward)
            state = self.helpers._transaction(second).store.load()
            self.assertEqual(state["pointer_generation"], source_pointer + 1)
            activated_second = state["activation_operations"][second_operation]
            second.update({"incumbent_release": activated_second["incumbent_release"], "previous_known_good_release": activated_second["previous_known_good_release"]})
            recovery_retry = "transition-next-recovery"
            recovery, _ = self.helpers._activation_authorization(second, second_operation, recovery_retry, state["pointer_generation"], activated_second["rollback_target"], "post-activation", "activation-recovery", execution_mode="operational", migration=second_plan)
            self._wrapper(second, mode="rollback", operation_id=second_operation, retry_key=recovery_retry, port=port, envelope=recovery)
            final = self.helpers._transaction(second).store.load()
            self.assertEqual(final["active_release"], fixture["identity_digest"])
            self.assertEqual(final["pointer_generation"], source_pointer + 2)


if __name__ == "__main__":
    unittest.main()
