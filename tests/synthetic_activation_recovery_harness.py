"""Synthetic activation recovery harness (issue #2270).

Run:  python -B tests/synthetic_activation_recovery_harness.py
Deliberately not matched by test discovery: it is slow and complements, never
replaces, the real Linux lifecycle tests in
test_durable_activation_transaction_integration.py.

REAL: retention state machine and validation, activation transaction, lifecycle
activate/rollback control flow, stop/singleton/start logic, rollback migration
compatibility check, Ed25519 signatures, replay journals, on-disk persistence.
SYNTHETIC: Docker (in-memory), archive and attestation admission, runtime
contracts and inspection, health probe, database migration history, delivery
destination check. Disposable keys and temporary directories only.

Tests 08 and 23 assert gaps that remain open (see #2270): recovery authority
expiring after it is bound, and a candidate that exits after its migration.
"""
from __future__ import annotations

import copy, dataclasses, hashlib, json, os, shutil, subprocess, sys, tempfile, unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "scripts"), str(ROOT)]

import durable_activation_transaction as activation
import durable_artifact_retention as retention
import immutable_runtime_lifecycle as lifecycle
import immutable_runtime_preparation as preparation
import migration_compatibility as migrations
import runtime_artifact_provenance as provenance
from tests import test_runtime_artifact_provenance as fx

H = lambda s: hashlib.sha256(s.encode()).hexdigest()
stamp = lambda d: d.strftime("%Y-%m-%dT%H:%M:%SZ")
NOW = lambda: datetime.now(timezone.utc).replace(microsecond=0)


class Crash(BaseException):
    """Simulated process death: bypasses every `except Exception` handler."""


class Docker:
    def __init__(self):
        self.c, self.log, self.n, self.fault = {}, [], 0, {}

    def _hit(self, point):
        action = self.fault.pop(point, None)
        if action:
            raise action(point)

    def container_ids(self, *, name=None, timeout=0):
        return [i for i, v in self.c.items() if name is None or v["Name"] == name]

    def inspect_container(self, cid, *, timeout=0):
        for i, v in self.c.items():
            if i.startswith(cid):
                return json.loads(json.dumps(v))
        raise lifecycle.LifecycleError("no such container")

    def stop(self, cid, seconds, *, timeout=0):
        self._hit("stop-before")
        self.log.append(("stop", self.c[cid]["Release"]))
        self.c[cid]["State"]["Running"] = False
        self._hit("stop-after")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    def run(self, args, *, timeout=0, input_text=None):
        ok = SimpleNamespace(returncode=0, stdout="", stderr="")
        if args[:2] == ["container", "rm"]:
            self._hit("rm-before")
            self.log.append(("rm", self.c.pop(args[2])["Release"]))
            self._hit("rm-after")
        elif args[0] == "run":
            self._hit("run-before")
            contract, name = args[1], args[2]
            self.n += 1
            cid = H(f"container-{self.n}")
            self.c[cid] = {"Id": cid, "Name": name, "Image": contract["image_id"], "Release": contract["release_id"],
                           "State": {"Running": True, "Restarting": False, "Pid": 100 + self.n, "StartedAt": stamp(NOW())},
                           "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {"8080/tcp": [{"HostPort": "8085"}]}},
                           "Config": {"Cmd": ["node", "dist/index.js"], "Env": [], "Labels": {"com.clashcookies.runtime": "immutable",
                                      "com.clashcookies.activation-operation": contract["operation_id"], "com.clashcookies.release": contract["release_id"]}},
                           "NetworkSettings": {"Ports": {}}, "Mounts": []}
            ok.stdout = cid + "\n"
            self.log.append(("run", contract["release_id"]))
            self._hit("run-after")
        return ok

    def running(self):
        return [v["Release"] for v in self.c.values() if v["State"]["Running"]]


class World:
    """Durable on-disk custody shared by successive (restartable) coordinators."""

    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="cc2270-"))
        for n in ("checkout", "publication", "prepared", "trusted", "journal", "delivery-journal", "keys"):
            (self.root / n).mkdir(mode=0o700)
        self.docker = Docker()
        self.db_applied, self.inventories, self.health = [], {}, {}
        self.deliveries = {}
        base = provenance.TrustedReleaseIdentity(**dataclasses.asdict(fx.trusted_identity()))
        self.identities, self.ids = {}, {}
        for i, name in enumerate(("I", "C", "D"), 1):
            identity = dataclasses.replace(base, run_id=1000 + i, artifact_id=2000 + i, artifact_name=provenance.expected_artifact_name(1000 + i, base.run_attempt), artifact_service_zip_sha256=H(f"zip{name}"), archive_sha256=H(f"arc{name}"))
            digest = retention.identity_digest(dataclasses.asdict(identity))
            self.identities[digest], self.ids[name] = identity, digest
        self.keys, self.trust = {}, None
        self._make_keys()
        lock = self.root / "deploy.lock.flock"
        lock.write_text("")
        lock.chmod(0o600)
        os.environ["DEPLOY_LOCK_FILE"] = str(lock)
        os.environ.pop("DEPLOY_LOCK_FD", None)
        self.lock = lock
        self._seed()

    def _make_keys(self):
        ssl = lambda *a: subprocess.run(["openssl", *map(str, a)], check=True, capture_output=True)
        for kid in ("owner-key", "routine-key"):
            k = self.root / "keys"
            ssl("genpkey", "-algorithm", "ED25519", "-out", k / f"{kid}.pem")
            ssl("pkey", "-in", k / f"{kid}.pem", "-pubout", "-out", k / f"{kid}.pub")
            ssl("pkey", "-pubin", "-in", k / f"{kid}.pub", "-outform", "DER", "-out", k / f"{kid}.der")
            self.keys[kid] = hashlib.sha256((k / f"{kid}.der").read_bytes()).hexdigest()
        k = self.root / "keys"
        self.trust = provenance.AuthorizationTrustConfig(k / "owner-key.pub", "owner-key", self.keys["owner-key"], self.root / "checkout",
                                                         k / "routine-key.pub", "routine-key", self.keys["routine-key"])
        ident = next(iter(self.identities.values()))
        self.allow = provenance.AuthorizationRevisionAllowlist(ident.producer_workflow, (ident.producer_revision,), ident.signer_workflow, (ident.signer_revision,))

    def sign(self, record, kid):
        k = self.root / "keys"
        rec, sig = k / "record.json", k / "record.sig"
        rec.write_bytes(provenance._canonical_json(record))
        subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(k / f"{kid}.pem"), "-in", str(rec), "-out", str(sig)], check=True, capture_output=True)
        return provenance.assemble_owner_authorization_envelope(record, sig.read_bytes(), kid)

    def journal(self, name):
        return provenance.AuthorizationReplayJournal(self.root / name, repository_root=self.root / "checkout", development_mode=os.name != "posix")

    def store(self):
        store = retention.RetentionStore(self.root / "publication", repository_root=self.root / "checkout", require_durable=False)
        store._verify_owned_release = lambda *a, **k: None
        if os.name != "posix":
            store._fsync_state_file = lambda: None  # read-only fsync is POSIX-only; no durability claim
        store.legacy_baseline_status = lambda: {"status": "preserved-verified", "identity": {"container_observation": {}}, "integrity": {"tree_sha256": H("legacy"), "bytes": 1, "entries": 1}}
        return store

    def _seed(self):
        store = self.store()
        state = retention._initial_state()
        for digest, identity in self.identities.items():
            release = self.root / "publication" / f"release-{digest}"
            release.mkdir(mode=0o700)
            candidate = provenance.TrustedReleaseIdentity(**dataclasses.asdict(identity))
            issued_delivery = NOW() - timedelta(minutes=2)
            record = provenance.prepare_owner_authorization_record(candidate, authorization_id=f"delivery-{digest[:8]}", issued_at=stamp(issued_delivery),
                                                                   expires_at=stamp(issued_delivery + timedelta(hours=24)), signing_key_id="owner-key", verification_context_sha256=H("ctx"),
                                                                   delivery_destination="/synthetic/publication", verification_completed_at=stamp(NOW() - timedelta(minutes=3)))
            envelope = self.sign(record, "owner-key")
            (release / "authorization-envelope.json").write_bytes(provenance._canonical_json(envelope) + b"\n")
            self.journal("delivery-journal").reserve(envelope, candidate, self.allow, self.trust, operation="forward-release")
            self.deliveries[digest] = envelope
            evidence = {n: {"sha256": H(n), "bytes": 1} for n in ("artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json",
                        "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl")}
            state["releases"][digest] = {"identity_sha256": digest, "identity": dataclasses.asdict(identity), "publication_name": f"release-{digest}", "roles": ["prepared"],
                                         "evidence": evidence, "reconciliation": {"authorization": None, "recovery": None}, "created_at": stamp(NOW()), "retired_at": None}
            state["operations"][f"prepare-{digest}"] = {"release_sha256": digest, "kind": "immutable-runtime-preparation", "started_at": stamp(NOW()), "phase": "completed", "metadata_sha256": H("meta" + digest)}
        store._save(state)
        (self.root / "trusted" / "root").write_text("x")

    # --- coordinator (a fresh one == a restarted process) ---------------
    def tx(self, candidate):
        store = self.store()
        tx = activation.ActivationTransaction(store, prepared_root=self.root / "prepared", deployment_lock_file=self.lock, journal=self.journal("journal"),
                                              delivery_journal=self.journal("delivery-journal"), delivery_envelope=self.deliveries[candidate], trust=self.trust,
                                              revision_allowlist=self.allow, authorization_allowlist_path=self.root / "trusted" / "root",
                                              trusted_root=self.root / "trusted" / "root", trusted_root_version="0" * 16, run_metadata={"name": "w"})
        tx._candidate = lambda d: (store.load()["releases"][d]["identity"], store.root / f"release-{d}", store.load()["releases"][d])
        def delivery(identity, release_path, envelope, journal, *, now=None, historical=False):
            # Same as production minus the POSIX-only destination equality.
            typed = provenance.TrustedReleaseIdentity(**identity)
            found = provenance.verify_signed_authorization_record(envelope, self.trust, typed, self.allow, now=now, historical=historical)
            if historical:
                journal.inspect(envelope, typed, self.allow, self.trust, operation="forward-release", allow_consumed=True, now=now)
            else:
                journal.assert_reserved(envelope, typed, self.allow, self.trust, operation="forward-release", now=now)
            return found
        tx._verify_delivery_reservation = delivery
        def activation_admission(d, m, **_kwargs):
            preparation_path = self.root / "prepared" / f"candidate-{d}" / "preparation.json"
            preparation_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            preparation_path.write_bytes(b"meta" + d.encode("ascii"))
            preparation_path.chmod(0o600)
            return SimpleNamespace(identity_sha256=d, preparation_metadata_sha256=m, preparation_path=preparation_path)
        tx._activation_admission = activation_admission
        return tx

    def lc(self, candidate):
        world = self
        tx = self.tx(candidate)

        class LC(lifecycle.ImmutableRuntimeLifecycle):
            def _contract(s, op, release):
                return SimpleNamespace(operation_id=op, release_id=release, image_id=f"sha256:{H('img' + release)}", image_digest=f"sha256:{H('dig' + release)}",
                                       runtime_root=world.root / "prepared" / release, env_file=None, platform="linux/amd64",
                                       runtime_integrity={"tree_sha256": H(release), "bytes": 1, "entries": 1}, preparation_metadata_sha256=H("meta" + release))
            def _candidate_contract(s, op, *, expected_image_id=None):
                return s._contract(op, s._operation(op)["candidate_release"])
            def _legacy_contract(s, op):
                return s._contract(op, retention.LEGACY_BASELINE_ID)
            def _authenticated_target_contract(s, op, release):
                return s._contract(op, release)
            def _run_arguments(s, c):
                return ["run", {"operation_id": c.operation_id, "release_id": c.release_id, "image_id": c.image_id}, s.config.container_name]
            def _inspect_exact(s, cid, c, *, require_running):
                got = s.docker.inspect_container(cid, timeout=1)
                labels = got["Config"]["Labels"]
                lifecycle._require(got["Image"] == c.image_id and labels["com.clashcookies.release"] == c.release_id and labels["com.clashcookies.activation-operation"] == c.operation_id, "container identity is not exact")
                if require_running:
                    lifecycle._require(got["State"]["Running"], "candidate container is not running")
                return got, {"container_id": got["Id"], "image_id": c.image_id, "process_incarnation": {"pid": got["State"]["Pid"], "started_at": got["State"]["StartedAt"]}, "mounts": [], "configuration_sha256": H("cfg")}
            def _health(s, c, expected):
                if world.health.get(c.release_id, "ok") != "ok":
                    lifecycle._fail("application health deadline exceeded")
                operation = s._operation(c.operation_id)
                runtime = {"runtime_identity_sha256": c.release_id, "preparation_metadata_sha256": c.preparation_metadata_sha256, "operation_id": c.operation_id,
                           "provenance": "application", "build_sha": "0" * 40, "container_id": expected["Id"], "timestamp": stamp(NOW())}
                return {"provenance": "application", "status": "healthy", "http_status": 200, "response_sha256": H("resp"), "runtime": runtime, "checked_at": stamp(NOW())}
            def _migration_runners(s, c):
                return None, None
            def _migration_inventories(s, operation, root):
                return world.inventories[operation["candidate_release"]], world.inventories[operation["incumbent_release"]]
            def _migration_runtime_binding(s, operation, c):
                return s._migration_inventories(operation, None)
            def _inspect_migration_state(s, operation, c):
                return world.observed()
            def _assert_migration_database_compatibility(s, operation, c, *, expected):
                return world.observed()

        config = lifecycle.LifecycleConfig(container_name="app", network="net", host_port=8085, env_file=None, health_path="/healthz", health_provenance="application")
        return LC(tx, config, docker=self.docker)

    def observed(self):
        return SimpleNamespace(identity_sha256=H("db"), applied=list(self.db_applied), destination={}, server={}, history_exists=True, application_object_count=1, compatibility=None, unfinished_history=False)

    # --- signed authority -----------------------------------------------
    def envelope(self, scope, candidate, op, *, kid="owner-key", issued=None, ttl=timedelta(hours=23), tweak=None, automatic_migration_backup=None):
        state = self.store().load()
        operation = state["activation_operations"].get(op)
        issued = issued or NOW() - timedelta(minutes=1)
        if scope == "activation-forward":
            ttl = timedelta(hours=24)
        self.serial = getattr(self, "serial", 0) + 1
        auth = f"{scope}-{op}-{self.serial}"
        tx = self.tx(candidate)
        if scope == "activation-recovery":
            kind = "post-activation" if state["active_release"] == candidate else "compensation"
            binding = tx._operation_binding(operation, generation=state["pointer_generation"], recovery_kind=kind, authorization_retry_key=auth)
        else:
            binding = activation.activation_binding(operation_id=op, retry_key=auth, candidate_release=candidate, preparation_metadata_sha256=H("meta" + candidate),
                                                    incumbent_release=state["active_release"], previous_known_good_release=state["previous_known_good_release"],
                                                    rollback_target=state["active_release"] or retention.LEGACY_BASELINE_ID, expected_pointer_generation=state["pointer_generation"],
                                                    destination=str(self.root / "prepared"), execution_mode="operational", migration=self.plan(candidate, state), automatic_migration_backup=automatic_migration_backup)
        if tweak:
            binding.update(tweak)
        record = provenance.prepare_owner_authorization_record(self.identities[candidate], authorization_id=auth, issued_at=stamp(issued), expires_at=stamp(issued + ttl),
                                                               signing_key_id=kid, scope=scope, recovery_context="drill" if scope == "activation-recovery" else None,
                                                               verification_context_sha256=activation.activation_binding_digest(binding))
        return self.sign(record, kid)

    def plan(self, candidate, state):
        incumbent = state["active_release"]
        inv = self.inventories.get(candidate, [])
        base = self.inventories.get(incumbent, inv)
        plan = retention._default_migration_state()
        plan.update(required=inv != base, database_identity_sha256=H("db"), database_observation_sha256=H("server tuple"), candidate_inventory_sha256=migrations.inventory_digest(inv), incumbent_inventory_sha256=migrations.inventory_digest(base),
                    candidate_schema_sha256=H(json.dumps(inv)), incumbent_schema_sha256=H(json.dumps(base)), incumbent_runtime_integrity_sha256=H("rt"), rollback_compatibility_sha256=H("rb"))
        return plan

    def activate(self, name, op, *, kid="owner-key", automatic_migration_backup=None):
        candidate = self.ids[name]
        envelope = self.envelope("activation-forward", candidate, op, kid=kid, automatic_migration_backup=automatic_migration_backup)
        lc = self.lc(candidate)
        tx = lc.transaction
        typed = self.identities[candidate]
        auth = tx._authorization_retry_key(envelope)
        state = tx.store.load()
        tx.journal.reserve(envelope, typed, self.allow, self.trust, operation="activation-forward")
        tx.begin(operation_id=op, retry_key=auth, identity_sha256=candidate, preparation_metadata_sha256=H("meta" + candidate), envelope=envelope,
                 rollback_target=state["active_release"] or retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=self.plan(candidate, state), automatic_migration_backup=automatic_migration_backup,
                 database_observation_sha256=self.plan(candidate, state).get("database_observation_sha256"))
        return lc.activate(op, activation_envelope=envelope)

    def resume(self, name, op):
        return self.lc(self.ids[name]).activate(op)

    def rollback(self, name, op, envelope):
        candidate = self.ids[name]
        lc = self.lc(candidate)
        def reserve():  # mirrors the wrapper's replay reservation
            with lc.transaction.lifecycle_lock():
                replay = lc.transaction.journal
                authorization = provenance.verify_signed_authorization_record(envelope, self.trust, self.identities[candidate], self.allow, historical=True)
                if not replay._entry_exists(replay._path(authorization)):
                    replay.reserve(envelope, self.identities[candidate], self.allow, self.trust, operation="activation-recovery")
        return lc.rollback(op, envelope, reserve=reserve)

    def op(self, op):
        return self.store().load()["activation_operations"][op]

    def pointers(self):
        s = self.store().load()
        name = {v: k for k, v in self.ids.items()}
        return (name.get(s["active_release"]), name.get(s["previous_known_good_release"], s["previous_known_good_release"]), s["pointer_generation"])

    def snapshot(self, op):
        o = self.op(op)
        name = {v: k for k, v in self.ids.items()}
        return {"phase": o["phase"], "resume_at": o["intent"].get("recovery_phase"), "rollback_bound": o["rollback_authorization_record_sha256"] is not None,
                "progress": (o["rollback_progress"] or {}).get("phase"), "running": [name[r] for r in self.docker.running()], "pointers": self.pointers()}

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


def attempt(fn):
    try:
        fn()
        return "ok"
    except Crash as error:
        return f"CRASH at {error}"
    except Exception as error:
        return f"REFUSED: {error}"


class Scenarios(unittest.TestCase):
    def setUp(self):
        self.w = w = World()
        self.addCleanup(w.close)
        self.old_backup_receipt_path = activation.AUTOMATIC_BACKUP_RECEIPT_PATH
        activation.AUTOMATIC_BACKUP_RECEIPT_PATH = w.root / "backup-receipts" / "deploy-success.json"
        self.addCleanup(setattr, activation, "AUTOMATIC_BACKUP_RECEIPT_PATH", self.old_backup_receipt_path)
        base = [{"path": "prisma/migrations/1_base/migration.sql", "name": "1_base", "sha256": H("m1")}]
        w.inventories = {w.ids[n]: list(base) for n in "ICD"}
        w.db_applied = [{"name": "1_base", "checksum": H("m1")}]
        w.activate("I", "op-I")
        self.assertEqual(w.pointers()[0], "I")
        self.C = w.ids["C"]
        for name in ("execute_migrations", "inspect_database", "migration_inventory", "schema_digest"):
            self.addCleanup(setattr, migrations, name, getattr(migrations, name))
        migrations.inspect_database = lambda *a, **k: w.observed()
        migrations.migration_inventory = lambda root: w.inventories[Path(root).name]
        migrations.schema_digest = lambda root: H(json.dumps(w.inventories[Path(root).name]))

    def note(self, label, value=None):
        print(f"    [{self._testMethodName}] {label}: {value if value is not None else ''}")

    def durable(self):
        """Every byte of retention state and both replay journals."""
        files = [self.w.root / "publication" / "retention-state.json", *sorted((self.w.root / "journal").rglob("*")), *sorted((self.w.root / "delivery-journal").rglob("*"))]
        return {str(path): path.read_bytes() for path in files if path.is_file() and "lock" not in path.name}

    def fail_health(self, op="op-C"):
        self.w.health[self.C] = "bad"
        self.note("activate C", attempt(lambda: self.w.activate("C", op)))
        self.note("after failure", self.w.snapshot(op))

    def recovery(self, **kw):
        return self.w.envelope("activation-recovery", self.C, "op-C", **kw)

    def assert_restored(self):
        w = self.w
        self.assertEqual((w.op("op-C")["phase"], [r for r in w.docker.running()], w.pointers()[0]), ("successful-rollback", [w.ids["I"]], "I"))


class BeforeMigration(Scenarios):
    def test_01_health_failure_leaves_candidate_running_and_blocks_next_release(self):
        self.fail_health()
        self.assertEqual(self.w.op("op-C")["phase"], "recovery-required")
        self.assertEqual(self.w.docker.running(), [self.C])
        result = attempt(lambda: self.w.activate("D", "op-D"))
        self.note("next release", result)
        self.assertIn("unresolved", result)

    def test_02_owner_signed_rollback_restores_incumbent(self):
        self.fail_health()
        before = self.w.pointers()
        self.note("rollback", attempt(lambda: self.w.rollback("C", "op-C", self.recovery())))
        self.note("end", self.w.snapshot("op-C"))
        self.assert_restored()
        self.assertEqual(self.w.pointers(), before)
        self.assertEqual(attempt(lambda: self.w.activate("D", "op-D")), "ok")

    def test_03_crash_at_every_rollback_docker_step_converges_with_same_authority(self):
        for point in ("stop-before", "stop-after", "rm-before", "rm-after", "run-before"):  # run-after: test_15
            with self.subTest(point):
                self.setUp()
                self.fail_health()
                envelope = self.recovery()
                self.w.docker.fault[point] = Crash
                first = attempt(lambda: self.w.rollback("C", "op-C", envelope))
                second = attempt(lambda: self.w.rollback("C", "op-C", envelope))
                self.note(point, (first, second, self.w.snapshot("op-C")))
                self.assert_restored()

    def test_04_docker_error_during_rollback_converges_on_retry(self):
        for point in ("stop-before", "rm-before", "run-before", "run-after"):
            with self.subTest(point):
                self.setUp()
                self.fail_health()
                envelope = self.recovery()
                self.w.docker.fault[point] = lifecycle.LifecycleError
                first = attempt(lambda: self.w.rollback("C", "op-C", envelope))
                second = attempt(lambda: self.w.rollback("C", "op-C", envelope))
                third = attempt(lambda: self.w.rollback("C", "op-C", envelope))
                self.note(point, (first, second, third, self.w.snapshot("op-C")))
                self.assert_restored()

    def test_05_replay_and_wrong_authority_refused_without_side_effects(self):
        self.fail_health()
        w, mark = self.w, len(self.w.docker.log)
        cases = {
            "routine key": lambda: self.recovery(kid="routine-key"),
            "expired": lambda: self.recovery(issued=NOW() - timedelta(hours=30), ttl=timedelta(hours=1)),
            "forward scope": lambda: w.envelope("activation-forward", self.C, "op-C"),
            "other operation": lambda: self.recovery(tweak={"operation_id": "op-other"}),
            "stale generation": lambda: self.recovery(tweak={"expected_pointer_generation": 0}),
        }
        before = self.durable()
        for label, make in cases.items():
            result = attempt(lambda: w.rollback("C", "op-C", make()))
            self.note(label, result)
            self.assertTrue(result.startswith("REFUSED"), label)
        self.assertEqual(len(w.docker.log), mark)
        self.assertEqual(self.durable(), before)
        self.assertFalse(w.snapshot("op-C")["rollback_bound"])
        good = self.recovery()
        w.rollback("C", "op-C", good)
        marks = len(w.docker.log)
        self.note("same envelope again", attempt(lambda: w.rollback("C", "op-C", good)))
        self.assertEqual(len(w.docker.log), marks)

    def test_06_forward_resume_needs_no_new_authority(self):
        self.fail_health()
        self.w.health[self.C] = "ok"
        self.note("resume", attempt(lambda: self.w.resume("C", "op-C")))
        self.note("end", self.w.snapshot("op-C"))
        self.assertEqual(self.w.pointers()[0], "C")

    def test_07_forward_resume_cannot_restart_an_exited_candidate(self):
        self.fail_health()
        for container in self.w.docker.c.values():
            container["State"]["Running"] = False
        self.w.health[self.C] = "ok"
        first = attempt(lambda: self.w.resume("C", "op-C"))
        self.note("resume", first)
        self.note("end", self.w.snapshot("op-C"))
        self.assertIn("not running", first)
        self.note("rollback still possible", attempt(lambda: self.w.rollback("C", "op-C", self.recovery())))
        self.assert_restored()

    def test_08_recovery_authority_expiring_between_bind_and_consume_wedges(self):
        import time
        self.fail_health()
        w = self.w
        short = self.recovery(issued=NOW(), ttl=timedelta(seconds=4))
        lc = w.lc(self.C)
        lc.transaction.journal.reserve(short, w.identities[self.C], w.allow, w.trust, operation="activation-recovery")
        lc.transaction.begin_rollback("op-C", short)  # process dies here
        time.sleep(5)
        old = attempt(lambda: w.rollback("C", "op-C", short))
        new = attempt(lambda: w.rollback("C", "op-C", self.recovery()))
        fwd = attempt(lambda: w.resume("C", "op-C"))
        self.note("expired same", old); self.note("fresh", new); self.note("forward", fwd); self.note("end", w.snapshot("op-C"))
        self.assertTrue(all(r.startswith("REFUSED") for r in (old, new, fwd)))

    def test_09_rollback_after_failed_incumbent_stop_is_refused_without_using_authority(self):
        w = self.w
        w.docker.fault["stop-before"] = lifecycle.LifecycleError
        attempt(lambda: w.activate("C", "op-C"))
        result = attempt(lambda: w.rollback("C", "op-C", self.recovery()))
        self.note("rollback", result)
        self.assertTrue(result.startswith("REFUSED"))
        self.assertFalse(w.snapshot("op-C")["rollback_bound"])
        self.assertEqual(attempt(lambda: w.resume("C", "op-C")), "ok")
        self.assertEqual(w.pointers()[0], "C")

    def test_10_failed_incumbent_stop_forward_resume_without_rollback_authority(self):
        w = self.w
        w.docker.fault["stop-before"] = lifecycle.LifecycleError
        attempt(lambda: w.activate("C", "op-C"))
        self.note("resume", attempt(lambda: w.resume("C", "op-C")))
        self.note("end", w.snapshot("op-C"))
        self.assertEqual(w.pointers()[0], "C")

    def test_11_missing_rollback_target_is_refused_without_using_authority(self):
        self.fail_health()
        w = self.w
        lc = w.lc(self.C)
        lc._authenticated_target_contract = lambda *a: lifecycle._fail("authenticated rollback target is not retained")
        envelope = self.recovery()
        lc.transaction.journal.reserve(envelope, w.identities[self.C], w.allow, w.trust, operation="activation-recovery")
        self.assertIn("not retained", attempt(lambda: lc.rollback("op-C", envelope)))
        self.assertEqual((w.op("op-C")["phase"], w.snapshot("op-C")["rollback_bound"]), ("recovery-required", False))
        self.note("after material repaired", attempt(lambda: w.rollback("C", "op-C", envelope)))
        self.assert_restored()

    def test_12_candidate_start_failure_rolls_back(self):
        w = self.w
        w.docker.fault["run-before"] = lifecycle.LifecycleError
        self.note("activate C", attempt(lambda: w.activate("C", "op-C")))
        self.note("after failure", w.snapshot("op-C"))
        self.assertEqual(w.docker.running(), [])
        w.rollback("C", "op-C", self.recovery())
        self.assert_restored()

    def backup_proof(self, candidate, plan, *, operation_id="op-C", created=None):
        w = self.w
        preparation_path = w.root / "prepared" / f"candidate-{candidate}" / "preparation.json"
        preparation_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        preparation_path.write_bytes(b"meta" + candidate.encode("ascii"))
        preparation_path.chmod(0o600)
        created = created or max(NOW(), datetime.fromtimestamp(preparation_path.stat().st_mtime, timezone.utc) + timedelta(seconds=3))
        created = created.replace(microsecond=(created.microsecond // 1000) * 1000)
        completed = created + timedelta(seconds=20)
        verified = completed + timedelta(seconds=1)
        backup_id = created.strftime("%Y%m%dT%H%M%S") + f"{created.microsecond // 1000:03d}Z-fixture"
        proof = {"contract": "clashcookies.automatic-migration-backup-proof", "version": 1,
                "target_sha": w.identities[candidate].source_sha,
                "operation_id": operation_id, "preparation_metadata_sha256": H("meta" + candidate),
                "candidate_inventory_sha256": plan["candidate_inventory_sha256"],
                "candidate_schema_sha256": plan["candidate_schema_sha256"],
                "database_identity_sha256": plan["database_identity_sha256"],
                "database_observation_sha256": plan["database_observation_sha256"],
                "receipt_id": "a" * 32, "backup_id": backup_id, "invocation_id": "b" * 32, "backup_sha256": H("backup"), "bytes": 13,
                "created_at": stamp(created), "completed_at": stamp(completed), "verified_at": stamp(verified),
                "daily_object_key": f"clashcookies-prod/daily/{created:%Y/%m/%d}/clashcookies-prod-{backup_id}.dump.age"}
        receipt = {"contract": "clashcookies.backup-success-receipt", "version": 1, "receiptId": proof["receipt_id"], "invocationId": proof["invocation_id"], "completedAt": proof["completed_at"], "backupId": backup_id, "createdAt": proof["created_at"], "bytes": 13, "sha256": proof["backup_sha256"], "databaseIdentitySha256": proof["database_observation_sha256"], "objects": [{"key": proof["daily_object_key"], "retentionClass": "daily", "bytes": 13, "sha256": proof["backup_sha256"]}]}
        path = activation.AUTOMATIC_BACKUP_RECEIPT_PATH
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_bytes(json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode())
        path.chmod(0o640)
        return proof

    def test_13_routine_key_migration_requires_exact_backup_proof_and_activates(self):
        w = self.w
        w.inventories[self.C] = w.inventories[self.C] + [{"path": "prisma/migrations/2_new/migration.sql", "name": "2_new", "sha256": H("m2")}]
        mark = len(w.docker.log)
        state = w.store().load()
        candidate = w.ids["C"]
        plan = w.plan(candidate, state)
        missing = attempt(lambda: w.activate("C", "op-missing-proof", kid="routine-key"))
        self.assertIn("routine authorization key cannot activate a database migration without exact backup evidence", missing)
        self.assertEqual((len(w.docker.log), w.docker.running(), "op-missing-proof" in w.store().load()["activation_operations"]), (mark, [w.ids["I"]], False))

        proof = self.backup_proof(candidate, plan)
        for label, mutate in (("wrong inventory", lambda item: item.update(candidate_inventory_sha256=H("wrong"))),
                              ("wrong database", lambda item: item.update(database_identity_sha256=H("wrong"))),
                              ("missing receipt", lambda item: item.update(receipt_id="bad")),
                              ("stale backup", lambda item: item.update(created_at=stamp(NOW() - timedelta(days=2)), completed_at=stamp(NOW() - timedelta(days=2) + timedelta(seconds=20)), verified_at=stamp(NOW() - timedelta(days=2) + timedelta(seconds=21))))):
            invalid = copy.deepcopy(proof)
            mutate(invalid)
            invalid["operation_id"] = f"op-{label.replace(' ', '-')}"
            with self.subTest(label=label):
                refused = attempt(lambda: w.activate("C", invalid["operation_id"], kid="routine-key", automatic_migration_backup=invalid))
                self.assertTrue(any(phrase in refused for phrase in ("does not match", "malformed", "stale")), refused)
                self.assertEqual(w.docker.running(), [w.ids["I"]])

        changed = copy.deepcopy(proof)
        changed["operation_id"] = "op-changed-binding"
        changed["backup_sha256"] = H("changed-after-signing")
        signed_proof = {**proof, "operation_id": "op-changed-binding"}
        envelope = w.envelope("activation-forward", candidate, "op-changed-binding", kid="routine-key", automatic_migration_backup=signed_proof)
        tx = w.tx(candidate)
        with self.assertRaisesRegex(activation.ActivationError, "does not match the fixed receiver-owned receipt|stale or contradictory"):
            tx.begin(operation_id="op-changed-binding", retry_key=tx._authorization_retry_key(envelope), identity_sha256=candidate,
                     preparation_metadata_sha256=H("meta" + candidate), envelope=envelope,
                     rollback_target=retention.LEGACY_BASELINE_ID, execution_mode="operational", migration=plan,
                     automatic_migration_backup=changed, database_observation_sha256=plan["database_observation_sha256"])
        self.assertEqual(w.docker.running(), [w.ids["I"]])

        original_validate_history = migrations.validate_exact_history
        original_historical_prefix = migrations._historical_prefix
        original_supported_prefix = migrations._supported_baseline_prefix
        original_execute_migrations = migrations.execute_migrations
        migrations.validate_exact_history = lambda *_args, **_kwargs: None
        migrations._historical_prefix = lambda inventory: inventory
        migrations._supported_baseline_prefix = lambda inventory: inventory
        migrations.execute_migrations = lambda *_args, **_kwargs: {"status": "applied", "tool": "synthetic-boundary"}
        w.db_applied = [{"name": item["name"], "checksum": item["sha256"]} for item in w.inventories[candidate]]
        self.addCleanup(setattr, migrations, "validate_exact_history", original_validate_history)
        self.addCleanup(setattr, migrations, "_historical_prefix", original_historical_prefix)
        self.addCleanup(setattr, migrations, "_supported_baseline_prefix", original_supported_prefix)
        self.addCleanup(setattr, migrations, "execute_migrations", original_execute_migrations)
        original_safe = migrations.assert_automatic_migration_sql_safe
        migrations.assert_automatic_migration_sql_safe = lambda *_args: None
        self.addCleanup(setattr, migrations, "assert_automatic_migration_sql_safe", original_safe)
        result = attempt(lambda: w.activate("C", "op-C", kid="routine-key", automatic_migration_backup=proof))
        self.note("activate C", result)
        self.assertEqual(result, "ok")
        self.assertEqual(w.op("op-C")["automatic_migration_backup"], proof)
        self.assertEqual(w.pointers()[0], "C")
        self.assertEqual(len(w.docker.running()), 1)

    def test_14_crash_at_every_forward_docker_step_resumes_without_new_authority(self):
        for point in ("stop-before", "stop-after", "rm-before", "run-before", "run-after"):  # rm-after: test_16
            with self.subTest(point):
                self.setUp()
                w = self.w
                w.docker.fault[point] = Crash
                first = attempt(lambda: w.activate("C", "op-C"))
                second = attempt(lambda: w.resume("C", "op-C"))
                self.note(point, (first, second, w.snapshot("op-C")))
                self.assertEqual(w.pointers()[0], "C")

    def test_15_crash_right_after_rollback_target_start_converges(self):
        self.fail_health()
        w, envelope = self.w, self.recovery()
        w.docker.fault["run-after"] = Crash
        self.assertTrue(attempt(lambda: w.rollback("C", "op-C", envelope)).startswith("CRASH"))
        self.assertEqual(attempt(lambda: w.rollback("C", "op-C", envelope)), "ok")
        self.assert_restored()

    def test_16_owner_rollback_restores_incumbent_removed_before_the_stop_was_recorded(self):
        for fault in (Crash, lifecycle.LifecycleError):
            with self.subTest(fault.__name__):
                self.setUp()
                w = self.w
                w.docker.fault["rm-after"] = fault
                attempt(lambda: w.activate("C", "op-C"))
                self.assertEqual(w.docker.running(), [])
                self.assertEqual(attempt(lambda: w.rollback("C", "op-C", self.recovery())), "ok")
                self.assert_restored()

    def test_17_forward_resume_after_incumbent_removal(self):
        for fault in (Crash, lifecycle.LifecycleError):
            with self.subTest(fault.__name__):
                self.setUp()
                w = self.w
                w.docker.fault["rm-after"] = fault
                attempt(lambda: w.activate("C", "op-C"))
                self.assertEqual(attempt(lambda: w.resume("C", "op-C")), "ok")
                self.assertEqual(w.pointers()[0], "C")

    def test_18_wrong_authority_records_nothing_after_incumbent_removal(self):
        w = self.w
        w.docker.fault["rm-after"] = Crash
        attempt(lambda: w.activate("C", "op-C"))
        for envelope in (self.recovery(kid="routine-key"), w.envelope("activation-forward", self.C, "op-C")):
            self.assertTrue(attempt(lambda: w.rollback("C", "op-C", envelope)).startswith("REFUSED"))
        self.assertEqual((w.op("op-C")["phase"], w.op("op-C")["observations"], w.docker.running()), ("incumbent-stop-intent", {}, []))


class AfterMigration(Scenarios):
    def setUp(self):
        super().setUp()
        w = self.w
        w.inventories[self.C] = w.inventories[self.C] + [{"path": "prisma/migrations/2_new/migration.sql", "name": "2_new", "sha256": H("m2")}]
        def execute(*a, **k):
            w.db_applied = [{"name": i["name"], "checksum": i["sha256"]} for i in w.inventories[self.C]]
            return {"status": "applied", "tool": "retained-prisma"}

        migrations.execute_migrations = execute

    def test_20_rollback_refused_after_migration_keeps_forward_resume(self):
        self.fail_health()
        w = self.w
        self.assertEqual(w.op("op-C")["migration"]["outcome"], "applied")
        mark, before = len(w.docker.log), self.durable()
        result = attempt(lambda: w.rollback("C", "op-C", self.recovery()))
        self.note("rollback", result)
        self.assertIn("not compatible", result)
        self.assertEqual(self.durable(), before)
        self.assertEqual((len(w.docker.log), w.snapshot("op-C")["rollback_bound"]), (mark, False))
        w.health[self.C] = "ok"
        self.assertEqual(attempt(lambda: w.resume("C", "op-C")), "ok")
        self.assertEqual(w.pointers()[0], "C")

    def test_24_unreadable_migration_state_refuses_without_using_authority(self):
        self.fail_health()
        w = self.w
        def unreadable(*a, **k):
            raise migrations.MigrationCompatibilityError("database migration history contains an unfinished migration")
        migrations.inspect_database = unreadable
        mark = len(w.docker.log)
        self.assertIn("unfinished", attempt(lambda: w.rollback("C", "op-C", self.recovery())))
        self.assertEqual((len(w.docker.log), w.snapshot("op-C")["rollback_bound"]), (mark, False))

    def test_23_exited_candidate_after_migration_has_no_supported_exit(self):
        self.fail_health()
        w = self.w
        for container in w.docker.c.values():
            container["State"]["Running"] = False
        w.health[self.C] = "ok"
        forward = attempt(lambda: w.resume("C", "op-C"))
        rollback = attempt(lambda: w.rollback("C", "op-C", self.recovery()))
        again = attempt(lambda: w.resume("C", "op-C"))
        self.note("forward", forward); self.note("rollback", rollback); self.note("forward again", again); self.note("end", w.snapshot("op-C"))
        self.assertTrue(all(r.startswith("REFUSED") for r in (forward, rollback, again)))
        self.assertEqual((w.docker.running(), w.snapshot("op-C")["rollback_bound"]), ([], False))

    def test_21_forward_resume_after_migration_succeeds_if_rollback_was_never_bound(self):
        self.fail_health()
        self.w.health[self.C] = "ok"
        self.note("resume", attempt(lambda: self.w.resume("C", "op-C")))
        self.note("end", self.w.snapshot("op-C"))
        self.assertEqual(self.w.pointers()[0], "C")

    def test_22_migration_failure_before_apply_can_roll_back(self):
        def fail(*a, **k):
            raise migrations.MigrationCompatibilityError("migration runner failed before apply")

        migrations.execute_migrations = fail
        w = self.w
        self.note("activate C", attempt(lambda: w.activate("C", "op-C")))
        self.note("after failure", w.snapshot("op-C"))
        self.assertEqual(w.docker.running(), [])
        self.note("rollback", attempt(lambda: w.rollback("C", "op-C", self.recovery())))
        self.note("end", w.snapshot("op-C"))
        self.assert_restored()


if __name__ == "__main__":
    unittest.main(verbosity=2)
