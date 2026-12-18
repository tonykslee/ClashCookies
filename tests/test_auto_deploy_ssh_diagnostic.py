from __future__ import annotations

import contextlib
import hashlib
import json
import os
import subprocess
import time
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from io import StringIO
from pathlib import Path
import sys
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/auto-deploy-ssh-diagnostic.yml").read_text(encoding="utf-8")
SCRIPT = (ROOT / "scripts/auto_deploy_ssh_diagnostic.py").read_text(encoding="utf-8")
sys.path.insert(0, str(ROOT / "scripts"))
import auto_deploy_ssh_diagnostic as diagnostic  # noqa: E402


class AutomaticReleaseSshDiagnosticWorkflowTests(unittest.TestCase):
    def test_manual_main_only_and_disabled_variable_gate(self) -> None:
        self.assertIn("workflow_dispatch:", WORKFLOW)
        self.assertNotRegex(WORKFLOW, r"(?m)^\s{2}(?:push|pull_request|pull_request_target):")
        self.assertIn("github.event_name == 'workflow_dispatch'", WORKFLOW)
        self.assertIn("github.ref == 'refs/heads/main'", WORKFLOW)
        self.assertIn("vars.AUTO_DEPLOY_ENABLED == 'false'", WORKFLOW)
        self.assertNotIn("vars.AUTO_DEPLOY_ENABLED == 'true'", WORKFLOW)

    def test_uses_release_runner_environment_and_minimum_inputs(self) -> None:
        self.assertIn("runs-on: ubuntu-latest", WORKFLOW)
        self.assertIn("environment: production-deploy", WORKFLOW)
        self.assertIn("permissions:\n  contents: read", WORKFLOW)
        for name in ("SSH_HOST", "SSH_USER", "SSH_PORT", "SSH_PRIVATE_KEY", "SSH_KNOWN_HOSTS", "DEPLOY_RECEIVER_CONFIG"):
            self.assertIn(f"secrets.{name}", WORKFLOW)
        for forbidden in ("B2_", "DEPLOY_ROUTINE_PRIVATE_KEY", "DEPLOY_ROUTINE_KEY_ID", "github.token", "actions: write", "checks: read", "attestations: read"):
            self.assertNotIn(forbidden, WORKFLOW)

    def test_probe_order_is_read_only_and_has_no_activation_path(self) -> None:
        stages = [
            "incumbent_preflight", "receiver_policy_preflight", "backup_units_preflight",
            "incumbent_recheck", "receiver_policy_recheck", "installed_wrapper_admission_only",
            "backup_units_recheck",
        ]
        positions = [SCRIPT.index(f'("{stage}"') for stage in stages]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(SCRIPT.count("_inspect_incumbent(config, candidate, runner)"), 2)
        self.assertEqual(SCRIPT.count("_verify_receiver_revision_policy(config, candidate, runner)"), 2)
        self.assertEqual(SCRIPT.count("_read_backup_unit_status(config, runner)"), 2)
        self.assertIn("READ_ONLY_SSH_RETRIES = 2", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("_assert_host_admission(config, candidate, runner)", SCRIPT)
        self.assertIn("CC_DEPLOY_ADMISSION_ONLY=1 exec", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("3985edc67a174b51b61066d2b74a2107514e4460", SCRIPT)
        source = (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8").encode("utf-8")
        self.assertEqual(diagnostic.REVIEWED_DEPLOY_PROD_SHA256, hashlib.sha256(source).hexdigest())
        for forbidden in ("_claim_release_slot", "_release_release_slot", "_deploy_locked", "_dispatch_workflow", "--automatic", "backup-freshness-monitor", "B2_KEY_ID", "B2_APP_KEY"):
            self.assertNotIn(forbidden, SCRIPT)

    def test_ssh_is_pinned_verbose_private_and_bounded(self) -> None:
        self.assertIn('args.insert(1, "-vv")', SCRIPT)
        self.assertIn("original_ssh_args(config_arg, scp=scp, connect_timeout_seconds=connect_timeout_seconds, **options)", SCRIPT)
        self.assertIn("with deploy_prod._automatic_ssh_transport(config)", SCRIPT)
        self.assertIn('"ssh_connection_reuse": True', SCRIPT)
        self.assertIn('"stderr": stderr', SCRIPT)
        self.assertIn('"stdout": stdout', SCRIPT)
        self.assertIn("capture_output=True", SCRIPT)
        self.assertIn("timeout=timeout", SCRIPT)
        self.assertIn("StrictHostKeyChecking=yes", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("ConnectTimeout", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("MAX_COMMAND_SECONDS = 120", SCRIPT)
        self.assertIn('"phase": _phase(stderr, stdout, code)', SCRIPT)
        self.assertIn('"transport_evidence": transport', SCRIPT)
        self.assertEqual(diagnostic._phase("debug1: mux_client_hello_exchange: master version 4", "", 0), "reused authenticated transport")
        self.assertEqual(diagnostic._safe_evidence("debug1: mux_client_request_session: entering", "", 0), "existing_authenticated_transport")

    def test_ssh_phase_and_failure_evidence_are_classified_without_raw_output(self) -> None:
        self.assertEqual(diagnostic._phase("debug1: Connecting to private.example port 22.", "", 255), "TCP connect")
        self.assertEqual(diagnostic._phase("Host key verification failed.", "", 255), "host-key")
        self.assertEqual(diagnostic._phase("Permission denied (publickey).", "", 255), "authentication/session")
        self.assertEqual(diagnostic._phase("debug1: Exit status 1", "unit output", 1), "remote output/exit")
        self.assertEqual(diagnostic._safe_evidence("resource_admission=approved", "", 0), "resource_admission_approved")
        raw = "private.example Permission denied (publickey); private-key-content"
        sanitized = diagnostic._safe_evidence(raw, "", 255)
        self.assertEqual(sanitized, "authentication_rejected_or_unavailable")
        self.assertNotIn("private.example", sanitized)
        self.assertNotIn("private-key-content", sanitized)
        blocked = diagnostic._safe_result_code({
            "status": "BLOCKED",
            "checks": [{"status": "BLOCKED", "code": "backup-stale", "diagnostic": "private host detail"}],
        })
        self.assertEqual(blocked, "receiver_evidence_blocked;check_codes=backup-stale")
        self.assertNotIn("private host detail", blocked)

    def test_backup_and_expected_missing_revision_are_not_operational_failures(self) -> None:
        backup = {"startedAt": "2026-12-17T00:00:00Z", "finishedAt": "2026-12-17T00:01:00Z"}
        missing = {"status": "BLOCKED", "code": "missing-exact-revision", "operationalStatus": "PASS"}
        self.assertEqual(diagnostic._safe_result_code(backup), "backup_units_passed; timestamps withheld")
        self.assertFalse(diagnostic._result_failed(backup))
        self.assertEqual(diagnostic._safe_result_code(missing), "expected_missing_exact_revision; operational_checks_passed")
        self.assertFalse(diagnostic._result_failed(missing))

    def test_main_runs_all_seven_verbose_pinned_probes_and_restores_helpers(self) -> None:
        head = "a" * 40
        receiver = {
            "authorization_policy": "/srv/custody/authorization-policy.json",
            "activation_request_root": "/srv/requests",
            "publication_root": "/srv/publication",
            "prepared_root": "/srv/prepared",
            "repository_root": "/srv/repository",
            "receiving_root": "/srv/receiving",
            "adapter_script": "/srv/lib/adapter.py",
            "preparation_script": "/srv/lib/preparation.py",
            "expected_identity": "/srv/custody/expected-identity.json",
            "offline_expectation": "/srv/custody/offline-expectation.json",
        }
        identity_digest = hashlib.sha256(f"read-only-diagnostic:{head}".encode()).hexdigest()
        workflow = "\n".join((
            "CC_IMMUTABLE_RUNTIME_APPROVED_WRAPPER_SHA256=" + "a" * 64,
            "CC_IMMUTABLE_RUNTIME_APPROVED_ADAPTER_SHA256=" + "b" * 64,
            "CC_IMMUTABLE_RUNTIME_APPROVED_DISPATCH_SHA256=" + "c" * 64,
        ))
        now = datetime.now(timezone.utc)
        started = (now - timedelta(minutes=10)).strftime("%Y-%m-%d %H:%M:%S UTC")
        finished = (now - timedelta(minutes=5)).strftime("%Y-%m-%d %H:%M:%S UTC")
        incumbent = {
            "status": "PASS",
            "checks": [],
            "incumbent": {
                "release": "a" * 64,
                "inventorySha256": "b" * 64,
                "schemaSha256": "c" * 64,
                "sourceSha": "d" * 40,
                "migrationNames": [],
            },
        }
        policy = {
            "status": "BLOCKED",
            "code": "missing-exact-revision",
            "operationalStatus": "PASS",
            "checks": [],
            "policySha256": "e" * 64,
            "allowlistSha256": "f" * 64,
            "publicationName": f"release-{identity_digest}",
            "publicationAbsent": True,
            "expectationSelection": "operation-specific",
            "expectationRoot": "/srv/requests/.candidate-expectations",
        }
        backup = (
            "ActiveState=active\nUnitFileState=enabled\n---\n"
            f"ActiveState=inactive\nResult=success\nExecMainStatus=0\n"
            f"ExecMainStartTimestamp={started}\nExecMainExitTimestamp={finished}\n"
        )
        ssh_outputs = [
            json.dumps(incumbent), json.dumps(policy), backup,
            json.dumps(incumbent), json.dumps(policy), "resource_admission=approved\n", backup,
        ]
        calls: list[list[str]] = []

        def fake_run(command, **kwargs):
            command = list(command)
            calls.append(command)
            if command[:3] == ["git", "rev-parse", "HEAD"]:
                return subprocess.CompletedProcess(command, 0, stdout=head + "\n", stderr="")
            if command and Path(command[0]).name == "ssh":
                # Recreate run 50181883265: the first five probes succeed,
                # then admission and backup recheck each recover from refusal.
                ssh_index = sum(Path(call[0]).name == "ssh" for call in calls[:-1])
                if ssh_index in {5, 7}:
                    return subprocess.CompletedProcess(command, 255, stdout="", stderr="ssh: connect to host private-host.invalid port 22: Connection refused")
                success_index = ssh_index - sum(failure_index < ssh_index for failure_index in (5, 7))
                self.assertLess(success_index, len(ssh_outputs))
                return subprocess.CompletedProcess(command, 0, stdout=ssh_outputs[success_index], stderr="synthetic verbose SSH trace")
            self.fail(f"unexpected subprocess command: {command!r}")

        env = {
            "GITHUB_SHA": head,
            "SSH_HOST": "receiver.invalid",
            "SSH_USER": "diagnostic",
            "SSH_PORT": "22",
            "SSH_PRIVATE_KEY": "synthetic-private-key",
            "SSH_KNOWN_HOSTS": "receiver.invalid ssh-ed25519 synthetic-host-key",
            "DEPLOY_RECEIVER_CONFIG": json.dumps(receiver),
        }
        original_ssh_args = diagnostic.deploy_prod._ssh_args
        original_gh_json = diagnostic.deploy_prod._gh_json
        output = StringIO()
        with patch.dict(os.environ, env, clear=False), patch.object(diagnostic.subprocess, "run", side_effect=fake_run), patch.object(diagnostic.deploy_prod, "_automatic_ssh_transport", return_value=contextlib.nullcontext()), redirect_stdout(output):
            result = diagnostic._main()

        self.assertEqual(result, 0, output.getvalue())
        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([row["stage"] for row in rows], [
            "shared_transport_setup",
            "incumbent_preflight", "receiver_policy_preflight", "backup_units_preflight",
            "incumbent_recheck", "receiver_policy_recheck", "installed_wrapper_admission_only",
            "installed_wrapper_admission_only", "backup_units_recheck", "backup_units_recheck",
        ])
        ssh_calls = [call for call in calls if call and Path(call[0]).name == "ssh"]
        self.assertEqual(len(ssh_calls), 9)
        self.assertTrue(all(row["exit_status"] == 0 for index, row in enumerate(rows) if index not in {6, 8}))
        self.assertEqual([rows[index]["exit_status"] for index in (6, 8)], [255, 255])
        self.assertEqual([rows[index]["attempt"] for index in (6, 7, 8, 9)], [1, 2, 1, 2])
        self.assertEqual([rows[index]["retry_outcome"] for index in (6, 7, 8, 9)], ["recovered_transient_refusal"] * 4)
        self.assertEqual([rows[index]["transport_evidence"] for index in (6, 8)], ["tcp_connection_refused"] * 2)
        self.assertEqual([rows[index]["sanitized_result"] for index in (7, 9)], ["resource_admission_approved", "probe_completed; inspect sanitized stage result"])
        self.assertNotIn("private-host", output.getvalue())
        for call in ssh_calls:
            self.assertEqual(call[1], "-vv")
            self.assertIn("-F", call)
            self.assertIn("none", call)
            self.assertIn("StrictHostKeyChecking=yes", call)
            self.assertIn("IdentitiesOnly=yes", call)
            self.assertIn("ConnectTimeout=10", call)
            self.assertTrue(any(arg.startswith("UserKnownHostsFile=") for arg in call))
            self.assertTrue(any(arg.startswith("IdentityFile=") for arg in call))
        self.assertFalse(any(Path(call[0]).name == "gh" for call in calls))
        self.assertEqual(sum(call[:3] == ["git", "rev-parse", "HEAD"] for call in calls), 5)
        self.assertIs(diagnostic.deploy_prod._ssh_args, original_ssh_args)
        self.assertIs(diagnostic.deploy_prod._gh_json, original_gh_json)

    def test_ssh_furthest_phase_and_semantic_permission_denial(self) -> None:
        trace = "debug1: Connection established.\ndebug1: Authenticated to hidden (publickey).\nremote: Permission denied\ndebug1: Exit status 1"
        self.assertEqual(diagnostic._phase(trace, "", 1), "remote output/exit")
        self.assertEqual(diagnostic._safe_evidence(trace, "", 1), "remote_permission_denied")
        tcp = "debug1: connect to address 192.0.2.1 port 22: Connection timed out"
        self.assertEqual(diagnostic._phase(tcp, "", 255), "TCP connect")
        self.assertEqual(diagnostic._safe_evidence(tcp, "", 255), "tcp_connect_timed_out")
        post_auth = "debug1: Connection established.\ndebug1: Authenticated to hidden (publickey)."
        self.assertEqual(diagnostic._safe_evidence(post_auth, "", 124), "post_auth_session_timeout")
        denial = "resource_admission=denied reason=insufficient_memory"
        self.assertEqual(diagnostic._safe_evidence(denial, "", 1), "resource_admission_denied:insufficient_memory")
        refused = "ssh: connect to host private-host.invalid port 22: Connection refused"
        self.assertEqual(diagnostic._phase(refused, "", 255), "TCP connect")
        self.assertEqual(diagnostic._safe_evidence(refused, "", 255), "tcp_connection_refused")

    def test_diagnostic_sequence_reports_exhausted_pre_auth_refusals_per_attempt(self) -> None:
        records, emitted = [], []
        calls = 0

        def runner():
            nonlocal calls
            calls += 1
            result = diagnostic.deploy_prod.CommandResult(
                255, "", "ssh: connect to host private-host.invalid port 22: Connection refused",
            )
            records.append({
                "elapsed_ms": 7, "exit_status": result.returncode,
                "stderr": result.stderr, "stdout": result.stdout,
                "timeout_seconds": result.timeout_seconds,
            })
            return result

        def probe():
            result = diagnostic.deploy_prod._run_read_only_ssh_with_retries(
                runner, label="diagnostic backup status",
            )
            diagnostic.deploy_prod._require(
                result.returncode == 0,
                diagnostic.deploy_prod._safe_ssh_failure("diagnostic backup status", result),
                diagnostic.deploy_prod.EXIT_RECONCILIATION,
            )

        outcome = diagnostic._run_sequence([("backup_units_preflight", probe)], records, emitted.append)
        rows = [json.loads(line) for line in emitted]
        self.assertEqual(outcome, 1)
        self.assertEqual(calls, 3)
        self.assertEqual([row["attempt"] for row in rows], [1, 2, 3])
        self.assertEqual([row["retry_outcome"] for row in rows], ["transient_transport_failure_exhausted"] * 3)
        self.assertEqual([row["ssh_phase"] for row in rows], ["TCP connect"] * 3)
        self.assertEqual([row["sanitized_result"] for row in rows], ["tcp_connection_refused"] * 3)
        self.assertNotIn("private-host", json.dumps(rows))

    def test_mocked_full_sequence_success_and_actionable_failures(self) -> None:
        names = ["incumbent_preflight", "receiver_policy_preflight", "backup_units_preflight",
                 "incumbent_recheck", "receiver_policy_recheck", "installed_wrapper_admission_only", "backup_units_recheck"]
        def run_case(responses):
            records, emitted, stages = [], [], []
            for name, response in zip(names, responses):
                def probe(response=response):
                    records.append({"elapsed_ms": 4, "exit_status": response["exit"],
                                    "stderr": response["trace"], "stdout": response["stdout"]})
                    if response.get("raise"):
                        raise RuntimeError(response["raise"])
                    return response.get("result")
                stages.append((name, probe))
            code = diagnostic._run_sequence(stages, records, emitted.append)
            return code, [json.loads(line) for line in emitted]

        passed = {"exit": 0, "trace": "debug1: Connection established.\ndebug1: Authenticated to host (publickey).\ndebug1: Exit status 0", "stdout": "safe"}
        policy = {"status": "BLOCKED", "code": "missing-exact-revision", "operationalStatus": "PASS"}
        backup = {"startedAt": "2026-12-17T00:00:00Z", "finishedAt": "2026-12-17T00:01:00Z"}
        good = [dict(passed, result={"status":"PASS"}) for _ in names]
        good[1] = dict(passed, result=policy)
        good[2] = dict(passed, result=backup)
        good[4] = dict(passed, result=policy)
        good[6] = dict(passed, result=backup)
        code, output = run_case(good)
        self.assertEqual(code, 0)
        self.assertEqual([row["stage"] for row in output], names)
        self.assertIn("expected_missing_exact_revision", output[1]["semantic_outcome"])
        self.assertIn("backup_units_passed", output[2]["semantic_outcome"])

        cases = [
            ("tcp_connect_timed_out", "TCP connect", "debug1: connect to address 192.0.2.1 port 22: Connection timed out", 255, ""),
            ("post_auth_session_timeout", "authentication/session", "debug1: Connection established.\ndebug1: Authenticated to host (publickey).", 124, ""),
            ("remote_permission_denied", "remote output/exit", "debug1: Authenticated to host (publickey).\nPermission denied\ndebug1: Exit status 1", 1, ""),
            ("resource_admission_denied:insufficient_memory", "remote output/exit", "debug1: Authenticated to host (publickey).\nresource_admission=denied reason=insufficient_memory\ndebug1: Exit status 1", 1, ""),
        ]
        for evidence, phase, trace, exit_code, stdout in cases:
            responses = [dict(passed, result={"status":"PASS"}) for _ in names]
            responses[5] = {"exit": exit_code, "trace": trace, "stdout": stdout, "result": None}
            code, output = run_case(responses)
            self.assertEqual(code, 1)
            self.assertEqual(output[5]["transport_evidence"], evidence)
            self.assertEqual(output[5]["ssh_phase"], phase)
            self.assertNotIn("192.0.2.1", json.dumps(output))

        malformed = [dict(passed, result={"status":"PASS"}) for _ in names]
        malformed[0] = {"exit": 1, "trace": "debug1: Authenticated to host (publickey).\ndebug1: Exit status 1", "stdout": "private malformed payload", "result": None, "raise": "receiver incumbent inspection returned malformed evidence"}
        code, output = run_case(malformed)
        self.assertEqual(code, 1)
        self.assertEqual(output[0]["semantic_outcome"], "receiver_probe_evidence_malformed")
        self.assertNotIn("private malformed payload", json.dumps(output))
        unknown = [dict(passed, result={"status":"PASS"}) for _ in names]
        unknown[0] = dict(passed, result={"status":"UNKNOWN", "checks":[]})
        code, output = run_case(unknown)
        self.assertEqual(code, 1)
        self.assertEqual(output[0]["semantic_outcome"], "receiver_evidence_unknown")


if __name__ == "__main__":
    unittest.main()
