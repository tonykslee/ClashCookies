from __future__ import annotations

from contextlib import contextmanager
import copy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import production_wrapper_immutable_runtime as wrapper


class ProductionWrapperAdapterContractTests(unittest.TestCase):
    @staticmethod
    def _production_identity() -> dict[str, object]:
        return {
            "repository": wrapper.provenance.RELEASE_REPOSITORY,
            "repository_id": wrapper.provenance.RELEASE_REPOSITORY_ID,
            "repository_owner_id": wrapper.provenance.RELEASE_REPOSITORY_OWNER_ID,
            "source_ref": wrapper.provenance.RELEASE_SOURCE_REF,
            "source_sha": "1" * 40,
            "event": wrapper.provenance.RELEASE_EVENT,
            "producer_workflow": wrapper.provenance.RELEASE_PRODUCER_WORKFLOW,
            "producer_revision": "2" * 40,
            "signer_workflow": wrapper.provenance.RELEASE_SIGNER_WORKFLOW,
            "signer_revision": "2" * 40,
            "run_id": 123,
            "run_attempt": 1,
            "artifact_id": 456,
            "artifact_name": wrapper.provenance.expected_artifact_name(123, 1),
            "artifact_class": wrapper.provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
            "artifact_service_zip_sha256": "3" * 64,
            "artifact_service_zip_bytes": 10,
            "archive_name": "clashcookies-runtime-" + "1" * 40 + ".tar.gz",
            "archive_sha256": "4" * 64,
            "archive_bytes": 10,
            "platform": wrapper.provenance.RELEASE_PLATFORM,
            "image": wrapper.provenance.RELEASE_IMAGE,
            "image_digest": wrapper.provenance.RELEASE_IMAGE.split("@", 1)[1],
            "authorization_context": wrapper.provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
        }

    def _signed_authorization(self, root: Path, identity: dict[str, object], *, scope: str) -> tuple[dict[str, object], object, object]:
        identity_object = wrapper.provenance.TrustedReleaseIdentity(**identity)
        allowlist = wrapper.provenance.AuthorizationRevisionAllowlist(identity_object.producer_workflow, (identity_object.producer_revision,), identity_object.signer_workflow, (identity_object.signer_revision,))
        key_id = "activation-scope-test"
        private_key = root / "private.pem"
        public_key = root / "public.pem"
        record_path = root / f"{scope}.record.json"
        signature_path = root / f"{scope}.record.sig"
        der_path = root / "public.der"
        if not private_key.exists():
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
        public_key.chmod(0o600)
        issued = datetime.now(timezone.utc).replace(microsecond=0)
        record_kwargs: dict[str, object] = {
            "identity": identity_object,
            "authorization_id": f"scope-{scope}",
            "issued_at": issued.isoformat().replace("+00:00", "Z"),
            "expires_at": (issued + timedelta(hours=24)).isoformat().replace("+00:00", "Z"),
            "signing_key_id": key_id,
            "scope": scope,
            "verification_context_sha256": "f" * 64,
        }
        if scope == "forward-release":
            record_kwargs.update({"delivery_destination": "/tmp/clashcookies-scope-publication", "verification_completed_at": (issued - timedelta(minutes=1)).isoformat().replace("+00:00", "Z")})
        record = wrapper.provenance.prepare_owner_authorization_record(**record_kwargs)
        record_path.write_bytes(wrapper.provenance._canonical_json(record))
        subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_path)], check=True, capture_output=True)
        trust = wrapper.provenance.AuthorizationTrustConfig(public_key, key_id, hashlib.sha256(der_path.read_bytes()).hexdigest(), root / "checkout")
        envelope = wrapper.provenance.assemble_owner_authorization_envelope(record, signature_path.read_bytes(), key_id)
        return envelope, trust, allowlist

    @unittest.skipUnless(shutil.which("openssl"), "signed authorization scope regression requires OpenSSL")
    def test_activation_reservation_uses_real_signed_scope_and_rejects_delivery_scope(self) -> None:
        identity = self._production_identity()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            checkout = root / "checkout"
            journal_root = root / "activation-journal"
            publication = root / "publication"
            for path in (checkout, journal_root, publication):
                path.mkdir(mode=0o700)
            activation_envelope, trust, allowlist = self._signed_authorization(root, identity, scope="activation-forward")
            # Sign a delivery-scope record with the same trusted key so its
            # signature is accepted but its scope is rejected at activation.
            delivery_envelope, trust, allowlist = self._signed_authorization(root, identity, scope="forward-release")
            transaction = SimpleNamespace(
                trust=trust,
                revision_allowlist=allowlist,
                journal=wrapper.provenance.AuthorizationReplayJournal(journal_root, repository_root=checkout, development_mode=os.name == "nt"),
            )
            wrapper._ensure_replay_reservation(transaction, activation_envelope, identity, operation="activation-forward")
            typed_identity = wrapper.provenance.TrustedReleaseIdentity(**identity)
            self.assertEqual(transaction.journal.inspect(activation_envelope, typed_identity, allowlist, trust, operation="activation-forward")["state"], "reserved")
            with self.assertRaisesRegex(wrapper.provenance.ProvenanceError, "scope"):
                wrapper._ensure_replay_reservation(transaction, delivery_envelope, identity, operation="activation-forward")

    def test_recovery_construction_uses_durable_identity_when_candidate_material_is_unavailable(self) -> None:
        identity = self._production_identity()
        identity_sha256 = wrapper.retention.identity_digest(identity)
        with TemporaryDirectory() as directory:
            root = Path(directory)
            publication = root / "publication"
            prepared = root / "prepared"
            repository = root / "checkout"
            trusted_root = root / "trusted-root.jsonl"
            policy = root / "policy.json"
            activation_journal = root / "activation-journal"
            delivery_journal = root / "delivery-journal"
            for path in (publication, prepared, repository, activation_journal, delivery_journal):
                path.mkdir()
            release_path = publication / f"release-{identity_sha256}"
            record = {"identity_sha256": identity_sha256, "identity": identity, "publication_name": release_path.name}
            state = {
                "releases": {identity_sha256: record},
                "activation_operations": {"operation-1": {"candidate_release": identity_sha256, "rollback_target": wrapper.retention.LEGACY_BASELINE_ID, "phase": "recovery-required"}},
            }
            store = SimpleNamespace(root=publication, repository_root=repository, load=lambda: state, _verify_owned_release=MagicMock())
            trust = SimpleNamespace()
            allowlist = SimpleNamespace()
            environment = {
                wrapper.PUBLICATION_ENV: str(publication),
                wrapper.PREPARED_ENV: str(prepared),
                wrapper.REPOSITORY_ENV: str(repository),
                wrapper.TRUSTED_ROOT_ENV: str(trusted_root),
                wrapper.TRUSTED_ROOT_VERSION_ENV: "a" * 16,
                wrapper.IDENTITY_ENV: identity_sha256,
                wrapper.OPERATION_ENV: "operation-1",
                wrapper.MODE_ENV: "rollback",
                wrapper.ACTIVATION_JOURNAL_ENV: str(activation_journal),
                wrapper.preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy),
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch.object(wrapper.retention, "RetentionStore", return_value=store), \
                    patch.object(wrapper.preparation, "_load_policy", return_value=(trust, allowlist, root / "allowlist.json", delivery_journal)):
                for material in (None, "not-json"):
                    with self.subTest(material=material):
                        if material is not None:
                            release_path.mkdir()
                            (release_path / "verification-expectation.json").write_text(material, encoding="utf-8")
                        result = wrapper._identity_and_paths("rollback")
                        self.assertEqual(result[3], {})
                        self.assertEqual(result[4], {"name": "legacy-runtime-baseline"})
                        store._verify_owned_release.assert_not_called()

    def test_migration_plan_rejects_invalid_incumbent_before_valid_extension(self) -> None:
        incumbent = [{"name": "20260101000000_known", "path": "prisma/migrations/20260101000000_known/migration.sql", "sha256": "a" * 64}]
        candidate = incumbent + [{"name": "20260102000000_extension", "path": "prisma/migrations/20260102000000_extension/migration.sql", "sha256": "b" * 64}]
        observed = SimpleNamespace(identity_sha256="e" * 64, applied=({"name": incumbent[0]["name"], "checksum": "0" * 64},), compatibility=None, unfinished_history=False)
        transaction = SimpleNamespace(
            verify_prepared_candidate=lambda _identity, _metadata: SimpleNamespace(preparation_path=Path("C:/prepared/candidate/preparation.json")),
            store=SimpleNamespace(load=lambda: {"active_release": None}, legacy_baseline_status=lambda: {"status": "preserved-verified", "runtime_path": "C:/legacy-runtime"}),
            _candidate=lambda _identity: [{"image": "registry.example/clashcookies@sha256:" + "1" * 64}],
        )
        with patch.object(wrapper.migrations, "migration_inventory", side_effect=[candidate, incumbent]), \
                patch.object(wrapper, "_incumbent_runtime_root", return_value=ROOT), \
                patch.object(wrapper.migrations, "schema_digest", side_effect=["c" * 64, "c" * 64]), \
                patch.object(wrapper.preparation, "_integrity", return_value={"tree_sha256": "d" * 64, "bytes": 1, "entries": 1}), \
                patch.object(wrapper.migrations, "docker_command_runner", return_value=(MagicMock(), MagicMock())), \
                patch.object(wrapper.migrations, "inspect_database", return_value=observed):
            with self.assertRaisesRegex(wrapper.WrapperError, "database migration history is incompatible"):
                wrapper._migration_plan(transaction, "f" * 64, "1" * 64, env_file=Path("C:/private/runtime.env"), docker=MagicMock(), network="bridge")

    def test_migration_plan_returns_observed_raid_noop_binding(self) -> None:
        candidate = [{"name": wrapper.migrations.HISTORICAL_RAID, "path": "prisma/migrations/raid/migration.sql", "sha256": wrapper.migrations.RAID_CANDIDATE_CHECKSUM}]
        incumbent = [{"name": wrapper.migrations.HISTORICAL_RAID, "path": "prisma/migrations/raid/migration.sql", "sha256": wrapper.migrations.RAID_INCUMBENT_CHECKSUM}]
        catalog = {"contract": wrapper.migrations.RAID_CATALOG_COMPATIBILITY, "version": 1, "migration_name": wrapper.migrations.HISTORICAL_RAID, "table": wrapper.migrations.RAID_TABLE, "table_exists": True, "columns": wrapper.migrations.RAID_TABLE_COLUMNS, "indexes": wrapper.migrations.RAID_INDEX_LAYOUTS["candidate"]}
        observed = SimpleNamespace(identity_sha256="e" * 64, server={"database": "fixture", "schema": "public", "server_address": "127.0.0.1", "server_port": 5432, "server_version": "PostgreSQL 18 fixture"}, applied=({"name": wrapper.migrations.HISTORICAL_RAID, "checksum": wrapper.migrations.RAID_CANDIDATE_CHECKSUM},), compatibility={"raid_catalog": catalog}, unfinished_history=False)
        transaction = SimpleNamespace(
            verify_prepared_candidate=lambda _identity, _metadata: SimpleNamespace(preparation_path=Path("C:/prepared/candidate/preparation.json")),
            store=SimpleNamespace(load=lambda: {"active_release": None}, legacy_baseline_status=lambda: {"status": "preserved-verified", "runtime_path": "C:/legacy-runtime"}),
            _candidate=lambda _identity: [{"image": "registry.example/clashcookies@sha256:" + "1" * 64}],
        )
        with patch.object(wrapper.migrations, "migration_inventory", side_effect=[candidate, incumbent]), \
                patch.object(wrapper, "_incumbent_runtime_root", return_value=ROOT), \
                patch.object(wrapper.migrations, "schema_digest", side_effect=["c" * 64, "c" * 64]), \
                patch.object(wrapper.preparation, "_integrity", return_value={"tree_sha256": "d" * 64, "bytes": 1, "entries": 1}), \
                patch.object(wrapper.migrations, "docker_command_runner", return_value=(MagicMock(), MagicMock())), \
                patch.object(wrapper.migrations, "inspect_database", return_value=observed):
            plan = wrapper._migration_plan(transaction, "f" * 64, "1" * 64, env_file=Path("C:/private/runtime.env"), docker=MagicMock(), network="bridge")
        self.assertFalse(plan["required"])
        self.assertEqual(plan["compatibility"]["database_checksum"], wrapper.migrations.RAID_CANDIDATE_CHECKSUM)
        self.assertFalse(plan["compatibility"]["database_migration_required"])
        self.assertEqual(plan["database_identity_sha256"], "e" * 64)
        self.assertEqual(plan["database_observation_sha256"], wrapper.migrations.database_observation_identity(observed.server))

    def test_transaction_binds_retained_delivery_envelope_and_expectation_workflow(self) -> None:
        retained_envelope = {"record": {"authorization_id": "delivery"}, "signature": "signed"}
        run_metadata = {"name": "Runtime Artifact Producer"}
        trust = SimpleNamespace()
        allowlist = SimpleNamespace()
        store = SimpleNamespace(root=Path("/tmp/publication"), repository_root=Path("/tmp/checkout"))
        journal = MagicMock()
        fake_transaction = MagicMock()
        lock_file = Path("/tmp/deploy.lock")
        trusted_root = Path("/tmp/trusted-root.jsonl")
        runtime_env = Path("/tmp/runtime.env")

        def fake_path(name: str, *, directory: bool = False) -> Path:
            return {"DEPLOY_LOCK_FILE": lock_file, wrapper.TRUSTED_ROOT_ENV: trusted_root, "DEPLOY_RUNTIME_ENV_FILE": runtime_env}[name]

        identity_result = (
            store,
            {"identity_sha256": "a" * 64},
            Path("/tmp/release"),
            retained_envelope,
            run_metadata,
            trust,
            allowlist,
            Path("/tmp/allowlist.json"),
            Path("/tmp/delivery-journal"),
            Path("/tmp/activation-journal"),
            Path("/tmp/prepared"),
            "b" * 16,
        )
        with patch.dict(os.environ, {"DEPLOY_LOCK_FD": "9", "DEPLOY_RUNTIME_ENV_FILE": str(runtime_env)}, clear=True), \
                patch.object(wrapper, "_identity_and_paths", return_value=identity_result), \
                patch.object(wrapper, "_path", side_effect=fake_path), \
                patch.object(wrapper.provenance, "AuthorizationReplayJournal", return_value=journal), \
                patch.object(wrapper.activation, "ActivationTransaction", return_value=fake_transaction):
            transaction, _config, stack, _identity, _activation_envelope, _store = wrapper._transaction()
            self.assertIs(transaction, fake_transaction)
            kwargs = wrapper.activation.ActivationTransaction.call_args.kwargs
            self.assertIs(kwargs["delivery_envelope"], retained_envelope)
            self.assertIs(kwargs["run_metadata"], run_metadata)
            stack.close()

    def test_forward_activation_keeps_delivery_and_activation_envelopes_separate(self) -> None:
        retained_delivery = {"record": {"authorization_id": "delivery"}, "signature": "delivery-signature"}
        owner_activation = {"record": {"authorization_id": "activation"}, "signature": "activation-signature"}
        transaction = MagicMock()
        transaction.delivery_envelope = retained_delivery
        @contextmanager
        def empty_lock():
            yield
        transaction.lifecycle_lock.return_value = empty_lock()
        store = SimpleNamespace(load=lambda: {"active_release": None, "activation_operations": {}})
        transaction.store = store
        coordinator = MagicMock()
        coordinator.activate.return_value = {"operation_id": "op", "phase": "successful-activation"}
        identity = {"identity_sha256": "a" * 64}
        with patch.object(wrapper, "_transaction", return_value=(transaction, SimpleNamespace(), MagicMock(), identity, owner_activation, store)), \
                patch.object(wrapper, "_assert_code_only"), \
                patch.object(wrapper, "_ensure_replay_reservation") as ensure_reservation, \
                patch.object(wrapper.lifecycle, "ImmutableRuntimeLifecycle", return_value=coordinator), \
                patch.dict(os.environ, {wrapper.IDENTITY_ENV: "a" * 64, wrapper.METADATA_ENV: "b" * 64, wrapper.OPERATION_ENV: "op", wrapper.RETRY_ENV: "retry"}, clear=False):
            wrapper.run("activate")
        ensure_reservation.assert_called_once_with(transaction, owner_activation, identity, operation="activation-forward")
        self.assertIs(transaction.begin.call_args.kwargs["envelope"], owner_activation)
        coordinator.activate.assert_called_once_with("op", activation_envelope=owner_activation)

    def test_code_only_gate_reads_authenticated_runtime_manifest_inputs(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            legacy = root / "legacy"
            migration = legacy / "prisma" / "migrations" / "20261129_initial"
            migration.mkdir(parents=True)
            schema = legacy / "prisma" / "schema.prisma"
            schema.write_text("datasource db { provider = \"postgresql\" }\n", encoding="utf-8")
            migration_file = migration / "migration.sql"
            migration_file.write_text("CREATE TABLE example(id integer);\n", encoding="utf-8")
            dependency_migration = legacy / "node_modules" / "dependency" / "migration.sql"
            dependency_migration.parent.mkdir(parents=True)
            dependency_migration.write_text("not an application migration\n", encoding="utf-8")
            candidate = root / "candidate"
            runtime = candidate / "runtime"
            runtime.mkdir(parents=True)
            manifest = {
                "inputs": {
                    "prismaSchemaSha256": hashlib.sha256(schema.read_bytes()).hexdigest(),
                    "prismaMigrations": [{"path": "prisma/migrations/20261129_initial/migration.sql", "sha256": hashlib.sha256(migration_file.read_bytes()).hexdigest()}],
                },
            }
            (runtime / "runtime-artifact-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            transaction = SimpleNamespace(
                store=SimpleNamespace(legacy_baseline_status=lambda: {"runtime_path": str(legacy)}),
                verify_prepared_candidate=lambda identity, metadata: SimpleNamespace(preparation_path=candidate / "preparation.json"),
            )
            wrapper._assert_code_only(transaction, "a" * 64, "b" * 64)
            manifest["inputs"]["prismaMigrations"][0]["sha256"] = "0" * 64
            (runtime / "runtime-artifact-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaisesRegex(wrapper.WrapperError, "Prisma migrations differ"):
                wrapper._assert_code_only(transaction, "a" * 64, "b" * 64)

    def test_code_only_gate_rejects_missing_authenticated_manifest_inputs(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            candidate = root / "candidate"
            runtime = candidate / "runtime"
            runtime.mkdir(parents=True)
            (runtime / "runtime-artifact-manifest.json").write_text(json.dumps({"archiveValidation": {"inputs": {}}}), encoding="utf-8")
            transaction = SimpleNamespace(verify_prepared_candidate=lambda identity, metadata: SimpleNamespace(preparation_path=candidate / "preparation.json"))
            with self.assertRaisesRegex(wrapper.WrapperError, "authenticated runtime artifact inputs"):
                wrapper._assert_code_only(transaction, "a" * 64, "b" * 64)

    def test_rollback_and_rollback_reconciliation_skip_candidate_material_gate(self) -> None:
        for mode in ("rollback", "reconcile-rollback"):
            with self.subTest(mode=mode):
                stack = MagicMock()
                transaction = MagicMock()
                retained_delivery = {"record": {"authorization_id": "delivery"}, "signature": "delivery-signature"}
                owner_activation = {"record": {"authorization_id": "activation"}, "signature": "activation-signature"}
                transaction.delivery_envelope = retained_delivery
                @contextmanager
                def empty_lock():
                    yield
                transaction.lifecycle_lock.return_value = empty_lock()
                store = SimpleNamespace(load=lambda: {"activation_operations": {"op": {"candidate_release": "a" * 64, "preparation_metadata_sha256": "b" * 64, "rollback_authorization_record_sha256": "c" * 64}}})
                transaction.store = store
                coordinator = MagicMock()
                def admitted_rollback(_operation_id, _envelope, reserve=None):
                    if reserve is not None:
                        reserve()
                    return {"operation_id": "op", "phase": "successful-rollback"}
                coordinator.rollback.side_effect = admitted_rollback
                with patch.object(wrapper, "_transaction", return_value=(transaction, SimpleNamespace(), stack, {"identity_sha256": "a" * 64}, owner_activation, store)), \
                        patch.object(wrapper, "_assert_code_only", side_effect=AssertionError("rollback must not require candidate material")), \
                        patch.object(wrapper, "_ensure_replay_reservation") as ensure_reservation, \
                        patch.object(wrapper.lifecycle, "ImmutableRuntimeLifecycle", return_value=coordinator), \
                        patch.dict(os.environ, {wrapper.IDENTITY_ENV: "a" * 64, wrapper.METADATA_ENV: "b" * 64, wrapper.OPERATION_ENV: "op"}, clear=False):
                    wrapper.run(mode)
                    coordinator.rollback.assert_called_once()
                    self.assertIs(coordinator.rollback.call_args.args[1], owner_activation)
                    if mode == "rollback":
                        ensure_reservation.assert_called_once()
                        self.assertIs(ensure_reservation.call_args.args[1], owner_activation)
                    else:
                        ensure_reservation.assert_not_called()
                        self.assertIs(transaction.reconcile_rollback.call_args.args[1], owner_activation)

    def test_bad_forward_authorization_is_rejected_before_transaction_begin(self) -> None:
        @contextmanager
        def empty_lock():
            yield

        transaction = MagicMock()
        transaction.lifecycle_lock.return_value = empty_lock()
        store = SimpleNamespace(load=lambda: {"active_release": None, "activation_operations": {}})
        transaction.store = store
        coordinator = MagicMock()
        with patch.object(wrapper, "_transaction", return_value=(transaction, SimpleNamespace(), MagicMock(), {"identity_sha256": "a" * 64}, {"record": {}}, store)), \
                patch.object(wrapper, "_assert_code_only"), \
                patch.object(wrapper, "_ensure_replay_reservation", side_effect=wrapper.WrapperError("authorization does not match retained identity")), \
                patch.object(wrapper.lifecycle, "ImmutableRuntimeLifecycle", return_value=coordinator), \
                patch.dict(os.environ, {wrapper.IDENTITY_ENV: "a" * 64, wrapper.METADATA_ENV: "b" * 64, wrapper.OPERATION_ENV: "op", wrapper.RETRY_ENV: "retry"}, clear=False):
            with self.assertRaisesRegex(wrapper.WrapperError, "authorization does not match"):
                wrapper.run("activate")
        transaction.begin.assert_not_called()
        coordinator.activate.assert_not_called()

    def test_receiver_owned_activation_request_loads_exact_fixed_material(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            identity = self._production_identity()
            identity_sha256 = wrapper.retention.identity_digest(identity)
            (root / "checkout").mkdir(mode=0o700)
            request_root = root / "requests"
            request_root.mkdir(mode=0o700)
            request_root.chmod(0o700)
            request_dir = request_root / "release-1"
            request_dir.mkdir(mode=0o700, parents=True)
            runtime = root / "runtime"
            checkout = runtime / "checkout"
            for name in ("publication", "prepared", "checkout", "activation-journal"):
                (runtime / name).mkdir(mode=0o700, parents=True)
            checkout.mkdir(mode=0o700, exist_ok=True)
            for name in ("trusted-root.jsonl", "authorization-policy.json"):
                path = runtime / name
                path.write_text("fixture\n", encoding="utf-8")
                path.chmod(0o600)
            activation_envelope, trust, allowlist = self._signed_authorization(root, identity, scope="activation-forward")
            activation_path = request_dir / "activation-authorization.json"
            activation_path.write_bytes(wrapper.provenance._canonical_json(activation_envelope) + b"\n")
            activation_path.chmod(0o600)
            wrapper.provenance.verify_signed_authorization_record(activation_envelope, trust, wrapper.provenance.TrustedReleaseIdentity(**identity), allowlist)
            request = {
                "contract": "clashcookies.production-activation-request",
                "version": 1,
                "requestId": "release-1",
                "mode": "activate",
                "approvedMain": {
                    "sourceSha": identity["source_sha"],
                    "sourceRef": wrapper.provenance.RELEASE_SOURCE_REF,
                    "event": wrapper.provenance.RELEASE_EVENT,
                    "producerRunId": identity["run_id"],
                    "producerRunAttempt": identity["run_attempt"],
                    "artifactServiceZipSha256": identity["artifact_service_zip_sha256"],
                    "archiveSha256": identity["archive_sha256"],
                    "standardCi": {"workflow": wrapper.provenance.STANDARD_CI_WORKFLOW, "runId": 124, "runAttempt": 1, "sourceSha": identity["source_sha"], "status": "completed", "conclusion": "success"},
                },
                "candidate": {"identitySha256": identity_sha256, "verificationContextSha256": "9" * 64, "artifactServiceZipSha256": identity["artifact_service_zip_sha256"], "archiveSha256": identity["archive_sha256"]},
                "preparation": {"metadataSha256": "5" * 64},
                "operation": {"id": "operation-1", "retryKey": "retry-1", "incumbentPointerGeneration": 0, "deliveryAuthorizationRecordSha256": "6" * 64, "activationAuthorizationRecordSha256": wrapper.activation.authorization_record_digest(activation_envelope)},
                "automaticMigrationBackup": None,
                "activationAuthorizationFile": "activation-authorization.json",
                "runtime": {
                    "publicationRoot": str(runtime / "publication"),
                    "preparedRoot": str(runtime / "prepared"),
                    "repositoryRoot": str(runtime / "checkout"),
                    "trustedRoot": str(runtime / "trusted-root.jsonl"),
                    "activationJournal": str(runtime / "activation-journal"),
                    "authorizationPolicy": str(runtime / "authorization-policy.json"),
                    "trustedRootVersion": "8" * 16,
                    "containerName": "clashcookies-app",
                    "network": "clashcookies-prod_default",
                    "hostPort": 8085,
                    "healthPath": "/healthz",
                },
            }
            request_path = request_dir / "request.json"
            request_path.write_bytes(wrapper.provenance._canonical_json(request) + b"\n")
            request_path.chmod(0o600)
            environment = {
                wrapper.MODE_ENV: "activate",
                wrapper.REQUEST_ID_ENV: "release-1",
                wrapper.REQUEST_ROOT_ENV: str(root / "requests"),
                wrapper.APPROVED_MAIN_SHA_ENV: identity["source_sha"],
                wrapper.RECEIVER_TRUSTED_ROOT_ENV: str(runtime / "trusted-root.jsonl"),
                wrapper.RECEIVER_ACTIVATION_JOURNAL_ENV: str(runtime / "activation-journal"),
                wrapper.preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(runtime / "authorization-policy.json"),
            }
            with patch.dict(os.environ, environment, clear=True):
                loaded = wrapper._load_receiver_request("activate")
                self.assertEqual(loaded["requestId"], "release-1")
                self.assertEqual(os.environ[wrapper.IDENTITY_ENV], identity_sha256)
                self.assertEqual(os.environ[wrapper.AUTHORIZATION_ENV], str(request_dir / "activation-authorization.json"))
                self.assertEqual(os.environ[wrapper.PREPARED_ENV], str(runtime / "prepared"))
                for key in ("trustedRoot", "activationJournal", "authorizationPolicy"):
                    contradictory = copy.deepcopy(request)
                    contradictory["runtime"][key] = str(runtime / f"replacement-{key}")
                    request_path.write_bytes(wrapper.provenance._canonical_json(contradictory) + b"\n")
                    with self.subTest(key=key), self.assertRaisesRegex(wrapper.WrapperError, "independently configured"):
                        wrapper._load_receiver_request("activate")

    def test_receiver_owned_request_rejects_path_traversal_and_contradictory_dispatch(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            request_root = root / "requests"
            request_root.mkdir(mode=0o700)
            request_root.chmod(0o700)
            with patch.dict(os.environ, {wrapper.MODE_ENV: "activate", wrapper.REQUEST_ID_ENV: "../escape", wrapper.REQUEST_ROOT_ENV: str(root / "requests"), wrapper.APPROVED_MAIN_SHA_ENV: "1" * 40}, clear=True):
                with self.assertRaisesRegex(wrapper.WrapperError, wrapper.REQUEST_ID_ENV):
                    wrapper._load_receiver_request("activate")
            with patch.dict(os.environ, {wrapper.MODE_ENV: "activate", wrapper.REQUEST_ID_ENV: "release-1", wrapper.REQUEST_ROOT_ENV: str(root / "requests"), wrapper.APPROVED_MAIN_SHA_ENV: "9" * 40}, clear=True):
                request_dir = root / "requests" / "release-1"
                request_dir.mkdir(mode=0o700)
                request_dir.chmod(0o700)
                request_path = request_dir / "request.json"
                request_path.write_bytes(wrapper.provenance._canonical_json({}) + b"\n")
                request_path.chmod(0o600)
                with self.assertRaisesRegex(wrapper.WrapperError, "activation request schema"):
                    wrapper._load_receiver_request("activate")

    @unittest.skipUnless(shutil.which("openssl"), "signed receiver binding regression requires OpenSSL")
    def test_receiver_request_binding_refuses_run_digest_preparation_authority_and_generation_substitution(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            identity = self._production_identity()
            identity_sha256 = wrapper.retention.identity_digest(identity)
            publication = root / "publication"
            release = publication / f"release-{identity_sha256}"
            release.mkdir(mode=0o700, parents=True)
            standard_ci = {"workflow": wrapper.provenance.STANDARD_CI_WORKFLOW, "runId": 124, "runAttempt": 1, "sourceSha": identity["source_sha"], "status": "completed", "conclusion": "success"}
            retained_context = {"standardCi": standard_ci}
            context_path = release / "independent-verification-context.json"
            context_path.write_bytes(wrapper.provenance._canonical_json(retained_context) + b"\n")
            delivery_envelope, _delivery_trust, _delivery_allowlist = self._signed_authorization(root, identity, scope="forward-release")
            activation_envelope, _activation_trust, _activation_allowlist = self._signed_authorization(root, identity, scope="activation-forward")
            request = {
                "approvedMain": {
                    "sourceSha": identity["source_sha"], "sourceRef": identity["source_ref"], "event": identity["event"],
                    "producerRunId": identity["run_id"], "producerRunAttempt": identity["run_attempt"],
                    "artifactServiceZipSha256": identity["artifact_service_zip_sha256"], "archiveSha256": identity["archive_sha256"], "standardCi": standard_ci,
                },
                "candidate": {"identitySha256": identity_sha256, "verificationContextSha256": hashlib.sha256(context_path.read_bytes()).hexdigest(), "artifactServiceZipSha256": identity["artifact_service_zip_sha256"], "archiveSha256": identity["archive_sha256"]},
                "preparation": {"metadataSha256": "5" * 64},
                "operation": {"id": "operation-0", "retryKey": "retry-0", "incumbentPointerGeneration": 0, "deliveryAuthorizationRecordSha256": wrapper.activation.authorization_record_digest(delivery_envelope), "activationAuthorizationRecordSha256": wrapper.activation.authorization_record_digest(activation_envelope)},
            }
            store = SimpleNamespace(root=publication, load=lambda: {"pointer_generation": 0})
            transaction = SimpleNamespace(store=store, delivery_envelope=delivery_envelope)
            with patch.dict(os.environ, {wrapper.METADATA_ENV: "5" * 64}, clear=False):
                wrapper._validate_receiver_request_binding(request, transaction, identity, activation_envelope, store)
                mutations = (
                    ("run", lambda item: item["approvedMain"].update({"producerRunId": identity["run_id"] + 1})),
                    ("digest", lambda item: item["candidate"].update({"archiveSha256": "9" * 64})),
                    ("preparation", lambda item: item["preparation"].update({"metadataSha256": "6" * 64})),
                    ("authorization", lambda item: item["operation"].update({"activationAuthorizationRecordSha256": "a" * 64})),
                    ("generation", lambda item: item["operation"].update({"incumbentPointerGeneration": 1})),
                )
                for label, mutate in mutations:
                    with self.subTest(label=label):
                        candidate = json.loads(json.dumps(request))
                        mutate(candidate)
                        with self.assertRaisesRegex(wrapper.WrapperError, "do not match|does not match|stale|generation|binding changed"):
                            wrapper._validate_receiver_request_binding(candidate, transaction, identity, activation_envelope, store)

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash") and shutil.which("flock"), "Linux flock wrapper contract")
    def test_wrapper_lock_contention_fails_before_adapter_dispatch(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            lock = root / "deploy.lock"
            holder = subprocess.Popen(["flock", "-n", str(lock), "sleep", "10"])
            try:
                for _ in range(50):
                    if lock.exists():
                        break
                    import time
                    time.sleep(0.02)
                environment = dict(os.environ)
                environment.update({"APP_DIR": str(root / "app"), "DEPLOY_LOCK_FILE": str(lock), "CC_IMMUTABLE_RUNTIME_MODE": "activate"})
                result = subprocess.run(["bash", str(ROOT / "ops" / "deploy" / "deploy-prod.sh")], cwd=ROOT, env=environment, capture_output=True, text=True, timeout=10, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("another_deployment_is_running", result.stderr + result.stdout)
            finally:
                holder.terminate()
                holder.wait(timeout=5)

    @unittest.skipUnless(os.name == "posix", "Linux inherited flock handoff contract")
    def test_inherited_lock_descriptor_is_adopted_without_recursive_acquisition(self) -> None:
        import fcntl
        with TemporaryDirectory() as directory:
            lock = Path(directory) / "deploy.lock"
            descriptor = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.dict(os.environ, {"DEPLOY_LOCK_FILE": str(lock), "DEPLOY_LOCK_FD": str(descriptor)}, clear=False):
                    with wrapper.preparation._operation_lock(lock, timeout_seconds=1):
                        pass
            finally:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
                os.close(descriptor)

    @unittest.skipUnless(os.name == "posix", "Linux inherited wrapper lock fixture")
    def test_wrapper_transaction_adopts_real_inherited_deployment_lock(self) -> None:
        import fcntl
        with TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, publication, prepared = root / "checkout", root / "publication", root / "prepared"
            for path in (checkout, publication, prepared):
                path.mkdir(mode=0o700)
            trusted_root = root / "trusted-root.jsonl"
            trusted_root.write_text("test trust root\n", encoding="utf-8")
            trusted_root.chmod(0o600)
            public_key_path = root / "public.pem"
            public_key_path.write_bytes(b"fixture public key\n")
            public_key_path.chmod(0o600)
            trust = wrapper.provenance.AuthorizationTrustConfig(public_key_path, "integration-key", "a" * 64, checkout)
            allowlist = wrapper.provenance.AuthorizationRevisionAllowlist(
                wrapper.provenance.RELEASE_PRODUCER_WORKFLOW, ("2" * 40,),
                wrapper.provenance.RELEASE_SIGNER_WORKFLOW, ("3" * 40,),
            )
            allowlist_path = root / "allowlist.json"
            allowlist_path.write_text("{}\n", encoding="utf-8")
            store = wrapper.retention.RetentionStore(publication, repository_root=checkout, require_durable=True)
            delivery_journal_path = root / "delivery-journal"
            activation_journal_path = root / "activation-journal"
            delivery_journal_path.mkdir(mode=0o700)
            activation_journal_path.mkdir(mode=0o700)
            deployment_lock = root / "deploy.lock.flock"
            lock_descriptor = os.open(deployment_lock, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            stack = None
            try:
                fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.set_inheritable(lock_descriptor, True)
                with patch.dict(os.environ, {
                    "DEPLOY_LOCK_FILE": str(deployment_lock),
                    "DEPLOY_LOCK_FD": str(lock_descriptor),
                    wrapper.TRUSTED_ROOT_ENV: str(trusted_root),
                }, clear=True), patch.object(wrapper, "_identity_and_paths", return_value=(
                    store, self._production_identity(), publication / "release-fixture", {}, {"name": "test"},
                    trust, allowlist, allowlist_path, delivery_journal_path, activation_journal_path, prepared, "a" * 16,
                )):
                    transaction, _, stack, _, _, _ = wrapper._transaction("activate")
                    with wrapper.preparation._operation_lock(transaction.deployment_lock_file):
                        pass
                    competing_descriptor = os.open(deployment_lock, os.O_RDWR)
                    try:
                        with self.assertRaises(BlockingIOError):
                            fcntl.flock(competing_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    finally:
                        os.close(competing_descriptor)
            finally:
                if stack is not None:
                    stack.close()
                fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
                os.close(lock_descriptor)


if __name__ == "__main__":
    unittest.main()
