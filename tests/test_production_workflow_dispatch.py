from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import production_workflow_dispatch as dispatch
import production_wrapper_immutable_runtime as wrapper


class ProductionWorkflowDispatchTests(unittest.TestCase):
    @staticmethod
    def _deploy_workflow_remote_step() -> dict[str, object]:
        """Parse the SSH action's structured env/with payload without a host YAML dependency."""
        workflow_path = ROOT / ".github" / "workflows" / "deploy-prod.yml"
        lines = workflow_path.read_text(encoding="utf-8").splitlines()
        start = lines.index("      - name: Deploy to droplet over SSH")
        end = next((index for index in range(start + 1, len(lines)) if lines[index].startswith("      - name: ")), len(lines))
        block = lines[start:end]
        env_start = block.index("        env:")
        with_start = block.index("        with:")
        env: dict[str, str] = {}
        for line in block[env_start + 1:with_start]:
            if line.startswith("          ") and not line.startswith("            ") and ":" in line:
                key, value = line.strip().split(":", 1)
                env[key] = value.strip()
        envs_line = next(line for line in block[with_start + 1:] if line.startswith("          envs:"))
        script_start = next(index for index, line in enumerate(block) if line == "          script: |")
        script = "\n".join(line[12:] if line.startswith("            ") else line for line in block[script_start + 1:])
        return {"env": env, "with": {"envs": envs_line.split(":", 1)[1].strip(), "script": script}, "topLevelEnvs": any(line.startswith("        envs:") for line in block)}

    def _request(self, root: Path, *, include_authorization: bool = True) -> Path:
        request_root = root / "requests"
        request_root.mkdir(mode=0o700, exist_ok=True)
        request_root.chmod(0o700)
        request_dir = request_root / "release-0"
        request_dir.mkdir(mode=0o700, parents=True)
        if include_authorization:
            auth = request_dir / "activation-authorization.json"
            auth.write_text("{}\n", encoding="utf-8")
            auth.chmod(0o600)
        runtime = root / "runtime"
        for name in ("publication", "prepared", "checkout", "activation-journal"):
            (runtime / name).mkdir(mode=0o700, parents=True)
        for name in ("trusted-root.jsonl", "authorization-policy.json"):
            path = runtime / name
            path.write_text("fixture\n", encoding="utf-8")
            path.chmod(0o600)
        request = {
            "contract": "clashcookies.production-activation-request",
            "version": 1,
            "requestId": "release-0",
            "mode": "activate",
            "approvedMain": {
                "sourceSha": "1" * 40,
                "sourceRef": wrapper.provenance.RELEASE_SOURCE_REF,
                "event": wrapper.provenance.RELEASE_EVENT,
                "producerRunId": 123,
                "producerRunAttempt": 1,
                "artifactServiceZipSha256": "2" * 64,
                "archiveSha256": "3" * 64,
                "standardCi": {"workflow": wrapper.provenance.STANDARD_CI_WORKFLOW, "runId": 124, "runAttempt": 1, "sourceSha": "1" * 40, "status": "completed", "conclusion": "success"},
            },
            "candidate": {"identitySha256": "4" * 64, "verificationContextSha256": "5" * 64, "artifactServiceZipSha256": "2" * 64, "archiveSha256": "3" * 64},
            "preparation": {"metadataSha256": "6" * 64},
            "operation": {"id": "operation-0", "retryKey": "retry-0", "incumbentPointerGeneration": 0, "deliveryAuthorizationRecordSha256": "7" * 64, "activationAuthorizationRecordSha256": "8" * 64},
            "automaticMigrationBackup": None,
            "activationAuthorizationFile": "activation-authorization.json",
            "runtime": {
                "publicationRoot": str(runtime / "publication"),
                "preparedRoot": str(runtime / "prepared"),
                "repositoryRoot": str(runtime / "checkout"),
                "trustedRoot": str(runtime / "trusted-root.jsonl"),
                "activationJournal": str(runtime / "activation-journal"),
                "authorizationPolicy": str(runtime / "authorization-policy.json"),
                "trustedRootVersion": "9" * 16,
                "containerName": "clashcookies-app",
                "network": "clashcookies-prod_default",
                "hostPort": 8085,
                "healthPath": "/healthz",
            },
        }
        path = request_dir / "request.json"
        path.write_bytes(wrapper.provenance._canonical_json(request) + b"\n")
        path.chmod(0o600)
        return path

    def _environment(self, root: Path, wrapper_path: Path, adapter_path: Path, dispatch_path: Path) -> dict[str, str]:
        return {
            dispatch.DISPATCH_REF_ENV: "refs/heads/main",
            wrapper.REQUEST_ID_ENV: "release-0",
            wrapper.REQUEST_ROOT_ENV: str(root / "requests"),
            wrapper.APPROVED_MAIN_SHA_ENV: "1" * 40,
            dispatch.WORKFLOW_REVISION_ENV: "1" * 40,
            dispatch.APPROVED_WRAPPER_SHA_ENV: hashlib.sha256(wrapper_path.read_bytes()).hexdigest(),
            dispatch.APPROVED_ADAPTER_SHA_ENV: hashlib.sha256(adapter_path.read_bytes()).hexdigest(),
            dispatch.APPROVED_DISPATCH_SHA_ENV: hashlib.sha256(dispatch_path.read_bytes()).hexdigest(),
            dispatch.APPROVED_PROVENANCE_SHA_ENV: hashlib.sha256((dispatch_path.parent / "runtime_artifact_provenance.py").read_bytes()).hexdigest(),
            wrapper.RECEIVER_TRUSTED_ROOT_ENV: str(root / "runtime" / "trusted-root.jsonl"),
            wrapper.RECEIVER_ACTIVATION_JOURNAL_ENV: str(root / "runtime" / "activation-journal"),
            wrapper.preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(root / "runtime" / "authorization-policy.json"),
            "HOME": str(root),
        }

    def test_non_main_and_malformed_dispatch_refuse_before_ssh(self) -> None:
        with self.assertRaisesRegex(dispatch.DispatchError, "main-only"):
            dispatch.validate_dispatch_inputs(ref="refs/heads/dev", request_id="release-0", approved_main_sha="1" * 40, workflow_revision="1" * 40)
        with self.assertRaisesRegex(dispatch.DispatchError, "request ID"):
            dispatch.validate_dispatch_inputs(ref="refs/heads/main", request_id="../escape", approved_main_sha="1" * 40, workflow_revision="1" * 40)
        with self.assertRaisesRegex(dispatch.DispatchError, "workflow revision"):
            dispatch.validate_dispatch_inputs(ref="refs/heads/main", request_id="release-0", approved_main_sha="1" * 40, workflow_revision="2" * 40)

    def test_missing_authority_and_legacy_wrapper_refuse_without_exec(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            (root / ".local" / "lib" / "clashcookies").mkdir(mode=0o700, parents=True)
            wrapper_path = root / "deploy-prod.sh"
            wrapper_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            adapter_path = root / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
            adapter_path.write_text("adapter\n", encoding="utf-8")
            dispatch_path = root / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
            dispatch_path.write_text("dispatch\n", encoding="utf-8")
            (dispatch_path.parent / "runtime_artifact_provenance.py").write_text("provenance\n", encoding="utf-8")
            self._request(root, include_authorization=False)
            environment = self._environment(root, wrapper_path, adapter_path, dispatch_path)
            with patch.dict(os.environ, environment, clear=True), patch.object(Path, "home", return_value=root), patch("os.execve") as execve:
                with self.assertRaisesRegex(dispatch.DispatchError, "authorization"):
                    dispatch.prepare_dispatch_environment()
                execve.assert_not_called()
            environment[dispatch.APPROVED_WRAPPER_SHA_ENV] = hashlib.sha256(b"reviewed-wrapper").hexdigest()
            with patch.dict(os.environ, environment, clear=True), patch.object(Path, "home", return_value=root), patch("os.execve") as execve:
                with self.assertRaisesRegex(dispatch.DispatchError, "reviewed material"):
                    dispatch.prepare_dispatch_environment()
                execve.assert_not_called()

    def test_exact_receiver_request_invokes_existing_wrapper_after_parity(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            (root / ".local" / "lib" / "clashcookies").mkdir(mode=0o700, parents=True)
            wrapper_path = root / "deploy-prod.sh"
            wrapper_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            adapter_path = root / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
            adapter_path.write_text("adapter\n", encoding="utf-8")
            dispatch_path = root / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
            dispatch_path.write_text("dispatch\n", encoding="utf-8")
            (dispatch_path.parent / "runtime_artifact_provenance.py").write_text("provenance\n", encoding="utf-8")
            self._request(root)
            environment = self._environment(root, wrapper_path, adapter_path, dispatch_path)
            with patch.dict(os.environ, environment, clear=True), patch.object(Path, "home", return_value=root), patch("os.execve") as execve:
                self.assertEqual(dispatch.main(), 0)
                execve.assert_called_once_with(str(wrapper_path), [str(wrapper_path)], os.environ.copy())

    def test_provenance_module_parity_is_required_and_exact(self) -> None:
        """Accept the reviewed validator and reject stale or absent pins."""
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            base = root / "receiver"
            base.mkdir(mode=0o700)
            wrapper_path = base / "deploy-prod.sh"
            adapter_path = base / "adapter.py"
            provenance_path = base / "runtime_artifact_provenance.py"
            dispatch_path = base / "dispatch.py"
            for path, value in ((wrapper_path, b"wrapper"), (adapter_path, b"adapter"), (provenance_path, b"provenance"), (dispatch_path, b"dispatch")):
                path.write_bytes(value)
            env = {
                dispatch.APPROVED_WRAPPER_SHA_ENV: hashlib.sha256(b"wrapper").hexdigest(),
                dispatch.APPROVED_ADAPTER_SHA_ENV: hashlib.sha256(b"adapter").hexdigest(),
                dispatch.APPROVED_PROVENANCE_SHA_ENV: hashlib.sha256(b"provenance").hexdigest(),
                dispatch.APPROVED_DISPATCH_SHA_ENV: hashlib.sha256(b"dispatch").hexdigest(),
            }
            with patch.dict(os.environ, env, clear=True):
                dispatch.verify_installed_parity(wrapper_path=wrapper_path, adapter_path=adapter_path, provenance_path=provenance_path, dispatch_path=dispatch_path)
                provenance_path.write_bytes(b"stale provenance")
                with self.assertRaisesRegex(dispatch.DispatchError, "runtime provenance module does not match exact reviewed material"):
                    dispatch.verify_installed_parity(wrapper_path=wrapper_path, adapter_path=adapter_path, provenance_path=provenance_path, dispatch_path=dispatch_path)
                del os.environ[dispatch.APPROVED_PROVENANCE_SHA_ENV]
                with self.assertRaisesRegex(dispatch.DispatchError, "APPROVED_PROVENANCE_SHA256 is missing"):
                    dispatch.verify_installed_parity(wrapper_path=wrapper_path, adapter_path=adapter_path, provenance_path=provenance_path, dispatch_path=dispatch_path)

    def test_mocked_ssh_forwards_only_declared_environment_including_main_ref(self) -> None:
        ssh_step = self._deploy_workflow_remote_step()
        action_with = ssh_step["with"]
        action_env = ssh_step["env"]
        self.assertFalse(ssh_step["topLevelEnvs"])
        declared = set(str(action_with["envs"]).split(","))
        self.assertEqual(declared, {"IMMUTABLE_REQUEST_ID", "IMMUTABLE_APPROVED_MAIN_SHA", "IMMUTABLE_WORKFLOW_REVISION", "IMMUTABLE_GITHUB_REF"})
        self.assertEqual(action_env["IMMUTABLE_GITHUB_REF"], "${{ github.ref }}")
        self.assertIn("production_workflow_dispatch.py", str(action_with["script"]))
        with TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            (root / ".local" / "lib" / "clashcookies").mkdir(mode=0o700, parents=True)
            wrapper_path = root / "deploy-prod.sh"
            wrapper_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            adapter_path = root / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
            adapter_path.write_text("adapter\n", encoding="utf-8")
            dispatch_path = root / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
            dispatch_path.write_text("dispatch\n", encoding="utf-8")
            (dispatch_path.parent / "runtime_artifact_provenance.py").write_text("provenance\n", encoding="utf-8")
            self._request(root)
            runner_environment = {"IMMUTABLE_REQUEST_ID": "release-0", "IMMUTABLE_APPROVED_MAIN_SHA": "1" * 40, "IMMUTABLE_WORKFLOW_REVISION": "1" * 40, "IMMUTABLE_GITHUB_REF": "refs/heads/main", "UNDECLARED_SECRET": "must-not-forward"}
            configured = self._environment(root, wrapper_path, adapter_path, dispatch_path)
            remote_environment = {key: configured[key] for key in (wrapper.RECEIVER_TRUSTED_ROOT_ENV, wrapper.RECEIVER_ACTIVATION_JOURNAL_ENV, wrapper.preparation.RECEIVER_AUTHORIZATION_POLICY_ENV, dispatch.APPROVED_WRAPPER_SHA_ENV, dispatch.APPROVED_ADAPTER_SHA_ENV, dispatch.APPROVED_DISPATCH_SHA_ENV, dispatch.APPROVED_PROVENANCE_SHA_ENV, "HOME")}
            remote_environment.update({dispatch.DISPATCH_REF_ENV: runner_environment["IMMUTABLE_GITHUB_REF"], dispatch.REQUEST_ID_ENV: runner_environment["IMMUTABLE_REQUEST_ID"], dispatch.APPROVED_MAIN_SHA_ENV: runner_environment["IMMUTABLE_APPROVED_MAIN_SHA"], dispatch.WORKFLOW_REVISION_ENV: runner_environment["IMMUTABLE_WORKFLOW_REVISION"], wrapper.REQUEST_ROOT_ENV: str(root / "requests")})
            self.assertNotIn("UNDECLARED_SECRET", remote_environment)
            with patch.dict(os.environ, remote_environment, clear=True), patch.object(Path, "home", return_value=root), patch("os.execve") as execve:
                self.assertEqual(dispatch.main(), 0)
                execve.assert_called_once_with(str(wrapper_path), [str(wrapper_path)], os.environ.copy())

    def test_deploy_workflow_parity_pins_match_exact_tracked_files(self) -> None:
        workflow = (ROOT / ".github" / "workflows" / "deploy-prod.yml").read_text(encoding="utf-8")
        expected = {
            "CC_IMMUTABLE_RUNTIME_APPROVED_WRAPPER_SHA256": ROOT / "ops" / "deploy" / "deploy-prod.sh",
            "CC_IMMUTABLE_RUNTIME_APPROVED_ADAPTER_SHA256": ROOT / "scripts" / "production_wrapper_immutable_runtime.py",
            "CC_IMMUTABLE_RUNTIME_APPROVED_DISPATCH_SHA256": ROOT / "scripts" / "production_workflow_dispatch.py",
            "CC_IMMUTABLE_RUNTIME_APPROVED_PROVENANCE_SHA256": ROOT / "scripts" / "runtime_artifact_provenance.py",
        }
        for variable, path in expected.items():
            prefix = f"export {variable}="
            line = next(line for line in workflow.splitlines() if line.strip().startswith(prefix))
            pinned = line.strip().split("=", 1)[1]
            self.assertEqual(pinned, hashlib.sha256(path.read_bytes()).hexdigest(), variable)

    def test_deploy_workflow_has_no_appleboy_nested_python_heredoc(self) -> None:
        workflow = (ROOT / ".github" / "workflows" / "deploy-prod.yml").read_text(encoding="utf-8")
        self.assertNotIn("<<'PY'", workflow)
        self.assertIn("run-name: Deploy Production ${{ inputs.request_id }}", workflow)
        self.assertIn('check_parity "$HOME/deploy-prod.sh"', workflow)
        self.assertIn('check_parity "$HOME/.local/lib/clashcookies/production_wrapper_immutable_runtime.py"', workflow)
        self.assertIn('check_parity "$HOME/.local/lib/clashcookies/production_workflow_dispatch.py"', workflow)
        self.assertIn('check_parity "$HOME/.local/lib/clashcookies/runtime_artifact_provenance.py"', workflow)
        self.assertIn('python3 "$HOME/.local/lib/clashcookies/production_workflow_dispatch.py"', workflow)


if __name__ == "__main__":
    unittest.main()
