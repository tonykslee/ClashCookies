"""Linux-only receiver custody seams for deploy_main's embedded scripts.

These tests intentionally execute the exact embedded Python payloads as the
current non-root user.  They are skipped on Windows and run in the existing
Ubuntu CI job; no local Linux installation is required.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import deploy_main
import runtime_artifact_provenance as provenance
from tests.test_runtime_artifact_provenance import trusted_identity


@unittest.skipUnless(os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() != 0, "requires the existing non-root Linux CI user")
class DeployMainLinuxReceiverTests(unittest.TestCase):
    def _config(self, root: Path) -> deploy_main.DeployConfig:
        workspace = root / "owner-workspace"
        workspace.mkdir(mode=0o700)
        known_hosts = root / "known-hosts"
        identity_file = root / "ssh-identity"
        known_hosts.write_text("fixture\n", encoding="utf-8")
        identity_file.write_text("fixture\n", encoding="utf-8")
        receiver_root = root / "receiver"
        custody = receiver_root / "custody"
        custody.mkdir(mode=0o700)
        (receiver_root / "requests").mkdir(mode=0o700)
        allowlist_path = custody / "revision-allowlist.json"
        policy_path = custody / "receiver-authorization-policy.json"
        allowlist_path.write_text(json.dumps({"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": ["a" * 40], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": ["b" * 40]}), encoding="utf-8")
        policy_path.write_text(json.dumps({"contract": "clashcookies.receiver-authorization-policy", "version": 1, "allowlist_path": str(allowlist_path), "public_key_path": str(custody / "public.pem"), "key_id": "owner-test", "key_fingerprint": "0" * 64, "repository": "tonykslee/ClashCookies", "destination": str(receiver_root / "publication"), "artifact_class": "production-candidate-runtime-evidence-v1", "authorization_context": "owner-approved-production-candidate-delivery-v1", "journal_path": str(custody / "delivery-journal")}), encoding="utf-8")
        (custody / "delivery-journal").mkdir(mode=0o700)
        (custody / "public.pem").write_text("fixture\n", encoding="utf-8")
        values = {
            "contract": deploy_main.CONFIG_CONTRACT,
            "version": 1,
            "repository": "tonykslee/ClashCookies",
            "local": {"known_hosts": str(known_hosts), "ssh_identity": str(identity_file), "ssh_host": "receiver", "ssh_user": "owner", "ssh_port": 22, "ssh_executable": "ssh", "scp_executable": "scp"},
            "custody": {"workspace": str(workspace), "evidence_root": str(root / "evidence"), "allowlist": str(root / "owner-allowlist.json")},
            "receiver": {"publication_root": str(receiver_root / "publication"), "prepared_root": str(receiver_root / "prepared"), "expected_identity": str(receiver_root / "candidate-identity.json"), "offline_expectation": str(custody / "offline-verification-expectation.json"), "authorization_policy": str(policy_path), "trusted_root": str(custody / "trusted-root.jsonl"), "activation_request_root": str(receiver_root / "requests")},
        }
        values["custody"]["evidence_root"] = str(root / "evidence")
        Path(values["custody"]["evidence_root"]).mkdir(mode=0o700)
        Path(values["receiver"]["publication_root"]).mkdir(mode=0o700)
        Path(values["receiver"]["prepared_root"]).mkdir(mode=0o700)
        for path in (Path(values["receiver"]["expected_identity"]), Path(values["receiver"]["offline_expectation"])):
            path.write_bytes(b"{}\n")
            path.chmod(0o600)
        local_allowlist = Path(values["custody"]["allowlist"])
        local_allowlist.write_bytes(allowlist_path.read_bytes())
        return deploy_main.DeployConfig(values, root / "deploy-main.json", ROOT)

    @staticmethod
    def _runner(command: list[str], **_: object) -> deploy_main.CommandResult:
        remote = command[-1]
        tokens = shlex.split(remote, posix=True)
        code = tokens[tokens.index("-c") + 1]
        arguments = json.loads(tokens[-1])
        result = subprocess.run([sys.executable, "-c", code, json.dumps(arguments, sort_keys=True)], capture_output=True, text=True, check=False)
        return deploy_main.CommandResult(result.returncode, result.stdout, result.stderr)

    def _receiver(self, config: deploy_main.DeployConfig) -> dict[str, object]:
        policy_path = Path(config.receiver["authorization_policy"])
        policy = json.loads(policy_path.read_text(encoding="utf-8"))
        allowlist = Path(policy["allowlist_path"])
        return {"authorizationPolicy": {"path": str(policy_path), "allowlistPath": str(allowlist), "allowlistSha256": hashlib.sha256(allowlist.read_bytes()).hexdigest(), "allowlist": json.loads(allowlist.read_text(encoding="utf-8"))}, "expectations": {"identityPath": config.receiver["expected_identity"], "identitySha256": hashlib.sha256(b"{}\n").hexdigest(), "expectationPath": config.receiver["offline_expectation"], "expectationSha256": hashlib.sha256(b"{}\n").hexdigest()}}

    def test_non_root_allowlist_and_private_request_custody_execute_embedded_scripts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clashcookies-linux-custody-") as directory:
            root = Path(directory)
            config = self._config(root)
            receiver = self._receiver(config)
            local_allowlist = Path(config.custody["allowlist"])
            result = deploy_main._install_remote_allowlist(config, local_allowlist, receiver, "linux-cas", runner=self._runner)
            self.assertTrue(result["compareAndSwap"])
            envelope = root / "activation-envelope.json"
            envelope.write_bytes(b"canonical-authorization\n")
            request = {"contract": deploy_main.REQUEST_CONTRACT, "version": 1, "requestId": "linux-custody", "mode": "activate"}
            staged = deploy_main._stage_request(config, request, envelope, "linux-custody", runner=self._runner)
            self.assertTrue(staged.is_file())
            remote_request = Path(config.receiver["activation_request_root"]) / "linux-custody" / "request.json"
            self.assertEqual(remote_request.read_bytes(), staged.read_bytes())

    def test_two_exact_candidates_install_and_validate_receiver_expectations(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clashcookies-linux-expectations-") as directory:
            root = Path(directory)
            config = self._config(root)
            receiver = self._receiver(config)
            identity_one = trusted_identity()
            identity_two = replace(identity_one, source_sha="2" * 40, producer_revision="2" * 40, signer_revision="2" * 40)
            for index, identity in enumerate((identity_one, identity_two), 1):
                result = deploy_main._install_remote_expectations(config, identity, receiver, f"linux-expectation-{index}", runner=self._runner)
                self.assertTrue(result["trustPreserved"])
                identity_value = json.loads(Path(config.receiver["expected_identity"]).read_text(encoding="utf-8"))
                expectation_value = json.loads(Path(config.receiver["offline_expectation"]).read_text(encoding="utf-8"))
                typed = provenance.TrustedReleaseIdentity(**identity_value)
                provenance.validate_expectation_identity_binding(typed, expectation_value)
                self.assertEqual(typed.source_sha, identity.source_sha)
                receiver["expectations"]["identitySha256"] = hashlib.sha256(Path(config.receiver["expected_identity"]).read_bytes()).hexdigest()
                receiver["expectations"]["expectationSha256"] = hashlib.sha256(Path(config.receiver["offline_expectation"]).read_bytes()).hexdigest()

    def test_generated_migration_binding_is_accepted_by_transaction_contract(self) -> None:
        migration = {"required": False, "candidate_inventory_sha256": "a" * 64, "incumbent_inventory_sha256": "b" * 64, "candidate_schema_sha256": "c" * 64, "incumbent_schema_sha256": "c" * 64, "incumbent_runtime_integrity_sha256": "d" * 64, "database_identity_sha256": "e" * 64, "rollback_compatibility_sha256": "f" * 64, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}
        activation = deploy_main._load_module(ROOT / "scripts" / "durable_activation_transaction.py", "linux_generated_activation_contract")
        binding = activation.activation_binding(operation_id="linux-operation", retry_key="linux-retry", candidate_release="1" * 64, preparation_metadata_sha256="2" * 64, incumbent_release="legacy-runtime-baseline", previous_known_good_release="legacy-runtime-baseline", rollback_target="legacy-runtime-baseline", expected_pointer_generation=3, destination="/srv/clashcookies/retention/prepared", execution_mode="operational", migration=migration)
        self.assertEqual(binding["migration"]["database_identity_sha256"], "e" * 64)

        tx = object.__new__(activation.ActivationTransaction)
        tx.prepared_root = Path("/srv/clashcookies/retention/prepared")
        tx.store = Mock()
        tx.store.root = Path("/srv/clashcookies/retention/publication")
        tx.store.load.return_value = {"active_release": "legacy-runtime-baseline", "previous_known_good_release": "legacy-runtime-baseline", "pointer_generation": 3}
        tx._locked = lambda: nullcontext()
        tx.delivery_envelope = {}
        tx.delivery_journal = Mock()
        tx.journal = Mock()
        tx.trust = Mock()
        tx.revision_allowlist = Mock()
        tx._activation_admission = Mock(return_value=SimpleNamespace(identity_sha256="1" * 64, preparation_metadata_sha256="2" * 64))
        integer_fields = {"repository_id", "repository_owner_id", "run_id", "run_attempt", "artifact_id", "artifact_service_zip_bytes", "archive_bytes"}
        identity = {name: (1 if name in integer_fields else "x") for name in activation.retention.provenance.TrustedReleaseIdentity.__dataclass_fields__}
        tx._candidate = Mock(return_value=(identity, None, None))
        tx._verify_delivery_reservation = Mock()
        captured: dict[str, object] = {}

        def verify(_envelope, _identity, *, operation, binding, now=None):
            captured["binding"] = binding
            return SimpleNamespace(verification=SimpleNamespace(record_sha256="c" * 64), authorization_id="authorization", retry_key="linux-retry", scope=operation)

        tx._verify_activation_authorization = verify
        tx.store._authority_from_journal.return_value = object()
        tx.store.begin_activation.return_value = {"phase": "validated-intent"}
        result = tx.begin(operation_id="linux-operation", retry_key="linux-retry", identity_sha256="1" * 64, preparation_metadata_sha256="2" * 64, envelope={}, rollback_target="legacy-runtime-baseline", execution_mode="operational", migration=migration)
        self.assertEqual(result["phase"], "validated-intent")
        accepted = captured["binding"]
        self.assertEqual(accepted["migration"]["database_identity_sha256"], "e" * 64)
        self.assertEqual(activation.activation_binding_digest(accepted), activation.activation_binding_digest(binding))

