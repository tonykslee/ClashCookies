from __future__ import annotations

from contextlib import contextmanager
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
    def test_recovery_construction_uses_durable_identity_when_candidate_material_is_unavailable(self) -> None:
        identity = {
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
        ensure_reservation.assert_called_once_with(transaction, retained_delivery, identity, operation="activation-forward")
        self.assertIs(transaction.begin.call_args.kwargs["envelope"], retained_delivery)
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
                coordinator.rollback.return_value = {"operation_id": "op", "phase": "successful-rollback"}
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


if __name__ == "__main__":
    unittest.main()
