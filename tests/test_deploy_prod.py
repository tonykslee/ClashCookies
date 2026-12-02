from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import deploy_prod
import durable_activation_transaction as activation
import runtime_artifact_provenance as provenance


class DeployProdTests(unittest.TestCase):
    def _config(self, root: Path, *, activation_transport: str = "workflow") -> deploy_prod.DeployConfig:
        return deploy_prod.DeployConfig({"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "transport": {"delivery": "ssh", "activation": activation_transport, "workflow_name": "Deploy Production"}}, root / "config.json", root)

    def test_cmd_is_native_python_fallback_shim(self) -> None:
        cmd = (ROOT / "scripts" / "deploy-prod.cmd").read_text(encoding="utf-8")
        self.assertIn("py -3", cmd)
        self.assertIn("where python", cmd)
        self.assertIn("deploy_prod.py", cmd)
        self.assertNotIn("deploy_main.py", cmd)

    def test_missing_configuration_is_refused_without_creation(self) -> None:
        with TemporaryDirectory() as directory:
            repo = Path(directory) / "repo"
            repo.mkdir()
            path = Path(directory) / "missing.json"
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "unavailable"):
                deploy_prod.load_config(path, repo)
            self.assertFalse(path.exists())

    def test_direct_ssh_activation_is_not_a_supported_fallback(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory), activation_transport="ssh")
            blockers = deploy_prod._validate_config(config)
            self.assertTrue(any("direct SSH fallback" in item for item in blockers))

    def test_selection_request_is_bound_to_one_sha_and_exact_attempts(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            sha = "a" * 40
            candidate = {"id": 101, "run_attempt": 2}
            standard = {"id": 102, "run_attempt": 1}
            request = deploy_prod._selection_request(provenance, config, sha, candidate, standard)
            self.assertEqual(request["source_sha"], sha)
            self.assertEqual(request["run_id"], 101)
            self.assertEqual(request["run_attempt"], 2)
            self.assertEqual(request["standard_ci_run_id"], 102)
            self.assertEqual(request["standard_ci_run_attempt"], 1)
            self.assertEqual(request["artifact_name"], "runtime-artifact-101-2")

    def test_operational_binding_keeps_database_identity_for_no_migration(self) -> None:
        migration = {key: "b" * 64 for key in ("candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256")}
        migration.update({"required": False, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None})
        binding = activation.activation_binding(operation_id="activate-test", retry_key="activate-test", candidate_release="c" * 64, preparation_metadata_sha256="d" * 64, incumbent_release="e" * 64, previous_known_good_release="f" * 64, rollback_target="e" * 64, expected_pointer_generation=4, destination="/srv/prepared", execution_mode="operational", migration=migration)
        self.assertIn("migration", binding)
        self.assertEqual(binding["migration"]["database_identity_sha256"], "b" * 64)
        self.assertNotEqual(activation.activation_binding_digest(binding), hashlib.sha256(b"delivery-context").hexdigest())

    def test_changed_pointer_generation_changes_canonical_binding(self) -> None:
        common = dict(operation_id="activate-test", retry_key="activate-test", candidate_release="c" * 64, preparation_metadata_sha256="d" * 64, incumbent_release="e" * 64, previous_known_good_release="f" * 64, rollback_target="e" * 64, destination="/srv/prepared", execution_mode="operational")
        first = activation.activation_binding(expected_pointer_generation=4, **common)
        changed = activation.activation_binding(expected_pointer_generation=5, **common)
        self.assertNotEqual(activation.activation_binding_digest(first), activation.activation_binding_digest(changed))

    def test_workflow_correlation_uses_new_exact_run_not_latest_stale_run(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "a" * 40
            created = "2999-01-01T00:00:00Z"
            old = {"databaseId": 10, "headSha": target, "status": "completed", "conclusion": "success", "createdAt": created, "workflowName": "Deploy Production"}
            new = {"databaseId": 11, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production"}
            metadata = {"id": 11, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": target, "status": "completed", "conclusion": "success", "run_attempt": 1, "created_at": created, "html_url": "https://example.invalid/run/11"}
            calls = {"list": 0}

            def runner(command, **_kwargs):
                if len(command) > 2 and command[1:3] == ["run", "list"]:
                    calls["list"] += 1
                    return deploy_prod.CommandResult(0, json.dumps([old] if calls["list"] == 1 else [new]), "")
                if len(command) > 1 and command[1:3] == ["workflow", "run"]:
                    return deploy_prod.CommandResult(0, "", "")
                if len(command) > 2 and command[1:3] == ["run", "watch"]:
                    return deploy_prod.CommandResult(0, "", "")
                if len(command) > 1 and command[1] == "api":
                    return deploy_prod.CommandResult(0, json.dumps(metadata), "")
                raise AssertionError(command)

            with patch.object(deploy_prod.time, "monotonic", side_effect=[0.0, 0.0]):
                receipt = deploy_prod._dispatch_workflow(config, "activate-test", target, runner, sleep_fn=lambda _seconds: None)
            self.assertEqual(receipt["runId"], 11)
            self.assertEqual(receipt["runAttempt"], 1)

    def test_transport_failure_does_not_select_an_ssh_fallback(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            self.assertEqual(config.transport["activation"], "workflow")
            self.assertNotIn("ssh", deploy_prod._dispatch_workflow.__code__.co_names)

    def test_command_failure_diagnostic_does_not_echo_secret_output(self) -> None:
        secret = "owner-private-passphrase-sentinel"
        message = deploy_prod._safe_failure("synthetic command", deploy_prod.CommandResult(1, "", secret))
        self.assertNotIn(secret, message)


if __name__ == "__main__":
    unittest.main()
