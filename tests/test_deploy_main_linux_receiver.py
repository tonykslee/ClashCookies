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
from datetime import datetime, timedelta, timezone
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import deploy_main
import immutable_runtime_preparation as preparation
import runtime_artifact_provenance as provenance
import trusted_ssh_artifact_delivery as delivery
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
        known_hosts.chmod(0o600)
        identity_file.chmod(0o600)
        receiver_root = root / "receiver"
        receiver_root.mkdir(mode=0o700)
        custody = receiver_root / "custody"
        custody.mkdir(mode=0o700, parents=True)
        (receiver_root / "requests").mkdir(mode=0o700, parents=True)
        allowlist_path = custody / "revision-allowlist.json"
        policy_path = custody / "receiver-authorization-policy.json"
        allowlist_path.write_text(json.dumps({"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": ["a" * 40], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": ["b" * 40]}), encoding="utf-8")
        allowlist_path.chmod(0o600)
        policy = {"contract": "clashcookies.receiver-authorization-policy", "version": 1, "allowlist_path": str(allowlist_path), "public_key_path": str(custody / "public.pem"), "key_id": "owner-test", "key_fingerprint": "0" * 64, "repository": "tonykslee/ClashCookies", "destination": str(receiver_root / "publication"), "artifact_class": "production-candidate-runtime-evidence-v1", "authorization_context": "owner-approved-production-candidate-delivery-v1", "journal_path": str(custody / "delivery-journal")}
        policy_path.write_bytes(provenance._canonical_json(policy))
        policy_path.chmod(0o600)
        (custody / "delivery-journal").mkdir(mode=0o700)
        (custody / "public.pem").write_text("fixture\n", encoding="utf-8")
        (custody / "public.pem").chmod(0o600)
        operational_custody = custody / "operational"
        operational_custody.mkdir(mode=0o700)
        values = {
            "contract": deploy_main.CONFIG_CONTRACT,
            "version": 1,
            "repository": "tonykslee/ClashCookies",
            "local": {"known_hosts": str(known_hosts), "ssh_identity": str(identity_file), "ssh_host": "receiver", "ssh_user": "owner", "ssh_port": 22, "ssh_executable": "ssh", "scp_executable": "scp"},
            "custody": {"workspace": str(workspace), "evidence_root": str(root / "evidence"), "allowlist": str(root / "owner-allowlist.json")},
            "receiver": {"publication_root": str(receiver_root / "publication"), "prepared_root": str(receiver_root / "prepared"), "expected_identity": str(receiver_root / "candidate-identity.json"), "offline_expectation": str(custody / "offline-verification-expectation.json"), "authorization_policy": str(policy_path), "trusted_root": str(custody / "trusted-root.jsonl"), "operational_custody_root": str(operational_custody), "receiving_root": str(receiver_root / "receiving"), "activation_request_root": str(receiver_root / "requests"), "receiver_python_executable": "/usr/bin/python3"},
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
        local_allowlist.chmod(0o600)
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

    def test_non_root_receiver_scripts_refuse_broad_private_ancestor(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clashcookies-linux-unsafe-custody-") as directory:
            root = Path(directory)
            config = self._config(root)
            receiver = self._receiver(config)
            custody = Path(config.receiver["authorization_policy"]).parent
            custody.chmod(0o755)
            try:
                with self.assertRaises(deploy_main.DeployMainError):
                    deploy_main._install_remote_allowlist(config, Path(config.custody["allowlist"]), receiver, "linux-unsafe", runner=self._runner)
            finally:
                custody.chmod(0o700)

    def test_non_root_embedded_preflight_requires_independent_recovery_and_live_observations(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clashcookies-linux-preflight-") as directory:
            root = Path(directory)
            config = self._config(root)
            receiver_root = Path(config.receiver["publication_root"]).parent
            custody = Path(config.receiver["authorization_policy"]).parent
            activation_journal = custody / "activation-journal"
            activation_journal.mkdir(mode=0o700)
            config.receiver.update({
                "activation_journal": str(activation_journal),
                "backup_max_age_seconds": 3600,
                "host_headroom_bytes": 1024,
                "host_headroom_inodes": 1,
                "backup_service": "clashcookies-backup.service",
                "container_name": "clashcookies-app",
                "host_port": 8085,
                "health_path": "/healthz",
            })
            publication = Path(config.receiver["publication_root"])
            state = {"active_release": "legacy-runtime-baseline", "previous_known_good_release": "legacy-runtime-baseline", "pointer_generation": 4, "activation_operations": {}}
            (publication / "retention-state.json").write_text(json.dumps(state), encoding="utf-8")
            now = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat().replace("+00:00", "Z")
            recovery = {"contract": "clashcookies.backup-recovery-evidence", "version": 1, "authenticated": True, "source": "backup-recovery-verification", "backupId": "fixture-backup-001", "verifiedAt": now, "restore": {"status": "verified", "mode": "disposable", "databaseIdentitySha256": "e" * 64, "archiveSha256": "5" * 64}}
            operational_custody = Path(config.receiver["operational_custody_root"])
            recovery_path = operational_custody / "backup-recovery-evidence.json"
            recovery_path.write_bytes(provenance._canonical_json(recovery))
            recovery_path.chmod(0o600)
            prerequisites = {"contract": "clashcookies.receiver-operational-prerequisites", "version": 1, "source": "receiver-established-release-inspection", "observedAt": now, "freshUntil": (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat().replace("+00:00", "Z"), "blocking": []}
            prerequisites_path = operational_custody / "operational-prerequisites.json"
            prerequisites_path.write_bytes(provenance._canonical_json(prerequisites))
            prerequisites_path.chmod(0o600)
            policy_path = Path(config.receiver["authorization_policy"])
            policy_before = policy_path.read_bytes()
            tool_root = root / "tools"
            tool_root.mkdir(mode=0o700)
            def tool(name: str, source: str) -> str:
                path = tool_root / name
                path.write_text("#!/usr/bin/env python3\n" + source, encoding="utf-8")
                path.chmod(0o700)
                return str(path)
            config.receiver.update({
                "systemctl_executable": tool("systemctl", "import sys\nprint('Result=success ActiveState=active')"),
                "journalctl_executable": tool("journalctl", "import json,time\nprint(json.dumps({'MESSAGE':'[backup] completed backupId=fixture-backup-001','__REALTIME_TIMESTAMP':str(int((time.time()-5)*1000000))}))"),
                "docker_executable": tool("docker", "import json,sys\nprint('container-id-1' if sys.argv[1] == 'ps' else json.dumps([{'Config':{'Labels':{'com.clashcookies.runtime':'immutable'}}}]))"),
                "curl_executable": tool("curl", "import json\nprint(json.dumps({'status':'ok','service':'clashcookies','runtime':{'runtime_identity_sha256':'legacy-runtime-baseline'}}))"),
                "df_executable": tool("df", f"print('Filesystem 1024-blocks Used Available Capacity Mounted on')\nprint('/dev/one 1000000 1 999999 1% {publication}')\nprint('/dev/two 1000000 1 999999 1% {config.receiver['prepared_root']}')"),
            })
            parity = {}
            for name, payload in (("wrapper_script", b"wrapper\n"), ("adapter_script", b"adapter\n"), ("dispatch_script", b"dispatch\n")):
                path = root / name
                path.write_bytes(payload)
                path.chmod(0o700)
                config.receiver[name] = str(path)
                config.receiver["approved_" + name.removesuffix("_script") + "_sha256"] = hashlib.sha256(payload).hexdigest()
            result = deploy_main._receiver_preflight(config, "a" * 40, identity_sha=None, runner=self._runner)
            operational = result["operational"]
            self.assertTrue(operational["backup"]["recoverable"])
            self.assertEqual(operational["backup"]["restore"]["databaseIdentitySha256"], "e" * 64)
            self.assertEqual(operational["health"]["runtime"]["runtime_identity_sha256"], "legacy-runtime-baseline")
            self.assertTrue(operational["storage"]["availableInodes"])
            self.assertEqual(policy_path.read_bytes(), policy_before)
            identity = provenance.TrustedReleaseIdentity(**trusted_identity().__dict__)
            with patch.dict(os.environ, {delivery.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path), preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path)}, clear=False):
                delivery._load_receiver_authorization_policy(policy_path, ROOT, Path(config.receiver["receiving_root"]), Path(config.receiver["publication_root"]), identity)
                preparation._load_policy(policy_path, ROOT, Path(config.receiver["publication_root"]), Path(config.receiver["prepared_root"]), Path(config.receiver["trusted_root"]))
            recovery["restore"]["status"] = "asserted"
            recovery_path.write_bytes(provenance._canonical_json(recovery))
            recovery_path.chmod(0o600)
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._receiver_preflight(config, "a" * 40, identity_sha=None, runner=self._runner)
            recovery["restore"]["status"] = "verified"
            recovery_path.write_bytes(provenance._canonical_json(recovery))
            recovery_path.chmod(0o600)
            recovery_path.unlink()
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._receiver_preflight(config, "a" * 40, identity_sha=None, runner=self._runner)
            recovery_path.write_bytes(provenance._canonical_json(recovery))
            recovery_path.chmod(0o600)
            prerequisites["freshUntil"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat().replace("+00:00", "Z")
            prerequisites_path.write_bytes(provenance._canonical_json(prerequisites))
            prerequisites_path.chmod(0o600)
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._receiver_preflight(config, "a" * 40, identity_sha=None, runner=self._runner)
            prerequisites["freshUntil"] = (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat().replace("+00:00", "Z")
            prerequisites.pop("contract")
            prerequisites_path.write_bytes(provenance._canonical_json(prerequisites))
            prerequisites_path.chmod(0o600)
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main._receiver_preflight(config, "a" * 40, identity_sha=None, runner=self._runner)

    def test_exact_v1_policy_is_accepted_by_all_three_policy_loaders(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clashcookies-policy-contract-") as directory:
            root = Path(directory)
            config = self._config(root)
            policy_path = Path(config.receiver["authorization_policy"])
            policy = json.loads(policy_path.read_text(encoding="utf-8"))
            self.assertEqual(set(policy), deploy_main.RECEIVER_AUTHORIZATION_POLICY_FIELDS)
            identity = provenance.TrustedReleaseIdentity(**trusted_identity().__dict__)
            with patch.dict(os.environ, {delivery.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path), preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path)}, clear=False):
                delivery._load_receiver_authorization_policy(policy_path, ROOT, Path(config.receiver["receiving_root"]), Path(config.receiver["publication_root"]), identity)
                preparation._load_policy(policy_path, ROOT, Path(config.receiver["publication_root"]), Path(config.receiver["prepared_root"]), Path(config.receiver["trusted_root"]))
            self.assertEqual(policy_path.read_bytes(), provenance._canonical_json(policy))
            policy["recovery_evidence_path"] = str(root / "unsupported-recovery.json")
            policy_path.write_bytes(provenance._canonical_json(policy))
            with patch.dict(os.environ, {delivery.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path), preparation.RECEIVER_AUTHORIZATION_POLICY_ENV: str(policy_path)}, clear=False):
                with self.assertRaises(delivery.DeliveryError):
                    delivery._load_receiver_authorization_policy(policy_path, ROOT, Path(config.receiver["receiving_root"]), Path(config.receiver["publication_root"]), identity)
                with self.assertRaises(preparation.PreparationError):
                    preparation._load_policy(policy_path, ROOT, Path(config.receiver["publication_root"]), Path(config.receiver["prepared_root"]), Path(config.receiver["trusted_root"]))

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
            identity_before = Path(config.receiver["expected_identity"]).read_bytes()
            expectation_before = Path(config.receiver["offline_expectation"]).read_bytes()
            Path(config.receiver["offline_expectation"]).chmod(0o644)
            try:
                with self.assertRaises(deploy_main.DeployMainError):
                    deploy_main._install_remote_expectations(config, replace(identity_two, source_sha="3" * 40, producer_revision="3" * 40, signer_revision="3" * 40), receiver, "linux-expectation-partial", runner=self._runner)
            finally:
                Path(config.receiver["offline_expectation"]).chmod(0o600)
            self.assertEqual(Path(config.receiver["expected_identity"]).read_bytes(), identity_before)
            self.assertEqual(Path(config.receiver["offline_expectation"]).read_bytes(), expectation_before)

    def test_generated_migration_binding_matches_canonical_contract(self) -> None:
        migration = {"required": False, "candidate_inventory_sha256": "a" * 64, "incumbent_inventory_sha256": "b" * 64, "candidate_schema_sha256": "c" * 64, "incumbent_schema_sha256": "c" * 64, "incumbent_runtime_integrity_sha256": "d" * 64, "database_identity_sha256": "e" * 64, "rollback_compatibility_sha256": "f" * 64, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}
        activation = deploy_main._load_module(ROOT / "scripts" / "durable_activation_transaction.py", "linux_generated_activation_contract")
        binding = activation.activation_binding(operation_id="linux-operation", retry_key="linux-retry", candidate_release="1" * 64, preparation_metadata_sha256="2" * 64, incumbent_release="legacy-runtime-baseline", previous_known_good_release="legacy-runtime-baseline", rollback_target="legacy-runtime-baseline", expected_pointer_generation=3, destination="/srv/clashcookies/retention/prepared", execution_mode="operational", migration=migration)
        self.assertEqual(binding["migration"]["database_identity_sha256"], "e" * 64)

        self.assertEqual(activation.activation_binding_digest(binding), activation.activation_binding_digest(dict(binding)))


class ActivationAuthorizationCryptoTests(unittest.TestCase):
    def test_actual_signed_activation_authorization_is_bound_to_canonical_migration_plan(self) -> None:
        activation = deploy_main._load_module(ROOT / "scripts" / "durable_activation_transaction.py", "actual_activation_crypto_contract")
        activation_provenance = activation.provenance
        identity = activation_provenance.TrustedReleaseIdentity(**trusted_identity().__dict__)
        migration = {"required": False, "candidate_inventory_sha256": "a" * 64, "incumbent_inventory_sha256": "b" * 64, "candidate_schema_sha256": "c" * 64, "incumbent_schema_sha256": "c" * 64, "incumbent_runtime_integrity_sha256": "d" * 64, "database_identity_sha256": "e" * 64, "rollback_compatibility_sha256": "f" * 64, "phase": "not-required", "outcome": None, "evidence_sha256": None, "observed_at": None}
        binding = activation.activation_binding(operation_id="crypto-operation", retry_key="crypto-retry", candidate_release="1" * 64, preparation_metadata_sha256="2" * 64, incumbent_release="legacy-runtime-baseline", previous_known_good_release="legacy-runtime-baseline", rollback_target="legacy-runtime-baseline", expected_pointer_generation=3, destination="/srv/clashcookies/retention/prepared", execution_mode="operational", migration=migration)
        with tempfile.TemporaryDirectory(prefix="clashcookies-activation-crypto-") as directory:
            root = Path(directory)
            private_key = root / "private.pem"
            public_key = root / "public.pem"
            der_key = root / "public.der"
            for command in (("openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private_key)), ("openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)), ("openssl", "pkey", "-pubin", "-in", str(public_key), "-outform", "DER", "-out", str(der_key))):
                generated = subprocess.run(command, capture_output=True, text=True, check=False)
                self.assertEqual(generated.returncode, 0, generated.stderr)
            private_key.chmod(0o600)
            public_key.chmod(0o600)
            der_key.chmod(0o600)
            fingerprint = hashlib.sha256(der_key.read_bytes()).hexdigest()
            issued = "2026-11-30T12:00:00Z"
            expires = "2026-12-01T12:00:00Z"
            record = activation_provenance.prepare_owner_authorization_record(identity, authorization_id="activation-crypto", issued_at=issued, expires_at=expires, signing_key_id="owner-test", scope="activation-forward", verification_context_sha256=activation.activation_binding_digest(binding))
            record_path = root / "record.json"
            signature_path = root / "record.sig"
            record_path.write_bytes(activation_provenance._canonical_json(record))
            signed = subprocess.run(("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(private_key), "-in", str(record_path), "-out", str(signature_path)), capture_output=True, text=True, check=False)
            self.assertEqual(signed.returncode, 0, signed.stderr)
            envelope = activation_provenance.assemble_owner_authorization_envelope(record, signature_path.read_bytes(), "owner-test")
            trust = activation_provenance.AuthorizationTrustConfig(public_key, "owner-test", fingerprint, ROOT)
            tx = object.__new__(activation.ActivationTransaction)
            tx.trust = trust
            tx.revision_allowlist = activation_provenance.AuthorizationRevisionAllowlist(producer_workflow=activation_provenance.RELEASE_PRODUCER_WORKFLOW, producer_revisions=(identity.producer_revision,), signer_workflow=activation_provenance.RELEASE_SIGNER_WORKFLOW, signer_revisions=(identity.signer_revision,))
            authorized = tx._verify_activation_authorization(envelope, identity.__dict__, operation="activation-forward", binding=binding, now=datetime(2026, 11, 30, 13, tzinfo=timezone.utc))
            self.assertEqual(authorized.verification.record_sha256, hashlib.sha256(activation_provenance._canonical_json(record)).hexdigest())
            altered = dict(binding)
            altered["migration"] = dict(binding["migration"])
            altered["migration"]["database_identity_sha256"] = "9" * 64
            with self.assertRaises(activation.ActivationError):
                tx._verify_activation_authorization(envelope, identity.__dict__, operation="activation-forward", binding=altered, now=datetime(2026, 11, 30, 13, tzinfo=timezone.utc))

