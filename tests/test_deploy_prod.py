from __future__ import annotations

import contextlib
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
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
            workspace.mkdir(parents=True)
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
            self.assertEqual(evidence["status"], "PASS")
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
        error = deploy_prod.sender.DeliveryError("receiver expectation mismatch at /private/secret and token=top-secret")
        diagnostic = deploy_prod._safe_delivery_failure(error)
        self.assertEqual(diagnostic, "receiver expectation selection was rejected")
        self.assertNotIn("/private/secret", diagnostic)
        self.assertNotIn("top-secret", diagnostic)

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
        reader = "const fs=require('fs'); const yaml=require('js-yaml'); const v=yaml.load(fs.readFileSync(process.argv[1],'utf8')); process.stdout.write(v.jobs.deploy.steps[1].with.script);"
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
        context_path.write_bytes(provenance._canonical_json(context) + b"\n")
        candidate = {"targetSha": identity.source_sha, "identity": identity, "identityPath": root / "identity.json", "contextPath": context_path, "verificationContext": context, "verificationMetadata": {"repository_visibility": "public", "workflow_name": "Runtime Artifact Round Trip"}, "identityDigest": provenance._identity_fingerprint(identity), "contextDigest": hashlib.sha256(context_path.read_bytes()).hexdigest(), "serviceZip": root / "artifact-service.zip", "attestation": root / "attestation-bundle.json", "candidateRun": {"id": identity.run_id, "attempt": identity.run_attempt}, "standardCiRun": {"id": 9001, "attempt": 1}}
        candidate["serviceZip"].write_bytes(b"synthetic")
        candidate["attestation"].write_bytes(b"synthetic")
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
                return {"binding": binding, "bindingDigest": digest}
            def final_verification(_config, _candidate, generated_operation_id, _dispatch, _runner):
                self.assertEqual(generated_operation_id, observed["operation_id"])
                return {"status": "PASS", "operationId": generated_operation_id, "candidateRelease": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "pointerGeneration": 5, "expectedPointerGeneration": 4, "migration": {"required": False, "phase": "not-required", "outcome": None}, "runtime": {"identitySha256": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "operationId": generated_operation_id, "buildSha": candidate["targetSha"]}, "singleton": {"count": 1, "containerId": "synthetic-container"}, "authorization": {"pointerGeneration": 4}, "preparation": {"metadataSha256": "d" * 64}, "rollback": {"name": "legacy-runtime-baseline"}}
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=expectations), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery), patch.object(deploy_prod, "_probe_binding", side_effect=binding_probe), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", side_effect=lambda _config, generated_operation_id, *_args, **_kwargs: {"status": "success", "runId": 123, "runAttempt": 1, "requestId": generated_operation_id}), patch.object(deploy_prod, "_verify_final", side_effect=final_verification):
                self.assertEqual(deploy_prod.deploy(config, runner=runner, input_fn=lambda prompt: (prompts.append(prompt) or "y")), deploy_prod.EXIT_OK)
            self.assertEqual(len(prompts), 3)
            self.assertIn("read-only receiver inspection", prompts[0])
            self.assertIn("delivery/preparation", prompts[1])
            self.assertIn("production activation", prompts[2])
            self.assertRegex(observed["operation_id"], r"^activate-\d{8}T\d{6}Z-[0-9a-f]{8}$")
            manifest = json.loads(next((Path(directory) / "workspace").glob("activate-*/orchestration.json")).read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "verified")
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

        def run_case(root: Path, *, missing_auth: bool = False, mismatched_auth: bool = False, bad_generation: bool = False, bad_runtime: bool = False, bad_rollback: bool = False) -> str:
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
            operation = {"operation_id": operation_id, "retry_key": operation_id, "candidate_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "incumbent_release": None, "previous_known_good_release": retention.LEGACY_BASELINE_ID, "rollback_target": retention.LEGACY_BASELINE_ID, "expected_pointer_generation": 4, "phase": "successful-activation", "migration": migration, "execution_mode": "operational", "observations": {"candidate-health-verified": {"outcome": "healthy", "evidence": {"operation_id": operation_id, "subject_release": identity_sha, "preparation_metadata_sha256": metadata_sha, "image_id": "sha256:image"}}}}
            binding = activation.activation_binding(operation_id=operation_id, retry_key=operation_id, candidate_release=identity_sha, preparation_metadata_sha256=metadata_sha, incumbent_release=None, previous_known_good_release=retention.LEGACY_BASELINE_ID, rollback_target=retention.LEGACY_BASELINE_ID, expected_pointer_generation=4, destination=str(prepared), execution_mode="operational", migration=None)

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
            request = {"contract": "clashcookies.production-activation-request", "version": 1, "requestId": operation_id, "mode": "activate", "approvedMain": {"sourceSha": identity.source_sha, "sourceRef": identity.source_ref, "event": identity.event, "producerRunId": identity.run_id, "producerRunAttempt": identity.run_attempt, "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256, "standardCi": context["standardCi"]}, "candidate": {"identitySha256": identity_sha, "verificationContextSha256": hashlib.sha256((provenance._canonical_json(context) + b"\n")).hexdigest(), "artifactServiceZipSha256": identity.artifact_service_zip_sha256, "archiveSha256": identity.archive_sha256}, "preparation": {"metadataSha256": metadata_sha}, "operation": {"id": operation_id, "retryKey": operation_id, "incumbentPointerGeneration": 4, "deliveryAuthorizationRecordSha256": activation.authorization_record_digest(delivery_envelope), "activationAuthorizationRecordSha256": activation.authorization_record_digest(envelope)}, "activationAuthorizationFile": "activation-authorization.json", "runtime": {"publicationRoot": str(publication), "preparedRoot": str(prepared), "repositoryRoot": str(repository), "trustedRoot": str(trusted_root), "activationJournal": str(journal_root), "authorizationPolicy": str(root / "policy.json"), "trustedRootVersion": "a" * 16, "containerName": "clashcookies-app", "network": "bridge", "hostPort": 8085, "healthPath": "/healthz"}}
            (request_dir / "request.json").write_bytes(provenance._canonical_json(request) + b"\n")
            (request_dir / "request.json").chmod(0o600)

            class Store:
                root = publication
                repository_root = repository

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

        with TemporaryDirectory() as directory:
            self.assertIn('"status": "PASS"', run_case(Path(directory) / "success"))
            for name, kwargs in (("missing-auth", {"missing_auth": True}), ("mismatched-auth", {"mismatched_auth": True}), ("generation", {"bad_generation": True}), ("runtime", {"bad_runtime": True}), ("rollback", {"bad_rollback": True})):
                with self.subTest(case=name), TemporaryDirectory() as case_directory:
                    with self.assertRaises((SystemExit, RuntimeError)):
                        run_case(Path(case_directory), **kwargs)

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

    def test_uncertain_dispatch_failure_adopts_the_unique_discovered_run(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "b" * 40
            created = "2999-01-01T00:00:00Z"
            row = {"databaseId": 12, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-uncertain"}
            queued = {"id": 12, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": target, "status": "queued", "conclusion": None, "run_attempt": 1, "created_at": created, "display_title": "Deploy Production activate-uncertain"}
            completed = {**queued, "status": "completed", "conclusion": "success", "updated_at": created}
            calls = {"dispatch": 0, "list": 0}
            def runner(command, **_kwargs):
                if command[1:3] == ["run", "list"]:
                    calls["list"] += 1
                    return deploy_prod.CommandResult(0, json.dumps([] if calls["list"] == 1 else [row]), "")
                if command[1:3] == ["workflow", "run"]:
                    calls["dispatch"] += 1
                    return deploy_prod.CommandResult(1, "", "dispatch request timed out")
                if command[1:3] == ["run", "watch"]:
                    return deploy_prod.CommandResult(0, "", "")
                if command[1] == "api":
                    return deploy_prod.CommandResult(0, json.dumps(completed), "")
                raise AssertionError(command)
            result = deploy_prod._dispatch_workflow(config, "activate-uncertain", target, runner, sleep_fn=lambda _seconds: None)
            self.assertEqual(result["runId"], 12)
            self.assertEqual(calls["dispatch"], 1)

    def test_existing_exact_run_is_adopted_without_redispatch(self) -> None:
        with TemporaryDirectory() as directory:
            config = self._config(Path(directory))
            target = "c" * 40
            created = "2999-01-01T00:00:00Z"
            row = {"databaseId": 13, "headSha": target, "status": "queued", "conclusion": None, "createdAt": created, "workflowName": "Deploy Production", "displayTitle": "Deploy Production activate-existing"}
            metadata = {"id": 13, "path": ".github/workflows/deploy-prod.yml", "event": "workflow_dispatch", "head_branch": "main", "head_sha": target, "status": "completed", "conclusion": "success", "run_attempt": 1, "created_at": created, "updated_at": created, "display_title": "Deploy Production activate-existing"}
            calls = {"dispatch": 0}
            def runner(command, **_kwargs):
                if command[1:3] == ["run", "list"]:
                    return deploy_prod.CommandResult(0, json.dumps([row]), "")
                if command[1:3] == ["workflow", "run"]:
                    calls["dispatch"] += 1
                    return deploy_prod.CommandResult(0, "", "")
                if command[1:3] == ["run", "watch"]:
                    return deploy_prod.CommandResult(0, "", "")
                if command[1] == "api":
                    return deploy_prod.CommandResult(0, json.dumps(metadata), "")
                raise AssertionError(command)
            result = deploy_prod._dispatch_workflow(config, "activate-existing", target, runner, allow_dispatch=False)
            self.assertEqual(result["runId"], 13)
            self.assertEqual(calls["dispatch"], 0)

    def test_deploy_refusal_at_each_approval_boundary_stops_the_orchestration(self) -> None:
        markers = ("read-only receiver inspection", "prerequisites", "production activation")
        for index, marker in enumerate(markers):
            with self.subTest(marker=marker), TemporaryDirectory() as directory:
                config, candidate, _ = self._fixture(Path(directory), f"refusal-{index}")
                candidate["preparationMetadataSha256"] = "d" * 64
                delivery = deploy_prod.sender.DeliveryResult("published", f"/srv/clashcookies/publication/release-{candidate['identityDigest']}", candidate["identityDigest"], candidate["identity"].artifact_service_zip_sha256, candidate["identity"].artifact_service_zip_bytes, candidate["identity"].archive_sha256, candidate["identity"].archive_bytes, True, True)
                prep_payload = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": candidate["identityDigest"]}}
                def runner(command, **kwargs):
                    if len(command) >= 3 and command[1:3] == ["pkeyutl", "-sign"]:
                        return deploy_prod._run(command, **kwargs)
                    if any("immutable_runtime_preparation.py" in item for item in command):
                        return deploy_prod.CommandResult(0, json.dumps(prep_payload, indent=2), "")
                    if any("metadataSha256" in item for item in command):
                        return deploy_prod.CommandResult(0, json.dumps({"metadataSha256": "d" * 64, "bytes": 321}), "")
                    raise AssertionError(command)
                def answer(prompt: str) -> str:
                    return "n" if marker.lower() in prompt.lower() else "y"
                def binding_probe(_config, _candidate, generated_operation_id, _retry_key, _runner):
                    binding, digest = self._binding(candidate, generated_operation_id)
                    return {"binding": binding, "bindingDigest": digest}
                with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", return_value={"expected_identity": "/srv/expectations/expected.json", "offline_expectation": "/srv/expectations/offline.json"}), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery), patch.object(deploy_prod, "_probe_binding", side_effect=binding_probe), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", return_value={"status": "success", "runId": 123, "runAttempt": 1, "requestId": "synthetic"}), patch.object(deploy_prod, "_verify_final", return_value={"status": "PASS"}):
                    with self.assertRaises(deploy_prod.DeployProdError):
                        deploy_prod.deploy(config, runner=runner, input_fn=answer)
                manifest = json.loads(next((Path(directory) / "workspace").glob("activate-*/orchestration.json")).read_text(encoding="utf-8"))
                self.assertEqual(manifest["phase"], "declined" if marker in {"read-only receiver inspection", "prerequisites"} else "reconciliation-required")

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

    def test_declined_prerequisite_is_terminal_and_allows_a_subsequent_attempt(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "decline-retry")
            calls = {"resolve": 0}
            def resolve(_config, _workspace, _runner):
                calls["resolve"] += 1
                return candidate
            with patch.object(deploy_prod, "resolve_candidate", side_effect=resolve):
                with self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda prompt: "n" if "prerequisites" in prompt else "y")
                with self.assertRaises(deploy_prod.DeployProdError):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda prompt: "n" if "prerequisites" in prompt else "y")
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
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "prerequisites"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda prompt: (prompts.append(prompt) or ("n" if "prerequisites" in prompt else "y")))
            self.assertTrue(any("prerequisites" in prompt for prompt in prompts))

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
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "prerequisites"):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda prompt: "n" if "prerequisites" in prompt else "y")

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
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_authorization", return_value=root / "delivery.json"), patch.object(deploy_prod, "_prepare_receiver_expectations", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    deploy_prod.deploy(config, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y")
            manifest_path = next((root / "workspace").glob("activate-*/orchestration.json"))
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "reconciliation-required")
            self.assertEqual(manifest["uncertainFromPhase"], "receiver-expectations-started")
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "evidence is unavailable"):
                deploy_prod.record_resolution(config, manifest["operationId"], root / "missing-evidence.json", input_fn=lambda _prompt: "y")

    def test_continuation_uses_receiver_state_for_interrupted_preparation(self) -> None:
        receiver = {"status": "PASS", "retainedCandidate": True, "prepared": False, "activationOperation": None}
        manifest = {"phase": "delivered", "candidateIdentitySha256": "a" * 64}
        self.assertEqual(deploy_prod._continuation_decision(manifest, receiver), "preparation")

    @unittest.skipUnless(os.name == "posix", "the disposable receiver continuation probe requires POSIX private custody")
    def test_actual_receiver_continuation_probe_validates_retention_context_and_replay(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, private_key = self._fixture(root, "continuation-probe")
            identity = candidate["identity"]
            identity_payload = provenance._authorization_identity_payload(identity)
            publication = root / "publication"
            repository = root / "repository"
            prepared = root / "prepared"
            journal_root = root / "journal"
            request_root = root / "requests"
            for path in (publication, repository, prepared, journal_root, request_root):
                path.mkdir(mode=0o700)
            trusted_root = root / "trusted-root.jsonl"
            trusted_root.write_text("trusted\n", encoding="utf-8")
            trusted_root.chmod(0o600)
            allowlist_path = Path(config.local["allowlist"])
            allowlist_path.chmod(0o600)
            public_key = Path(config.local["signing_public_key"])
            public_key.chmod(0o600)
            context_time = "2026-12-01T00:00:00Z"
            jobs = []
            for index, (name, steps) in enumerate(provenance.LEGACY_CANDIDATE_REQUIRED_JOBS.items(), start=1):
                jobs.append({"id": 1000 + index, "runId": identity.run_id, "runAttempt": identity.run_attempt, "headSha": identity.source_sha, "name": name, "status": "completed", "conclusion": "success", "startedAt": "2026-12-01T00:00:0{}Z".format(index), "completedAt": "2026-12-01T00:00:1{}Z".format(index), "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in sorted(steps)]})
            context = {"contract": provenance.CANDIDATE_VERIFICATION_CONTEXT_CONTRACT, "version": 1, "authoritative": False, "independentlyCompleted": True, "identitySha256": candidate["identityDigest"], "sourceSha": identity.source_sha, "artifactClass": identity.artifact_class, "run": {"id": identity.run_id, "attempt": identity.run_attempt, "status": "completed", "conclusion": "success", "createdAt": context_time, "startedAt": "2026-12-01T00:00:01Z", "updatedAt": "2026-12-01T00:01:00Z", "jobCompletionBoundary": "2026-12-01T00:00:13Z"}, "jobs": jobs, "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "gh", "verifierVersion": "2", "subjectDigest": identity.archive_sha256}, "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True}, "workflowIdentity": {"producerWorkflow": identity.producer_workflow, "producerRevision": identity.producer_revision, "signerWorkflow": identity.signer_workflow, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"}, "verificationCompletedAt": "2026-12-01T00:01:01Z"}
            provenance.validate_candidate_verification_context(context, identity)
            context_path = publication / f"release-{candidate['identityDigest']}" / "independent-verification-context.json"
            release = context_path.parent
            release.mkdir(mode=0o700)
            (release / "artifact-service.zip").write_bytes(b"artifact")
            context_path.write_bytes(provenance._canonical_json(context) + b"\n")
            for name in ("attestation-bundle.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl"):
                (release / name).write_bytes(b"evidence")
            now = datetime.now(timezone.utc).replace(microsecond=0)
            fingerprint = hashlib.sha256(Path(root / "owner-public.der").read_bytes()).hexdigest()
            allowlist = provenance.AuthorizationRevisionAllowlist(identity.producer_workflow, (identity.producer_revision,), identity.signer_workflow, (identity.signer_revision,))
            trust = provenance.AuthorizationTrustConfig(public_key, "synthetic-owner-key", fingerprint, repository)
            policy_path = root / "authorization-policy.json"
            deploy_prod._write_json(policy_path, {"contract": "clashcookies.receiver-authorization-policy", "version": 1, "repository": provenance.RELEASE_REPOSITORY, "destination": str(publication), "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS, "authorization_context": provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT, "public_key_path": str(public_key), "key_id": "synthetic-owner-key", "key_fingerprint": fingerprint, "allowlist_path": str(allowlist_path), "journal_path": str(journal_root)})
            policy_path.chmod(0o600)
            record = provenance.prepare_owner_authorization_record(identity, authorization_id="delivery-continuation-probe", issued_at=now.isoformat().replace("+00:00", "Z"), expires_at=(now + timedelta(hours=24)).isoformat().replace("+00:00", "Z"), signing_key_id="synthetic-owner-key", scope="forward-release", verification_context_sha256=hashlib.sha256(context_path.read_bytes()).hexdigest(), destination=str(publication), verification_completed_at="2026-12-01T00:01:01Z")
            record_path = root / "record.json"
            signature_path = root / "record.sig"
            record_path.write_bytes(provenance._canonical_json(record))
            subprocess.run([str(config.local["openssl_executable"]), "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)], check=True, capture_output=True)
            envelope = provenance.assemble_owner_authorization_envelope(record, signature_path.read_bytes(), "synthetic-owner-key")
            (release / "authorization-envelope.json").write_bytes(provenance._canonical_json(envelope) + b"\n")
            journal = provenance.AuthorizationReplayJournal(journal_root, repository_root=repository, development_mode=True)
            journal.reserve(envelope, identity, allowlist, trust, operation="forward-release", now=now)
            store = retention.RetentionStore(publication, repository_root=repository, require_durable=False)
            store.initialize()
            state = store.load()
            evidence = {name: {"sha256": "a" * 64, "bytes": 1} for name in ("artifact-service.zip", "attestation-bundle.json", "authorization-envelope.json", "independent-verification-context.json", "verification-expectation.json", "verification-receipt.json", "trusted-root.jsonl")}
            retention.RetentionStore._record(state, identity_payload, f"release-{candidate['identityDigest']}", evidence, ["pending", "reserved"])
            store._save(state)
            environment = os.environ.copy()
            environment.update({"CC_RECEIVER_MODULE_ROOT": str(ROOT / "scripts"), "CC_STATE_PUBLICATION_ROOT": str(publication), "CC_STATE_PREPARED_ROOT": str(prepared), "CC_STATE_REPOSITORY_ROOT": str(repository), "CC_STATE_AUTHORIZATION_POLICY": str(policy_path), "CC_RECEIVER_AUTHORIZATION_POLICY": str(policy_path), "CC_STATE_TRUSTED_ROOT": str(trusted_root), "CC_STATE_ACTIVATION_JOURNAL": str(root / "activation-journal"), "CC_STATE_IDENTITY_SHA256": candidate["identityDigest"], "CC_STATE_CONTEXT_SHA256": hashlib.sha256(context_path.read_bytes()).hexdigest(), "CC_STATE_OPERATION_ID": "activate-continuation-probe", "CC_STATE_REQUEST_ROOT": str(request_root)})
            result = subprocess.run([sys.executable, "-"], input=deploy_prod._RECEIVER_STATE_PROBE, text=True, capture_output=True, env=environment, cwd=ROOT, check=True)
            observed = json.loads(result.stdout)
            self.assertEqual(observed["status"], "PASS", result.stderr)
            self.assertTrue(observed["retainedCandidate"])
            self.assertEqual(observed["deliveryReplayState"], "reserved")
            self.assertFalse(observed["prepared"])

    def test_continuation_refuses_incomplete_delivery_even_when_local_phase_suggests_retry(self) -> None:
        with self.assertRaisesRegex(deploy_prod.DeployProdError, "exact retained candidate is not established"):
            deploy_prod._continuation_decision(
                {"phase": "receiver-expectations-started", "candidateIdentitySha256": "a" * 64},
                {"status": "PASS", "retainedCandidate": False, "activationOperation": None},
            )

    def test_continuation_committed_activation_only_runs_final_verification(self) -> None:
        receiver = {
            "status": "PASS", "retainedCandidate": True,
            "activationOperation": {"operation_id": "activate-1", "candidate_release": "a" * 64, "phase": "successful-activation"},
        }
        self.assertEqual(deploy_prod._continuation_decision({"phase": "dispatch-started", "operationId": "activate-1", "candidateIdentitySha256": "a" * 64}, receiver), "final-verification")

    def test_continuation_refuses_ambiguous_recovery_state(self) -> None:
        receiver = {
            "status": "PASS", "retainedCandidate": True,
            "activationOperation": {"operation_id": "activate-1", "candidate_release": "a" * 64, "phase": "recovery-required"},
        }
        with self.assertRaisesRegex(deploy_prod.DeployProdError, "separately authorized canonical recovery"):
            deploy_prod._continuation_decision({"phase": "reconciliation-required", "uncertainFromPhase": "dispatch-started", "operationId": "activate-1", "candidateIdentitySha256": "a" * 64}, receiver)

    def test_continuation_refuses_expired_or_untrusted_receiver_authority(self) -> None:
        with self.assertRaisesRegex(deploy_prod.DeployProdError, "authority expired"):
            deploy_prod._continuation_decision(
                {"phase": "dispatch-started", "operationId": "activate-1", "candidateIdentitySha256": "a" * 64},
                {"status": "BLOCKED", "diagnostic": "receiver activation authority expired before continuation"},
            )

    def test_continuation_completes_from_retained_request_without_republishing_or_redispatching(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _private_key = self._fixture(root, "continuation-success")
            operation_id = "activate-continuation-success"
            candidate["preparationMetadataSha256"] = "d" * 64
            binding, binding_digest = self._binding(candidate, operation_id)
            workspace = config.custody_path("workspace") / operation_id
            workspace.mkdir()
            delivery = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=f"delivery-{operation_id}", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at="2026-12-02T00:00:00Z", config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=deploy_prod._run)
            activation_file = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=deploy_prod._run)
            request = deploy_prod._build_request(config, candidate, delivery, activation_file, operation_id, operation_id, binding)
            request_path = workspace / "activation-request.json"
            deploy_prod._write_json(request_path, request)
            deploy_prod._write_json(workspace / "delivery-result.json", {"status": "published", "identitySha256": candidate["identityDigest"]})
            deploy_prod._write_json(workspace / "activation-binding.json", binding)
            manifest = {"phase": "request-published", "operationId": operation_id, "retryKey": operation_id, "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "preparationMetadataSha256": candidate["preparationMetadataSha256"], "deliveryAuthorization": str(delivery), "activationAuthorization": str(activation_file), "request": str(request_path), "activationBindingSha256": binding_digest, "mutationStarted": True}
            manifest_path = workspace / "orchestration.json"
            deploy_prod._write_json(manifest_path, manifest)
            state = {"status": "PASS", "retainedCandidate": True, "prepared": True, "deliveryReplayState": "reserved", "activationOperation": None, "request": {"requestPresent": True, "authorizationPresent": True, "schemaValid": True, "requestSha256": hashlib.sha256(request_path.read_bytes()).hexdigest(), "authorizationSha256": hashlib.sha256(activation_file.read_bytes()).hexdigest()}}
            with patch.object(deploy_prod, "_load_continuation_candidate", return_value=candidate), patch.object(deploy_prod, "_inspect_receiver_state", return_value=state), patch.object(deploy_prod, "_publish_request", side_effect=AssertionError("request must not be republished")), patch.object(deploy_prod, "_dispatch_workflow", return_value={"status": "success", "runId": 17, "runAttempt": 1}), patch.object(deploy_prod, "_verify_final_with_retries", return_value={"status": "PASS"}) as verify:
                self.assertEqual(deploy_prod._continue_locked(config, manifest_path, manifest, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            updated = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(updated["phase"], "verified")
            verify.assert_called_once()

    def _continuation_workspace_fixture(self, root: Path, operation_id: str, *, uncertain_from: str, activation_operation: dict[str, Any] | None) -> tuple[deploy_prod.DeployConfig, dict[str, Any], Path, dict[str, Any], dict[str, Any]]:
        config, candidate, _private_key = self._fixture(root, operation_id)
        candidate["preparationMetadataSha256"] = "d" * 64
        binding, binding_digest = self._binding(candidate, operation_id)
        workspace = config.custody_path("workspace") / operation_id
        workspace.mkdir()
        delivery = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=f"delivery-{operation_id}", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at="2026-12-02T00:00:00Z", config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=deploy_prod._run)
        activation_file = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id=operation_id, scope="activation-forward", verification_digest=binding_digest, destination=None, verification_completed_at=None, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=deploy_prod._run)
        request = deploy_prod._build_request(config, candidate, delivery, activation_file, operation_id, operation_id, binding)
        request_path = workspace / "activation-request.json"
        deploy_prod._write_json(request_path, request)
        deploy_prod._write_json(workspace / "delivery-result.json", {"status": "published", "identitySha256": candidate["identityDigest"]})
        deploy_prod._write_json(workspace / "activation-binding.json", binding)
        dispatch = {"contract": "clashcookies.deploy-prod-dispatch-receipt", "version": 1, "status": "success", "requestId": operation_id, "targetSha": candidate["targetSha"], "workflow": "Deploy Production", "runId": 17, "runAttempt": 1}
        manifest = {"phase": "reconciliation-required", "uncertainFromPhase": uncertain_from, "operationId": operation_id, "retryKey": operation_id, "targetSha": candidate["targetSha"], "candidateIdentitySha256": candidate["identityDigest"], "verificationContextSha256": candidate["contextDigest"], "preparationMetadataSha256": candidate["preparationMetadataSha256"], "deliveryAuthorization": str(delivery), "activationAuthorization": str(activation_file), "request": str(request_path), "activationBindingSha256": binding_digest, "dispatch": dispatch, "mutationStarted": True}
        manifest_path = workspace / "orchestration.json"
        deploy_prod._write_json(manifest_path, manifest)
        state = {"status": "PASS", "retainedCandidate": True, "prepared": True, "deliveryReplayState": "consumed" if activation_operation else "reserved", "activationOperation": activation_operation, "request": {"requestPresent": True, "authorizationPresent": True, "schemaValid": True, "requestSha256": hashlib.sha256(request_path.read_bytes()).hexdigest(), "authorizationSha256": hashlib.sha256(activation_file.read_bytes()).hexdigest()}}
        return config, candidate, manifest_path, manifest, state

    def test_continuation_committed_activation_uses_preserved_dispatch_receipt(self) -> None:
        with TemporaryDirectory() as directory:
            operation_id = "activate-committed-continuation"
            config, candidate, manifest_path, manifest, state = self._continuation_workspace_fixture(Path(directory), operation_id, uncertain_from="dispatch-started", activation_operation={"operation_id": operation_id, "candidate_release": "a" * 64, "preparation_metadata_sha256": "d" * 64, "phase": "successful-activation"})
            # The fixture candidate identity is deterministic but not necessarily all 'a's.
            state["activationOperation"]["candidate_release"] = candidate["identityDigest"]
            deploy_prod._write_json(manifest_path, manifest)
            with patch.object(deploy_prod, "_load_continuation_candidate", return_value=candidate), patch.object(deploy_prod, "_inspect_receiver_state", return_value=state), patch.object(deploy_prod, "_dispatch_workflow", side_effect=AssertionError("committed activation must not redispatch")), patch.object(deploy_prod, "_verify_final_with_retries", return_value={"status": "PASS"}) as verify:
                self.assertEqual(deploy_prod._continue_locked(config, manifest_path, manifest, runner=lambda *args, **kwargs: deploy_prod.CommandResult(0), input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            self.assertEqual(json.loads(manifest_path.read_text(encoding="utf-8"))["phase"], "verified")
            verify.assert_called_once()

    def test_continuation_uncertain_dispatch_refuses_empty_discovery_without_redispatch(self) -> None:
        with TemporaryDirectory() as directory:
            operation_id = "activate-uncertain-continuation"
            config, candidate, manifest_path, manifest, state = self._continuation_workspace_fixture(Path(directory), operation_id, uncertain_from="dispatch-started", activation_operation=None)
            original_receipt = {"status": "dispatch-started", "requestId": operation_id, "targetSha": candidate["targetSha"], "evidence": "preserve-me"}
            receipt_path = manifest_path.parent / "activation-dispatch-receipt.json"
            deploy_prod._write_json(receipt_path, original_receipt)
            manifest["dispatch"] = original_receipt
            deploy_prod._write_json(manifest_path, manifest)
            commands: list[list[str]] = []
            def empty_runs(command, **kwargs):
                commands.append(command)
                if command[1:3] == ["run", "list"]:
                    return deploy_prod.CommandResult(0, "[]", "")
                self.fail(f"unexpected redispatch or receiver command: {command}")
            with patch.object(deploy_prod, "_load_continuation_candidate", return_value=candidate), patch.object(deploy_prod, "_inspect_receiver_state", return_value=state):
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "refusing to redispatch"):
                    deploy_prod._continue_locked(config, manifest_path, manifest, runner=empty_runs, input_fn=lambda _prompt: "y")
            self.assertEqual(json.loads(receipt_path.read_text(encoding="utf-8")), original_receipt)
            self.assertFalse(any(command[1:3] == ["workflow", "run"] for command in commands))

    def test_launcher_generated_prepared_interruption_continues_through_binding_authorization_and_activation(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _private_key = self._fixture(root, "launcher-prepared-interruption")
            operation_id = "activate-launcher-prepared"
            candidate["preparationMetadataSha256"] = "d" * 64
            delivery_result = deploy_prod.sender.DeliveryResult("published", f"/srv/clashcookies/publication/release-{candidate['identityDigest']}", candidate["identityDigest"], candidate["identity"].artifact_service_zip_sha256, candidate["identity"].artifact_service_zip_bytes, candidate["identity"].archive_sha256, candidate["identity"].archive_bytes, True, True)
            preparation_response = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": candidate["identityDigest"]}}
            def resolve(_config, workspace, _runner):
                deploy_prod._write_json(workspace / "candidate-identity.json", provenance._authorization_identity_payload(candidate["identity"]))
                shutil.copy2(candidate["contextPath"], workspace / "verification-context.json")
                shutil.copy2(candidate["serviceZip"], workspace / "artifact-service.zip")
                shutil.copy2(candidate["attestation"], workspace / "attestation-bundle.json")
                return candidate
            def binding_probe(_config, _candidate, generated_operation_id, _retry_key, _runner):
                self.assertEqual(generated_operation_id, operation_id)
                return {"binding": self._binding(candidate, generated_operation_id)[0], "bindingDigest": self._binding(candidate, generated_operation_id)[1]}
            with patch.object(deploy_prod, "_new_operation_id", return_value=operation_id), patch.object(deploy_prod, "resolve_candidate", side_effect=resolve), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"status": "PASS", "policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", return_value={"expected_identity": "/srv/expectations/expected.json", "offline_expectation": "/srv/expectations/offline.json"}), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery_result), patch.object(deploy_prod, "_invoke_preparation", return_value=(candidate["preparationMetadataSha256"], "retained preparation", preparation_response)), patch.object(deploy_prod, "_probe_binding", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    deploy_prod.deploy(config, runner=deploy_prod._run, input_fn=lambda _prompt: "y")
            workspace = config.custody_path("workspace") / operation_id
            manifest_path = workspace / "orchestration.json"
            interrupted = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(interrupted["phase"], "reconciliation-required")
            self.assertEqual(interrupted["uncertainFromPhase"], "prepared")
            self.assertTrue((workspace / "delivery-result.json").is_file())
            with patch.object(deploy_prod, "_load_continuation_candidate", return_value=candidate), patch.object(deploy_prod, "_inspect_receiver_state", return_value={"status": "PASS", "retainedCandidate": True, "prepared": True, "deliveryReplayState": "reserved", "activationOperation": None, "request": {"requestPresent": False, "authorizationPresent": False}}), patch.object(deploy_prod, "_probe_binding", side_effect=binding_probe), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", return_value={"status": "success", "runId": 19, "runAttempt": 1}), patch.object(deploy_prod, "_verify_final_with_retries", return_value={"status": "PASS"}):
                self.assertEqual(deploy_prod.deploy(config, runner=deploy_prod._run, input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            completed = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(completed["phase"], "verified")
            self.assertEqual(completed["uncertainFromPhase"], "prepared")
            self.assertIn("continuationInspectionPermission", completed)

    def test_activation_request_validation_rejects_producer_run_in_standard_ci_slot(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _private_key = self._fixture(Path(directory), "request-binding")
            candidate["preparationMetadataSha256"] = "d" * 64
            binding, _binding_digest = self._binding(candidate, "activate-request-binding")
            delivery = Path(directory) / "delivery.json"
            activation_file = Path(directory) / "activation.json"
            deploy_prod._write_json(delivery, {"record": {"authorization": "delivery"}})
            deploy_prod._write_json(activation_file, {"record": {"authorization": "activation"}})
            request = deploy_prod._build_request(config, candidate, delivery, activation_file, "activate-request-binding", "activate-request-binding", binding)
            request["approvedMain"]["standardCi"]["runId"] = candidate["identity"].run_id
            with self.assertRaisesRegex(deploy_prod.DeployProdError, "Standard CI binding"):
                deploy_prod._validate_activation_request_binding(request, candidate, "activate-request-binding", "activate-request-binding", binding)

    def test_final_verification_retries_only_transient_lock_contention(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "verification-retry")
            sleeps: list[float] = []
            with patch.object(deploy_prod, "_verify_final", side_effect=[deploy_prod.DeployProdError("receiver deployment lock contention"), {"status": "PASS"}]):
                result = deploy_prod._verify_final_with_retries(config, candidate, "activate-verification-retry", {"status": "success"}, lambda *_args, **_kwargs: deploy_prod.CommandResult(0), sleep_fn=sleeps.append)
            self.assertEqual(result["status"], "PASS")
            self.assertEqual(sleeps, [1.0])

    def test_final_verification_does_not_retry_nontransient_refusal(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _ = self._fixture(Path(directory), "verification-refusal")
            with patch.object(deploy_prod, "_verify_final", side_effect=deploy_prod.DeployProdError("final receiver verification is not exact")) as verify:
                with self.assertRaisesRegex(deploy_prod.DeployProdError, "not exact"):
                    deploy_prod._verify_final_with_retries(config, candidate, "activate-verification-refusal", {"status": "success"}, lambda *_args, **_kwargs: deploy_prod.CommandResult(0), sleep_fn=lambda _delay: self.fail("unexpected retry"))
            verify.assert_called_once()

    def test_authorization_uses_fractional_issue_time_after_verification(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config, candidate, _ = self._fixture(root)
            workspace = root / "authorization-workspace"
            workspace.mkdir()
            verified_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            envelope_path = deploy_prod._prepare_authorization(provenance, candidate["identity"], authorization_id="fractional-time", scope="forward-release", verification_digest=candidate["contextDigest"], destination=config.receiver_path("destination"), verification_completed_at=verified_at, config=config, workspace=workspace, input_fn=lambda _prompt: "y", runner=deploy_prod._run)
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
