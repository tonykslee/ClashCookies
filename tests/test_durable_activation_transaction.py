from __future__ import annotations

import importlib.util
import copy
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


retention = load("activation_retention_boundary_test", "durable_artifact_retention.py")
activation = load("activation_transaction_boundary_test", "durable_activation_transaction.py")


class DurableActivationBoundaryTests(unittest.TestCase):
    """Low-level boundary checks; coordinator guarantees live in the Linux suite."""

    def test_caller_fabricated_authority_is_not_a_transition_api(self) -> None:
        with self.assertRaises(TypeError):
            retention.RetentionStore.begin_activation(None, authority_proof={})  # type: ignore[call-arg]

    def test_transition_active_test_bypass_was_removed(self) -> None:
        self.assertFalse(hasattr(retention.RetentionStore, "transition_active_for_test"))

    def test_historical_compatibility_is_bound_into_activation_digest(self) -> None:
        migration = {
            "required": False,
            "candidate_inventory_sha256": "a" * 64,
            "incumbent_inventory_sha256": "b" * 64,
            "candidate_schema_sha256": "c" * 64,
            "incumbent_schema_sha256": "c" * 64,
            "incumbent_runtime_integrity_sha256": "d" * 64,
            "database_identity_sha256": "e" * 64,
            "rollback_compatibility_sha256": "f" * 64,
            "compatibility": {"contract": "clashcookies.raid-existing-schema-baseline-v1", "version": 1, "migration_name": "20260508110000_add_raid_intel_layout_marks", "database_checksum": "1" * 64, "observed_layout": "candidate", "compatible_runtimes": ["incumbent", "candidate"], "database_migration_required": False},
            "phase": "not-required",
            "outcome": None,
            "evidence_sha256": None,
            "observed_at": None,
        }
        binding = activation.activation_binding(operation_id="operation", retry_key="retry", candidate_release="2" * 64, preparation_metadata_sha256="3" * 64, incumbent_release=None, previous_known_good_release="legacy-runtime-baseline", rollback_target=None, expected_pointer_generation=0, destination="/prepared", execution_mode="operational", migration=migration)
        self.assertEqual(binding["migration"]["compatibility"], migration["compatibility"])
        altered = copy.deepcopy(migration)
        altered["compatibility"]["database_checksum"] = "2" * 64
        altered_binding = activation.activation_binding(operation_id="operation", retry_key="retry", candidate_release="2" * 64, preparation_metadata_sha256="3" * 64, incumbent_release=None, previous_known_good_release="legacy-runtime-baseline", rollback_target=None, expected_pointer_generation=0, destination="/prepared", execution_mode="operational", migration=altered)
        self.assertNotEqual(activation.activation_binding_digest(binding), activation.activation_binding_digest(altered_binding))
        legacy_binding = activation.activation_binding(operation_id="operation", retry_key="retry", candidate_release="2" * 64, preparation_metadata_sha256="3" * 64, incumbent_release=None, previous_known_good_release="legacy-runtime-baseline", rollback_target=None, expected_pointer_generation=0, destination="/prepared", execution_mode="operational", migration={key: value for key, value in migration.items() if key != "compatibility"})
        self.assertNotIn("compatibility", legacy_binding["migration"])

    def test_actual_activation_transaction_passes_compatibility_none_through_begin(self) -> None:
        tx = object.__new__(activation.ActivationTransaction)
        tx.prepared_root = Path("C:/prepared")
        tx.store = Mock()
        tx.store.root = Path("C:/publication")
        tx.store.load.return_value = {"active_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "pointer_generation": 0}
        tx._locked = lambda: nullcontext()  # type: ignore[method-assign]
        tx.delivery_envelope = {}
        tx.delivery_journal = Mock()
        tx.journal = Mock()
        tx.trust = Mock()
        tx.revision_allowlist = Mock()
        tx._activation_admission = Mock(return_value=SimpleNamespace(identity_sha256="a" * 64, preparation_metadata_sha256="b" * 64, preparation_path=Path("C:/prepared/preparation.json")))
        integer_identity_fields = {"repository_id", "repository_owner_id", "run_id", "run_attempt", "artifact_id", "artifact_service_zip_bytes", "archive_bytes"}
        identity = {name: (1 if name in integer_identity_fields else "x") for name in retention.provenance.TrustedReleaseIdentity.__dataclass_fields__}
        tx._candidate = Mock(return_value=(identity, None, None))
        tx._verify_delivery_reservation = Mock()
        captured: dict[str, object] = {}

        def verify(_envelope, _identity, *, operation, binding, now=None):
            captured["binding"] = binding
            return SimpleNamespace(verification=SimpleNamespace(record_sha256="c" * 64), authorization_id="authorization", retry_key="retry", scope=operation)

        tx._verify_activation_authorization = verify
        tx.store._authority_from_journal.return_value = object()
        tx.store.begin_activation.return_value = {"phase": "validated-intent"}
        migration = retention._default_migration_state()
        migration.update({"required": True, "candidate_inventory_sha256": "d" * 64, "incumbent_inventory_sha256": "e" * 64, "candidate_schema_sha256": "f" * 64, "incumbent_schema_sha256": "0" * 64, "incumbent_runtime_integrity_sha256": "1" * 64, "database_identity_sha256": "2" * 64})
        result = tx.begin(operation_id="operation", retry_key="retry", identity_sha256="a" * 64, preparation_metadata_sha256="b" * 64, envelope={}, rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=migration)
        self.assertEqual(result["phase"], "validated-intent")
        self.assertIsNone(captured["binding"]["migration"]["compatibility"])
        persisted = tx.store.begin_activation.call_args.kwargs["migration"]
        self.assertIn("compatibility", persisted)

        # The routine key may carry an ordinary migration only with the exact
        # automatic backup proof bound into the receiver's activation context.
        tx.trust = SimpleNamespace(routine_key_id="routine-key")
        tx.store.begin_activation.reset_mock()
        backup = {
            "contract": "clashcookies.automatic-migration-backup-proof",
            "version": 1,
            "target_sha": "x",
            "operation_id": "operation",
            "preparation_metadata_sha256": "b" * 64,
            "candidate_inventory_sha256": "d" * 64,
            "candidate_schema_sha256": "f" * 64,
            "database_identity_sha256": "2" * 64,
            "database_observation_sha256": "4" * 64,
            "receipt_id": "a" * 32,
            "backup_id": "20261226T100000000Z-fixture",
            "invocation_id": "5" * 32,
            "backup_sha256": "3" * 64,
            "bytes": 13,
            "created_at": "2026-12-26T10:00:00Z",
            "completed_at": "2026-12-26T10:00:20Z",
            "verified_at": "2026-12-26T10:00:21Z",
            "daily_object_key": "clashcookies-prod/daily/2026/12/26/clashcookies-prod-20261226T100000000Z-fixture.dump.age",
        }
        for delivery, activation_envelope in (({"signature": {"key_id": "routine-key"}}, {}), ({}, {"signature": {"key_id": "routine-key"}})):
            tx.delivery_envelope = delivery
            with self.assertRaisesRegex(Exception, "routine authorization key cannot activate a database migration"):
                tx.begin(operation_id="operation", retry_key="retry", identity_sha256="a" * 64, preparation_metadata_sha256="b" * 64, envelope=activation_envelope, rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=migration)
        tx.delivery_envelope = {"signature": {"key_id": "routine-key"}}
        with patch.object(activation, "_validate_automatic_migration_backup"), patch.object(activation.migrations, "assert_automatic_migration_sql_safe"):
            result = tx.begin(operation_id="operation", retry_key="retry", identity_sha256="a" * 64, preparation_metadata_sha256="b" * 64, envelope={}, rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=migration, automatic_migration_backup=backup, database_observation_sha256="4" * 64)
        self.assertEqual(result["phase"], "validated-intent")
        self.assertEqual(captured["binding"]["automaticMigrationBackup"], backup)
        self.assertEqual(tx.store.begin_activation.call_args.kwargs["automatic_migration_backup"], backup)

        tx.store.begin_activation.reset_mock()
        for field, changed in (("candidate_inventory_sha256", "9" * 64), ("database_identity_sha256", "8" * 64), ("receipt_id", "bad")):
            invalid = {**backup, field: changed}
            with self.subTest(field=field), self.assertRaises(Exception):
                tx.begin(operation_id="operation", retry_key="retry", identity_sha256="a" * 64, preparation_metadata_sha256="b" * 64, envelope={}, rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=migration, automatic_migration_backup=invalid)
        tx.store.begin_activation.assert_not_called()

    def test_receiver_matches_signed_proof_to_fixed_protected_receipt_file(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            receipt_path = root / "backup-receipts" / "deploy-success.json"
            receipt_path.parent.mkdir(mode=0o700)
            now = datetime.now(timezone.utc).replace(microsecond=(datetime.now(timezone.utc).microsecond // 1000) * 1000)
            created = now - timedelta(seconds=20)
            completed = now - timedelta(seconds=5)
            backup_id = created.strftime("%Y%m%dT%H%M%S") + f"{created.microsecond // 1000:03d}Z-fixture"
            daily = f"clashcookies-prod/daily/{created:%Y/%m/%d}/clashcookies-prod-{backup_id}.dump.age"
            receipt = {"contract": "clashcookies.backup-success-receipt", "version": 1, "receiptId": "a" * 32, "invocationId": "6" * 32, "backupId": backup_id,
                       "createdAt": created.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                       "completedAt": completed.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                       "bytes": 13, "sha256": "3" * 64, "databaseIdentitySha256": "4" * 64,
                       "objects": [{"key": daily, "retentionClass": "daily", "bytes": 13, "sha256": "3" * 64}]}
            receipt_path.write_text(json.dumps(receipt, sort_keys=True, separators=(",", ":")), encoding="utf-8")
            receipt_path.chmod(0o640)
            preparation_path = root / "preparation.json"
            preparation_path.write_bytes(b"{}"); preparation_path.chmod(0o600)
            os.utime(preparation_path, (created.timestamp() - 2, created.timestamp() - 2))
            proof = {"contract": "clashcookies.automatic-migration-backup-proof", "version": 1, "target_sha": "e" * 40,
                     "operation_id": "operation", "preparation_metadata_sha256": hashlib.sha256(b"{}").hexdigest(),
                     "candidate_inventory_sha256": "1" * 64, "candidate_schema_sha256": "2" * 64,
                     "database_identity_sha256": "5" * 64, "database_observation_sha256": "4" * 64,
                     "invocation_id": "6" * 32,
                     "receipt_id": "a" * 32, "backup_id": backup_id, "backup_sha256": "3" * 64, "bytes": 13,
                     "created_at": receipt["createdAt"], "completed_at": receipt["completedAt"],
                     "verified_at": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"), "daily_object_key": daily}
            migration = {"required": True, "candidate_inventory_sha256": "1" * 64, "candidate_schema_sha256": "2" * 64, "database_identity_sha256": "5" * 64}
            identity = {"source_sha": "e" * 40}
            with patch.object(activation, "AUTOMATIC_BACKUP_RECEIPT_PATH", receipt_path):
                activation._validate_automatic_migration_backup(proof, migration, identity, operation_id="operation", preparation_metadata_sha256=proof["preparation_metadata_sha256"], database_observation_sha256="4" * 64, preparation_path=preparation_path, now=now)
                receipt_path.unlink()
                with self.assertRaisesRegex(activation.ActivationError, "cannot be opened"):
                    activation._validate_automatic_migration_backup(proof, migration, identity, operation_id="operation", preparation_metadata_sha256=proof["preparation_metadata_sha256"], database_observation_sha256="4" * 64, preparation_path=preparation_path, now=now)

    def test_advance_validates_forward_authority_before_delivery_consumption(self) -> None:
        tx = object.__new__(activation.ActivationTransaction)
        operation = {
            "operation_id": "ordering-test",
            "phase": "authorization-consumed",
            "intent": {},
            "rollback_consumption": None,
        }
        tx.store = Mock()
        tx.store.load.return_value = {"activation_operations": {"ordering-test": operation}}
        tx._locked = lambda: nullcontext()  # type: ignore[method-assign]
        delivery_calls: list[dict[str, object]] = []
        tx._ensure_delivery_consumed = lambda value, **_kwargs: delivery_calls.append(value)  # type: ignore[method-assign]
        tx._consumed_authority = Mock(side_effect=retention.RetentionError("missing forward authority"))

        with self.assertRaises(retention.RetentionError):
            tx.advance("ordering-test", "incumbent-stop-intent")

        self.assertEqual(delivery_calls, [])
        tx._consumed_authority.assert_called_once_with(operation, recovery=False, assume_locked=True)

    def test_rollback_reconciliation_revalidates_durability_on_terminal_retry(self) -> None:
        tx = object.__new__(activation.ActivationTransaction)
        operation = {
            "operation_id": "rollback-durability-test",
            "phase": "successful-rollback",
        }
        tx.store = Mock()
        tx.store.load.return_value = {"activation_operations": {operation["operation_id"]: operation}}
        tx._locked = lambda: nullcontext()  # type: ignore[method-assign]

        result = tx.reconcile_rollback(operation["operation_id"], {})

        self.assertIs(result, operation)
        tx.store._reestablish_state_durability.assert_called_once_with()

    def test_successful_activation_terminal_retry_does_not_reconsume_or_republish(self) -> None:
        tx = object.__new__(activation.ActivationTransaction)
        operation = {
            "operation_id": "activation-terminal-retry",
            "phase": "successful-activation",
            "intent": {},
            "rollback_consumption": None,
            "delivery_consumption": {},
        }
        tx.store = Mock()
        tx.store.load.return_value = {"activation_operations": {operation["operation_id"]: operation}}
        tx._locked = lambda: nullcontext()  # type: ignore[method-assign]
        tx._consumed_authority = Mock(return_value=object())
        tx._ensure_delivery_consumed = Mock()

        result = tx.advance(operation["operation_id"], "successful-activation")

        self.assertIs(result, operation)
        tx._ensure_delivery_consumed.assert_not_called()
        tx.store._reestablish_state_durability.assert_called_once_with()

    def test_completed_restart_rebinds_identity_but_unfinished_retry_does_not(self) -> None:
        store = object.__new__(retention.RetentionStore)
        state = {
            "active_release": "candidate-release",
            "pointer_generation": 9,
            "activation_operations": {
                "restart-test": {
                    "phase": "successful-activation",
                    "candidate_release": "candidate-release",
                    "restart": {
                        "phase": "complete",
                        "expected_pointer_generation": 8,
                        "container_id": "old-container",
                        "image_id": "sha256:old-image",
                        "started_at": "2026-01-01T00:00:00Z",
                        "updated_at": "2026-01-01T00:00:01Z",
                    },
                }
            },
        }
        store.load = lambda: state  # type: ignore[method-assign]
        store._save = Mock()  # type: ignore[method-assign]
        store._reestablish_state_durability = Mock()  # type: ignore[method-assign]

        rebound = retention.RetentionStore.begin_restart(
            store,
            "restart-test",
            container_id="new-container",
            image_id="sha256:new-image",
            assume_locked=True,
        )
        restart = rebound["restart"]
        self.assertEqual(restart["phase"], "intent")
        self.assertEqual(restart["container_id"], "new-container")
        self.assertEqual(restart["image_id"], "sha256:new-image")
        self.assertEqual(restart["expected_pointer_generation"], 9)
        store._reestablish_state_durability.assert_not_called()

        restart["phase"] = "stopped"
        restart["container_id"] = "unfinished-container"
        restart["image_id"] = "sha256:unfinished-image"
        with self.assertRaisesRegex(retention.RetentionError, "restart retry conflicts with durable identity"):
            retention.RetentionStore.begin_restart(
                store,
                "restart-test",
                container_id="substituted-container",
                image_id="sha256:substituted-image",
                assume_locked=True,
            )
        self.assertEqual(restart["phase"], "stopped")
        self.assertEqual(restart["container_id"], "unfinished-container")
        self.assertEqual(restart["image_id"], "sha256:unfinished-image")
        store._reestablish_state_durability.assert_not_called()

    def test_rollback_terminal_commit_persists_pointer_and_progress_together(self) -> None:
        operation_id = "rollback-atomic-commit"
        candidate_release = "a" * 64
        preparation_metadata = "b" * 64
        record_sha = "c" * 64
        state = {
            "pointer_generation": 4,
            "active_release": candidate_release,
            "previous_known_good_release": retention.LEGACY_BASELINE_ID,
            "releases": {candidate_release: {"roles": [], "retired_at": None}},
            "activation_operations": {
                operation_id: {
                    "operation_id": operation_id,
                    "candidate_release": candidate_release,
                    "preparation_metadata_sha256": preparation_metadata,
                    "phase": "rollback-observed",
                    "intent": {},
                    "rollback_kind": "post-activation",
                    "rollback_target": retention.LEGACY_BASELINE_ID,
                    "incumbent_release": candidate_release,
                    "expected_pointer_generation": 3,
                    "rollback_expected_pointer_generation": 4,
                    "authorization_record_sha256": "d" * 64,
                    "authorization_id": "forward-authorization",
                    "retry_key": "forward-retry",
                    "rollback_authorization_record_sha256": record_sha,
                    "rollback_authorization_id": "rollback-authorization",
                    "rollback_retry_key": "rollback-retry",
                    "rollback_consumption": {"state": "consumed"},
                    "observations": {"rollback-observed": {"outcome": "healthy"}},
                    "rollback_progress": {
                        "phase": "health-verified",
                        "expected_pointer_generation": 4,
                        "container_id": "rollback-container",
                        "image_id": "sha256:" + "e" * 64,
                    },
                }
            },
        }
        store = object.__new__(retention.RetentionStore)
        store.load = lambda: state  # type: ignore[method-assign]
        saved: list[dict[str, object]] = []
        store._save = lambda value: saved.append(copy.deepcopy(value))  # type: ignore[method-assign]
        authority = retention._ActivationAuthority(
            operation_id, candidate_release, preparation_metadata, record_sha,
            "rollback-authorization", "rollback-retry", "activation-recovery",
            "consumed", 4, "2026-01-01T00:00:00Z", retention._AUTHORITY_TOKEN,
        )

        result = store.transition_activation(
            operation_id,
            phase="successful-rollback",
            authority=authority,
            assume_locked=True,
            complete_rollback_progress=True,
        )

        self.assertEqual(len(saved), 1)
        persisted = saved[0]
        self.assertEqual(persisted["pointer_generation"], 5)
        self.assertIsNone(persisted["active_release"])
        self.assertEqual(persisted["activation_operations"][operation_id]["phase"], "successful-rollback")
        self.assertEqual(persisted["activation_operations"][operation_id]["rollback_progress"]["phase"], "complete")
        self.assertEqual(result["rollback_progress"]["phase"], "complete")

    def test_post_activation_rollback_restores_prior_previous_known_good_pointer(self) -> None:
        operation_id = "rollback-three-release-history"
        candidate_release = "a" * 64
        incumbent_release = "b" * 64
        prior_previous_release = "c" * 64
        preparation_metadata = "d" * 64
        record_sha = "e" * 64
        state = {
            "pointer_generation": 8,
            "active_release": candidate_release,
            "previous_known_good_release": incumbent_release,
            "releases": {
                candidate_release: {"roles": [], "retired_at": None},
                incumbent_release: {"roles": [], "retired_at": None},
                prior_previous_release: {"roles": ["retired"], "retired_at": "2026-01-01T00:00:00Z"},
            },
            "activation_operations": {
                operation_id: {
                    "operation_id": operation_id,
                    "candidate_release": candidate_release,
                    "preparation_metadata_sha256": preparation_metadata,
                    "phase": "rollback-observed",
                    "intent": {},
                    "rollback_kind": "post-activation",
                    "rollback_target": incumbent_release,
                    "incumbent_release": incumbent_release,
                    "previous_known_good_release": prior_previous_release,
                    "expected_pointer_generation": 7,
                    "rollback_expected_pointer_generation": 8,
                    "authorization_record_sha256": "f" * 64,
                    "authorization_id": "forward-authorization",
                    "retry_key": "forward-retry",
                    "rollback_authorization_record_sha256": record_sha,
                    "rollback_authorization_id": "rollback-authorization",
                    "rollback_retry_key": "rollback-retry",
                    "rollback_consumption": {"state": "consumed"},
                    "observations": {"rollback-observed": {"outcome": "healthy"}},
                    "rollback_progress": {
                        "phase": "health-verified",
                        "expected_pointer_generation": 8,
                        "container_id": "rollback-container",
                        "image_id": "sha256:" + "f" * 64,
                    },
                }
            },
        }
        store = object.__new__(retention.RetentionStore)
        store.load = lambda: state  # type: ignore[method-assign]
        store._save = lambda value: None  # type: ignore[method-assign]
        authority = retention._ActivationAuthority(
            operation_id, candidate_release, preparation_metadata, record_sha,
            "rollback-authorization", "rollback-retry", "activation-recovery",
            "consumed", 8, "2026-01-01T00:00:00Z", retention._AUTHORITY_TOKEN,
        )

        store.transition_activation(
            operation_id,
            phase="successful-rollback",
            authority=authority,
            assume_locked=True,
            complete_rollback_progress=True,
        )

        self.assertEqual(state["active_release"], incumbent_release)
        self.assertEqual(state["previous_known_good_release"], prior_previous_release)
        self.assertEqual(state["releases"][prior_previous_release]["roles"], [])
        self.assertEqual(state["releases"][candidate_release]["roles"], ["retired"])


if __name__ == "__main__":
    unittest.main()
