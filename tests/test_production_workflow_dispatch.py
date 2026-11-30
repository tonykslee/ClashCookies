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
    def _request(self, root: Path, *, include_authorization: bool = True) -> Path:
        request_dir = root / "requests" / "release-0"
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
            "GITHUB_REF": "refs/heads/main",
            wrapper.REQUEST_ID_ENV: "release-0",
            wrapper.REQUEST_ROOT_ENV: str(root / "requests"),
            wrapper.APPROVED_MAIN_SHA_ENV: "1" * 40,
            dispatch.WORKFLOW_REVISION_ENV: "1" * 40,
            dispatch.APPROVED_WRAPPER_SHA_ENV: hashlib.sha256(wrapper_path.read_bytes()).hexdigest(),
            dispatch.APPROVED_ADAPTER_SHA_ENV: hashlib.sha256(adapter_path.read_bytes()).hexdigest(),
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
            (root / ".local" / "lib" / "clashcookies").mkdir(mode=0o700, parents=True)
            wrapper_path = root / "deploy-prod.sh"
            wrapper_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            adapter_path = root / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
            adapter_path.write_text("adapter\n", encoding="utf-8")
            dispatch_path = root / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
            dispatch_path.write_text("dispatch\n", encoding="utf-8")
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
            (root / ".local" / "lib" / "clashcookies").mkdir(mode=0o700, parents=True)
            wrapper_path = root / "deploy-prod.sh"
            wrapper_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            adapter_path = root / ".local" / "lib" / "clashcookies" / "production_wrapper_immutable_runtime.py"
            adapter_path.write_text("adapter\n", encoding="utf-8")
            dispatch_path = root / ".local" / "lib" / "clashcookies" / "production_workflow_dispatch.py"
            dispatch_path.write_text("dispatch\n", encoding="utf-8")
            self._request(root)
            environment = self._environment(root, wrapper_path, adapter_path, dispatch_path)
            with patch.dict(os.environ, environment, clear=True), patch.object(Path, "home", return_value=root), patch("os.execve") as execve:
                self.assertEqual(dispatch.main(), 0)
                execve.assert_called_once_with(str(wrapper_path), [str(wrapper_path)], os.environ.copy())


if __name__ == "__main__":
    unittest.main()
