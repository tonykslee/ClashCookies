import importlib.util
from dataclasses import replace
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
from contextlib import contextmanager, nullcontext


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
    @staticmethod
    def _write_private(path: Path, content: str) -> None:
        path.write_text(content, encoding="utf-8")
        if os.name == "posix":
            path.chmod(0o600)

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

    def test_runtime_configuration_snapshot_prevents_committed_restart_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            retention_root = root / "retention"
            retention_root.mkdir()
            env_file = root / "runtime.env"
            self._write_private(env_file, "DISCORD_TOKEN=fixture\nMEMORY_ATTRIBUTION_ENABLED=false\n")
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=retention_root, repository_root=root / "checkout"), trusted_root=root / "trusted")
            runtime = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=env_file))
            contract = self._contract(root)
            before = runtime._expected_env(contract)
            self._write_private(env_file, "DISCORD_TOKEN=fixture\nMEMORY_ATTRIBUTION_ENABLED=true\n")

            self.assertEqual(runtime._expected_env(contract), before)
            self.assertEqual(runtime._env_file_sha256, hashlib.sha256(runtime._env_file_bytes).hexdigest())

    def test_authorized_restart_binds_original_and_proposed_private_config(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            retention_root = root / "retention"
            retention_root.mkdir()
            original_path = root / "runtime.env"
            proposed_path = root / "restart.env"
            self._write_private(original_path, "MEMORY_ATTRIBUTION_ENABLED=false\nMEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS=0\n")
            self._write_private(proposed_path, "MEMORY_ATTRIBUTION_ENABLED=true\nMEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS=60000\n")
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=retention_root, repository_root=root / "checkout"), trusted_root=root / "trusted")
            runtime = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=original_path, restart_env_file=proposed_path, restart_env_sha256=hashlib.sha256(proposed_path.read_bytes()).hexdigest()))

            incumbent, replacement, binding = runtime._restart_configuration("restart-fixture", None)

            self.assertEqual(incumbent._env_values["MEMORY_ATTRIBUTION_ENABLED"], "false")
            self.assertEqual(replacement._env_values["MEMORY_ATTRIBUTION_ENABLED"], "true")
            self.assertEqual(binding["original_sha256"], hashlib.sha256(original_path.read_bytes()).hexdigest())
            self.assertEqual(binding["proposed_sha256"], hashlib.sha256(proposed_path.read_bytes()).hexdigest())
            custody = Path(binding["recovery_path"])
            self.assertEqual(custody.read_bytes(), original_path.read_bytes())
            self.assertEqual(custody.parent, retention_root)
            self.assertEqual(Path(binding["proposed_path"]).read_bytes(), proposed_path.read_bytes())

    def test_restart_configuration_can_commit_enable_then_disable_with_bounded_custody(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            retention_root = root / "retention"
            retention_root.mkdir()
            original_path = root / "runtime.env"
            enabled_path = root / "restart-enabled.env"
            disabled_path = root / "restart-disabled.env"
            self._write_private(original_path, "MEMORY_ATTRIBUTION_ENABLED=false\nMEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS=0\n")
            self._write_private(enabled_path, "MEMORY_ATTRIBUTION_ENABLED=true\nMEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS=1000\n")
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=retention_root, repository_root=root / "checkout"), trusted_root=root / "trusted")

            enabled = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=original_path, restart_env_file=enabled_path, restart_env_sha256=hashlib.sha256(enabled_path.read_bytes()).hexdigest()))
            _, enabled_runtime, enabled_binding = enabled._restart_configuration("repeatable", None)
            enabled._publish_canonical_config(enabled_binding, enabled_runtime._env_file_bytes, enabled_runtime._env_file_sha256)
            self.assertEqual(original_path.read_bytes(), enabled_path.read_bytes())
            custody_files = sorted(retention_root.glob(".restart-config-repeatable-*"))
            self.assertEqual(len(custody_files), 2)

            self._write_private(disabled_path, "MEMORY_ATTRIBUTION_ENABLED=false\nMEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS=0\n")
            disabled = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=original_path, restart_env_file=disabled_path, restart_env_sha256=hashlib.sha256(disabled_path.read_bytes()).hexdigest()))
            _, disabled_runtime, disabled_binding = disabled._restart_configuration("repeatable", {"phase": "complete"})
            disabled._publish_canonical_config(disabled_binding, disabled_runtime._env_file_bytes, disabled_runtime._env_file_sha256)
            self.assertEqual(original_path.read_bytes(), disabled_path.read_bytes())
            self.assertEqual(len(list(retention_root.glob(".restart-config-repeatable-*"))), 2)

    def test_restart_rejects_changed_approved_proposed_configuration(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            retention_root = root / "retention"
            retention_root.mkdir()
            original_path = root / "runtime.env"
            proposed_path = root / "restart.env"
            self._write_private(original_path, "MEMORY_ATTRIBUTION_ENABLED=false\n")
            self._write_private(proposed_path, "MEMORY_ATTRIBUTION_ENABLED=true\n")
            approved = hashlib.sha256(proposed_path.read_bytes()).hexdigest()
            proposed_path.write_text("MEMORY_ATTRIBUTION_ENABLED=false\n", encoding="utf-8")
            tx = SimpleNamespace(prepared_root=root / "prepared", store=SimpleNamespace(root=retention_root, repository_root=root / "checkout"), trusted_root=root / "trusted")
            runtime = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=original_path, restart_env_file=proposed_path, restart_env_sha256=approved))

            with self.assertRaisesRegex(lifecycle_module.LifecycleError, "approved"):
                runtime._restart_configuration("restart-fixture", None)

    def test_restart_validates_incumbent_and_replacement_configurations_and_recovers_failures(self) -> None:
        for proposed_enabled, failure in (("true", None), ("false", "health"), ("true", "start")):
            with self.subTest(proposed_enabled=proposed_enabled, failure=failure), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                retention_root = root / "retention"
                retention_root.mkdir()
                original_path = root / "runtime.env"
                proposed_path = root / "restart.env"
                self._write_private(original_path, "MEMORY_ATTRIBUTION_ENABLED=false\n")
                self._write_private(proposed_path, f"MEMORY_ATTRIBUTION_ENABLED={proposed_enabled}\n")
                operation = {"phase": "successful-activation", "candidate_release": "a" * 64, "observations": {}, "migration": {}}
                state = {"active_release": operation["candidate_release"], "activation_operations": {"restart-fixture": operation}}
                current = ["old-container"]
                observed_configs: list[tuple[str, bool]] = []

                class Docker:
                    def container_ids(self, **_kwargs):
                        return list(current)

                    def inspect_container(self, container_id, **_kwargs):
                        return {"Id": container_id, "Image": "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "State": {"StartedAt": "2026-12-06T00:00:00Z"}}

                    def run(self, arguments, **_kwargs):
                        if arguments[:2] == ["container", "rm"]:
                            current.clear()
                        return subprocess.CompletedProcess(arguments, 0, "", "")

                class Transaction:
                    prepared_root = root / "prepared"
                    trusted_root = root / "trusted"
                    store = SimpleNamespace(root=retention_root, repository_root=root / "checkout", require_durable=False)
                    lifecycle_lock = lambda _self: nullcontext()
                    revalidate_lifecycle_boundary = lambda *_args, **_kwargs: None
                    observe_runtime = lambda *_args, **_kwargs: None
                    _issue_runtime_observation_ticket = lambda *_args, **_kwargs: object()

                    def load(self):
                        return state

                    def begin_restart(self, _operation_id, **kwargs):
                        if "restart" not in operation:
                            operation["restart"] = {"phase": "intent", "expected_pointer_generation": 1, "container_id": kwargs["container_id"], "image_id": kwargs["image_id"], "configuration": kwargs["configuration"], "replacement_container_id": None, "recovery_direction": None}
                        else:
                            if operation["restart"]["container_id"] != kwargs["container_id"]:
                                raise AssertionError("restart retry changed the durable incumbent identity")
                        return operation

                    def transition_restart(self, _operation_id, phase, **kwargs):
                        if kwargs.get("replacement_container_id") is not None:
                            operation["restart"]["replacement_container_id"] = kwargs["replacement_container_id"]
                        if kwargs.get("recovery_direction") is not None:
                            operation["restart"]["recovery_direction"] = kwargs["recovery_direction"]
                        if kwargs.get("effective_sha256") is not None:
                            operation["restart"]["configuration"]["effective_sha256"] = kwargs["effective_sha256"]
                        if phase == "started":
                            operation["restart"]["recovery_direction"] = "restore-original"
                        if phase == "complete":
                            operation["restart"]["recovery_direction"] = None
                        operation["restart"]["phase"] = phase
                        return operation

                tx = Transaction()
                tx.store.load = lambda: state
                runtime = lifecycle_module.ImmutableRuntimeLifecycle(tx, lifecycle_module.LifecycleConfig(container_name="cc", network="cc", host_port=18080, env_file=original_path, restart_env_file=proposed_path, restart_env_sha256=hashlib.sha256(proposed_path.read_bytes()).hexdigest()), docker=Docker())
                base = self._contract(root)
                operation["observations"] = {"candidate-health-verified": {"evidence": {"container_id": "old-container", "image_id": base.image_id, "configuration_sha256": runtime._configuration_digest(base)}}}

                def contract_for(owner, _operation_id, **_kwargs):
                    contract = self._contract(root)
                    return replace(contract, configuration_sha256=owner._configuration_digest(contract))

                def inspect(owner, container_id, contract, *, require_running):
                    observed_configs.append((owner._env_values["MEMORY_ATTRIBUTION_ENABLED"], require_running))
                    inspected = {"Id": container_id, "Image": contract.image_id, "State": {"StartedAt": "2026-12-06T00:00:00Z"}}
                    return inspected, {"container_id": container_id, "image_id": contract.image_id, "process_incarnation": {}, "mounts": [], "configuration_sha256": contract.configuration_sha256}

                def run_candidate(owner, *_args):
                    if failure == "start":
                        raise lifecycle_module.LifecycleError("simulated start failure")
                    current[:] = ["new-container"]
                    return "new-container", {"container_id": "new-container", "image_id": "image", "process_incarnation": {}}

                health_side_effect = lifecycle_module.LifecycleError("simulated health failure") if failure == "health" else None
                with patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_candidate_contract", new=contract_for), \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_inspect_exact", new=inspect), \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_stop_exact", new=lambda *_args, **_kwargs: None), \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_run_candidate", new=run_candidate), \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_assert_singleton", new=lambda *_args, **_kwargs: None), \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_health", side_effect=health_side_effect, return_value={"status": "ok"}) as health_mock, \
                        patch.object(lifecycle_module.ImmutableRuntimeLifecycle, "_evidence", return_value={"operation_id": "restart-fixture"}):
                    if failure is None:
                        result = runtime.restart_committed("restart-fixture")
                        self.assertEqual(result["restart"]["phase"], "complete")
                        self.assertEqual(observed_configs[0], ("false", False))
                        self.assertEqual(observed_configs[-1], (proposed_enabled, True))
                    else:
                        with self.assertRaisesRegex(lifecycle_module.LifecycleError, "simulated"):
                            runtime.restart_committed("restart-fixture")
                        self.assertEqual(operation["restart"]["phase"], "recovery-required")
                        if failure == "health":
                            health_mock.side_effect = None
                            result = runtime.restart_committed("restart-fixture")
                            self.assertEqual(result["restart"]["phase"], "complete")
                            self.assertEqual(original_path.read_text(encoding="utf-8").splitlines(), ["MEMORY_ATTRIBUTION_ENABLED=false"])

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
