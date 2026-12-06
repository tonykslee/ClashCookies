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

    def test_exact_dev_push_evidence_covers_promotion_tree(self):
        prior = evidence(event="push", source_ref="refs/heads/dev")
        current = evidence(event="pull_request", source_ref="refs/pull/2217/merge")
        ok, reason = ci_validation.prove_promotion_equivalence(prior, current)
        self.assertTrue(ok, reason)

    def test_promotion_event_or_tree_mismatch_refuses_reuse(self):
        prior = evidence(event="pull_request")
        current = evidence(event="pull_request", source_ref="refs/pull/2217/merge")
        ok, _reason = ci_validation.prove_promotion_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence(event="push", source_ref="refs/heads/dev")
        current = evidence(event="pull_request", source_ref="refs/pull/2217/merge")
        current["testedTreeSha"] = "different"
        ok, _reason = ci_validation.prove_promotion_equivalence(prior, current)
        self.assertFalse(ok)
        prior = evidence(profile=ci_validation.HIGH_RISK_PROFILE)
        current = evidence(event="push", source_ref="refs/heads/dev")
        ok, _reason = ci_validation.prove_equivalence(prior, current)
        self.assertFalse(ok)


if __name__ == "__main__":
    unittest.main()
