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
                @contextmanager
                def empty_lock():
                    yield
                transaction.lifecycle_lock.return_value = empty_lock()
                store = SimpleNamespace(load=lambda: {"activation_operations": {"op": {"candidate_release": "a" * 64, "preparation_metadata_sha256": "b" * 64, "rollback_authorization_record_sha256": "c" * 64}}})
                transaction.store = store
                coordinator = MagicMock()
                coordinator.rollback.return_value = {"operation_id": "op", "phase": "successful-rollback"}
                with patch.object(wrapper, "_transaction", return_value=(transaction, SimpleNamespace(), stack, {"identity_sha256": "a" * 64}, {"record": {}}, store)), \
                        patch.object(wrapper, "_assert_code_only", side_effect=AssertionError("rollback must not require candidate material")), \
                        patch.object(wrapper, "_ensure_replay_reservation") as ensure_reservation, \
                        patch.object(wrapper.lifecycle, "ImmutableRuntimeLifecycle", return_value=coordinator), \
                        patch.dict(os.environ, {wrapper.IDENTITY_ENV: "a" * 64, wrapper.METADATA_ENV: "b" * 64, wrapper.OPERATION_ENV: "op"}, clear=False):
                    wrapper.run(mode)
                    coordinator.rollback.assert_called_once()
                    if mode == "rollback":
                        ensure_reservation.assert_called_once()
                    else:
                        ensure_reservation.assert_not_called()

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
