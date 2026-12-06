import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from scripts import ci_validation


ROOT = Path(__file__).resolve().parents[1]


def aggregate_process(**overrides):
    values = {
        "EVENT_NAME": "pull_request",
        "REF_NAME": "feature/example",
        "BUILD_RESULT": "success",
        "ATTEST_RESULT": "success",
        "VALIDATION_RUN_FULL": "true",
        "CLASSIFICATION": "high-risk",
        "INTEGRATION_PROFILE": "full",
        "ARTIFACT_INTEGRITY_RESULT": "success",
        "PUBLIC_LIFECYCLE_RESULT": "success",
        "SSH_DELIVERY_RESULT": "success",
        "COORDINATOR_RESULT": "success",
    }
    values.update(overrides)
    environment = os.environ.copy()
    environment.update(values)
    result = subprocess.run(
        [sys.executable, "scripts/ci_validation.py", "aggregate"],
        cwd=ROOT,
        env=environment,
        text=True,
        capture_output=True,
    )
    payload = json.loads(result.stdout)
    return result.returncode, payload


class ClassificationTests(unittest.TestCase):
    def test_docs_classifier_differs_by_event_and_push_is_full(self):
        original_entries = ci_validation._changed_entries
        original_git = ci_validation._git
        ci_validation._changed_entries = lambda *_args: [("M", ["docs/ci.md", "README.md"])]
        ci_validation._git = lambda *_args: "tree"
        try:
            pr = ci_validation.classify_changes(root=Path("."), base="a" * 40, head="b" * 40, event="pull_request")
            push = ci_validation.classify_changes(root=Path("."), base="a" * 40, head="b" * 40, event="push")
        finally:
            ci_validation._changed_entries = original_entries
            ci_validation._git = original_git
        self.assertEqual(pr["classification"], "docs-only")
        self.assertFalse(pr["runFull"])
        self.assertEqual(pr["integrationProfile"], ci_validation.DOCS_ONLY_PROFILE)
        self.assertTrue(push["runFull"])
        self.assertEqual(push["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

    def test_representative_application_and_targeted_test_are_ordinary(self):
        if not shutil.which("git"):
            self.skipTest("git is required")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src/helper").mkdir(parents=True)
            (root / "tests").mkdir()
            (root / "src/helper/score.ts").write_text("export const score = (value: number) => value + 1;\n", encoding="utf-8")
            (root / "tests/score.test.ts").write_text("test('score', () => {});\n", encoding="utf-8")
            run = lambda *args: subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True)
            run("init", "--initial-branch=main")
            run("config", "user.email", "ci-test@example.invalid")
            run("config", "user.name", "CI test")
            run("add", ".")
            run("commit", "-m", "base")
            base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
            (root / "src/helper/score.ts").write_text("export const score = (value: number) => value + 2;\n", encoding="utf-8")
            (root / "tests/score.test.ts").write_text("test('score', () => expect(true).toBe(true));\n", encoding="utf-8")
            run("add", ".")
            run("commit", "-m", "feature")
            head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
            value = ci_validation.classify_changes(root=root, base=base, head=head, event="pull_request")
        self.assertEqual(value["classification"], "ordinary")
        self.assertEqual(value["integrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)

    def test_migration_unknown_and_rename_are_full(self):
        original_entries = ci_validation._changed_entries
        original_git = ci_validation._git
        ci_validation._git = lambda *_args: "tree"
        try:
            for entries in (
                [("M", ["prisma/migrations/20261206_gate/migration.sql"])],
                [("M", ["src/unrecognized.ts"])],
                [("R100", ["src/helper/old.ts", "src/helper/new.ts"])],
            ):
                ci_validation._changed_entries = lambda *_args, entries=entries: entries
                value = ci_validation.classify_changes(root=Path("."), base="a" * 40, head="b" * 40, event="pull_request")
                self.assertEqual(value["classification"], "high-risk")
                self.assertTrue(value["runFull"])
        finally:
            ci_validation._changed_entries = original_entries
            ci_validation._git = original_git

    def test_missing_range_is_unknown_but_full(self):
        value = ci_validation.classify_changes(root=Path("."), base=None, head="b" * 40, event="pull_request")
        self.assertEqual(value["classification"], "unknown")
        self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)
        self.assertTrue(value["runFull"])

    @unittest.skipUnless(shutil.which("bash"), "bash is required for lifecycle harness regression")
    def test_parent_owned_lifecycle_workers_propagate_failure(self):
        script = r'''
set -euo pipefail
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
pids=()
run_scenario() {
  local name="$1"; shift
  "$@" >"$root/$name.log" 2>&1 &
  pids+=("$!")
}
ok() { echo ok; }
bad() { echo bad >&2; return 7; }
run_scenario ok ok
run_scenario bad bad
status=0
for pid in "${pids[@]}"; do wait "$pid" || status=1; done
test "$status" = 1
test "$(cat "$root/ok.log")" = ok
test "$(cat "$root/bad.log")" = bad
'''
        result = subprocess.run(["bash", "-lc", script], text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


class AggregateWorkflowDecisionTests(unittest.TestCase):
    def test_supported_event_and_profile_combinations(self):
        cases = [
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/docs", "VALIDATION_RUN_FULL": "false", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "docs-only-pr", "ATTEST_RESULT": "skipped", "ARTIFACT_INTEGRITY_RESULT": "skipped", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/ordinary", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/high-risk", "CLASSIFICATION": "high-risk", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/unknown", "CLASSIFICATION": "unknown", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "main", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "full"}, True),
        ]
        for overrides, expected in cases:
            code, payload = aggregate_process(**overrides)
            self.assertEqual(code == 0, expected, payload)

    def test_missing_outputs_and_failed_jobs_fail_closed(self):
        for overrides in (
            {"BUILD_RESULT": ""},
            {"VALIDATION_RUN_FULL": ""},
            {"EVENT_NAME": "push", "REF_NAME": "main", "INTEGRATION_PROFILE": "ordinary-smoke"},
            {"EVENT_NAME": "push", "REF_NAME": "main", "PUBLIC_LIFECYCLE_RESULT": "failure"},
            {"CLASSIFICATION": "unknown", "INTEGRATION_PROFILE": "full", "PUBLIC_LIFECYCLE_RESULT": "skipped"},
            {"CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "success"},
        ):
            code, payload = aggregate_process(**overrides)
            self.assertNotEqual(code, 0, payload)

    def test_workflow_uses_aggregate_and_keeps_all_lifecycle_scenarios(self):
        runtime = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
        self.assertIn("python scripts/ci_validation.py aggregate", runtime)
        self.assertNotIn("reuse-runtime", runtime)
        self.assertIn("github.event_name != 'pull_request'", runtime)
        for scenario in ("baseline", "migration-lifecycle", "public-lifecycle", "raid-noop"):
            self.assertIn(f"run_scenario {scenario}", runtime)
        self.assertIn("CC_PUBLIC_LIFECYCLE_DATABASE_URL", runtime)
        self.assertIn("CC_RAID_NOOP_DATABASE_URL", runtime)
        self.assertIn("scenario_pids+=(\"$!\")", runtime)


if __name__ == "__main__":
    unittest.main()
