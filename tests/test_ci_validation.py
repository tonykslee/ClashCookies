import json
import os
import copy
from io import BytesIO
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile
from pathlib import Path
from unittest.mock import patch

from scripts import ci_validation


ROOT = Path(__file__).resolve().parents[1]


def workflow_aggregate_script():
    workflow = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
    start = workflow.index("      - name: Require every validation group to succeed")
    run_start = workflow.index("        run: |", start) + len("        run: |\n")
    script_lines = []
    for line in workflow[run_start:].splitlines():
        if line.startswith("  publish-production-candidate-handoff:"):
            break
        if line.startswith("          "):
            script_lines.append(line[10:])
        elif not line.strip():
            script_lines.append("")
        else:
            break
    return "\n".join(script_lines)


def aggregate_process(**overrides):
    values = {
        "EVENT_NAME": "pull_request",
        "REF_NAME": "feature/example",
        "PROFILE": "high-risk-or-unknown",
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
        ["bash", "-euo", "pipefail", "-c", workflow_aggregate_script()],
        cwd=ROOT,
        env=environment,
        text=True,
        capture_output=True,
    )
    return result.returncode, result.stdout + result.stderr


def classify_process(changes, event, *, invalid_base=False, base_files=None):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "README.md").write_text("base\n", encoding="utf-8")
        for path, content in (base_files or {}).items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        run = lambda *args: subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True)
        run("init", "--initial-branch=main")
        run("config", "user.email", "ci-test@example.invalid")
        run("config", "user.name", "CI test")
        run("add", ".")
        run("commit", "-m", "base")
        base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        for path, content in changes.items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        run("add", ".")
        run("commit", "-m", "change")
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        result = subprocess.run(
            [sys.executable, "scripts/ci_validation.py", "classify", "--root", str(root), "--base", "0" * 40 if invalid_base else base, "--head", head, "--event", event],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=True,
        )
        return json.loads(result.stdout)


class ClassificationTests(unittest.TestCase):
    def test_validation_evidence_binds_tree_workflow_profile_and_attempt(self):
        evidence = ci_validation.build_validation_evidence(
            repository="tonykslee/ClashCookies",
            workflow_path=ci_validation.CI_WORKFLOW_PATH,
            workflow_revision="a" * 40,
            workflow_inputs_sha256="e" * 64,
            run_id=123,
            run_attempt=2,
            event="pull_request",
            source_head_sha="b" * 40,
            tested_sha="c" * 40,
            tested_tree_sha="d" * 40,
            source_ref="feature/example",
            base_sha="f" * 40,
            base_ref="dev",
            classification="high-risk",
            profile=ci_validation.HIGH_RISK_PROFILE,
            integration_profile=ci_validation.FULL_INTEGRATION_PROFILE,
            run_full=True,
        )
        self.assertEqual(ci_validation.validate_validation_evidence(evidence, repository="tonykslee/ClashCookies", workflow_revision="a" * 40, workflow_inputs_sha256="e" * 64, run_id=123, run_attempt=2, source_head_sha="b" * 40, tested_sha="c" * 40, source_tree_sha="d" * 40)["run"]["attempt"], 2)
        for mutation in (
            lambda value: value["source"].update(treeSha="a" * 40),
            lambda value: value["workflow"].update(path=ci_validation.RUNTIME_WORKFLOW_PATH),
            lambda value: value["workflow"].update(revision="f" * 40),
            lambda value: value["run"].update(attempt=3),
        ):
            changed = copy.deepcopy(evidence)
            mutation(changed)
            with self.assertRaises(ValueError):
                ci_validation.validate_validation_evidence(changed, repository="tonykslee/ClashCookies", workflow_path=ci_validation.CI_WORKFLOW_PATH, workflow_revision="a" * 40, workflow_inputs_sha256="e" * 64, run_id=123, run_attempt=2, source_head_sha="b" * 40, tested_sha="c" * 40, source_tree_sha="d" * 40)

    def test_api_shaped_feature_runs_bind_head_merge_tree_and_ordinary_smoke(self):
        def evidence(path, integration):
            return ci_validation.build_validation_evidence(
                repository="tonykslee/ClashCookies",
                workflow_path=path,
                workflow_revision="a" * 40,
                workflow_inputs_sha256="e" * 64,
                run_id=123 if path == ci_validation.CI_WORKFLOW_PATH else 124,
                run_attempt=2,
                event="pull_request",
                source_head_sha="b" * 40,
                tested_sha="c" * 40,
                tested_tree_sha="d" * 40,
                source_ref="feature/example",
                base_sha="f" * 40,
                base_ref="dev",
                classification="ordinary",
                profile=ci_validation.ORDINARY_PROFILE,
                integration_profile=integration,
                run_full=True,
            )

        def step(name, conclusion="success"):
            return {"name": name, "status": "completed", "conclusion": conclusion}

        ci_jobs = [
            {"name": "checks", "status": "completed", "conclusion": "success", "steps": [step("Classify changed files"), step("Lint"), step("Test"), step("Build"), step("Publish validation evidence")]},
            {"name": "Real Docker lifecycle", "status": "completed", "conclusion": "success", "steps": [step("Run production wrapper lifecycle tests")]},
        ]
        runtime_jobs = [
            {"name": "Build SHA-bound runtime artifact", "status": "completed", "conclusion": "success", "steps": [step("Publish validation evidence")]},
            {"name": "Generate authenticated runtime artifact attestation", "status": "completed", "conclusion": "success", "steps": []},
            {"name": "Validate runtime artifact bytes and provenance", "status": "completed", "conclusion": "success", "steps": []},
            {"name": "Retrieve and validate runtime artifact", "status": "completed", "conclusion": "success", "steps": [step("Require every validation group to succeed")]},
        ]
        for job in runtime_jobs[2:3]:
            job["status"] = "completed"
        for name in ("Public lifecycle integration", "Genuine SSH delivery and retained-artifact offline verification", "Coordinator integration group A", "Coordinator integration group B", "Coordinator integration group C", "Coordinator integration group D"):
            runtime_jobs.append({"name": name, "status": "completed", "conclusion": "skipped", "steps": []})
        ci_run = {"id": 123, "run_attempt": 2, "event": "pull_request", "path": ci_validation.CI_WORKFLOW_PATH, "head_sha": "b" * 40, "status": "completed", "conclusion": "success", "repository": {"full_name": "tonykslee/ClashCookies"}}
        runtime_run = {**ci_run, "id": 124, "path": ci_validation.RUNTIME_WORKFLOW_PATH}
        with patch.object(ci_validation, "_run_jobs", side_effect=[ci_jobs, runtime_jobs]), patch.object(ci_validation, "_verify_trusted_workflow_inputs"):
            ci_result = ci_validation._verify_feature_run("tonykslee/ClashCookies", ci_validation.CI_WORKFLOW_PATH, ci_run, evidence(ci_validation.CI_WORKFLOW_PATH, ci_validation.ORDINARY_INTEGRATION_PROFILE), trusted_workflow_revision="f" * 40)
            runtime_result = ci_validation._verify_feature_run("tonykslee/ClashCookies", ci_validation.RUNTIME_WORKFLOW_PATH, runtime_run, evidence(ci_validation.RUNTIME_WORKFLOW_PATH, ci_validation.ORDINARY_INTEGRATION_PROFILE), trusted_workflow_revision="f" * 40)
        self.assertEqual(ci_result["headSha"], "b" * 40)
        self.assertEqual(ci_result["testedSha"], "c" * 40)
        self.assertEqual(runtime_result["profile"]["integration"], ci_validation.ORDINARY_INTEGRATION_PROFILE)

    def test_equivalence_path_accepts_actual_api_run_shape_without_workflow_sha(self):
        def evidence(path, integration):
            return ci_validation.build_validation_evidence(
                repository="tonykslee/ClashCookies",
                workflow_path=path,
                workflow_revision="a" * 40,
                workflow_inputs_sha256="e" * 64,
                run_id=123 if path == ci_validation.CI_WORKFLOW_PATH else 124,
                run_attempt=2,
                event="pull_request",
                source_head_sha="b" * 40,
                tested_sha="c" * 40,
                tested_tree_sha="d" * 40,
                source_ref="feature/example",
                base_sha="f" * 40,
                base_ref="dev",
                classification="ordinary",
                profile=ci_validation.ORDINARY_PROFILE,
                integration_profile=integration,
                run_full=True,
            )

        def step(name, conclusion="success"):
            return {"name": name, "status": "completed", "conclusion": conclusion}

        ci_jobs = [
            {"name": "checks", "status": "completed", "conclusion": "success", "steps": [step("Classify changed files"), step("Lint"), step("Test"), step("Build"), step("Publish validation evidence")]},
            {"name": "Real Docker lifecycle", "status": "completed", "conclusion": "success", "steps": [step("Run production wrapper lifecycle tests")]},
        ]
        runtime_jobs = [
            {"name": "Build SHA-bound runtime artifact", "status": "completed", "conclusion": "success", "steps": [step("Publish validation evidence")]},
            {"name": "Generate authenticated runtime artifact attestation", "status": "completed", "conclusion": "success", "steps": []},
            {"name": "Validate runtime artifact bytes and provenance", "status": "completed", "conclusion": "success", "steps": []},
            {"name": "Retrieve and validate runtime artifact", "status": "completed", "conclusion": "success", "steps": [step("Require every validation group to succeed")]},
        ]
        for name in ("Public lifecycle integration", "Genuine SSH delivery and retained-artifact offline verification", "Coordinator integration group A", "Coordinator integration group B", "Coordinator integration group C", "Coordinator integration group D"):
            runtime_jobs.append({"name": name, "status": "completed", "conclusion": "skipped", "steps": []})
        run_base = {"run_attempt": 2, "event": "pull_request", "status": "completed", "conclusion": "success", "repository": {"full_name": "tonykslee/ClashCookies"}}
        ci_run = {**run_base, "id": 123, "path": ci_validation.CI_WORKFLOW_PATH, "head_sha": "b" * 40}
        runtime_run = {**run_base, "id": 124, "path": ci_validation.RUNTIME_WORKFLOW_PATH, "head_sha": "b" * 40}
        pull = {
            "number": 2268,
            "head": {"sha": "b" * 40, "ref": "feature/example", "repo": {"full_name": "tonykslee/ClashCookies"}},
            "base": {"sha": "f" * 40, "ref": "dev"},
            "merge_commit_sha": "c" * 40,
        }
        with tempfile.TemporaryDirectory() as directory, patch.object(ci_validation, "_git_tree", return_value="d" * 40), patch.object(ci_validation, "_merged_pull_request", return_value=pull), patch.object(ci_validation, "_workflow_run", side_effect=[ci_run, runtime_run]), patch.object(ci_validation, "_download_artifact_json", side_effect=[evidence(ci_validation.CI_WORKFLOW_PATH, ci_validation.ORDINARY_INTEGRATION_PROFILE), evidence(ci_validation.RUNTIME_WORKFLOW_PATH, ci_validation.ORDINARY_INTEGRATION_PROFILE)]), patch.object(ci_validation, "_run_jobs", side_effect=[ci_jobs, runtime_jobs]), patch.object(ci_validation, "_remote_validation_input_digest", return_value="e" * 64):
            record = ci_validation.verify_equivalence(
                root=Path(directory),
                repository="tonykslee/ClashCookies",
                target_sha="c" * 40,
                target_ref="refs/heads/dev",
                event="push",
                base_ref=None,
                head_sha=None,
                output=Path(directory) / "equivalence.json",
            )
        self.assertEqual(record["target"]["treeSha"], "d" * 40)
        self.assertEqual(record["feature"]["testedSha"], "c" * 40)
        self.assertEqual(record["feature"]["ci"]["headSha"], "b" * 40)
        self.assertEqual(record["feature"]["ci"]["workflowRevision"], "c" * 40)
        self.assertEqual(record["feature"]["ci"]["observedWorkflowRevision"], "a" * 40)
        tampered = json.loads(json.dumps(record))
        tampered["feature"]["ci"]["workflowRevision"] = "a" * 40
        with self.assertRaisesRegex(ValueError, "run identity"):
            ci_validation._verify_equivalence_record(tampered, repository="tonykslee/ClashCookies", target_sha="c" * 40, target_ref="refs/heads/dev", target_tree_sha="d" * 40, root=Path(directory))

    def test_workflow_input_digest_uses_admitted_revision_not_evidence_claim(self):
        evidence = {"workflow": {"revision": "a" * 40, "inputsSha256": "e" * 64}}
        with patch.object(ci_validation, "_remote_validation_input_digest", return_value="e" * 64) as digest:
            ci_validation._verify_trusted_workflow_inputs("tonykslee/ClashCookies", ci_validation.CI_WORKFLOW_PATH, evidence, "f" * 40)
        digest.assert_called_once_with("tonykslee/ClashCookies", ci_validation.CI_WORKFLOW_PATH, "f" * 40)

    def test_equivalence_artifact_reader_accepts_its_real_zip_member_name(self):
        payload = {"contract": "clashcookies.validation-equivalence", "version": 1}
        stream = BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr("validation-equivalence-evidence.json", json.dumps(payload))
        completed = subprocess.CompletedProcess(["gh"], 0, stdout=stream.getvalue(), stderr=b"")
        with patch.object(ci_validation, "_gh_json", return_value={"artifacts": [{"id": 123, "name": "validation-equivalence-evidence-1-1", "expired": False}]}), patch.object(ci_validation.subprocess, "run", return_value=completed):
            self.assertEqual(ci_validation._download_artifact_json("tonykslee/ClashCookies", 1, "validation-equivalence-evidence-1-1", member_name="validation-equivalence-evidence.json"), payload)

    def test_push_evidence_always_uses_full_push_profile_even_for_docs(self):
        evidence = ci_validation.build_validation_evidence(
            repository="tonykslee/ClashCookies", workflow_path=ci_validation.CI_WORKFLOW_PATH,
            workflow_revision="a" * 40, workflow_inputs_sha256="e" * 64, run_id=123, run_attempt=1,
            event="push", source_head_sha="b" * 40, tested_sha="c" * 40, tested_tree_sha="d" * 40,
            source_ref="refs/heads/dev", base_sha="f" * 40, base_ref="dev", classification="docs-only",
            profile=ci_validation.FULL_PUSH_PROFILE, integration_profile=ci_validation.FULL_INTEGRATION_PROFILE, run_full=True,
        )
        self.assertEqual(evidence["profile"]["validation"], ci_validation.FULL_PUSH_PROFILE)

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
        self.assertEqual(push["profile"], ci_validation.FULL_PUSH_PROFILE)
        self.assertEqual(push["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

    def test_representative_application_and_targeted_test_are_ordinary(self):
        if not shutil.which("git"):
            self.skipTest("git is required")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src/helper").mkdir(parents=True)
            (root / "tests").mkdir()
            (root / "src/helper/score.ts").write_text("export const score = (value: number) => value + 1;\n", encoding="utf-8")
            (root / "tests/score.test.ts").write_text("import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n", encoding="utf-8")
            run = lambda *args: subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True)
            run("init", "--initial-branch=main")
            run("config", "user.email", "ci-test@example.invalid")
            run("config", "user.name", "CI test")
            run("add", ".")
            run("commit", "-m", "base")
            base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
            (root / "src/helper/score.ts").write_text("export const score = (value: number) => value + 2;\n", encoding="utf-8")
            (root / "tests/score.test.ts").write_text("import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(3));\n", encoding="utf-8")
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
    def test_actual_classifier_output_flows_into_aggregate_for_all_profiles(self):
        cases = [
            ({"docs/change.md": "docs\n"}, "pull_request"),
            ({"src/helper/score.ts": "export const score = (value: number) => value + 1;\n", "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n"}, "pull_request"),
            ({"src/services/Service.ts": "export const service = true;\n"}, "pull_request"),
            ({"src/helper/ambiguous.ts": "export const ambiguous = true;\n"}, "pull_request", True),
            ({"docs/change.md": "docs\n"}, "push"),
            ({"src/helper/score.ts": "export const score = (value: number) => value + 1;\n", "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n"}, "push"),
            ({"src/services/Service.ts": "export const service = true;\n"}, "push"),
            ({"src/helper/ambiguous.ts": "export const ambiguous = true;\n"}, "push", True),
        ]
        for case in cases:
            changes, event, *invalid = case
            classification = classify_process(changes, event, invalid_base=bool(invalid))
            overrides = {
                "EVENT_NAME": event,
                "REF_NAME": "main" if event == "push" else "feature/profile",
                "VALIDATION_RUN_FULL": str(classification["runFull"]).lower(),
                "CLASSIFICATION": classification["classification"],
                "PROFILE": classification["profile"],
                "INTEGRATION_PROFILE": classification["integrationProfile"],
            }
            if event == "pull_request" and not classification["runFull"]:
                overrides.update({"ATTEST_RESULT": "skipped", "ARTIFACT_INTEGRITY_RESULT": "skipped", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"})
            elif event == "pull_request" and classification["integrationProfile"] == ci_validation.ORDINARY_INTEGRATION_PROFILE:
                overrides.update({"PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"})
            elif event == "push":
                overrides.update({"PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"})
            code, payload = aggregate_process(**overrides)
            self.assertEqual(code, 0, payload)

    def test_supported_event_and_profile_combinations(self):
        cases = [
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/docs", "PROFILE": "docs-only-pr", "VALIDATION_RUN_FULL": "false", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "docs-only-pr", "ATTEST_RESULT": "skipped", "ARTIFACT_INTEGRITY_RESULT": "skipped", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/ordinary", "PROFILE": "ordinary-application", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/high-risk", "PROFILE": "high-risk-or-unknown", "CLASSIFICATION": "high-risk", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/unknown", "PROFILE": "high-risk-or-unknown", "CLASSIFICATION": "unknown", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "full-push", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "main", "PROFILE": "full-push", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "full", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
        ]
        for overrides, expected in cases:
            code, payload = aggregate_process(**overrides)
            self.assertEqual(code == 0, expected, payload)

    def test_missing_outputs_and_failed_jobs_fail_closed(self):
        for overrides in (
            {"BUILD_RESULT": ""},
            {"PROFILE": ""},
            {"VALIDATION_RUN_FULL": ""},
            {"EVENT_NAME": "push", "REF_NAME": "main", "PROFILE": "high-risk-or-unknown", "INTEGRATION_PROFILE": "ordinary-smoke"},
            {"EVENT_NAME": "push", "REF_NAME": "main", "PUBLIC_LIFECYCLE_RESULT": "failure"},
            {"CLASSIFICATION": "unknown", "PROFILE": "high-risk-or-unknown", "INTEGRATION_PROFILE": "full", "PUBLIC_LIFECYCLE_RESULT": "skipped"},
            {"CLASSIFICATION": "ordinary", "PROFILE": "ordinary-application", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "success"},
            {"CLASSIFICATION": "docs-only", "PROFILE": "high-risk-or-unknown", "INTEGRATION_PROFILE": "full"},
            {"CLASSIFICATION": "high-risk", "PROFILE": "high-risk-or-unknown", "INTEGRATION_PROFILE": "ordinary-smoke"},
        ):
            code, payload = aggregate_process(**overrides)
            self.assertNotEqual(code, 0, payload)

    def test_workflow_uses_aggregate_and_keeps_all_lifecycle_scenarios(self):
        runtime = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
        ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        aggregate = runtime[runtime.index("  validate-runtime-artifact:"):runtime.index("  publish-production-candidate-handoff:")]
        self.assertNotIn("python scripts/ci_validation.py aggregate", aggregate)
        self.assertNotIn("actions/checkout", aggregate)
        self.assertIn('test "$BUILD_RESULT" = success', aggregate)
        self.assertIn('test "$PROFILE" = full-push', aggregate)
        self.assertIn("python -m unittest tests.test_ci_validation", ci)
        self.assertNotIn("reuse-runtime", runtime)
        self.assertIn("github.event_name != 'pull_request'", runtime)
        self.assertNotIn("scenario_pids+=", runtime)
        self.assertIn("if: env.RUNTIME_ARTIFACT_ARTIFACT_CLASS == 'development-runtime-evidence'", runtime)
        self.assertIn("test_real_existing_schema_baseline_and_repeated_deployment", runtime)
        self.assertIn("test_partial_interruption_is_classified_uncertain", runtime)
        self.assertIn("test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback", runtime)
        self.assertIn("test_real_public_lifecycle_migration_interruption_reconciles", runtime)
        self.assertIn("test_real_public_lifecycle_activate_and_restart_with_signed_fixture", runtime)
        self.assertIn("test_real_public_lifecycle_historical_raid_noop_restart_and_legacy_rollback", runtime)
        self.assertLess(runtime.index("CC_PUBLIC_LIFECYCLE_DATABASE_URL"), runtime.index("CC_RAID_NOOP_DATABASE_URL"))
        self.assertIn("CC_PUBLIC_LIFECYCLE_DATABASE_URL", runtime)
        self.assertIn("CC_RAID_NOOP_DATABASE_URL", runtime)

    def test_workflows_record_positive_reuse_and_keep_fallback_fail_closed(self):
        ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        runtime = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
        self.assertIn("continue-on-error: true", ci)
        self.assertIn("echo 'reused=false'", ci)
        self.assertIn("exit 1", ci)
        self.assertIn("Record validation equivalence reuse", ci)
        self.assertIn("VALIDATION_WORKFLOW_REVISION", ci)
        self.assertIn("SOURCE_HEAD_SHA", ci)
        self.assertIn("TESTED_SHA", ci)
        self.assertIn("needs: select-validation-profile", ci)
        self.assertIn("needs.select-validation-profile.outputs.run_full == 'true'", ci)
        self.assertNotIn("--public-lifecycle-integration-result", runtime)
        self.assertNotIn("--ssh-delivery-retention-integration-result", runtime)
        self.assertNotIn("--coordinator-integration-result", runtime)

    def test_ambiguous_imports_and_shared_consumers_remain_full(self):
        dynamic = classify_process(
            {
                "src/helper/score.ts": "export const score = () => import(`../services/shared`);\n",
                "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => score());\n",
            },
            "pull_request",
        )
        self.assertEqual(dynamic["classification"], "high-risk")
        consumer = classify_process(
            {
                "src/helper/score.ts": "export const score = (value: number) => value + 1;\n",
                "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n",
            },
            "pull_request",
            base_files={"src/services/consumer.ts": "import { score } from '../helper/score';\nexport const consumer = score(1);\n"},
        )
        self.assertEqual(consumer["classification"], "high-risk")


if __name__ == "__main__":
    unittest.main()
