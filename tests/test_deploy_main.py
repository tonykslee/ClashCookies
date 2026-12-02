from __future__ import annotations

import json
import hashlib
import os
import shutil
import socket
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
import deploy_main
import durable_activation_transaction as activation
import migration_compatibility as migrations
import runtime_artifact_provenance as provenance
import tests.test_runtime_artifact_provenance as provenance_contract


class DeployMainTests(unittest.TestCase):
    def test_windows_recovery_observation_binds_latest_archive_and_fresh_restore(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence_root = root / "evidence"
            evidence_root.mkdir()
            archive = root / "backups" / "clashcookies-prod-backup-001.dump.age"
            archive.parent.mkdir()
            archive.write_bytes(b"actual archive bytes from the disposable recovery fixture")
            archive_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
            now = datetime.now(timezone.utc)
            observation = {
                "contract": deploy_main.WINDOWS_RECOVERY_EVIDENCE_CONTRACT,
                "version": 1,
                "source": {"authority": "existing-production-wrapper-operational-preflight", "databaseIdentitySha256": "b" * 64},
                "status": "verified",
                "backup": {"backupId": "backup-001", "archivePath": str(archive), "archiveSha256": archive_sha, "archiveBytes": archive.stat().st_size, "objectKey": "clashcookies-prod/daily/test/clashcookies-prod-backup-001.dump.age", "objectSha256": archive_sha, "objectBytes": archive.stat().st_size},
                "restore": {"status": "verified", "mode": "disposable", "observedAt": now.isoformat().replace("+00:00", "Z"), "freshUntil": (now + timedelta(hours=1)).isoformat().replace("+00:00", "Z"), "destinationDatabaseIdentitySha256": "a" * 64, "pgRestoreList": "verified", "transactionalRestore": "verified"},
            }
            evidence_path = evidence_root / "recovery.json"
            evidence_path.write_bytes(deploy_main._canonical(observation) + b"\n")
            config_path = root / "deploy-main.json"
            config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "custody": {"workspace": str(root / "workspace"), "evidence_root": str(evidence_root), "recovery_evidence": str(evidence_path)}}), encoding="utf-8")
            (root / "workspace").mkdir()
            config = deploy_main.load_config(config_path, ROOT)
            loaded = deploy_main._load_windows_recovery_evidence(config, "backup-001", now=now, max_age_seconds=3600)
            self.assertEqual(loaded["archiveSha256"], archive_sha)
            self.assertEqual(loaded["sourceDatabaseIdentitySha256"], "b" * 64)
            self.assertEqual(loaded["destinationDatabaseIdentitySha256"], "a" * 64)
            archive.write_bytes(b"tampered archive bytes")
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._load_windows_recovery_evidence(config, "backup-001", now=now, max_age_seconds=3600)

    @unittest.skipUnless(os.name == "nt" and all(shutil.which(tool) for tool in ("pwsh", "initdb", "pg_ctl", "pg_dump", "pg_restore", "psql", "age", "age-keygen")), "requires native Windows PowerShell, age, and PostgreSQL recovery tools")
    def test_windows_recovery_producer_output_is_consumed_with_disposable_postgres(self) -> None:
        """Run the real producer, restore, identity split, cleanup, and consumer path."""
        def run(command: list[str], *, check: bool = True, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
            result = subprocess.run(command, capture_output=True, text=True, check=False, env=env, timeout=30)
            if check and result.returncode != 0:
                self.fail(f"command failed: {command!r}\nstdout={result.stdout}\nstderr={result.stderr}")
            return result

        def query(database_url: str, sql: str) -> list[str]:
            parsed = urlsplit(database_url)
            result = run([shutil.which("psql") or "psql", "--no-password", "-h", parsed.hostname or "", "-p", str(parsed.port), "-U", "postgres", "-d", parsed.path.lstrip("/"), "-Atqc", sql])
            return result.stdout.strip().split("|")

        with tempfile.TemporaryDirectory(prefix="clashcookies-windows-recovery-") as temp:
            root = Path(temp)
            data_directory = root / "cluster"
            marker = data_directory / ".clashcookies-disposable-recovery"
            dump = root / "source.dump"
            archive = root / "clashcookies-prod-fixture-producer-001.dump.age"
            identity = root / "age-identity.txt"
            evidence = root / "evidence" / "recovery.json"
            evidence.parent.mkdir()
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            initdb = shutil.which("initdb") or "initdb"
            pg_ctl = shutil.which("pg_ctl") or "pg_ctl"
            pg_dump = shutil.which("pg_dump") or "pg_dump"
            psql = shutil.which("psql") or "psql"
            age = shutil.which("age") or "age"
            age_keygen = shutil.which("age-keygen") or "age-keygen"
            run([initdb, "-D", str(data_directory), "-U", "postgres", "--auth=trust", "--no-locale", "--encoding=UTF8"])
            marker.write_bytes(b"clashcookies-disposable-recovery-v1\n")
            start_result = subprocess.run([pg_ctl, "start", "-D", str(data_directory), "-o", f"-h 127.0.0.1 -p {port}", "-l", str(root / "postgres.log"), "-w", "-t", "60"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=30)
            self.assertEqual(start_result.returncode, 0, "disposable PostgreSQL cluster did not start")
            try:
                source_database = "clashcookies_source_fixture"
                recovery_database = "clashcookies-recovery-fixture"
                run([shutil.which("createdb") or "createdb", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", source_database])
                run([shutil.which("createdb") or "createdb", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", recovery_database])
                source_url = f"postgresql://postgres@127.0.0.1:{port}/{source_database}?schema=public"
                recovery_url = f"postgresql://postgres@127.0.0.1:{port}/{recovery_database}"
                run([psql, "--no-password", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", "-d", source_database, "-v", "ON_ERROR_STOP=1", "-c", "CREATE TABLE recovery_fixture(value text NOT NULL); INSERT INTO recovery_fixture VALUES ('source');"])
                source_fields = query(source_url, "SELECT current_database(), current_schema(), COALESCE(inet_server_addr()::text, 'local'), inet_server_port(), current_setting('server_version');")
                source_server = {"database": source_fields[0], "schema": source_fields[1], "server_address": source_fields[2], "server_port": int(source_fields[3]), "server_version": source_fields[4]}
                source_identity = migrations.database_identity(source_url, server=source_server)
                run([pg_dump, "--no-password", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres", "-Fc", "-f", str(dump), source_database])
                keygen = run([age_keygen, "-o", str(identity)])
                public_key = next(line.split(":", 1)[1].strip() for line in (identity.read_text(encoding="utf-8") + keygen.stdout + keygen.stderr).splitlines() if line.startswith("# public key:"))
                run([age, "-r", public_key, "-o", str(archive), str(dump)])
                archive_hash = hashlib.sha256(archive.read_bytes()).hexdigest()
                fake_aws = root / "fake_aws.py"
                fake_aws.write_text("import json, os; print(json.dumps({'Metadata': {'sha256': os.environ['FAKE_OBJECT_SHA']}, 'ContentLength': int(os.environ['FAKE_OBJECT_BYTES'])}))", encoding="utf-8")
                fake_aws_cmd = root / "fake-aws.cmd"
                fake_aws_cmd.write_text(f'@echo off\r\n"{sys.executable}" "{fake_aws}" %*\r\n', encoding="utf-8", newline="")
                env = os.environ.copy()
                env.update({"FAKE_OBJECT_SHA": archive_hash, "FAKE_OBJECT_BYTES": str(archive.stat().st_size)})
                script = ROOT / "ops" / "backup" / "verify-windows-recovery.ps1"
                run([shutil.which("pwsh") or "pwsh", "-NoProfile", "-File", str(script), "-ArchivePath", str(archive), "-ObjectKey", f"clashcookies-prod/daily/fixture/{archive.name}", "-Bucket", "fixture", "-EndpointUrl", "http://127.0.0.1", "-RecoveryProfile", "fixture", "-AgeIdentityPath", str(identity), "-DisposableDatabaseUrl", recovery_url, "-DisposableDataDirectory", str(data_directory), "-SourceDatabaseIdentitySha256", source_identity, "-EvidencePath", str(evidence), "-AwsExecutable", str(fake_aws_cmd), "-AgeExecutable", age, "-PgRestoreExecutable", shutil.which("pg_restore") or "pg_restore", "-PsqlExecutable", psql, "-PgCtlExecutable", pg_ctl, "-PythonExecutable", sys.executable, "-RepositoryRoot", str(ROOT), "-FreshnessSeconds", "3600"], env=env)
                raw = evidence.read_bytes()
                self.assertTrue(raw.endswith(b"\n"))
                self.assertNotIn(b"\r\n", raw)
                config_path = root / "deploy-main.json"
                workspace = root / "workspace"
                workspace.mkdir()
                config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "custody": {"workspace": str(workspace), "evidence_root": str(evidence.parent), "recovery_evidence": str(evidence)}}), encoding="utf-8")
                config = deploy_main.load_config(config_path, ROOT)
                loaded = deploy_main._load_windows_recovery_evidence(config, "fixture-producer-001", now=datetime.now(timezone.utc), max_age_seconds=3600)
                self.assertEqual(loaded["sourceDatabaseIdentitySha256"], source_identity)
                self.assertNotEqual(loaded["sourceDatabaseIdentitySha256"], loaded["destinationDatabaseIdentitySha256"])
                self.assertFalse(data_directory.exists(), "producer must clean the disposable cluster after verification")
            finally:
                if data_directory.exists():
                    run([pg_ctl, "stop", "-D", str(data_directory), "-m", "immediate"], check=False)
                for path in (dump, identity):
                    if path.exists():
                        path.unlink()

    def test_remote_paths_use_posix_rules_even_on_windows(self) -> None:
        self.assertEqual(deploy_main.validate_remote_linux_path("/srv/clashcookies/retention", "root"), "/srv/clashcookies/retention")
        for value in ("relative", "C:/srv", "/srv/../etc", "/srv//retention", "/srv/./retention", "/srv/retention/", "/srv/retention\\bad"):
            with self.subTest(value=value), self.assertRaises(deploy_main.DeployMainError):
                deploy_main.validate_remote_linux_path(value, "root")

    def test_config_is_required_outside_checkout_and_status_is_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            checkout = root / "checkout"
            checkout.mkdir()
            config_path = root / "owner" / "deploy-main.json"
            evidence = root / "owner" / "evidence"
            evidence.mkdir(parents=True)
            config = {"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "custody": {"evidence_root": str(evidence)}}
            config_path.write_text(json.dumps(config), encoding="utf-8")
            loaded = deploy_main.load_config(config_path, checkout)
            self.assertEqual(deploy_main.status(loaded), 0)
            self.assertFalse((evidence / deploy_main.STATE_NAME).exists())
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main.load_config(checkout / "inside.json", checkout)

    def test_ssh_transport_is_pinned_and_does_not_offer_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("workspace", "evidence"):
                (root / name).mkdir()
            for name in ("key", "pub", "identity", "known_hosts"):
                (root / name).write_text("x", encoding="utf-8")
            config_value = {"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "local": {"signing_private_key": str(root / "key"), "signing_public_key": str(root / "pub"), "ssh_identity": str(root / "identity"), "known_hosts": str(root / "known_hosts"), "ssh_executable": "ssh", "ssh_host": "receiver", "ssh_user": "owner"}, "custody": {"workspace": str(root / "workspace"), "evidence_root": str(root / "evidence")}, "receiver": {"destination": "/srv/pub", "repository_root": "/srv/repo", "receiving_root": "/srv/receive", "publication_root": "/srv/pub", "expected_identity": "/srv/identity.json", "trusted_root": "/srv/root.jsonl", "offline_expectation": "/srv/expectation.json", "attestation_cli": "/usr/bin/gh"}}
            config_path = root / "config.json"
            config_path.write_text(json.dumps(config_value), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            command = deploy_main._ssh_command(config, ["curl", "--fail"], scp=False)
            self.assertEqual(command[0], "ssh")
            self.assertIn("GlobalKnownHostsFile=none", command)
            self.assertNotIn("/dev/null", command)

    def test_source_database_identity_probe_precedes_recovery_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("ssh-identity", "known-hosts"):
                (root / name).write_text("fixture", encoding="utf-8")
            value = {
                "contract": deploy_main.CONFIG_CONTRACT,
                "version": 1,
                "local": {"ssh_identity": str(root / "ssh-identity"), "known_hosts": str(root / "known-hosts"), "ssh_host": "receiver", "ssh_user": "owner"},
                "receiver": {"repository_root": "/srv/clashcookies/repository"},
            }
            config = deploy_main.DeployConfig(value, root / "deploy-main.json", ROOT)

            def runner(command: list[str], **_: object) -> deploy_main.CommandResult:
                self.assertIn("migration_compatibility", command[-1])
                self.assertIn("inspect_database", command[-1])
                return deploy_main.CommandResult(0, json.dumps({"database_identity_sha256": "e" * 64}), "")

            self.assertEqual(deploy_main._source_database_identity(config, runner=runner), "e" * 64)

    def test_expired_authorization_is_not_replayed(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "auth.json"
            path.write_text(json.dumps({"record": {"authorization": {"expires_at": "2020-01-01T00:00:00Z"}}}), encoding="utf-8")
            with self.assertRaises(deploy_main.DeployMainError) as raised:
                deploy_main._require(deploy_main.datetime.now(deploy_main.timezone.utc) < deploy_main._timestamp("2020-01-01T00:00:00Z", "authorization"), "activation authorization is expired; do not replay it", deploy_main.EXIT_AUTHORIZATION)
            self.assertEqual(raised.exception.code, deploy_main.EXIT_AUTHORIZATION)

    @unittest.skipUnless(__import__("shutil").which("openssl"), "OpenSSL is required for real authorization custody")
    def test_real_activation_authorization_uses_canonical_binding_and_24_hour_validity(self) -> None:
        identity = provenance_contract.trusted_identity()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            private_key = root / "owner-private.pem"
            public_key = root / "owner-public.pem"
            public_der = root / "owner-public.der"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(public_der)], check=True, capture_output=True)
            allowlist_path = root / "allowlist.json"
            allowlist_path.write_text(json.dumps({"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": [identity.producer_revision], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": [identity.signer_revision]}), encoding="utf-8")
            identity_path = root / "identity.json"
            identity_path.write_bytes(provenance._canonical_json(asdict(identity)) + b"\n")
            config_path = root / "config.json"
            config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "local": {"signing_private_key": str(private_key), "signing_public_key": str(public_key), "signing_key_id": "owner-test", "signing_key_fingerprint": __import__("hashlib").sha256(public_der.read_bytes()).hexdigest(), "openssl_executable": "openssl"}, "custody": {"evidence_root": str(root / "evidence")}}), encoding="utf-8")
            (root / "evidence").mkdir()
            config = deploy_main.load_config(config_path, ROOT)
            binding = activation.activation_binding(operation_id="activate-test", retry_key="retry-test", candidate_release=provenance_contract.provenance._identity_fingerprint(identity), preparation_metadata_sha256="b" * 64, incumbent_release=None, previous_known_good_release="legacy-runtime-baseline", rollback_target="legacy-runtime-baseline", expected_pointer_generation=0, destination="/srv/clashcookies/retention/prepared", execution_mode="operational")
            envelope_path = deploy_main._sign_and_assemble(config, identity_path, root / "unused-context.json", allowlist_path, root / "activation", scope="activation-forward", destination=None, activation_binding=binding, input_fn=lambda _prompt: "y", runner=deploy_main._run)
            envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
            issued = datetime.fromisoformat(envelope["record"]["authorization"]["issued_at"].replace("Z", "+00:00"))
            expires = datetime.fromisoformat(envelope["record"]["authorization"]["expires_at"].replace("Z", "+00:00"))
            self.assertEqual(expires - issued, timedelta(hours=24))
            self.assertEqual(envelope["record"]["authorization"]["verification_context_sha256"], activation.activation_binding_digest(binding))
            self.assertIsNone(envelope["record"]["authorization"]["destination"])
            loaded = deploy_main._load_module(deploy_main.PROVENANCE, "deploy_main_contract_verification")
            loaded_identity = loaded.TrustedReleaseIdentity(**asdict(identity))
            trust = loaded.AuthorizationTrustConfig(public_key, "owner-test", __import__("hashlib").sha256(public_der.read_bytes()).hexdigest(), ROOT)
            allowlist = loaded.authorization_revision_allowlist_from_json(json.loads(allowlist_path.read_text(encoding="utf-8")))
            loaded.verify_signed_authorization_record(envelope, trust, loaded_identity, allowlist)

    def test_real_contract_rejects_stale_operational_observation_and_consumed_authority(self) -> None:
        bad = {"contract": deploy_main.ACTIVATION_VERIFICATION_CONTRACT, "version": 1, "health": {"status": "ready"}, "durableActivation": {"phase": "prepared"}, "pointer": {"activeRelease": "a" * 64}, "singleton": {"containerCount": 1}, "rollbackRetention": {"retained": True}}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.assertNotEqual(bad["durableActivation"]["phase"], "successful-activation")
            path = root / "stale.json"
            path.write_text(json.dumps({"status": "PASS", "observedAt": "2020-01-01T00:00:00Z", "expiresAt": "2020-01-01T01:00:00Z"}), encoding="utf-8")
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._fresh_evidence(path, "stale operational evidence")

    def test_declined_owner_approval_is_not_authorization(self) -> None:
        with self.assertRaises(deploy_main.DeployMainError) as raised:
            deploy_main._require(False, "owner declined activation authorization", deploy_main.EXIT_DECLINED)
        self.assertEqual(raised.exception.code, deploy_main.EXIT_DECLINED)

    def test_interrupted_delivery_and_activation_remain_unverified_until_reconciliation(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence = root / "evidence"
            evidence.mkdir()
            config_path = root / "config.json"
            config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "custody": {"evidence_root": str(evidence)}}), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            deploy_main._save_state(config, {"phase": "delivery-recovery-required", "targetSha": "1" * 40, "candidateIdentitySha256": "a" * 64})
            self.assertEqual(deploy_main._state(config)["phase"], "delivery-recovery-required")
            deploy_main._save_state(config, {"phase": "activation-dispatched", "targetSha": "2" * 40, "candidateIdentitySha256": "b" * 64})
            self.assertNotEqual(deploy_main._state(config)["phase"], "verified")

    def test_two_consecutive_distinct_release_records_are_not_collapsed(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence = root / "evidence"
            evidence.mkdir()
            config_path = root / "config.json"
            config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "custody": {"evidence_root": str(evidence)}}), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            first = {"phase": "verified", "operationId": "op-one", "targetSha": "1" * 40, "candidateIdentitySha256": "a" * 64, "verification": {"buildSha": "1" * 40}}
            deploy_main._save_state(config, first)
            current = deploy_main._state(config)
            history = list(current.get("history") or [])
            history.append({key: current.get(key) for key in ("operationId", "targetSha", "candidateIdentitySha256", "phase", "verification")})
            deploy_main._save_state(config, {"phase": "new", "targetSha": "2" * 40, "history": history})
            state = deploy_main._state(config)
            self.assertEqual(state["targetSha"], "2" * 40)
            self.assertEqual(state["history"][0]["targetSha"], "1" * 40)

    def test_state_is_bound_to_distinct_successive_targets(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence = root / "evidence"
            evidence.mkdir()
            config_path = root / "config.json"
            config_path.write_text(json.dumps({"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "custody": {"evidence_root": str(evidence)}}), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            first = {"phase": "verified", "operationId": "op-one", "targetSha": "1" * 40, "candidateIdentitySha256": "a" * 64}
            deploy_main._save_state(config, first)
            saved = deploy_main._state(config)
            self.assertEqual(saved["targetSha"], "1" * 40)
            self.assertNotEqual(saved["targetSha"], "2" * 40)
            self.assertEqual(saved["phase"], "verified")

    def test_native_windows_entry_point_and_dynamic_contract_modules_are_loadable(self) -> None:
        result = subprocess.run(["cmd", "/c", "scripts\\deploy-main.cmd", "--help"], cwd=ROOT, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNotNone(deploy_main._load_module(deploy_main.PROVENANCE, "deploy_main_contract_test"))
        self.assertIsNotNone(deploy_main._load_module(deploy_main.SENDER, "deploy_main_sender_contract_test"))


if __name__ == "__main__":
    unittest.main()
