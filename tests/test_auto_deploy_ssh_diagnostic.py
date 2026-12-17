from __future__ import annotations

import hashlib
from pathlib import Path
import sys
import unittest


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
        self.assertIn("BACKUP_STATUS_RETRIES = 1", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("_assert_host_admission(config, candidate, runner)", SCRIPT)
        self.assertIn("CC_DEPLOY_ADMISSION_ONLY=1 exec", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("fd3e1f5dd74a8fedbba5da10bac91fbb215256b3", SCRIPT)
        source = (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8").encode("utf-8")
        self.assertEqual(diagnostic.REVIEWED_DEPLOY_PROD_SHA256, hashlib.sha256(source).hexdigest())
        for forbidden in ("_claim_release_slot", "_release_release_slot", "_deploy_locked", "_dispatch_workflow", "--automatic", "backup-freshness-monitor", "B2_KEY_ID", "B2_APP_KEY"):
            self.assertNotIn(forbidden, SCRIPT)

    def test_ssh_is_pinned_verbose_private_and_bounded(self) -> None:
        self.assertIn('args.insert(1, "-vv")', SCRIPT)
        self.assertIn("original_ssh_args(config_arg, scp=scp)", SCRIPT)
        self.assertIn('"stderr": stderr', SCRIPT)
        self.assertIn('"stdout": stdout', SCRIPT)
        self.assertIn("capture_output=True", SCRIPT)
        self.assertIn("timeout=timeout", SCRIPT)
        self.assertIn("StrictHostKeyChecking=yes", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("ConnectTimeout", (ROOT / "scripts/deploy_prod.py").read_text(encoding="utf-8"))
        self.assertIn("MAX_COMMAND_SECONDS = 120", SCRIPT)
        self.assertIn('"phase": _phase(stderr, stdout, code)', SCRIPT)
        self.assertIn('"evidence": evidence', SCRIPT)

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


if __name__ == "__main__":
    unittest.main()
