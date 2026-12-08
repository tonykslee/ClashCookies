"""Focused safety regressions for the one-time host transition (#2273).

The retention store, transaction lock guard, restart state machine and Ed25519
verification are the real ones.  Docker, the database and archive admission are
faked here; they are exercised for real by
tests/test_host_transition_integration.py.
"""

import base64
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import copy
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import durable_activation_transaction as activation  # noqa: E402
import durable_artifact_retention as retention  # noqa: E402
import host_transition  # noqa: E402
import immutable_runtime_lifecycle as lifecycle  # noqa: E402
import runtime_artifact_provenance as provenance  # noqa: E402


RELEASE = "a" * 64
METADATA = "b" * 64
OPERATION = "activate-source"
SOURCE_DATABASE = "1" * 64
TARGET_DATABASE = "2" * 64
SOURCE_IMAGE = "sha256:" + "3" * 64
TARGET_IMAGE = "sha256:" + "4" * 64
SOURCE_LEGACY_IMAGE = "sha256:" + "5" * 64
TARGET_LEGACY_IMAGE = "sha256:" + "6" * 64
SOURCE_ANCHOR = "7" * 64
TARGET_ANCHOR = "8" * 64
SOURCE_CONTAINER = "9" * 64
TARGET_CONTAINER = "c" * 64
RECONCILIATION = (
    "section|data\ndata|public.wars|3|1|2\nsection|sequences\nsection|migrations\nmigration|m1|abc|t|f\n"
    "section|schema\ncolumn|public.wars|id|integer|t|||d41d\nsection|roles\nrole|app|f|t|f|f|t|f|f|-1\n"
    "section|privileges\ngrant|schema|public|app|app|USAGE|f\nsection|end\n"
)


class FakeStore(retention.RetentionStore):
    """Real store behaviour over a deliberately small state document."""

    def load(self):
        return json.loads(self.state_path.read_bytes())

    def _save(self, state):
        state["generation"] += 1
        self.state_path.write_bytes(json.dumps(state, sort_keys=True).encode())

    def _reestablish_state_durability(self):
        return None

    def _verify_owned_release(self, path, record):
        return {}


class FakeDocker:
    def __init__(self):
        self.containers = {}
        self.removed = []

    def container_ids(self, *, name=None, timeout):
        return [key for key, value in self.containers.items() if name is None or value["Name"] == "/" + name]

    def inspect_container(self, container, *, timeout):
        return self.containers[container]

    def stop(self, container_id, seconds, *, timeout):
        self.containers[container_id]["State"]["Running"] = False

    def run(self, arguments, *, timeout, input_text=None):
        if arguments[:2] == ["container", "rm"]:
            self.containers.pop(arguments[2])
            self.removed.append(arguments[2])
        return subprocess.CompletedProcess(arguments, 0, "", "")

    def add(self, container_id, *, image=TARGET_IMAGE, running=True, labels=None, restart="no"):
        self.containers[container_id] = {
            "Id": container_id,
            "Name": "/app",
            "Image": image,
            "State": {"Running": running},
            "Config": {"Labels": labels if labels is not None else {"com.clashcookies.runtime": "immutable", "com.clashcookies.activation-operation": OPERATION, "com.clashcookies.release": RELEASE}},
            "HostConfig": {"RestartPolicy": {"Name": restart}},
        }


class FakeCoordinator:
    """Stand-in for restart_committed that drives the real restart state machine."""

    def __init__(self, transition_getter):
        self.docker = FakeDocker()
        self.transition = transition_getter
        self.fail_at = None
        self.during_handoff = None
        self.after_start = None
        self.starts = 0
        self.phases_seen = []

    def _active_containers(self):
        return list(self.docker.containers.values())

    def restart_committed(self, operation_id):
        transition = self.transition()
        tx = transition.transaction
        store = transition.store
        if self.during_handoff:
            self.during_handoff()
        with tx.lifecycle_lock():
            self.phases_seen.append(store.host_transition()["phase"])
            if self.fail_at == "before-intent":
                raise RuntimeError("interrupted before intent")
            prior = store.load()["activation_operations"][operation_id]["observations"]["candidate-health-verified"]["evidence"]
            restart = tx.begin_restart(operation_id, container_id=prior["container_id"], image_id=store.host_bound_image_id(prior["image_id"]), assume_locked=True)["restart"]
            if restart["phase"] in {"intent", "recovery-required"}:
                tx.transition_restart(operation_id, "removed", assume_locked=True)
            self.starts += 1
            self.docker.add(TARGET_CONTAINER)
            tx.transition_restart(operation_id, "started", assume_locked=True)
            if self.fail_at == "after-start":
                raise RuntimeError("interrupted after container start")
            state = store.load()
            observations = state["activation_operations"][operation_id]["observations"]
            history = state["activation_operations"][operation_id].setdefault("observation_history", {})
            history.setdefault("candidate-health-verified", []).append(observations["candidate-health-verified"])
            observations["candidate-health-verified"] = {"evidence": {"container_id": TARGET_CONTAINER, "image_id": TARGET_IMAGE}}
            store._save(state)
            if self.fail_at == "after-evidence":
                raise RuntimeError("interrupted after health evidence")
            tx.transition_restart(operation_id, "health-verified", assume_locked=True)
            tx.transition_restart(operation_id, "complete", assume_locked=True)
        if self.after_start:
            self.after_start()


class Host:
    """One synthetic host: its own machine identity and copy of the custody."""

    def __init__(self, world, name):
        self.world = world
        self.name = name
        self.root = world.root / name
        self.publication = self.root / "publication"
        self.identity_file = self.root / "machine-id"
        self.root.mkdir(mode=0o700)
        self.identity_file.write_text(name + "\n")

    def build(self):
        world = self.world
        journals = []
        for label in ("activation", "delivery"):
            path = self.publication.parent / f"{label}-journal"
            journals.append(Mock(root=path))
        store = FakeStore(self.publication, repository_root=world.repository, require_durable=False)
        prepared = self.root / "prepared"
        prepared.mkdir(exist_ok=True)
        lock = self.root / "deploy.lock"
        self.transaction = activation.ActivationTransaction(store, prepared_root=prepared, deployment_lock_file=lock, journal=journals[0], delivery_journal=journals[1], delivery_envelope={}, trust=world.trust, revision_allowlist=None, authorization_allowlist_path=world.root / "allowlist.json", trusted_root=world.trusted_root, trusted_root_version="0" * 16, run_metadata={"name": "synthetic"})
        self.transaction._activation_admission = Mock()
        self.transaction.verify_prepared_candidate = Mock()
        self.store = store
        self.coordinator = FakeCoordinator(lambda: self.transition)
        config = lifecycle.LifecycleConfig(container_name="app", network="net", host_port=18080, env_file=world.env_file)
        self.transition = host_transition.HostTransition(self.transaction, config, coordinator=self.coordinator)
        self.transition.database_identity = Mock(return_value=SOURCE_DATABASE if self.name == "source" else TARGET_DATABASE)
        self.transition.database_sessions = Mock(return_value=0)
        self.transition.observe_target = Mock(side_effect=lambda release: self.facts())
        return self

    def facts(self):
        return {"host_sha256": self.host_sha256(), "database_identity_sha256": TARGET_DATABASE, "release_image_id": TARGET_IMAGE, "legacy_image_id": TARGET_LEGACY_IMAGE, "legacy_anchor_id": TARGET_ANCHOR, "runtime_env_sha256": host_transition._sha256(self.world.env_file.read_bytes())}

    def host_sha256(self):
        with self.on():
            return retention.current_host_identity()

    @contextmanager
    def on(self):
        with patch.object(retention, "HOST_IDENTITY_PATH", self.identity_file), patch.dict(os.environ, {"DEPLOY_LOCK_FILE": str(self.root / "deploy.lock")}):
            os.environ.pop("DEPLOY_LOCK_FD", None)
            yield self.transition if hasattr(self, "transition") else None

    def operation(self):
        return self.store.load()["activation_operations"][OPERATION]


class World:
    def __init__(self, root: Path):
        self.root = root
        self.repository = root / "checkout"
        self.repository.mkdir(mode=0o700)
        self.legacy_runtime = root / "legacy-runtime"
        self.legacy_runtime.mkdir(mode=0o700)
        self.trusted_root = root / "trusted-root.jsonl"
        self.trusted_root.write_text("synthetic\n")
        self.env_file = root / "runtime.env"
        self.env_file.write_text("DATABASE_URL=postgresql://synthetic@db:5432/app\n")
        self.key, self.trust = self.make_key("owner")
        self.source = Host(self, "source")
        self.seed_custody(self.source)
        self.source.build()

    def make_key(self, name):
        private = self.root / f"{name}.pem"
        public = self.root / f"{name}.pub"
        subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", str(private)], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)], check=True, capture_output=True)
        for path in (private, public):
            path.chmod(0o600)
        with tempfile.TemporaryDirectory() as directory:
            snapshot = provenance._private_snapshot(public, Path(directory), "public key")
            fingerprint = provenance._inspect_ed25519_key(snapshot, Path(directory))
        return private, provenance.AuthorizationTrustConfig(public, "owner-key", fingerprint, self.repository)

    def seed_custody(self, host):
        host.publication.mkdir(mode=0o700)
        for label in ("activation", "delivery"):
            journal = host.root / f"{label}-journal"
            journal.mkdir(mode=0o700)
            (journal / "consumed.json").write_text('{"state":"consumed"}\n')
        operation = {
            "operation_id": OPERATION, "phase": "successful-activation", "execution_mode": "operational",
            "candidate_release": RELEASE, "preparation_metadata_sha256": METADATA, "rollback_target": retention.LEGACY_BASELINE_ID,
            "migration": {"database_identity_sha256": SOURCE_DATABASE}, "delivery_consumption": {"state": "consumed"},
            "restart": None, "rollback_progress": None, "updated_at": "2026-12-01T00:00:00Z",
            "observations": {"candidate-health-verified": {"evidence": {"container_id": SOURCE_CONTAINER, "image_id": SOURCE_IMAGE}}},
            "observation_history": {},
        }
        state = {
            "generation": 132, "pointer_generation": 8, "active_release": RELEASE,
            "previous_known_good_release": retention.LEGACY_BASELINE_ID, "gc_transactions": {}, "prepared_gc_transactions": {},
            "activation_operations": {OPERATION: operation},
            "releases": {RELEASE: {"publication_name": f"release-{RELEASE}", "identity": {"source_sha": "d" * 40, "archive_sha256": "e" * 64}}},
        }
        (host.publication / retention.STATE_FILENAME).write_bytes(json.dumps(state, sort_keys=True).encode())
        baseline = {
            "contract": "clashcookies.legacy-runtime-baseline", "version": 1, "id": retention.LEGACY_BASELINE_ID,
            "authenticated": False, "protected": True, "status": "preserved-verified", "runtime_path": str(self.legacy_runtime),
            "integrity": {"tree_sha256": "f" * 64, "bytes": 1, "entries": 1},
            "identity": {"image_digest": "sha256:" + "0" * 64, "image_observation": {"image_id": SOURCE_LEGACY_IMAGE, "protected_container_id": SOURCE_ANCHOR, "protected_container_name": "anchor", "protected_image_ref": "legacy:custody"}},
        }
        path = host.publication / retention.LEGACY_BASELINE_METADATA_FILENAME
        path.write_text(json.dumps(baseline))
        path.chmod(0o600)

    def copy_to(self, name):
        """Archive/restore of the fenced custody onto another host."""
        host = Host(self, name)
        for item in ("publication", "activation-journal", "delivery-journal"):
            shutil.copytree(self.source.root / item, host.root / item)
        return host.build()

    def evidence_files(self, fenced_at=None, host="target"):
        backup = self.root / "backup.json"
        moment = datetime.now(timezone.utc) + timedelta(seconds=2)
        stamp = fenced_at or moment.strftime("%Y-%m-%dT%H:%M:%SZ")
        source = self.root / "source-reconciliation.txt"
        target = self.root / "target-reconciliation.txt"
        source.write_bytes(RECONCILIATION.encode())
        target.write_bytes(RECONCILIATION.encode())
        identity = self.root / f"{host}-restore-identity"
        identity.write_text(host + "\n")
        with patch.object(retention, "HOST_IDENTITY_PATH", identity):
            restored_on = retention.current_host_identity()
        backup.write_text(json.dumps({
            "contract": host_transition.BACKUP_CONTRACT, "version": 1, "snapshot_started_at": stamp,
            "object": {"bucket": "synthetic", "key": "daily/final.dump.age", "version_id": "v1", "bytes": 10, "sha256": "a" * 64, "retention_mode": "GOVERNANCE", "retain_until": (moment + timedelta(days=15)).strftime("%Y-%m-%dT%H:%M:%SZ")},
            "retrieval": {"bytes": 10, "sha256": "a" * 64, "retrieved_at": stamp},
            "restore": {"archive_sha256": "a" * 64, "target_host_sha256": restored_on, "pg_restore_exit_status": 0, "completed_at": stamp, "reconciliation_sha256": host_transition._sha256(RECONCILIATION.encode())},
        }))
        return {"backup": backup, "source_reconciliation": source, "target_reconciliation": target}

    def sign(self, record, key=None):
        record_file = self.root / "record.bin"
        signature = self.root / "record.sig"
        record_file.write_bytes(provenance._canonical_json(record))
        subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(key or self.key), "-in", str(record_file), "-out", str(signature)], check=True, capture_output=True)
        return {"record": record, "signature": base64.b64encode(signature.read_bytes()).decode()}


class HostTransitionTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.world = World(Path(directory.name))
        self.source = self.world.source

    def fence(self):
        with self.source.on() as transition:
            return transition.fence()

    def prepare_target(self, name="target"):
        self.fence()
        target = self.world.copy_to(name)
        return target, self.world.evidence_files()

    def plan(self, host, files):
        with host.on() as transition:
            return transition.plan(transition_id="cutover-1", tooling_revision="9" * 40, valid_hours=4, **files)

    def adopted(self):
        target, files = self.prepare_target()
        envelope = self.world.sign(self.plan(target, files))
        with target.on() as transition:
            transition.adopt(envelope, **files)
        return target, files, envelope

    def assert_refused(self, host, pattern):
        with host.on():
            with self.assertRaisesRegex(RuntimeError, pattern):
                with host.transaction.lifecycle_lock():
                    pass

    def assert_permitted(self, host):
        with host.on():
            with host.transaction.lifecycle_lock():
                pass


class OrdinaryBehaviourTests(HostTransitionTestCase):
    def test_custody_without_transition_files_is_unchanged(self):
        self.assert_permitted(self.source)
        with self.source.on():
            store = self.source.store
            self.assertEqual(store.host_bound_database_identity(SOURCE_DATABASE), SOURCE_DATABASE)
            self.assertEqual(store.host_bound_image_id(SOURCE_IMAGE), SOURCE_IMAGE)
            self.assertEqual(store.legacy_baseline_status()["identity"]["image_observation"]["protected_container_id"], SOURCE_ANCHOR)


class FenceTests(HostTransitionTestCase):
    def test_fence_blocks_source_and_unadopted_copies_without_touching_history(self):
        before = (self.source.publication / retention.STATE_FILENAME).read_bytes()
        fence = self.fence()
        self.assertEqual((self.source.publication / retention.STATE_FILENAME).read_bytes(), before)
        self.assertEqual((fence["release"]["pointer_generation"], fence["release"]["state_generation"]), (8, 132))
        self.assert_refused(self.source, "fenced")
        self.assert_refused(self.world.copy_to("target"), "fenced")
        self.assertEqual(self.fence(), fence)

    def test_fence_requires_a_stopped_non_restarting_writer_and_no_sessions(self):
        cases = {
            "still running": lambda: self.source.coordinator.docker.add(SOURCE_CONTAINER, image=SOURCE_IMAGE),
            "restart automatically": lambda: self.source.coordinator.docker.add(SOURCE_CONTAINER, image=SOURCE_IMAGE, running=False, restart="always"),
            "sessions are still connected": lambda: setattr(self.source.transition.database_sessions, "return_value", 1),
            "database identity differs": lambda: setattr(self.source.transition.database_identity, "return_value", TARGET_DATABASE),
        }
        for pattern, arrange in cases.items():
            with self.subTest(pattern):
                self.source.coordinator.docker.containers.clear()
                self.source.transition.database_sessions.return_value = 0
                self.source.transition.database_identity.return_value = SOURCE_DATABASE
                arrange()
                with self.assertRaisesRegex(RuntimeError, pattern):
                    self.fence()
                self.assertFalse(self.source.transition.fence_path.exists())

    def test_fence_refuses_unresolved_or_ambiguous_history(self):
        original = self.source.store.load()
        mutations = {
            "unresolved": lambda state: state["activation_operations"][OPERATION].update(phase="rollback-intent"),
            "interrupted restart": lambda state: state["activation_operations"][OPERATION].update(restart={"phase": "started"}),
            "garbage collection": lambda state: state["gc_transactions"].update(x={}),
            "not a rollback": lambda state: state["activation_operations"].update(later={**state["activation_operations"][OPERATION], "operation_id": "later", "candidate_release": "0" * 64, "phase": "successful-rollback", "rollback_target": RELEASE, "updated_at": "2026-12-02T00:00:00Z"}),
        }
        for pattern, mutate in mutations.items():
            with self.subTest(pattern):
                state = copy.deepcopy(original)
                mutate(state)
                self.source.store._save(state)
                with self.assertRaisesRegex(RuntimeError, "no successful operation|" + pattern):
                    self.fence()


class AuthorityTests(HostTransitionTestCase):
    def test_signature_mutation_wrong_key_and_staleness_are_refused(self):
        target, files = self.prepare_target()
        record = self.plan(target, files)
        valid = self.world.sign(record)
        mutated = copy.deepcopy(valid)
        mutated["record"]["release"]["pointer_generation"] = 9
        other_key, _ = self.world.make_key("intruder")
        stale = {**record, "issued_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-01T04:00:00Z"}
        unbounded = {**record, "expires_at": "2030-01-01T00:00:00Z"}
        wrong_tooling = copy.deepcopy(record)
        wrong_tooling["tooling"]["modules"]["host_transition.py"] = "0" * 64
        cases = [
            (mutated, "signature is invalid"),
            (self.world.sign(record, other_key), "signature is invalid"),
            (self.world.sign({**record, "key_id": "intruder"}), "not the independently trusted key"),
            (self.world.sign(stale), "stale"),
            (self.world.sign(unbounded), "lifetime"),
            (self.world.sign(wrong_tooling), "tooling differs"),
        ]
        for envelope, pattern in cases:
            with self.subTest(pattern), target.on() as transition:
                with self.assertRaisesRegex(RuntimeError, pattern):
                    transition.adopt(envelope, **files)
                self.assertIsNone(target.store.host_transition())

    def test_authority_is_single_use_for_one_target(self):
        target, files, envelope = self.adopted()
        other = self.world.copy_to("other")
        with other.on() as transition:
            (other.publication / retention.HOST_TRANSITION_FILENAME).unlink(missing_ok=True)
            with self.assertRaisesRegex(RuntimeError, "different target host"):
                transition.adopt(envelope, **files)
        with target.on() as transition:
            self.assertEqual(transition.adopt(envelope, **files)["phase"], "adopted")
            replacement = copy.deepcopy(envelope["record"])
            replacement["transition_id"] = "cutover-2"
            with self.assertRaisesRegex(RuntimeError, "already owns this custody"):
                transition.adopt(self.world.sign(replacement), **files)

    def test_tampered_stored_authority_is_refused_by_ordinary_operations(self):
        target, _, _ = self.adopted()
        with target.on() as transition:
            transition.activate()
        path = target.publication / retention.HOST_TRANSITION_FILENAME
        value = json.loads(path.read_bytes())
        value["authority"]["record"]["target"]["database_identity_sha256"] = "0" * 64
        path.write_text(json.dumps(value))
        self.assert_refused(target, "signature is invalid")

    def test_missing_or_substituted_fence_is_refused(self):
        target, files, envelope = self.adopted()
        fence_path = target.publication / retention.HOST_FENCE_FILENAME
        original = fence_path.read_bytes()
        fence_path.write_bytes(original + b" ")
        self.assert_refused(target, "missing or substituted")
        fence_path.unlink()
        self.assert_refused(target, "missing or substituted")


class EvidenceAndCustodyTests(HostTransitionTestCase):
    def test_ambiguous_fence_evidence_is_refused(self):
        target, files = self.prepare_target()
        fence_path = target.publication / retention.HOST_FENCE_FILENAME
        fence = json.loads(fence_path.read_bytes())
        for mutate in (lambda value: value.update(database_sessions=1), lambda value: value.update(extra=True), lambda value: value.pop("custody_sha256")):
            value = copy.deepcopy(fence)
            mutate(value)
            fence_path.write_text(json.dumps(value))
            with self.assertRaisesRegex(RuntimeError, "fence"):
                self.plan(target, files)
        fence_path.unlink()
        with self.assertRaisesRegex(RuntimeError, "source fence is unavailable"):
            self.plan(target, files)

    def test_backup_retention_retrieval_and_restore_evidence_is_bound(self):
        target, files = self.prepare_target()
        with self.assertRaisesRegex(RuntimeError, "predates source fencing"):
            self.plan(target, self.world.evidence_files(fenced_at="2026-01-01T00:00:00Z"))
        files = self.world.evidence_files()
        original = json.loads(files["backup"].read_bytes())
        cases = (
            (("object", "retention_mode", None), "no Object Lock retention"),
            (("object", "retain_until", original["snapshot_started_at"]), "retention is shorter"),
            (("object", "version_id", ""), "version_id is missing"),
            (("object", "key", "https://example.invalid/x?token=1"), "not a plain identifier"),
            (("retrieval", "sha256", "b" * 64), "retrieved backup differs"),
            (("retrieval", "bytes", 9), "retrieved backup differs"),
            (("retrieval", "retrieved_at", "2026-01-01T00:00:00Z"), "out of order"),
            (("restore", "archive_sha256", "b" * 64), "different backup archive"),
            (("restore", "pg_restore_exit_status", 1), "did not succeed"),
            (("restore", "target_host_sha256", "0" * 64), "different host"),
            (("restore", "reconciliation_sha256", "0" * 64), "different reconciliation result"),
            (("restore", "database_url", "postgresql://secret"), "unexpected fields"),
        )
        for (section, field, value), pattern in cases:
            with self.subTest(pattern):
                receipt = copy.deepcopy(original)
                receipt[section][field] = value
                files["backup"].write_text(json.dumps(receipt))
                with self.assertRaisesRegex(RuntimeError, pattern):
                    self.plan(target, files)
        files["backup"].write_text(json.dumps({key: value for key, value in original.items() if key != "restore"}))
        with self.assertRaisesRegex(RuntimeError, "incomplete"):
            self.plan(target, files)

    def test_reconciliation_must_be_complete_and_identical(self):
        target, files = self.prepare_target()
        cases = {
            "arbitrary bytes": "table,count\nwars,3\n",
            "truncated": RECONCILIATION.replace("section|end\n", ""),
            "no roles": RECONCILIATION.replace("role|app|f|t|f|f|t|f|f|-1\n", ""),
            "no grants": RECONCILIATION.replace("grant|schema|public|app|app|USAGE|f\n", ""),
        }
        for label, content in cases.items():
            with self.subTest(label):
                for name in ("source_reconciliation", "target_reconciliation"):
                    files[name].write_bytes(content.encode())
                with self.assertRaisesRegex(RuntimeError, "reconciliation (is incomplete|has no)"):
                    self.plan(target, files)
        files = self.world.evidence_files()
        files["target_reconciliation"].write_bytes(RECONCILIATION.replace("USAGE", "CREATE").encode())
        with self.assertRaisesRegex(RuntimeError, "reconciliation differ"):
            self.plan(target, files)

    def test_reconciliation_sql_matches_the_validated_sections(self):
        sql = (ROOT / "ops" / "deploy" / "host-transition-reconciliation.sql").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"SELECT 'section\|([a-z]+)';", sql), [name for name, _ in host_transition.RECONCILIATION_SECTIONS])
        # `ORDER BY 2 COLLATE` sorts the integer 2 and PostgreSQL rejects it.
        self.assertIsNone(re.search(r"ORDER BY\s+\d+\s+COLLATE", sql))

    def test_missing_reset_or_inconsistent_custody_is_refused(self):
        target, files = self.prepare_target()
        journal = target.root / "activation-journal" / "consumed.json"
        original = journal.read_bytes()
        journal.write_text('{"state":"reserved"}\n')
        with self.assertRaisesRegex(RuntimeError, "inconsistent with the source"):
            self.plan(target, files)
        journal.unlink()
        with self.assertRaisesRegex(RuntimeError, "consumed authorization history is missing"):
            self.plan(target, files)
        journal.write_bytes(original)
        state = target.store.load()
        state["pointer_generation"] = 1
        target.store._save(state)
        with self.assertRaisesRegex(RuntimeError, "differs from the fenced source"):
            self.plan(target, files)

    def test_invalid_target_binding_is_refused_before_and_after_adoption(self):
        target, files = self.prepare_target()
        envelope = self.world.sign(self.plan(target, files))
        target.transition.observe_target.side_effect = lambda release: {**target.facts(), "database_identity_sha256": "0" * 64}
        with target.on() as transition:
            with self.assertRaisesRegex(RuntimeError, "authority target does not match"):
                transition.adopt(envelope, **files)
        target.transition.observe_target.side_effect = lambda release: target.facts()
        with target.on() as transition:
            transition.adopt(envelope, **files)
            target.transition.observe_target.side_effect = lambda release: {**target.facts(), "release_image_id": "sha256:" + "0" * 64}
            with self.assertRaisesRegex(RuntimeError, "binding changed after authorization"):
                transition.activate()
            self.world.env_file.write_text("DATABASE_URL=postgresql://other@db:5432/app\n")
            with self.assertRaisesRegex(RuntimeError, "configuration changed"):
                transition.activate()
        self.assertEqual(target.coordinator.starts, 0)
        self.assertEqual(target.store.host_transition()["phase"], "adopted")


class ActivationAndRecoveryTests(HostTransitionTestCase):
    def test_commit_appends_target_evidence_and_preserves_history(self):
        target, files, _ = self.adopted()
        self.assert_refused(target, "not committed")
        journal_before = (target.root / "activation-journal" / "consumed.json").read_bytes()
        baseline_before = (target.publication / retention.LEGACY_BASELINE_METADATA_FILENAME).read_bytes()
        with target.on() as transition:
            self.assertEqual(transition.activate()["phase"], "committed")
        self.assertEqual(target.coordinator.phases_seen, ["writes-possible"])
        operation = target.operation()
        self.assertEqual(operation["observation_history"]["candidate-health-verified"][0]["evidence"]["container_id"], SOURCE_CONTAINER)
        self.assertEqual(operation["migration"]["database_identity_sha256"], SOURCE_DATABASE)
        self.assertEqual(target.store.load()["pointer_generation"], 8)
        self.assertEqual((target.root / "activation-journal" / "consumed.json").read_bytes(), journal_before)
        self.assertEqual((target.publication / retention.LEGACY_BASELINE_METADATA_FILENAME).read_bytes(), baseline_before)
        self.assert_permitted(target)
        self.assert_refused(self.source, "fenced")
        with target.on():
            self.assertEqual(target.store.host_bound_database_identity(SOURCE_DATABASE), TARGET_DATABASE)
            self.assertEqual(target.store.host_bound_database_identity("0" * 64), "0" * 64)
            self.assertEqual(target.store.host_bound_image_id(SOURCE_IMAGE), TARGET_IMAGE)
            observation = target.store.legacy_baseline_status()["identity"]["image_observation"]
            self.assertEqual((observation["image_id"], observation["protected_container_id"]), (TARGET_LEGACY_IMAGE, TARGET_ANCHOR))
        # The same custody on any other machine stays refused.
        elsewhere = target.root / "elsewhere"
        elsewhere.write_text("third-host\n")
        with patch.object(retention, "HOST_IDENTITY_PATH", elsewhere):
            with self.assertRaisesRegex(RuntimeError, "different host"):
                target.store.assert_host_operations_permitted()
            self.assertEqual(target.store.host_bound_database_identity(SOURCE_DATABASE), SOURCE_DATABASE)
        with target.on() as transition:
            # A retry only re-establishes the commit; it never starts Docker again.
            self.assertEqual(transition.activate()["phase"], "committed")
            self.assertEqual(target.coordinator.starts, 1)
            with self.assertRaisesRegex(RuntimeError, "writes may have occurred"):
                transition.abort()

    def test_every_interruption_recovers_idempotently_and_never_returns(self):
        for fail_at, expected_starts in (("before-intent", 1), ("after-start", 2), ("after-evidence", 1)):
            with self.subTest(fail_at):
                self.setUp()
                target, _, _ = self.adopted()
                target.coordinator.fail_at = fail_at
                with target.on() as transition:
                    with self.assertRaisesRegex(RuntimeError, "interrupted"):
                        transition.activate()
                    self.assertEqual(target.store.host_transition()["phase"], "writes-possible")
                    with self.assertRaisesRegex(RuntimeError, "writes may have occurred"):
                        transition.abort()
                self.assert_refused(target, "not committed")
                target.coordinator.fail_at = None
                with target.on() as transition:
                    self.assertEqual(transition.activate()["phase"], "committed")
                self.assertEqual(target.coordinator.starts, expected_starts)
                self.assertEqual(target.operation()["restart"]["phase"], "complete")

    def test_recovery_never_removes_an_unknown_container(self):
        target, _, _ = self.adopted()
        target.coordinator.fail_at = "after-start"
        with target.on() as transition:
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                transition.activate()
            target.coordinator.docker.containers.clear()
            target.coordinator.docker.add("0" * 64, labels={})
            with self.assertRaisesRegex(RuntimeError, "unknown container"):
                transition.activate()
        self.assertEqual(target.coordinator.docker.removed, [])


class DurabilityAndSerializationTests(HostTransitionTestCase):
    def failing_directory_flush(self):
        return patch.object(retention, "_fsync_directory", side_effect=retention.RetentionError("retention directory fsync failed"))

    def test_short_writes_publish_the_whole_record(self):
        path = self.world.root / "record.json"
        real = os.write
        with patch.object(host_transition.os, "write", side_effect=lambda descriptor, data: real(descriptor, bytes(data[:7]))):
            host_transition._write_durable(path, {"phase": "writes-possible"})
        self.assertEqual(json.loads(path.read_bytes()), {"phase": "writes-possible"})
        with patch.object(host_transition.os, "write", return_value=0):
            with self.assertRaisesRegex(RuntimeError, "no progress"):
                host_transition._write_durable(path, {"phase": "committed"})
        self.assertEqual(json.loads(path.read_bytes()), {"phase": "writes-possible"})
        self.assertEqual([item.name for item in path.parent.glob(".record.json.tmp-*")], [])

    def test_docker_never_starts_until_the_write_boundary_is_durable(self):
        target, _, _ = self.adopted()
        with target.on() as transition:
            # The record becomes visible on the first attempt; retries must not trust it.
            for _ in range(2):
                with self.failing_directory_flush(), self.assertRaisesRegex(RuntimeError, "fsync failed"):
                    transition.activate()
            record = (target.publication / retention.HOST_TRANSITION_FILENAME).stat()
            real_fsync = os.fsync

            def fail_record_flush(descriptor):
                if os.fstat(descriptor).st_ino == record.st_ino:
                    raise OSError("file flush failed")
                real_fsync(descriptor)

            with patch.object(host_transition.os, "fsync", side_effect=fail_record_flush):
                with self.assertRaisesRegex(RuntimeError, "durability is not established"):
                    transition.activate()
            self.assertEqual(target.coordinator.starts, 0)
            with self.assertRaisesRegex(RuntimeError, "writes may have occurred"):
                transition.abort()
            self.assertEqual(transition.activate()["phase"], "committed")
        self.assertEqual(target.coordinator.starts, 1)

    def test_retries_are_not_acknowledged_while_flushes_fail(self):
        with self.failing_directory_flush():
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, "fsync failed"):
                    self.fence()
        self.fence()
        target = self.world.copy_to("target")
        files = self.world.evidence_files()
        envelope = self.world.sign(self.plan(target, files))
        with target.on() as transition:
            with self.failing_directory_flush():
                for _ in range(2):
                    with self.assertRaisesRegex(RuntimeError, "fsync failed"):
                        transition.adopt(envelope, **files)
            transition.activate()
            with self.failing_directory_flush(), self.assertRaisesRegex(RuntimeError, "fsync failed"):
                transition.activate()
        other = self.world.copy_to("other")
        with other.on() as transition, self.failing_directory_flush():
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, "fsync failed"):
                    transition.abort()

    def test_competing_commands_are_refused_during_the_restart_handoff(self):
        target, files, envelope = self.adopted()
        competitor = host_transition.HostTransition(target.transaction, target.transition.config, coordinator=target.coordinator)
        refused = []

        def compete():
            for command in (competitor.activate, competitor.abort, lambda: competitor.adopt(envelope, **files)):
                with self.assertRaisesRegex(RuntimeError, "another host transition command is running"):
                    command()
                refused.append(True)

        target.coordinator.during_handoff = compete
        with target.on() as transition:
            self.assertEqual(transition.activate()["phase"], "committed")
        self.assertEqual((len(refused), target.coordinator.starts), (3, 1))

    def test_commit_revalidates_the_exact_state_and_release(self):
        def rewrite_phase(target):
            path = target.publication / retention.HOST_TRANSITION_FILENAME
            host_transition._write_durable(path, {**json.loads(path.read_bytes()), "phase": "adopted"})

        def move_pointer(target):
            state = target.store.load()
            state["pointer_generation"] += 1
            target.store._save(state)

        for pattern, change in (("state changed during activation", rewrite_phase), ("release changed during activation", move_pointer)):
            with self.subTest(pattern):
                self.setUp()
                target, _, _ = self.adopted()
                target.coordinator.after_start = lambda: change(target)
                with target.on() as transition:
                    with self.assertRaisesRegex(RuntimeError, pattern):
                        transition.activate()
                self.assertNotEqual(target.store.host_transition()["phase"], "committed")


class ReturnToSourceTests(HostTransitionTestCase):
    def test_no_command_releases_a_fenced_source(self):
        """A copy cannot speak for other copies, so the tool offers no release."""
        target, _, _ = self.adopted()
        other = self.world.copy_to("other")
        with target.on() as transition:
            transition.activate()
        with other.on() as transition:
            result = transition.abort()
        self.assertFalse(result["releases_source"])
        self.assertFalse(hasattr(host_transition.HostTransition, "release_source"))
        with self.assertRaises(SystemExit), patch("sys.stderr"):
            host_transition._parser().parse_args(["release-source"])
        with self.source.on() as transition:
            self.assertTrue(transition.status()["fenced"])
        self.assert_refused(self.source, "fenced")

    def test_abort_retires_the_copy_and_expiry_retires_stale_copies(self):
        target, files = self.prepare_target()
        pristine = self.world.root / "pristine"
        shutil.copytree(target.publication, pristine)
        envelope = self.world.sign(self.plan(target, files))
        with target.on() as transition:
            transition.adopt(envelope, **files)
        adopted_copy = self.world.root / "adopted-copy"
        shutil.copytree(target.publication, adopted_copy)
        with target.on() as transition:
            result = transition.abort()
            self.assertEqual(result["authority_expires_at"], envelope["record"]["expires_at"])
            self.assertEqual(transition.abort()["phase"], "aborted")
            with self.assertRaisesRegex(RuntimeError, "aborted"):
                transition.adopt(envelope, **files)
            with self.assertRaisesRegex(RuntimeError, "aborted"):
                transition.activate()
        self.assert_refused(target, "aborted")
        # A restored stale copy is only inert once the signed authority expired,
        # which is why owner recovery waits for expiry before touching the source.
        expired = datetime.now(timezone.utc) + timedelta(hours=25)
        with patch.object(host_transition, "datetime", wraps=datetime) as clock:
            clock.now.return_value = expired
            for snapshot, command in ((pristine, "adopt"), (adopted_copy, "activate")):
                shutil.rmtree(target.publication)
                shutil.copytree(snapshot, target.publication)
                with target.on() as transition, self.assertRaisesRegex(RuntimeError, "stale"):
                    transition.adopt(envelope, **files) if command == "adopt" else transition.activate()
        self.assertEqual(target.coordinator.starts, 0)


if __name__ == "__main__":
    unittest.main()
