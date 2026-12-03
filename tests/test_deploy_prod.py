from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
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
        context_path = root / "verification-context.json"
        context = {"verificationCompletedAt": "2026-12-02T00:00:00Z"}
        context_path.write_bytes(provenance._canonical_json(context) + b"\n")
        candidate = {"targetSha": identity.source_sha, "identity": identity, "identityPath": root / "identity.json", "contextPath": context_path, "verificationContext": context, "identityDigest": provenance._identity_fingerprint(identity), "contextDigest": hashlib.sha256(context_path.read_bytes()).hexdigest(), "serviceZip": root / "artifact-service.zip", "attestation": root / "attestation-bundle.json", "candidateRun": {"id": identity.run_id, "attempt": identity.run_attempt}, "standardCiRun": {"id": 9001, "attempt": 1}}
        candidate["serviceZip"].write_bytes(b"synthetic")
        candidate["attestation"].write_bytes(b"synthetic")
        fingerprint = hashlib.sha256(der_key.read_bytes()).hexdigest()
        value = {"contract": deploy_prod.CONFIG_CONTRACT, "version": 1, "repository": provenance.RELEASE_REPOSITORY, "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production"}, "local": {"allowlist": str(allowlist_path), "known_hosts": str(known_hosts), "ssh_identity": str(ssh_identity), "signing_private_key": str(private_key), "signing_public_key": str(public_key), "signing_key_id": "synthetic-owner-key", "signing_key_fingerprint": fingerprint, "ssh_host": "receiver.invalid", "ssh_user": "owner", "ssh_port": 22, "ssh_executable": sys.executable, "scp_executable": sys.executable, "openssl_executable": openssl, "gh_executable": sys.executable, "git_executable": sys.executable, "python_executable": sys.executable}, "custody": {"workspace": str(workspace), "evidence_root": str(evidence)}, "receiver": {"destination": "/srv/clashcookies/publication", "repository_root": "/srv/clashcookies/repository", "receiving_root": "/srv/clashcookies/receiving", "publication_root": "/srv/clashcookies/publication", "prepared_root": "/srv/clashcookies/prepared", "expected_identity": "/srv/clashcookies/custody/expected-identity.json", "trusted_root": "/srv/clashcookies/custody/trusted-root.jsonl", "offline_expectation": "/srv/clashcookies/custody/offline-expectation.json", "attestation_cli": "/usr/local/bin/gh", "authorization_policy": "/srv/clashcookies/custody/authorization-policy.json", "activation_journal": "/srv/clashcookies/custody/activation-journal", "activation_request_root": "/srv/clashcookies/custody/activation-requests", "preparation_script": "/srv/clashcookies/lib/immutable_runtime_preparation.py", "dispatch_script": "/srv/clashcookies/lib/production_workflow_dispatch.py", "adapter_script": "/srv/clashcookies/lib/production_wrapper_immutable_runtime.py", "deployment_lock_file": "/srv/clashcookies/clashcookies-prod-deploy.lock.flock", "legacy_source": "/srv/clashcookies/custody/legacy", "trusted_root_version": "a" * 16, "receiver_python_executable": "python3"}}
        return deploy_prod.DeployConfig(value, root / "deploy.json", checkout), candidate, private_key

    def _binding(self, candidate: dict[str, object], operation_id: str) -> tuple[dict[str, object], str]:
        migration = {key: "b" * 64 for key in ("candidate_inventory_sha256", "incumbent_inventory_sha256", "candidate_schema_sha256", "incumbent_schema_sha256", "incumbent_runtime_integrity_sha256", "database_identity_sha256", "rollback_compatibility_sha256")}
        migration.update({"required": False, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None})
        binding = activation.activation_binding(operation_id=operation_id, retry_key=operation_id, candidate_release=candidate["identityDigest"], preparation_metadata_sha256="d" * 64, incumbent_release=None, previous_known_good_release=None, rollback_target="legacy-runtime-baseline", expected_pointer_generation=4, destination="/srv/clashcookies/prepared", execution_mode="operational", migration=migration)
        return binding, activation.activation_binding_digest(binding)

    def test_deploy_end_to_end_synthetic_uses_real_signing_and_exact_preparation_contract(self) -> None:
        with TemporaryDirectory() as directory:
            config, candidate, _private_key = self._fixture(Path(directory))
            operation_id = "activate-synthetic-e2e"
            binding, binding_digest = self._binding(candidate, operation_id)
            candidate["preparationMetadataSha256"] = "d" * 64
            candidate["binding"] = binding
            candidate["bindingDigest"] = binding_digest
            delivery = deploy_prod.sender.DeliveryResult("published", f"/srv/clashcookies/publication/release-{candidate['identityDigest']}", candidate["identityDigest"], candidate["identity"].artifact_service_zip_sha256, candidate["identity"].artifact_service_zip_bytes, candidate["identity"].archive_sha256, candidate["identity"].archive_bytes, True, True)
            prep_payload = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": candidate["identityDigest"]}}
            final = {"status": "PASS", "operationId": operation_id, "candidateRelease": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "pointerGeneration": 5, "expectedPointerGeneration": 4, "migration": {"required": False, "phase": "not-required", "outcome": None}, "runtime": {"identitySha256": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "operationId": operation_id, "buildSha": candidate["targetSha"]}, "singleton": {"count": 1, "containerId": "synthetic-container"}}
            def runner(command, **kwargs):
                if len(command) >= 3 and command[1:3] == ["pkeyutl", "-sign"]:
                    return deploy_prod._run(command, **kwargs)
                if any("immutable_runtime_preparation.py" in item for item in command):
                    return deploy_prod.CommandResult(0, json.dumps(prep_payload, indent=2), "")
                if any("metadataSha256" in item for item in command):
                    return deploy_prod.CommandResult(0, json.dumps({"metadataSha256": "d" * 64, "bytes": 321}), "")
                raise AssertionError(command)
            with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", return_value={"expected_identity": "/srv/expectations/expected.json", "offline_expectation": "/srv/expectations/offline.json"}), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery), patch.object(deploy_prod, "_probe_binding", return_value={"binding": binding, "bindingDigest": binding_digest}), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", return_value={"status": "success", "runId": 123, "runAttempt": 1, "requestId": operation_id}), patch.object(deploy_prod, "_verify_final", return_value=final):
                self.assertEqual(deploy_prod.deploy(config, runner=runner, input_fn=lambda _prompt: "y"), deploy_prod.EXIT_OK)
            manifest = json.loads(next((Path(directory) / "workspace").glob("activate-*/orchestration.json")).read_text(encoding="utf-8"))
            self.assertEqual(manifest["phase"], "verified")
            records = list((Path(directory) / "workspace").glob("activate-*/forward-release-*-record.json"))
            self.assertEqual(len(records), 1)
            self.assertFalse(records[0].read_bytes().endswith(b"\n"))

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

    def test_deploy_refusal_at_each_approval_boundary_stops_the_orchestration(self) -> None:
        markers = ("prerequisites", "forward-release", "fresh receiver", "read-only inspection", "activation-forward", "private no-replace", "exact main-only", "final receiver")
        for index, marker in enumerate(markers):
            with self.subTest(marker=marker), TemporaryDirectory() as directory:
                config, candidate, _ = self._fixture(Path(directory), f"refusal-{index}")
                operation_id = "activate-refusal"
                binding, binding_digest = self._binding(candidate, operation_id)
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
                final = {"status": "PASS", "operationId": operation_id, "candidateRelease": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "pointerGeneration": 5, "expectedPointerGeneration": 4, "migration": {"required": False, "phase": "not-required", "outcome": None}, "runtime": {"identitySha256": candidate["identityDigest"], "preparationMetadataSha256": "d" * 64, "operationId": operation_id, "buildSha": candidate["targetSha"]}, "singleton": {"count": 1, "containerId": "synthetic-container"}}
                def answer(prompt: str) -> str:
                    return "n" if marker.lower() in prompt.lower() else "y"
                with patch.object(deploy_prod, "resolve_candidate", return_value=candidate), patch.object(deploy_prod, "_verify_receiver_revision_policy", return_value={"policySha256": "a" * 64, "allowlistReady": True}), patch.object(deploy_prod, "_prepare_receiver_expectations", return_value={"expected_identity": "/srv/expectations/expected.json", "offline_expectation": "/srv/expectations/offline.json"}), patch.object(deploy_prod.sender, "deliver_exact_artifact_over_ssh", return_value=delivery), patch.object(deploy_prod, "_probe_binding", return_value={"binding": binding, "bindingDigest": binding_digest}), patch.object(deploy_prod, "_publish_request"), patch.object(deploy_prod, "_dispatch_workflow", return_value={"status": "success", "runId": 123, "runAttempt": 1, "requestId": operation_id}), patch.object(deploy_prod, "_verify_final", return_value=final):
                    with self.assertRaises(deploy_prod.DeployProdError):
                        deploy_prod.deploy(config, runner=runner, input_fn=answer)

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


if __name__ == "__main__":
    unittest.main()
