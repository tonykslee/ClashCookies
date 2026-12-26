from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import shutil
import signal
from types import SimpleNamespace
from unittest.mock import patch
from zipfile import ZipFile
from datetime import datetime, timezone


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


retention = load_module("durable_artifact_retention_test", "durable_artifact_retention.py")
readiness = load_module("vm_readiness_test", "vm_readiness.py")


class DurableRetentionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.repo = self.root / "checkout"
        self.repo.mkdir(mode=0o700)
        self.publication = self.root / "publication"
        self.publication.mkdir(mode=0o700)
        if os.name == "posix":
            self.root.chmod(0o700)
            self.repo.chmod(0o700)
            self.publication.chmod(0o700)
        self.store = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        self.store.initialize()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_migration_observation_phases_have_bounded_progress(self) -> None:
        expected = {"migration-intent": 0, "migration-observed": 1}
        for phase, limit in expected.items():
            with self.subTest(phase=phase):
                self.assertEqual(retention._activation_observation_limit(phase, None, {"incumbent-stop-observed": {}}), limit)

    def release(self, token: str, authorization_envelope: dict[str, object] | None = None) -> tuple[dict[str, object], str]:
        artifact = (token.encode("ascii") * 1024)[:1024]
        source_sha = hashlib.sha256(f"{token}:source".encode("ascii")).hexdigest()[:40]
        producer_revision = hashlib.sha256(f"{token}:producer".encode("ascii")).hexdigest()[:40]
        signer_revision = hashlib.sha256(f"{token}:signer".encode("ascii")).hexdigest()[:40]
        digest = hashlib.sha256(token.encode("ascii")).hexdigest()
        artifact_digest = hashlib.sha256(artifact).hexdigest()
        identity: dict[str, object] = {
            "repository": "tonykslee/ClashCookies", "repository_id": 668452496, "repository_owner_id": 18295450,
            "source_ref": "refs/heads/dev", "source_sha": source_sha, "event": "push",
            "producer_workflow": ".github/workflows/runtime-artifact.yml", "producer_revision": producer_revision,
            "signer_workflow": ".github/workflows/runtime-artifact.yml", "signer_revision": signer_revision,
            "run_id": 1, "run_attempt": 1, "artifact_id": 1, "artifact_name": "runtime-artifact-1-1",
            "artifact_class": "development-runtime-evidence", "artifact_service_zip_sha256": artifact_digest,
            "artifact_service_zip_bytes": len(artifact), "archive_name": f"runtime-{source_sha}.tar.gz",
            "archive_sha256": digest, "archive_bytes": 1, "platform": "linux/amd64", "image": "node:20-bookworm",
            "image_digest": digest, "authorization_context": "development",
        }
        identity_digest = retention.identity_digest(identity)
        path = self.publication / f"release-{identity_digest}"
        path.mkdir(mode=0o700)
        (path / "identity.json").write_text(json.dumps(identity, sort_keys=True, separators=(",", ":")), encoding="utf-8")
        (path / "artifact-service.zip").write_bytes(artifact)
        if authorization_envelope is not None:
            (path / "authorization-envelope.json").write_bytes(retention.provenance._canonical_json(authorization_envelope) + b"\n")
        if os.name == "posix":
            (path / "identity.json").chmod(0o600)
            (path / "artifact-service.zip").chmod(0o600)
            if authorization_envelope is not None:
                (path / "authorization-envelope.json").chmod(0o600)
        self.store.register_delivery(identity, path)
        return identity, identity_digest

    def synthetic_pointer_for_retention_fixture(self, identity_sha256: str) -> None:
        """Set pointer metadata for retention-only tests; not an activation path."""
        state = self.store.load()
        old_active = state["active_release"]
        old_previous = state["previous_known_good_release"]
        if old_previous not in (None, retention.LEGACY_BASELINE_ID, old_active):
            previous_record = state["releases"][old_previous]
            previous_record["roles"] = ["retired"]
            previous_record["retired_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        if old_active and old_active != identity_sha256:
            state["releases"][old_active]["roles"] = []
        state["active_release"] = identity_sha256
        state["previous_known_good_release"] = old_active or retention.LEGACY_BASELINE_ID
        state["releases"][identity_sha256]["roles"] = []
        state["releases"][identity_sha256]["retired_at"] = None
        state["pointer_generation"] += 1
        self.store._save(state)

    def test_first_legacy_baseline_is_distinct_and_protected(self) -> None:
        state = self.store.load()
        self.assertEqual(state["previous_known_good_release"], retention.LEGACY_BASELINE_ID)
        self.assertFalse(state["legacy_baseline"]["authenticated"])
        self.assertTrue(state["legacy_baseline"]["protected"])

    def test_raid_compatibility_persists_and_legacy_migration_shape_reloads(self) -> None:
        _, candidate = self.release("compatibility-state")
        state = self.store.load()
        operation = self._durable_terminal_operation("compatibility-state-operation", candidate, None, state["pointer_generation"])
        operation["migration"]["compatibility"] = {"contract": retention.MIGRATION_COMPATIBILITY_CONTRACT, "version": 1, "migration_name": "20260508110000_add_raid_intel_layout_marks", "database_checksum": "1" * 64, "observed_layout": "candidate", "compatible_runtimes": ["incumbent", "candidate"], "database_migration_required": False}
        state["releases"][candidate]["roles"] = []
        state["activation_operations"][operation["operation_id"]] = operation
        state["active_release"] = candidate
        state["previous_known_good_release"] = retention.LEGACY_BASELINE_ID
        state["pointer_generation"] += 1
        self.store._save(state)
        reloaded = self.store.load()
        self.assertEqual(reloaded["activation_operations"][operation["operation_id"]]["migration"]["compatibility"]["database_checksum"], "1" * 64)
        legacy = self.store.load()
        legacy["activation_operations"][operation["operation_id"]]["migration"].pop("compatibility")
        self.store._save(legacy)
        self.assertNotIn("compatibility", self.store.load()["activation_operations"][operation["operation_id"]]["migration"])
        pre_backup_proof = self.store.load()
        pre_backup_proof["activation_operations"][operation["operation_id"]].pop("automatic_migration_backup")
        self.store._save(pre_backup_proof)
        reloaded_pre_backup_proof = self.store.load()["activation_operations"][operation["operation_id"]]
        self.assertIsNone(reloaded_pre_backup_proof["automatic_migration_backup"])
        oldest = self.store.load()
        old_operation = oldest["activation_operations"][operation["operation_id"]]
        for field in ("execution_mode", "observation_history", "restart", "rollback_progress", "migration", "delivery_authorization", "automatic_migration_backup"):
            old_operation.pop(field, None)
        self.store._save(oldest)
        normalized = self.store.load()["activation_operations"][operation["operation_id"]]
        self.assertEqual(normalized["migration"]["required"], False)
        self.assertIsNone(normalized["automatic_migration_backup"])

    def test_activation_history_retirement_preserves_evidence_beyond_eight_operations(self) -> None:
        state = {
            "active_release": None,
            "previous_known_good_release": retention.LEGACY_BASELINE_ID,
            "retired_activation_history": {},
            "activation_operations": {},
            "releases": {},
        }
        for index in range(retention.MAX_ACTIVATION_OPERATIONS):
            candidate = f"{index + 1:064x}"
            operation_id = f"capacity-{index}"
            state["releases"][candidate] = {}
            state["activation_operations"][operation_id] = {
                "operation_id": operation_id,
                "candidate_release": candidate,
                "rollback_target": retention.LEGACY_BASELINE_ID,
                "phase": "successful-activation",
                "restart": {"phase": "complete"},
                "rollback_progress": {"phase": "complete"},
                "authorization_record_sha256": f"{index + 10:064x}",
                "rollback_authorization_record_sha256": None,
                "forward_consumption": {"record_sha256": f"{index + 20:064x}"},
                "migration": {"outcome": "applied", "candidate_inventory_sha256": f"{index + 30:064x}"},
                "updated_at": f"2026-01-01T00:00:{index:02d}Z",
            }
        with patch.object(self.store, "load", return_value=state), patch.object(self.store, "_save") as save:
            retired = self.store.retire_activation_history()
        self.assertEqual(retired, ["capacity-0"])
        self.assertEqual(len(state["activation_operations"]), retention.MAX_ACTIVATION_OPERATIONS - 1)
        self.assertEqual(state["retired_activation_history"]["capacity-0"]["forward_consumption"]["record_sha256"], f"{20:064x}")
        self.assertEqual(state["retired_activation_history"]["capacity-0"]["migration"]["outcome"], "applied")
        save.assert_called_once()

    def test_retired_history_capacity_compacts_to_a_digest_chain(self) -> None:
        state = {
            "active_release": None,
            "previous_known_good_release": retention.LEGACY_BASELINE_ID,
            "retired_activation_history": {
                f"retired-{index}": {
                    "operation_id": f"retired-{index}",
                    "candidate_release": f"{index + 100:064x}",
                    "phase": "successful-activation",
                    "authorization_record_sha256": f"{index + 200:064x}",
                    "rollback_authorization_record_sha256": None,
                    "forward_consumption": {"record_sha256": f"{index + 300:064x}"},
                    "delivery_consumption": {"record_sha256": f"{index + 400:064x}"},
                    "rollback_consumption": None,
                    "migration": {"evidence_sha256": f"{index + 500:064x}"},
                    "updated_at": f"2026-01-01T00:00:{index:02d}Z",
                }
                for index in range(retention.MAX_RETIRED_ACTIVATION_HISTORY)
            },
            "retired_activation_archive": {
                "contract": retention.RETIRED_ACTIVATION_ARCHIVE_CONTRACT,
                "version": retention.RETIRED_ACTIVATION_ARCHIVE_VERSION,
                "count": 0,
                "head_sha256": "0" * 64,
                "last_operation_id": None,
            },
            "activation_operations": {
                "new-operation": {
                    "operation_id": "new-operation",
                    "candidate_release": "f" * 64,
                    "rollback_target": retention.LEGACY_BASELINE_ID,
                    "phase": "successful-activation",
                    "restart": {"phase": "complete"},
                    "rollback_progress": {"phase": "complete"},
                    "authorization_record_sha256": "a" * 64,
                    "rollback_authorization_record_sha256": None,
                    "forward_consumption": None,
                    "delivery_consumption": None,
                    "delivery_authorization": None,
                    "migration": {"evidence_sha256": None},
                    "updated_at": "2026-02-01T00:00:00Z",
                }
            },
            "releases": {},
        }
        with patch.object(self.store, "load", return_value=state), patch.object(self.store, "_save"):
            retired = self.store.retire_activation_history()
        self.assertEqual(retired, ["new-operation"])
        self.assertEqual(len(state["retired_activation_history"]), retention.MAX_RETIRED_ACTIVATION_HISTORY)
        self.assertEqual(state["retired_activation_archive"]["count"], 1)
        self.assertEqual(state["retired_activation_archive"]["last_operation_id"], "retired-0")

    def test_retired_history_detaches_obsolete_refs_but_keeps_exact_recovery_candidate(self) -> None:
        incumbent = "a" * 64
        previous = "b" * 64
        rollback = "c" * 64
        candidate = "d" * 64
        references = retention.RetentionStore._activation_reference_set({
            "activation_operations": {},
            "retired_activation_history": {
                "operation": {
                    "incumbent_release": incumbent,
                    "previous_known_good_release": previous,
                    "rollback_target": rollback,
                    "candidate_release": candidate,
                    "delivery_consumption": {"record_sha256": "e" * 64},
                    "delivery_authorization": {"record": {}},
                }
            },
        })
        self.assertTrue({incumbent, previous, rollback}.isdisjoint(references))
        self.assertNotIn(candidate, references)
        missing_delivery_authorization = retention.RetentionStore._activation_reference_set({
            "activation_operations": {},
            "retired_activation_history": {
                "operation": {
                    "candidate_release": candidate,
                    "delivery_consumption": {"record_sha256": "e" * 64},
                    "delivery_authorization": None,
                }
            },
        })
        self.assertEqual(missing_delivery_authorization, {candidate})

    def _durable_terminal_operation(self, operation_id: str, candidate: str, incumbent: str | None, generation: int) -> dict[str, object]:
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        subject = incumbent or retention.LEGACY_BASELINE_ID
        # The retention validator now checks that delivery consumption remains
        # bound to retained authorization evidence, including after the
        # activation operation is moved to retired history.  This isolated
        # fixture is deliberately not an operational authorization flow, but
        # it still carries the minimum canonical record needed to exercise the
        # durable evidence binding.
        record = {"authorization": {"authorization_id": operation_id, "retry_key": operation_id, "scope": "forward-release"}}
        envelope_path = self.publication / f"release-{candidate}" / "authorization-envelope.json"
        envelope_path.write_bytes(retention.provenance._canonical_json({"record": record}) + b"\n")
        record_sha256 = hashlib.sha256(retention.provenance._canonical_json(record)).hexdigest()
        observations = {}
        for phase, outcome, subject_name in (("incumbent-stop-observed", "stopped", "incumbent"), ("candidate-start-observed", "started", "candidate"), ("candidate-health-verified", "healthy", "candidate")):
            observations[phase] = {"contract": "clashcookies.activation-observation", "version": 1, "source": "isolated-test-harness", "phase": phase, "outcome": outcome, "operation_id": operation_id, "candidate_release": candidate, "runtime_identity_sha256": candidate, "subject": subject_name, "subject_release": candidate if subject_name == "candidate" else subject, "details": {"subject": subject_name, "subject_release": candidate if subject_name == "candidate" else subject}}
        consumption = {"operation_id": operation_id, "candidate_release": candidate, "preparation_metadata_sha256": "b" * 64, "record_sha256": record_sha256, "authorization_id": operation_id, "retry_key": operation_id, "scope": "activation-forward", "state": "consumed", "pointer_generation": generation, "observed_at": now}
        return {"contract": "clashcookies.durable-activation-transaction", "version": 1, "operation_id": operation_id, "retry_key": operation_id, "candidate_release": candidate, "preparation_metadata_sha256": "b" * 64, "authorization_record_sha256": record_sha256, "authorization_id": operation_id, "authorization_scope": "activation-forward", "incumbent_release": incumbent, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "rollback_target": subject, "rollback_kind": None, "rollback_authorization_record_sha256": None, "rollback_authorization_id": None, "rollback_retry_key": None, "expected_pointer_generation": generation, "rollback_expected_pointer_generation": None, "forward_consumption": consumption, "rollback_consumption": None, "delivery_consumption": {**consumption, "scope": "forward-release"}, "delivery_authorization": {"record": record}, "runtime_identity_sha256": candidate, "execution_mode": "isolated-test", "phase": "successful-activation", "intent": {"contract": "clashcookies.durable-activation-intent", "version": 1, "operation_id": operation_id, "retry_key": operation_id, "candidate_release": candidate, "preparation_metadata_sha256": "b" * 64, "authorization_record_sha256": record_sha256, "incumbent_release": incumbent, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "rollback_target": subject, "expected_pointer_generation": generation, "execution_mode": "isolated-test"}, "observations": observations, "observation_history": {}, "restart": None, "rollback_progress": None, "migration": retention._default_migration_state(), "started_at": now, "updated_at": now}

    def test_ninth_successful_activation_is_durable_and_cleanup_eligible(self) -> None:
        candidates = [
            self.release(
                f"capacity-real-{index}",
                {"record": {"authorization": {"authorization_id": f"capacity-real-{index}", "retry_key": f"capacity-real-{index}", "scope": "forward-release"}}},
            )[1]
            for index in range(9)
        ]
        state = self.store.load()
        for digest in candidates:
            state["releases"][digest]["roles"] = ["retired"]
            state["releases"][digest]["retired_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        active = None
        previous = retention.LEGACY_BASELINE_ID
        for index, digest in enumerate(candidates):
            if len(state["activation_operations"]) >= retention.MAX_ACTIVATION_OPERATIONS:
                self.store._save(state)
                self.store.retire_activation_history()
                state = self.store.load()
            if active not in (None, retention.LEGACY_BASELINE_ID):
                state["releases"][active]["roles"] = []
                state["releases"][active]["retired_at"] = None
            if previous not in (None, retention.LEGACY_BASELINE_ID, active):
                state["releases"][previous]["roles"] = ["retired"]
                state["releases"][previous]["retired_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            state["releases"][digest]["roles"] = []
            state["releases"][digest]["retired_at"] = None
            operation = self._durable_terminal_operation(f"capacity-real-{index}", digest, active, state["pointer_generation"])
            state["activation_operations"][operation["operation_id"]] = operation
            state["active_release"] = digest
            state["previous_known_good_release"] = active or retention.LEGACY_BASELINE_ID
            state["pointer_generation"] += 1
            active, previous = digest, active or retention.LEGACY_BASELINE_ID
            self.store._save(state)
            state = self.store.load()
        self.assertEqual(len(state["activation_operations"]), retention.MAX_ACTIVATION_OPERATIONS)
        self.assertEqual(len(state["retired_activation_history"]), 1)
        retired = next(iter(state["retired_activation_history"].values()))
        self.assertEqual(retired["phase"], "successful-activation")
        self.assertEqual(retired["forward_consumption"]["state"], "consumed")
        self.assertEqual(state["releases"][retired["candidate_release"]]["roles"], ["retired"])
        prepared_root = self.root / "prepared"
        prepared_root.mkdir(mode=0o700)
        obsolete = candidates[0]
        before_cleanup = self.store.load()
        pre_retirement_refs = retention.RetentionStore._activation_reference_set(before_cleanup)
        self.assertIn(obsolete, pre_retirement_refs)
        prepared_path = prepared_root / f"candidate-{obsolete}"
        prepared_path.mkdir(mode=0o700)
        (prepared_path / "runtime").mkdir(mode=0o700)
        (prepared_path / "runtime" / "package.json").write_text("{}\n", encoding="utf-8")
        (prepared_path / "runtime" / "package.json").chmod(0o644)
        if os.name == "posix":
            (prepared_path / "runtime" / "node_modules").mkdir(mode=0o755)
            os.symlink("../package.json", prepared_path / "runtime" / "node_modules" / "package-link")
        metadata = {"candidate": {"identity_sha256": obsolete, "runtime_path": str(prepared_path / "runtime")}}
        metadata_bytes = retention.provenance._canonical_json(metadata) + b"\n"
        (prepared_path / "preparation.json").write_bytes(metadata_bytes)
        state["operations"][f"prepared-{obsolete}"] = {"release_sha256": obsolete, "kind": "immutable-runtime-preparation", "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "phase": "completed", "metadata_sha256": hashlib.sha256(metadata_bytes).hexdigest()}
        self.store._save(state)
        if os.name != "posix":
            self.skipTest("destructive prepared-runtime cleanup requires POSIX descriptor safety")
        cleanup = self.store.garbage_collect_coordinated(prepared_root, execute=True)
        self.assertIn(obsolete, cleanup["prepared"]["deleted"])
        self.assertIn(obsolete, cleanup["publication"]["deleted"])
        after_cleanup = self.store.load()
        post_retirement_refs = retention.RetentionStore._activation_reference_set(after_cleanup)
        live_pointer_refs = {value for value in (after_cleanup["active_release"], after_cleanup["previous_known_good_release"]) if isinstance(value, str) and value != retention.LEGACY_BASELINE_ID}
        self.assertTrue((post_retirement_refs | live_pointer_refs).isdisjoint(cleanup["publication"]["deleted"]))
        self.assertNotIn(obsolete, post_retirement_refs | live_pointer_refs)
        self.assertFalse((prepared_root / f"candidate-{obsolete}").exists())
        self.assertFalse((self.publication / f"release-{obsolete}").exists())
        self.assertNotIn(f"prepared-{obsolete}", after_cleanup["operations"])
        self.assertEqual(after_cleanup["retired_activation_history"][retired["operation_id"]]["delivery_authorization"], retired["delivery_authorization"])
        self.assertEqual(after_cleanup["prepared_gc_transactions"], {})
        reloaded_store = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        reloaded = reloaded_store.load()
        self.assertEqual(reloaded["generation"], after_cleanup["generation"])
        _, continued = self.release("post-cleanup")
        self.synthetic_pointer_for_retention_fixture(continued)
        self.assertEqual(self.store.load()["active_release"], continued)

    def test_prepared_cleanup_rejects_unknown_or_substituted_material_without_dry_run_mutation(self) -> None:
        _, registered = self.release("registered")
        prepared_root = self.root / "prepared"
        prepared_root.mkdir(mode=0o700)
        unknown = "f" * 64
        (prepared_root / f"candidate-{unknown}").mkdir(mode=0o700)
        before = self.store.load()
        dry = self.store.garbage_collect_prepared(prepared_root)
        self.assertIn({"prepared_path": f"candidate-{unknown}", "reason": "unregistered-prepared-runtime"}, dry["unknown"])
        self.assertEqual(self.store.load()["generation"], before["generation"])

        registered_path = prepared_root / f"candidate-{registered}"
        registered_path.mkdir(mode=0o700)
        (registered_path / "runtime").mkdir(mode=0o700)
        metadata = {"candidate": {"identity_sha256": registered, "runtime_path": str(registered_path / "runtime")}}
        metadata_bytes = retention.provenance._canonical_json(metadata) + b"\n"
        (registered_path / "preparation.json").write_bytes(metadata_bytes)
        state = self.store.load()
        state["releases"][registered]["roles"] = ["retired"]
        state["releases"][registered]["retired_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        state["operations"][f"prepared-{registered}"] = {"release_sha256": registered, "kind": "immutable-runtime-preparation", "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "phase": "completed", "metadata_sha256": hashlib.sha256(metadata_bytes).hexdigest()}
        self.store._save(state)
        marker = self.store.load()
        path_stat = os.lstat(registered_path)
        root_stat = os.lstat(prepared_root)
        marker["prepared_gc_transactions"][registered] = {"release_sha256": registered, "prepared_path": registered_path.name, "owner": {"st_dev": path_stat.st_dev, "st_ino": path_stat.st_ino, "st_uid": path_stat.st_uid}, "root_owner": {"st_dev": root_stat.st_dev, "st_ino": root_stat.st_ino, "st_uid": root_stat.st_uid}, "metadata_sha256": hashlib.sha256(metadata_bytes).hexdigest(), "phase": "deleting", "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
        self.store._save(marker)
        substituted = registered_path.with_name(registered_path.name + "-substituted")
        registered_path.rename(substituted)
        registered_path.mkdir(mode=0o700)
        with self.assertRaises(retention.RetentionError):
            self.store.garbage_collect_prepared(prepared_root, execute=True)
        if os.name == "posix":
            shutil.rmtree(substituted)
            shutil.rmtree(registered_path)
            recovered = self.store.garbage_collect_prepared(prepared_root, execute=True)
            self.assertEqual(recovered["recovered"], [registered])
            self.assertEqual(self.store.load()["prepared_gc_transactions"], {})

    def test_prepared_cleanup_recovers_after_metadata_loss_and_unlinks_owned_symlinks(self) -> None:
        if os.name != "posix":
            self.skipTest("descriptor-safe prepared-runtime cleanup requires POSIX")
        _, digest = self.release("metadata-loss")
        prepared_root = self.root / "prepared"
        prepared_root.mkdir(mode=0o700)
        prepared_path = prepared_root / f"candidate-{digest}"
        prepared_path.mkdir(mode=0o700)
        runtime = prepared_path / "runtime"
        (runtime / "node_modules").mkdir(mode=0o755, parents=True)
        (runtime / "package.json").write_text("{}\n", encoding="utf-8")
        (runtime / "package.json").chmod(0o644)
        os.symlink("../package.json", runtime / "node_modules" / "package-link")
        metadata = {"candidate": {"identity_sha256": digest, "runtime_path": str(runtime)}}
        metadata_bytes = retention.provenance._canonical_json(metadata) + b"\n"
        (prepared_path / "preparation.json").write_bytes(metadata_bytes)
        state = self.store.load()
        state["releases"][digest]["roles"] = ["retired"]
        state["releases"][digest]["retired_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        state["operations"][f"prepared-{digest}"] = {"release_sha256": digest, "kind": "immutable-runtime-preparation", "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "phase": "completed", "metadata_sha256": hashlib.sha256(metadata_bytes).hexdigest()}
        self.store._save(state)
        shutil.rmtree(self.publication / f"release-{digest}")
        def interrupt(prepared_root_arg, path_arg, root_owner_arg, owner_arg):
            (path_arg / "preparation.json").unlink()
            raise retention.RetentionError("simulated interruption after metadata deletion")

        with patch.object(self.store, "_delete_owned_prepared", side_effect=interrupt):
            with self.assertRaises(retention.RetentionError):
                self.store.garbage_collect_prepared(prepared_root, execute=True)
        self.assertTrue(self.store.load()["prepared_gc_transactions"][digest]["metadata_sha256"])
        cleanup = self.store.garbage_collect_prepared(prepared_root, execute=True)
        self.assertEqual(cleanup["deleted"], [digest])
        self.assertFalse(prepared_path.exists())

    def test_active_previous_pending_and_recovery_releases_are_never_gc_candidates(self) -> None:
        _, first = self.release("a")
        _, second = self.release("b")
        _, third = self.release("c")
        _, fourth = self.release("d")
        self.synthetic_pointer_for_retention_fixture(first)
        self.synthetic_pointer_for_retention_fixture(second)
        self.store.mark_operation("recover-1", fourth, kind="delivery", recovery_required=True)
        dry_run = self.store.garbage_collect()
        self.assertNotIn(first, dry_run["candidates"])
        self.assertNotIn(second, dry_run["candidates"])
        self.assertNotIn(third, dry_run["candidates"])
        self.assertNotIn(fourth, dry_run["candidates"])
        self.assertEqual(dry_run["candidates"], [])

    def test_completed_preparation_keeps_release_protected_and_records_phase(self) -> None:
        identity, digest = self.release("prepared")
        operation = f"prepare-{digest}"
        self.store.mark_operation(operation, digest, kind="immutable-runtime-preparation", phase="admission-approved")
        self.store.update_operation(operation, phase="legacy-registered")
        # A restart re-enters through the idempotent admission marker without
        # moving the durable operation phase backward.
        self.store.mark_operation(operation, digest, kind="immutable-runtime-preparation", phase="admission-approved")
        self.store.update_operation(operation, phase="candidate-published")
        self.store.update_operation(operation, phase="completed", metadata_sha256="a" * 64)
        state = self.store.load()
        self.assertEqual(state["operations"][operation]["phase"], "completed")
        self.assertEqual(state["operations"][operation]["metadata_sha256"], "a" * 64)
        self.assertIn("prepared", state["releases"][digest]["roles"])
        self.assertNotIn("in-flight", state["releases"][digest]["roles"])
        self.assertNotIn(digest, self.store.garbage_collect()["candidates"])
        self.store.register_delivery(identity, self.publication / f"release-{digest}")

    def test_retired_release_is_dry_run_then_bounded_deleted(self) -> None:
        _, first = self.release("a")
        _, second = self.release("b")
        _, third = self.release("c")
        self.synthetic_pointer_for_retention_fixture(first)
        self.synthetic_pointer_for_retention_fixture(second)
        self.synthetic_pointer_for_retention_fixture(third)
        self.store.retire(first)
        dry_run = self.store.garbage_collect()
        self.assertEqual(dry_run["candidates"], [first])
        self.assertTrue((self.publication / f"release-{first}").exists())
        if os.name != "posix":
            with self.assertRaises(retention.RetentionError):
                self.store.garbage_collect(execute=True, max_deletions=1)
            return
        executed = self.store.garbage_collect(execute=True, max_deletions=1)
        self.assertEqual(executed["deleted"], [first])
        self.assertFalse((self.publication / f"release-{first}").exists())
        self.assertTrue((self.publication / retention.LOCK_FILENAME).exists())

    def test_unknown_or_conflicting_material_is_retained(self) -> None:
        unknown = self.publication / ("release-" + "0" * 64)
        unknown.mkdir()
        (unknown / "identity.json").write_text("{}", encoding="utf-8")
        if os.name != "posix":
            with self.assertRaises(retention.RetentionError):
                self.store.garbage_collect(execute=True)
            return
        result = self.store.garbage_collect(execute=True)
        self.assertEqual(result["deleted"], [])
        self.assertTrue(unknown.exists())
        self.assertIn({"publication": unknown.name, "reason": "unknown-or-ambiguous-ownership"}, result["unknown"])

    @unittest.skipUnless(os.name == "posix", "Linux ownership and permission regression")
    def test_gc_preserves_release_with_unsafe_private_permissions(self) -> None:
        _, digest = self.release("unsafe")
        _, next_digest = self.release("unsafe-next")
        self.synthetic_pointer_for_retention_fixture(digest)
        self.synthetic_pointer_for_retention_fixture(next_digest)
        release_path = self.publication / f"release-{digest}"
        release_path.chmod(0o755)
        result = self.store.garbage_collect(execute=True)
        self.assertNotIn(digest, result["deleted"])
        self.assertIn({"publication": release_path.name, "reason": "unknown-or-ambiguous-ownership"}, result["unknown"])
        self.assertTrue(release_path.exists())

    def test_storage_rejects_negative_admission_inputs(self) -> None:
        with self.assertRaises(retention.RetentionError):
            retention.assess_storage([self.publication], temporary_bytes=-1, persistent_bytes=0)

    def test_missing_state_requires_explicit_initialization_and_existing_material_is_not_adopted(self) -> None:
        self.store.state_path.unlink()
        with self.assertRaisesRegex(retention.RetentionError, "missing"):
            self.store.load()
        self.store.initialize()
        _, digest = self.release("adopt")
        self.store.state_path.unlink()
        restarted = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        with self.assertRaisesRegex(retention.RetentionError, "missing"):
            restarted.initialize()
        self.assertTrue((self.publication / f"release-{digest}").exists())

    def test_retirement_requires_explicit_protection_reconciliation(self) -> None:
        _, digest = self.release("reconcile")
        with self.assertRaisesRegex(retention.RetentionError, "actual authorization or recovery reconciliation"):
            self.store.retire(digest)
        self.assertEqual(self.store.load()["releases"][digest]["roles"], ["pending"])

    @unittest.skipUnless(os.name == "posix", "GC interruption recovery requires POSIX destructive-operation semantics")
    def test_interrupted_gc_is_recovery_protected_and_reconciled_after_restart(self) -> None:
        _, first = self.release("gc-a")
        _, second = self.release("gc-b")
        _, third = self.release("gc-c")
        self.synthetic_pointer_for_retention_fixture(first)
        self.synthetic_pointer_for_retention_fixture(second)
        self.synthetic_pointer_for_retention_fixture(third)
        self.store.retire(first)
        with patch.object(self.store, "_delete_owned_release", side_effect=retention.RetentionError("simulated pre-delete interruption")):
            with self.assertRaises(retention.RetentionError):
                self.store.garbage_collect(execute=True, max_deletions=1)
        restarted = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        before_dry_run = restarted.state_path.read_bytes()
        result = restarted.garbage_collect()
        self.assertEqual(restarted.state_path.read_bytes(), before_dry_run)
        self.assertNotIn(first, result["candidates"])
        self.assertIn(first, result["protected"])
        self.assertEqual(restarted.load()["releases"][first]["roles"], ["retired"])
        recovery = restarted.recover()
        self.assertEqual(recovery["recovered"], [first])
        self.assertIn("recovery-protected", restarted.load()["releases"][first]["roles"])
        owner = restarted.load()["gc_transactions"][first]["owner"]
        shutil.rmtree(self.publication / f"release-{first}")
        restarted = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        before_missing_dry_run = restarted.state_path.read_bytes()
        restarted.garbage_collect()
        self.assertEqual(restarted.state_path.read_bytes(), before_missing_dry_run)
        self.assertIn(first, restarted.load()["releases"])
        with self.assertRaises(retention.RetentionError):
            restarted.acknowledge_gc_deletion(first, {**owner, "st_ino": owner["st_ino"] + 1})
        restarted.acknowledge_gc_deletion(first, owner)
        self.assertNotIn(first, restarted.load()["releases"])

    @unittest.skipUnless(os.name == "posix", "process termination recovery requires POSIX")
    def test_gc_process_termination_leaves_durable_recovery_state(self) -> None:
        _, first = self.release("sigkill-a")
        _, second = self.release("sigkill-b")
        _, third = self.release("sigkill-c")
        self.synthetic_pointer_for_retention_fixture(first)
        self.synthetic_pointer_for_retention_fixture(second)
        self.synthetic_pointer_for_retention_fixture(third)
        child_code = "import os, sys; sys.path.insert(0, sys.argv[1]); import durable_artifact_retention as r; s=r.RetentionStore(__import__('pathlib').Path(sys.argv[2]), repository_root=__import__('pathlib').Path(sys.argv[3]), require_durable=False); s._delete_owned_release=lambda *args: os.kill(os.getpid(), 9); s.garbage_collect(execute=True, max_deletions=1)"
        process = subprocess.run([sys.executable, "-c", child_code, str(ROOT / "scripts"), str(self.publication), str(self.repo)], check=False)
        self.assertEqual(process.returncode, -signal.SIGKILL)
        restarted = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        before_dry_run = restarted.state_path.read_bytes()
        result = restarted.garbage_collect()
        self.assertEqual(restarted.state_path.read_bytes(), before_dry_run)
        self.assertNotIn(first, result["candidates"])
        restarted.recover()
        self.assertIn("recovery-protected", restarted.load()["releases"][first]["roles"])

    @unittest.skipUnless(os.name == "posix", "inode admission regression requires POSIX statvfs")
    def test_inode_exhaustion_blocks_admission(self) -> None:
        with patch.object(retention.os, "statvfs", return_value=SimpleNamespace(f_bavail=10**9, f_frsize=1, f_favail=0)):
            assessment = retention.assess_storage([self.publication], temporary_bytes=1, persistent_bytes=1)
        self.assertEqual(assessment.status, "BLOCKED")

    def test_arbitrary_private_pass_evidence_is_not_readiness_pass(self) -> None:
        evidence = self.root / "health.json"
        evidence.write_text(json.dumps({"status": "PASS"}), encoding="utf-8")
        if os.name == "posix":
            evidence.chmod(0o600)
        finding = readiness._evidence_finding("runtime-health", str(evidence), required=False)
        self.assertEqual(finding.status, "UNKNOWN")

    def test_forged_complete_readiness_evidence_is_not_pass(self) -> None:
        evidence = self.root / "forged-health.json"
        evidence.write_text(json.dumps({"contract": "clashcookies.vm-readiness-evidence", "version": 1, "status": "PASS", "authenticated": True, "subject_sha256": "a" * 64, "observed_at": datetime.now(timezone.utc).isoformat(), "source": "clashcookies:forged"}), encoding="utf-8")
        if os.name == "posix":
            evidence.chmod(0o600)
        finding = readiness._evidence_finding("runtime-health", str(evidence), required=False)
        self.assertEqual(finding.status, "UNKNOWN")

    @unittest.skipUnless(os.environ.get("CC_REAL_RETENTION_OFFLINE") == "1", "mandatory real retained offline verification requires Linux CI evidence")
    def test_real_retained_offline_verification_after_operational_delivery(self) -> None:
        self.assertEqual(os.name, "posix")
        trusted_root = Path(os.environ["CC_RETENTION_TRUSTED_ROOT"])
        publication = Path(os.environ["CC_RETENTION_PUBLICATION_CAPTURE"])
        identity = json.loads(Path(os.environ["CC_RETENTION_EXPECTED_IDENTITY"]).read_text(encoding="utf-8"))
        identity_sha256 = retention.identity_digest(identity)
        self.assertTrue((publication / f"release-{identity_sha256}").is_dir(), "captured publication is not the operationally delivered release")
        store = retention.RetentionStore(publication, repository_root=Path(os.environ["CC_RETENTION_REPOSITORY_ROOT"]), require_durable=False)
        receipt = store.verify_retained_offline(identity_sha256, trusted_root=trusted_root, trusted_root_version=os.environ["CC_RETENTION_TRUSTED_ROOT_VERSION"])
        self.assertEqual(receipt["status"], "verified-provenance-only")
        self.assertTrue(receipt["authenticated"])

    def test_atomic_metadata_generation_and_malformed_state_fail_closed(self) -> None:
        _, digest = self.release("a")
        _, next_digest = self.release("a-next")
        _, final_digest = self.release("a-final")
        self.synthetic_pointer_for_retention_fixture(digest)
        self.synthetic_pointer_for_retention_fixture(next_digest)
        self.synthetic_pointer_for_retention_fixture(final_digest)
        first = self.store.load()["generation"]
        self.store.retire(digest)
        self.assertGreater(self.store.load()["generation"], first)
        self.store.state_path.write_text("{\"contract\":\"wrong\"}", encoding="utf-8")
        with self.assertRaises(retention.RetentionError):
            self.store.load()

    def test_terminal_transaction_rejects_substituted_historical_observation(self) -> None:
        _, digest = self.release("historical-observation")
        state = self.store.load()
        state["releases"][digest]["roles"] = ["recovery-protected"]
        operation_id = "historical-observation-test"
        preparation_digest = "a" * 64
        authorization_digest = "b" * 64
        now = state["updated_at"]
        state["activation_operations"][operation_id] = {
            "contract": "clashcookies.durable-activation-transaction", "version": 1,
            "operation_id": operation_id, "retry_key": "retry",
            "candidate_release": digest, "preparation_metadata_sha256": preparation_digest,
            "authorization_record_sha256": authorization_digest, "authorization_id": "authorization",
            "authorization_scope": "activation-forward", "incumbent_release": None,
            "previous_known_good_release": retention.LEGACY_BASELINE_ID, "rollback_target": retention.LEGACY_BASELINE_ID,
            "rollback_kind": None, "rollback_authorization_record_sha256": None,
            "rollback_authorization_id": None, "rollback_retry_key": None,
            "expected_pointer_generation": state["pointer_generation"], "rollback_expected_pointer_generation": None,
            "forward_consumption": None, "rollback_consumption": None, "delivery_consumption": None,
            "runtime_identity_sha256": digest, "phase": "validated-intent",
            "intent": {
                "contract": "clashcookies.durable-activation-intent", "version": 1,
                "operation_id": operation_id, "retry_key": "retry", "candidate_release": digest,
                "preparation_metadata_sha256": preparation_digest, "authorization_record_sha256": authorization_digest,
                "incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID,
                "rollback_target": retention.LEGACY_BASELINE_ID, "expected_pointer_generation": state["pointer_generation"],
            },
            "observations": {
                "incumbent-stop-observed": {
                    "contract": "clashcookies.activation-observation", "version": 1,
                    "source": "isolated-test-harness", "phase": "incumbent-stop-observed", "outcome": "stopped",
                    "operation_id": operation_id, "candidate_release": digest, "runtime_identity_sha256": digest,
                    "subject": "candidate", "subject_release": digest,
                    "details": {"subject": "candidate", "subject_release": digest},
                },
            },
            "started_at": now, "updated_at": now,
        }
        self.store.state_path.write_bytes(retention._canonical(state) + b"\n")

        with self.assertRaisesRegex(retention.RetentionError, "observation"):
            self.store.load()

    def test_interrupted_atomic_replace_preserves_previous_state_and_temp_is_not_owned(self) -> None:
        _, digest = self.release("a")
        _, next_digest = self.release("a-next")
        _, final_digest = self.release("a-final")
        self.synthetic_pointer_for_retention_fixture(digest)
        self.synthetic_pointer_for_retention_fixture(next_digest)
        self.synthetic_pointer_for_retention_fixture(final_digest)
        before = self.store.state_path.read_bytes()
        with patch.object(retention.os, "replace", side_effect=OSError("simulated interruption")):
            with self.assertRaises(retention.RetentionError):
                self.store.retire(digest)
        self.assertEqual(self.store.state_path.read_bytes(), before)
        self.assertFalse(any(path.name.startswith(f".{retention.STATE_FILENAME}.tmp-") for path in self.publication.iterdir()))

    def test_shared_filesystem_admission_counts_device_once(self) -> None:
        assessment = retention.assess_storage([self.publication, self.publication], temporary_bytes=1, persistent_bytes=2, temporary_inodes=1, persistent_inodes=1, headroom_inodes=1)
        self.assertEqual(len(assessment.filesystems), 1)
        self.assertEqual(assessment.filesystems[0]["paths"], 2)
        self.assertEqual(assessment.required_bytes, 3)

    def test_metadata_serialized_size_is_bounded_before_write(self) -> None:
        before = self.store.state_path.read_bytes()
        state = self.store.load()
        state["legacy_baseline"]["description"] = "x" * (retention.MAX_STATE_BYTES + 1)
        with self.assertRaisesRegex(retention.RetentionError, "serialized size limit"):
            self.store._save(state)
        self.assertEqual(self.store.state_path.read_bytes(), before)

    def test_storage_inventory_bounds_unknown_entries(self) -> None:
        for index in range(retention.MAX_INVENTORY_ENTRIES + 1):
            (self.publication / f"unknown-{index}").mkdir()
        with self.assertRaisesRegex(retention.RetentionError, "inventory exceeds its bound"):
            retention.retained_bytes(self.publication)

    @unittest.skipUnless(os.name == "posix", "checkout permission compatibility requires POSIX")
    def test_mutable_checkout_may_be_non_private_but_publication_remains_private(self) -> None:
        self.repo.chmod(0o755)
        store = retention.RetentionStore(self.publication, repository_root=self.repo, require_durable=False)
        self.assertEqual(store.load()["previous_known_good_release"], retention.LEGACY_BASELINE_ID)

    def test_incremental_runtime_preservation_reserve_affects_admission_without_double_counting_retained_bytes(self) -> None:
        assessment = retention.assess_storage([self.publication], temporary_bytes=1, persistent_bytes=2, preserved_runtime_bytes=100, incremental_preservation_bytes=7)
        self.assertEqual(assessment.required_bytes, 10)
        self.assertEqual(assessment.filesystems[0]["preserved_runtime_bytes"], 100)
        self.assertEqual(assessment.filesystems[0]["incremental_preservation_bytes"], 7)

    def test_gc_does_not_touch_independent_trust_or_replay_material(self) -> None:
        _, first = self.release("a")
        _, second = self.release("b")
        _, third = self.release("c")
        self.synthetic_pointer_for_retention_fixture(first)
        self.synthetic_pointer_for_retention_fixture(second)
        self.synthetic_pointer_for_retention_fixture(third)
        self.store.retire(first)
        trust = self.root / "trusted-root.jsonl"
        journal = self.root / "authorization-journal"
        journal.mkdir(mode=0o700)
        trust.write_text("trusted-root-evidence", encoding="utf-8")
        (journal / "reserved.json").write_text("replay-state", encoding="utf-8")
        if os.name == "posix":
            trust.chmod(0o600)
            (journal / "reserved.json").chmod(0o600)
        if os.name != "posix":
            with self.assertRaises(retention.RetentionError):
                self.store.garbage_collect(execute=True)
            return
        self.store.garbage_collect(execute=True)
        self.assertTrue(trust.exists())
        self.assertEqual((journal / "reserved.json").read_text(encoding="utf-8"), "replay-state")

    @unittest.skipUnless(os.name == "posix", "cross-process retention concurrency requires Linux/POSIX")
    def test_concurrent_registration_and_gc_share_one_lock(self) -> None:
        releases = [self.release(token)[0] for token in ("e", "f", "g", "h")]
        errors: list[BaseException] = []

        def register(identity: dict[str, object], token: str) -> None:
            try:
                digest = retention.identity_digest(identity)
                path = self.publication / f"release-{digest}"
                # The release helper already registered this exact identity;
                # this is an idempotent concurrent retry against the same bytes.
                self.store.register_delivery(identity, path)
            except BaseException as error:
                errors.append(error)

        threads = [threading.Thread(target=register, args=(identity, str(index))) for index, identity in enumerate(releases)]
        for thread in threads:
            thread.start()
        inventory_thread = threading.Thread(target=lambda: self.store.garbage_collect())
        inventory_thread.start()
        for thread in threads:
            thread.join()
        inventory_thread.join()
        self.assertEqual(errors, [])

    @unittest.skipUnless(os.name == "posix", "real lock contention requires Linux/POSIX")
    def test_linux_lock_contention_is_bounded_and_retryable(self) -> None:
        code = "import fcntl, os, sys, time; fd=os.open(sys.argv[1], os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW, 0o600); os.fchmod(fd, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print('LOCKED', flush=True); time.sleep(2); fcntl.flock(fd, fcntl.LOCK_UN); os.close(fd)"
        process = subprocess.Popen([sys.executable, "-c", code, str(self.publication / retention.LOCK_FILENAME)], stdout=subprocess.PIPE, text=True)
        try:
            self.assertIsNotNone(process.stdout)
            self.assertEqual(process.stdout.readline().strip(), "LOCKED", "lock-holder subprocess did not acquire the lock")
            with self.assertRaisesRegex(retention.RetentionError, "deadline exceeded"):
                with retention.activity_lock(self.publication, timeout_seconds=.05):
                    pass
            process.wait(timeout=2)
            with retention.activity_lock(self.publication, timeout_seconds=1):
                pass
        finally:
            if process.stdout is not None:
                process.stdout.close()
            process.kill() if process.poll() is None else None
            process.wait()

    def test_readiness_output_is_sanitized_and_fail_closed(self) -> None:
        wrapper = self.root / "deploy-prod.sh"
        wrapper.write_text("#!/bin/sh\n# PRIVATE KEY https://secret.invalid/token\nDEPLOY_ATTEMPT_ID=1\nreconcile_abandoned_resources\nassert_production_health_ready\n", encoding="utf-8")
        trust = self.root / "trust-root.jsonl"
        trust.write_text("trusted-root-evidence", encoding="utf-8")
        journal = self.root / "journal"
        journal.mkdir(mode=0o700)
        legacy = self.root / "legacy"
        legacy.mkdir(mode=0o700)
        if os.name == "posix":
            wrapper.chmod(0o700)
            trust.chmod(0o600)
            journal.chmod(0o700)
            legacy.chmod(0o700)
        config = {
            "storage_paths": [str(self.publication)],
            "temporary_bytes": 1,
            "persistent_bytes": 1,
            "wrapper_path": str(wrapper),
            "legacy_runtime_path": str(legacy),
            "trust_root": str(trust),
            "authorization_journal": str(journal),
        }
        output = readiness.collect(config)
        encoded = json.dumps(output, sort_keys=True)
        self.assertNotIn("secret.invalid", encoded)
        self.assertNotIn("PRIVATE KEY", encoded)
        self.assertIn(output["overall"], {"BLOCKED", "UNKNOWN", "PASS"})
        self.assertFalse(output["production_eligible"])


if __name__ == "__main__":
    unittest.main()
