import shutil
import subprocess
import unittest

from scripts import ci_validation


def evidence(*, event="pull_request", tree="tree", workflow_revision="workflow", profile="ordinary-application", run_id=10, attempt=1, conclusion="success", source_ref=None):
    return {
        "repository": ci_validation.REPOSITORY,
        "workflow": ci_validation.RUNTIME_WORKFLOW,
        "event": event,
        "workflowRevision": workflow_revision,
        "baseSha": "b" * 40,
        "pullRequestNumber": 2217,
        "pullRequestHeadSha": "c" * 40,
        "testedTreeSha": tree,
        "sourceRef": source_ref or ("refs/pull/2217/merge" if event == "pull_request" else "refs/heads/dev"),
        "profile": profile,
        "inputs": {"artifactClass": "development-runtime-evidence", "image": "node@sha256:image", "platform": "linux/amd64", "signerWorkflow": ci_validation.RUNTIME_WORKFLOW},
        "run": {"id": run_id, "attempt": attempt, "status": "completed", "conclusion": conclusion, "headSha": "c" * 40},
        "jobs": [{"name": name, "status": "completed", "conclusion": "success", "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in steps]} for name, steps in ci_validation.RUNTIME_REQUIRED_JOBS.items()],
        "requiredJobs": {name: sorted(steps) for name, steps in ci_validation.RUNTIME_REQUIRED_JOBS.items()},
    }


class ClassificationTests(unittest.TestCase):
    def test_docs_only_pr_is_lightweight_but_docs_push_is_full(self):
        original = ci_validation._changed_entries
        original_git = ci_validation._git
        ci_validation._changed_entries = lambda *_args: [("M", ["docs/ci.md", "README.md"])]
        ci_validation._git = lambda *_args: "tree"
        try:
            pr = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
            push = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="push")
        finally:
            ci_validation._changed_entries = original
            ci_validation._git = original_git
        self.assertEqual(pr["classification"], "docs-only")
        self.assertFalse(pr["runFull"])
        self.assertTrue(push["runFull"])

    def test_migration_is_high_risk_and_full(self):
        original = ci_validation._changed_entries
        original_git = ci_validation._git
        ci_validation._changed_entries = lambda *_args: [("M", ["prisma/migrations/20261205_add_gate/migration.sql"])]
        ci_validation._git = lambda *_args: "tree"
        try:
            value = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
        finally:
            ci_validation._changed_entries = original
            ci_validation._git = original_git
        self.assertEqual(value["classification"], "high-risk")
        self.assertTrue(value["runFull"])

    def test_rename_or_deletion_fails_closed(self):
        original = ci_validation._changed_entries
        original_git = ci_validation._git
        ci_validation._changed_entries = lambda *_args: [("R100", ["docs/old.md", "docs/new.md"]), ("D", ["src/removed.ts"])]
        ci_validation._git = lambda *_args: "tree"
        try:
            value = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
        finally:
            ci_validation._changed_entries = original
            ci_validation._git = original_git
        self.assertEqual(value["classification"], "high-risk")
        self.assertTrue(value["runFull"])

    def test_unknown_range_falls_back_to_full(self):
        value = ci_validation.classify_changes(root=ci_validation.Path("."), base=None, head="b" * 40, event="pull_request")
        self.assertEqual(value["classification"], "unknown")
        self.assertTrue(value["runFull"])

    def test_unrecognized_application_path_and_shared_dependency_are_full(self):
        original = ci_validation._changed_entries
        original_git = ci_validation._git
        original_shared = ci_validation._has_shared_transitive_dependency
        ci_validation._changed_entries = lambda *_args: [("M", ["src/new-module.ts"])]
        ci_validation._git = lambda *_args: "tree"
        try:
            unknown = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
            ci_validation._changed_entries = lambda *_args: [("M", ["src/helper/formatError.ts"])]
            ci_validation._has_shared_transitive_dependency = lambda *_args: False
            ordinary = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
            ci_validation._has_shared_transitive_dependency = lambda *_args: True
            shared = ci_validation.classify_changes(root=ci_validation.Path("."), base="a" * 40, head="b" * 40, event="pull_request")
        finally:
            ci_validation._changed_entries = original
            ci_validation._git = original_git
            ci_validation._has_shared_transitive_dependency = original_shared
        self.assertEqual(unknown["classification"], "high-risk")
        self.assertEqual(unknown["integrationProfile"], "full")
        self.assertEqual(ordinary["integrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)
        self.assertEqual(shared["classification"], "high-risk")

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


class EquivalenceTests(unittest.TestCase):
    def test_exact_tree_base_workflow_jobs_and_inputs_reuse(self):
        prior = evidence()
        current = evidence(event="push", source_ref="refs/heads/dev", run_id=20)
        current["run"]["status"] = "in_progress"
        current["run"]["conclusion"] = None
        current["run"]["headSha"] = None
        ok, reason = ci_validation.prove_equivalence(prior, current)
        self.assertTrue(ok, reason)

    def test_changed_tree_refuses_reuse(self):
        prior = evidence()
        current = evidence(event="push", source_ref="refs/heads/dev")
        current["testedTreeSha"] = "different"
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)

    def test_relevant_input_mismatch_refuses_reuse(self):
        prior = evidence()
        current = evidence(event="push", source_ref="refs/heads/dev")
        current["inputs"]["image"] = "node@sha256:changed"
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)

    def test_base_or_workflow_mismatch_refuses_reuse(self):
        for key in ("baseSha", "workflowRevision"):
            prior = evidence()
            current = evidence(event="push", source_ref="refs/heads/dev")
            current[key] = "mismatch"
            ok, _reason = ci_validation.prove_equivalence(prior, current)
            self.assertFalse(ok)

    def test_stale_failed_and_ambiguous_job_evidence_refuses_reuse(self):
        prior = evidence()
        current = evidence(event="push", source_ref="refs/heads/dev")
        prior["run"]["headSha"] = "d" * 40
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence(conclusion="failure")
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence()
        prior["jobs"].append(prior["jobs"][0].copy())
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)

    def test_event_mismatch_and_unknown_profile_refuse_reuse(self):
        prior = evidence(event="push", source_ref="refs/heads/dev")
        current = evidence(event="push", source_ref="refs/heads/dev")
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)

    def test_missing_or_contradictory_job_evidence_refuses_reuse(self):
        prior = evidence()
        current = evidence(event="push", source_ref="refs/heads/dev")
        prior["jobs"] = []
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence()
        prior["jobs"][0]["conclusion"] = "failure"
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence(profile=ci_validation.HIGH_RISK_PROFILE)
        current = evidence(event="push", source_ref="refs/heads/dev")
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)


if __name__ == "__main__":
    unittest.main()
