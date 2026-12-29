from __future__ import annotations

import contextlib
import base64
from datetime import datetime, timedelta, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ast
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import patch
import zipfile


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import deploy_prod
import durable_activation_transaction as activation
import runtime_artifact_provenance as provenance


VALIDATION = {"devSha": "d" * 40, "releasedSha": "9" * 40, "devPushRuns": {"Standard CI": "success"}, "supersededFailures": []}
PASSING_POLICY = {"status": "PASS", "policySha256": "a" * 64, "allowlistSha256": "b" * 64, "allowlistReady": True}


class DeployProdTests(unittest.TestCase):
    def setUp(self) -> None:
        # Orchestration tests stand in for the GitHub and receiver reads; the
        # saved originals are exercised directly by their own tests.
        self.real_assert_release_current = deploy_prod._assert_release_current
        self.real_inspect_incumbent = deploy_prod._inspect_incumbent
        self.real_read_incumbent_journal = deploy_prod._read_incumbent_journal
        self.journal = {"present": False, "phase": None, "stopObserved": False, "rollbackStarted": False}
        self.real_candidate_migration_summary = deploy_prod._candidate_migration_summary
        self.incumbent = {"release": None, "sourceSha": "9" * 40, "inventorySha256": "b" * 64, "schemaSha256": "b" * 64, "migrationNames": ["20260101000000_base"]}
        self.candidate_migrations = {"inventorySha256": "b" * 64, "schemaSha256": "b" * 64, "migrationNames": ["20260101000000_base"]}
        for name, replacement in (
            ("_assert_release_current", lambda *_args: dict(VALIDATION)),
            ("_inspect_incumbent", lambda *_args: {"status": "PASS", "checks": [], "incumbent": self.incumbent}),
            ("_candidate_migration_summary", lambda *_args: self.candidate_migrations),
            ("_read_incumbent_journal", lambda *_args: dict(self.journal)),
        ):
            patcher = patch.object(deploy_prod, name, side_effect=replacement)
            patcher.start()
            self.addCleanup(patcher.stop)
        # An in-memory receiver release marker; the real commands have their own test.
        self.real_release_slot = (deploy_prod._claim_release_slot, deploy_prod._release_release_slot, deploy_prod._release_pre_mutation_slot, deploy_prod._record_release_mutation)
        self.slot: list[str] = []
        self.history: set[str] = set()
        self.claim_calls: list[str] = []

        def claim(_config, operation_id, target_sha, _runner):
            self.claim_calls.append(operation_id)
            if self.slot:
                raise deploy_prod.DeployProdError("another release is in flight or unresolved", deploy_prod.EXIT_RECONCILIATION)
            if target_sha in self.history:
                raise deploy_prod.DeployProdError("same-candidate deployment is not retryable", deploy_prod.EXIT_RECONCILIATION)
            self.slot.append(operation_id)

        def record(_config, operation_id, target_sha, _runner):
            self.assertEqual(self.slot, [operation_id])
            self.history.add(target_sha)

        def free(_config, operation_id, _runner):
            self.assertEqual(self.slot, [operation_id])
            self.slot.clear()

        def free_pre_mutation(_config, operation_id, target_sha, _runner):
            self.assertNotIn(target_sha, self.history)
            if self.slot and self.slot != [operation_id]:
                raise deploy_prod.DeployProdError("pre-mutation marker cleanup refused: another operation owns it", deploy_prod.EXIT_RECONCILIATION)
            self.slot.clear()

        for name, replacement in (("_claim_release_slot", claim), ("_release_release_slot", free), ("_release_pre_mutation_slot", free_pre_mutation), ("_record_release_mutation", record)):
            patcher = patch.object(deploy_prod, name, side_effect=replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _config(self, root: Path, *, activation_transport: str = "workflow") -> deploy_prod.DeployConfig:
        return deploy_prod.DeployConfig({"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "transport": {"delivery": "ssh", "activation": activation_transport, "workflow_name": "Deploy Production"}}, root / "config.json", root)

    def test_cmd_is_native_python_fallback_shim(self) -> None:
        cmd = (ROOT / "scripts" / "deploy-prod.cmd").read_text(encoding="utf-8")
        self.assertIn("py -3", cmd)
        self.assertIn("where python", cmd)
        self.assertIn("deploy_prod.py", cmd)
        self.assertNotIn("deploy_main.py", cmd)

    @unittest.skipUnless(os.name == "nt", "native Windows CMD is required")
    def test_cmd_entrypoint_forwards_arguments_and_exit_codes_with_fallback(self) -> None:
        command_interpreter = os.environ.get("COMSPEC", "cmd.exe")
        compiler = next(
            (
                candidate
                for candidate in (
                    Path(os.environ.get("SystemRoot", "C:\\Windows")) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe",
                    Path(os.environ.get("SystemRoot", "C:\\Windows")) / "Microsoft.NET" / "Framework" / "v4.0.30319" / "csc.exe",
                )
                if candidate.is_file()
            ),
            None,
        )
        if compiler is None:
            self.skipTest("a native Windows C# compiler is required for isolated interpreter shims")

        def run_case(*, py_discovery: int, include_python: bool, execution: int) -> tuple[subprocess.CompletedProcess[str], str]:
            with TemporaryDirectory() as directory:
                root = Path(directory)
                log = root / "invocation.txt"
                source = root / "interpreter-shim.cs"
                source.write_text(
                    "using System;\n"
                    "using System.IO;\n"
                    "class Program {\n"
                    "  static int Exit(string name) { int value; return Int32.TryParse(Environment.GetEnvironmentVariable(name), out value) ? value : 0; }\n"
                    "  static int Main(string[] args) {\n"
                    "    if (args.Length >= 2 && args[0] == \"-3\" && args[1] == \"--version\") return Exit(\"DEPLOY_TEST_DISCOVERY_EXIT\");\n"
                    "    File.WriteAllText(Environment.GetEnvironmentVariable(\"DEPLOY_TEST_LOG\"), String.Join(\" \", args));\n"
                    "    return Exit(\"DEPLOY_TEST_EXECUTION_EXIT\");\n"
                    "  }\n"
                    "}\n",
                    encoding="ascii",
                )
                py_executable = root / "py.exe"
                subprocess.run([str(compiler), "/nologo", "/target:exe", f"/out:{py_executable}", str(source)], check=True, capture_output=True, text=True, timeout=30)
                if include_python:
                    shutil.copy2(py_executable, root / "python.exe")
                environment = os.environ.copy()
                environment.update(
                    {
                        "PATH": str(root) + os.pathsep + str(Path(os.environ["SystemRoot"]) / "System32"),
                        "PATHEXT": ".COM;.EXE;.BAT;.CMD",
                        "DEPLOY_TEST_DISCOVERY_EXIT": str(py_discovery),
                        "DEPLOY_TEST_EXECUTION_EXIT": str(execution),
                        "DEPLOY_TEST_LOG": str(log),
                    }
                )
                result = subprocess.run(
                    [command_interpreter, "/d", "/c", "call", str(ROOT / "scripts" / "deploy-prod.cmd"), "--synthetic-arg", "two words"],
                    cwd=ROOT,
                    env=environment,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                return result, log.read_text(encoding="ascii") if log.exists() else ""

        primary, primary_invocation = run_case(py_discovery=0, include_python=True, execution=37)
        self.assertEqual(primary.returncode, 37, primary.stderr + primary.stdout + primary_invocation)
        self.assertIn("-3", primary_invocation)
        self.assertIn("--synthetic-arg", primary_invocation)
        self.assertIn("two words", primary_invocation)
        self.assertIn("deploy_prod.py", primary_invocation)

        fallback, fallback_invocation = run_case(py_discovery=1, include_python=True, execution=41)
        self.assertEqual(fallback.returncode, 41, fallback.stderr)
        self.assertNotIn("-3", fallback_invocation)
        self.assertIn("--synthetic-arg", fallback_invocation)

        missing, _ = run_case(py_discovery=1, include_python=False, execution=0)
        self.assertEqual(missing.returncode, 2, missing.stdout + missing.stderr)
        self.assertIn("Python 3", missing.stderr)
        self.assertNotIn("unexpected at this time", missing.stderr.lower())

    def test_owner_security_paths_use_local_or_custody_consistently(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory))
            expected_paths = {}
            for name in ("allowlist", "known_hosts", "ssh_identity", "signing_private_key", "signing_public_key"):
                expected_paths[name] = Path(config.local.pop(name))
                config.custody[name] = str(expected_paths[name])

            blockers = deploy_prod._validate_config(config)
            self.assertEqual(blockers, [])
            for name, expected in expected_paths.items():
                self.assertEqual(config.operator_path(name), expected)

            workspace = config.custody_path("workspace") / "candidate"
            workspace.mkdir(parents=True, mode=0o700)
            identity = candidate["identity"]
            runs = [
                {"id": 47076815302, "run_attempt": 1},
                {
                    "id": 47076815329,
                    "run_attempt": 1,
                    "name": "Runtime Artifact Round Trip",
                    "repository": {"id": identity.repository_id, "full_name": identity.repository, "owner": {"id": identity.repository_owner_id}, "private": False},
                },
            ]
            request = deploy_prod._selection_request(provenance, config, candidate["targetSha"], runs[1], runs[0])
            authoritative = {"id": identity.repository_id, "full_name": identity.repository, "owner": {"id": identity.repository_owner_id}, "private": False, "visibility": "public"}
            exact_run = {"id": 47076815329, "run_attempt": 1, "name": "Runtime Artifact Round Trip", "repository": authoritative}

            def verify(request_value, **kwargs):
                self.assertEqual(kwargs["revision_allowlist"].producer_revisions, (identity.producer_revision, candidate["targetSha"]))
                return identity, object(), candidate["verificationContext"], "c" * 64

            with patch.object(deploy_prod, "_git_origin_main_sha", return_value=candidate["targetSha"]), patch.object(deploy_prod, "_run_candidates", side_effect=runs), patch.object(deploy_prod, "_selection_request", return_value=request), patch.object(deploy_prod.provenance, "verify_completed_candidate_selection", side_effect=verify), patch.object(deploy_prod, "_gh_json", side_effect=[authoritative, exact_run]):
                resolved = deploy_prod.resolve_candidate(config, workspace, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0))
            self.assertEqual(resolved["verificationMetadata"], {"repository_visibility": "public", "workflow_name": "Runtime Artifact Round Trip"})
            if os.name == "posix":
                self.assertEqual(resolved["identityPath"].stat().st_mode & 0o777, 0o600)
                self.assertEqual(resolved["contextPath"].stat().st_mode & 0o777, 0o600)

    def test_ssh_execution_timeout_defaults_to_receiver_bound_and_rejects_overrides(self) -> None:
        with TemporaryDirectory() as directory:
            config, _candidate, _ = self._fixture(Path(directory))
            endpoint = deploy_prod._endpoint(config, deploy_prod.sender)
            self.assertEqual(endpoint.execution_timeout_seconds, deploy_prod.sender.MAX_RECEIVING_SECONDS)

            config.local["ssh_execution_timeout_seconds"] = deploy_prod.sender.MAX_RECEIVING_SECONDS + 1
            blockers = deploy_prod._validate_config(config)
            self.assertTrue(any("ssh_execution_timeout_seconds" in blocker for blocker in blockers))

    def test_receiver_policy_probe_requires_operation_expectation_selection(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "operation-expectation")
            response = {"policySha256": "a" * 64, "allowlistReady": True, "publicationName": f"release-{candidate['identityDigest']}", "publicationAbsent": True}
            with patch.object(deploy_prod, "_workflow_parity_pins", return_value={"wrapper_sha256": "c" * 64, "adapter_sha256": "d" * 64, "dispatch_sha256": "e" * 64}), patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(0, json.dumps(response), "")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "expectation selection"):
                    deploy_prod._verify_receiver_revision_policy(config, candidate, lambda *args, **kwargs: deploy_prod.CommandResult(0))

    @unittest.skipUnless(os.name == "posix", "the disposable receiver probe requires POSIX custody and flock semantics")
    def test_actual_receiver_preflight_probe_uses_disposable_receiver_configuration(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root / "local", "actual-receiver-preflight")
            checkout = config.repository_root
            (checkout / ".github" / "workflows").mkdir(parents=True)
            shutil.copy2(ROOT / ".github" / "workflows" / "deploy-prod.yml", checkout / ".github" / "workflows" / "deploy-prod.yml")

            receiver = root / "receiver"
            custody = receiver / "custody"
            receiving = receiver / "receiving"
            publication = receiver / "publication"
            request_root = receiver / "requests"
            expectation_root = request_root / ".candidate-expectations"
            repository = receiver / "repository"
            lock_path = receiver / "deploy.lock.flock"
            for path in (custody, receiving, publication, request_root, expectation_root, repository):
                path.mkdir(mode=0o700, parents=True)

            installed = root / "home" / ".local" / "lib" / "clashcookies"
            installed.mkdir(mode=0o700, parents=True)
            for source in (ROOT / "scripts").glob("*.py"):
                shutil.copy2(source, installed / source.name)
            shutil.copy2(ROOT / "ops" / "deploy" / "deploy-prod.sh", root / "home" / "deploy-prod.sh")

            identity = candidate["identity"]
            policy_path = custody / "authorization-policy.json"
            allowlist_path = custody / "revision-allowlist.json"
            public_key_path = custody / "owner-public.pem"
            journal_path = custody / "authorization-journal"
            journal_path.mkdir(mode=0o700)
            public_key_path.write_bytes(b"synthetic receiver trust material")
            public_key_path.chmod(0o600)
            allowlist_value = {
                "producer_workflow": identity.producer_workflow,
                "producer_revisions": [identity.producer_revision],
                "signer_workflow": identity.signer_workflow,
                "signer_revisions": [identity.signer_revision],
            }
            allowlist_path.write_bytes(provenance._canonical_json(allowlist_value) + b"\n")
            allowlist_path.chmod(0o600)
            policy_value = {
                "contract": "clashcookies.receiver-authorization-policy",
                "version": 1,
                "repository": identity.repository,
                "destination": str(publication),
                "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
                "authorization_context": provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT,
                "public_key_path": str(public_key_path),
                "key_id": "synthetic-owner-key",
                "key_fingerprint": "a" * 64,
                "allowlist_path": str(allowlist_path),
                "journal_path": str(journal_path),
            }
            policy_path.write_bytes(provenance._canonical_json(policy_value))
            policy_path.chmod(0o600)

            receiver_values = {
                "destination": str(publication),
                "repository_root": str(repository),
                "receiving_root": str(receiving),
                "publication_root": str(publication),
                "prepared_root": str(receiver / "prepared"),
                "expected_identity": str(custody / "expected-identity.json"),
                "trusted_root": str(custody / "trusted-root.jsonl"),
                "offline_expectation": str(custody / "offline-expectation.json"),
                "attestation_cli": str(root / "home" / "gh"),
                "authorization_policy": str(policy_path),
                "activation_journal": str(custody / "activation-journal"),
                "activation_request_root": str(request_root),
                "preparation_script": str(installed / "immutable_runtime_preparation.py"),
                "dispatch_script": str(installed / "production_workflow_dispatch.py"),
                "adapter_script": str(installed / "production_wrapper_immutable_runtime.py"),
                "deployment_lock_file": str(lock_path),
                "legacy_source": str(custody / "legacy"),
                "trusted_root_version": "a" * 16,
                "receiver_python_executable": sys.executable,
            }
            config.receiver.update(receiver_values)
            config.local["ssh_executable"] = sys.executable

            # Model the next approved-main workflow carrying exact pins for
            # the receiver adapter shipped by this fixture.
            workflow_path = checkout / ".github" / "workflows" / "deploy-prod.yml"
            workflow_text = workflow_path.read_text(encoding="utf-8")
            parity_files = {
                "WRAPPER": ROOT / "ops" / "deploy" / "deploy-prod.sh",
                "ADAPTER": ROOT / "scripts" / "production_wrapper_immutable_runtime.py",
                "DISPATCH": ROOT / "scripts" / "production_workflow_dispatch.py",
                "PROVENANCE": ROOT / "scripts" / "runtime_artifact_provenance.py",
            }
            for parity_name, parity_path in parity_files.items():
                marker = f"CC_IMMUTABLE_RUNTIME_APPROVED_{parity_name}_SHA256"
                workflow_text, replacements = re.subn(rf"({marker}[ =])[0-9a-f]{{64}}", rf"\g<1>{hashlib.sha256(parity_path.read_bytes()).hexdigest()}", workflow_text)
                self.assertEqual(replacements, 1, marker)
            workflow_path.write_text(workflow_text, encoding="utf-8")

            fixed_identity = Path(receiver_values["expected_identity"])
            fixed_offline = Path(receiver_values["offline_expectation"])
            fixed_identity.write_bytes(b"{}")
            fixed_offline.write_bytes(b"{}")
            fixed_identity.chmod(0o600)
            fixed_offline.chmod(0o600)
            receiver_environment = {
                "CC_RECEIVER_AUTHORIZATION_POLICY": str(policy_path),
                "CC_RECEIVER_EXPECTATION_ROOT": str(expectation_root),
                "CC_RECEIVER_EXPECTED_IDENTITY": str(fixed_identity),
                "CC_RECEIVER_OFFLINE_EXPECTATION": str(fixed_offline),
                "DEPLOY_LOCK_FILE": str(lock_path),
            }

            def runner(command, **kwargs):
                if len(command) >= 3 and command[1] == "api":
                    workflow = checkout / ".github" / "workflows" / "deploy-prod.yml"
                    return deploy_prod.CommandResult(0, json.dumps({"path": ".github/workflows/deploy-prod.yml", "encoding": "base64", "content": base64.b64encode(workflow.read_bytes()).decode("ascii")}), "")
                remote_command = shlex.split(command[-1])
                environment = os.environ.copy()
                environment.update({
                    "HOME": str(root / "home"),
                    "PYTHONPATH": str(ROOT / "scripts"),
                })
                environment.update(receiver_environment)
                completed = subprocess.run(remote_command, cwd=str(checkout), env=environment, capture_output=True, text=True, timeout=kwargs.get("timeout", 60))
                return deploy_prod.CommandResult(completed.returncode, completed.stdout, completed.stderr)

            evidence = deploy_prod._verify_receiver_revision_policy(config, candidate, runner)
            self.assertEqual(evidence["status"], "PASS", evidence)
            self.assertEqual(evidence["checks"][0]["name"], "trust-custody")
            self.assertTrue(any(item["name"] == "installed-parity" and item["status"] == "PASS" for item in evidence["checks"]))
            receiver_environment["CC_RECEIVER_EXPECTED_IDENTITY"] = str(receiver / "wrong-identity.json")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "selector mismatch"):
                deploy_prod._verify_receiver_revision_policy(config, candidate, runner)

            receiver_environment["CC_RECEIVER_EXPECTED_IDENTITY"] = str(fixed_identity)
            missing_value = dict(allowlist_value)
            missing_value["producer_revisions"] = ["f" * 40]
            missing_value["signer_revisions"] = ["f" * 40]
            allowlist_path.write_bytes(provenance._canonical_json(missing_value) + b"\n")
            blocked = deploy_prod._verify_receiver_revision_policy(config, candidate, runner)
            self.assertEqual(blocked["status"], "BLOCKED")
            self.assertEqual(blocked["code"], "missing-exact-revision")
            updated = deploy_prod._update_receiver_revision_allowlist(config, candidate, blocked["policySha256"], blocked["allowlistSha256"], runner)
            self.assertEqual(updated["status"], "PASS")
            updated_value = json.loads(allowlist_path.read_text(encoding="utf-8"))
            self.assertEqual(updated_value["producer_revisions"][-1], identity.producer_revision)
            self.assertEqual(updated_value["signer_revisions"][-1], identity.signer_revision)

            stale_value = dict(allowlist_value)
            stale_value["producer_revisions"] = ["f" * 40]
            stale_value["signer_revisions"] = ["f" * 40]
            allowlist_path.write_bytes(provenance._canonical_json(stale_value) + b"\n")
            stale_bytes = allowlist_path.read_bytes()
            with self.assertRaises(deploy_prod.DeployProdError):
                deploy_prod._update_receiver_revision_allowlist(config, candidate, evidence["policySha256"], evidence["allowlistSha256"], runner)
            self.assertEqual(allowlist_path.read_bytes(), stale_bytes)

            allowlist_path.write_bytes(provenance._canonical_json(allowlist_value) + b"\n")
            policy_bytes = policy_path.read_bytes()
            policy_value["key_id"] = "changed-after-preflight"
            policy_path.write_bytes(provenance._canonical_json(policy_value))
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "policy changed"):
                deploy_prod._update_receiver_revision_allowlist(config, candidate, hashlib.sha256(policy_bytes).hexdigest(), hashlib.sha256(allowlist_path.read_bytes()).hexdigest(), runner)
            self.assertEqual(policy_path.read_bytes(), provenance._canonical_json(policy_value))
            policy_path.write_bytes(policy_bytes)

            allowlist_path.write_bytes(provenance._canonical_json(allowlist_value) + b"\n")
            current_digest = hashlib.sha256(allowlist_path.read_bytes()).hexdigest()
            lock_path.touch(mode=0o600)
            lock_path.chmod(0o600)
            import fcntl
            with lock_path.open("a+b") as lock_stream:
                fcntl.flock(lock_stream.fileno(), fcntl.LOCK_EX)
                with self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod._update_receiver_revision_allowlist(config, candidate, hashlib.sha256(policy_path.read_bytes()).hexdigest(), current_digest, runner)
                fcntl.flock(lock_stream.fileno(), fcntl.LOCK_UN)

    def test_local_allowlist_rejects_noncanonical_bytes_before_candidate_use(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, _candidate, _ = self._fixture(root, "noncanonical-local")
            path = config.operator_path("allowlist")
            value = json.loads(path.read_text(encoding="utf-8"))
            path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "not canonical"):
                deploy_prod._read_canonical_allowlist(path)

    def test_local_allowlist_update_is_append_only_and_durable(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "local-allowlist-update")
            path = config.operator_path("allowlist")
            value = json.loads(path.read_text(encoding="utf-8"))
            value["producer_revisions"] = ["f" * 40]
            value["signer_revisions"] = ["f" * 40]
            path.write_bytes(provenance._canonical_json(value) + b"\n")
            before = hashlib.sha256(path.read_bytes()).hexdigest()
            plan = deploy_prod._allowlist_update_plan(value, candidate["identity"].producer_revision, candidate["identity"].signer_revision)
            plan["allowlistSha256"] = before
            result = deploy_prod._write_local_allowlist_update(config, plan)
            self.assertEqual(result["beforeSha256"], before)
            updated = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(updated["producer_revisions"][-1], candidate["identity"].producer_revision)
            self.assertEqual(updated["signer_revisions"][-1], candidate["identity"].signer_revision)
            self.assertEqual(path.read_bytes(), provenance._canonical_json(updated) + b"\n")

    def test_noncanonical_receiver_allowlist_is_blocked_before_delivery(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "noncanonical-receiver")
            response = "authorization revision allowlist is not canonical"
            with patch.object(deploy_prod, "_workflow_parity_pins", return_value={"wrapper_sha256": "c" * 64, "adapter_sha256": "d" * 64, "dispatch_sha256": "e" * 64}), patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(1, "", response)):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "not canonical"):
                    deploy_prod._verify_receiver_revision_policy(config, candidate, lambda *args, **kwargs: deploy_prod.CommandResult(0))

    def test_unknown_receiver_operational_preflight_blocks_before_expectation_publication(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "receiver-unknown")
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"status": "UNKNOWN", "policySha256": "a" * 64, "message": "fresh operational evidence is unavailable"}), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=AssertionError("expectations must not publish")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "UNKNOWN"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y")

    def test_delivery_failure_diagnostic_is_bounded_and_sanitized(self) -> None:
        error = deploy_prod.sender.DeliveryError("receiver refused delivery (reason_code=receiver.expectation_rejected) at /private/secret and token=top-secret")
        diagnostic = deploy_prod._safe_delivery_failure(error)
        self.assertEqual(diagnostic, "trusted delivery refused (reason_code=receiver.expectation_rejected)")
        self.assertNotIn("/private/secret", diagnostic)
        self.assertNotIn("top-secret", diagnostic)

    def test_delivery_authorization_reason_code_is_preserved_without_raw_diagnostics(self) -> None:
        error = deploy_prod.sender.DeliveryError(
            "receiver refused delivery (reason_code=authorization.signature_invalid) "
            "private-key=DO-NOT-LOG /home/runner/private.pem"
        )
        diagnostic = deploy_prod._safe_delivery_failure(error)
        self.assertEqual(diagnostic, "trusted delivery refused (reason_code=authorization.signature_invalid)")
        self.assertNotIn("DO-NOT-LOG", diagnostic)
        self.assertNotIn("private.pem", diagnostic)
        self.assertLessEqual(len(diagnostic), 100)

    @unittest.skipUnless(os.name == "posix", "POSIX umask and private-input modes are required")
    def test_launcher_delivery_inputs_are_private_and_legacy_envelope_refuses_before_ssh(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _private_key = self._fixture(root)
            workspace = root / "authorization-workspace"
            workspace.mkdir(mode=0o700)
            previous_umask = os.umask(0o022)
            try:
                envelope = deploy_prod._prepare_authorization(
                    provenance,
                    candidate["identity"],
                    authorization_id="umask-regression",
                    scope="forward-release",
                    verification_digest=candidate["contextDigest"],
                    destination=config.receiver_path("destination"),
                    verification_completed_at=candidate["verificationContext"]["verificationCompletedAt"],
                    config=config,
                    workspace=workspace,
                    runner=deploy_prod._run,
                )
                delivery_paths = (candidate["serviceZip"], candidate["attestation"], envelope, candidate["contextPath"])
                self.assertEqual([path.stat().st_mode & 0o777 for path in delivery_paths], [0o600] * 4)

                # Recreate the exact former envelope_path.write_bytes behavior
                # with the real launcher-produced and OpenSSL-signed bytes.
                signed_bytes = envelope.read_bytes()
                envelope.unlink()
                envelope.write_bytes(signed_bytes)
                context_bytes = candidate["contextPath"].read_bytes()
                candidate["contextPath"].unlink()
                candidate["contextPath"].write_bytes(context_bytes)
                self.assertEqual(envelope.stat().st_mode & 0o777, 0o644)
                self.assertEqual(candidate["contextPath"].stat().st_mode & 0o777, 0o644)
                with patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", side_effect=AssertionError("SSH must not start")) as ssh_delivery:
                    with self.assertRaisesRegex(deploy_prod.DeployProdError, "reason_code=sender.authorization_envelope_rejected") as refusal:
                        deploy_prod._deliver_candidate_over_ssh(object(), candidate, config.repository_root, envelope)
                ssh_delivery.assert_not_called()
                safe = deploy_prod._safe_delivery_failure(refusal.exception)
                self.assertEqual(safe, "trusted delivery sender rejected local input (reason_code=sender.authorization_envelope_rejected)")
                self.assertNotIn(str(root), safe)
            finally:
                os.umask(previous_umask)

    def test_sender_local_reason_codes_are_allowlisted_and_redacted(self) -> None:
        for code in deploy_prod._LOCAL_DELIVERY_INPUT_REASON_CODES:
            with self.subTest(code=code):
                error = deploy_prod.DeployProdError(f"unsafe /private/secret/key token=hidden reason_code={code}", deploy_prod.EXIT_RECONCILIATION)
                safe = deploy_prod._safe_delivery_failure(error)
                self.assertEqual(safe, f"trusted delivery sender rejected local input (reason_code={code})")
                self.assertNotIn("/private", safe)
                self.assertNotIn("hidden", safe)

    def test_authoritative_repository_metadata_rejects_conflict(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory))
            identity = candidate["identity"]
            candidate_run = {"id": 47076815329, "run_attempt": 1, "name": "Runtime Artifact Round Trip", "repository": {"id": identity.repository_id, "full_name": identity.repository, "owner": {"id": identity.repository_owner_id}, "private": False}}
            conflicting = {"id": identity.repository_id, "full_name": identity.repository, "owner": {"id": identity.repository_owner_id}, "private": True, "visibility": "private"}
            exact_run = {"id": 47076815329, "run_attempt": 1, "name": "Runtime Artifact Round Trip", "repository": candidate_run["repository"]}
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "repository visibility evidence conflicts"):
                deploy_prod._verified_repository_metadata(config, candidate_run, identity, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0, json.dumps(conflicting if "repos/tonykslee/ClashCookies" in args[0] else exact_run), ""))

    def test_missing_or_ambiguous_security_path_stops_before_deploy(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, _candidate, _ = self._fixture(root / "missing")
            config.local.pop("allowlist")
            with patch.object(deploy_prod, "_deploy_locked", side_effect=AssertionError("receiver orchestration must not start")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "allowlist is required"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0))

            config, _candidate, _ = self._fixture(root / "ambiguous")
            alternate = root / "ambiguous" / "different-known-hosts"
            alternate.write_text("synthetic\n", encoding="utf-8")
            config.custody["known_hosts"] = str(alternate)
            blockers = deploy_prod._validate_config(config)
            self.assertTrue(any("known_hosts are ambiguous" in blocker for blocker in blockers))

    def test_missing_allowlist_revision_displays_proposal_before_refusing(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, _candidate, _ = self._fixture(root)
            workspace = config.custody_path("workspace") / "proposal"
            workspace.mkdir(parents=True)
            request = {"source_sha": "a" * 40, "signer_workflow": ".github/workflows/runtime-artifact.yml", "producer_revision": None, "signer_revision": "a" * 40, "run_id": 11, "run_attempt": 1, "standard_ci_run_id": 12, "standard_ci_run_attempt": 1}
            with patch.object(deploy_prod, "_git_origin_main_sha", return_value="a" * 40), patch.object(deploy_prod, "_run_candidates", side_effect=[{"id": 12, "run_attempt": 1}, {"id": 11, "run_attempt": 1}]), patch.object(deploy_prod, "_selection_request", return_value=request), patch.object(deploy_prod, "_prepare_authorization", side_effect=AssertionError("signing must not run")), patch.object(deploy_prod, "_verify_receiver_revision_policy", side_effect=AssertionError("receiver contact must not run")):
                output = io.StringIO()
                with contextlib.redirect_stdout(output), self.assertRaisesRegex(deploy_prod.DeployProdError, "proposed candidate revisions"):
                    deploy_prod.resolve_candidate(config, workspace, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0))
            self.assertIn("proposed candidate metadata", output.getvalue())
            self.assertIn("a" * 40, output.getvalue())

    def test_deploy_workflow_parses_and_executes_independent_parity_probe(self) -> None:
        bash = shutil.which("bash")
        node = shutil.which("node")
        if bash is None or node is None:
            self.skipTest("bash and node are required for workflow parity execution")
        workflow = ROOT / ".github" / "workflows" / "deploy-prod.yml"
        reader = "const fs=require('fs'); const yaml=require('js-yaml'); const v=yaml.load(fs.readFileSync(process.argv[1],'utf8')); const step=v.jobs.deploy.steps.find(item=>item.uses==='appleboy/ssh-action@v1.0.3'); if(!step) process.exit(2); process.stdout.write(step.with.script);"
        parsed = subprocess.run([node, "-e", reader, str(workflow)], cwd=ROOT, capture_output=True, text=True, check=True, timeout=30)
        script = parsed.stdout
        self.assertIn("check_parity()", script)
        self.assertNotIn("from pathlib import Path\n", script)
        parity = script.split('check_parity "$HOME/deploy-prod.sh"', 1)[0]
        with TemporaryDirectory() as directory:
            root = Path(directory)
            cygpath = shutil.which("cygpath")
            def bash_path(path: Path) -> str:
                if os.name == "posix":
                    return str(path)
                self.assertIsNotNone(cygpath)
                return subprocess.run([cygpath, "-u", str(path)], capture_output=True, text=True, check=True).stdout.strip()
            python_shim = root / "python3"
            if os.name == "posix":
                python_shim.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} -c \"$2\" \"$3\" \"$4\" \"$5\"\n", encoding="utf-8")
                python_shim.chmod(0o700)
            else:
                python_shim.write_text(f"#!/bin/sh\np=\"$(cygpath -w \"$3\")\"\nexec {bash_path(Path(sys.executable))} -c \"$2\" \"$p\" \"$4\" \"$5\"\n", encoding="utf-8")
                subprocess.run([bash, "-c", f"chmod +x {bash_path(python_shim)}"], check=True, capture_output=True)
            material = root / "adapter.py"
            material.write_text("matching\n", encoding="utf-8")
            expected = hashlib.sha256(material.read_bytes()).hexdigest()
            command = f"PATH='{bash_path(root)}':$PATH;\n" + parity + "\ncheck_parity \"$1\" \"$2\" \"$3\"\n"
            environment = dict(os.environ)
            environment["PATH"] = bash_path(root) + ":" + environment.get("PATH", "").replace(";", ":")
            matched = subprocess.run([bash, "-c", command, "parity", bash_path(material), expected, "synthetic"], cwd=ROOT, env=environment, capture_output=True, text=True, timeout=30)
            self.assertEqual(matched.returncode, 0, matched.stderr + f" expected={expected} actual={hashlib.sha256(material.read_bytes()).hexdigest()}")
            material.write_text("substituted\n", encoding="utf-8")
            substituted = subprocess.run([bash, "-c", command, "parity", bash_path(material), expected, "synthetic"], cwd=ROOT, env=environment, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(substituted.returncode, 0)

    def test_deploy_workflow_requires_and_passes_ssh_host_fingerprint(self) -> None:
        bash = shutil.which("bash")
        node = shutil.which("node")
        if bash is None or node is None:
            self.skipTest("bash and node are required for workflow security validation")
        workflow = ROOT / ".github" / "workflows" / "deploy-prod.yml"
        reader = "const fs=require('fs'); const yaml=require('js-yaml'); const v=yaml.load(fs.readFileSync(process.argv[1],'utf8')); process.stdout.write(JSON.stringify(v.jobs.deploy.steps.map(step=>({name:step.name||'',uses:step.uses||'',run:step.run||'',env:step.env||{},with:step.with||{}}))));"
        parsed = subprocess.run([node, "-e", reader, str(workflow)], cwd=ROOT, capture_output=True, text=True, check=True, timeout=30)
        steps = json.loads(parsed.stdout)
        validation_index, validation = next((index, step) for index, step in enumerate(steps) if step["name"] == "Require a valid SSH host fingerprint")
        ssh_index, ssh = next((index, step) for index, step in enumerate(steps) if step["uses"] == "appleboy/ssh-action@v1.0.3")
        self.assertLess(validation_index, ssh_index)
        self.assertEqual(validation["env"].get("SSH_HOST_FINGERPRINT"), "${{ secrets.SSH_HOST_FINGERPRINT }}")
        self.assertIn('test -n "$SSH_HOST_FINGERPRINT"', validation["run"])
        self.assertIn("=~ ^SHA256:[A-Za-z0-9+/]{43}$ ]]", validation["run"])
        self.assertEqual(ssh["with"].get("fingerprint"), "${{ secrets.SSH_HOST_FINGERPRINT }}")

        for value, expected in (("SHA256:" + "A" * 43, 0), ("", 1), ("not-a-fingerprint", 1)):
            environment = dict(os.environ)
            environment["SSH_HOST_FINGERPRINT"] = value
            result = subprocess.run([bash, "-c", validation["run"]], cwd=ROOT, env=environment, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, expected, result.stderr)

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
            old = {"databaseId": 10, "headSha": target, "status": "completed", "conclusion": "success", "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production other-request"}
            new = {"databaseId": 11, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-test"}
            metadata = {"id": 11, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": target, "status": "completed", "conclusion": "success", "run_attempt": 1, "created_at": created, "updated_at": created, "display_title": "Deploy Production activate-test", "html_url": "https://example.invalid/run/11"}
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

            identified: list[bool] = []
            with patch.object(deploy_prod.time, "monotonic", side_effect=[0.0, 0.0]):
                receipt = deploy_prod._dispatch_workflow(config, "activate-test", target, runner, sleep_fn=lambda _seconds: None, on_identified=lambda: identified.append(True))
            self.assertEqual(identified, [True])
            self.assertEqual(receipt["runId"], 11)
            self.assertEqual(receipt["runAttempt"], 1)

    def test_transport_failure_does_not_select_an_ssh_fallback(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            self.assertEqual(config.transport["activation"], "workflow")
            self.assertNotIn("ssh", deploy_prod._dispatch_workflow.__code__.co_names)

    def test_command_output_is_decoded_as_utf8_on_every_platform(self) -> None:
        """GitHub responses carry commit messages that the Windows code page cannot decode."""
        text = "release ⚠️"
        result = deploy_prod._run([sys.executable, "-c", f"import sys; sys.stdout.buffer.write({text.encode('utf-8')!r})"])
        self.assertEqual((result.returncode, result.stdout), (0, text))

    def test_every_launcher_ssh_and_scp_call_closes_stdin_unless_it_sends_a_payload(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config = self._config(root)
            config.local.update({"ssh_user": "operator", "ssh_host": "receiver.invalid"})
            payload = root / "expectation.json"
            payload.write_text("{}", encoding="utf-8")
            sent: list[str | None] = []

            def runner(command, **kwargs):
                sent.append(kwargs.get("input_text"))
                return deploy_prod.CommandResult(0)

            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                deploy_prod._remote(config, ["true"], runner)
                deploy_prod._remote(config, ["python3", "-"], runner, input_text="probe source")
                deploy_prod._remote_shell(config, "true", runner)
                deploy_prod._publish_private_no_replace(config, payload, "/srv/custody", "expected-identity.json", runner, label="receiver identity expectation")
            # remote, remote with payload, remote shell, scp staging, finalize
            self.assertEqual(sent, ["", "probe source", "", "", ""])

    def test_remote_shell_does_not_inherit_a_console_that_never_reaches_end_of_file(self) -> None:
        """The launcher's own stdin stays open; a child that reads it must still finish."""
        child = "import sys; sys.exit(len(sys.stdin.read()))"
        parent = "\n".join((
            "import sys",
            "from pathlib import Path",
            "from unittest.mock import patch",
            f"sys.path.insert(0, {str(ROOT / 'scripts')!r})",
            "import deploy_prod",
            "config = deploy_prod.DeployConfig({'contract': deploy_prod.CONFIG_CONTRACT, 'version': 1, 'repository': 'tonykslee/ClashCookies'}, Path('config.json'), Path.cwd())",
            f"with patch.object(deploy_prod, '_ssh_args', return_value=[sys.executable, '-c', {child!r}]):",
            "    deploy_prod._remote_shell(config, 'true', deploy_prod._run, timeout=20)",
        ))
        process = subprocess.Popen([sys.executable, "-c", parent], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            # Deliberately leave process.stdin open for the whole run.
            self.assertEqual(process.wait(timeout=60), 0, process.stderr.read().decode("utf-8", "replace"))
        finally:
            process.kill()
            process.communicate()

    def test_command_timeout_is_reported_as_a_timeout_without_reading_the_command_line(self) -> None:
        # These words are in the real expectation commands and used to select a
        # configuration or selector category from the echoed command line.
        command = [sys.executable, "-c", "import time; time.sleep(30)", "/srv/private/.candidate-expectations/configuration"]
        result = deploy_prod._run(command, timeout=1)
        message = deploy_prod._safe_failure("receiver expectation directory creation", result)
        self.assertEqual(result.timeout_seconds, 1)
        self.assertEqual(message, "receiver expectation directory creation timed out after 1 seconds with no result; it may already have taken effect")
        self.assertNotIn("private", result.stderr)

    def test_expectation_publication_failure_retains_the_failed_step(self) -> None:
        with TemporaryDirectory() as directory:
            detail = "receiver expectation directory creation timed out after 60 seconds with no result; it may already have taken effect"
            _config, run, effects, _prompts, manifests = self._flow(directory, "expectation-timeout", expectation_error=deploy_prod.DeployProdError(detail, deploy_prod.EXIT_RECONCILIATION))
            _code, failure, _stderr = run()
            self.assertEqual(failure.code, deploy_prod.EXIT_RECONCILIATION)
            self.assertIn(detail, str(failure))
            self.assertNotIn("delivery", effects)
            self.assertEqual([(item["phase"], item["mutationStarted"], item["uncertainFromPhase"]) for item in manifests()], [("reconciliation-required", True, "receiver-expectations-started")])
            self.assertIn(detail, manifests()[0]["failure"])

    def test_command_failure_diagnostic_does_not_echo_secret_output(self) -> None:
        secret = "owner-private-passphrase-sentinel"
        message = deploy_prod._safe_failure("synthetic command", deploy_prod.CommandResult(1, "", secret))
        self.assertNotIn(secret, message)

    def test_canonical_lock_contention_diagnostic_survives_sanitization_and_retries(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "lock-retry")
            diagnostic = deploy_prod._safe_failure("receiver operation", deploy_prod.CommandResult(1, "", "FB-027 deployment lock acquisition deadline exceeded"))
            self.assertIn(deploy_prod.DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC, diagnostic)
            attempts: list[int] = []

            def verify(*_args, **_kwargs):
                attempts.append(1)
                if len(attempts) < 3:
                    raise deploy_prod.DeployProdError(diagnostic, deploy_prod.EXIT_RECONCILIATION)
                return {"status": "PASS"}

            sleeps: list[float] = []
            with patch.object(deploy_prod, "_verify_final", side_effect=verify):
                result = deploy_prod._verify_final_with_retries(config, candidate, "activate-lock-retry", {"status": "success"}, lambda *_args, **_kwargs: deploy_prod.CommandResult(0), sleep_fn=sleeps.append)
            self.assertEqual(result["status"], "PASS")
            self.assertEqual(len(attempts), 3)
            self.assertEqual(sleeps, [1.0, 2.0])

    def _identity(self, nonce: str) -> provenance.TrustedReleaseIdentity:
        source_sha = hashlib.sha256(nonce.encode()).hexdigest()[:40]
        revision = hashlib.sha256((nonce + ":revision").encode()).hexdigest()[:40]
        identity = provenance.TrustedReleaseIdentity(
            repository=provenance.RELEASE_REPOSITORY,
            repository_id=provenance.RELEASE_REPOSITORY_ID,
            repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
            source_ref=provenance.RELEASE_SOURCE_REF,
            source_sha=source_sha,
            event=provenance.RELEASE_EVENT,
            producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW,
            producer_revision=revision,
            signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
            signer_revision=revision,
            run_id=300000 + int(source_sha[:6], 16),
            run_attempt=1,
            artifact_id=700000 + int(source_sha[:5], 16),
            artifact_name=provenance.expected_artifact_name(300000 + int(source_sha[:6], 16), 1),
            artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
            artifact_service_zip_sha256=hashlib.sha256((nonce + ":zip").encode()).hexdigest(),
            artifact_service_zip_bytes=123,
            archive_name=f"clashcookies-runtime-{source_sha}.tar.gz",
            archive_sha256=hashlib.sha256((nonce + ":archive").encode()).hexdigest(),
            archive_bytes=456,
            platform=provenance.RELEASE_PLATFORM,
            image=provenance.RELEASE_IMAGE,
            image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
            authorization_context=provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        )
        provenance.validate_trusted_release_identity(identity)
        return identity

    def _fixture(self, root: Path, nonce: str = "e2e") -> tuple[deploy_prod.DeployConfig, dict[str, object], Path]:
        root.mkdir(parents=True, exist_ok=True)
        root.chmod(0o700)
        checkout = root / "checkout"
        checkout.mkdir()
        workspace = root / "workspace"
        evidence = root / "evidence"
        workspace.mkdir()
        evidence.mkdir()
        allowlist_path = root / "revision-allowlist.json"
        known_hosts = root / "known_hosts"
        ssh_identity = root / "ssh-identity"
        known_hosts.write_text("synthetic\n", encoding="utf-8")
        ssh_identity.write_text("synthetic\n", encoding="utf-8")
        identity = self._identity(nonce)
        allowlist_path.write_bytes(provenance._canonical_json({"producer_workflow": identity.producer_workflow, "producer_revisions": [identity.producer_revision], "signer_workflow": identity.signer_workflow, "signer_revisions": [identity.signer_revision]}) + b"\n")
        openssl = shutil.which("openssl")
        self.assertIsNotNone(openssl)
        private_key = root / "owner-private.pem"
        public_key = root / "owner-public.pem"
        der_key = root / "owner-public.der"
        subprocess.run([openssl, "genpkey", "-algorithm", "ED25519", "-out", str(private_key)], check=True, capture_output=True)
        subprocess.run([openssl, "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)], check=True, capture_output=True)
        subprocess.run([openssl, "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_key)], check=True, capture_output=True)
        public_key.chmod(0o600)
        python_executable = str(Path(sys.executable).resolve())
        context_path = root / "verification-context.json"
        context = {"verificationCompletedAt": "2026-12-02T00:00:00Z"}
        provenance._write_private_bytes(context_path, provenance._canonical_json(context) + b"\n", "test candidate verification context")
        candidate = {"targetSha": identity.source_sha, "identity": identity, "identityPath": root / "identity.json", "contextPath": context_path, "verificationContext": context, "verificationMetadata": {"repository_visibility": "public", "workflow_name": "Runtime Artifact Round Trip"}, "identityDigest": provenance._identity_fingerprint(identity), "contextDigest": hashlib.sha256(context_path.read_bytes()).hexdigest(), "serviceZip": root / "artifact-service.zip", "attestation": root / "attestation-bundle.json", "candidateRun": {"id": identity.run_id, "attempt": identity.run_attempt}, "standardCiRun": {"id": 9001, "attempt": 1}}
        provenance._write_private_bytes(candidate["serviceZip"], b"synthetic", "test candidate service ZIP")
        provenance._write_private_bytes(candidate["attestation"], b"synthetic", "test candidate attestation bundle")
        fingerprint = hashlib.sha256(der_key.read_bytes()).hexdigest()
        value = {"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "repository": provenance.RELEASE_REPOSITORY, "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production"}, "local": {"allowlist": str(allowlist_path), "known_hosts": str(known_hosts), "ssh_identity": str(ssh_identity), "signing_private_key": str(private_key), "signing_public_key": str(public_key), "signing_key_id": "synthetic-owner-key", "signing_key_fingerprint": fingerprint, "ssh_host": "receiver.invalid", "ssh_user": "owner", "ssh_port": 22, "ssh_executable": python_executable, "scp_executable": python_executable, "openssl_executable": openssl, "gh_executable": python_executable, "git_executable": python_executable, "python_executable": python_executable}, "custody": {"workspace": str(workspace), "evidence_root": str(evidence)}, "receiver": {"destination": "/srv/clashcookies/publication", "repository_root": "/srv/clashcookies/repository", "receiving_root": "/srv/clashcookies/receiving", "publication_root": "/srv/clashcookies/publication", "prepared_root": "/srv/clashcookies/prepared", "expected_identity": "/srv/clashcookies/custody/expected-identity.json", "trusted_root": "/srv/clashcookies/custody/trusted-root.jsonl", "offline_expectation": "/srv/clashcookies/custody/offline-expectation.json", "attestation_cli": "/usr/local/bin/gh", "authorization_policy": "/srv/clashcookies/custody/authorization-policy.json", "activation_journal": "/srv/clashcookies/custody/activation-journal", "activation_request_root": "/srv/clashcookies/custody/activation-requests", "preparation_script": "/srv/clashcookies/lib/immutable_runtime_preparation.py", "dispatch_script": "/srv/clashcookies/lib/production_workflow_dispatch.py", "adapter_script": "/srv/clashcookies/lib/production_wrapper_immutable_runtime.py", "deployment_lock_file": "/srv/clashcookies/clashcookies-prod-deploy.lock.flock", "legacy_source": "/srv/clashcookies/custody/legacy", "trusted_root_version": "a" * 16, "receiver_python_executable": "python3"}}
        return deploy_prod.DeployConfig(value, root / "deploy.json", checkout), candidate, private_key

    def _binding(self, candidate: dict[str, object], operation_id: str) -> tuple[dict[str, object], str]:
        migration = {key: "b" * 64 for key in ("candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256")}
        migration.update({"required": False, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None})
        binding = activation.activation_binding(operation_id=operation_id, retry_key=operation_id, candidate_release=candidate["identityDigest"], preparation_metadata_sha256="d" * 64, incumbent_release=None, previous_known_good_release=None, rollback_target="legacy-runtime-baseline", expected_pointer_generation=4, destination="/srv/clashcookies/prepared", execution_mode="operational", migration=migration)
        return binding, activation.activation_binding_digest(binding)

    def test_deploy_end_to_end_synthetic_uses_real_signing_and_exact_preparation_contract(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _private_key = self._fixture(Path(directory))
            candidate["preparationMetadataSha256"] = "d" * 64
            delivery = deploy_prod.sender.DeliveryResult("published", f"/srv/clashcookies/publication/release-{candidate['identityDigest']}", candidate["identityDigest"], candidate["identity"].artifact_service_zip_sha256, candidate["identity"].artifact_service_zip_bytes, candidate["identity"].archive_sha256, candidate["identity"].archive_bytes, True, True)
            prep_payload = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": candidate["identityDigest"]}}
            observed: dict[str, str] = {}
            prompts: list[str] = []
            def runner(command, **kwargs):
                if len(command) >= 3 and command[1:3] == ["pkeyutl", "-sign"]:
                    return deploy_prod._run(command, **kwargs)
                if any("immutable_runtime_preparation.py" in item for item in command):
                    return deploy_prod.CommandResult(0, json.dumps(prep_payload, indent=2), "")
                if any("metadataSha256" in item for item in command):
                    return deploy_prod.CommandResult(0, json.dumps({"metadataSha256": "d" * 64, "bytes": 321}), "")
                raise AssertionError(command)
            def expectations(_config, _candidate, generated_operation_id, _workspace, _runner):
                observed["operation_id"] = generated_operation_id
                return {"expected_identity": "/srv/expectations/expected.json", "offline_expectation": "/srv/expectations/offline.json"}
            def binding_probe(_config, _candidate, generated_operation_id, _retry_key, _runner):
                binding, digest = self._binding(candidate, generated_operation_id)
                return {"binding": binding, "bindingDigest": digest, "databaseIdentitySha256": "c" * 64, "databaseObservationSha256": "d" * 64}
            def final_verification(_config, _candidate, generated_operation_id, _dispatch, _runner):
                self.assertEqual(generated_operation_id, observed["operation_id"])
                return {"status": "PASS", "operationId": generated_operation_id, "candidateRelease": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "pointerGeneration": 5, "expectedPointerGeneration": 4, "migration": {"required": False, "phase": "not-required", "outcome": None}, "runtime": {"identitySha256": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "operationId": generated_operation_id, "buildSha": candidate["targetSha"]}, "singleton": {"count": 1, "containerId": "synthetic-container"}, "authorization": {"pointerGeneration": 4}, "preparation": {"metadataSha256": "d" * 64}, "rollback": {"name": "legacy-runtime-baseline"}}
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=expectations), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery), patch.object(deploy_prod, "_probe_binding", side_effect=binding_probe), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", side_effect=lambda _config, generated_operation_id, *_args, **_kwargs: {"status": "success", "runId": 123, "runAttempt": 1, "requestId": generated_operation_id}), patch.object(deploy_prod, "_verify_final", side_effect=final_verification):
                self.assertEqual(deploy_prod.deploy(config, runner=runner, input_fn=lambda prompt: (prompts.append(prompt) or "y")), deploy_prod.EXIT_OK)
            self.assertEqual(len(prompts), 1)
            self.assertIn("recoverable production database backup", prompts[0])
            self.assertIn("No database migration is expected", prompts[0])
            self.assertRegex(observed["operation_id"], r"^activate-\d{8}T\d{6}Z-[0-9a-f]{8}$")
            manifest = json.loads(next((Path(directory) / "workspace").glob("activate-*/orchestration.json")).read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "verified")
            self.assertEqual(manifest["invocationAuthorization"]["source"], "owner-invoked-launcher")
            self.assertEqual(manifest["releaseConfirmation"]["status"], "OWNER_CONFIRMED")
            self.assertIs(manifest["releaseConfirmation"]["independentlyVerified"], False)
            self.assertNotIn("database-migration", manifest["releaseConfirmation"]["scope"])
            timings = json.loads(next((Path(directory) / "workspace").glob("activate-*/timings.json")).read_text(encoding="utf-8"))
            self.assertLessEqual({"ciWait", "verification", "preflight", "delivery", "preparation", "dispatch", "finalVerification"}, set(timings["stageSeconds"]))
            records = list((Path(directory) / "workspace").glob("activate-*/forward-release-*-record.json"))
            self.assertEqual(len(records), 1)
            self.assertFalse(records[0].read_bytes().endswith(b"\n"))

    def test_actual_receiver_probe_uses_canonical_lock_authority_and_committed_generation(self) -> None:
        """Run the receiver probe with real request/auth/journal/lock seams."""
        import contextlib
        import io
        from types import SimpleNamespace

        import durable_artifact_retention as retention
        import immutable_runtime_lifecycle as lifecycle
        import production_wrapper_immutable_runtime as wrapper

        def run_case(root: Path, *, missing_auth: bool = False, mismatched_auth: bool = False, bad_generation: bool = False, bad_runtime: bool = False, bad_rollback: bool = False, migration_required: bool = False, migration_changes: dict | None = None, database_drift: bool = False) -> str:
            config, candidate, private_key = self._fixture(root, "receiver-probe")
            identity = candidate["identity"]
            identity_dict = dict(identity.__dict__)
            identity_sha = str(candidate["identityDigest"])
            metadata_sha = "d" * 64
            operation_id = deploy_prod._new_operation_id()
            request_root = root / "requests"
            request_dir = request_root / operation_id
            publication = root / "probe-publication"
            repository = root / "probe-repository"
            prepared = root / "probe-prepared"
            trusted_root = root / "probe-trusted-root.jsonl"
            journal_root = root / "probe-journal"
            request_root.mkdir(mode=0o700, parents=True, exist_ok=True)
            for path in (request_dir, publication, repository, prepared, journal_root):
                path.mkdir(mode=0o700, parents=True, exist_ok=True)
            trusted_root.write_text("synthetic trusted root\n", encoding="utf-8")
            trusted_root.chmod(0o600)
            context = {"standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": 9001, "runAttempt": 1, "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success"}}
            retained = publication / f"release-{identity_sha}"
            retained.mkdir(mode=0o700)
            (retained / "independent-verification-context.json").write_bytes(provenance._canonical_json(context) + b"\n")
            (retained / "independent-verification-context.json").chmod(0o600)

            state_generation = 4 if bad_generation else 5
            migration = {"required": False, "database_identity_sha256": None, "phase": "not-required", "outcome": None}
            if migration_required:
                # The durable shape a completed migration leaves behind: the result
                # is on the migration record, with no "migration-observed" observation.
                migration = retention._default_migration_state()
                migration.update({"required": True, "phase": "observed", "outcome": "applied", "evidence_sha256": "e" * 64, "observed_at": "2026-12-10T23:47:28.489453Z"})
                migration.update({field: "f" * 64 for field in ("candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256")})
                migration.update(migration_changes or {})
            operation = {"operation_id": operation_id, "retry_key": operation_id, "candidate_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "rollback_target": retention.LEGACY_BASELINE_ID, "expected_pointer_generation": 4, "phase": "successful-activation", "migration": migration, "execution_mode": "operational", "observations": {"candidate-health-verified": {"outcome": "healthy", "evidence": {"operation_id": operation_id, "subject_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "image_id": "sha256:image"}}}}
            binding = activation.activation_binding(operation_id=operation_id, retry_key=operation_id, candidate_release=identity_sha, preparation_metadata_sha256=metadata_sha, incumbent_release=None, previous_known_good_release=retention.LEGACY_BASELINE_ID, rollback_target=retention.LEGACY_BASELINE_ID, expected_pointer_generation=4, destination=str(prepared), execution_mode="operational", migration=migration if migration_required else None)

            allowlist = provenance.AuthorizationRevisionAllowlist(identity.producer_workflow, (identity.producer_revision,), identity.signer_workflow, (identity.signer_revision,))
            fingerprint = hashlib.sha256((root / "owner-public.der").read_bytes()).hexdigest()
            trust = provenance.AuthorizationTrustConfig(root / "owner-public.pem", "synthetic-owner-key", fingerprint, repository)
            now = datetime.now(timezone.utc).replace(microsecond=123456)
            record = provenance.prepare_owner_authorization_record(identity, authorization_id=operation_id, issued_at=now.isoformat().replace("+00:00", "Z"), expires_at=(now + timedelta(hours=24)).isoformat().replace("+00:00", "Z"), signing_key_id="synthetic-owner-key", scope="activation-forward", verification_context_sha256=activation.activation_binding_digest(binding))
            record_path = root / "activation-record.json"
            signature_path = root / "activation-record.sig"
            record_path.write_bytes(provenance._canonical_json(record))
            subprocess.run([str(config.local["openssl_executable"]), "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
            envelope = provenance.assemble_owner_authorization_envelope(record, signature_path.read_bytes(), "synthetic-owner-key")
            authorization_path = request_dir / "activation-authorization.json"
            authorization_path.write_bytes(provenance._canonical_json(envelope) + b"\n")
            authorization_path.chmod(0o600)
            journal = provenance.AuthorizationReplayJournal(journal_root, repository_root=repository, development_mode=True)
            journal.reserve(envelope, identity, allowlist, trust, operation="activation-forward", now=now)
            journal.consume(envelope, identity, allowlist, trust, operation="activation-forward", now=now)
            consumed = journal.inspect_consumed_record(operation_id, record_sha256=hashlib.sha256(provenance._canonical_json(record)).hexdigest(), retry_key=operation_id, scope="activation-forward", operation="activation-forward")
            consumption = {"operation_id": operation_id, "candidate_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "record_sha256": consumed["record_sha256"], "authorization_id": operation_id, "retry_key": operation_id, "scope": "activation-forward", "state": "consumed", "pointer_generation": 4, "observed_at": now.isoformat().replace("+00:00", "Z")}
            operation["authorization_record_sha256"] = consumed["record_sha256"]
            operation["forward_consumption"] = consumption
            operation["rollback_consumption"] = None
            operation["delivery_consumption"] = None
            operation["intent"] = {}
            operation["rollback_expected_pointer_generation"] = None
            operation["observations"]["candidate-health-verified"]["evidence"].update({"operation_id": operation_id, "subject_release": identity_sha, "preparation_metadata_sha256": metadata_sha})

            delivery_envelope = {"contract": provenance.AUTHORIZATION_CONTRACT, "version": provenance.AUTHORIZATION_CONTRACT_VERSION, "record": {"synthetic": "delivery"}, "signature": {"algorithm": "Ed25519", "key_id": "synthetic-owner-key", "value": "AA=="}}
            request = {"contract": "clashcookies.production-activation-request", "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": context["standardCi"]}, "candidate": {"identitySha256": identity_sha, "verificationContextSha256": hashlib.sha256((provenance._canonical_json(context) + b"\n")).hexdigest(), "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": metadata_sha}, "operation": {"id": operation_id, "retryKey": operation_id, "incumbentPointerGeneration": 4, "deliveryAuthorizationRecordSha256": activation.authorization_record_digest(delivery_envelope), "activationAuthorizationRecordSha256": activation.authorization_record_digest(envelope)}, "automaticMigrationBackup": None, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": str(publication), "preparedRoot": str(prepared), "repositoryRoot": str(repository), "trustedRoot": str(trusted_root), "activationJournal": str(journal_root), "authorizationPolicy": str(root / "policy.json"), "trustedRootVersion": "a" * 16, "containerName": "clashcookies-app", "network": "bridge", "hostPort": 8085, "healthPath": "/healthz"}}
            (request_dir / "request.json").write_bytes(provenance._canonical_json(request) + b"\n")
            (request_dir / "request.json").chmod(0o600)

            class Store:
                root = publication
                repository_root = repository

                def assert_host_operations_permitted(self, **kwargs):
                    return None

                def load(self):
                    return {"active_release": identity_sha, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "pointer_generation": state_generation, "activation_operations": {operation_id: operation}}

                def legacy_baseline_status(self):
                    return {"status": "missing" if bad_rollback else "preserved-verified"}

                def _authority_from_journal(self, **kwargs):
                    entry = journal.inspect_consumed_record(kwargs["authorization_id"], record_sha256=kwargs["record_sha256"], retry_key=kwargs["retry_key"], scope=kwargs["scope"], operation=kwargs["operation"])
                    return retention.RetentionStore._authority_from_replay_entry(entry, operation_id=kwargs["operation_id"], candidate_release=kwargs["candidate_release"], preparation_metadata_sha256=kwargs["preparation_metadata_sha256"], pointer_generation=kwargs["pointer_generation"], expected_scope=kwargs["scope"], expected_state=kwargs["state"], expected_record_sha256=kwargs["record_sha256"], expected_authorization_id=kwargs["authorization_id"], expected_retry_key=kwargs["retry_key"])

            store = Store()
            tx = activation.ActivationTransaction(store, prepared_root=prepared, deployment_lock_file=root / "deployment.lock", journal=journal, delivery_journal=journal, delivery_envelope=delivery_envelope, trust=trust, revision_allowlist=allowlist, authorization_allowlist_path=root / "revision-allowlist.json", trusted_root=trusted_root, trusted_root_version="a" * 16, run_metadata={"synthetic": True})
            tx.admit_prepared_material = lambda *_args, **_kwargs: SimpleNamespace(preparation_metadata_sha256=metadata_sha)
            tx._operation_binding(operation)

            class Docker:
                def container_ids(self, **_kwargs):
                    return ["container"]

            inspection_calls = []
            compatibility_calls.clear()
            class Coordinator:
                def __init__(self, transaction, _config):
                    self.docker = Docker()
                def _candidate_contract(self, *_args, **_kwargs):
                    return SimpleNamespace(image_id="sha256:image", command=["node", "dist/ClashCookies.js"])
                def _inspect_exact(self, *_args, **_kwargs):
                    inspection_calls.append(True)
                    return ({"Id": "container"}, {"container_id": "container"})
                def _assert_singleton(self, **_kwargs):
                    return None
                def _health(self, *_args, **_kwargs):
                    return {"runtime": {"runtime_identity_sha256": "wrong" if bad_runtime else identity_sha, "preparation_metadata_sha256": metadata_sha, "operation_id": operation_id, "build_sha": identity.source_sha}}
                def _assert_migration_database_compatibility(self, *_args, expected):
                    compatibility_calls.append(expected)
                    if database_drift:
                        raise lifecycle.LifecycleError("database destination or effective schema identity changed")

            environment = {"CC_RECEIVER_MODULE_ROOT": str(ROOT / "scripts"), "CC_IMMUTABLE_RUNTIME_REQUEST_ID": operation_id, "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": str(request_root), "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_RETRY_KEY": operation_id, "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": identity_sha, "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": metadata_sha, "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": identity.source_sha, "CC_IMMUTABLE_RUNTIME_APPROVED_BINDING_SHA256": activation.activation_binding_digest(binding), "CC_IMMUTABLE_RUNTIME_EXPECTED_POINTER_GENERATION": "4", "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": str(publication), "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": str(prepared), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": str(repository), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": str(trusted_root), "CC_RECEIVER_TRUSTED_ROOT": str(trusted_root), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": "a" * 16, "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": str(journal_root), "CC_RECEIVER_ACTIVATION_JOURNAL": str(journal_root), "CC_RECEIVER_AUTHORIZATION_POLICY": str(root / "policy.json"), "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE": str(root / "legacy"), "DEPLOY_LOCK_FILE": str(root / "deployment.lock"), "DEPLOY_RUNTIME_ENV_FILE": str(root / "runtime.env"), "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": "clashcookies-app", "CC_IMMUTABLE_RUNTIME_NETWORK": "bridge", "CC_IMMUTABLE_RUNTIME_HOST_PORT": "8085", "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": "/healthz"}
            if missing_auth:
                authorization_path.unlink()
            elif mismatched_auth:
                mismatched = json.loads(authorization_path.read_text(encoding="utf-8"))
                mismatched["record"]["authorization"]["authorization_id"] = "different-operation"
                authorization_path.write_bytes(provenance._canonical_json(mismatched) + b"\n")
            def transaction_factory(_mode, **_kwargs):
                if not authorization_path.exists():
                    raise RuntimeError("protected activation authorization is missing")
                loaded = json.loads(authorization_path.read_text(encoding="utf-8"))
                return tx, lifecycle.LifecycleConfig(container_name="clashcookies-app", network="bridge", host_port=8085, env_file=None, health_path="/healthz", health_provenance="application", stop_timeout_seconds=20, docker_timeout_seconds=15, health_timeout_seconds=1, poll_interval_seconds=0.01), contextlib.ExitStack(), identity_dict, loaded, store

            with patch.dict(os.environ, environment, clear=False), patch.object(wrapper, "_transaction", side_effect=transaction_factory), patch.object(lifecycle, "ImmutableRuntimeLifecycle", Coordinator):
                output = io.StringIO()
                try:
                    with contextlib.redirect_stdout(output):
                        exec(deploy_prod._VERIFY_PROBE, {"__name__": "__main__"})
                except (SystemExit, RuntimeError):
                    if missing_auth or mismatched_auth or bad_generation:
                        self.assertFalse(inspection_calls)
                    raise
            self.assertTrue(inspection_calls)
            journal.close()
            return output.getvalue()

        compatibility_calls: list[str] = []
        with TemporaryDirectory() as directory:
            self.assertIn('"status": "PASS"', run_case(Path(directory) / "success"))
            for name, kwargs in (("missing-auth", {"missing_auth": True}), ("mismatched-auth", {"mismatched_auth": True}), ("generation", {"bad_generation": True}), ("runtime", {"bad_runtime": True}), ("rollback", {"bad_rollback": True})):
                with self.subTest(case=name), TemporaryDirectory() as case_directory:
                    with self.assertRaises((SystemExit, RuntimeError)):
                        run_case(Path(case_directory), **kwargs)

        for outcome in ("applied", "already-applied", "no-op"):
            with self.subTest(outcome=outcome), TemporaryDirectory() as case_directory:
                result = json.loads(run_case(Path(case_directory), migration_required=True, migration_changes={"outcome": outcome}))
                self.assertEqual((result["status"], result["migration"]["outcome"]), ("PASS", outcome))
                self.assertEqual(compatibility_calls, ["candidate"])
        for field, value, refusal in (
            ("phase", "intent", "required migration was not durably observed"),
            ("outcome", None, "required migration outcome is not an accepted success"),
            ("outcome", "failed", "required migration outcome is not an accepted success"),
            ("outcome", "uncertain", "required migration outcome is not an accepted success"),
            ("evidence_sha256", None, "required migration evidence digest is missing or malformed"),
            ("evidence_sha256", "short", "required migration evidence digest is missing or malformed"),
            ("observed_at", None, "required migration observation timestamp is missing or malformed"),
            ("observed_at", "2026-12-10T23:47:28", "required migration observation timestamp is missing or malformed"),
        ):
            with self.subTest(field=field, value=value), TemporaryDirectory() as case_directory:
                with self.assertRaisesRegex(SystemExit, refusal):
                    run_case(Path(case_directory), migration_required=True, migration_changes={field: value})
                self.assertIn(refusal, deploy_prod._VERIFY_PROBE_REFUSALS)
        with TemporaryDirectory() as case_directory, self.assertRaisesRegex(lifecycle.LifecycleError, "schema identity changed"):
            run_case(Path(case_directory), migration_required=True, database_drift=True)

    def test_linux_final_verification_fixture_meets_the_production_request_contract(self) -> None:
        """Gate the Docker lifecycle test's request fixture on every production request check, without Docker."""
        import importlib.util
        from types import SimpleNamespace

        import durable_artifact_retention as retention
        import production_wrapper_immutable_runtime as wrapper

        spec = importlib.util.spec_from_file_location("deploy_prod_activation_integration", ROOT / "tests" / "test_durable_activation_transaction_integration.py")
        integration = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = integration
        spec.loader.exec_module(integration)

        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            identity = self._identity("request-contract")
            digest = retention.identity_digest(identity.__dict__)
            archive_validation = {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True}
            context, context_digest = provenance.independent_candidate_verification_context(integration._retained_context_with_standard_ci(identity, archive_validation, datetime.now(timezone.utc).replace(microsecond=0)), identity)
            publication = root / "publication"
            release = publication / f"release-{digest}"
            release.mkdir(parents=True)
            context_path = release / "independent-verification-context.json"
            context_path.write_bytes(provenance._canonical_json(context) + b"\n")
            context_path.chmod(0o600)
            # The same strict loader owner signing and delivery apply to this file.
            self.assertEqual(provenance.load_owner_approval_context(context_path, identity)[1], context_digest)

            receiver = {"activation_request_root": str(root / "requests"), "publication_root": str(publication), "prepared_root": str(root / "prepared"), "repository_root": str(root / "checkout"), "trusted_root": str(root / "trusted-root.jsonl"), "trusted_root_version": "a" * 16, "activation_journal": str(root / "journal"), "authorization_policy": str(root / "policy.json"), "container_name": "contract-app", "network": "contract-network", "host_port": 18081, "health_path": "/healthz"}
            config = deploy_prod.DeployConfig({"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "receiver": receiver}, root / "unused.json", ROOT)
            delivery_envelope = {"record": {"authorization": "delivery"}}
            activation_envelope = {"record": {"authorization": "activation"}}
            # Receiver paths must be POSIX; only a Windows test host needs that one check relaxed.
            host_paths = contextlib.nullcontext() if os.name == "posix" else patch.object(deploy_prod, "_remote_path", side_effect=lambda value, _label: value)
            receiver_environment = {"CC_IMMUTABLE_RUNTIME_REQUEST_ID": "contract-operation", "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": receiver["activation_request_root"], "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": identity.source_sha, "CC_RECEIVER_TRUSTED_ROOT": receiver["trusted_root"], "CC_RECEIVER_ACTIVATION_JOURNAL": receiver["activation_journal"], "CC_RECEIVER_AUTHORIZATION_POLICY": receiver["authorization_policy"]}
            with host_paths, patch.dict(os.environ, receiver_environment):
                integration._write_receiver_activation_request(config, identity=identity, identity_digest=digest, metadata_digest="d" * 64, operation_id="contract-operation", retry_key="contract-retry", binding={"expected_pointer_generation": 4}, delivery_envelope=delivery_envelope, activation_envelope=activation_envelope)
                request = wrapper._load_receiver_request("activate")
                transaction = SimpleNamespace(store=SimpleNamespace(root=publication), delivery_envelope=delivery_envelope)
                wrapper._validate_receiver_request_binding(request, transaction, dict(identity.__dict__), activation_envelope, None, require_incumbent_pointer=False)

    def test_final_verification_failure_names_the_check_without_echoing_receiver_output(self) -> None:
        def describe(stderr: str) -> str:
            return deploy_prod._safe_verification_failure(deploy_prod.CommandResult(1, "", stderr))

        self.assertEqual(describe("required migration was not durably observed\n"), "final receiver verification failed: required migration was not durably observed")
        self.assertEqual(
            describe("Traceback (most recent call last):\nimmutable_runtime_lifecycle.LifecycleError: database destination or effective schema identity changed\n"),
            "final receiver verification failed with receiver LifecycleError: database destination or effective schema identity changed",
        )
        self.assertEqual(
            describe("immutable_runtime_lifecycle.LifecycleError: runtime health is not fresh and healthy: private-secret-sentinel"),
            "final receiver verification failed with receiver LifecycleError: runtime health is not fresh and healthy (detail withheld)",
        )
        # Secrets made only of letters, spaces and hyphens look like ordinary messages.
        for detail in (
            "private-secret-sentinel",
            "sentinel",
            "correct horse battery staple sentinel",
            "database destination or effective schema identity changed private-secret-sentinel",
            "cannot read postgresql://user:sentinel@db/app",
        ):
            with self.subTest(detail=detail):
                self.assertEqual(describe(f"immutable_runtime_lifecycle.LifecycleError: {detail}"), "final receiver verification failed with receiver LifecycleError (detail withheld)")
        for stderr in ("private-secret-sentinel", "ValueError: private-secret-sentinel", "required migration was not durably observed private-secret-sentinel"):
            self.assertNotIn("sentinel", describe(stderr))
        # Every allowlisted string must still be one the receiver actually raises.
        receiver_source = "".join((ROOT / "scripts" / name).read_text(encoding="utf-8") for name in ("immutable_runtime_lifecycle.py", "production_wrapper_immutable_runtime.py"))
        for message in (*deploy_prod._RECEIVER_ERROR_MESSAGES, *deploy_prod._RECEIVER_ERROR_CATEGORIES):
            with self.subTest(message=message):
                self.assertIn(message, receiver_source)
        self.assertIn(deploy_prod.DEPLOYMENT_LOCK_CONTENTION_DIAGNOSTIC, describe("durable_activation_transaction.ActivationError: FB-027 deployment lock acquisition deadline exceeded"))

        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory))
            candidate["preparationMetadataSha256"] = "d" * 64
            candidate["binding"], candidate["bindingDigest"] = self._binding(candidate, "activate-final")
            failing = lambda *_args, **_kwargs: deploy_prod.CommandResult(1, "", "required migration was not durably observed\n")
            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), self.assertRaisesRegex(deploy_prod.DeployProdError, "required migration was not durably observed"):
                deploy_prod._verify_final(config, candidate, "activate-final", {"status": "success"}, failing)

    def test_fresh_receiver_expectation_changes_with_release_identity(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, first, _ = self._fixture(root / "first", "first")
            second = dict(first)
            second["identity"] = self._identity("second")
            second["identityDigest"] = provenance._identity_fingerprint(second["identity"])
            first_expectation = deploy_prod._fresh_receiver_expectation(first, config)
            second_expectation = deploy_prod._fresh_receiver_expectation(second, config)
            self.assertNotEqual(first_expectation["identity_sha256"] if "identity_sha256" in first_expectation else first["identityDigest"], second["identity_sha256"] if "identity_sha256" in second_expectation else second["identityDigest"])
            self.assertEqual(first_expectation["source_sha"], first["identity"].source_sha)
            self.assertEqual(second_expectation["source_sha"], second["identity"].source_sha)

    def test_final_verification_missing_evidence_cannot_pass(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory))
            candidate["preparationMetadataSha256"] = "d" * 64
            candidate["binding"], candidate["bindingDigest"] = self._binding(candidate, "activate-final")
            with patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(0, json.dumps({"status": "PASS"}), "")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "incomplete|not bound"):
                    deploy_prod._verify_final(config, candidate, "activate-final", {"status": "success"}, lambda *args, **kwargs: deploy_prod.CommandResult(0))

    def test_uncertain_dispatch_retains_receipt_and_never_redispatches(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "a" * 40
            receipt_path = Path(directory) / "dispatch.json"
            created = "2999-01-01T00:00:00Z"
            row = {"databaseId": 11, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-test"}
            metadata = {"id": 11, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": target, "status": "queued", "conclusion": None, "run_attempt": 1, "created_at": created, "display_title": "Deploy Production activate-test"}
            calls = {"dispatch": 0, "list": 0}
            def runner(command, **_kwargs):
                if len(command) > 2 and command[1:3] == ["run", "list"]:
                    calls["list"] += 1
                    return deploy_prod.CommandResult(0, json.dumps([] if calls["list"] == 1 else [row]), "")
                if len(command) > 1 and command[1:3] == ["workflow", "run"]:
                    calls["dispatch"] += 1
                    return deploy_prod.CommandResult(0, "", "")
                if len(command) > 2 and command[1:3] == ["run", "watch"]:
                    return deploy_prod.CommandResult(1, "", "")
                if len(command) > 1 and command[1] == "api":
                    return deploy_prod.CommandResult(0, json.dumps(metadata), "")
                raise AssertionError(command)
            with patch.object(deploy_prod.time, "monotonic", side_effect=[0.0, 0.0]), self.assertRaises(deploy_prod.DeployProdError):
                deploy_prod._dispatch_workflow(config, "activate-test", target, runner, receipt_path=receipt_path, sleep_fn=lambda _seconds: None)
            self.assertEqual(calls["dispatch"], 1)
            self.assertEqual(json.loads(receipt_path.read_text(encoding="utf-8"))["status"], "watch-failed")

    def test_discovered_workflow_conflict_with_preserved_dispatch_is_refused(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "a" * 40
            row = {"databaseId": 12, "headSha": target, "status": "completed", "conclusion": "success", "createdAt": "2999-01-01T00:00:00Z", "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-conflict"}
            preserved = {"requestId": "activate-conflict", "targetSha": target, "workflow": "Deploy Production", "runName": "Deploy Production activate-conflict", "runId": 11, "runAttempt": 1}

            def runner(command, **_kwargs):
                if command[1:3] == ["run", "list"]:
                    return deploy_prod.CommandResult(0, json.dumps([row]), "")
                self.fail(command)

            with self.assertRaisesRegex(deploy_prod.DeployProdError, "conflicts with preserved dispatch"):
                deploy_prod._dispatch_workflow(config, "activate-conflict", target, runner, allow_dispatch=False, preserved_dispatch=preserved)

    def _flow(self, directory: str, nonce: str, *, answers=None, migration_required: bool = False, binding_migration_required: bool | None = None, dispatch_error: bool = False, verification_error: bool = False, expectation_error: Exception | None = None, automatic: bool = False, resolve=None):
        """Run the real orchestration with disposable receiver effects."""
        config, candidate, _ = self._fixture(Path(directory), nonce)
        identity = candidate["identity"]
        delivery = deploy_prod.sender.DeliveryResult("published", f"/srv/clashcookies/publication/release-{candidate['identityDigest']}", candidate["identityDigest"], identity.artifact_service_zip_sha256, identity.artifact_service_zip_bytes, identity.archive_sha256, identity.archive_bytes, True, True)
        prep_payload = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": candidate["identityDigest"]}}
        effects: list[str] = []
        prompts: list[str] = []

        def runner(command, **kwargs):
            if len(command) >= 3 and command[1:3] == ["pkeyutl", "-sign"]:
                return deploy_prod._run(command, **kwargs)
            if any("immutable_runtime_preparation.py" in item for item in command):
                return deploy_prod.CommandResult(0, json.dumps(prep_payload), "")
            if any("metadataSha256" in item for item in command):
                return deploy_prod.CommandResult(0, json.dumps({"metadataSha256": "d" * 64, "bytes": 321}), "")
            raise AssertionError(command)

        def answer(prompt: str) -> str:
            prompts.append(prompt)
            return (answers or ["y"] * 3)[len(prompts) - 1]

        def effect(name: str, value):
            def apply(*_args, **_kwargs):
                effects.append(name)
                return value
            return apply

        def binding_probe(_config, _candidate, operation_id, _retry_key, _runner):
            binding, _digest = self._binding(candidate, operation_id)
            if migration_required or binding_migration_required is True:
                binding["migration"] = {**binding["migration"], "required": True, "phase": "pending", "candidate_inventory_sha256": self.candidate_migrations["inventorySha256"], "candidate_schema_sha256": self.candidate_migrations["schemaSha256"], "database_identity_sha256": "c" * 64}
            elif binding_migration_required is False:
                binding["migration"] = {**binding["migration"], "required": False, "phase": "not-required", "candidate_inventory_sha256": self.candidate_migrations["inventorySha256"], "candidate_schema_sha256": self.candidate_migrations["schemaSha256"]}
            return {"binding": binding, "bindingDigest": activation.activation_binding_digest(binding), "databaseIdentitySha256": "c" * 64, "databaseObservationSha256": "d" * 64}

        def dispatch(*_args, **_kwargs):
            effects.append("dispatch")
            if dispatch_error:
                raise deploy_prod.DeployProdError("workflow watch failed", deploy_prod.EXIT_RECONCILIATION)
            return {"status": "success", "runId": 123, "runAttempt": 1}

        def verify(*_args, **_kwargs):
            if verification_error:
                raise deploy_prod.DeployProdError("durable pointer commit does not match", deploy_prod.EXIT_RECONCILIATION)
            return {"status": "PASS"}

        def run():
            stderr = io.StringIO()
            code, failure = None, None
            resolved = lambda *_args, on_target=None: resolve(candidate, on_target) if resolve else candidate
            with patch.object(deploy_prod, "resolve_candidate", side_effect=resolved), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value=dict(PASSING_POLICY)), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=expectation_error or effect("expectations", {"expected_identity": "/srv/e.json", "offline_expectation": "/srv/o.json"})), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", side_effect=effect("delivery", delivery)), patch.object(deploy_prod, "_probe_binding", side_effect=binding_probe), patch.object(deploy_prod, "_publish_request", side_effect=effect("request", None)), patch.object(deploy_prod, "_dispatch_workflow", side_effect=dispatch), patch.object(deploy_prod, "_verify_final", side_effect=verify), contextlib.redirect_stderr(stderr):
                try:
                    sha = candidate["targetSha"]
                    with patch.object(deploy_prod, "_prepare_automatic_custody"), patch.object(deploy_prod, "_checkout_head_sha", return_value=sha), patch.object(deploy_prod, "_git_origin_main_sha", return_value=sha):
                        code = deploy_prod.deploy(config, runner=runner, input_fn=answer, promoted_sha=sha if automatic else None)
                except deploy_prod.DeployProdError as error:
                    failure = error
            return code, failure, stderr.getvalue()

        def manifests():
            return [json.loads(path.read_text(encoding="utf-8")) for path in sorted(config.custody_path("workspace").glob("activate-*/orchestration.json"))]

        return config, run, effects, prompts, manifests

    def _automatic_flow(self, directory: str, nonce: str, **kwargs):
        config, run, effects, prompts, manifests = self._flow(directory, nonce, automatic=True, answers=[], **kwargs)
        config.receiver.update({"database_headroom_bytes": 1024, "host_headroom_bytes": 1024})
        return config, run, effects, prompts, manifests

    def test_automatic_release_never_prompts_and_frees_the_receiver_marker(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"), patch.object(deploy_prod, "_run_migration_backup") as migration_backup:
            _config, run, effects, prompts, manifests = self._automatic_flow(directory, "auto")
            code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual(prompts, [])
            self.assertEqual(effects, ["expectations", "delivery", "request", "dispatch"])
            self.assertEqual(self.slot, [])
            self.assertEqual(manifests()[0]["releaseConfirmation"]["status"], "AUTOMATIC_GATES_PASSED")
            self.assertEqual(manifests()[0]["invocationAuthorization"]["source"], "approved-main-promotion")
            migration_backup.assert_not_called()

    def test_automatic_gate_failures_change_nothing_on_the_receiver(self) -> None:
        refusal = deploy_prod.DeployProdError("synthetic gate refusal", deploy_prod.EXIT_AUTHORIZATION)
        added = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_added"]}
        for case in ("headroom", "admission", "backup", "dev-validation", "superseded-failure", "occupied", "unsupported-migration"):
            with self.subTest(case=case), TemporaryDirectory() as directory:
                self.slot[:] = ["activate-held"] if case == "occupied" else []
                self.candidate_migrations = ({**added, "unsupportedAutomaticMigrations": ["20261201000000_added"]} if case == "unsupported-migration" else added) if case in {"migration", "unsupported-migration"} else {"inventorySha256": "b" * 64, "schemaSha256": "b" * 64, "migrationNames": ["20260101000000_base"]}
                validation = {**VALIDATION, "devPushRuns": {"Standard CI": "not-observed" if case == "dev-validation" else "success"}}
                if case == "superseded-failure":
                    validation["supersededFailures"] = [{"workflow": "ci.yml", "runId": 7, "sha": "e" * 40}]
                with patch.object(deploy_prod, "_assert_release_current", return_value=validation), patch.object(deploy_prod, "_assert_host_admission", side_effect=refusal if case == "admission" else None), patch.object(deploy_prod, "_assert_backup_current", side_effect=refusal if case == "backup" else None, return_value={}):
                    config, run, effects, prompts, manifests = self._automatic_flow(directory, case)
                    if case == "headroom":
                        config.receiver["host_headroom_bytes"] = 0
                    _code, failure, _stderr = run()
                self.assertIsNotNone(failure)
                self.assertEqual((effects, prompts), ([], []))
                self.assertEqual([item["mutationStarted"] for item in manifests()], [False])
                self.assertEqual(self.slot, ["activate-held"] if case == "occupied" else [])

    def test_automatic_migration_runs_exact_backup_and_binds_receipt_before_activation(self) -> None:
        now = datetime.now(timezone.utc).replace(microsecond=0)
        created = now - timedelta(seconds=30)
        completed = now - timedelta(seconds=10)
        stamp = lambda value: value.isoformat().replace("+00:00", "Z")
        backup_id = created.strftime("%Y%m%dT%H%M%S") + f"{created.microsecond // 1000:03d}Z-fixture"
        backup = {"startedAt": stamp(created), "finishedAt": stamp(completed), "verifiedAt": stamp(now), "receiptId": "a" * 32, "backupId": backup_id, "invocationId": "b" * 32, "backupSha256": "d" * 64, "databaseObservationSha256": "d" * 64, "bytes": "13", "dailyObjectKey": f"clashcookies-prod/daily/{created:%Y/%m/%d}/clashcookies-prod-{backup_id}.dump.age", "targetSha": "e" * 40, "operationId": "activate-fixture"}
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_run_migration_backup", return_value=backup) as migration_backup:
            self.candidate_migrations = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_added"]}
            _config, run, effects, prompts, manifests = self._automatic_flow(directory, "auto-migration", migration_required=True)
            code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual(prompts, [])
            self.assertEqual(effects, ["expectations", "delivery", "request", "dispatch"])
            migration_backup.assert_called_once()
            args = migration_backup.call_args.kwargs
            self.assertEqual(args["database_observation_sha256"], "d" * 64)
            self.assertEqual(manifests()[0]["releaseConfirmation"]["status"], "AUTOMATIC_MIGRATION_BACKUP_VERIFIED")
            binding = json.loads(next(Path(directory).glob("workspace/activate-*/activation-binding.json")).read_text(encoding="utf-8"))
            self.assertEqual(binding["automaticMigrationBackup"]["receipt_id"], "a" * 32)
            self.assertEqual(binding["automaticMigrationBackup"]["candidate_inventory_sha256"], "c" * 64)
            self.assertEqual(binding["automaticMigrationBackup"]["database_identity_sha256"], "c" * 64)
            self.assertEqual(binding["automaticMigrationBackup"]["database_observation_sha256"], "d" * 64)
            self.assertEqual(binding["automaticMigrationBackup"]["invocation_id"], "b" * 32)

    def test_destructive_migration_evidence_remains_manual_exception(self) -> None:
        incumbent = {"inventorySha256": "b" * 64, "schemaSha256": "b" * 64, "migrationNames": ["20260101000000_base"]}
        summary = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_remove"], "unsupportedAutomaticMigrations": ["20261201000000_remove"]}
        with patch.object(deploy_prod, "_candidate_migration_summary", return_value=summary):
            expectation = deploy_prod._migration_expectation({"fixture": True}, incumbent)
        self.assertEqual(expectation["unsupportedAutomaticMigrations"], ["20261201000000_remove"])

    def test_manual_release_can_confirm_unsupported_exceptional_migration(self) -> None:
        with TemporaryDirectory() as directory:
            self.candidate_migrations = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_remove"], "unsupportedAutomaticMigrations": ["20261201000000_remove"]}
            _config, run, effects, prompts, manifests = self._flow(directory, "manual-exception", migration_required=True)
            code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual(len(prompts), 1)
            self.assertIn("DATABASE MIGRATION: 20261201000000_remove", prompts[0])
            self.assertIn("exceptional owner-operated migration decision", prompts[0])
            self.assertIn("dispatch", effects)

    def test_automatic_gates_fail_before_authorization_signing(self) -> None:
        refusal = deploy_prod.DeployProdError("synthetic under-marker automatic gate refusal", deploy_prod.EXIT_AUTHORIZATION)
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"):
            _config, run, effects, prompts, manifests = self._automatic_flow(directory, "automatic-gate-before-sign")

            def fail_automatic_gate(*_args, **_kwargs):
                self.assertEqual(len(self.slot), 1, "automatic gate must run under the owned marker")
                self.assertEqual(self.history, set(), "automatic gate must precede release history")
                self.assertEqual(effects, [])
                raise refusal

            with patch.object(deploy_prod, "_automatic_gates", side_effect=fail_automatic_gate), patch.object(deploy_prod, "_prepare_authorization", wraps=deploy_prod._prepare_authorization) as sign:
                _code, failure, stderr = run()
            self.assertIsNotNone(failure)
            self.assertIn("synthetic under-marker automatic gate refusal", str(failure))
            sign.assert_not_called()
            self.assertEqual(len(self.claim_calls), 1)
            self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))
            self.assertEqual(manifests()[0]["phase"], "declined")
            self.assertFalse(manifests()[0]["mutationStarted"])
            self.assertIn("pre-mutation receiver marker cleanup confirmed", stderr)

    def test_delivery_input_custody_failure_precedes_history_and_cleans_marker(self) -> None:
        real_validate = deploy_prod._validate_local_delivery_inputs
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"):
            config, run, effects, prompts, manifests = self._automatic_flow(directory, "input-custody-before-history")
            allowlist_path = config.operator_path("allowlist")
            allowlist_before = allowlist_path.read_bytes()

            def refuse_envelope(candidate, repository_root, authorization_envelope=None):
                if authorization_envelope is None:
                    return real_validate(candidate, repository_root)
                self.assertEqual(len(self.slot), 1, "full custody validation must run under the owned marker")
                self.assertEqual(self.history, set(), "local custody validation must precede release history")
                deploy_prod._fail("trusted delivery sender rejected local input (reason_code=sender.authorization_envelope_rejected)", deploy_prod.EXIT_RECONCILIATION)

            with patch.object(deploy_prod, "_validate_local_delivery_inputs", side_effect=refuse_envelope):
                _code, failure, stderr = run()
            self.assertIsNotNone(failure)
            self.assertIn("sender.authorization_envelope_rejected", str(failure))
            self.assertEqual(len(self.claim_calls), 1)
            self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))
            self.assertEqual(allowlist_path.read_bytes(), allowlist_before)
            self.assertEqual(manifests()[0]["phase"], "declined")
            self.assertFalse(manifests()[0]["mutationStarted"])
            self.assertNotIn("deliveryAuthorization", manifests()[0])
            self.assertIn("pre-mutation receiver marker cleanup confirmed", stderr)

    def test_backup_gate_completes_before_claim_and_revalidates_under_ownership(self) -> None:
        with TemporaryDirectory() as directory:
            config, run, effects, _prompts, _manifests = self._automatic_flow(directory, "backup-order")
            evidence = {"startedAt": "2026-12-17T01:00:00Z", "finishedAt": "2026-12-17T01:01:00Z"}
            observed: list[str] = []

            def verify_before_lock(_config, _runner):
                self.assertEqual(self.slot, [])
                self.assertEqual(self.history, set())
                observed.append("verified-status-and-b2-before-marker")
                return evidence

            def verify_under_lock(_config, actual, _runner):
                self.assertEqual(actual, evidence)
                self.assertEqual(len(self.slot), 1)
                self.assertEqual(self.history, set())
                self.assertEqual(effects, [])
                observed.append("same-receiver-run-revalidated-under-marker")

            with patch.object(deploy_prod, "_assert_backup_current", side_effect=verify_before_lock), patch.object(deploy_prod, "_revalidate_backup_under_ownership", side_effect=verify_under_lock), patch.object(deploy_prod, "_assert_host_admission"):
                _code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(observed, ["verified-status-and-b2-before-marker", "same-receiver-run-revalidated-under-marker"])

    def test_persistent_pre_lock_backup_failure_never_claims_marker(self) -> None:
        refusal = deploy_prod.DeployProdError("production backup unit inspection failed", deploy_prod.EXIT_RECONCILIATION)
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_backup_current", side_effect=refusal):
            _config, run, effects, prompts, _manifests = self._automatic_flow(directory, "persistent-backup-timeout")
            _code, failure, _stderr = run()
        self.assertIsNotNone(failure)
        self.assertIn("production backup unit inspection", str(failure))
        self.assertEqual(self.claim_calls, [])
        self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))

    def test_invalid_backup_evidence_blocks_before_marker_claim(self) -> None:
        refusal = deploy_prod.DeployProdError("no verified off-host object matches the production backup run: stale_object", deploy_prod.EXIT_AUTHORIZATION)
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_backup_current", side_effect=refusal):
            _config, run, effects, prompts, _manifests = self._automatic_flow(directory, "invalid-backup-object")
            _code, failure, _stderr = run()
        self.assertIsNotNone(failure)
        self.assertIn("no verified off-host object", str(failure))
        self.assertEqual(self.claim_calls, [])
        self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))

    def test_backup_revalidation_failure_under_marker_blocks_mutation_and_confirms_cleanup(self) -> None:
        evidence = {"startedAt": "2026-12-17T01:00:00Z", "finishedAt": "2026-12-17T01:01:00Z"}
        refusal = deploy_prod.DeployProdError("backup status SSH subprocess timed out; remote command completion is unknown", deploy_prod.EXIT_RECONCILIATION)
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_backup_current", return_value=evidence), patch.object(deploy_prod, "_revalidate_backup_under_ownership", side_effect=refusal), patch.object(deploy_prod, "_assert_host_admission"):
            _config, run, effects, prompts, _manifests = self._automatic_flow(directory, "backup-read-under-lock")
            _code, failure, stderr = run()
        self.assertIsNotNone(failure)
        self.assertIn("backup status SSH subprocess timed out", str(failure))
        self.assertIn("pre-mutation receiver marker cleanup confirmed", stderr)
        self.assertEqual(len(self.claim_calls), 1)
        self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))

    def test_uncertain_release_keeps_the_marker_and_blocks_a_fresh_runner(self) -> None:
        with TemporaryDirectory() as directory, TemporaryDirectory() as fresh, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"):
            _config, run, _effects, _prompts, _manifests = self._automatic_flow(directory, "uncertain", dispatch_error=True)
            _code, failure, _stderr = run()
            self.assertEqual(failure.code, deploy_prod.EXIT_RECONCILIATION)
            held = list(self.slot)
            self.assertEqual(len(held), 1)
            # A new runner and the manual launcher have no local history of it.
            for automatic in (True, False):
                (Path(fresh) / str(automatic)).mkdir()
                _config, run, effects, _prompts, _manifests = self._flow(str(Path(fresh) / str(automatic)), f"next-{automatic}", automatic=automatic)
                _config.receiver.update({"database_headroom_bytes": 1, "host_headroom_bytes": 1})
                _code, failure, _stderr = run()
                self.assertIsNotNone(failure)
                self.assertEqual(effects, [])
                self.assertEqual(self.slot, held)

    def test_mutated_sha_stays_refused_after_the_marker_is_cleared(self) -> None:
        for first, second in ((False, True), (True, False)):
            with self.subTest(first_automatic=first), TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"):
                self.slot.clear()
                self.history.clear()

                def attempt(name: str, nonce: str, automatic: bool, **kwargs):
                    root = Path(directory) / name
                    root.mkdir()
                    config, run, effects, _prompts, _manifests = self._flow(str(root), nonce, automatic=automatic, **kwargs)
                    config.receiver.update({"database_headroom_bytes": 1, "host_headroom_bytes": 1})
                    return run()[1], effects

                failure, _effects = attempt("first", "mutated", first, dispatch_error=True)
                self.assertIsNotNone(failure)
                self.slot.clear()  # reconciled and cleared by the owner
                failure, effects = attempt("same", "mutated", second)
                self.assertIn("not retryable", str(failure))
                self.assertEqual((effects, self.slot), ([], []))
                failure, effects = attempt("different", "fresh-revision", second)
                self.assertIsNone(failure)
                self.assertIn("dispatch", effects)

    def test_automatic_release_refuses_a_superseded_promotion(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            sha, newer = "a" * 40, "b" * 40
            for head, main_sha, promoted, message in ((sha, newer, sha, "superseded"), (newer, sha, sha, "checked-out revision"), (sha, sha, "", "GITHUB_SHA")):
                with self.subTest(message=message), patch.object(deploy_prod, "_checkout_head_sha", return_value=head), patch.object(deploy_prod, "_git_origin_main_sha", return_value=main_sha), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    deploy_prod._assert_promoted_revision(config, promoted, deploy_prod._run)

    def test_release_is_revalidated_after_taking_ownership(self) -> None:
        refusal = deploy_prod.DeployProdError("origin/main moved after this release was selected", deploy_prod.EXIT_BLOCKED)
        for case in ("moved-main", "incumbent"):
            for automatic in (False, True):
                with self.subTest(case=case, automatic=automatic), TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_host_admission") as admission, patch.object(deploy_prod, "_assert_backup_current", return_value={}):
                    config, run, effects, _prompts, manifests = self._flow(directory, "stale", automatic=automatic)
                    config.receiver.update({"database_headroom_bytes": 1, "host_headroom_bytes": 1})

                    def release(*_args):
                        if case == "moved-main" and self.slot:
                            raise refusal
                        return dict(VALIDATION)

                    def incumbent(*_args):
                        value = {**self.incumbent, "release": "f" * 64} if case == "incumbent" and self.slot else self.incumbent
                        return {"status": "PASS", "checks": [], "incumbent": value}

                    with patch.object(deploy_prod, "_assert_release_current", side_effect=release), patch.object(deploy_prod, "_inspect_incumbent", side_effect=incumbent):
                        _code, failure, _stderr = run()
                    self.assertIsNotNone(failure)
                    self.assertEqual((effects, self.slot, self.history), ([], [], set()))
                    self.assertEqual([item["mutationStarted"] for item in manifests()], [False])
                    admission.assert_not_called()

    def test_backup_gate_requires_a_recent_successful_run_and_its_off_host_object(self) -> None:
        timer = "ActiveState=active\nUnitFileState=enabled\n"
        service = "ActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainStartTimestamp=Sun 2026-12-13 02:18:17 UTC\nExecMainExitTimestamp=Sun 2026-12-13 02:18:35 UTC\n"
        now = datetime(2026, 12, 13, 9, 0, tzinfo=timezone.utc)
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            commands: list[list[str]] = []

            def check(units: str, *, monitor_code: int = 0, when: datetime = now):
                def runner(command, **_kwargs):
                    if "backup-freshness-monitor.js" in " ".join(map(str, command)):
                        commands.append(list(command))
                        return deploy_prod.CommandResult(monitor_code, "", "[backup-freshness] failure code=stale_object\n" if monitor_code else "")
                    return deploy_prod.CommandResult(0, units, "")
                with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                    return deploy_prod._assert_backup_current(config, runner, now=when)

            self.assertEqual(check(f"{timer}---\n{service}"), {"startedAt": "2026-12-13T02:18:17Z", "finishedAt": "2026-12-13T02:18:35Z"})
            self.assertEqual(commands[-1][-3:], ["--captured-between", "2026-12-13T02:18:17Z", "2026-12-13T02:18:35Z"])
            for units, kwargs in (
                (f"{timer.replace('enabled', 'disabled')}---\n{service}", {}),
                (f"{timer}---\n{service.replace('Result=success', 'Result=exit-code')}", {}),
                (f"{timer}---\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainStartTimestamp=\nExecMainExitTimestamp=\n", {}),
                (f"{timer}---\n{service}", {"when": now + timedelta(days=2)}),
                (f"{timer}---\n{service}", {"monitor_code": 1}),
            ):
                with self.subTest(units=units, kwargs=kwargs), self.assertRaises(deploy_prod.DeployProdError):
                    check(units, **kwargs)

    def _backup_success_receipt(self, *, receipt_id: str, database_identity: str = "c" * 64, age_seconds: int = 10) -> dict:
        completed = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(seconds=age_seconds)
        created = completed - timedelta(seconds=20)
        backup_id = created.strftime("%Y%m%dT%H%M%S") + f"{created.microsecond // 1000:03d}Z-fixture"
        iso = lambda value: value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return {"contract": "clashcookies.backup-success-receipt", "version": 1, "receiptId": receipt_id, "completedAt": iso(completed), "invocationId": "f" * 32, "backupId": backup_id, "createdAt": iso(created), "bytes": 13, "sha256": "d" * 64, "databaseIdentitySha256": database_identity, "objects": [{"key": f"clashcookies-prod/daily/{created:%Y/%m/%d}/clashcookies-prod-{backup_id}.dump.age", "retentionClass": "daily", "bytes": 13, "sha256": "d" * 64}]}

    def test_migration_backup_receipt_is_fresh_changed_and_bound_to_exact_protected_object(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            old = self._backup_success_receipt(receipt_id="a" * 32, age_seconds=deploy_prod.BACKUP_MAX_AGE_SECONDS + 60)
            new = self._backup_success_receipt(receipt_id="b" * 32, age_seconds=10)
            starts, monitor_args, receipt_commands = [], [], []
            receipt_reads = 0
            def runner(command, **_kwargs):
                nonlocal receipt_reads
                joined = " ".join(map(str, command))
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    receipt_commands.append(joined)
                    receipt_reads += 1
                    return deploy_prod.CommandResult(0, json.dumps(old if receipt_reads == 1 else new), "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    starts.append(command)
                    return deploy_prod.CommandResult(0, "", "")
                if "backup-freshness-monitor.js" in joined:
                    monitor_args.append(command)
                    return deploy_prod.CommandResult(0, f"[backup-freshness] success date=2026-12-20 backupId={new['backupId']} bytes=13 sha256={'d' * 64} databaseIdentitySha256={'c' * 64} objects=1\n", "")
                self.fail(joined)
            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                evidence = deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-fixture", database_observation_sha256="c" * 64, runner=runner)
            self.assertEqual(len(starts), 1)
            self.assertEqual(receipt_reads, 2)
            self.assertIn("info.st_size > 4096", receipt_commands[0])
            self.assertIn("remaining = 4097", receipt_commands[0])
            self.assertIn("except FileNotFoundError", receipt_commands[0])
            self.assertEqual(monitor_args[0][-5:], ["--captured-between", new["createdAt"], new["completedAt"], "c" * 64, new["backupId"]])
            self.assertEqual(evidence["receiptId"], new["receiptId"])
            self.assertEqual(evidence["databaseObservationSha256"], "c" * 64)

    def test_backup_success_receipt_rejects_corrupt_oversized_and_access_failure_before_start(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            for raw in ("{}", json.dumps({"payload": "x" * 5000})):
                starts = []
                def runner(command, **_kwargs):
                    if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in " ".join(map(str, command)) and "python3 -c" in " ".join(map(str, command)):
                        return deploy_prod.CommandResult(0, raw, "")
                    starts.append(command)
                    return deploy_prod.CommandResult(0, "", "")
                with self.subTest(receipt=raw[:20]), self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-fixture", database_observation_sha256="c" * 64, runner=runner)
                self.assertEqual(starts, [])
            starts = []
            def missing_runner(command, **_kwargs):
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in " ".join(map(str, command)) and "python3 -c" in " ".join(map(str, command)):
                    return deploy_prod.CommandResult(1, "", "")
                starts.append(command)
                return deploy_prod.CommandResult(0, "", "")
            with self.assertRaises(deploy_prod.DeployProdError):
                deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-fixture", database_observation_sha256="c" * 64, runner=missing_runner)
            self.assertEqual(starts, [])

    def test_migration_backup_bootstraps_only_from_definitive_receipt_absence(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            new = self._backup_success_receipt(receipt_id="b" * 32, age_seconds=10)
            reads, starts = 0, []
            def runner(command, **_kwargs):
                nonlocal reads
                joined = " ".join(map(str, command))
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    reads += 1
                    if reads == 1:
                        return deploy_prod.CommandResult(0, deploy_prod.BACKUP_SUCCESS_RECEIPT_ABSENT + "\n", "")
                    return deploy_prod.CommandResult(0, json.dumps(new), "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    starts.append(command)
                    return deploy_prod.CommandResult(0, "", "")
                if "backup-freshness-monitor.js" in joined:
                    return deploy_prod.CommandResult(0, f"[backup-freshness] success date=2026-12-20 backupId={new['backupId']} bytes=13 sha256={'d' * 64} databaseIdentitySha256={'c' * 64} objects=1\n", "")
                self.fail(joined)
            result = deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-bootstrap", database_observation_sha256="c" * 64, runner=runner)
            self.assertEqual(len(starts), 1)
            self.assertEqual(reads, 2)
            self.assertEqual(result["receiptId"], new["receiptId"])

    def test_migration_backup_rejects_old_receiver_without_post_start_receipt(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            previous = self._backup_success_receipt(receipt_id="a" * 32, age_seconds=40)
            reads = 0
            def runner(command, **_kwargs):
                nonlocal reads
                joined = " ".join(map(str, command))
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    reads += 1
                    return deploy_prod.CommandResult(0, json.dumps(previous) if reads == 1 else deploy_prod.BACKUP_SUCCESS_RECEIPT_ABSENT + "\n", "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    return deploy_prod.CommandResult(0, "", "")
                self.fail(joined)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "missing after the fixed backup start"):
                deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-old-receiver", database_observation_sha256="c" * 64, runner=runner)

    def test_migration_backup_rejects_timestamp_regression_after_start(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            previous = self._backup_success_receipt(receipt_id="a" * 32, age_seconds=10)
            regressed = self._backup_success_receipt(receipt_id="b" * 32, age_seconds=20)
            reads = 0
            def runner(command, **_kwargs):
                nonlocal reads
                joined = " ".join(map(str, command))
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    reads += 1
                    return deploy_prod.CommandResult(0, json.dumps(previous if reads == 1 else regressed), "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    return deploy_prod.CommandResult(0, "", "")
                self.fail(joined)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "timestamps did not advance"):
                deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-regressed", database_observation_sha256="c" * 64, runner=runner)

    def test_migration_backup_refuses_mismatched_receipt_database_without_retrigger(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            old = self._backup_success_receipt(receipt_id="a" * 32, age_seconds=40)
            new = self._backup_success_receipt(receipt_id="b" * 32, database_identity="0" * 64)
            starts = []
            reads = 0
            def runner(command, **_kwargs):
                nonlocal reads
                joined = " ".join(map(str, command))
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    reads += 1
                    return deploy_prod.CommandResult(0, json.dumps(old if reads == 1 else new), "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    starts.append(command)
                    return deploy_prod.CommandResult(0, "", "")
                self.fail(joined)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "database identity"):
                deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-fixture", database_observation_sha256="c" * 64, runner=runner)
            self.assertEqual(len(starts), 1)

    def test_migration_backup_start_timeout_is_not_replayed(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            previous = self._backup_success_receipt(receipt_id="a" * 32, age_seconds=40)
            calls = []
            def runner(command, **_kwargs):
                joined = " ".join(map(str, command))
                calls.append(joined)
                if deploy_prod.BACKUP_SUCCESS_RECEIPT_PATH in joined and "python3 -c" in joined:
                    return deploy_prod.CommandResult(0, json.dumps(previous), "")
                if "sudo -n /usr/bin/systemctl start clashcookies-backup.service" in joined:
                    return deploy_prod.CommandResult(255, "", "remote command timed out; completion unknown", 960)
                self.fail(joined)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "completion is unknown|timed out"):
                deploy_prod._run_migration_backup(config, target_sha="e" * 40, operation_id="activate-fixture", database_observation_sha256="c" * 64, runner=runner)
            self.assertEqual(sum("sudo -n /usr/bin/systemctl start" in item for item in calls), 1)

    def test_read_only_ssh_retry_recovers_refusal_and_never_retries_other_failures(self) -> None:
        timer = "ActiveState=active\nUnitFileState=enabled\n"
        service = "ActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainStartTimestamp=Sun 2026-12-13 02:18:17 UTC\nExecMainExitTimestamp=Sun 2026-12-13 02:18:35 UTC\n"
        now = datetime(2026, 12, 13, 9, 0, tzinfo=timezone.utc)
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            status_attempts = 0
            monitor_attempts = 0
            errors = io.StringIO()

            def runner(command, **_kwargs):
                nonlocal status_attempts, monitor_attempts
                if "systemctl show clashcookies-backup" in " ".join(map(str, command)):
                    status_attempts += 1
                    if status_attempts == 1:
                        return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                    return deploy_prod.CommandResult(0, f"{timer}---\n{service}", "")
                monitor_attempts += 1
                return deploy_prod.CommandResult(0, "", "")

            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), contextlib.redirect_stderr(errors):
                evidence = deploy_prod._assert_backup_current(config, runner, now=now)
            self.assertEqual(evidence, {"startedAt": "2026-12-13T02:18:17Z", "finishedAt": "2026-12-13T02:18:35Z"})
            self.assertEqual((status_attempts, monitor_attempts), (2, 1))
            self.assertIn("retrying read-only probe after 1s", errors.getvalue())
            self.assertNotIn("private-host", errors.getvalue())

            for failure, expected_attempts in (
                (deploy_prod.CommandResult(255, "", "Host key verification failed"), 1),
                (deploy_prod.CommandResult(255, "", "Permission denied (publickey)"), 1),
                (deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection established; remote failed"), 1),
                (deploy_prod.CommandResult(1, "resource_admission=denied reason=insufficient_memory", "remote denied"), 1),
                (deploy_prod.CommandResult(1, "", "command timed out after 60 seconds", 60), 1),
                (deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Operation timed out"), 3),
            ):
                attempts = 0

                def failing_runner(command, **_kwargs):
                    nonlocal attempts
                    attempts += 1
                    return failure

                with self.subTest(failure=failure), patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod._read_backup_unit_status(config, failing_runner, now=now)
                self.assertEqual(attempts, expected_attempts)

            malformed_attempts = 0
            def malformed_runner(command, **_kwargs):
                nonlocal malformed_attempts
                malformed_attempts += 1
                return deploy_prod.CommandResult(0, "malformed backup snapshot", "")
            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), self.assertRaisesRegex(deploy_prod.DeployProdError, "evidence is malformed"):
                deploy_prod._read_backup_unit_status(config, malformed_runner, now=now)
            self.assertEqual(malformed_attempts, 1)

            attempts = 0
            def exhausted_runner(command, **_kwargs):
                nonlocal attempts
                attempts += 1
                return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), self.assertRaisesRegex(deploy_prod.DeployProdError, "refused or timed out before authentication"):
                deploy_prod._read_backup_unit_status(config, exhausted_runner, now=now)
            self.assertEqual(attempts, 3)

    def test_read_only_ssh_connect_timeout_cap_preserves_mutation_transport_defaults(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            config.local["ssh_connect_timeout_seconds"] = 60
            config.local["ssh_identity"] = str(Path(directory) / "identity")
            config.local["known_hosts"] = str(Path(directory) / "known_hosts")
            normal = deploy_prod._ssh_args(config)
            bounded = deploy_prod._ssh_args(config, connect_timeout_seconds=deploy_prod.READ_ONLY_SSH_CONNECT_TIMEOUT_SECONDS)
            self.assertIn("ConnectTimeout=60", normal)
            self.assertIn("ConnectTimeout=10", bounded)

    def test_runner_local_transport_opts_in_only_shared_linux_path(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            config.local["ssh_identity"] = str(Path(directory) / "identity")
            config.local["known_hosts"] = str(Path(directory) / "known_hosts")
            legacy = deploy_prod._ssh_args(config)
            self.assertIn("ProxyCommand=none", legacy)
            self.assertNotIn("ControlPath", legacy)
            self.assertNotIn("IdentityAgent=none", legacy)

            socket_path = "/tmp/cc-ssh-private/c"
            config.transport["ssh_control_path"] = socket_path
            shared = deploy_prod._ssh_args(config)
            for option in (f"ControlPath={socket_path}", "ControlPersist=no", "ProxyCommand=/bin/false", "IdentityAgent=none", "IdentitiesOnly=yes", "ForwardAgent=no", "StrictHostKeyChecking=yes"):
                self.assertIn(option, shared)
            scp = deploy_prod._ssh_args(config, scp=True)
            self.assertIn(f"ControlPath={socket_path}", scp)
            self.assertIn("ProxyCommand=/bin/false", scp)
            master = deploy_prod._ssh_args(config, master=True)
            self.assertNotIn("ControlMaster=yes", master)
            self.assertNotIn("ControlMaster=ask", master)
            self.assertIn("-M", master)
            self.assertEqual(master.count("-M"), 1)
            self.assertIn("-N", master)
            ssh = shutil.which(master[0])
            self.assertIsNotNone(ssh, "OpenSSH is required to verify effective master mode")
            effective = subprocess.run(
                [ssh, "-G", *master[1:]], check=True, capture_output=True, text=True, timeout=10,
            ).stdout.lower().splitlines()
            self.assertRegex("\n".join(effective), r"(?m)^controlmaster (?:yes|true)$")
            self.assertIn("batchmode yes", effective)
            self.assertRegex("\n".join(effective), r"(?m)^requesttty (?:no|false)$")
            check = deploy_prod._ssh_args(config, control_action="check")
            self.assertIn("-O", check)
            self.assertIn("check", check)

    def test_read_only_ssh_retry_deadline_is_separate_from_remote_execution_timeout(self) -> None:
        now = [0.0]
        execution_timeouts: list[int] = []

        def run(_command, *, timeout, **_kwargs):
            execution_timeouts.append(timeout)
            now[0] += 10.0
            return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection timed out")

        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_workflow_parity_pins", return_value={"wrapper_sha256": "a" * 64}), patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            with self.assertRaises(deploy_prod.DeployProdError):
                deploy_prod._assert_host_admission(
                    config,
                    {"targetSha": "a" * 40},
                    run,
                    clock=lambda: now[0],
                    sleep_fn=lambda delay: now.__setitem__(0, now[0] + delay),
                )
        self.assertEqual(execution_timeouts, [120, 120, 120])
        self.assertLessEqual(now[0], deploy_prod.READ_ONLY_SSH_RETRY_DEADLINE_SECONDS)

    def test_admission_exhaustion_under_marker_cleans_once_and_reconciliation_cannot_clear_successor(self) -> None:
        with TemporaryDirectory() as directory:
            config, run, effects, prompts, _manifests = self._automatic_flow(directory, "admission-refusal-under-marker")
            admission_attempts = 0
            receiver_calls: list[str] = []
            cleanup_calls = 0

            real_admission = deploy_prod._assert_host_admission

            def admission_runner(_command, **_kwargs):
                nonlocal admission_attempts
                admission_attempts += 1
                return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")

            def failing_admission(actual_config, candidate, _runner):
                self.assertEqual(len(self.slot), 1, "admission must run while the marker is owned")
                real_admission(actual_config, candidate, admission_runner)

            _claim, _free, real_cleanup, _record = self.real_release_slot
            def receiver_runner(command, **_kwargs):
                nonlocal cleanup_calls
                text = command[-1]
                receiver_calls.append(text)
                if "rm --" in text:
                    cleanup_calls += 1
                    # Simulate a successor acquiring the marker after our
                    # single cleanup request reached an uncertain boundary.
                    return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                if len([item for item in receiver_calls if "rm --" not in item]) == 1:
                    return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                return deploy_prod.CommandResult(0, "other-owner-marker\n", "")

            with patch.object(deploy_prod, "_assert_host_admission", side_effect=failing_admission), \
                    patch.object(deploy_prod, "_assert_backup_current", return_value={}), \
                    patch.object(deploy_prod, "_revalidate_backup_under_ownership"), \
                    patch.object(deploy_prod, "_release_pre_mutation_slot", side_effect=lambda *args: real_cleanup(*args[:3], receiver_runner)), \
                    patch.object(deploy_prod, "_workflow_parity_pins", return_value={"wrapper_sha256": "a" * 64}), \
                    patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                _code, failure, stderr = run()

            self.assertIsNotNone(failure)
            self.assertIn("refused or timed out before authentication/session", str(failure))
            self.assertEqual(len(self.claim_calls), 1)
            self.assertEqual(admission_attempts, 3)
            self.assertEqual(cleanup_calls, 1)
            self.assertEqual(sum("rm --" in command for command in receiver_calls), 1)
            self.assertEqual(sum("rm --" not in command for command in receiver_calls), 2)
            self.assertEqual((self.slot, self.history, effects, prompts), ([self.claim_calls[0]], set(), [], []))
            self.assertIn("marker is retained by another operation", stderr)

    def test_exhausted_read_only_ssh_probe_keeps_release_blocked_before_marker_claim(self) -> None:
        with TemporaryDirectory() as directory:
            config, run, effects, prompts, _manifests = self._automatic_flow(directory, "exhausted-read-only-ssh")
            attempts = 0
            now = datetime.now(timezone.utc)
            read_backup = deploy_prod._assert_backup_current

            def refusing_runner(command, **_kwargs):
                nonlocal attempts
                attempts += 1
                return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")

            def exhausted_backup(_config, _runner):
                return read_backup(config, refusing_runner, now=now)

            with patch.object(deploy_prod, "_assert_backup_current", side_effect=exhausted_backup), patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                _code, failure, _stderr = run()
            self.assertIsNotNone(failure)
            self.assertEqual(attempts, 3)
            self.assertEqual(self.claim_calls, [])
            self.assertEqual((self.slot, self.history, effects, prompts), ([], set(), [], []))

    def test_mutating_marker_cleanup_is_not_retried_after_connection_refusal(self) -> None:
        _claim, _free, free_pre_mutation, _record = self.real_release_slot
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            config.receiver["activation_request_root"] = "/srv/requests"
            calls: list[str] = []

            def runner(command, **_kwargs):
                calls.append(command[-1])
                if len(calls) == 1:
                    return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                return deploy_prod.CommandResult(0, "owned-marker\n", "")

            with self.assertRaisesRegex(deploy_prod.DeployProdError, "marker is retained"):
                free_pre_mutation(config, "activate-once", "a" * 40, runner)
            self.assertEqual(len(calls), 2)
            self.assertIn("rm --", calls[0])
            self.assertNotIn("rm --", calls[1])

    def test_read_only_marker_reconciliation_never_clears_history_bearing_marker(self) -> None:
        _claim, _free, free_pre_mutation, _record = self.real_release_slot
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            config.receiver["activation_request_root"] = "/srv/requests"
            calls: list[str] = []

            def runner(command, **_kwargs):
                text = command[-1]
                calls.append(text)
                if "rm --" in text:
                    return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                if len([item for item in calls if "rm --" not in item]) == 1:
                    return deploy_prod.CommandResult(255, "", "ssh: connect to host private-host.invalid port 22: Connection refused")
                return deploy_prod.CommandResult(0, "history-present\n", "")

            with self.assertRaisesRegex(deploy_prod.DeployProdError, "receiver release history is present"):
                free_pre_mutation(config, "activate-history", "a" * 40, runner)
            self.assertEqual(sum("rm --" in command for command in calls), 1)
            self.assertEqual(sum("rm --" not in command for command in calls), 2)

    def test_locked_backup_revalidation_requires_the_same_fresh_receiver_run(self) -> None:
        now = datetime.now(timezone.utc).replace(microsecond=0)
        started = now - timedelta(minutes=2)
        finished = now - timedelta(minutes=1)
        timestamp = lambda value: value.strftime("%a %Y-%m-%d %H:%M:%S UTC")
        timer = "ActiveState=active\nUnitFileState=enabled\n"
        service = f"ActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainStartTimestamp={timestamp(started)}\nExecMainExitTimestamp={timestamp(finished)}\n"
        expected = {"startedAt": started.isoformat().replace("+00:00", "Z"), "finishedAt": finished.isoformat().replace("+00:00", "Z")}
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                deploy_prod._revalidate_backup_under_ownership(config, expected, lambda *_args, **_kwargs: deploy_prod.CommandResult(0, f"{timer}---\n{service}", ""))
                changed = service.replace(timestamp(finished), timestamp(finished - timedelta(minutes=1)))
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "changed after its off-host object"):
                    deploy_prod._revalidate_backup_under_ownership(config, expected, lambda *_args, **_kwargs: deploy_prod.CommandResult(0, f"{timer}---\n{changed}", ""))

    def test_automatic_custody_requires_the_receivers_routine_key(self) -> None:
        with TemporaryDirectory() as directory:
            config, _candidate, _key = self._fixture(Path(directory))
            answer = {"version": 2, "routineKeyId": config.local["signing_key_id"], "routineKeyFingerprint": config.local["signing_key_fingerprint"], "allowlist": base64.b64encode(b"receiver-allowlist").decode("ascii")}
            for changed in ({"version": 1}, {"routineKeyId": "owner"}, {"routineKeyFingerprint": "0" * 64}):
                with self.subTest(changed=changed), patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(0, json.dumps({**answer, **changed}), "")), self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod._prepare_automatic_custody(config, deploy_prod._run)
            with patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(0, json.dumps(answer), "")):
                deploy_prod._prepare_automatic_custody(config, deploy_prod._run)
            self.assertEqual(config.operator_path("allowlist").read_bytes(), b"receiver-allowlist")

    def test_runner_configuration_is_built_from_secrets_and_scrubs_them(self) -> None:
        with TemporaryDirectory() as directory:
            fixture, _candidate, private_key = self._fixture(Path(directory))
            environment = {"SSH_HOST": "host.invalid", "SSH_USER": "deploy", "SSH_PRIVATE_KEY": "synthetic-identity", "SSH_KNOWN_HOSTS": "synthetic-host-key", "SSH_PORT": "", "DEPLOY_ROUTINE_PRIVATE_KEY": Path(private_key).read_text(encoding="utf-8"), "DEPLOY_ROUTINE_KEY_ID": "routine-key", "DEPLOY_RECEIVER_CONFIG": json.dumps(fixture.receiver)}
            path = deploy_prod.build_automatic_config(environment, Path(directory) / "runner", ROOT)
            self.assertEqual(environment, {})
            config = deploy_prod.load_config(path, ROOT)
            self.assertEqual(config.local["ssh_port"], 22)
            self.assertEqual(config.local["signing_key_id"], "routine-key")
            self.assertRegex(config.local["signing_key_fingerprint"], r"^[0-9a-f]{64}$")
            self.assertEqual(config.receiver, fixture.receiver)
            self.assertIs(config.transport.get("ssh_connection_reuse"), True)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "DEPLOY_RECEIVER_CONFIG is not configured"):
                deploy_prod.build_automatic_config({}, Path(directory) / "missing", ROOT)

    def test_automatic_transport_lifetime_covers_custody_workflow_wait_and_final_verification(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config = self._config(root)
            config.custody["workspace"] = str(root / "workspace")
            config.transport["ssh_connection_reuse"] = True
            events: list[str] = []
            active = {"value": False}

            @contextlib.contextmanager
            def owned_transport(actual_config, *, enabled=True):
                self.assertIs(actual_config, config)
                self.assertTrue(enabled)
                active["value"] = True
                events.append("transport-enter")
                try:
                    yield
                finally:
                    events.append("transport-exit")
                    active["value"] = False

            def prepare_custody(_config, _runner):
                self.assertTrue(active["value"])
                events.append("automatic-custody")

            def locked_deploy(_actual_config, **_kwargs):
                self.assertTrue(active["value"])
                events.extend(("workflow-dispatch-and-wait", "final-ssh-verification"))
                return deploy_prod.EXIT_OK

            with (
                patch.object(deploy_prod, "_validate_config", return_value=[]),
                patch.object(deploy_prod, "_local_orchestration_lock", side_effect=lambda _root: contextlib.nullcontext()),
                patch.object(deploy_prod, "_automatic_ssh_transport", side_effect=owned_transport),
                patch.object(deploy_prod, "_prepare_automatic_custody", side_effect=prepare_custody),
                patch.object(deploy_prod, "_deploy_locked", side_effect=locked_deploy),
            ):
                result = deploy_prod.deploy(config, promoted_sha="a" * 40)
            self.assertEqual(result, deploy_prod.EXIT_OK)
            self.assertEqual(events, ["transport-enter", "automatic-custody", "workflow-dispatch-and-wait", "final-ssh-verification", "transport-exit"])

    def test_shared_failure_diagnostics_do_not_classify_non_ssh_permission_errors_as_ssh(self) -> None:
        result = deploy_prod.CommandResult(255, "", "permission denied while reading workflow metadata")
        message = deploy_prod._safe_failure("GitHub API request", result)
        self.assertNotIn("SSH authentication/session failed", message)
        self.assertEqual(message, "GitHub API request failed with exit code 255: no safe diagnostic detail available")

    def test_receiver_release_marker_commands_are_exclusive_and_owner_bound(self) -> None:
        bash = shutil.which("bash") if os.name != "nt" else next((str(parent / "bin" / "bash.exe") for parent in Path(shutil.which("git") or "").parents if (parent / "bin" / "bash.exe").is_file()), None)
        if not bash or not Path(bash).is_file():
            self.skipTest("bash is required")
        claim, free, free_pre_mutation, record = self.real_release_slot
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            # Receiver paths are POSIX; Git Bash names a Windows drive as /c/...
            posix = Path(directory).as_posix()
            config.receiver["activation_request_root"] = f"/{posix[0].lower()}{posix[2:]}" if os.name == "nt" else posix

            def runner(command, **kwargs):
                return deploy_prod._run([bash, "-c", command[-1]], **kwargs)

            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                claim(config, "activate-first", "a" * 40, runner)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "activate-first " + "a" * 40):
                    claim(config, "activate-second", "b" * 40, runner)
                with self.assertRaises(deploy_prod.DeployProdError):
                    free(config, "activate-second", runner)
                free(config, "activate-first", runner)
                claim(config, "activate-second", "b" * 40, runner)
                record(config, "activate-second", "b" * 40, runner)
                record(config, "activate-second", "b" * 40, runner)
                with self.assertRaises(deploy_prod.DeployProdError):
                    record(config, "activate-other", "b" * 40, runner)
                free(config, "activate-second", runner)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "not retryable.*activate-second"):
                    claim(config, "activate-third", "b" * 40, runner)
                self.assertFalse((Path(directory) / ".release-in-flight").exists())
                # A crash mid-release leaves at worst an empty marker, which is reusable.
                (Path(directory) / ".release-in-flight").mkdir()
                claim(config, "activate-fourth", "c" * 40, runner)

    def test_pre_mutation_cleanup_confirms_absence_read_only_after_lost_response(self) -> None:
        bash = shutil.which("bash") if os.name != "nt" else next((str(parent / "bin" / "bash.exe") for parent in Path(shutil.which("git") or "").parents if (parent / "bin" / "bash.exe").is_file()), None)
        if not bash or not Path(bash).is_file():
            self.skipTest("bash is required")
        claim, _free, free_pre_mutation, _record = self.real_release_slot
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            posix = Path(directory).as_posix()
            config.receiver["activation_request_root"] = f"/{posix[0].lower()}{posix[2:]}" if os.name == "nt" else posix
            calls: list[str] = []
            errors = io.StringIO()
            slot = deploy_prod._release_slot(config)
            cleanup_mutation = f"rm -- {slot}/operation; rmdir -- {slot}"

            def lost_response_runner(command, **kwargs):
                script = command[-1]
                calls.append(script)
                result = deploy_prod._run([bash, "-c", script], **kwargs)
                if len(calls) == 2 and cleanup_mutation in script:
                    self.assertEqual(result.returncode, 0)
                    return deploy_prod.CommandResult(255, "", "Connection reset by peer")
                return result

            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]), contextlib.redirect_stderr(errors):
                claim(config, "activate-lost-response", "a" * 40, lost_response_runner)
                free_pre_mutation(config, "activate-lost-response", "a" * 40, lost_response_runner)

            self.assertEqual(len(calls), 3)  # claim, one cleanup, one read-only reconciliation
            self.assertIn(cleanup_mutation, calls[1])
            self.assertNotIn("rm --", calls[2])
            self.assertNotIn("rmdir --", calls[2])
            self.assertIn("marker absence confirmed", errors.getvalue())
            self.assertFalse((Path(directory) / ".release-in-flight").exists())
            self.assertFalse((Path(directory) / ".release-history" / ("a" * 40)).exists())

    def test_pre_mutation_cleanup_overlap_reconciles_read_only_and_preserves_successor(self) -> None:
        bash = shutil.which("bash") if os.name != "nt" else next((str(parent / "bin" / "bash.exe") for parent in Path(shutil.which("git") or "").parents if (parent / "bin" / "bash.exe").is_file()), None)
        if not bash or not Path(bash).is_file():
            self.skipTest("bash is required")
        claim, _free, free_pre_mutation, record = self.real_release_slot
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            posix = Path(directory).as_posix()
            config.receiver["activation_request_root"] = f"/{posix[0].lower()}{posix[2:]}" if os.name == "nt" else posix
            paused_path = Path(directory) / "cleanup-paused"
            resume_path = Path(directory) / "resume-cleanup"
            cleanup_result: list[deploy_prod.CommandResult] = []
            cleanup_thread: threading.Thread | None = None

            def runner(command, **kwargs):
                return deploy_prod._run([bash, "-c", command[-1]], **kwargs)

            def overlapping_cleanup_runner(command, **kwargs):
                nonlocal cleanup_thread
                script = command[-1]
                slot = deploy_prod._release_slot(config)
                mutation = f"rm -- {slot}/operation; rmdir -- {slot}"
                if mutation not in script:
                    return runner(command, **kwargs)
                pause_hook = (
                    f"rm -- {slot}/operation; touch -- {shlex.quote(str(paused_path))}; "
                    f"while [ ! -e {shlex.quote(str(resume_path))} ]; do sleep 0.01; done; rmdir -- {slot}"
                )
                self.assertIsNone(cleanup_thread)

                def execute_paused_cleanup():
                    result = deploy_prod._run([bash, "-c", script.replace(mutation, pause_hook)], **kwargs)
                    cleanup_result.append(result)

                cleanup_thread = threading.Thread(target=execute_paused_cleanup, daemon=True)
                cleanup_thread.start()
                for _ in range(500):
                    if paused_path.exists():
                        break
                    threading.Event().wait(0.01)
                self.assertTrue(paused_path.exists(), "cleanup must pause after removing only the operation file")
                return deploy_prod.CommandResult(255, "", "Connection reset by peer")

            with patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
                claim(config, "activate-cleanup", "a" * 40, runner)
                try:
                    with self.assertRaisesRegex(deploy_prod.DeployProdError, "state is unknown"):
                        free_pre_mutation(config, "activate-cleanup", "a" * 40, overlapping_cleanup_runner)
                    self.assertTrue(cleanup_thread and cleanup_thread.is_alive())
                    self.assertTrue((Path(directory) / ".release-in-flight").is_dir())
                    self.assertFalse((Path(directory) / ".release-in-flight" / "operation").exists())
                    self.assertFalse((Path(directory) / ".release-history" / ("a" * 40)).exists())

                    # The existing claim contract can replace an empty marker.
                    # Resume the old cleanup only after the successor owns it;
                    # rmdir must refuse the successor's nonempty marker.
                    claim(config, "activate-successor", "b" * 40, runner)
                    owner_path = Path(directory) / ".release-in-flight" / "operation"
                    self.assertEqual(owner_path.read_text(encoding="utf-8").strip(), "activate-successor " + "b" * 40)
                finally:
                    resume_path.touch()
                    if cleanup_thread:
                        cleanup_thread.join(timeout=5)

                self.assertIsNotNone(cleanup_thread)
                self.assertFalse(cleanup_thread.is_alive(), "the paused cleanup must finish within the test bound")
                self.assertEqual(len(cleanup_result), 1)
                self.assertNotEqual(cleanup_result[0].returncode, 0)
                self.assertEqual(owner_path.read_text(encoding="utf-8").strip(), "activate-successor " + "b" * 40)

                with self.assertRaisesRegex(deploy_prod.DeployProdError, "another operation"):
                    free_pre_mutation(config, "activate-other", "c" * 40, runner)
                self.assertEqual(owner_path.read_text(encoding="utf-8").strip(), "activate-successor " + "b" * 40)
                record(config, "activate-successor", "b" * 40, runner)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "mutation boundary"):
                    free_pre_mutation(config, "activate-successor", "b" * 40, runner)
                self.assertEqual(owner_path.read_text(encoding="utf-8").strip(), "activate-successor " + "b" * 40)

    def test_automatic_workflow_is_main_only_disabled_by_default_and_environment_scoped(self) -> None:
        workflow = (ROOT / ".github" / "workflows" / "auto-deploy-prod.yml").read_text(encoding="utf-8")
        self.assertIn("on:\n  push:\n    branches: [main]\n\n", workflow)
        self.assertIn("if: github.ref == 'refs/heads/main' && vars.AUTO_DEPLOY_ENABLED == 'true'", workflow)
        self.assertIn("environment: production-deploy", workflow)
        self.assertIn("group: auto-deploy-production", workflow)
        self.assertIn("run: python3 scripts/deploy_prod.py --automatic", workflow)
        self.assertNotIn("pull_request", workflow)
        self.assertIn("environment: production-deploy", (ROOT / ".github" / "workflows" / "deploy-prod.yml").read_text(encoding="utf-8"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "the host admission policy reads Linux /proc and cgroups")
    def test_admission_probe_runs_the_wrapper_policy_without_taking_the_lock(self) -> None:
        with TemporaryDirectory() as directory:
            evidence = Path(directory) / "resources"
            evidence.write_text("mem_available_mib=8192\nswap_total_mib=0\nswap_free_mib=0\nload_per_cpu_percent=0\nhost_pid_max=32768\nhost_pid_count=100\n", encoding="utf-8")
            lock = Path(directory) / "lock"
            environment = {"PATH": os.environ["PATH"], "HOME": directory, "CC_DEPLOY_ADMISSION_ONLY": "1", "DEPLOY_RESOURCE_ADMISSION_FILE": str(evidence), "DEPLOY_LOCK_FILE": str(lock)}
            script = str(ROOT / "ops" / "deploy" / "deploy-prod.sh")
            approved = subprocess.run(["bash", script], env=environment, capture_output=True, text=True, timeout=60)
            self.assertEqual(approved.returncode, 0, approved.stderr)
            self.assertIn("resource_admission=approved", approved.stdout + approved.stderr)
            self.assertFalse(lock.exists())
            evidence.write_text(evidence.read_text(encoding="utf-8").replace("mem_available_mib=8192", "mem_available_mib=512"), encoding="utf-8")
            denied = subprocess.run(["bash", script], env=environment, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(denied.returncode, 0)
            self.assertIn("resource_admission=denied reason=insufficient_memory", denied.stdout + denied.stderr)

    def _failure_report(self, stderr: str) -> str:
        lines = [line for line in stderr.splitlines() if line.startswith("[deploy-prod] failure ")]
        self.assertEqual(len(lines), 1, stderr)
        return lines[0]

    def test_failure_before_dispatch_reports_reason_and_verified_healthy_incumbent(self) -> None:
        with TemporaryDirectory() as directory:
            config, run, _effects, _prompts, _manifests = self._flow(directory, "report-delivery")
            with patch.object(deploy_prod, "_deliver_candidate_over_ssh", side_effect=RuntimeError("token=hunter2")):
                _code, _failure, stderr = run()
            report = self._failure_report(stderr)
            self.assertIn("reason_code=delivery-failed incumbent=healthy receiver_mutation=yes", report)
            self.assertNotIn("hunter2", stderr)
            recorded = next(config.custody_path("workspace").glob("activate-*/failure-report.json"))
            self.assertEqual(json.loads(recorded.read_text(encoding="utf-8")), {"reasonCode": "delivery-failed", "incumbent": "healthy"})

    def test_failure_report_incumbent_state_follows_durable_journal_then_health(self) -> None:
        absent = {"present": False, "phase": None, "stopObserved": False, "rollbackStarted": False}
        record = lambda phase, stopped=False, rollback=False: {"present": True, "phase": phase, "stopObserved": stopped, "rollbackStarted": rollback}
        unhealthy = deploy_prod.DeployProdError("receiver incumbent preflight is BLOCKED")
        for name, journal, health_error, expected in (
            ("observed stop", record("recovery-required", True), None, "stopped"),
            ("committed candidate", record("successful-activation", True), None, "stopped"),
            ("verified restore", record("successful-rollback", True, True), None, "healthy"),
            ("unverified restore", record("successful-rollback", True, True), unhealthy, "unknown"),
            ("restore in progress", record("rollback-observed", True, True), None, "unknown"),
            ("gave up before stopping", record("recovery-required"), None, "healthy"),
            ("unhealthy without stop", record("recovery-required"), unhealthy, "unknown"),
            ("activation may still run", record("authorization-consumed"), None, "unknown"),
            ("dispatch not yet admitted", absent, None, "unknown"),
            ("unreadable journal", None, None, "unknown"),
        ):
            with self.subTest(name), TemporaryDirectory() as directory:
                self.slot.clear()  # each case is a separate receiver
                self.history.clear()
                _config, run, _effects, _prompts, _manifests = self._flow(directory, "journal", dispatch_error=True)
                read = deploy_prod.DeployProdError("unreadable") if journal is None else [journal]
                checks = {"calls": 0}

                def inspect(*_args):
                    checks["calls"] += 1
                    # Preflight reads pass; only the post-failure read may refuse.
                    if health_error and checks["calls"] > 2:
                        raise health_error
                    return {"status": "PASS", "checks": [], "incumbent": self.incumbent}

                with patch.object(deploy_prod, "_read_incumbent_journal", side_effect=read), patch.object(deploy_prod, "_inspect_incumbent", side_effect=inspect):
                    _code, failure, stderr = run()
                self.assertEqual(failure.code, deploy_prod.EXIT_RECONCILIATION)
                self.assertIn(f"reason_code=activation-dispatch-failed incumbent={expected} ", self._failure_report(stderr))

    def test_actionable_refusals_have_their_own_reason_codes(self) -> None:
        with TemporaryDirectory() as directory:
            self.candidate_migrations = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_added"]}
            _config, run, _effects, _prompts, _manifests = self._automatic_flow(directory, "report-migration", migration_required=True)
            with patch.object(deploy_prod, "_assert_host_admission"), patch.object(deploy_prod, "_run_migration_backup", side_effect=deploy_prod.DeployProdError("no fresh protected backup receipt", deploy_prod.EXIT_AUTHORIZATION)):
                _code, _failure, stderr = run()
            self.assertIn("reason_code=migration-backup-unverified incumbent=healthy receiver_mutation=yes", self._failure_report(stderr))

    def test_release_marker_refusals_name_their_reason(self) -> None:
        claim = self.real_release_slot[0]
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            config.receiver["activation_request_root"] = "/srv/requests"
            for returncode, reason in ((3, "release-in-flight"), (4, "sha-already-released")):
                with self.subTest(reason), self.assertRaises(deploy_prod.DeployProdError) as raised:
                    claim(config, "activate-x", "a" * 40, lambda *_a, **_k: deploy_prod.CommandResult(returncode))
                self.assertEqual(raised.exception.reason, reason)

    def test_failure_before_any_operation_still_reports_unknown_incumbent(self) -> None:
        stderr = io.StringIO()
        with TemporaryDirectory() as directory, patch.dict(os.environ, {deploy_prod.AUTOMATIC_ROOT_ENV: str(Path(directory) / "auto"), "DEPLOY_RECEIVER_CONFIG": ""}), contextlib.redirect_stderr(stderr):
            code = deploy_prod.main(["--automatic"])
        self.assertEqual(code, deploy_prod.EXIT_BLOCKED)
        self.assertIn("reason_code=setup-failed incumbent=unknown", self._failure_report(stderr.getvalue()))

    def test_declined_confirmation_is_not_reported_as_a_failure(self) -> None:
        with TemporaryDirectory() as directory:
            _config, run, _effects, _prompts, _manifests = self._flow(directory, "report-decline", answers=["n"])
            _code, _failure, stderr = run()
            self.assertNotIn("[deploy-prod] failure ", stderr)

    def test_incumbent_journal_probe_reads_durable_state_without_echoing_receiver_output(self) -> None:
        operation = "activate-probe"
        entry = {"phase": "recovery-required", "observations": {"incumbent-stop-observed": {"outcome": "stopped"}}, "rollback_authorization_record_sha256": None}
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "durable_artifact_retention.py").write_text("import json, os\nclass RetentionStore:\n    def __init__(self, *a, **k): pass\n    def load(self): return json.loads(os.environ['CC_TEST_STATE'])\n", encoding="utf-8")
            config = self._config(root)
            config.receiver.update({"adapter_script": str(root / "a.py"), "publication_root": "/srv/p", "repository_root": "/srv/r"})

            def journal(state, code=0):
                def remote(_config, command, _runner, **kwargs):
                    environment = {**os.environ, "CC_TEST_STATE": json.dumps(state), "PYTHONDONTWRITEBYTECODE": "1"}
                    result = subprocess.run([sys.executable, "-", *command[-4:]], input=kwargs["input_text"], env=environment, capture_output=True, text=True, timeout=30)
                    return deploy_prod.CommandResult(result.returncode, result.stdout, result.stderr)

                with patch.object(deploy_prod, "_remote", side_effect=remote):
                    return self.real_read_incumbent_journal(config, operation, lambda *_a, **_k: None)

            self.assertEqual(journal({"activation_operations": {operation: entry}}), {"present": True, "phase": "recovery-required", "stopObserved": True, "rollbackStarted": False})
            self.assertEqual(journal({"activation_operations": {}}), {"present": False, "phase": None, "stopObserved": False, "rollbackStarted": False})
            with self.assertRaises(deploy_prod.DeployProdError):
                journal({"activation_operations": {operation: {"phase": "token=hunter2"}}})

    def test_declined_confirmation_changes_nothing_and_is_retryable(self) -> None:
        with TemporaryDirectory() as directory:
            config, run, effects, prompts, manifests = self._flow(directory, "decline", answers=["n", "y"])
            allowlist_before = config.operator_path("allowlist").read_bytes()
            _code, failure, _stderr = run()
            self.assertEqual(failure.code, deploy_prod.EXIT_DECLINED)
            self.assertEqual(effects, [])
            self.assertEqual(config.operator_path("allowlist").read_bytes(), allowlist_before)
            self.assertEqual([(item["phase"], item["mutationStarted"]) for item in manifests()], [("declined", False)])
            self.assertFalse(list(config.custody_path("workspace").glob("activate-*/*-record.sig")))
            code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual(effects, ["expectations", "delivery", "request", "dispatch"])
            self.assertEqual(len(prompts), 2)

    def test_expected_migration_is_covered_by_the_single_confirmation(self) -> None:
        with TemporaryDirectory() as directory:
            self.candidate_migrations = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": ["20260101000000_base", "20261201000000_added"]}
            _config, run, _effects, prompts, manifests = self._flow(directory, "migration", migration_required=True)
            code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual(len(prompts), 1)
            self.assertIn("DATABASE MIGRATION: 20261201000000_added", prompts[0])
            self.assertIn("database-migration", manifests()[0]["releaseConfirmation"]["scope"])

    def test_unexpected_migration_requires_renewed_authorization(self) -> None:
        for answers, phase in ((["y", "n"], "reconciliation-required"), (["y", "y"], "verified")):
            with self.subTest(answers=answers), TemporaryDirectory() as directory:
                self.slot.clear()  # each case is a separate receiver
                self.history.clear()
                _config, run, effects, prompts, manifests = self._flow(directory, "unexpected", answers=answers, migration_required=True)
                run()
                self.assertEqual(len(prompts), 2)
                self.assertIn("UNEXPECTED DATABASE MIGRATION", prompts[1])
                self.assertEqual(manifests()[0]["phase"], phase)
                self.assertEqual("dispatch" in effects, phase == "verified")

    def test_unproven_activation_warns_and_is_never_redispatched(self) -> None:
        for case in ({"dispatch_error": True}, {"verification_error": True}):
            with self.subTest(case=case), TemporaryDirectory() as directory:
                self.slot.clear()  # each case is a separate receiver
                self.history.clear()
                _config, run, effects, _prompts, manifests = self._flow(directory, "uncertain", **case)
                _code, failure, stderr = run()
                self.assertEqual(failure.code, deploy_prod.EXIT_RECONCILIATION)
                self.assertIn("production may be unavailable", stderr)
                self.assertIn("section 9", stderr)
                self.assertEqual(manifests()[0]["phase"], "reconciliation-required")
                if "verification_error" in case:
                    self.assertIn("durable pointer commit does not match", str(failure))
                    self.assertIn("durable pointer commit does not match", manifests()[0]["failure"])
                _code, failure, _stderr = run()
                self.assertIsNotNone(failure)
                self.assertEqual(effects.count("dispatch"), 1)
                self.assertEqual(len(manifests()), 1)

    def test_release_change_stops_before_mutation_or_before_activation(self) -> None:
        for failing_call, phase, expected_effects in ((2, "declined", []), (3, "reconciliation-required", ["expectations", "delivery"])):
            with self.subTest(failing_call=failing_call), TemporaryDirectory() as directory:
                _config, run, effects, _prompts, manifests = self._flow(directory, "moved")
                calls: list[int] = []

                def current(*_args):
                    calls.append(1)
                    if len(calls) == failing_call:
                        raise deploy_prod.DeployProdError("known validation failure: dev push")
                    return dict(VALIDATION)

                with patch.object(deploy_prod, "_assert_release_current", side_effect=current):
                    _code, failure, _stderr = run()
                self.assertIsNotNone(failure)
                self.assertEqual(effects, expected_effects)
                self.assertEqual(manifests()[0]["phase"], phase)

    def _guarded_release(self) -> None:
        names = ["20260101000000_base", deploy_prod.schema_preflight.REPAIR]
        self.candidate_migrations = {"inventorySha256": "c" * 64, "schemaSha256": "c" * 64, "migrationNames": names}

    def test_incompatible_schema_stops_the_release_before_the_incumbent_is_touched(self) -> None:
        """The refusal repeats at each point; none of them reaches the dispatch that stops the incumbent."""
        self._guarded_release()
        for refused_call, prompted, reconcile in ((1, 0, False), (2, 1, False), (3, 1, True)):
            with self.subTest(call=refused_call), TemporaryDirectory() as directory:
                self.slot.clear()
                self.history.clear()
                _config, run, effects, prompts, manifests = self._flow(directory, f"schema-{refused_call}", migration_required=True)
                calls: list[str | None] = []

                def inspect(_config, expectation, _runner, *, database_observation_sha256=None):
                    self.assertEqual(expectation["newMigrations"], [deploy_prod.schema_preflight.REPAIR])
                    calls.append(database_observation_sha256)
                    if len(calls) == refused_call:
                        raise deploy_prod.DeployProdError("production schema cannot accept this release's migrations", deploy_prod.EXIT_AUTHORIZATION)
                    return {"status": "PASS"}

                with patch.object(deploy_prod, "_inspect_schema_compatibility", side_effect=inspect):
                    _code, failure, _stderr = run()
                self.assertIn("schema cannot accept", str(failure))
                self.assertEqual(len(prompts), prompted)
                self.assertNotIn("request", effects)
                self.assertNotIn("dispatch", effects)
                self.assertEqual(calls, [None, None, "d" * 64][:refused_call])
                self.assertEqual(manifests()[0]["mutationStarted"], reconcile)
                if reconcile:
                    self.assertEqual(manifests()[0]["phase"], "reconciliation-required")
                else:
                    self.assertEqual((effects, self.slot, self.history), ([], [], set()))

    def test_compatible_schema_is_checked_three_times_and_released(self) -> None:
        self._guarded_release()
        with TemporaryDirectory() as directory:
            _config, run, effects, _prompts, _manifests = self._flow(directory, "schema-ok", migration_required=True)
            with patch.object(deploy_prod, "_inspect_schema_compatibility", return_value={"status": "PASS"}) as inspect:
                code, failure, _stderr = run()
            self.assertIsNone(failure)
            self.assertEqual((code, inspect.call_count), (deploy_prod.EXIT_OK, 3))
            self.assertIn("dispatch", effects)

    def test_schema_preflight_reads_through_the_running_incumbent(self) -> None:
        preflight = deploy_prod.schema_preflight
        server = {"database": "app", "schema": "public", "server_address": "10.0.0.2", "server_port": 5432, "server_version": "170012"}
        observed = deploy_prod.migrations.database_observation_identity(server)
        expectation = {"newMigrations": [preflight.REPAIR, "20270101000000_other"]}
        calls: list[tuple[list[str], str]] = []
        reply = {"contract": "clashcookies.migration-schema-preflight", "version": 1, "checks": len(preflight.checks(expectation["newMigrations"])), "problems": [], "server": server}

        def runner(value, code=0):
            def run(command, **kwargs):
                calls.append((list(command), kwargs["input_text"]))
                return deploy_prod.CommandResult(code, value if isinstance(value, str) else json.dumps(value), "")
            return run

        with TemporaryDirectory() as directory, patch.object(deploy_prod, "_ssh_args", return_value=["ssh"]):
            config = self._config(Path(directory))
            inspect = deploy_prod._inspect_schema_compatibility
            result = inspect(config, expectation, runner(reply), database_observation_sha256=observed)
            self.assertEqual((result["status"], result["guarded"], result["withoutSchemaCheck"]), ("PASS", [preflight.REPAIR], ["20270101000000_other"]))
            self.assertEqual(calls, [(["ssh", "docker container exec --interactive --workdir /app clashcookies-app node -"], preflight.script(expectation["newMigrations"]))])
            for value, kwargs, message in (
                ({**reply, "problems": ["ClanNotifyConfig has an unsupported shape: x"]}, {}, "incumbent was not stopped: ClanNotifyConfig has an unsupported shape"),
                (reply, {"database_observation_sha256": "0" * 64}, "different database"),
                ({**reply, "checks": 0}, {}, "incomplete evidence"),
                ({**reply, "server": {}}, {}, "incomplete evidence"),
                ("", {}, "incomplete evidence"),
            ):
                with self.subTest(message=message, value=value), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    inspect(config, expectation, runner(value), **kwargs)
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "receiver schema preflight failed"):
                inspect(config, expectation, runner("", 1))
            calls.clear()
            self.assertEqual(inspect(config, {"newMigrations": ["20270101000000_other"]}, runner(""))["status"], "NOT_APPLICABLE")
            self.assertEqual(calls, [])

    def test_unproven_incumbent_blocks_before_any_confirmation(self) -> None:
        with TemporaryDirectory() as directory:
            _config, run, effects, prompts, manifests = self._flow(directory, "unhealthy")
            with patch.object(deploy_prod, "_inspect_incumbent", side_effect=deploy_prod.DeployProdError("receiver incumbent preflight is BLOCKED")):
                _code, failure, _stderr = run()
            self.assertIn("BLOCKED", str(failure))
            self.assertEqual((effects, prompts), ([], []))
            self.assertEqual(manifests()[0]["phase"], "declined")

    def _early_flow(self, directory: str, *, automatic: bool, incumbents: list, during_wait=None):
        """Run the real orchestration with resolve_candidate blocked on the early probes, as a pending CI wait."""
        events: list[str] = []
        probed = threading.Event()

        def inspect(_config, probe, _runner):
            events.append("incumbent:" + ("claimed" if self.claim_calls else "unclaimed"))
            value = incumbents.pop(0) if len(incumbents) > 1 else incumbents[0]
            probed.set()
            if isinstance(value, Exception):
                raise value
            return {"status": "PASS", "checks": [], "incumbent": value}

        def admission(*_args, **_kwargs):
            events.append("capacity")

        def resolve(candidate, on_target):
            events.append("ci-wait-start")
            on_target(candidate["targetSha"])
            self.assertTrue(probed.wait(timeout=10), "read-only probes did not run while exact-main validation was pending")
            while automatic and "capacity" not in events:
                time.sleep(0.01)
            events.append("ci-wait-end")
            return candidate

        config, run, effects, prompts, manifests = self._flow(directory, "early", automatic=automatic, answers=[] if automatic else ["y"], resolve=resolve)
        config.receiver.update({"database_headroom_bytes": 1024, "host_headroom_bytes": 1024})

        def execute():
            with patch.object(deploy_prod, "_inspect_incumbent", side_effect=inspect), patch.object(deploy_prod, "_assert_host_admission", side_effect=admission), patch.object(deploy_prod, "_assert_backup_current", return_value={"startedAt": "synthetic-start", "finishedAt": "synthetic-finish"}), patch.object(deploy_prod, "_revalidate_backup_under_ownership"), patch.object(deploy_prod, "_gh_json", return_value=[{"type": "dir", "name": name} for name in during_wait or ["20260101000000_base"]]), patch.object(deploy_prod, "_inspect_schema_compatibility", return_value={"status": "NOT_APPLICABLE"}):
                return run()

        return execute, events, effects, prompts, manifests

    def test_automatic_release_reuses_the_incumbent_read_taken_during_the_ci_wait(self) -> None:
        with TemporaryDirectory() as directory:
            execute, events, effects, _prompts, _manifests = self._early_flow(directory, automatic=True, incumbents=[self.incumbent])
            code, failure, _stderr = execute()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            # One read while CI is pending, one under ownership, and none between them.
            self.assertEqual(events, ["ci-wait-start", "incumbent:unclaimed", "capacity", "ci-wait-end", "incumbent:claimed", "capacity"])
            self.assertEqual(effects, ["expectations", "delivery", "request", "dispatch"])

    def test_an_old_early_read_is_not_reused(self) -> None:
        with TemporaryDirectory() as directory, patch.object(deploy_prod, "EARLY_READ_REUSE_SECONDS", -1):
            moved = {**self.incumbent, "release": None, "sourceSha": "8" * 40}
            execute, events, _effects, _prompts, _manifests = self._early_flow(directory, automatic=True, incumbents=[self.incumbent, moved])
            code, failure, _stderr = execute()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertEqual([event for event in events if event.startswith("incumbent")], ["incumbent:unclaimed", "incumbent:unclaimed", "incumbent:claimed"])

    def test_incumbent_changed_during_the_ci_wait_is_refused_under_ownership(self) -> None:
        with TemporaryDirectory() as directory:
            moved = {**self.incumbent, "release": "e" * 64}
            execute, _events, effects, _prompts, _manifests = self._early_flow(directory, automatic=True, incumbents=[self.incumbent, moved])
            _code, failure, _stderr = execute()
            self.assertIn("incumbent changed", str(failure))
            self.assertEqual((effects, self.slot, self.history), ([], [], set()))

    def test_early_probe_failure_only_warns_and_the_release_reads_again(self) -> None:
        with TemporaryDirectory() as directory:
            blocked = deploy_prod.DeployProdError("receiver incumbent preflight is BLOCKED")
            execute, events, _effects, _prompts, _manifests = self._early_flow(directory, automatic=True, incumbents=[blocked, self.incumbent])
            code, failure, stderr = execute()
            self.assertIsNone(failure)
            self.assertEqual(code, deploy_prod.EXIT_OK)
            self.assertIn("early warning (receiver): receiver incumbent preflight is BLOCKED", stderr)
            self.assertEqual([event for event in events if event.startswith("incumbent")], ["incumbent:unclaimed", "incumbent:unclaimed", "incumbent:claimed"])

    def test_manual_release_reads_the_incumbent_again_before_the_confirmation(self) -> None:
        with TemporaryDirectory() as directory:
            execute, events, _effects, prompts, _manifests = self._early_flow(directory, automatic=False, incumbents=[self.incumbent])
            code, failure, _stderr = execute()
            self.assertIsNone(failure)
            self.assertEqual(len(prompts), 1)
            self.assertEqual(events.index("incumbent:claimed"), len(events) - 1)
            self.assertNotIn("capacity", events)
            self.assertEqual(events[events.index("ci-wait-end") + 1], "incumbent:unclaimed")

    def test_pending_migration_is_reported_during_the_ci_wait(self) -> None:
        with TemporaryDirectory() as directory:
            execute, _events, _effects, _prompts, _manifests = self._early_flow(directory, automatic=True, incumbents=[self.incumbent], during_wait=["20260101000000_base", "20261201000000_added"])
            _code, _failure, stderr = execute()
            self.assertIn("pending database migrations: 20261201000000_added", stderr)

    def _ci_runner(self, config, sha: str, polls: list[dict[str, list[dict]]]):
        """Serve one listing per poll for each exact-main workflow."""
        seen: dict[str, int] = {}

        def runner(command, **_kwargs):
            workflow = command[2].split("/workflows/")[1].split("/")[0]
            index = seen.get(workflow, 0)
            seen[workflow] = index + 1
            rows = polls[min(index, len(polls) - 1)].get(workflow)
            if rows is None:
                return deploy_prod.CommandResult(1, "", "temporary network failure")
            return deploy_prod.CommandResult(0, json.dumps({"workflow_runs": [{"head_sha": sha, "event": "push", "head_branch": "main", **row} for row in rows]}), "")

        return runner

    def test_main_validation_waits_then_fails_clearly(self) -> None:
        sha = "a" * 40
        done = [{"id": 1, "status": "completed", "conclusion": "success"}]
        running = [{"id": 1, "status": "in_progress", "conclusion": None}]
        failed = [{"id": 1, "status": "completed", "conclusion": "failure"}]
        green = {"ci.yml": done, "runtime-artifact.yml": done}
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            sleeps: list[float] = []
            polls = [{"ci.yml": [], "runtime-artifact.yml": []}, {"ci.yml": running, "runtime-artifact.yml": done}, {"ci.yml": done}, green]
            runs = deploy_prod._await_main_validation(config, sha, self._ci_runner(config, sha, polls), sleep_fn=sleeps.append, clock=lambda: 0.0)
            self.assertEqual([run["id"] for run in runs], [1, 1])
            self.assertEqual(len(sleeps), 3)
            for listing, message in (
                ({"ci.yml": running, "runtime-artifact.yml": failed}, "did not succeed"),
                ({"ci.yml": done + done, "runtime-artifact.yml": done}, "ambiguous"),
                ({}, "GitHub API request failed"),
            ):
                with self.subTest(message=message), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    deploy_prod._await_main_validation(config, sha, self._ci_runner(config, sha, [listing]), sleep_fn=lambda _seconds: None, clock=lambda: 0.0)
            ticks = iter((0.0, 10.0, float(deploy_prod.CI_WAIT_TIMEOUT_SECONDS)))
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "did not complete within"):
                deploy_prod._await_main_validation(config, sha, self._ci_runner(config, sha, [{"ci.yml": running, "runtime-artifact.yml": running}]), sleep_fn=lambda _seconds: None, clock=lambda: next(ticks))

    def _release_gate(self, config, **overrides):
        """Run the real gate against a synthetic GitHub history.

        released(9) -> older(1) -> tip(d), promoted by main(a).
        """
        main_sha, dev_sha, older, released = "a" * 40, "d" * 40, "1" * 40, "9" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        world = {"current": main_sha, "parents": (released, dev_sha), "lineage": "ahead", "range": "ahead", "dev_parent": older, "dev": {older: dict(green), dev_sha: dict(green)}, "main": [dict(green)], "duplicate": False, "attempt_jobs": {}, "attempt_totals": {}, **overrides}
        older = world.get("older_sha", older)
        candidate = {"targetSha": main_sha, "standardCiRun": {"id": 11, "attempt": 1}, "candidateRun": {"id": 12, "attempt": 1}}
        commits = [{"sha": sha, "parents": [{"sha": parent}], "commit": {"committer": {"date": "2026-12-01T00:00:00Z"}}} for sha, parent in ((older, released), (dev_sha, world["dev_parent"]), (main_sha, dev_sha))]
        ci_path = ".github/workflows/ci.yml"
        package_path, vitest_path = "package.json", "vitest.config.ts"
        target_workflow = subprocess.run(["git", "cat-file", "blob", "bc910748da3417b39707f8fc08b274bfd8c2887d"], cwd=ROOT, check=True, capture_output=True).stdout.replace(b"\r\n", b"\n")
        route_env = b"        env:\n          CI_VITEST_EXCLUDE: tests/deploy-prod-docker.integration.test.ts\n"
        # This release-gate fixture is specifically the retained #2429 Docker
        # relocation shape. Keep it independent of today's working-tree CI
        # workflow so the historical source/target relation remains exact.
        source_workflow = target_workflow.replace(route_env, b"", 1)
        package_bytes = (ROOT / package_path).read_bytes().replace(b"\r\n", b"\n")
        vitest_bytes = (ROOT / vitest_path).read_bytes().replace(b"\r\n", b"\n")
        supplied_contents = dict(world.get("contents", {}))
        world.setdefault("contents", {}).update({
            (older, ci_path): source_workflow, (dev_sha, ci_path): target_workflow,
            (older, package_path): package_bytes, (dev_sha, package_path): package_bytes,
            (older, vitest_path): vitest_bytes, (dev_sha, vitest_path): vitest_bytes,
        })
        world["contents"].update(supplied_contents)

        def runner(command, **_kwargs):
            if command[1] == "ls-remote":
                return deploy_prod.CommandResult(0, f"{world['current']}\trefs/heads/main\n", "")
            endpoint = command[2]
            if "/attempts/" in endpoint:
                match = re.search(r"/runs/(\d+)/attempts/(\d+)/jobs", endpoint)
                run_id, attempt = int(match[1]), int(match[2])
                page_match = re.search(r"[?&]page=(\d+)", endpoint)
                page = int(page_match[1]) if page_match else 1
                if (run_id, attempt) in world["attempt_jobs"]:
                    jobs = world["attempt_jobs"][(run_id, attempt)]
                else:
                    workflow_offset = 1000 if run_id >= 1000 else 0
                    workflow_path = ".github/workflows/runtime-artifact.yml" if workflow_offset else ".github/workflows/ci.yml"
                    sha = next(sha for sha in world["dev"] if world.get("run_ids", {}).get((workflow_path, sha), int(sha[0], 16) + workflow_offset) == run_id)
                    row = world["dev"][sha]
                    failed = row.get("conclusion") != "success"
                    job_name = "build-runtime-artifact" if workflow_offset else "checks"
                    step_name = "Build runtime artifact in pinned Linux environment" if workflow_offset else "Test"
                    check_steps = ([{"name": name, "conclusion": ("failure" if failed and name == "Test" else "success"), "number": index} for index, name in enumerate(("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build"), 1)] if not workflow_offset else [{"name": step_name, "conclusion": "failure" if failed else "success", "number": 1}])
                    jobs = [
                        {"id": run_id * 10 + 1, "run_id": run_id, "run_attempt": attempt, "name": job_name, "conclusion": "failure" if failed else "success", "steps": check_steps},
                        {"id": run_id * 10 + 2, "run_id": run_id, "run_attempt": attempt, "name": "Real Docker lifecycle", "conclusion": "success", "steps": [{"name": "Run production wrapper lifecycle tests", "conclusion": "success", "number": 1}]},
                    ]
                    jobs[0]["steps"][0]["number"] = 1
                total_count = world["attempt_totals"].get((run_id, attempt), len(jobs))
                value = {"jobs": jobs if page == 1 else [], "total_count": total_count}
            elif "/contents/" in endpoint:
                contents_ref = endpoint.split("/contents/", 1)[1]
                path, revision = contents_ref.split("?ref=", 1)
                content = world["contents"][(revision, path)]
                blob_sha = hashlib.sha1(b"blob " + str(len(content)).encode("ascii") + b"\0" + content).hexdigest()
                value = {"path": path, "sha": blob_sha, "size": len(content), "encoding": "base64", "content": base64.b64encode(content).decode("ascii")}
            elif "/commits/" in endpoint:
                value = {"parents": [{"sha": item} for item in world["parents"]]}
            elif f"/compare/{dev_sha}...dev" in endpoint:
                value = {"status": world["lineage"]}
            elif "/compare/" in endpoint:
                value = {"status": world["range"], "total_commits": len(commits), "commits": commits}
            elif "branch=main" in endpoint:
                run_id = 11 if "/ci.yml/" in endpoint else 12
                value = {"workflow_runs": [{"id": run_id, "head_sha": main_sha, "event": "push", "head_branch": "main", **row} for row in world["main"]]}
            else:
                workflow_offset = 1000 if "/runtime-artifact.yml/" in endpoint else 0
                workflow_path = ".github/workflows/runtime-artifact.yml" if workflow_offset else ".github/workflows/ci.yml"
                rows = [{"id": world.get("run_ids", {}).get((workflow_path, sha), int(sha[0], 16) + workflow_offset), "path": world.get("dev_paths", {}).get(sha, workflow_path), "head_sha": sha, "event": "push", "head_branch": "dev", "created_at": "2026-12-02T00:00:00Z", **row} for sha, row in world["dev"].items()]
                if world["duplicate"]:
                    rows.append({**rows[0], "id": 99})
                value = {"workflow_runs": rows}
            return deploy_prod.CommandResult(0, json.dumps(value), "")

        return self.real_assert_release_current(config, candidate, released, runner)

    def test_release_gate_tracks_unreleased_failures_and_selected_main_runs(self) -> None:
        older, dev_sha = "1" * 40, "d" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        failed = {"status": "completed", "conclusion": "failure", "run_attempt": 1}
        pending = {"status": "in_progress", "conclusion": None, "run_attempt": 1}
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            clean = self._release_gate(config)
            self.assertEqual((set(clean["devPushRuns"].values()), clean["supersededFailures"]), ({"success"}, []))
            for rows, state in (({dev_sha: pending}, "pending"), ({}, "not-observed"), ({dev_sha: {**green, "conclusion": "skipped"}}, "not-observed")):
                self.assertEqual(set(self._release_gate(config, dev=rows)["devPushRuns"].values()), {state})
            superseded = self._release_gate(config, dev={older: failed, dev_sha: green})
            self.assertEqual({(item["workflow"], item["sha"]) for item in superseded["supersededFailures"]}, {("runtime-artifact.yml", older)})
            for world in (
                {"dev": {older: failed, dev_sha: pending}},
                {"dev": {older: failed}},
                {"dev": {older: green, dev_sha: failed}},
            ):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "no later run on a descendant"):
                    self._release_gate(config, **world)

            for message, world in (
                ("being re-run", {"dev": {older: {**pending, "run_attempt": 2}}}),
                ("ambiguous", {"duplicate": True}),
                ("moved", {"current": "c" * 40}),
                ("not a promotion merge commit", {"parents": (dev_sha,)}),
                ("did not promote a dev revision", {"lineage": "diverged"}),
                ("does not contain the running release", {"range": "diverged"}),
                ("selected exact-main", {"main": []}),
                ("selected exact-main", {"main": [green, green]}),
                ("selected exact-main", {"main": [{**green, "run_attempt": 2}]}),
                ("selected exact-main", {"main": [failed]}),
                ("selected exact-main", {"main": [pending]}),
                ("unknown conclusion", {"dev": {older: {**green, "conclusion": "mystery"}}}),
                ("path does not match", {"dev_paths": {older: ".github/workflows/unrelated.yml"}}),
            ):
                with self.subTest(message=message, world=world), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    self._release_gate(config, **world)


    def test_release_gate_requires_full_fallback_or_exact_reuse_steps(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            def job(run_id, name, steps):
                return {"id": run_id * 10 + (1 if name == "checks" else 2), "run_id": run_id, "run_attempt": 1, "name": name, "conclusion": "success", "steps": [{"number": i, "name": step, "conclusion": state} for i, (step, state) in enumerate(steps, 1)]}

            core = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")
            reuse_steps = [(name, "skipped") for name in core] + [("Check exact merged PR validation evidence", "success")]
            reuse_jobs = [job(13, "checks", reuse_steps), job(13, "Real Docker lifecycle", [("Run production wrapper lifecycle tests", "success")])]
            run = {"id": 13, "event": "push", "head_branch": "dev", "head_sha": "d" * 40, "path": ".github/workflows/ci.yml"}
            with patch.object(deploy_prod, "_run_attempt_jobs", return_value=[job(13, "checks", [(name, "success") for name in core]), job(13, "Real Docker lifecycle", [("Run production wrapper lifecycle tests", "success")])]):
                deploy_prod._verify_tested_tree_dev_attempt(config, ".github/workflows/ci.yml", run, 1, deploy_prod._run, {})
            with patch.object(deploy_prod, "_run_attempt_jobs", return_value=reuse_jobs):
                deploy_prod._verify_tested_tree_dev_attempt(config, ".github/workflows/ci.yml", run, 1, deploy_prod._run, {})
            for states, evidence in (
                ([(name, "skipped") for name in core[:-1]] + [(core[-1], "success")], "success"),
                ([(name, "skipped") for name in core], "skipped"),
            ):
                jobs = [job(13, "checks", states + [("Check exact merged PR validation evidence", evidence)]), job(13, "Real Docker lifecycle", [("Run production wrapper lifecycle tests", "success")])]
                with self.subTest(states=states, evidence=evidence), self.assertRaisesRegex(deploy_prod.DeployProdError, "partial or failed core validation|lacks successful exact evidence admission"):
                    with patch.object(deploy_prod, "_run_attempt_jobs", return_value=jobs):
                        deploy_prod._verify_tested_tree_dev_attempt(config, ".github/workflows/ci.yml", run, 1, deploy_prod._run, {})
            unsafe_docker = [job(13, "checks", reuse_steps), job(13, "Real Docker lifecycle", [("Run production wrapper lifecycle tests", "skipped")])]
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "skipped production wrapper"):
                with patch.object(deploy_prod, "_run_attempt_jobs", return_value=unsafe_docker):
                    deploy_prod._verify_tested_tree_dev_attempt(config, ".github/workflows/ci.yml", run, 1, deploy_prod._run, {})

    def test_release_reuse_blob_pins_match_actual_reviewed_sources(self) -> None:
        for relative, expected in (
            (".github/workflows/ci.yml", deploy_prod._TESTED_TREE_REUSE_WORKFLOW_BLOB),
            ("scripts/ci_validation.py", deploy_prod._TESTED_TREE_REUSE_CLASSIFIER_BLOB),
            ("scripts/ci_tested_tree_admission.py", deploy_prod._TESTED_TREE_REUSE_ADMISSION_BLOB),
            ("scripts/related-tests.cjs", deploy_prod._TESTED_TREE_REUSE_SELECTOR_BLOB),
        ):
            content = (ROOT / relative).read_bytes()
            actual = hashlib.sha1(b"blob " + str(len(content)).encode("ascii") + b"\0" + content).hexdigest()
            with self.subTest(path=relative):
                self.assertEqual(actual, expected)

    def test_release_gate_rejects_unpinned_workflow_when_dev_tip_steps_are_skipped(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            core = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")
            checks = {
                "id": 131, "run_id": 13, "run_attempt": 1, "name": "checks", "conclusion": "success",
                "steps": [{"number": index, "name": name, "conclusion": "skipped"} for index, name in enumerate(core, 1)]
                    + [{"number": 7, "name": "Check exact merged PR validation evidence", "conclusion": "success"}],
            }
            docker = {
                "id": 132, "run_id": 13, "run_attempt": 1, "name": "Real Docker lifecycle", "conclusion": "success",
                "steps": [{"number": 1, "name": "Run production wrapper lifecycle tests", "conclusion": "success"}],
            }
            altered = (Path(ROOT) / ".github/workflows/ci.yml").read_bytes() + b"\n# unreviewed workflow edit\n"
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "not an approved current dev validation shape"):
                self._release_gate(
                    config,
                    contents={("d" * 40, ".github/workflows/ci.yml"): altered},
                    attempt_jobs={(13, 1): [checks, docker]},
                )

    def test_release_gate_admits_only_the_reviewed_reuse_sources(self) -> None:
        dev_sha = "d" * 40
        paths = (".github/workflows/ci.yml", "scripts/ci_validation.py", "scripts/ci_tested_tree_admission.py", "scripts/related-tests.cjs")
        reviewed = {(dev_sha, path): (ROOT / path).read_bytes().replace(b"\r\n", b"\n") for path in paths}

        def job(number, name, steps):
            return {"id": number, "run_id": 13, "run_attempt": 1, "name": name, "conclusion": "success",
                    "steps": [{"number": index, "name": step, "conclusion": state} for index, (step, state) in enumerate(steps, 1)]}

        core = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")
        jobs = [
            job(131, "checks", [(name, "skipped") for name in core] + [("Check exact merged PR validation evidence", "success")]),
            job(132, "Real Docker lifecycle", [("Run production wrapper lifecycle tests", "success")]),
        ]
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            self._release_gate(config, contents=reviewed, attempt_jobs={(13, 1): jobs})
            for path, message in zip(paths, ("not an approved current dev validation shape", "differs from its exact reviewed blob",
                                             "differs from its exact reviewed blob", "differs from its exact reviewed blob")):
                altered = {**reviewed, (dev_sha, path): reviewed[(dev_sha, path)] + b"\n# unreviewed edit\n"}
                with self.subTest(path=path), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    self._release_gate(config, contents=altered, attempt_jobs={(13, 1): jobs})

    def test_activation_gate_retries_unanswered_reads_but_not_refusals(self) -> None:
        failure = {"workflow": "ci.yml", "runId": 1, "sha": "1" * 40}
        for errors, calls, outcome in (
            ([deploy_prod.GitHubQueryError("no answer"), dict(VALIDATION)], 2, None),
            ([deploy_prod.GitHubQueryError("no answer")] * 3, 3, "no answer"),
            ([deploy_prod.DeployProdError("known validation failure")], 1, "known validation failure"),
            ([{**VALIDATION, "supersededFailures": [failure]}], 1, "appeared after the release confirmation"),
        ):
            with self.subTest(calls=calls, outcome=outcome), TemporaryDirectory() as directory, patch.object(deploy_prod, "_assert_release_current", side_effect=errors) as current:
                invoke = lambda: deploy_prod._assert_release_current_with_retries(self._config(Path(directory)), {"targetSha": "a" * 40}, dict(VALIDATION), deploy_prod._run, sleep_fn=lambda _seconds: None)
                if outcome is None:
                    invoke()
                else:
                    with self.assertRaisesRegex(deploy_prod.DeployProdError, outcome):
                        invoke()
                self.assertEqual(current.call_count, calls)

    def test_confirmation_states_headroom_and_incomplete_or_superseded_validation(self) -> None:
        expectation = {"expected": False, "newMigrations": []}
        clean = deploy_prod._release_confirmation_prompt("a" * 40, expectation, VALIDATION)
        self.assertIn("free memory and disk", clean)
        self.assertNotIn("NOT complete", clean)
        prompt = deploy_prod._release_confirmation_prompt("a" * 40, expectation, {**VALIDATION, "devPushRuns": {"Standard CI": "pending"}, "supersededFailures": [{"workflow": "ci.yml", "runId": 77, "sha": "1" * 40}]})
        self.assertIn("NOT complete (Standard CI)", prompt)
        self.assertIn("ci.yml run 77", prompt)

    def test_release_gate_requires_same_sha_retry_check_coverage(self) -> None:
        older, dev_sha = "1" * 40, "d" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        rerun = {"status": "completed", "conclusion": "success", "run_attempt": 2}
        failed = {"status": "completed", "conclusion": "failure", "run_attempt": 1}

        def job(run_id, attempt, name, conclusion, step_name, step_conclusion):
            return {"id": run_id * 100 + attempt * 10 + (1 if name == "checks" else 2), "run_id": run_id, "run_attempt": attempt, "name": name, "conclusion": conclusion, "steps": [{"name": step_name, "conclusion": step_conclusion, "number": 1}]}

        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            covered = self._release_gate(config, dev={older: rerun, dev_sha: green}, attempt_jobs={
                (1, 1): [job(1, 1, "checks", "failure", "Test", "failure")],
                (1, 2): [job(1, 2, "checks", "success", "Test", "success"), job(1, 2, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "success")],
            })
            self.assertFalse(any(item["workflow"] == "ci.yml" for item in covered["supersededFailures"]))
            skipped = self._release_gate(config, dev={older: rerun, dev_sha: green}, attempt_jobs={
                (1, 1): [job(1, 1, "checks", "failure", "Test", "failure")],
                (1, 2): [job(1, 2, "checks", "success", "Test", "success"), job(1, 2, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "skipped")],
                (13, 1): [job(13, 1, "checks", "success", "Test", "success"), job(13, 1, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "skipped")],
            })
            self.assertTrue(any(item["workflow"] == "ci.yml" and "profile or step coverage differs" in item["reason"] for item in skipped["supersededFailures"]))
            missing = self._release_gate(config, dev={older: rerun, dev_sha: green}, attempt_jobs={
                (1, 1): [job(1, 1, "checks", "failure", "Test", "failure")],
                (1, 2): [job(1, 2, "checks", "success", "Test", "success")],
                (13, 1): [job(13, 1, "checks", "success", "Test", "success")],
            })
            self.assertTrue(any(item["workflow"] == "ci.yml" and "Real Docker lifecycle did not complete successfully" in item["reason"] for item in missing["supersededFailures"]))

            matrix_failed = job(1001, 1, "Public lifecycle integration (migration-interruption)", "failure", "Run mandatory public lifecycle integration", "failure")
            matrix_passed = job(1013, 1, "Public lifecycle integration (migration-interruption)", "success", "Run mandatory public lifecycle integration", "success")
            matrix = self._release_gate(config, dev={older: {**failed}, dev_sha: green}, attempt_jobs={(1001, 1): [matrix_failed], (1013, 1): [matrix_passed]})
            self.assertTrue(any(item["workflow"] == "runtime-artifact.yml" and "no reviewed source-to-target mapping" in item["reason"] for item in matrix["supersededFailures"]))
            wrong_leg = job(1013, 1, "Public lifecycle integration", "success", "Run mandatory public lifecycle integration", "success")
            matrix_blocked = self._release_gate(config, dev={older: failed, dev_sha: green}, attempt_jobs={(1001, 1): [matrix_failed], (1013, 1): [wrong_leg]})
            self.assertTrue(any(item["workflow"] == "runtime-artifact.yml" and "no reviewed source-to-target mapping" in item["reason"] for item in matrix_blocked["supersededFailures"]))

            same_sha = self._release_gate(config, dev={older: {"status": "completed", "conclusion": "success", "run_attempt": 2}, dev_sha: green}, attempt_jobs={
                (1001, 1): [matrix_failed], (1001, 2): [job(1001, 2, "Public lifecycle integration (migration-interruption)", "success", "Run mandatory public lifecycle integration", "success")],
            })
            self.assertFalse(any(item["workflow"] == "runtime-artifact.yml" for item in same_sha["supersededFailures"]))

    def test_release_gate_accepts_the_observed_full_runtime_artifact_retry(self) -> None:
        source_sha = "3e2e88a2e7097cad855666ac1ab1a54c8cb37287"
        runtime_workflow = ".github/workflows/runtime-artifact.yml"
        run_id = 52512455942

        def job(job_id, attempt, name, conclusion, step_name, step_conclusion):
            return {
                "id": job_id, "run_id": run_id, "run_attempt": attempt, "name": name,
                "conclusion": conclusion,
                "steps": [{"name": step_name, "conclusion": step_conclusion, "number": 1}],
            }

        first_failed = [
            job(162472923130, 2, "Validate runtime artifact bytes and provenance", "failure", "Download published artifact into a fresh job", "failure"),
            job(162473019435, 2, "Retrieve and validate runtime artifact", "failure", "Require every validation group to succeed", "failure"),
        ]
        full_retry = [
            job(162475782855, 3, "Validate runtime artifact bytes and provenance", "success", "Download published artifact into a fresh job", "success"),
            job(162483138777, 3, "Retrieve and validate runtime artifact", "success", "Require every validation group to succeed", "success"),
        ]
        attempt_two_successes = (
            (162472924959, "Build SHA-bound runtime artifact"),
            (162472925979, "Generate authenticated runtime artifact attestation"),
            (162472926016, "Coordinator integration group D"),
            (162472926210, "Public lifecycle integration (partial-history-roster)"),
            (162472926278, "Public lifecycle integration (signed-activation)"),
            (162472926666, "Public lifecycle integration (raid-noop)"),
            (162472926717, "Public lifecycle integration (interrupted-recovery)"),
            (162472926905, "Public lifecycle integration (host-transition)"),
            (162472926968, "Public lifecycle integration (interrupted-removal-recovery)"),
            (162472977946, "Genuine SSH delivery and retained-artifact offline verification"),
            (162472980125, "Public lifecycle integration"),
            (162472980546, "Coordinator integration group B"),
            (162472982749, "Public lifecycle integration (migration-interruption)"),
            (162472987544, "Coordinator integration group A"),
            (162473006201, "Coordinator integration group C"),
            (162473010498, "Public lifecycle integration (partial-history-repair)"),
        )
        attempt_three_successes = (
            (162474742152, "Build SHA-bound runtime artifact"),
            (162475646740, "Generate authenticated runtime artifact attestation"),
            (162475782909, "Genuine SSH delivery and retained-artifact offline verification"),
            (162475782955, "Coordinator integration group D"),
            (162475783045, "Coordinator integration group A"),
            (162475783049, "Coordinator integration group B"),
            (162475783095, "Public lifecycle integration (interrupted-recovery)"),
            (162475783099, "Public lifecycle integration (partial-history-repair)"),
            (162475783125, "Public lifecycle integration (migration-interruption)"),
            (162475783130, "Public lifecycle integration (signed-activation)"),
            (162475783144, "Public lifecycle integration (raid-noop)"),
            (162475783169, "Public lifecycle integration (partial-history-roster)"),
            (162475783178, "Public lifecycle integration"),
            (162475783236, "Coordinator integration group C"),
            (162475783311, "Public lifecycle integration (host-transition)"),
            (162475783350, "Public lifecycle integration (interrupted-removal-recovery)"),
        )
        first_failed.extend(job(job_id, 2, name, "success", "Complete job", "success") for job_id, name in attempt_two_successes)
        first_failed.append(job(162473112175, 2, "Publish validated production candidate handoff", "skipped", "Complete job", "skipped"))
        full_retry.extend(job(job_id, 3, name, "success", "Complete job", "success") for job_id, name in attempt_three_successes)
        full_retry.append(job(162483223915, 3, "Publish validated production candidate handoff", "skipped", "Complete job", "skipped"))
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            result = self._release_gate(config,
                dev={source_sha: {"status": "completed", "conclusion": "success", "run_attempt": 3}, "d" * 40: {"status": "completed", "conclusion": "success", "run_attempt": 1}},
                older_sha=source_sha, dev_parent=source_sha,
                run_ids={(runtime_workflow, source_sha): run_id},
                attempt_jobs={(run_id, 2): first_failed, (run_id, 3): full_retry},
            )
            self.assertFalse(any(item["workflow"] == "runtime-artifact.yml" for item in result["supersededFailures"]))

            for retry_jobs in (
                [job(162475782855, 3, "Validate runtime artifact bytes and provenance", "success", "Download published artifact into a fresh job", "skipped"), *full_retry[1:]],
                [job(162475782855, 3, "Renamed validation job", "success", "Download published artifact into a fresh job", "success"), *full_retry[1:]],
                [job(162475782855, 3, "Validate runtime artifact bytes and provenance", "failure", "Download published artifact into a fresh job", "failure"), *full_retry[1:]],
            ):
                with self.subTest(retry_jobs=retry_jobs):
                    blocked = self._release_gate(config,
                        dev={source_sha: {"status": "completed", "conclusion": "success", "run_attempt": 3}, "d" * 40: {"status": "completed", "conclusion": "success", "run_attempt": 1}},
                        older_sha=source_sha, dev_parent=source_sha,
                        run_ids={(runtime_workflow, source_sha): run_id},
                        attempt_jobs={(run_id, 2): first_failed, (run_id, 3): retry_jobs},
                    )
                    self.assertTrue(any(item["workflow"] == "runtime-artifact.yml" for item in blocked["supersededFailures"]))

            with self.assertRaisesRegex(deploy_prod.DeployProdError, "listing ended before all jobs were read"):
                self._release_gate(config,
                    dev={source_sha: {"status": "completed", "conclusion": "success", "run_attempt": 3}, "d" * 40: {"status": "completed", "conclusion": "success", "run_attempt": 1}},
                    older_sha=source_sha, dev_parent=source_sha,
                    run_ids={(runtime_workflow, source_sha): run_id},
                    attempt_jobs={(run_id, 2): first_failed, (run_id, 3): full_retry},
                    attempt_totals={(run_id, 3): len(full_retry) + 1},
                )

            wrong_run = [dict(item) for item in full_retry]
            wrong_run[0] = {**wrong_run[0], "run_id": run_id + 1}
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "job evidence does not match run"):
                self._release_gate(config,
                    dev={source_sha: {"status": "completed", "conclusion": "success", "run_attempt": 3}, "d" * 40: {"status": "completed", "conclusion": "success", "run_attempt": 1}},
                    older_sha=source_sha, dev_parent=source_sha,
                    run_ids={(runtime_workflow, source_sha): run_id},
                    attempt_jobs={(run_id, 2): first_failed, (run_id, 3): wrong_run},
                )

    def test_release_gate_covers_failed_dev_checks_under_the_current_ci_workflow(self) -> None:
        older, dev_sha = "1" * 40, "d" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        rerun = {"status": "completed", "conclusion": "success", "run_attempt": 2}
        failed = {"status": "completed", "conclusion": "failure", "run_attempt": 1}
        # The reviewed workflow itself: the blob pin test ties these bytes to the release gate.
        current = (ROOT / ".github/workflows/ci.yml").read_bytes().replace(b"\r\n", b"\n")

        def jobs(run_id, attempt, test):
            # "reused" is a tested-tree reuse run: every core step is skipped.
            core = ("Setup Node.js", "Install dependencies", "Lint", "Test", "Select PostgreSQL scenarios", "Build")
            if test == "reused":
                states = [(name, "skipped") for name in core] + [("Check exact merged PR validation evidence", "success")]
            else:
                states = [(name, test if name == "Test" else "success") for name in core]
            checks = "failure" if test == "failure" else "success"
            return [
                {"id": run_id * 100 + attempt * 10 + 1, "run_id": run_id, "run_attempt": attempt, "name": "checks", "conclusion": checks, "steps": [{"name": name, "conclusion": state, "number": index} for index, (name, state) in enumerate(states, 1)]},
                {"id": run_id * 100 + attempt * 10 + 2, "run_id": run_id, "run_attempt": attempt, "name": "Real Docker lifecycle", "conclusion": "success", "steps": [{"name": "Run production wrapper lifecycle tests", "conclusion": "success", "number": 1}]},
            ]

        def workflows(older_workflow, tip_workflow=current):
            pinned = {(dev_sha, path): (ROOT / path).read_bytes().replace(b"\r\n", b"\n") for path in (
                "scripts/ci_validation.py", "scripts/ci_tested_tree_admission.py", "scripts/related-tests.cjs")}
            return {**pinned, (older, ".github/workflows/ci.yml"): older_workflow, (dev_sha, ".github/workflows/ci.yml"): tip_workflow}

        def ci_failures(result):
            return [item for item in result["supersededFailures"] if item["workflow"] == "ci.yml"]

        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            same_sha = {"dev": {older: rerun, dev_sha: green}, "attempt_jobs": {(1, 1): jobs(1, 1, "failure"), (1, 2): jobs(1, 2, "success")}}
            descendant = {"dev": {older: failed, dev_sha: green}, "attempt_jobs": {(1, 1): jobs(1, 1, "failure"), (13, 1): jobs(13, 1, "success")}}
            for world in (same_sha, descendant):
                with self.subTest(world=world):
                    self.assertEqual(ci_failures(self._release_gate(config, contents=workflows(current), **world)), [])

            reused = {"dev": {older: failed, dev_sha: green}, "attempt_jobs": {(1, 1): jobs(1, 1, "failure"), (13, 1): jobs(13, 1, "reused")}}
            [item] = ci_failures(self._release_gate(config, contents=workflows(current), **reused))
            self.assertIn("was not executed successfully", item["reason"])

            condition = b"steps.reuse.outputs.run_reuse != 'true' && !(github.event_name"
            command = b"          npm run test\n          python -m unittest tests.test_ci_validation\n"
            for before, after in ((condition, b"steps.reuse.outputs.run_reuse == 'false' && !(github.event_name"), (command, b"          npm run test\n")):
                altered = current.replace(before, after)
                self.assertNotEqual(altered, current)
                with self.subTest(altered=after):
                    [item] = ci_failures(self._release_gate(config, contents=workflows(altered), **same_sha))
                    self.assertIn("general Test step does not match", item["reason"])

            # Coverage never crosses two workflow versions under the current condition.
            route_env = b"        env:\n          CI_VITEST_EXCLUDE: tests/deploy-prod-docker.integration.test.ts\n"
            for earlier in (current.replace(route_env, b"", 1), current.replace(condition, b"!(github.event_name"), current + b"# edit\n"):
                self.assertNotEqual(earlier, current)
                with self.subTest(earlier=len(earlier)):
                    [item] = ci_failures(self._release_gate(config, contents=workflows(earlier), **descendant))
                    self.assertRegex(item["reason"], "differs beyond|general Test step does not match")

    def test_release_gate_accepts_descendant_docker_check_and_rejects_weak_evidence(self) -> None:
        older, dev_sha = "1" * 40, "d" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        failed = {"status": "completed", "conclusion": "failure", "run_attempt": 1}

        def job(run_id, name, conclusion, step_name, step_conclusion):
            return {"id": run_id * 100 + (1 if name == "checks" else 2), "run_id": run_id, "run_attempt": 1, "name": name, "conclusion": conclusion, "steps": [{"name": step_name, "conclusion": step_conclusion, "number": 1}]}

        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            docker_failures = {older: failed, dev_sha: green}
            qualifying = self._release_gate(config, dev=docker_failures, attempt_jobs={
                (1, 1): [job(1, "checks", "success", "Test", "success"), job(1, "Real Docker lifecycle", "failure", "Run production wrapper lifecycle tests", "failure")],
                (13, 1): [job(13, "checks", "success", "Test", "success"), job(13, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "success")],
            })
            self.assertFalse(any(item["workflow"] == "ci.yml" for item in qualifying["supersededFailures"]))

            weak_cases = (
                {"attempt_jobs": {(13, 1): [job(13, "checks", "success", "Test", "skipped")]}},
                {"attempt_jobs": {(13, 1): [job(13, "checks", "success", "Test", "success"), job(13, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "skipped")]}},
                {"attempt_jobs": {(13, 1): [job(13, "checks", "success", "Test", "success")]}},
                {"attempt_jobs": {(13, 1): [job(13, "renamed checks", "success", "Test", "success")]}},
                {"attempt_jobs": {(1, 1): [job(1, "unmapped job", "failure", "Test", "failure")]}},
            )
            for overrides in weak_cases:
                with self.subTest(overrides=overrides):
                    inputs = {"dev": {older: failed, dev_sha: green}, **overrides}
                    result = self._release_gate(config, **inputs)
                    self.assertTrue(any(item["workflow"] == "ci.yml" for item in result["supersededFailures"]))
            target_workflow = (ROOT / ".github/workflows/ci.yml").read_bytes().replace(b"\r\n", b"\n")
            narrower_selection = target_workflow.replace(
                b"CI_VITEST_EXCLUDE: tests/deploy-prod-docker.integration.test.ts\n",
                b"CI_VITEST_EXCLUDE: tests/deploy-prod-docker.integration.test.ts,tests/example.test.ts\n",
            )
            same_named_green_jobs = [job(13, "checks", "success", "Test", "success"), job(13, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "success")]
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "not an approved current dev validation shape"):
                self._release_gate(config, dev={older: failed, dev_sha: green}, attempt_jobs={(13, 1): same_named_green_jobs}, contents={(dev_sha, ".github/workflows/ci.yml"): narrower_selection})
            for overrides in (
                {"dev": {older: failed, dev_sha: {**green, "event": "workflow_dispatch"}}},
                {"dev_parent": "e" * 40},
            ):
                with self.subTest(overrides=overrides), self.assertRaisesRegex(deploy_prod.DeployProdError, "no later run on a descendant"):
                    inputs = {"dev": {older: failed, dev_sha: green}, **overrides}
                    self._release_gate(config, **inputs)

    def test_release_gate_rejects_duplicate_and_incomplete_attempt_evidence(self) -> None:
        older, dev_sha = "1" * 40, "d" * 40
        green = {"status": "completed", "conclusion": "success", "run_attempt": 1}
        failed = {"status": "completed", "conclusion": "failure", "run_attempt": 1}

        def job(run_id, name, conclusion, step_name, step_conclusion, step_number=1):
            return {"id": run_id * 10 + step_number, "run_id": run_id, "run_attempt": 1, "name": name, "conclusion": conclusion, "steps": [{"name": step_name, "conclusion": step_conclusion, "number": step_number}]}

        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            checks = job(13, "checks", "success", "Test", "success")
            docker = job(13, "Real Docker lifecycle", "success", "Run production wrapper lifecycle tests", "success")
            cases = (
                ({"attempt_jobs": {(13, 1): [checks, {**checks, "id": checks["id"] + 1, "conclusion": "failure"}, docker]}}, "duplicate or incomplete job identity"),
                ({"attempt_jobs": {(13, 1): [{**checks, "steps": [*checks["steps"], {**checks["steps"][0], "number": 2}]}, docker]}}, "duplicate or incomplete (job|step) identity"),
                ({"attempt_jobs": {(13, 1): [checks, docker]}, "attempt_totals": {(13, 1): 3}}, "listing ended before all jobs were read"),
            )
            for overrides, message in cases:
                with self.subTest(message=message), self.assertRaisesRegex(deploy_prod.DeployProdError, message):
                    self._release_gate(config, dev={older: failed, dev_sha: green}, **overrides)

    def test_receiver_module_list_matches_repository_imports(self) -> None:
        scripts = ROOT / "scripts"
        for entry, expected in deploy_prod.RECEIVER_ENTRY_MODULES.items():
            pending, closure = [entry], set()
            while pending:
                name = pending.pop()
                if name in closure:
                    continue
                closure.add(name)
                for node in ast.walk(ast.parse((scripts / name).read_text(encoding="utf-8"))):
                    if isinstance(node, ast.Import):
                        pending.extend(f"{item.name}.py" for item in node.names if (scripts / f"{item.name}.py").is_file())
                    elif isinstance(node, ast.ImportFrom) and node.module and (scripts / f"{node.module}.py").is_file():
                        pending.append(f"{node.module}.py")
                    elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.endswith(".py") and "/" not in node.value and (scripts / node.value).is_file():
                        pending.append(node.value)
            with self.subTest(entry=entry):
                self.assertEqual(sorted(closure), sorted(expected))

    def test_actual_incumbent_probe_checks_drift_health_singleton_and_rollback(self) -> None:
        """Run the receiver probe in a fresh interpreter against separate installs.

        The real lifecycle, health and migration code run. Retention state, the
        Docker client and publication verification are stand-ins.
        """
        active, preparation_sha, source_sha, operation = "e" * 64, "7" * 64, "9" * 40, "activate-prior"
        container_id = "c0ffee" * 8
        started = "2026-01-01T00:00:00Z"
        runtime_payload = {"runtime_identity_sha256": active, "preparation_metadata_sha256": preparation_sha, "operation_id": operation, "build_sha": source_sha, "provenance": "application", "container_id": container_id[:12]}
        health = {"runtime": dict(runtime_payload), "database": "ok", "age": 0}
        containers = [{"Id": container_id, "Name": "/clashcookies-app", "Image": "sha256:image", "State": {"Running": True, "StartedAt": started}, "Config": {"Hostname": container_id[:12]}}]

        class Health(BaseHTTPRequestHandler):
            def do_GET(self):
                observed = datetime.now(timezone.utc) - timedelta(seconds=health["age"])
                body = json.dumps({"status": "ok", "service": "clashcookies", "checks": {"database": health["database"], "discord": "ok"}, "runtime": health["runtime"], "timestamp": observed.isoformat()}).encode("utf-8")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                return None

        # Applied after each installed module imports naturally.
        stand_ins = '''import builtins, json, os
from pathlib import Path
_world = json.loads(Path(os.environ["CC_TEST_WORLD"]).read_text(encoding="utf-8"))
_import = builtins.__import__
class _Store:
    def __init__(self, root, **_kwargs):
        self.root = Path(root)
    def load(self):
        return _world["state"]
    def legacy_baseline_status(self):
        return {}
class _Docker:
    def container_ids(self, **kwargs):
        name = kwargs.get("name")
        return [item["Id"] for item in _world["containers"] if name is None or item["Name"].lstrip("/") == name]
    def inspect_container(self, container, **_kwargs):
        return next(item for item in _world["containers"] if item["Id"] == container)
def _hooked(name, *args, **kwargs):
    module = _import(name, *args, **kwargs)
    if name == "durable_artifact_retention":
        module.RetentionStore = _Store
    elif name == "immutable_runtime_lifecycle":
        module.DockerClient = _Docker
    elif name == "production_wrapper_immutable_runtime":
        module._rollback_target_metadata = lambda *_args: {"name": "synthetic"}
    return module
builtins.__import__ = _hooked
'''

        server = ThreadingHTTPServer(("127.0.0.1", 0), Health)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with TemporaryDirectory() as directory:
                root = Path(directory)
                config, candidate, _ = self._fixture(root / "local", "incumbent-probe")
                installs = {"adapter": ("production_wrapper_immutable_runtime.py", "production_workflow_dispatch.py"), "preparation": ("immutable_runtime_preparation.py",), "delivery": ("trusted_ssh_artifact_delivery.py",)}
                for install, entries in installs.items():
                    (root / install).mkdir()
                    for entry in entries:
                        for name in deploy_prod.RECEIVER_ENTRY_MODULES[entry]:
                            shutil.copyfile(ROOT / "scripts" / name, root / install / name)
                # No blanket duplication: the adapter install has no delivery sender.
                self.assertFalse((root / "adapter" / "trusted_ssh_artifact_delivery.py").exists())
                prepared = root / "prepared"
                runtime = prepared / f"candidate-{active}" / "runtime"
                migration = runtime / "prisma" / "migrations" / "20260101000000_base"
                migration.mkdir(parents=True)
                (migration / "migration.sql").write_text("SELECT 1;\n", encoding="utf-8")
                (runtime / "prisma" / "schema.prisma").write_text("// schema\n", encoding="utf-8")
                config.receiver["host_port"] = server.server_address[1]
                observation = {"evidence": {"container_id": container_id, "image_id": "sha256:image", "health": {"runtime": runtime_payload}}}
                state = {"active_release": active, "activation_operations": {operation: {"candidate_release": active, "phase": "successful-activation", "observations": {"candidate-health-verified": observation}}}}

                def blob(name: str) -> str:
                    data = (ROOT / "scripts" / name).read_bytes()
                    return hashlib.sha1(b"blob " + str(len(data)).encode("ascii") + bytes(1) + data).hexdigest()

                pins = {name: blob(name) for name in deploy_prod.RECEIVER_MODULES}

                def remote(_config, command, _runner, **kwargs):
                    arguments = json.loads(command[-1])
                    # The fixture config requires POSIX receiver paths; point the
                    # probe at the disposable local installs instead.
                    arguments.update({"adapterScript": str(root / "adapter" / "production_wrapper_immutable_runtime.py"), "preparationScript": str(root / "preparation" / "immutable_runtime_preparation.py"), "preparedRoot": str(prepared), "publicationRoot": str(root / "publication"), "repositoryRoot": str(root)})
                    world = root / "world.json"
                    world.write_text(json.dumps({"state": state, "containers": containers}), encoding="utf-8")
                    environment = {**os.environ, "PYTHONPATH": str(root / "delivery"), "CC_TEST_WORLD": str(world), "PYTHONDONTWRITEBYTECODE": "1"}
                    result = subprocess.run([sys.executable, "-", json.dumps(arguments)], input=stand_ins + kwargs["input_text"], cwd=root, env=environment, capture_output=True, text=True, timeout=90)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return deploy_prod.CommandResult(0, result.stdout, "")

                def inspect():
                    with patch.object(deploy_prod, "_receiver_module_pins", return_value=pins), patch.object(deploy_prod, "_remote", side_effect=remote):
                        return self.real_inspect_incumbent(config, candidate, lambda *_args, **_kwargs: deploy_prod.CommandResult(0))

                evidence = inspect()
                self.assertEqual(evidence["status"], "PASS")
                self.assertEqual((evidence["incumbent"]["release"], evidence["incumbent"]["sourceSha"]), (active, source_sha))
                self.assertEqual(evidence["incumbent"]["migrationNames"], ["20260101000000_base"])
                for install, name in (("delivery", "trusted_ssh_artifact_delivery.py"), ("preparation", "runtime_artifact_provenance.py"), ("adapter", "migration_compatibility.py")):
                    path = root / install / name
                    original = path.read_bytes()
                    path.write_bytes(original + b"# drift\n")
                    with self.subTest(drift=install), self.assertRaisesRegex(deploy_prod.DeployProdError, f"BLOCKED.*{name}"):
                        inspect()
                    path.write_bytes(original)
                for field, value in (("operation_id", "activate-other"), ("preparation_metadata_sha256", "8" * 64), ("build_sha", "8" * 40), ("container_id", "f" * 12), ("provenance", "fixture"), ("runtime_identity_sha256", "f" * 64)):
                    health["runtime"] = {**runtime_payload, field: value}
                    with self.subTest(health=field), self.assertRaisesRegex(deploy_prod.DeployProdError, "canonical identity-bound"):
                        inspect()
                health["runtime"] = dict(runtime_payload)
                for field, value in (("database", "error"), ("age", 600)):
                    previous, health[field] = health[field], value
                    with self.subTest(health=field), self.assertRaisesRegex(deploy_prod.DeployProdError, "canonical identity-bound"):
                        inspect()
                    health[field] = previous
                # A healthy-looking container that is not the durably recorded one.
                observation["evidence"]["container_id"] = "b" * 48
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "canonical identity-bound"):
                    inspect()
                observation["evidence"]["container_id"] = container_id
                containers.append({"Id": "second", "Name": "/clashcookies-old", "State": {"Running": False}, "Config": {"Image": "clashcookies:old"}})
                with self.assertRaisesRegex(deploy_prod.DeployProdError, r"single running application runtime could not be proven: .*application occupants: .*clashcookies-old\(second,unknown,restart=no,evidence=image-name\)"):
                    inspect()
                containers.pop()
                shutil.rmtree(runtime)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "retained publication or runtime material"):
                    inspect()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

    def test_candidate_migration_inputs_come_from_the_verified_artifact(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            _config, candidate, _ = self._fixture(root / "local", "artifact-migrations")
            source = root / "source"
            migration = source / "prisma" / "migrations" / "20260101000000_base"
            migration.mkdir(parents=True)
            (migration / "migration.sql").write_bytes(b"SELECT 1;\n")
            (source / "prisma" / "schema.prisma").write_bytes(b"// schema\n")
            archive = root / "runtime.tar.gz"
            with tarfile.open(archive, "w:gz") as output:
                output.add(source / "prisma", arcname="prisma")
            with zipfile.ZipFile(candidate["serviceZip"], "w") as service:
                service.write(archive, candidate["identity"].archive_name)
            summary = self.real_candidate_migration_summary(candidate)
            inventory = deploy_prod.migrations.migration_inventory(source)
            self.assertEqual(summary["inventorySha256"], deploy_prod.migrations.inventory_digest(inventory))
            self.assertEqual(summary["schemaSha256"], deploy_prod.migrations.schema_digest(source))
            candidate["serviceZip"].write_bytes(b"not a zip")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "could not be read"):
                self.real_candidate_migration_summary(candidate)

    def test_concurrent_same_sha_request_bound_dispatches_are_ambiguous(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "a" * 40
            created = "2999-01-01T00:00:00Z"
            rows = [{"databaseId": 11, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-test"}, {"databaseId": 12, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-test"}]
            calls = {"list": 0, "watch": 0}
            def runner(command, **_kwargs):
                if len(command) > 2 and command[1:3] == ["run", "list"]:
                    calls["list"] += 1
                    return deploy_prod.CommandResult(0, json.dumps([] if calls["list"] == 1 else rows), "")
                if len(command) > 1 and command[1:3] == ["workflow", "run"]:
                    return deploy_prod.CommandResult(0, "", "")
                if len(command) > 2 and command[1:3] == ["run", "watch"]:
                    calls["watch"] += 1
                    return deploy_prod.CommandResult(0, "", "")
                raise AssertionError(command)
            with patch.object(deploy_prod.time, "monotonic", side_effect=[0.0, 0.0]), self.assertRaisesRegex(deploy_prod.DeployProdError, "ambiguous"):
                deploy_prod._dispatch_workflow(config, "activate-test", target, runner, sleep_fn=lambda _seconds: None)
            self.assertEqual(calls["watch"], 0)

    def _valid_retained_context(self, identity: provenance.TrustedReleaseIdentity, standard_run: dict[str, int]) -> dict[str, object]:
        created = "2026-12-02T00:00:00Z"
        started = "2026-12-02T00:01:00Z"
        job_started = "2026-12-02T00:02:00Z"
        completed = "2026-12-02T00:03:00Z"
        updated = "2026-12-02T00:10:00Z"
        verification_completed = "2026-12-02T00:11:00Z"
        standard_jobs = []
        for index, (name, step_names) in enumerate(sorted(provenance.STANDARD_CI_REQUIRED_JOBS.items()), start=1):
            standard_jobs.append({"id": 800000 + index, "runId": standard_run["id"], "runAttempt": standard_run["attempt"], "headSha": identity.source_sha, "name": name, "status": "completed", "conclusion": "success", "startedAt": job_started, "completedAt": completed, "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in sorted(step_names)]})
        candidate_jobs = []
        for index, (name, step_names) in enumerate(sorted(provenance.CANDIDATE_REQUIRED_JOBS.items()), start=1):
            steps = [{"name": step, "status": "completed", "conclusion": "success"} for step in sorted(step_names)]
            steps.extend({"name": step, "status": "completed", "conclusion": "skipped"} for step in sorted(provenance.CANDIDATE_DEVELOPMENT_ONLY_SKIPPED_STEPS.get(name, set())))
            candidate_jobs.append({"id": 810000 + index, "runId": identity.run_id, "runAttempt": identity.run_attempt, "headSha": identity.source_sha, "name": name, "status": "completed", "conclusion": "success", "startedAt": job_started, "completedAt": completed, "steps": steps})
        return {"contract": provenance.CANDIDATE_VERIFICATION_CONTEXT_CONTRACT, "version": provenance.CANDIDATE_VERIFICATION_CONTEXT_VERSION, "authoritative": False, "independentlyCompleted": True, "workflowProfile": provenance.PRODUCTION_CANDIDATE_PROFILE, "standardCi": {"workflow": provenance.STANDARD_CI_WORKFLOW, "runId": standard_run["id"], "runAttempt": standard_run["attempt"], "sourceSha": identity.source_sha, "status": "completed", "conclusion": "success", "createdAt": created, "startedAt": started, "updatedAt": updated, "jobs": standard_jobs}, "identitySha256": provenance._identity_fingerprint(identity), "sourceSha": identity.source_sha, "artifactClass": identity.artifact_class, "run": {"id": identity.run_id, "attempt": identity.run_attempt, "status": "completed", "conclusion": "success", "createdAt": created, "startedAt": started, "updatedAt": updated, "jobCompletionBoundary": completed}, "jobs": candidate_jobs, "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "synthetic-official-verifier", "verifierVersion": "1", "subjectDigest": identity.archive_sha256}, "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True}, "workflowIdentity": {"producerWorkflow": identity.producer_workflow, "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"}, "verificationCompletedAt": verification_completed}

    def _narrow_dispatch_fixture(self, root: Path, operation_id: str):
        config, candidate, _private_key = self._fixture(root, operation_id)
        candidate_context = self._valid_retained_context(candidate["identity"], candidate["standardCiRun"])
        provenance.validate_candidate_verification_context(candidate_context, candidate["identity"])
        candidate["contextPath"].write_bytes(provenance._canonical_json(candidate_context) + b"\n")
        candidate["verificationContext"] = candidate_context
        candidate["contextDigest"] = hashlib.sha256(candidate["contextPath"].read_bytes()).hexdigest()
        candidate["preparationMetadataSha256"] = "d" * 64
        binding, binding_digest = self._binding(candidate, operation_id)
        binding = {key: value for key, value in binding.items() if key != "migration"}
        binding["destination"] = str(root / "terminal-prepared")
        binding_digest = activation.activation_binding_digest(binding)
        workspace = config.custody_path("workspace") / operation_id
        workspace.mkdir()
        (workspace / "candidate-identity.json").write_bytes(provenance._canonical_json(provenance._authorization_identity_payload(candidate["identity"])) + b"\n")
        (workspace / "verification-context.json").write_bytes(candidate["contextPath"].read_bytes())
        (workspace / "artifact-service.zip").write_bytes(candidate["serviceZip"].read_bytes())
        (workspace / "attestation-bundle.json").write_bytes(candidate["attestation"].read_bytes())
        delivery = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=f"delivery-{operation_id}", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at="2026-12-02T00:00:00Z", config=config, workspace=workspace, runner=deploy_prod._run)
        activation_file = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, runner=deploy_prod._run)
        request = deploy_prod._build_request(config, candidate, delivery, activation_file, operation_id, operation_id, binding)
        request_path = workspace / "activation-request.json"
        deploy_prod._write_json(request_path, request)
        deploy_prod._write_json(workspace / "activation-binding.json", binding)
        deploy_prod._write_json(workspace / "delivery-result.json", {"status": "published", "identitySha256": candidate["identityDigest"]})
        manifest = {"phase": "reconciliation-required", "uncertainFromPhase": "activation-dispatched", "operationId": operation_id, "retryKey": operation_id, "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "candidateRun": candidate["candidateRun"], "standardCiRun": candidate["standardCiRun"], "preparationMetadataSha256": candidate["preparationMetadataSha256"], "activationBindingSha256": binding_digest, "deliveryAuthorization": str(delivery), "activationAuthorization": str(activation_file), "request": str(request_path), "mutationStarted": True}
        manifest_path = workspace / "orchestration.json"
        deploy_prod._write_json(manifest_path, manifest)
        return config, candidate, manifest_path, manifest, binding, binding_digest

    def _actual_terminal_remote(self, root: Path, config: deploy_prod.DeployConfig, candidate: dict[str, object], binding: dict[str, object], operation_id: str):
        import durable_artifact_retention as retention
        import immutable_runtime_lifecycle as lifecycle
        import production_wrapper_immutable_runtime as wrapper
        from types import SimpleNamespace

        identity = candidate["identity"]
        identity_sha = str(candidate["identityDigest"])
        metadata_sha = str(candidate["preparationMetadataSha256"])
        workspace = config.custody_path("workspace") / operation_id
        request_root = root / "receiver-requests"
        request_dir = request_root / operation_id
        publication = root / "terminal-publication"
        repository = root / "terminal-repository"
        prepared = root / "terminal-prepared"
        trusted_root = root / "terminal-trusted-root.jsonl"
        journal_root = root / "terminal-journal"
        legacy_source = root / "terminal-legacy"
        request_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        request_root.chmod(0o700)
        for path in (request_dir, publication, repository, prepared, journal_root):
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
            path.chmod(0o700)
        trusted_root.write_text("synthetic trusted root\n", encoding="utf-8")
        trusted_root.chmod(0o600)
        legacy_source.write_text("legacy baseline\n", encoding="utf-8")
        legacy_source.chmod(0o600)
        context = candidate["verificationContext"]
        retained = publication / f"release-{identity_sha}"
        retained.mkdir(mode=0o700)
        (retained / "independent-verification-context.json").write_bytes(provenance._canonical_json(context) + b"\n")
        (retained / "independent-verification-context.json").chmod(0o600)

        manifest = json.loads((workspace / "orchestration.json").read_text(encoding="utf-8"))
        delivery_envelope = deploy_prod._read_canonical_json(Path(manifest["deliveryAuthorization"]), "delivery authorization")
        activation_envelope = deploy_prod._read_canonical_json(Path(manifest["activationAuthorization"]), "activation authorization")
        request = deploy_prod._read_canonical_json(Path(manifest["request"]), "activation request")
        terminal_policy = root / "terminal-policy.json"
        request["runtime"].update({"publicationRoot": str(publication), "preparedRoot": str(prepared), "repositoryRoot": str(repository), "trustedRoot": str(trusted_root), "activationJournal": str(journal_root), "authorizationPolicy": str(terminal_policy)})
        terminal_policy.write_text("{}\n", encoding="utf-8")
        terminal_policy.chmod(0o600)
        request_path = request_dir / "request.json"
        deploy_prod._write_json(request_path, request)
        request_path.chmod(0o600)
        (request_dir / "activation-authorization.json").write_bytes(provenance._canonical_json(activation_envelope) + b"\n")
        (request_dir / "activation-authorization.json").chmod(0o600)

        allowlist_path = config.operator_path("allowlist")
        public_key = config.operator_path("signing_public_key")
        self.assertIsNotNone(allowlist_path)
        self.assertIsNotNone(public_key)
        allowlist = provenance.authorization_revision_allowlist_from_json(deploy_prod._read_canonical_json(allowlist_path, "revision allowlist"))
        trust = provenance.AuthorizationTrustConfig(public_key, str(config.local["signing_key_id"]), str(config.local["signing_key_fingerprint"]), repository)
        journal = provenance.AuthorizationReplayJournal(journal_root, repository_root=repository, development_mode=True)
        now = datetime.now(timezone.utc)
        journal.reserve(activation_envelope, identity, allowlist, trust, operation="activation-forward", now=now)
        journal.consume(activation_envelope, identity, allowlist, trust, operation="activation-forward", now=now)
        consumed = journal.inspect_consumed_record(operation_id, record_sha256=activation.authorization_record_digest(activation_envelope), retry_key=operation_id, scope="activation-forward", operation="activation-forward")
        migration = {"required": False, "candidate_inventory_sha256": "b" * 64, "incumbent_inventory_sha256": "b" * 64, "candidate_schema_sha256": "b" * 64, "incumbent_schema_sha256": "b" * 64, "incumbent_runtime_integrity_sha256": "b" * 64, "database_identity_sha256": None, "rollback_compatibility_sha256": "b" * 64, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}
        operation = {"operation_id": operation_id, "retry_key": operation_id, "candidate_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "incumbent_release": binding["incumbent_release"], "previous_known_good_release": binding["previous_known_good_release"], "rollback_target": binding["rollback_target"], "expected_pointer_generation": binding["expected_pointer_generation"], "phase": "successful-activation", "migration": migration, "execution_mode": "operational", "observations": {"candidate-health-verified": {"outcome": "healthy", "evidence": {"operation_id": operation_id, "subject_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "image_id": "sha256:image"}}}, "authorization_record_sha256": consumed["record_sha256"], "forward_consumption": {"operation_id": operation_id, "candidate_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "record_sha256": consumed["record_sha256"], "authorization_id": operation_id, "retry_key": operation_id, "scope": "activation-forward", "state": "consumed", "pointer_generation": binding["expected_pointer_generation"], "observed_at": now.isoformat().replace("+00:00", "Z")}, "rollback_consumption": None, "delivery_consumption": None}

        class Store:
            root = publication
            repository_root = repository

            def assert_host_operations_permitted(self, **kwargs):
                return None

            def load(self):
                return {"active_release": identity_sha, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "pointer_generation": binding["expected_pointer_generation"] + 1, "activation_operations": {operation_id: operation}}

            def legacy_baseline_status(self):
                return {"status": "preserved-verified"}

            def _authority_from_journal(self, **kwargs):
                entry = journal.inspect_consumed_record(kwargs["authorization_id"], record_sha256=kwargs["record_sha256"], retry_key=kwargs["retry_key"], scope=kwargs["scope"], operation=kwargs["operation"])
                return retention.RetentionStore._authority_from_replay_entry(entry, operation_id=kwargs["operation_id"], candidate_release=kwargs["candidate_release"], preparation_metadata_sha256=kwargs["preparation_metadata_sha256"], pointer_generation=kwargs["pointer_generation"], expected_scope=kwargs["scope"], expected_state=kwargs["state"], expected_record_sha256=kwargs["record_sha256"], expected_authorization_id=kwargs["authorization_id"], expected_retry_key=kwargs["retry_key"])

        store = Store()
        tx = activation.ActivationTransaction(store, prepared_root=prepared, deployment_lock_file=root / "terminal-deployment.lock", journal=journal, delivery_journal=journal, delivery_envelope=delivery_envelope, trust=trust, revision_allowlist=allowlist, authorization_allowlist_path=allowlist_path, trusted_root=trusted_root, trusted_root_version=str(config.receiver["trusted_root_version"]), run_metadata={"synthetic": True})
        tx.admit_prepared_material = lambda *_args, **_kwargs: SimpleNamespace(preparation_metadata_sha256=metadata_sha)
        tx._operation_binding(operation)

        class Docker:
            def container_ids(self, **_kwargs):
                return ["container"]

        class Coordinator:
            def __init__(self, _transaction, _config):
                self.docker = Docker()

            def _candidate_contract(self, *_args, **_kwargs):
                return SimpleNamespace(image_id="sha256:image", command=["node", "dist/ClashCookies.js"])

            def _inspect_exact(self, *_args, **_kwargs):
                return ({"Id": "container"}, {"container_id": "container"})

            def _assert_singleton(self, **_kwargs):
                return None

            def _health(self, *_args, **_kwargs):
                return {"runtime": {"runtime_identity_sha256": identity_sha, "preparation_metadata_sha256": metadata_sha, "operation_id": operation_id, "build_sha": identity.source_sha}}

            def _assert_migration_database_compatibility(self, *_args, **_kwargs):
                return None

        environment = {"CC_RECEIVER_MODULE_ROOT": str(ROOT / "scripts"), "CC_IMMUTABLE_RUNTIME_REQUEST_ID": operation_id, "CC_IMMUTABLE_RUNTIME_REQUEST_ROOT": str(request_root), "CC_IMMUTABLE_RUNTIME_OPERATION_ID": operation_id, "CC_IMMUTABLE_RUNTIME_RETRY_KEY": operation_id, "CC_IMMUTABLE_RUNTIME_IDENTITY_SHA256": identity_sha, "CC_IMMUTABLE_RUNTIME_PREPARATION_METADATA_SHA256": metadata_sha, "CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA": identity.source_sha, "CC_IMMUTABLE_RUNTIME_APPROVED_BINDING_SHA256": activation.activation_binding_digest(binding), "CC_IMMUTABLE_RUNTIME_EXPECTED_POINTER_GENERATION": str(binding["expected_pointer_generation"]), "CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT": str(publication), "CC_IMMUTABLE_RUNTIME_PREPARED_ROOT": str(prepared), "CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT": str(repository), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT": str(trusted_root), "CC_RECEIVER_TRUSTED_ROOT": str(trusted_root), "CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION": str(config.receiver["trusted_root_version"]), "CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL": str(journal_root), "CC_RECEIVER_ACTIVATION_JOURNAL": str(journal_root), "CC_RECEIVER_AUTHORIZATION_POLICY": str(root / "terminal-policy.json"), "CC_IMMUTABLE_RUNTIME_LEGACY_SOURCE_FILE": str(legacy_source), "DEPLOY_LOCK_FILE": str(root / "terminal-deployment.lock"), "DEPLOY_RUNTIME_ENV_FILE": str(root / "terminal-runtime.env"), "CC_IMMUTABLE_RUNTIME_CONTAINER_NAME": "clashcookies-app", "CC_IMMUTABLE_RUNTIME_NETWORK": "bridge", "CC_IMMUTABLE_RUNTIME_HOST_PORT": "8085", "CC_IMMUTABLE_RUNTIME_HEALTH_PATH": "/healthz"}

        def remote(_config, _command, _runner, **_kwargs):
            output = io.StringIO()
            try:
                with patch.dict(os.environ, environment, clear=False), patch.object(wrapper, "_transaction", return_value=(tx, lifecycle.LifecycleConfig(container_name="clashcookies-app", network="bridge", host_port=8085, env_file=None, health_path="/healthz", health_provenance="application", stop_timeout_seconds=20, docker_timeout_seconds=15, health_timeout_seconds=1, poll_interval_seconds=0.01), contextlib.ExitStack(), dict(identity.__dict__), activation_envelope, store)), patch.object(lifecycle, "ImmutableRuntimeLifecycle", Coordinator), contextlib.redirect_stdout(output):
                    exec(deploy_prod._VERIFY_PROBE, {"__name__": "__main__"})
            finally:
                journal.close()
            return deploy_prod.CommandResult(0, output.getvalue(), "")

        return remote

    def test_narrow_continuation_uses_published_request_and_missing_receipt(self) -> None:
        with TemporaryDirectory() as directory:
            operation_id = "activate-missing-receipt"
            config, candidate, manifest_path, manifest, binding, binding_digest = self._narrow_dispatch_fixture(Path(directory), operation_id)
            row = {"databaseId": 41, "headSha": candidate["targetSha"], "status": "queued", "conclusion": None, "createdAt": "2999-01-01T00:00:00Z", "workflowName": "Deploy Production", "displayTitle": f"Deploy Production {operation_id}"}
            metadata = {"id": 41, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": candidate["targetSha"], "status": "completed", "conclusion": "success", "run_attempt": 1, "created_at": row["createdAt"], "updated_at": row["createdAt"], "display_title": row["displayTitle"]}
            def runner(command, **_kwargs):
                if command[1:3] == ["run", "list"]:
                    return deploy_prod.CommandResult(0, json.dumps([row]), "")
                if command[1:3] == ["run", "watch"]:
                    return deploy_prod.CommandResult(0, "", "")
                if command[1] == "api":
                    return deploy_prod.CommandResult(0, json.dumps(metadata), "")
                if command[1:3] == ["workflow", "run"]:
                    self.fail("uncertain continuation must not redispatch")
                raise AssertionError(command)
            actual_terminal_remote = self._actual_terminal_remote(Path(directory), config, candidate, binding, operation_id)
            with patch.object(deploy_prod, "_remote", side_effect=actual_terminal_remote):
                self.assertEqual(deploy_prod.deploy(config, runner=runner, input_fn=lambda prompt: self.fail(prompt)), deploy_prod.EXIT_OK)
            updated = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(updated["phase"], "verified")
            self.assertFalse((manifest_path.parent / "activation-dispatch-receipt.json").exists())
            self.assertTrue((manifest_path.parent / "continuation-dispatch-observation.json").is_file())

    def test_continuation_warns_when_retained_evidence_cannot_be_validated(self) -> None:
        for broken in ("delivery-result.json", "activation-binding.json"):
            with self.subTest(broken=broken), TemporaryDirectory() as directory:
                config, _candidate, manifest_path, _manifest, _binding, _digest = self._narrow_dispatch_fixture(Path(directory), "activate-broken-evidence")
                (manifest_path.parent / broken).write_text("{}", encoding="utf-8")
                before = manifest_path.read_bytes()
                stderr = io.StringIO()
                runner = lambda command, **_kwargs: self.fail(f"no workflow command may run: {command}")
                with contextlib.redirect_stderr(stderr), self.assertRaises(Exception):
                    deploy_prod.deploy(config, runner=runner, input_fn=lambda prompt: self.fail(prompt))
                self.assertIn("production may be unavailable", stderr.getvalue())
                self.assertEqual(manifest_path.read_bytes(), before)

    def test_narrow_continuation_refuses_ambiguous_existing_workflow_without_redispatch(self) -> None:
        with TemporaryDirectory() as directory:
            operation_id = "activate-ambiguous-existing"
            config, candidate, manifest_path, manifest, binding, binding_digest = self._narrow_dispatch_fixture(Path(directory), operation_id)
            rows = [{"databaseId": 51, "headSha": candidate["targetSha"], "status": "queued", "conclusion": None, "createdAt": "2999-01-01T00:00:00Z", "workflowName": "Deploy Production", "displayTitle": f"Deploy Production {operation_id}"}, {"databaseId": 52, "headSha": candidate["targetSha"], "status": "queued", "conclusion": None, "createdAt": "2999-01-01T00:00:00Z", "workflowName": "Deploy Production", "displayTitle": f"Deploy Production {operation_id}"}]
            calls = {"dispatch": 0}
            def runner(command, **_kwargs):
                if command[1:3] == ["run", "list"]:
                    return deploy_prod.CommandResult(0, json.dumps(rows), "")
                if command[1:3] == ["workflow", "run"]:
                    calls["dispatch"] += 1
                raise AssertionError(command)
            retained = {**candidate, "binding": binding, "bindingDigest": binding_digest, "deliveryPath": Path(manifest["deliveryAuthorization"]), "activationPath": Path(manifest["activationAuthorization"])}
            with patch.object(deploy_prod, "_load_dispatch_candidate", return_value=retained):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "ambiguous"):
                    deploy_prod.deploy(config, runner=runner, input_fn=lambda _prompt: "y")
            self.assertEqual(calls["dispatch"], 0)
            self.assertEqual(json.loads(manifest_path.read_text(encoding="utf-8"))["phase"], "reconciliation-required")

    def test_activation_request_validation_keeps_standard_ci_distinct_from_producer(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _manifest_path, manifest, binding, _binding_digest = self._narrow_dispatch_fixture(Path(directory), "activate-request-identity")
            delivery = deploy_prod._read_canonical_json(Path(manifest["deliveryAuthorization"]), "delivery authorization")
            activation_envelope = deploy_prod._read_canonical_json(Path(manifest["activationAuthorization"]), "activation authorization")
            request = deploy_prod._read_canonical_json(Path(manifest["request"]), "activation request")
            deploy_prod._validate_activation_request_binding(request, candidate, manifest["operationId"], manifest["retryKey"], binding, delivery_envelope=delivery, activation_envelope=activation_envelope)
            request["approvedMain"]["standardCi"]["runId"] = candidate["candidateRun"]["id"]
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "distinct"):
                deploy_prod._validate_activation_request_binding(request, candidate, manifest["operationId"], manifest["retryKey"], binding, delivery_envelope=delivery, activation_envelope=activation_envelope)

    def test_unresolved_prior_operation_blocks_new_deploy(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, _candidate, _ = self._fixture(root)
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir()
            (prior / "orchestration.json").write_text(json.dumps({"phase": "reconciliation-required", "operationId": "activate-prior"}), encoding="utf-8")
            with patch.object(deploy_prod, "resolve_candidate", side_effect=AssertionError("candidate resolution must not run")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "unresolved"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(1), input_fn=lambda _prompt: "y")

    def test_pre_mutation_interruption_allows_a_new_safe_retry(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "pre-mutation-retry")
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir()
            original = {"phase": "candidate-verified", "operationId": "activate-prior", "targetSha": candidate["targetSha"], "mutationStarted": False}
            deploy_prod._write_json(prior / "orchestration.json", original)
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value=dict(PASSING_POLICY)):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "declined"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "n")
            self.assertEqual(json.loads((prior / "orchestration.json").read_text(encoding="utf-8")), original)
            manifests = list(config.custody_path("workspace").glob("activate-*/orchestration.json"))
            self.assertEqual(len(manifests), 2)
            self.assertTrue(any(json.loads(path.read_text(encoding="utf-8")).get("mutationStarted") is False for path in manifests if path != prior / "orchestration.json"))

    def test_manifest_rejects_non_boolean_mutation_started(self) -> None:
        for value in ("false", 0, 1, None, []):
            with self.subTest(value=repr(value)), TemporaryDirectory() as directory:
                config, _candidate, _ = self._fixture(Path(directory), f"malformed-{type(value).__name__}")
                prior = config.custody_path("workspace") / "activate-prior"
                prior.mkdir()
                deploy_prod._write_json(prior / "orchestration.json", {"phase": "candidate-verified", "operationId": "activate-prior", "mutationStarted": value})
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "mutationStarted must be boolean"):
                    deploy_prod._find_dispatch_operation(config.custody_path("workspace"))

    def test_legacy_safe_manifest_without_mutation_started_remains_retryable(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "legacy-safe")
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir()
            original = {"phase": "candidate-verified", "operationId": "activate-prior", "targetSha": candidate["targetSha"]}
            deploy_prod._write_json(prior / "orchestration.json", original)
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value=dict(PASSING_POLICY)):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "declined"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "n")
            self.assertEqual(json.loads((prior / "orchestration.json").read_text(encoding="utf-8")), original)
            new_manifests = [path for path in config.custody_path("workspace").glob("activate-*/orchestration.json") if path != prior / "orchestration.json"]
            self.assertEqual(len(new_manifests), 1)
            self.assertIs(json.loads(new_manifests[0].read_text(encoding="utf-8"))["mutationStarted"], False)

    def test_manifest_mutation_started_contradictions_block(self) -> None:
        cases = (("safe-phase-marked-mutated", {"phase": "candidate-verified", "mutationStarted": True}), ("dispatch-phase-marked-unmutated", {"phase": "activation-dispatched", "mutationStarted": False}))
        for nonce, value in cases:
            with self.subTest(case=nonce), TemporaryDirectory() as directory:
                config, _candidate, _ = self._fixture(Path(directory), nonce)
                prior = config.custody_path("workspace") / "activate-prior"
                prior.mkdir()
                deploy_prod._write_json(prior / "orchestration.json", {**value, "operationId": "activate-prior"})
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "contradict"):
                    deploy_prod._find_dispatch_operation(config.custody_path("workspace"))

    def test_unknown_or_contradictory_manifest_blocks_fresh_retry(self) -> None:
        cases = (("unknown-phase", {"phase": "future-phase", "mutationStarted": False}, "unknown"), ("contradictory-pre-mutation", {"phase": "candidate-verified", "mutationStarted": True}, "contradicts"), ("contradictory-dispatch", {"phase": "activation-dispatched", "mutationStarted": False}, "contradictory"))
        for nonce, value, marker in cases:
            with self.subTest(case=nonce), TemporaryDirectory() as directory:
                config, _candidate, _ = self._fixture(Path(directory), nonce)
                prior = config.custody_path("workspace") / "activate-prior"
                prior.mkdir()
                value = {**value, "operationId": "activate-prior"}
                deploy_prod._write_json(prior / "orchestration.json", value)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, marker):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: self.fail("unsafe manifest must block before fresh retry"), input_fn=lambda _prompt: "y")

    def test_declined_prerequisite_is_terminal_and_allows_a_subsequent_attempt(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "decline-retry")
            calls = {"resolve": 0}
            def resolve(_config, _workspace, _runner, **_kwargs):
                calls["resolve"] += 1
                return candidate
            with patch.object(deploy_prod, "resolve_candidate", side_effect=resolve), patch.object(deploy_prod, "_verify_receiver_revision_policy", side_effect=lambda *_args: dict(PASSING_POLICY)):
                for _attempt in range(2):
                    with self.assertRaisesRegex(deploy_prod.DeployProdError, "declined the release confirmation"):
                        deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "n")
            self.assertEqual(calls["resolve"], 2)
            manifests = list((Path(directory) / "workspace").glob("activate-*/orchestration.json"))
            self.assertEqual(len(manifests), 2)
            self.assertTrue(all(json.loads(path.read_text(encoding="utf-8"))["phase"] == "declined" for path in manifests))

    def test_same_candidate_after_mutation_refuses_before_signing(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "same-candidate")
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir(parents=True)
            deploy_prod._write_json(prior / "orchestration.json", {"phase": "manual-reconciled", "operationId": "activate-prior", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "mutationStarted": True})
            original_prior = json.loads((prior / "orchestration.json").read_text(encoding="utf-8"))
            candidate_b = dict(candidate)
            candidate_b["targetSha"] = "b" * 40
            prompts: list[str] = []
            with patch.object(deploy_prod, "resolve_candidate", side_effect=[candidate, candidate_b]), patch.object(deploy_prod, "_prepare_authorization", side_effect=AssertionError("signing must not run")), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"status": "PASS", "policySha256": "a" * 64, "allowlistSha256": "b" * 64, "allowlistReady": True, "publicationName": f"release-{candidate_b['identityDigest']}", "publicationAbsent": True, "expectationSelection": "operation-specific", "expectationRoot": "/srv/expectations/.candidate-expectations"}):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "same-candidate deployment"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y")
                attempts = [path for path in config.custody_path("workspace").glob("activate-*/orchestration.json") if path.parent.name != "activate-prior"]
                self.assertEqual(len(attempts), 1)
                refused = json.loads(attempts[0].read_text(encoding="utf-8"))
                self.assertEqual(refused["phase"], "declined")
                self.assertFalse(refused["mutationStarted"])
                self.assertEqual(json.loads((prior / "orchestration.json").read_text(encoding="utf-8")), original_prior)
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "release confirmation"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda prompt: (prompts.append(prompt) or "n"))
            self.assertEqual(len(prompts), 1)

    def test_same_candidate_remains_blocked_after_manual_reconciliation(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "same-candidate-manual")
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir(parents=True)
            evidence = prior / "manual-inspection.txt"
            evidence.write_text("owner retained canonical inspection\n", encoding="utf-8")
            deploy_prod._write_json(prior / "orchestration.json", {"phase": "reconciliation-required", "operationId": "activate-prior", "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "mutationStarted": True, "failure": "uncertain"})
            self.assertEqual(deploy_prod.record_resolution(config, "activate-prior", evidence, input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"status": "PASS", "policySha256": "a" * 64, "allowlistSha256": "b" * 64, "allowlistReady": True, "publicationName": f"release-{candidate['identityDigest']}", "publicationAbsent": True, "expectationSelection": "operation-specific", "expectationRoot": "/srv/expectations/.candidate-expectations"}):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "same-candidate deployment"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y")

    def test_distinct_candidate_is_not_blocked_by_reconciled_different_sha(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "distinct-candidate")
            prior = config.custody_path("workspace") / "activate-prior"
            prior.mkdir(parents=True)
            deploy_prod._write_json(prior / "orchestration.json", {"phase": "manual-reconciled", "operationId": "activate-prior", "targetSha": "b" * 40, "mutationStarted": True})
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"status": "PASS", "policySha256": "a" * 64, "allowlistSha256": "b" * 64, "allowlistReady": True, "publicationName": f"release-{candidate['identityDigest']}", "publicationAbsent": True, "expectationSelection": "operation-specific", "expectationRoot": "/srv/expectations/.candidate-expectations"}):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "release confirmation"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "n")

    def test_existing_receiver_publication_refuses_before_delivery_signing(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "retained-candidate")
            response = {"policySha256": "a" * 64, "allowlistReady": True, "publicationName": f"release-{candidate['identityDigest']}", "publicationAbsent": False}
            with patch.object(deploy_prod, "_workflow_parity_pins", return_value={"wrapper_sha256": "c" * 64, "adapter_sha256": "d" * 64, "dispatch_sha256": "e" * 64}), patch.object(deploy_prod, "_remote", return_value=deploy_prod.CommandResult(0, json.dumps(response), "")):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "immutable publication already exists"):
                    deploy_prod._verify_receiver_revision_policy(config, candidate, lambda *args, **kwargs: deploy_prod.CommandResult(0))

    def test_manual_reconciliation_requires_evidence_and_acknowledgment(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root)
            operation_id = "activate-needs-reconcile"
            operation_root = config.custody_path("workspace") / operation_id
            operation_root.mkdir()
            deploy_prod._write_json(operation_root / "orchestration.json", {"phase": "reconciliation-required", "operationId": operation_id, "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "mutationStarted": True, "failure": "receiver request publication did not complete"})
            evidence = root / "manual-reconciliation.txt"
            evidence.write_text("canonical receiver inspection retained by owner\n", encoding="utf-8")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "evidence is unavailable"):
                deploy_prod.record_resolution(config, operation_id, root / "missing-evidence.json", input_fn=lambda _prompt: "y")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "did not acknowledge"):
                deploy_prod.record_resolution(config, operation_id, evidence, input_fn=lambda _prompt: "n")
            manifest = json.loads((operation_root / "orchestration.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "reconciliation-required")
            self.assertEqual(deploy_prod.record_resolution(config, operation_id, evidence, input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            manifest = json.loads((operation_root / "orchestration.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "manual-reconciled")
            self.assertEqual(manifest["mutationStarted"], True)
            self.assertEqual(manifest["failure"], "receiver request publication did not complete")
            self.assertEqual(manifest["resolution"]["source"], "manual-owner-reconciliation")
            deploy_prod._ensure_no_unresolved_operations(config.custody_path("workspace"))

    def test_manual_reconciliation_preserves_uncertain_phase_and_does_not_create_receipt(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root)
            operation_id = "activate-manual-reconcile"
            operation_root = config.custody_path("workspace") / operation_id
            operation_root.mkdir()
            deploy_prod._write_json(operation_root / "orchestration.json", {"phase": "prepared", "uncertainFromPhase": "prepared", "operationId": operation_id, "candidateIdentitySha256": candidate["identityDigest"], "mutationStarted": True, "failure": "immutable preparation did not complete"})
            evidence = operation_root / "canonical-inspection.json"
            deploy_prod._write_json(evidence, {"observed": "manual-reconciliation"})
            self.assertEqual(deploy_prod.record_resolution(config, operation_id, evidence, input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            manifest = json.loads((operation_root / "orchestration.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "manual-reconciled")
            self.assertEqual(manifest["uncertainFromPhase"], "prepared")
            self.assertEqual(manifest["candidateIdentitySha256"], candidate["identityDigest"])
            self.assertEqual(manifest["failure"], "immutable preparation did not complete")
            self.assertEqual(manifest["resolution"]["originalPhase"], "prepared")
            deploy_prod._ensure_no_unresolved_operations(config.custody_path("workspace"))

    def test_interrupted_receiver_mutation_is_recorded_without_fabricating_activation_receipt(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root, "interrupt")
            def runner(command, **kwargs):
                if len(command) >= 3 and command[1:3] == ["pkeyutl", "-sign"]:
                    return deploy_prod._run(command, **kwargs)
                return deploy_prod.CommandResult(0)
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_authorization", wraps=deploy_prod._prepare_authorization), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    deploy_prod.deploy(config, runner=runner, input_fn=lambda _prompt: "y")
            manifest_path = next((root / "workspace").glob("activate-*/orchestration.json"))
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "reconciliation-required")
            self.assertEqual(manifest["uncertainFromPhase"], "receiver-expectations-started")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "evidence is unavailable"):
                deploy_prod.record_resolution(config, manifest["operationId"], root / "missing-evidence.json", input_fn=lambda _prompt: "y")

    def test_authorization_uses_fractional_issue_time_after_verification(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root)
            workspace = root / "authorization-workspace"
            workspace.mkdir()
            verified_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            envelope_path = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id="fractional-time", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at=verified_at, config=config, workspace=workspace, runner=deploy_prod._run)
            envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
            issued = envelope["record"]["authorization"]["issued_at"]
            self.assertIn(".", issued)
            self.assertGreater(datetime.fromisoformat(issued.replace("Z", "+00:00")), datetime.fromisoformat(verified_at.replace("Z", "+00:00")))

    def test_private_publication_is_fail_fast_and_no_replace(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, _candidate, _ = self._fixture(root)
            local = root / "request.json"
            local.write_bytes(b"{}\n")
            commands: list[str] = []
            def remote(_config, command, _runner, **_kwargs):
                commands.append(command)
                raise deploy_prod.DeployProdError("synthetic permission failure", deploy_prod.EXIT_RECONCILIATION)
            with patch.object(deploy_prod, "_remote_shell", side_effect=remote):
                with self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod._publish_private_no_replace(config, local, "/srv/requests/op", "request.json", lambda *args, **kwargs: deploy_prod.CommandResult(0), label="request")
            self.assertEqual(len(commands), 1)
            self.assertIn("set -eu", commands[0])
            self.assertIn("ln --", commands[0])
            self.assertIn("&&", commands[0])
            self.assertLess(commands[0].index("ln --"), commands[0].index("rm --"))

    def test_private_publication_shell_executes_success_conflict_and_permission_failure(self) -> None:
        bash = shutil.which("bash")
        if bash is None:
            self.skipTest("bash is required for custody shell execution")
        with TemporaryDirectory() as directory:
            root = Path(directory)
            windows = os.name == "nt"
            cygpath = shutil.which("cygpath") if windows else None
            if windows:
                self.assertIsNotNone(cygpath)
            def bash_path(path: Path) -> str:
                if not windows:
                    return str(path)
                return subprocess.run([cygpath, "-u", str(path)], capture_output=True, text=True, check=True).stdout.strip()
            digest = hashlib.sha256(b"payload\n").hexdigest()
            portable_bin = root / "portable-bin"
            portable_environment = dict(os.environ)
            shell_prefix = ""
            if windows:
                portable_bin.mkdir()
                (portable_bin / "stat").write_text("#!/bin/sh\nif [ \"$1\" = \"-c\" ] && [ \"$2\" = \"%a\" ]; then echo 600; else /usr/bin/stat \"$@\"; fi\n", encoding="utf-8")
                subprocess.run([bash, "-c", f"chmod +x {bash_path(portable_bin / 'stat')}"], check=True, capture_output=True)
                portable_environment["PATH"] = bash_path(portable_bin) + ":" + portable_environment.get("PATH", "").replace(";", ":")
                shell_prefix = f"PATH='{bash_path(portable_bin)}':$PATH; "
            temporary = root / ".request.tmp"
            final = root / "request.json"
            temporary.write_bytes(b"payload\n")
            shell = deploy_prod._private_no_replace_shell(bash_path(temporary), bash_path(final), digest, len(b"payload\n"))
            success = subprocess.run([bash, "-x", "-c", shell_prefix + shell], cwd=root, env=portable_environment, capture_output=True, text=True, timeout=30)
            self.assertEqual(success.returncode, 0, success.stderr + "\n" + shell)
            self.assertEqual(final.read_bytes(), b"payload\n")
            self.assertFalse(temporary.exists())
            self.assertEqual(final.stat().st_nlink, 1)

            conflict_temp = root / ".conflict.tmp"
            conflict_final = root / "conflict.json"
            conflict_temp.write_bytes(b"payload\n")
            conflict_final.write_bytes(b"incumbent\n")
            conflict = subprocess.run([bash, "-c", shell_prefix + deploy_prod._private_no_replace_shell(bash_path(conflict_temp), bash_path(conflict_final), digest, len(b"payload\n"))], cwd=root, env=portable_environment, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(conflict.returncode, 0)
            self.assertEqual(conflict_final.read_bytes(), b"incumbent\n")
            self.assertTrue(conflict_temp.exists())

            failing_bin = root / "failing-bin"
            failing_bin.mkdir()
            (failing_bin / "chmod").write_text("#!/bin/sh\nexit 23\n", encoding="utf-8")
            subprocess.run([bash, "-c", f"chmod +x {bash_path(failing_bin / 'chmod')}"], check=True, capture_output=True)
            permission_temp = root / ".permission.tmp"
            permission_final = root / "permission.json"
            permission_temp.write_bytes(b"payload\n")
            environment = dict(os.environ)
            if windows:
                environment["PATH"] = bash_path(failing_bin) + ":" + environment.get("PATH", "").replace(";", ":")
                permission_prefix = f"PATH='{bash_path(failing_bin)}':$PATH; "
            else:
                chmod_path = shutil.which("chmod")
                self.assertIsNotNone(chmod_path)
                permission_prefix = ""
                environment["PATH"] = str(failing_bin) + os.pathsep + environment.get("PATH", "")
                (failing_bin / "chmod").chmod(0o755)
            permission = subprocess.run([bash, "-c", permission_prefix + deploy_prod._private_no_replace_shell(bash_path(permission_temp), bash_path(permission_final), digest, len(b"payload\n"))], cwd=root, env=environment, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(permission.returncode, 0)
            self.assertTrue(permission_temp.exists())
            self.assertFalse(permission_final.exists())


if __name__ == "__main__":
    unittest.main()
