from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import deploy_main
import durable_activation_transaction as activation
import runtime_artifact_provenance as provenance
import tests.test_runtime_artifact_provenance as provenance_contract
import trusted_ssh_artifact_delivery as sender


class DisposableDeploymentTransport:
    """A local transport that executes the orchestration's embedded probes.

    GitHub, SSH, Docker and the receiver filesystem are all disposable here.
    The deployment coordinator, provenance validators, signing code, request
    custody probe, preparation readback probe and activation verification probe
    remain the production implementations.
    """

    def __init__(self, root: Path, config_value: dict[str, object], targets: list[str], *, initial_expectations_present: bool = True) -> None:
        self.root = root
        self.config_value = config_value
        self.targets = targets
        self.target_index = 0
        self.current_target = targets[0]
        self.current_identity = ""
        self.current_preparation = ""
        self.current_operation = ""
        self.interrupt_after_commit = False
        self.activation_calls = 0
        self.stale_operational = False
        self.initial_expectations_present = initial_expectations_present
        self.calls: list[list[str]] = []
        self.workflow_query_endpoints: list[str] = []
        self.posix_to_native: dict[str, Path] = {}
        receiver = config_value["receiver"]
        assert isinstance(receiver, dict)
        remote = root / "receiver"
        for name, value in receiver.items():
            if isinstance(value, str) and value.startswith("/"):
                self.posix_to_native[value] = remote / name
        self.publication = self.posix_to_native[receiver["publication_root"]]
        self.state_path = self.publication / "retention-state.json"
        self.allowlist = root / "receiver" / "allowlist.json"
        self.expected_identity = root / "receiver" / "candidate-identity.json"
        self.offline_expectation = root / "receiver" / "offline-verification-expectation.json"
        self.observation = root / "receiver" / "observation.json"
        self.recovery_archive = root / "recovery" / "clashcookies-prod-fixture-backup-001.dump.age"
        self.recovery_evidence = root / "owner" / "evidence" / "recovery-evidence.json"
        self._write_receiver_fixture()
        self._write_runtime_tools()

    def _write_receiver_fixture(self) -> None:
        self.publication.mkdir(parents=True, exist_ok=True)
        for name in ("activation_journal",):
            self.posix_to_native[self.config_value["receiver"][name]].mkdir(parents=True, exist_ok=True)  # type: ignore[index]
        delivery_journal = self.root / "receiver" / "delivery-journal"
        delivery_journal.mkdir(parents=True, exist_ok=True)
        for path in self.posix_to_native.values():
            path.parent.mkdir(parents=True, exist_ok=True)
        self.expected_identity = self.posix_to_native[self.config_value["receiver"]["expected_identity"]]  # type: ignore[index]
        self.offline_expectation = self.posix_to_native[self.config_value["receiver"]["offline_expectation"]]  # type: ignore[index]
        self.posix_to_native[self.config_value["receiver"]["activation_request_root"]].mkdir(parents=True, exist_ok=True)  # type: ignore[index]
        if self.initial_expectations_present:
            self.expected_identity.write_text(json.dumps({"source_sha": "0" * 40}), encoding="utf-8")
            self.offline_expectation.write_text(json.dumps({"source_sha": "0" * 40}), encoding="utf-8")
        self.allowlist.write_text(json.dumps(self._allowlist(), sort_keys=True), encoding="utf-8")
        policy = {
            "contract": "clashcookies.receiver-authorization-policy",
            "version": 1,
            "repository": "tonykslee/ClashCookies",
            "destination": self.config_value["receiver"]["publication_root"],  # type: ignore[index]
            "artifact_class": "production-candidate-runtime-evidence-v1",
            "authorization_context": "owner-approved-production-candidate-delivery-v1",
            "public_key_path": self.config_value["receiver"]["trusted_root"],  # type: ignore[index]
            "key_id": "owner-test",
            "key_fingerprint": "0" * 64,
            "allowlist_path": "/srv/clashcookies/custody/revision-allowlist.json",
            "journal_path": "/srv/clashcookies/custody/delivery-journal",
        }
        policy_path = self.posix_to_native[self.config_value["receiver"]["authorization_policy"]]  # type: ignore[index]
        policy_path.write_text(json.dumps(policy, sort_keys=True), encoding="utf-8")
        (self.publication / "retention-state.json").write_text(json.dumps({
            "active_release": "legacy-runtime-baseline",
            "previous_known_good_release": "legacy-runtime-baseline",
            "pointer_generation": 0,
            "releases": {},
            "activation_operations": {},
        }, sort_keys=True), encoding="utf-8")
        self.recovery_archive.parent.mkdir(parents=True, exist_ok=True)
        self.recovery_archive.write_bytes(b"disposable archive bytes produced by the recovery fixture")
        archive_sha = hashlib.sha256(self.recovery_archive.read_bytes()).hexdigest()
        now = datetime.now(timezone.utc)
        recovery = {
            "contract": deploy_main.WINDOWS_RECOVERY_EVIDENCE_CONTRACT,
            "version": 1,
            "source": {"authority": "existing-production-wrapper-operational-preflight", "databaseIdentitySha256": "e" * 64},
            "status": "verified",
            "backup": {
                "backupId": "fixture-backup-001",
                "archivePath": str(self.recovery_archive),
                "archiveSha256": archive_sha,
                "archiveBytes": self.recovery_archive.stat().st_size,
                "objectKey": "clashcookies-prod/daily/fixture/clashcookies-prod-fixture-backup-001.dump.age",
                "objectSha256": archive_sha,
                "objectBytes": self.recovery_archive.stat().st_size,
            },
            "restore": {
                "status": "verified",
                "mode": "disposable",
                "observedAt": now.isoformat().replace("+00:00", "Z"),
                "freshUntil": (now + timedelta(hours=24)).isoformat().replace("+00:00", "Z"),
                "destinationDatabaseIdentitySha256": "d" * 64,
                "pgRestoreList": "verified",
                "transactionalRestore": "verified",
            },
        }
        self.recovery_evidence.parent.mkdir(parents=True, exist_ok=True)
        self.recovery_evidence.write_bytes(deploy_main._canonical(recovery) + b"\n")

    @staticmethod
    def _allowlist(producer: str = "a" * 40, signer: str = "b" * 40) -> dict[str, object]:
        return {"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": [producer], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": [signer]}

    @staticmethod
    def _migration() -> dict[str, object]:
        return {
            "required": False,
            "candidate_inventory_sha256": "a" * 64,
            "incumbent_inventory_sha256": "b" * 64,
            "candidate_schema_sha256": "c" * 64,
            "incumbent_schema_sha256": "c" * 64,
            "incumbent_runtime_integrity_sha256": "d" * 64,
            "database_identity_sha256": "e" * 64,
            "rollback_compatibility_sha256": "f" * 64,
            "compatibility": {
                "contract": "clashcookies.raid-existing-schema-baseline-v1",
                "version": 1,
                "migration_name": "20260508110000_add_raid_intel_layout_marks",
                "database_checksum": "1" * 64,
                "observed_layout": "candidate",
                "compatible_runtimes": ["incumbent", "candidate"],
                "database_migration_required": False,
            },
            "phase": "not-required",
            "outcome": None,
            "evidence_sha256": None,
            "observed_at": None,
        }

    def _operational(self) -> dict[str, object]:
        now = datetime.now(timezone.utc)
        if self.stale_operational:
            now = now - timedelta(hours=2)
        return {
            "contract": "clashcookies.receiver-operational-observation",
            "version": 2,
            "authenticated": True,
            "source": "receiver-established-operational-inspection",
            "observedAt": now.isoformat().replace("+00:00", "Z"),
            "freshUntil": (now - timedelta(minutes=1) if self.stale_operational else now + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
            # The receiver reports only the backup service's retained object.
            # Recoverability is added by deploy_main only after it consumes the
            # owner-operated Windows observation above.
            "backup": {"fresh": True, "recoverable": False, "backupId": "fixture-backup-001"},
            "health": {"status": "ok", "service": "clashcookies"},
            "singleton": {"count": 1, "owner": "receiver-retention"},
            "storage": {"capacitySufficient": True},
            "migrationPlan": self._migration(),
            "parity": {"wrapper_script": {"sha256": "1" * 64}, "adapter_script": {"sha256": "2" * 64}, "dispatch_script": {"sha256": "3" * 64}},
            "prerequisites": {"blocking": []},
        }

    def _write_runtime_tools(self) -> None:
        tools = self.root / "tools"
        tools.mkdir()
        image_digest = provenance.RELEASE_IMAGE.split("@", 1)[1]
        docker_py = tools / "docker.py"
        docker_py.write_text(
            "import json, os, sys\n"
            "obs=json.loads(open(os.environ['FAKE_OBSERVATION'], encoding='utf-8').read())\n"
            "a=sys.argv[1:]\n"
            "if a and a[0]=='ps': print('container-id-123')\n"
            f"elif len(a)>=2 and a[0]=='inspect': print(json.dumps([{{'Id':'container-id-123','Image':'sha256:image-id','Config':{{'Image':'ghcr.io/tonykslee/clashcookies@{image_digest}','Labels':obs['labels']}},'RepoDigests':['ghcr.io/tonykslee/clashcookies@{image_digest}']}}]))\n"
            f"elif len(a)>=3 and a[0]=='image' and a[1]=='inspect': print(json.dumps([{{'Id':'sha256:image-id','Architecture':'amd64','Os':'linux','RepoDigests':['ghcr.io/tonykslee/clashcookies@{image_digest}']}}]))\n"
            "else: raise SystemExit(1)\n", encoding="utf-8"
        )
        curl_py = tools / "curl.py"
        curl_py.write_text(
            "import json, os\n"
            "obs=json.loads(open(os.environ['FAKE_OBSERVATION'], encoding='utf-8').read())\n"
            "print(json.dumps({'status':'ok','service':'clashcookies','timestamp':obs['timestamp'],'runtime':obs['runtime'],'checks':{'database':'ok','discord':'ok'}}))\n", encoding="utf-8"
        )
        for name, script in (("docker", docker_py), ("curl", curl_py)):
            cmd = tools / f"{name}.cmd"
            cmd.write_text(f'@"{sys.executable}" "{script}" %*\n', encoding="utf-8")
        self.tool_path = tools

    def _translate(self, value: object) -> object:
        if isinstance(value, dict):
            return {key: self._translate(item) for key, item in value.items()}
        if isinstance(value, list):
            return [self._translate(item) for item in value]
        if isinstance(value, str):
            for remote, native in sorted(self.posix_to_native.items(), key=lambda item: len(item[0]), reverse=True):
                if value == remote:
                    return str(native)
                if value.startswith(remote + "/"):
                    return str(native / value[len(remote) + 1:].replace("/", os.sep))
        return value

    def _selection_request(self, target: str, producer: str, signer: str) -> dict[str, object]:
        candidate_id = provenance_contract.RUN_ID
        ci_id = provenance_contract.STANDARD_CI_RUN_ID
        request = {
            "repository": "tonykslee/ClashCookies", "repository_id": int(provenance.RELEASE_REPOSITORY_ID), "repository_owner_id": int(provenance.RELEASE_REPOSITORY_OWNER_ID),
            "source_ref": "refs/heads/main", "source_sha": target, "event": "push", "signer_workflow": deploy_main.CANDIDATE_WORKFLOW,
            "signer_revision": signer, "producer_revision": producer, "run_id": candidate_id, "run_attempt": 2,
            "artifact_name": provenance.expected_artifact_name(candidate_id, 2), "artifact_class": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
            "archive_name": f"clashcookies-runtime-{target}.tar.gz", "platform": provenance.RELEASE_PLATFORM, "image": provenance.RELEASE_IMAGE,
            "image_digest": provenance.RELEASE_IMAGE.split("@", 1)[1], "authorization_context": provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
            "run_head_repository": "tonykslee/ClashCookies", "run_head_repository_id": int(provenance.RELEASE_REPOSITORY_ID), "run_head_repository_owner_id": int(provenance.RELEASE_REPOSITORY_OWNER_ID),
            "run_head_ref": "refs/heads/main", "run_head_sha": target, "pull_request_number": None, "pull_request_head_sha": None, "pull_request_head_ref": None,
            "pull_request_base_sha": None, "pull_request_base_ref": None, "standard_ci_run_id": ci_id, "standard_ci_run_attempt": 1,
        }
        provenance.selection_request_from_json(request)
        return request

    def _write_intake(self, args: list[str]) -> deploy_main.CommandResult:
        def value(name: str) -> Path:
            return Path(args[args.index(name) + 1])
        request_value = json.loads(value("--selection-request").read_text(encoding="utf-8"))
        request = provenance.ArtifactSelectionRequest(**request_value)
        candidate_metadata = provenance_contract.candidate_run_metadata(SimpleNamespace(**request_value))
        candidate_metadata["workflow_sha"] = request.producer_revision
        jobs = copy.deepcopy(provenance_contract.candidate_jobs())
        for job in jobs:
            job["run_id"] = request.run_id
            job["run_attempt"] = request.run_attempt
            job["head_sha"] = request.source_sha
        ci_metadata = provenance_contract.standard_ci_run_metadata(SimpleNamespace(**request_value))
        ci_jobs = copy.deepcopy(provenance_contract.standard_ci_jobs(SimpleNamespace(**request_value)))
        completed = provenance.validate_completed_candidate_run(request, candidate_metadata, jobs, standard_ci_metadata=ci_metadata, standard_ci_jobs=ci_jobs)
        archive_digest = hashlib.sha256((request.source_sha + ":archive").encode()).hexdigest()
        service_digest = hashlib.sha256((request.source_sha + ":service").encode()).hexdigest()
        selection = provenance.ExactArtifactSelection(1234567890, request.artifact_name, service_digest, 32, request.archive_name, archive_digest, 101, True)
        identity = provenance._candidate_identity_from_selection(request, selection)
        completed.update({
            "attestation": {"status": "official-verifier-authenticated", "authenticated": True, "verifier": "disposable-gh-attestation-verify", "verifierVersion": "fixture", "subjectDigest": identity.archive_sha256},
            "archiveValidation": {"status": "hardened-validated", "archiveName": identity.archive_name, "archiveSha256": identity.archive_sha256, "archiveBytes": identity.archive_bytes, "extracted": True},
            "workflowIdentity": {"producerWorkflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producerRevision": identity.producer_revision, "signerWorkflow": provenance.RELEASE_SIGNER_WORKFLOW, "signerRevision": identity.signer_revision, "policy": "immutable-owner-allowlist"},
            "verificationCompletedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        })
        context, _ = provenance.independent_candidate_verification_context(completed, identity)
        identity_path = value("--candidate-identity-output")
        context_path = value("--candidate-verification-context-output")
        service_path = value("--candidate-service-zip-output")
        attestation_path = value("--candidate-attestation-bundle-output")
        identity_path.write_bytes(provenance._canonical_json(provenance._authorization_identity_payload(identity)) + b"\n")
        context_path.write_bytes(provenance._canonical_json(context) + b"\n")
        service_path.write_bytes(b"disposable-service-zip-bytes-1234567890")
        attestation_path.write_text(json.dumps({"fixture": True}), encoding="utf-8")
        self.current_identity = provenance._identity_fingerprint(identity)
        output = {"authoritative": False, "independentlyCompleted": True, "identitySha256": self.current_identity}
        return deploy_main.CommandResult(0, json.dumps(output), "")

    def _candidate_run(self, target: str, run_id: int, attempt: int, workflow: str) -> dict[str, object]:
        return {"id": run_id, "run_attempt": attempt, "head_sha": target, "head_branch": "main", "event": "push", "status": "completed", "conclusion": "success", "path": workflow}

    def _gh(self, endpoint: str) -> deploy_main.CommandResult:
        target = self.current_target
        if "/actions/workflows/" in endpoint:
            self.workflow_query_endpoints.append(endpoint)
            page = int(endpoint.rsplit("page=", 1)[1])
            workflow = deploy_main.CANDIDATE_WORKFLOW if "runtime-artifact.yml" in endpoint else deploy_main.STANDARD_CI_WORKFLOW
            if workflow == deploy_main.CANDIDATE_WORKFLOW:
                runs = [self._candidate_run("0" * 40, 1000 + index, 1, workflow) for index in range(100)] if page == 1 else [self._candidate_run(target, provenance_contract.RUN_ID, 2, workflow)]
                return deploy_main.CommandResult(0, json.dumps({"total_count": 101, "workflow_runs": runs}), "")
            runs = [self._candidate_run(target, provenance_contract.STANDARD_CI_RUN_ID, 1, workflow)] if page == 1 else []
            return deploy_main.CommandResult(0, json.dumps({"total_count": 1, "workflow_runs": runs}), "")
        if "/actions/runs/" in endpoint and "/attempts/" in endpoint:
            return deploy_main.CommandResult(0, json.dumps({
                "head_sha": target, "run_attempt": 2, "repository": {"id": int(provenance.RELEASE_REPOSITORY_ID), "owner": {"id": int(provenance.RELEASE_REPOSITORY_OWNER_ID)}},
                "head_repository": {"full_name": "tonykslee/ClashCookies", "id": int(provenance.RELEASE_REPOSITORY_ID), "owner": {"id": int(provenance.RELEASE_REPOSITORY_OWNER_ID)}},
            }), "")
        return deploy_main.CommandResult(1, "", f"unexpected GitHub endpoint: {endpoint}")

    def _preflight(self, target: str) -> deploy_main.CommandResult:
        if self.stale_operational:
            return deploy_main.CommandResult(1, "", "receiver operational preflight is stale")
        policy_value = json.loads(self.posix_to_native[self.config_value["receiver"]["authorization_policy"]].read_text(encoding="utf-8"))  # type: ignore[index]
        allowlist = json.loads(self.allowlist.read_text(encoding="utf-8"))
        state = json.loads(self.state_path.read_text(encoding="utf-8"))
        journal = {"activation": [], "delivery": []}
        expectations = {"identityPath": self.config_value["receiver"]["expected_identity"], "expectationPath": self.config_value["receiver"]["offline_expectation"]}
        if self.expected_identity.is_file() and self.offline_expectation.is_file():
            expectations.update({"identitySha256": hashlib.sha256(self.expected_identity.read_bytes()).hexdigest(), "expectationSha256": hashlib.sha256(self.offline_expectation.read_bytes()).hexdigest(), "offlineExpectation": json.loads(self.offline_expectation.read_text(encoding="utf-8"))})
        response = {"contract": deploy_main.RECEIVER_PREFLIGHT_CONTRACT, "version": 1, "observedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "targetSha": target,
                    "retention": {"statePath": str(self.state_path), "stateSha256": hashlib.sha256(self.state_path.read_bytes()).hexdigest(), "activeRelease": state.get("active_release"), "previousKnownGoodRelease": state.get("previous_known_good_release"), "pointerGeneration": state.get("pointer_generation"), "activationOperations": state.get("activation_operations", {})},
                    "authorizationPolicy": {"path": self.config_value["receiver"]["authorization_policy"], "sha256": "0" * 64, "repository": policy_value["repository"], "destination": policy_value["destination"], "artifactClass": policy_value["artifact_class"], "authorizationContext": policy_value["authorization_context"], "publicKeyPath": policy_value["public_key_path"], "keyId": policy_value["key_id"], "keyFingerprint": policy_value["key_fingerprint"], "allowlistPath": "/srv/clashcookies/custody/revision-allowlist.json", "allowlistSha256": hashlib.sha256(self.allowlist.read_bytes()).hexdigest(), "allowlist": allowlist},
                    "expectations": expectations,
                    "operational": {**self._operational(), "targetSha": target, "incumbentRelease": state.get("active_release"), "pointerGeneration": state.get("pointer_generation")}, "journals": journal}
        return deploy_main.CommandResult(0, json.dumps(response, sort_keys=True), "")

    def _run_remote_code(self, code: str, arguments: dict[str, object]) -> deploy_main.CommandResult:
        if "clashcookies.receiver-deployment-preflight" in code:
            return self._preflight(str(arguments["target_sha"]))
        if "production-wrapper-operational-preflight" in code or "production-wrapper-immutable-runtime" in code:
            return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.production-wrapper-operational-preflight", "version": 1, "source": "production-wrapper-immutable-runtime", "candidateIdentitySha256": arguments["identity_sha256"], "preparationMetadataSha256": arguments["preparation_sha256"], "incumbentRelease": "legacy-runtime-baseline", "pointerGeneration": 0, "migrationPlan": self._migration()}), "")
        if "clashcookies.receiver-allowlist-installation" in code:
            payload = __import__("base64").b64decode(str(arguments["payload"]))
            self.allowlist.write_bytes(payload)
            return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.receiver-allowlist-installation", "version": 1, "allowlistPath": arguments["target"], "allowlistSha256": hashlib.sha256(payload).hexdigest(), "trustPreserved": True, "compareAndSwap": True, "idempotent": False}), "")
        if "clashcookies.receiver-expectation-installation" in code:
            identity_path = Path(self._translate(arguments["identity_path"]))
            expectation_path = Path(self._translate(arguments["expectation_path"]))
            identity_bytes = __import__("base64").b64decode(str(arguments["identity"]))
            expectation_bytes = __import__("base64").b64decode(str(arguments["expectation"]))
            identity_path.write_bytes(identity_bytes)
            expectation_path.write_bytes(expectation_bytes)
            return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.receiver-expectation-installation", "version": 1, "identitySha256": hashlib.sha256(identity_bytes).hexdigest(), "expectationSha256": hashlib.sha256(expectation_bytes).hexdigest(), "trustPreserved": True, "idempotent": False}), "")
        if "clashcookies.receiver-activation-request-custody" in code:
            root = Path(self._translate(arguments["root"]))
            root.mkdir(parents=True, exist_ok=True)
            request_bytes = __import__("base64").b64decode(str(arguments["request"]))
            authorization_bytes = __import__("base64").b64decode(str(arguments["authorization"]))
            for name, payload, digest in (("request.json", request_bytes, arguments["request_sha256"]), ("activation-authorization.json", authorization_bytes, arguments["authorization_sha256"])):
                path = root / name
                if path.exists() and path.read_bytes() != payload:
                    return deploy_main.CommandResult(1, "", f"unsafe differing custody overwrite: {name}")
                if not path.exists():
                    path.write_bytes(payload)
            return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.receiver-activation-request-custody", "version": 1, "requestSha256": arguments["request_sha256"], "authorizationSha256": arguments["authorization_sha256"], "private": True, "idempotent": False}), "")
        mapped = self._translate(arguments)
        env = os.environ.copy()
        env["PATH"] = str(self.tool_path) + os.pathsep + env.get("PATH", "")
        env["FAKE_OBSERVATION"] = str(self.observation)
        if "clashcookies.receiver-activation-verification" in code:
            code = code.replace('["docker",', f'[{sys.executable!r}, {str(self.tool_path / "docker.py")!r},')
            code = code.replace('["curl",', f'[{sys.executable!r}, {str(self.tool_path / "curl.py")!r},')
        result = subprocess.run([sys.executable, "-c", code, json.dumps(mapped, sort_keys=True)], capture_output=True, text=True, env=env, check=False)
        return deploy_main.CommandResult(result.returncode, result.stdout, result.stderr)

    def _commit_activation(self, command: list[str]) -> deploy_main.CommandResult:
        self.activation_calls += 1
        request_id = next(item.split("=", 1)[1] for item in command if item.startswith("CC_IMMUTABLE_RUNTIME_REQUEST_ID="))
        target = next(item.split("=", 1)[1] for item in command if item.startswith("CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA="))
        request_dir = self.posix_to_native[self.config_value["receiver"]["activation_request_root"]] / request_id  # type: ignore[index]
        request = json.loads((request_dir / "request.json").read_text(encoding="utf-8"))
        dispatch = deploy_main._load_module(ROOT / "scripts" / "production_workflow_dispatch.py", "disposable_dispatch_contract")
        dispatch.validate_dispatch_inputs(ref="refs/heads/main", request_id=request_id, approved_main_sha=target, workflow_revision=target)
        # The receiver wrapper validator is run against the exact staged bytes,
        # with only native fixture paths substituted for this Windows process.
        wrapper = deploy_main._load_module(ROOT / "scripts" / "production_wrapper_immutable_runtime.py", "disposable_wrapper_contract")
        validation_root = self.root / "validated-request" / request_id
        validation_root.mkdir(parents=True, exist_ok=True)
        checked = copy.deepcopy(request)
        checked["runtime"] = {key: self._translate(value) if isinstance(value, str) and value.startswith("/") else value for key, value in checked["runtime"].items()}
        (validation_root / "request.json").write_bytes(deploy_main._canonical(checked) + b"\n")
        (validation_root / "activation-authorization.json").write_bytes((request_dir / "activation-authorization.json").read_bytes())
        env_names = {wrapper.REQUEST_ID_ENV: request_id, wrapper.REQUEST_ROOT_ENV: str(validation_root.parent), wrapper.APPROVED_MAIN_SHA_ENV: target}
        for key, env_name in wrapper.RECEIVER_OWNED_REQUEST_PATHS.items():
            env_names[env_name] = str(self._translate(request["runtime"][key]))
        previous = {key: os.environ.get(key) for key in env_names}
        try:
            os.environ.update(env_names)
            loaded = wrapper._load_receiver_request("activate")
            assert loaded is not None and loaded["requestId"] == request_id
        finally:
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        state = json.loads(self.state_path.read_text(encoding="utf-8"))
        incumbent = state["active_release"]
        generation = state["pointer_generation"]
        state["active_release"] = self.current_identity
        state["previous_known_good_release"] = incumbent
        state["pointer_generation"] = generation + 1
        state.setdefault("releases", {})[incumbent] = {"retained": True}
        state.setdefault("activation_operations", {})[request_id] = {"operation_id": request_id, "phase": "successful-activation", "candidate_release": self.current_identity, "preparation_metadata_sha256": self.current_preparation, "incumbent_release": incumbent, "previous_known_good_release": incumbent, "rollback_target": incumbent, "expected_pointer_generation": generation, "observations": {"candidate-health-verified": {"source": "trusted-runtime-inspection", "outcome": "healthy"}}}
        self.state_path.write_text(json.dumps(state, sort_keys=True), encoding="utf-8")
        self.observation.write_text(json.dumps({"labels": {"com.clashcookies.runtime": "immutable", "com.clashcookies.release": self.current_identity, "com.clashcookies.preparation": self.current_preparation, "com.clashcookies.activation-operation": request_id, "com.clashcookies.source-sha": target}, "runtime": {"provenance": "application", "build_sha": target, "runtime_identity_sha256": self.current_identity, "preparation_metadata_sha256": self.current_preparation, "operation_id": request_id, "container_id": "container-id-123"}, "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}), encoding="utf-8")
        if self.interrupt_after_commit:
            return deploy_main.CommandResult(1, "", "simulated transport interruption after durable commit")
        return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.receiver-activation-dispatch", "requestId": request_id}), "")

    def __call__(self, command: list[str], **_: object) -> deploy_main.CommandResult:
        self.calls.append(list(command))
        if "--verify-completed-candidate" in command:
            return self._write_intake(command)
        if command and Path(command[0]).name.lower().startswith("openssl"):
            return deploy_main._run(command)
        if command and Path(command[0]).name.lower() == "git":
            return deploy_main.CommandResult(0, f"{self.current_target} refs/heads/main\n", "")
        if command and Path(command[0]).name.lower() == "gh" and len(command) > 2:
            return self._gh(command[2])
        if "-F" in command and command[-1].startswith("python3 -c "):
            tokens = shlex.split(command[-1], posix=True)
            code = tokens[tokens.index("-c") + 1]
            args = json.loads(tokens[-1])
            if "adapter_script" in args and "identity_sha256" in args and "preparation_sha256" in args:
                state = json.loads(self.state_path.read_text(encoding="utf-8"))
                return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.production-wrapper-operational-preflight", "version": 1, "source": "production-wrapper-immutable-runtime", "candidateIdentitySha256": args["identity_sha256"], "preparationMetadataSha256": args["preparation_sha256"], "incumbentRelease": state.get("active_release"), "pointerGeneration": state.get("pointer_generation"), "migrationPlan": self._migration()}), "")
            return self._run_remote_code(code, args)
        if "-F" in command and "CC_IMMUTABLE_RUNTIME_MODE=activate" in command:
            return self._commit_activation(command)
        if "-F" in command and "prepare" in command:
            identity = command[command.index("--identity-sha256") + 1]
            prepared = self._translate(command[command.index("--prepared-root") + 1])
            self.current_preparation = hashlib.sha256((identity + ":preparation").encode()).hexdigest()
            metadata = {"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": identity}}
            path = Path(prepared) / f"candidate-{identity}" / "preparation.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(deploy_main._canonical(metadata) + b"\n")
            self.current_preparation = hashlib.sha256(path.read_bytes()).hexdigest()
            return deploy_main.CommandResult(0, json.dumps({"contract": "clashcookies.immutable-runtime-preparation", "version": 1, "status": "prepared-not-activated", "candidate": {"identity_sha256": identity}}), "")
        return deploy_main.CommandResult(1, "", f"unhandled disposable transport command: {command}")


class DeployMainIntegrationTests(unittest.TestCase):
    @unittest.skipUnless(__import__("shutil").which("openssl"), "OpenSSL is required for the real signing path")
    def test_actual_deploy_sequence_two_releases_and_resume_reconciliation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            owner = root / "owner"
            evidence = owner / "evidence"
            workspace = owner / "workspace"
            evidence.mkdir(parents=True)
            workspace.mkdir(parents=True)
            private = owner / "owner-private.pem"
            public = owner / "owner-public.pem"
            der = owner / "owner-public.der"
            for path in (owner / "ssh-identity", owner / "known-hosts"):
                path.write_text("fixture", encoding="utf-8")
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-pubin", "-in", str(public), "-outform", "DER", "-out", str(der)], check=True, capture_output=True)
            fingerprint = hashlib.sha256(der.read_bytes()).hexdigest()
            allowlist = owner / "allowlist.json"
            allowlist.write_text(json.dumps(self_allowlist()), encoding="utf-8")
            targets = ["1" * 40, "2" * 40]
            receiver = {
                "operational_custody_root": "/srv/clashcookies/custody/operational",
                "destination": "/srv/clashcookies/retention/publication", "repository_root": "/srv/clashcookies/repository", "receiving_root": "/srv/clashcookies/receiving", "publication_root": "/srv/clashcookies/retention/publication", "prepared_root": "/srv/clashcookies/retention/prepared", "expected_identity": "/srv/clashcookies/receiving/candidate-identity.json", "trusted_root": "/srv/clashcookies/custody/trusted-root.jsonl", "offline_expectation": "/srv/clashcookies/custody/offline-verification-expectation.json", "attestation_cli": "/usr/local/bin/gh", "authorization_policy": "/srv/clashcookies/custody/receiver-authorization-policy.json", "activation_journal": "/srv/clashcookies/custody/activation-journal", "activation_request_root": "/srv/clashcookies/requests", "preparation_script": "/srv/clashcookies/prepare.py", "dispatch_script": "/srv/clashcookies/dispatch.py", "adapter_script": "/srv/clashcookies/adapter.py", "approved_wrapper_sha256": "1" * 64, "approved_adapter_sha256": "2" * 64, "approved_dispatch_sha256": "3" * 64, "trusted_root_version": "0123456789abcdef", "deployment_lock_file": "/srv/clashcookies/deploy.lock", "legacy_source": "/srv/clashcookies/legacy", "container_name": "clashcookies-app", "host_port": 8085, "health_path": "/healthz",
            }
            value = {"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "local": {"signing_private_key": str(private), "signing_public_key": str(public), "signing_key_id": "owner-test", "signing_key_fingerprint": fingerprint, "ssh_identity": str(owner / "ssh-identity"), "known_hosts": str(owner / "known-hosts"), "ssh_executable": sys.executable, "ssh_host": "disposable-receiver", "ssh_user": "owner", "ssh_port": 22, "openssl_executable": "openssl", "python_executable": sys.executable, "git_executable": "git", "gh_executable": "gh"}, "custody": {"workspace": str(workspace), "evidence_root": str(evidence), "allowlist": str(allowlist), "recovery_evidence": str(evidence / "recovery-evidence.json")}, "receiver": receiver, "release": {}, "transport": {"delivery": "ssh", "activation": "ssh"}, "activation": {"health_max_age_seconds": 305}}
            config_path = owner / "deploy-main.json"
            config_path.write_text(json.dumps(value), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            self.assertIn("approved_wrapper_sha256", config.receiver)
            transport = DisposableDeploymentTransport(root, value, targets, initial_expectations_present=False)

            def approve(_prompt: str) -> str:
                return "y"

            sender_modules = [module for module in list(sys.modules.values()) if module is not None and str(getattr(module, "__file__", "")).lower() == str(sender.__file__).lower()]
            original_deliveries = {module: module.deliver_exact_artifact_over_ssh for module in sender_modules}
            delivery_calls = []
            def fake_delivery(endpoint: object, service_zip: Path, identity: object, repository_root: Path, **kwargs: object) -> sender.DeliveryResult:
                delivery_calls.append(identity.source_sha)
                context_path = kwargs["candidate_verification_context"]
                envelope = json.loads(Path(kwargs["authorization_envelope"]).read_text(encoding="utf-8"))
                contract = deploy_main._load_module(deploy_main.PROVENANCE, "disposable_delivery_provenance")
                trust = contract.AuthorizationTrustConfig(public, "owner-test", fingerprint, ROOT)
                policy = contract.authorization_revision_allowlist_from_json(json.loads(allowlist.read_text(encoding="utf-8")))
                contract.verify_signed_authorization_record(envelope, trust, identity, policy)
                contract.load_owner_approval_context(Path(context_path), identity)
                return sender.DeliveryResult("delivered", "disposable-receiver", contract._identity_fingerprint(identity), identity.artifact_service_zip_sha256, identity.artifact_service_zip_bytes, identity.archive_sha256, identity.archive_bytes, True, True)
            for module in sender_modules:
                module.deliver_exact_artifact_over_ssh = fake_delivery
            try:
                self.assertEqual(deploy_main.deploy(config, runner=transport, input_fn=approve), deploy_main.EXIT_OK)
                first = deploy_main._state(config)
                self.assertEqual(first["phase"], "verified")
                self.assertTrue(transport.expected_identity.is_file())
                self.assertTrue(transport.offline_expectation.is_file())
                self.assertTrue(transport.workflow_query_endpoints)
                self.assertTrue(all(f"head_sha={targets[0]}" in endpoint for endpoint in transport.workflow_query_endpoints))
                first_identity = first["candidateIdentitySha256"]
                transport.target_index = 1
                transport.current_target = targets[1]
                config.release.clear()
                with self.assertRaises(deploy_main.DeployMainError) as declined:
                    deploy_main.deploy(config, runner=transport, input_fn=lambda _prompt: "n")
                self.assertEqual(declined.exception.code, deploy_main.EXIT_DECLINED, str(declined.exception))
                self.assertEqual(deploy_main._state(config)["phase"], "verified")
                transport.stale_operational = True
                self.assertEqual(deploy_main.deploy(config, runner=transport, input_fn=approve), deploy_main.EXIT_BLOCKED)
                self.assertEqual(deploy_main._state(config)["phase"], "verified")
                transport.stale_operational = False
                self.assertEqual(deploy_main.deploy(config, runner=transport, input_fn=approve), deploy_main.EXIT_OK)
                second = deploy_main._state(config)
                self.assertEqual(second["phase"], "verified")
                self.assertNotEqual(first_identity, second["candidateIdentitySha256"])
                self.assertEqual(len(second["history"]), 1)
                self.assertEqual(len(delivery_calls), 2)

                transport.target_index = 0
                transport.current_target = targets[0]
                config.resume_requested = False
                # Make the next operation fail after the receiver has durably
                # committed it; deploy must persist recovery-required and never
                # claim success on the interrupted call.
                transport.interrupt_after_commit = True
                deploy_main._save_state(config, {"phase": "new", "history": second["history"]})
                config.release.clear()
                with self.assertRaises(deploy_main.DeployMainError) as interrupted:
                    deploy_main.deploy(config, runner=transport, input_fn=approve)
                self.assertEqual(interrupted.exception.code, deploy_main.EXIT_RESUME)
                self.assertEqual(deploy_main._state(config)["phase"], "recovery-required")
                activation_calls_after_interrupt = transport.activation_calls
                transport.interrupt_after_commit = False
                config.resume_requested = True
                self.assertEqual(deploy_main.deploy(config, runner=transport, input_fn=approve), deploy_main.EXIT_OK)
                self.assertEqual(deploy_main._state(config)["phase"], "verified")
                self.assertEqual(transport.activation_calls, activation_calls_after_interrupt)
            finally:
                for module, original_delivery in original_deliveries.items():
                    module.deliver_exact_artifact_over_ssh = original_delivery


def self_allowlist() -> dict[str, object]:
    return {"producer_workflow": provenance.RELEASE_PRODUCER_WORKFLOW, "producer_revisions": ["a" * 40], "signer_workflow": provenance.RELEASE_SIGNER_WORKFLOW, "signer_revisions": ["b" * 40]}


if __name__ == "__main__":
    unittest.main()
