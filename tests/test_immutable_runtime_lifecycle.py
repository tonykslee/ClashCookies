import importlib.util
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
from types import SimpleNamespace
import tempfile
import unittest
import sys
from unittest.mock import patch
from contextlib import contextmanager


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


lifecycle_module = load("immutable_runtime_lifecycle_test", "immutable_runtime_lifecycle.py")
preparation_module = load("immutable_runtime_preparation_lifecycle_test", "immutable_runtime_preparation.py")


class ImmutableRuntimeLifecycleTests(unittest.TestCase):
    def _contract(self, root: Path, *, source_sha: str | None = None):
        runtime = root / "runtime"
        runtime.mkdir(exist_ok=True)
        return lifecycle_module.RuntimeExecutionContract(
            operation_id="operation-1",
            release_id="a" * 64,
            preparation_metadata_sha256="b" * 64,
            runtime_root=runtime,
            runtime_integrity={"tree_sha256": "c" * 64, "bytes": 1, "entries": 1},
            image="node:20-bookworm@sha256:" + "d" * 64,
            image_digest="sha256:" + "d" * 64,
            image_id="sha256:" + "e" * 64,
            platform="linux/amd64",
            configuration_sha256="f" * 64,
            env_file=None,
            source_sha=source_sha,
        )

    def test_run_contract_is_prebuilt_direct_and_does_not_mount_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "runtime"
            runtime.mkdir()
            tx = SimpleNamespace(
                prepared_root=root / "prepared",
                store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"),
                trusted_root=root / "trusted",
            )
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(
                tx,
                lifecycle_module.LifecycleConfig(container_name="cc-candidate", network="cc-test", host_port=18080),
            )
            contract = lifecycle_module.RuntimeExecutionContract(
                operation_id="operation-1",
                release_id="a" * 64,
                preparation_metadata_sha256="b" * 64,
                runtime_root=runtime,
                runtime_integrity={"tree_sha256": "c" * 64, "bytes": 1, "entries": 1},
                image="node:20-bookworm@sha256:" + "d" * 64,
                image_digest="sha256:" + "d" * 64,
                image_id="sha256:" + "e" * 64,
                platform="linux/amd64",
                configuration_sha256="f" * 64,
                env_file=None,
            )
            arguments = lifecycle_module.ImmutableRuntimeLifecycle._run_arguments(lifecycle, contract)

            self.assertIn("--pull=never", arguments)
            self.assertIn("--read-only", arguments)
            self.assertIn("--log-driver", arguments)
            self.assertEqual(arguments[arguments.index("--log-driver") + 1], "json-file")
            self.assertIn("max-size=25m", arguments)
            self.assertIn("max-file=3", arguments)
            self.assertIn("--restart", arguments)
            self.assertEqual(arguments[arguments.index("--restart") + 1], "no")
            self.assertIn(f"{runtime}:/app:ro", arguments)
            self.assertEqual(arguments[-2:], ["node", "/app/dist/ClashCookies.js"])
            self.assertNotIn("npm", arguments)
            self.assertNotIn("migrate", arguments)
            self.assertNotIn("build", arguments)
            self.assertNotIn(str(tx.store.repository_root), arguments)

    def test_raid_runtime_binding_uses_static_inventory_validation_without_catalog_fabrication(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "runtime"
            runtime.mkdir()
            incumbent_root = root / "incumbent"
            incumbent_root.mkdir()
            candidate = [{"name": lifecycle_module.migrations.HISTORICAL_RAID, "path": "prisma/migrations/raid/migration.sql", "sha256": lifecycle_module.migrations.RAID_CANDIDATE_CHECKSUM}]
            incumbent = [{"name": lifecycle_module.migrations.HISTORICAL_RAID, "path": "prisma/migrations/raid/migration.sql", "sha256": lifecycle_module.migrations.RAID_INCUMBENT_CHECKSUM}]
            integrity = {"tree_sha256": "d" * 64, "bytes": 1, "entries": 1}
            migration = {"required": False, "candidate_inventory_sha256": lifecycle_module.migrations.inventory_digest(candidate), "incumbent_inventory_sha256": lifecycle_module.migrations.inventory_digest(incumbent), "candidate_schema_sha256": "c" * 64, "incumbent_schema_sha256": "c" * 64, "incumbent_runtime_integrity_sha256": hashlib.sha256(lifecycle_module._canonical(integrity)).hexdigest(), "database_identity_sha256": "e" * 64, "rollback_compatibility_sha256": "f" * 64, "compatibility": {"contract": lifecycle_module.migrations.RAID_CATALOG_COMPATIBILITY, "version": 1, "migration_name": lifecycle_module.migrations.HISTORICAL_RAID, "database_checksum": lifecycle_module.migrations.RAID_CANDIDATE_CHECKSUM, "observed_layout": "candidate", "compatible_runtimes": ["incumbent", "candidate"], "database_migration_required": False}, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}
            operation = {"operation_id": "operation-1", "incumbent_release": None, "migration": migration}
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(legacy_baseline_status=lambda: {"runtime_path": str(incumbent_root)}), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080))
            contract = self._contract(root)
            with patch.object(lifecycle_module.migrations, "migration_inventory", side_effect=[candidate, incumbent]), \
                    patch.object(lifecycle_module.migrations, "schema_digest", return_value="c" * 64), \
                    patch.object(lifecycle_module.preparation, "_integrity", return_value={"tree_sha256": "d" * 64, "bytes": 1, "entries": 1}), \
                    patch.object(lifecycle_module.migrations, "validate_raid_inventory_transition") as observed_validator, \
                    patch.object(lifecycle_module.migrations, "validate_raid_inventory_transition_static") as static_validator:
                lifecycle._migration_runtime_binding(operation, contract)
            static_validator.assert_called_once()
            observed_validator.assert_not_called()

    def test_docker_client_forwards_stdin_to_the_runner(self) -> None:
        calls = []

        def runner(arguments, **kwargs):
            calls.append((arguments, kwargs))
            return subprocess.CompletedProcess(arguments, 0, "", "")

        client = lifecycle_module.DockerClient(runner=runner)
        client.run(["container", "start", "--interactive", "container-id"], timeout=3, input_text="SELECT 1;\n")

        self.assertEqual(calls[0][1]["input"], "SELECT 1;\n")
        self.assertTrue(calls[0][1]["shell"] is False)

    def test_exact_interrupted_candidate_is_adopted_without_empty_singleton_gate(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout", load=lambda: {"activation_operations": {"operation-1": {"candidate_release": "a" * 64}}}), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080))
            contract = self._contract(root)
            inspected = {"Id": "partial-candidate-id", "Name": "/cc", "Image": contract.image_id, "Config": {"Labels": {"com.clashcookies.runtime": "immutable", "com.clashcookies.activation-operation": contract.operation_id, "com.clashcookies.release": contract.release_id, "com.clashcookies.source-sha": contract.release_id}, "Cmd": list(contract.command), "Entrypoint": [], "WorkingDir": "/app", "Env": [], "Hostname": "partial-candidate-id"}, "State": {"Status": "created", "Running": False, "Restarting": False, "Pid": 0, "StartedAt": "2026-11-29T00:00:00Z"}, "HostConfig": {"ReadonlyRootfs": True, "RestartPolicy": {"Name": "no"}, "NetworkMode": "default", "PortBindings": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18080"}]}}, "NetworkSettings": {"Ports": {}, "Networks": {"bridge": {}}}, "Mounts": [{"Type": "bind", "Source": str(contract.runtime_root), "Destination": "/app", "RW": False}]}
            calls: list[list[str]] = []

            class Docker:
                def container_ids(self, *, name=None, timeout):
                    return [inspected["Id"]]

                def inspect_container(self, _container_id, *, timeout):
                    return inspected

                def run(self, arguments, *, timeout, input_text=None):
                    calls.append(arguments)
                    if arguments[:3] == ["container", "start", inspected["Id"]]:
                        inspected["State"].update({"Status": "running", "Running": True})
                    return subprocess.CompletedProcess(arguments, 0, "", "")

            lifecycle.docker = Docker()
            lifecycle._inspect_exact = lambda _container_id, _contract, require_running: (inspected, {"container_id": inspected["Id"], "image_id": contract.image_id, "process_incarnation": {"pid": 1, "started_at": inspected["State"]["StartedAt"]}, "mounts": [], "configuration_sha256": contract.configuration_sha256})
            candidate_id, _ = lifecycle._run_candidate("operation-1", contract)

            self.assertEqual(candidate_id, inspected["Id"])
            self.assertEqual(calls, [["container", "start", inspected["Id"]]])

    def test_config_bounds_reject_unbounded_or_ambiguous_values(self) -> None:
        with self.assertRaisesRegex(lifecycle_module.LifecycleError, "timeout"):
            lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, health_timeout_seconds=301).validate()
        with self.assertRaisesRegex(lifecycle_module.LifecycleError, "container name"):
            lifecycle_module.LifecycleConfig(container_name="bad name", network="cc", host_port=18080).validate()

        with self.assertRaisesRegex(lifecycle_module.LifecycleError, "application readiness"):
            lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, health_path="/livez").validate()

    def test_health_rejects_unbound_fixture_response(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080, health_provenance="fixture"))
            contract = self._contract(root)

            class Response:
                status = 200

                def __enter__(self):
                    return self

                def __exit__(self, *_args):
                    return False

                def read(self, _limit):
                    return json.dumps({"status": "ok", "service": "clashcookies", "timestamp": lifecycle_module._now(), "runtime": {"runtime_identity_sha256": contract.release_id, "preparation_metadata_sha256": contract.preparation_metadata_sha256, "operation_id": contract.operation_id, "container_id": "container-1"}}).encode()

            with patch.object(lifecycle_module, "urlopen", return_value=Response()):
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "provenance"):
                    lifecycle._health(contract, {"container_id": "container-1"})

    def test_application_health_requires_readiness_checks_and_exact_process(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080, health_provenance="application"))
            contract = self._contract(root)

            class Response:
                status = 200

                def __enter__(self):
                    return self

                def __exit__(self, *_args):
                    return False

                def read(self, _limit):
                    return json.dumps({"status": "ok", "service": "clashcookies", "checks": {"database": "skipped", "discord": "not_ready"}, "timestamp": lifecycle_module._now(), "runtime": {"runtime_identity_sha256": contract.release_id, "preparation_metadata_sha256": contract.preparation_metadata_sha256, "operation_id": contract.operation_id, "container_id": "123456789abc", "provenance": "application"}}).encode()

            expected = {"Id": "123456789abcdef", "State": {"StartedAt": "2000-01-01T00:00:00Z"}, "Config": {"Hostname": "123456789abc"}}
            with patch.object(lifecycle_module, "urlopen", return_value=Response()):
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "application-ready"):
                    lifecycle._health(contract, expected)

    def test_failed_candidate_health_requires_recovery_without_replacing_rollback_target(self) -> None:
        """Keep the known-good pointer and authority unchanged after health failure."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            contract = self._contract(root)
            rollback_target = lifecycle_module.retention.LEGACY_BASELINE_ID
            operation = {
                "operation_id": contract.operation_id,
                "phase": "candidate-start-observed",
                "execution_mode": "operational",
                "candidate_release": contract.release_id,
                "rollback_target": rollback_target,
                "incumbent_release": rollback_target,
                "observations": {},
                "intent": {},
                "rollback_authorization_record_sha256": None,
                "migration": {"required": False},
            }
            store_state = {
                "pointer_generation": 11,
                "active_release": rollback_target,
                "activation_operations": {contract.operation_id: operation},
            }

            class Store:
                def load(self):
                    return store_state

                def legacy_baseline_status(self):
                    return {"identity": {"container_observation": {"container_id": "incumbent-container"}}}

            Store.root = root / "retention"
            Store.repository_root = root / "checkout"

            class Tx:
                store = Store()

                @contextmanager
                def lifecycle_lock(self):
                    yield

                def advance(self, operation_id, phase, *, assume_locked=False):
                    failed = self.store.load()["activation_operations"][operation_id]
                    failed["intent"]["recovery_phase"] = failed["phase"]
                    failed["phase"] = phase

            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(
                Tx(), lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080)
            )
            container = {"Id": "candidate-container", "Image": contract.image_id, "State": {"StartedAt": "2026-12-20T00:00:00Z"}}

            class Docker:
                def container_ids(self, *, name=None, timeout):
                    return [container["Id"]]

                def inspect_container(self, _container_id, *, timeout):
                    return container

            lifecycle.docker = Docker()
            with patch.object(lifecycle, "_candidate_contract", return_value=contract), \
                    patch.object(lifecycle, "_legacy_contract", return_value=contract), \
                    patch.object(lifecycle, "_inspect_exact", return_value=(container, {"container_id": container["Id"]})), \
                    patch.object(lifecycle, "_health", side_effect=lifecycle_module.LifecycleError("candidate health rejected")):
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "candidate health rejected"):
                    lifecycle.activate(contract.operation_id, activation_envelope=None)

            failed = store_state["activation_operations"][contract.operation_id]
            self.assertEqual(failed["phase"], "recovery-required")
            self.assertEqual(failed["intent"]["recovery_phase"], "candidate-start-observed")
            self.assertEqual(failed["rollback_target"], rollback_target)
            self.assertIsNone(failed["rollback_authorization_record_sha256"])
            self.assertEqual(store_state["active_release"], rollback_target)
            self.assertEqual(store_state["pointer_generation"], 11)

    def test_evidence_uses_normalized_inspection_schema(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            operation = {"operation_id": "operation-1", "candidate_release": "a" * 64, "preparation_metadata_sha256": "b" * 64}
            tx = SimpleNamespace(
                store=SimpleNamespace(load=lambda: {"activation_operations": {"operation-1": operation}}),
                prepared_root=root / "prepared",
                trusted_root=root / "trusted",
            )
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080))
            contract = self._contract(root)
            inspection = {
                "container_id": "123456789abc",
                "image_id": contract.image_id,
                "process_incarnation": {"pid": 42, "started_at": "2026-01-01T00:00:00Z"},
                "mounts": [],
                "configuration_sha256": contract.configuration_sha256,
            }
            evidence = lifecycle._evidence("candidate-health-verified", "candidate", operation["candidate_release"], contract, inspection, health={"status": "healthy"})
            self.assertEqual(evidence["container_id"], inspection["container_id"])
            self.assertEqual(evidence["configuration_sha256"], inspection["configuration_sha256"])

    def test_activate_proves_candidate_before_any_docker_side_effect(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            operation = {"operation_id": "operation-1", "phase": "authorization-consumed", "execution_mode": "operational", "candidate_release": "a" * 64, "preparation_metadata_sha256": "b" * 64, "incumbent_release": None, "observations": {}}

            class Store:
                pass

            Store.root = root / "retention"
            Store.repository_root = root / "checkout"

            def load(self):
                return {"activation_operations": {"operation-1": operation}}

            def legacy_baseline_status(self):
                return {"identity": {"container_observation": {"container_id": "incumbent-1"}}}

            Store.load = load
            Store.legacy_baseline_status = legacy_baseline_status

            class Tx:
                store = Store()

                @contextmanager
                def lifecycle_lock(self):
                    yield

                def advance(self, *_args, **_kwargs):
                    raise AssertionError("durable phase must not advance before candidate admission")

            class Docker:
                def __init__(self):
                    self.calls = []

                def __getattr__(self, name):
                    def call(*_args, **_kwargs):
                        self.calls.append(name)
                        return []
                    return call

            docker = Docker()
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(Tx(), lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080), docker=docker)

            def missing_material(_operation_id):
                raise lifecycle_module.LifecycleError("prepared candidate material is missing")

            lifecycle._candidate_contract = missing_material
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "prepared candidate"):
                lifecycle.activate("operation-1")
            self.assertEqual(docker.calls, [])

    def test_activate_resumes_observed_recovery_through_dedicated_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            operation = {
                "operation_id": "operation-1",
                "phase": "recovery-required",
                "execution_mode": "operational",
                "candidate_release": "a" * 64,
                "preparation_metadata_sha256": "b" * 64,
                "runtime_identity_sha256": "a" * 64,
                "rollback_authorization_record_sha256": None,
                "intent": {"recovery_phase": "incumbent-stop-observed"},
                "observations": {"incumbent-stop-observed": {"contract": "persisted-authenticated-observation"}},
            }
            state = {"activation_operations": {"operation-1": operation}}
            calls: list[tuple[str, str]] = []

            class Store:
                def __init__(self):
                    self.root = root / "retention"
                    self.repository_root = root / "checkout"

                def load(self):
                    return state

            class Tx:
                prepared_root = root / "prepared"
                trusted_root = root / "trusted"

                def __init__(self):
                    self.store = Store()

                @contextmanager
                def lifecycle_lock(self):
                    yield

                def resume_recovery(self, operation_id, phase, *, assume_locked):
                    calls.append(("resume", phase))
                    self.store.load()["activation_operations"][operation_id]["phase"] = phase
                    self.store.load()["activation_operations"][operation_id]["intent"].pop("recovery_phase")

                def advance(self, *_args, **_kwargs):
                    calls.append(("advance", str(_args[1])))
                    raise AssertionError("observed recovery must not use generic advance")

            tx = Tx()
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(
                tx,
                lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080),
            )

            def candidate_boundary(_operation_id):
                raise lifecycle_module.LifecycleError("candidate admission boundary reached")

            lifecycle._candidate_contract = candidate_boundary
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "candidate admission boundary"):
                lifecycle.activate("operation-1")
            self.assertEqual(calls, [("resume", "incumbent-stop-observed")])

    def test_only_reentry_after_the_incumbent_stopped_resumes_an_interrupted_migration(self) -> None:
        migrations = lifecycle_module.migrations
        inventory = [{"name": f"2026010{index}000000_step", "path": f"prisma/migrations/2026010{index}000000_step/migration.sql", "sha256": str(index) * 64} for index in range(1, 6)]
        incumbent, candidate = inventory[:2], inventory
        # Applied out of name order: complete incumbent plus the first pending migration.
        partial = [{"name": item["name"], "checksum": item["sha256"]} for item in (inventory[1], inventory[0], inventory[2])]
        refused = "historical prefix"
        for label, phase, recovery_phase, applied, expected in (
            ("interruption was recorded", "recovery-required", "incumbent-stop-observed", partial, None),
            ("process died without recording it", "incumbent-stop-observed", None, partial, None),
            ("first pass", "incumbent-stop-intent", None, partial, refused),
            ("recovery that never reached migration", "recovery-required", "incumbent-stop-intent", partial, refused),
            ("gap", "recovery-required", "incumbent-stop-observed", [*partial[:2], {"name": inventory[3]["name"], "checksum": inventory[3]["sha256"]}], "not the complete authenticated incumbent"),
        ):
            with self.subTest(label), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                operation = {
                    "operation_id": "operation-1", "phase": phase, "execution_mode": "operational", "candidate_release": "a" * 64,
                    "preparation_metadata_sha256": "b" * 64, "incumbent_release": None, "rollback_target": None, "rollback_authorization_record_sha256": None,
                    "migration": {"required": True, "database_identity_sha256": "d" * 64}, "intent": {"recovery_phase": recovery_phase}, "observations": {},
                }

                class Tx:
                    prepared_root = root / "prepared"
                    trusted_root = root / "trusted"
                    store = SimpleNamespace(root=root / "retention", repository_root=root / "checkout", load=lambda: {"activation_operations": {"operation-1": operation}})

                    @contextmanager
                    def lifecycle_lock(self):
                        yield

                    def advance(self, _operation_id, phase, **_kwargs):
                        operation["phase"] = phase

                    def resume_recovery(self, _operation_id, phase, **_kwargs):
                        operation["phase"] = phase

                    def revalidate_lifecycle_boundary(self, _operation_id, *, expected_phase, **_kwargs):
                        assert operation["phase"] == expected_phase

                lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(Tx(), lifecycle_module.LifecycleConfig(container_name="cc", network="bridge", host_port=18080))
                lifecycle._candidate_contract = lambda _operation_id, **_kwargs: SimpleNamespace(image_id="image", runtime_root=root, env_file=root / "env")
                lifecycle._legacy_contract = lambda _operation_id: None
                lifecycle._expected_incumbent_id = lambda _operation: None
                lifecycle._assert_singleton = lambda **_kwargs: None
                lifecycle._assert_migration_database_compatibility = lambda *_args, **_kwargs: None
                lifecycle._record_incumbent_stopped = lambda *_args: operation.update(phase="incumbent-stop-observed")
                lifecycle._migration_inventories = lambda *_args: (candidate, incumbent)
                lifecycle._migration_runtime_binding = lambda *_args: None
                lifecycle._migration_runners = lambda *_args: (None, None)
                observed = migrations.DatabaseMigrationState("d" * 64, tuple(applied), {}, {}, True, 1)
                with patch.object(migrations, "inspect_database", return_value=observed), \
                        patch.object(migrations, "execute_migrations", side_effect=migrations.MigrationCompatibilityError("reached Prisma")) as execute:
                    with self.assertRaisesRegex(migrations.MigrationCompatibilityError, expected or "reached Prisma"):
                        lifecycle.activate("operation-1")
                self.assertEqual(operation["phase"], "recovery-required")
                if expected is None:
                    self.assertIs(execute.call_args.kwargs["resuming"], True)
                    self.assertEqual(execute.call_args.kwargs["completed_baseline"], incumbent)
                else:
                    execute.assert_not_called()

    def _runtime_env_fixture(self, root: Path, env_text: str):
        env_file = root / "runtime.env"
        env_file.write_text(env_text, encoding="utf-8")
        env_file.chmod(0o600)
        runtime = root / "runtime"
        runtime.mkdir()
        tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
        lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc-app", network="cc-prod", host_port=18080, env_file=env_file))

        def contract():
            # The same construction restart_committed and activate use: re-read the file, re-digest.
            return lifecycle._finalize_contract(lifecycle_module.RuntimeExecutionContract(
                operation_id="operation-1", release_id="a" * 64, preparation_metadata_sha256="b" * 64, runtime_root=runtime,
                runtime_integrity={"tree_sha256": "c" * 64, "bytes": 1, "entries": 1}, image="node:20-bookworm@sha256:" + "d" * 64,
                image_digest="sha256:" + "d" * 64, image_id="sha256:" + "e" * 64, platform="linux/amd64",
                configuration_sha256="f" * 64, env_file=env_file, source_sha="a" * 40))

        def container_started_from(current):
            """Inspection of a container created by `docker run --env-file` from the file's current text."""
            env = dict(lifecycle._expected_env(current))
            return {
                "Id": "container-id", "Image": current.image_id,
                "State": {"Running": True, "Restarting": False, "Pid": 7, "StartedAt": "2026-12-11T00:00:00Z"},
                "Config": {"Labels": {"com.clashcookies.runtime": "immutable", "com.clashcookies.activation-operation": current.operation_id, "com.clashcookies.release": current.release_id, "com.clashcookies.source-sha": "a" * 40},
                           "Cmd": list(current.command), "Entrypoint": [], "WorkingDir": "/app", "Env": [f"{key}={value}" for key, value in env.items()]},
                "HostConfig": {"ReadonlyRootfs": True, "LogConfig": {"Type": "json-file", "Config": dict(lifecycle_module.IMMUTABLE_LOG_OPTIONS)}, "RestartPolicy": {"Name": "no"}, "NetworkMode": "cc-prod", "PortBindings": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18080"}]}},
                "NetworkSettings": {"Networks": {"cc-prod": {}}},
                "Mounts": [{"Type": "bind", "Source": str(runtime), "Destination": "/app", "RW": False}],
            }
        return env_file, lifecycle, contract, container_started_from

    def test_editing_the_runtime_env_file_cannot_be_applied_by_committed_restart(self) -> None:
        """restart_committed re-derives the contract from the CURRENT file, then runs _inspect_exact on the
        incumbent that was started from the OLD file. Both enablement and key changes therefore fail closed."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file, lifecycle, contract, started_from = self._runtime_env_fixture(root, "TOKEN=abc\nDUSK_API_ENABLED=false\n")
            incumbent = {}
            lifecycle.docker = SimpleNamespace(inspect_container=lambda container_id, **_k: incumbent)

            two_keys = "k" * 43 + "," + "m" * 43
            cases = (
                ("initial enablement", "TOKEN=abc\nDUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\nDUSK_API_KEYS=" + "k" * 43 + "\n", "TOKEN=abc\nDUSK_API_ENABLED=false\n", True),
                ("key rotation (add)", "TOKEN=abc\nDUSK_API_ENABLED=false\nDUSK_API_KEYS=" + two_keys + "\n", "TOKEN=abc\nDUSK_API_ENABLED=false\nDUSK_API_KEYS=" + "k" * 43 + "\n", True),
                ("key revocation (one of two)", "TOKEN=abc\nDUSK_API_KEYS=" + "m" * 43 + "\n", "TOKEN=abc\nDUSK_API_KEYS=" + two_keys + "\n", True),
                # Deleting a line outright is the one edit the exact-environment check does not notice:
                # it compares only keys the file still names. Not relied upon for any step in the runbook.
                ("deleting the settings entirely", "TOKEN=abc\n", "TOKEN=abc\nDUSK_API_KEYS=" + "k" * 43 + "\n", False),
            )
            for name, edited, original, refused in cases:
                env_file.write_text(original, encoding="utf-8")
                before = contract()
                incumbent = started_from(before)
                lifecycle._inspect_exact("container-id", before, require_running=True)
                env_file.write_text(edited, encoding="utf-8")
                after = contract()
                self.assertNotEqual(after.configuration_sha256, before.configuration_sha256, name)
                if refused:
                    with self.assertRaisesRegex(lifecycle_module.LifecycleError, "runtime environment is substituted|configuration digest", msg=name):
                        lifecycle._inspect_exact("container-id", after, require_running=False)
                else:
                    lifecycle._inspect_exact("container-id", after, require_running=False)

    def test_a_container_started_from_the_edited_file_is_the_exact_runtime(self) -> None:
        """A fresh start reads the file once and is verified against that same text: this is what an
        approved activation does, and why an edit made before activation is applied safely."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file, lifecycle, contract, started_from = self._runtime_env_fixture(root, "TOKEN=abc\n")
            env_file.write_text("TOKEN=abc\nDUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\nDUSK_API_KEYS=" + "k" * 43 + "\n", encoding="utf-8")
            current = contract()
            started = started_from(current)
            lifecycle.docker = SimpleNamespace(inspect_container=lambda container_id, **_k: started)
            inspected, evidence = lifecycle._inspect_exact("container-id", current, require_running=True)
            self.assertEqual(evidence["configuration_sha256"], current.configuration_sha256)

            # Editing the file again before verification (mid-activation) is refused, not tolerated.
            env_file.write_text("TOKEN=abc\nDUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\nDUSK_API_KEYS=" + "z" * 43 + "\n", encoding="utf-8")
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "runtime environment is substituted|configuration digest"):
                lifecycle._inspect_exact("container-id", contract(), require_running=True)

    def test_runtime_env_file_must_stay_private_and_outside_the_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file, lifecycle, contract, started_from = self._runtime_env_fixture(root, "TOKEN=abc\n")
            env_file.chmod(0o644)
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "not private"):
                lifecycle_module._safe_env_file(env_file, lifecycle.transaction)

    def test_unrelated_restart_enabled_container_is_not_an_application_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc-app", network="cc-prod", host_port=18080))

            database = {"Id": "database-id", "Name": "/postgres", "Image": "postgres:16", "Config": {"Labels": {}, "Cmd": ["postgres"]}, "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}}, "NetworkSettings": {"Ports": {}, "Networks": {"cc-prod": {}}}}

            class Docker:
                def container_ids(self, **_kwargs):
                    return ["database-id"]

                def inspect_container(self, _container_id, **_kwargs):
                    return database

            lifecycle.docker = Docker()
            lifecycle._assert_singleton()

    def test_restart_enabled_application_identity_still_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc-app", network="cc-prod", host_port=18080))

            application = {"Id": "application-id", "Name": "/old-app", "Image": "node:20-bookworm", "Config": {"Labels": {}, "Cmd": ["node", "/app/dist/ClashCookies.js"]}, "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}}, "NetworkSettings": {"Ports": {}, "Networks": {"cc-prod": {}}}}

            class Docker:
                def container_ids(self, **_kwargs):
                    return ["application-id"]

                def inspect_container(self, _container_id, **_kwargs):
                    return application

            lifecycle.docker = Docker()
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "singleton"):
                lifecycle._assert_singleton()

    # Container shapes observed on the production receiver (issue #2235).  Only
    # the fields the lifecycle inspects are reproduced; the secrets are sentinel
    # values used to prove that diagnostics never echo environment or labels.
    SECRET = "sentinel-secret-value"
    GRAFANA_COMPOSE_FILE = "/opt/clashcookies-observability-52dc2f08/ops/observability/docker-compose.yml"
    GRAFANA_INGRESS_COMPOSE_FILES = GRAFANA_COMPOSE_FILE + ",/opt/dusk-logs-ingress/docker-compose.grafana.yml"

    def _production_inventory(self, root: Path):
        observation = {
            "image_id": "sha256:" + "e3" * 32,
            "protected_image_ref": "clashcookies/legacy-custody:sha256-" + "e3" * 16,
            "protected_container_id": "4c027241168a" + "0" * 52,
            "protected_container_name": "clashcookies-legacy-custody-" + "e3" * 16,
        }
        baseline = {"status": "preserved-verified", "identity": {"image_observation": observation}}
        store = SimpleNamespace(root=root / "retention", repository_root=root / "checkout", legacy_baseline_status=lambda: baseline)
        tx = SimpleNamespace(prepared_root=root / "prepared", store=store, trusted_root=root / "trusted")
        lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="clashcookies-app", network="clashcookies-prod_default", host_port=8085))
        containers = {
            "app": {
                "Id": "05ea54ff0b02" + "1" * 52, "Name": "/clashcookies-app", "Image": "sha256:8f693eaa7e0a" + "2" * 45,
                "Config": {"Image": "node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5", "Cmd": ["node", "/app/dist/ClashCookies.js"], "Entrypoint": None, "Env": ["DISCORD_TOKEN=" + self.SECRET],
                           "Labels": {"com.clashcookies.activation-operation": "activate-20261211T011701Z-cc3a3ebf", "com.clashcookies.preparation": "24c38d72" + "0" * 56, "com.clashcookies.release": "7e56c690" + "0" * 56, "com.clashcookies.runtime": "immutable", "com.clashcookies.source-sha": "5b55ea14925bfeb6b84651a0adbede395bb0c3de"}},
                "State": {"Status": "running", "Running": True, "Restarting": False},
                "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8085"}]}},
                "NetworkSettings": {"Ports": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8085"}]}},
            },
            "grafana": {
                "Id": "8fd789e32457" + "3" * 52, "Name": "/clashcookies-grafana", "Image": "sha256:fb416befe6af" + "4" * 45,
                "Config": {"Image": "clashcookies-grafana:13.4.0-victorialogs-0.35.0", "Cmd": None, "Entrypoint": ["/run.sh"], "Env": ["GF_SECURITY_ADMIN_PASSWORD=" + self.SECRET],
                           "Labels": {"com.docker.compose.config-hash": "9617" + "0" * 60, "com.docker.compose.container-number": "1", "com.docker.compose.depends_on": "", "com.docker.compose.image": "sha256:8bac8ef4" + "0" * 56, "com.docker.compose.oneoff": "False",
                                      "com.docker.compose.project": "observability", "com.docker.compose.project.config_files": self.GRAFANA_COMPOSE_FILE, "com.docker.compose.project.working_dir": "/opt/clashcookies-observability-52dc2f08/ops/observability",
                                      "com.docker.compose.replace": "clashcookies-grafana", "com.docker.compose.service": "grafana", "com.docker.compose.version": "5.8.1", "maintainer": "Grafana Labs <hello@grafana.com>"}},
                "State": {"Status": "running", "Running": True, "Restarting": False},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3000"}]}},
                "NetworkSettings": {"Ports": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3000"}]}},
            },
            "victoria": {
                "Id": "edd8f57d14d1" + "5" * 52, "Name": "/clashcookies-victoria-logs", "Image": "sha256:9f324be6e7f8" + "6" * 45,
                "Config": {"Image": "docker.io/victoriametrics/victoria-logs:v1.55.0@sha256:9f324be6e7f817e672b92a02cbd8accaf60c1caa58a73661af0b02a8d793b4af", "Cmd": ["-storageDataPath=/victoria-logs-data"], "Entrypoint": ["/victoria-logs-prod"],
                           "Labels": {"com.docker.compose.project": "observability", "com.docker.compose.service": "victoria-logs"}},
                "State": {"Status": "running", "Running": True, "Restarting": False},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {"9428/tcp": [{"HostIp": "127.0.0.1", "HostPort": "9428"}]}},
                "NetworkSettings": {"Ports": {"9428/tcp": [{"HostIp": "127.0.0.1", "HostPort": "9428"}]}},
            },
            "database": {
                "Id": "69600f0741ae" + "7" * 52, "Name": "/clashcookies-db", "Image": "sha256:1eff563f6c86" + "8" * 45,
                "Config": {"Image": "postgres:17.12-bookworm", "Cmd": ["postgres"], "Entrypoint": ["docker-entrypoint.sh"], "Labels": {}},
                "State": {"Status": "running", "Running": True, "Restarting": False},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {}},
                "NetworkSettings": {"Ports": {}},
            },
            "anchor": {
                "Id": observation["protected_container_id"], "Name": "/" + observation["protected_container_name"], "Image": observation["image_id"],
                "Config": {"Image": observation["protected_image_ref"], "Labels": {}, "Entrypoint": ["docker-entrypoint.sh"], "Cmd": ["true"]},
                "State": {"Status": "created", "Running": False, "Restarting": False},
                "HostConfig": {"PortBindings": {}, "RestartPolicy": {"Name": "no"}},
                "NetworkSettings": {"Ports": {}},
            },
        }
        return lifecycle, containers, observation

    def _install_docker(self, lifecycle, containers, observation, extra=()):
        inventory = [*containers.values(), *extra]

        class Docker:
            def container_ids(self, **_kwargs):
                return [item["Id"] for item in inventory]

            def inspect_container(self, container_id, **_kwargs):
                return next(item for item in inventory if item["Id"] == container_id)

            def inspect_image(self, _image, **_kwargs):
                return {"Id": observation["image_id"], "Config": {"Entrypoint": ["docker-entrypoint.sh"]}}

        lifecycle.docker = Docker()

    def _inventory_singleton(self, lifecycle, containers, observation, extra=()):
        self._install_docker(lifecycle, containers, observation, extra)
        lifecycle._assert_singleton(exact_id=containers["app"]["Id"])

    def test_production_inventory_with_verified_observability_service_has_one_application_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, containers, observation = self._production_inventory(Path(directory))
            self._install_docker(lifecycle, containers, observation)
            self.assertEqual(lifecycle._application_signals(containers["grafana"]), ())
            self.assertEqual(lifecycle._application_signals(containers["victoria"]), ())
            self.assertEqual(lifecycle._application_signals(containers["database"]), ())
            self.assertEqual(lifecycle._application_signals(containers["anchor"]), ())
            self.assertIn("same-name", lifecycle._application_signals(containers["app"]))
            self._inventory_singleton(lifecycle, containers, observation)

    def test_ovh_grafana_base_and_approved_ingress_overlay_is_a_verified_service(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, containers, observation = self._production_inventory(Path(directory))
            containers["grafana"]["Config"]["Labels"]["com.docker.compose.project.config_files"] = self.GRAFANA_INGRESS_COMPOSE_FILES
            self.assertEqual(lifecycle._application_signals(containers["grafana"]), ())
            self._inventory_singleton(lifecycle, containers, observation)

    def test_api_ingress_container_is_not_an_application_occupant_and_is_not_excluded_by_name(self) -> None:
        """The Caddy ingress (ops/ingress) shares the host and the production network. The current singleton
        classification must neither count it as an application runtime nor need an exclusion for it."""
        compose = (ROOT / "ops" / "ingress" / "docker-compose.yml").read_text(encoding="utf-8")
        image = next(line.split("image:", 1)[1].strip() for line in compose.splitlines() if line.strip().startswith("image:"))
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, containers, observation = self._production_inventory(Path(directory))
            ingress = {
                "Id": "5c0a1d2e3f40" + "9" * 52, "Name": "/dusk-ingress-caddy", "Image": "sha256:" + "7" * 64,
                "Config": {"Image": image, "Cmd": ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"], "Entrypoint": [],
                           "Labels": {"com.docker.compose.project": "dusk-ingress", "com.docker.compose.service": "caddy", "com.docker.compose.oneoff": "False"}},
                "State": {"Status": "running", "Running": True, "Restarting": False},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {"80/tcp": [{"HostIp": "", "HostPort": "80"}], "443/tcp": [{"HostIp": "", "HostPort": "443"}]}},
                "NetworkSettings": {"Ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "80"}], "443/tcp": [{"HostIp": "0.0.0.0", "HostPort": "443"}]}},
            }
            self._install_docker(lifecycle, containers, observation, extra=(ingress,))
            self.assertEqual(lifecycle._application_signals(ingress), ())
            self._inventory_singleton(lifecycle, containers, observation, extra=(ingress,))
            # A restarted production app still sees exactly one occupant with the ingress running beside it.
            lifecycle._assert_singleton(exact_id=containers["app"]["Id"])

    def test_observability_identity_requires_every_field_and_is_not_a_name_exclusion(self) -> None:
        def labels(container, **changes):
            container["Config"]["Labels"].update(changes)

        mutations = {
            "unlabeled": lambda c: c["Config"].update(Labels={}),
            "wrong-project": lambda c: labels(c, **{"com.docker.compose.project": "clashcookies-prod"}),
            "wrong-service": lambda c: labels(c, **{"com.docker.compose.service": "app"}),
            "wrong-config-file": lambda c: labels(c, **{"com.docker.compose.project.config_files": "/home/tilo/apps/clashcookies-prod/docker-compose.yml"}),
            "multiple-config-files": lambda c: labels(c, **{"com.docker.compose.project.config_files": self.GRAFANA_COMPOSE_FILE + ",/tmp/override.yml"}),
            "unknown-overlay": lambda c: labels(c, **{"com.docker.compose.project.config_files": self.GRAFANA_COMPOSE_FILE + ",/opt/dusk-logs-ingress/docker-compose.yml"}),
            "reordered-approved-files": lambda c: labels(c, **{"com.docker.compose.project.config_files": "/opt/dusk-logs-ingress/docker-compose.grafana.yml," + self.GRAFANA_COMPOSE_FILE}),
            "approved-file-with-extra-overlay": lambda c: labels(c, **{"com.docker.compose.project.config_files": self.GRAFANA_INGRESS_COMPOSE_FILES + ",/tmp/override.yml"}),
            "oneoff": lambda c: labels(c, **{"com.docker.compose.oneoff": "True"}),
            "runtime-label": lambda c: labels(c, **{"com.clashcookies.runtime": "immutable"}),
            "renamed": lambda c: c.update(Name="/clashcookies-grafana-copy"),
            "other-image-repository": lambda c: c["Config"].update(Image="clashcookies-grafana-patched:13.4.0"),
            "registry-image": lambda c: c["Config"].update(Image="registry.example/clashcookies-grafana:13.4.0"),
            "different-entrypoint": lambda c: c["Config"].update(Entrypoint=["/bin/sh"]),
            "application-command": lambda c: c["Config"].update(Cmd=["node", "/app/dist/ClashCookies.js"]),
            "no-restart-policy": lambda c: c["HostConfig"]["RestartPolicy"].update(Name="no"),
            "publishes-application-port": lambda c: (c["HostConfig"].update(PortBindings={"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8085"}]}), c["NetworkSettings"].update(Ports={"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8085"}]})),
        }
        for name, mutate in mutations.items():
            with self.subTest(mutation=name), tempfile.TemporaryDirectory() as directory:
                lifecycle, containers, observation = self._production_inventory(Path(directory))
                mutate(containers["grafana"])
                self.assertNotEqual(lifecycle._application_signals(containers["grafana"]), ())
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "singleton"):
                    self._inventory_singleton(lifecycle, containers, observation)

    def test_application_occupants_still_fail_closed_beside_observability_services(self) -> None:
        def application(**changes):
            def build(containers):
                value = json.loads(json.dumps(containers["app"]))
                value.update(changes.pop("top", {}))
                for section, update in changes.items():
                    value[section].update(update)
                return value
            return build

        variants = {
            "duplicate-runtime": lambda c: {**json.loads(json.dumps(c["app"])), "Id": "aa" * 32, "Name": "/clashcookies-app-candidate", "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "stopped-runtime": lambda c: {**json.loads(json.dumps(c["app"])), "Id": "bb" * 32, "Name": "/old-runtime", "State": {"Status": "exited", "Running": False, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "restarting-runtime": lambda c: {**json.loads(json.dumps(c["app"])), "Id": "cc" * 32, "Name": "/crash-looping", "State": {"Status": "restarting", "Running": True, "Restarting": True}, "HostConfig": {"RestartPolicy": {"Name": "always"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "unlabeled-legacy-application": lambda c: {"Id": "dd" * 32, "Name": "/prod-bot", "Image": "sha256:" + "9" * 64, "Config": {"Image": "clashcookies-app:legacy", "Labels": {}, "Cmd": ["sleep", "infinity"], "Entrypoint": None}, "State": {"Status": "exited", "Running": False, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "legacy-labeled-application": lambda c: {"Id": "ee" * 32, "Name": "/legacy", "Image": "sha256:" + "8" * 64, "Config": {"Image": "node:20", "Labels": {"com.clashcookies.runtime": "legacy"}, "Cmd": ["node", "x.js"]}, "State": {"Status": "exited", "Running": False, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "legacy-startup-command": lambda c: {"Id": "ff" * 32, "Name": "/wrapper-started", "Image": "sha256:" + "7" * 64, "Config": {"Image": "node:20", "Labels": {}, "Cmd": ["bash", "./ops/deploy/container-start.sh"]}, "State": {"Status": "created", "Running": False, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "same-name": lambda c: {"Id": "11" * 32, "Name": "/clashcookies-app", "Image": "sha256:" + "6" * 64, "Config": {"Image": "alpine:3.20", "Labels": {}, "Cmd": ["sleep", "1"]}, "State": {"Status": "created", "Running": False, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}},
            "same-port": lambda c: {"Id": "22" * 32, "Name": "/proxy", "Image": "sha256:" + "5" * 64, "Config": {"Image": "nginx:stable", "Labels": {}, "Cmd": ["nginx"]}, "State": {"Status": "running", "Running": True, "Restarting": False}, "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {"80/tcp": [{"HostPort": "8085"}]}}, "NetworkSettings": {"Ports": {}}},
        }
        for name, build in variants.items():
            with self.subTest(conflict=name), tempfile.TemporaryDirectory() as directory:
                lifecycle, containers, observation = self._production_inventory(Path(directory))
                extra = build(containers)
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "singleton") as caught:
                    self._inventory_singleton(lifecycle, containers, observation, extra=[extra])
                self.assertIn(extra["Name"].lstrip("/"), str(caught.exception))
                self.assertIn(extra["Id"][:12], str(caught.exception))
                self.assertNotIn("clashcookies-grafana(", str(caught.exception))

    def test_singleton_failure_names_conflicts_without_exposing_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, containers, observation = self._production_inventory(Path(directory))
            containers["grafana"]["Config"]["Labels"] = {"password": self.SECRET}
            containers["grafana"]["Config"]["Cmd"] = ["--token", self.SECRET]
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "singleton") as caught:
                self._inventory_singleton(lifecycle, containers, observation)
            message = str(caught.exception)
            self.assertIn("expected 05ea54ff0b02", message)
            self.assertIn("clashcookies-grafana(8fd789e32457,running,restart=unless-stopped,evidence=image-name)", message)
            self.assertIn("clashcookies-app(05ea54ff0b02,running,restart=no,evidence=same-name+target-port+runtime-label+identity-labels+startup-command)", message)
            self.assertNotIn(self.SECRET, message)
            self.assertNotIn("DISCORD_TOKEN", message)
            self.assertNotIn("--token", message)

            lifecycle.docker.container_ids = lambda **_kwargs: [containers["app"]["Id"]]
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, r"not empty before start: application occupants: clashcookies-app\(05ea54ff0b02,running"):
                lifecycle._assert_singleton()

    def test_singleton_failure_descriptions_are_bounded(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, containers, observation = self._production_inventory(Path(directory))
            extras = [{**json.loads(json.dumps(containers["app"])), "Id": f"{index:02x}" * 32, "Name": f"/dup-{index}\nINJECT", "HostConfig": {"RestartPolicy": {"Name": "no"}, "PortBindings": {}}, "NetworkSettings": {"Ports": {}}} for index in range(12)]
            with self.assertRaisesRegex(lifecycle_module.LifecycleError, r"\+5 more") as caught:
                self._inventory_singleton(lifecycle, containers, observation, extra=extras)
            self.assertNotIn("\n", str(caught.exception))

    def _legacy_custody_lifecycle(self, root: Path):
        observation = {
            "image_id": "sha256:" + "a" * 64,
            "protected_image_ref": "clashcookies/legacy-custody:" + "b" * 32,
            "protected_container_id": "custody-container-id",
            "protected_container_name": "clashcookies-legacy-custody-" + "b" * 32,
        }
        baseline = {"status": "preserved-verified", "identity": {"image_observation": observation}}
        store = SimpleNamespace(
            root=root / "retention",
            repository_root=root / "checkout",
            legacy_baseline_status=lambda: baseline,
        )
        tx = SimpleNamespace(prepared_root=root / "prepared", store=store, trusted_root=root / "trusted")
        lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc-app", network="cc-prod", host_port=18080))
        anchor = {
            "Id": observation["protected_container_id"],
            "Name": "/" + observation["protected_container_name"],
            "Image": observation["image_id"],
            "Config": {"Image": observation["protected_image_ref"], "Labels": {}, "Entrypoint": ["docker-entrypoint.sh"], "Cmd": ["true"]},
            "State": {"Status": "created", "Running": False, "Restarting": False},
            "HostConfig": {"PortBindings": {}, "RestartPolicy": {"Name": "no"}},
            "NetworkSettings": {"Ports": {}, "Networks": {"cc-prod": {}}},
        }
        return lifecycle, anchor

    def test_legacy_image_custody_anchor_is_not_an_application_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lifecycle, anchor = self._legacy_custody_lifecycle(Path(directory))

            class Docker:
                def container_ids(self, **_kwargs):
                    return [anchor["Id"]]

                def inspect_container(self, _container_id, **_kwargs):
                    return anchor

                def inspect_image(self, _image, **_kwargs):
                    return {"Id": anchor["Image"], "Config": {"Entrypoint": anchor["Config"]["Entrypoint"]}}

            lifecycle.docker = Docker()
            lifecycle._assert_singleton()

    def test_substituted_or_running_legacy_image_custody_anchor_fails_closed(self) -> None:
        for mutation in ("substituted", "running", "restart-policy"):
            with self.subTest(mutation=mutation), tempfile.TemporaryDirectory() as directory:
                lifecycle, anchor = self._legacy_custody_lifecycle(Path(directory))
                if mutation == "substituted":
                    anchor["Config"]["Image"] = "clashcookies/legacy-custody:substituted"
                else:
                    if mutation == "running":
                        anchor["State"] = {"Status": "running", "Running": True, "Restarting": False}
                    else:
                        anchor["HostConfig"]["RestartPolicy"] = {"Name": "unless-stopped"}

                class Docker:
                    def container_ids(self, **_kwargs):
                        return [anchor["Id"]]

                    def inspect_container(self, _container_id, **_kwargs):
                        return anchor

                    def inspect_image(self, _image, **_kwargs):
                        return {"Id": anchor["Image"], "Config": {"Entrypoint": anchor["Config"]["Entrypoint"]}}

                lifecycle.docker = Docker()
                with self.assertRaisesRegex(lifecycle_module.LifecycleError, "singleton"):
                    lifecycle._assert_singleton()

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux pinned-image custody integration")
    def test_real_pinned_legacy_custody_anchor_uses_inherited_entrypoint(self) -> None:
        image = os.environ.get("RUNTIME_ARTIFACT_IMAGE", lifecycle_module.provenance.RELEASE_IMAGE)
        docker = lifecycle_module.DockerClient()
        image_info = docker.inspect_image(image, platform=None, timeout=30)
        digest = image.split("@", 1)[1]
        observation = {"image_id": image_info["Id"], "image_digest": digest, "image_bytes": image_info["Size"]}
        custody = preparation_module._protect_legacy_image_custody(observation)
        anchor_name = custody["protected_container_name"]
        try:
            anchor = docker.inspect_container(anchor_name, timeout=30)
            self.assertEqual(anchor["Image"], observation["image_id"])
            self.assertEqual((anchor.get("Config") or {}).get("Entrypoint"), (image_info.get("Config") or {}).get("Entrypoint"))
            self.assertEqual((anchor.get("Config") or {}).get("Cmd"), ["true"])
            baseline = {"status": "preserved-verified", "identity": {"image_observation": {**observation, **custody}}}
            tx = SimpleNamespace(
                prepared_root=Path(tempfile.mkdtemp()),
                store=SimpleNamespace(root=Path(tempfile.mkdtemp()), repository_root=Path(tempfile.mkdtemp()), legacy_baseline_status=lambda: baseline),
                trusted_root=Path(tempfile.mkdtemp()),
            )
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc-app", network="cc-prod", host_port=18080), docker=docker)
            self.assertFalse(lifecycle._is_application_runtime(anchor, has_target_port=False))
        finally:
            docker.run(["container", "rm", "-f", anchor_name], timeout=30)
            docker.run(["image", "rm", custody["protected_image_ref"]], timeout=30)

    @unittest.skipUnless(os.name == "posix" and os.environ.get("CC_REAL_RUNTIME_LIFECYCLE") == "1", "mandatory Linux immutable lifecycle integration")
    def test_real_pinned_image_prebuilt_start_and_fresh_identity_health(self) -> None:
        image = os.environ.get("RUNTIME_ARTIFACT_IMAGE", lifecycle_module.provenance.RELEASE_IMAGE)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "runtime"
            (runtime / "dist").mkdir(parents=True)
            (runtime / "dist" / "ClashCookies.js").write_text(
                "const http=require('http'); const os=require('os'); const r=process.env; http.createServer((q,s)=>{s.setHeader('content-type','application/json'); s.end(JSON.stringify({status:'ok',service:'clashcookies',timestamp:new Date().toISOString(),runtime:{runtime_identity_sha256:r.CLASHCOOKIES_RUNTIME_IDENTITY_SHA256,preparation_metadata_sha256:r.CLASHCOOKIES_PREPARATION_METADATA_SHA256,operation_id:r.CLASHCOOKIES_ACTIVATION_OPERATION_ID,container_id:os.hostname(),provenance:r.CLASHCOOKIES_HEALTH_PROVENANCE,build_sha:r.BUILD_SHA}}));}).listen(8080,'0.0.0.0');\n",
                encoding="utf-8",
            )
            port = 18080
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = int(probe.getsockname()[1])
            config = lifecycle_module.LifecycleConfig(container_name="cc-real-lifecycle", network="bridge", host_port=port, health_provenance="fixture")
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=root / "retention", repository_root=root / "checkout"), trusted_root=root / "trusted")
            runner = lifecycle_module.DockerClient()
            lifecycle = lifecycle_module.ImmutableRuntimeLifecycle(tx, config, docker=runner)
            image_info = runner.inspect_image(image, platform=None, timeout=30)
            contract = lifecycle_module.RuntimeExecutionContract(
                operation_id="real-lifecycle-operation",
                release_id="a" * 64,
                preparation_metadata_sha256="b" * 64,
                runtime_root=runtime,
                runtime_integrity={"tree_sha256": "c" * 64, "bytes": 1, "entries": 1},
                image=image,
                image_digest=image.split("@", 1)[1],
                image_id=image_info["Id"],
                platform="linux/amd64",
                configuration_sha256="d" * 64,
                env_file=None,
            )
            contract = lifecycle._finalize_contract(contract)
            try:
                container_id, started = lifecycle._run_candidate(contract.operation_id, contract)
                inspected, evidence = lifecycle._inspect_exact(container_id, contract, require_running=True)
                health = lifecycle._health(contract, inspected)
                self.assertEqual(health["status"], "healthy")
                self.assertEqual(started["image_id"], contract.image_id)
                self.assertEqual(evidence["mounts"][0]["RW"], False)
            finally:
                subprocess.run(["docker", "rm", "-f", config.container_name], check=False, capture_output=True)


if __name__ == "__main__":
    unittest.main()
