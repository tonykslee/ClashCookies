from __future__ import annotations

import copy
import os
import subprocess
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from scripts import runtime_lifecycle_evidence_reuse as reuse


class RuntimeLifecycleEvidenceReuseTests(unittest.TestCase):
    def fixture(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        base = "a" * 40
        validation_base = "9" * 40
        head = "b" * 40
        tested = "c" * 40
        result = "d" * 40
        tree = "e" * 40
        workflow_blob = "f" * 40
        fingerprint = "1" * 64
        pr = {
            "number": 2816,
            "state": "closed",
            "merged": True,
            "merged_at": (now - timedelta(minutes=20)).isoformat(),
            "merge_commit_sha": result,
            "user": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "merged_by": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "base": {"ref": "dev", "sha": base, "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY,
                                                                       "owner": {"id": reuse.TRUSTED_OWNER_ID}}},
            "head": {"ref": "feature/runtime-lifecycle", "sha": head,
                     "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY, "owner": {"id": reuse.TRUSTED_OWNER_ID}}},
        }
        run = {
            "id": 7001,
            "name": "Runtime Artifact Round Trip",
            "path": reuse.WORKFLOW_PATH,
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
            "actor": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "triggering_actor": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "repository": {"id": reuse.TRUSTED_REPOSITORY_ID, "owner": {"id": reuse.TRUSTED_OWNER_ID}},
            "head_repository": {"id": reuse.TRUSTED_REPOSITORY_ID, "owner": {"id": reuse.TRUSTED_OWNER_ID}},
            "head_branch": "feature/runtime-lifecycle",
            "head_sha": head,
            "tested_sha": tested,
            "tested_tree": tree,
            "tested_parents": [base, head],
            "pull_requests": [],
            "created_at": (now - timedelta(minutes=40)).isoformat(),
            "updated_at": (now - timedelta(minutes=25)).isoformat(),
        }
        jobs = []
        for name in reuse.REQUIRED_SUCCESSFUL_JOBS:
            jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                         "head_sha": tested, "name": name, "status": "completed", "conclusion": "success",
                         "steps": [{"name": "Required regression", "conclusion": "success"}]})
        for scenario in reuse.PUBLIC_LIFECYCLE_SCENARIOS:
            name = reuse.public_lifecycle_job_name(scenario)
            jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                         "head_sha": tested, "name": name, "status": "completed", "conclusion": "success",
                         "steps": reuse.lifecycle_steps(scenario)})
        jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                     "head_sha": tested, "name": "Publish validated production candidate handoff",
                     "status": "completed", "conclusion": "skipped", "steps": []})
        marker = reuse.evidence_step_name(
            pr_number=pr["number"], merge_base_sha=base, validation_base_sha=validation_base,
            head_sha=head, tested_sha=tested,
            tree_sha=tree, fingerprint=fingerprint, integration_profile="full",
            workflow_blob=workflow_blob,
        )
        build = next(job for job in jobs if job["name"] == "Build SHA-bound runtime artifact")
        build["steps"] = [{"name": marker, "conclusion": "success"}]
        values = {
            "repository": reuse.REPOSITORY,
            "actor": reuse.TRUSTED_ACTOR,
            "resulting_sha": result,
            "resulting_tree": tree,
            "resulting_parents": [base, head],
            "merge_base_sha": base,
            "validation_base_sha": validation_base,
            "head_sha": head,
            "tested_tree": tree,
            "reconstructed_tree": tree,
            "workflow_blob": workflow_blob,
            "integration_profile": "full",
            "fingerprint": fingerprint,
            "pull_request": pr,
            "run": run,
            "jobs": jobs,
            "now": now,
        }
        return values

    def test_admits_exact_completed_full_lifecycle_evidence(self):
        decision = reuse.admit_lifecycle_reuse(**self.fixture())
        self.assertTrue(decision["reuse"], decision["reason"])

    def test_job_head_sha_may_be_branch_head_when_marker_binds_test_merge(self):
        value = self.fixture()
        for job in value["jobs"]:
            job["head_sha"] = value["head_sha"]
        self.assertTrue(reuse.admit_lifecycle_reuse(**value)["reuse"])

    def promotion_fixture(self):
        now = datetime(2026, 12, 27, 12, 0, tzinfo=timezone.utc)
        base, dev, tree, blob = "a" * 40, "b" * 40, "e" * 40, "f" * 40
        fingerprint = "1" * 64
        pr = {
            "number": 2825, "state": "open", "user": {"login": reuse.TRUSTED_ACTOR,
                                                            "id": reuse.TRUSTED_ACTOR_ID},
            "base": {"ref": "main", "sha": base,
                     "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY, "owner": {"id": reuse.TRUSTED_OWNER_ID}}},
            "head": {"ref": "dev", "sha": dev,
                     "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY, "owner": {"id": reuse.TRUSTED_OWNER_ID}}},
        }
        run = {
            "id": 9001, "name": "Runtime Artifact Round Trip", "path": reuse.WORKFLOW_PATH,
            "event": "push", "head_branch": "dev", "head_sha": dev, "status": "completed",
            "conclusion": "success", "run_attempt": 1,
            "actor": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "triggering_actor": {"login": reuse.TRUSTED_ACTOR, "id": reuse.TRUSTED_ACTOR_ID},
            "repository": {"id": reuse.TRUSTED_REPOSITORY_ID, "owner": {"id": reuse.TRUSTED_OWNER_ID}},
            "head_repository": {"id": reuse.TRUSTED_REPOSITORY_ID, "owner": {"id": reuse.TRUSTED_OWNER_ID}},
            "updated_at": (now - timedelta(minutes=10)).isoformat(),
        }
        jobs = []
        for name in reuse.REQUIRED_SUCCESSFUL_JOBS:
            jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                         "head_sha": "c" * 40, "name": name, "status": "completed", "conclusion": "success",
                         "steps": [{"name": "Required regression", "conclusion": "success"}]})
        for scenario in reuse.PUBLIC_LIFECYCLE_SCENARIOS:
            jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                         "head_sha": "c" * 40, "name": reuse.public_lifecycle_job_name(scenario),
                         "status": "completed", "conclusion": "success", "steps": reuse.lifecycle_steps(scenario)})
        jobs.append({"id": len(jobs) + 1, "run_id": run["id"], "run_attempt": 1,
                     "head_sha": "c" * 40, "name": "Publish validated production candidate handoff",
                     "status": "completed", "conclusion": "skipped", "steps": []})
        marker = reuse.push_evidence_step_name(
            tested_sha=dev, tree_sha=tree, parents=[base, "c" * 40], validation_base_sha=base,
            fingerprint=fingerprint, integration_profile="full", workflow_blob=blob,
        )
        next(j for j in jobs if j["name"] == "Build SHA-bound runtime artifact")["steps"] = [
            {"name": marker, "conclusion": "success"}]
        return {
            "repository": reuse.REPOSITORY, "actor": reuse.TRUSTED_ACTOR, "owner_id": reuse.TRUSTED_OWNER_ID,
            "main_base_sha": base, "dev_head_sha": dev, "test_merge_sha": "d" * 40,
            "tested_tree": tree, "workflow_blob": blob,
            "integration_profile": "full", "fingerprint": fingerprint, "pull_request": pr,
            "run": run, "jobs": jobs, "now": now,
        }

    def test_admits_independent_full_dev_push_and_ignores_job_head_sha(self):
        value = self.promotion_fixture()
        git_values = {
            ("rev-parse", f"{'b'*40}^{{tree}}"): "e" * 40,
            ("log", "-1", "--format=%P", "b" * 40): f"{'a'*40} {'c'*40}",
            ("rev-parse", f"{'b'*40}:{reuse.WORKFLOW_PATH}"): "f" * 40,
            ("log", "-1", "--format=%P", "d" * 40): f"{'a'*40} {'b'*40}",
            ("rev-parse", f"{'d'*40}^{{tree}}"): "e" * 40,
        }
        with mock.patch.object(reuse, "_reconstruct_pr_tree", return_value="e" * 40), \
                mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]):
            decision = reuse.admit_promotion_reuse(**value)
        self.assertTrue(decision["reuse"], decision["reason"])

    def test_promotion_reuse_fails_closed_for_partial_or_changed_inputs(self):
        mutations = (
            ("run", "run_attempt", 2), ("run", "actor", {"login": "untrusted"}),
            ("run", "event", "pull_request"),
            ("run", "repository", {"id": 999, "owner": {"id": reuse.TRUSTED_OWNER_ID}}),
            ("run", "head_repository", {"id": reuse.TRUSTED_REPOSITORY_ID,
                                          "owner": {"id": 999}}),
            ("pull_request", "base", {"ref": "main", "sha": "a" * 40,
                                          "repo": {"id": reuse.TRUSTED_REPOSITORY_ID,
                                                   "full_name": reuse.REPOSITORY,
                                                   "owner": {"id": 999}}}),
            ("pull_request", "head", {"ref": "dev", "sha": "9" * 40,
                                           "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY,
                                                    "owner": {"id": reuse.TRUSTED_OWNER_ID}}}),
        )
        for target, key, changed in mutations:
            value = self.promotion_fixture()
            value[target][key] = changed
            with self.subTest(target=target, key=key):
                decision = reuse.admit_promotion_reuse(**value)
                self.assertFalse(decision["reuse"])

        for mutation in ("skipped", "missing", "canceled", "duplicate"):
            value = self.promotion_fixture()
            lifecycle = value["jobs"][-2]
            if mutation == "skipped":
                lifecycle["conclusion"] = "skipped"
            elif mutation == "missing":
                value["jobs"].remove(lifecycle)
            elif mutation == "canceled":
                value["run"]["conclusion"] = "cancelled"
            else:
                value["jobs"].append(copy.deepcopy(lifecycle))
            with self.subTest(mutation=mutation):
                self.assertFalse(reuse.admit_promotion_reuse(**value)["reuse"])

        for field, changed in (("fingerprint", "2" * 64), ("workflow_blob", "9" * 40),
                               ("main_base_sha", "9" * 40), ("integration_profile", "ordinary-smoke"),
                               ("test_merge_sha", "9" * 40)):
            value = self.promotion_fixture()
            value[field] = changed
            with self.subTest(field=field):
                self.assertFalse(reuse.admit_promotion_reuse(**value)["reuse"])

        value = self.promotion_fixture()
        value["now"] += timedelta(days=8)
        self.assertFalse(reuse.admit_promotion_reuse(**value)["reuse"])


    def test_rejects_untrusted_event_revision_tree_profile_and_attempt(self):
        changes = (
            {"repository": "attacker/ClashCookies"},
            {"actor": "untrusted"},
            {"resulting_parents": ["9" * 40, "b" * 40]},
            {"head_sha": "9" * 40},
            {"resulting_tree": "9" * 40},
            {"tested_tree": "9" * 40},
            {"reconstructed_tree": "9" * 40},
            {"workflow_blob": "9" * 40},
            {"integration_profile": "ordinary-smoke"},
            {"fingerprint": "2" * 64},
        )
        for changed in changes:
            with self.subTest(changed=changed):
                value = self.fixture()
                value.update(changed)
                self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

        for target, key, value in (
            ("run", "event", "push"),
            ("run", "status", "in_progress"),
            ("run", "run_attempt", 2),
            ("run", "conclusion", "cancelled"),
            ("run", "actor", {"login": "untrusted"}),
            ("run", "head_branch", "attacker-branch"),
            ("run", "path", ".github/workflows/ci.yml"),
            ("run", "repository", {"id": 999}),
            ("run", "head_repository", {"full_name": reuse.REPOSITORY}),
            ("run", "pull_requests", [{"number": 999}]),
            ("run", "tested_sha", "9" * 40),
            ("pull_request", "base", {"ref": "main", "sha": "a" * 40,
                                        "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY}}),
            ("pull_request", "head", {"ref": "feature/runtime-lifecycle", "sha": "9" * 40,
                                        "repo": {"id": reuse.TRUSTED_REPOSITORY_ID, "full_name": reuse.REPOSITORY}}),
            ("pull_request", "head", {"ref": "feature/runtime-lifecycle", "sha": "b" * 40,
                                        "repo": {"id": 999, "full_name": "other/ClashCookies"}}),
            ("pull_request", "base", {"ref": "dev", "sha": "a" * 40,
                                        "repo": {"full_name": reuse.REPOSITORY}}),
        ):
            with self.subTest(target=target, key=key):
                value_fixture = self.fixture()
                value_fixture[target][key] = value
                self.assertFalse(reuse.admit_lifecycle_reuse(**value_fixture)["reuse"])

    def test_rejects_missing_partial_failed_replayed_or_wrong_attempt_jobs(self):
        for mutation in ("missing", "partial", "failed", "replayed"):
            with self.subTest(mutation=mutation):
                value = self.fixture()
                lifecycle = next(job for job in value["jobs"] if job["name"] == "Public lifecycle integration")
                if mutation == "missing":
                    value["jobs"].remove(lifecycle)
                elif mutation == "partial":
                    value["jobs"].remove(next(job for job in value["jobs"] if job["name"].endswith("(partial-history-repair)")))
                elif mutation == "failed":
                    lifecycle["conclusion"] = "failure"
                else:
                    lifecycle["run_attempt"] = 2
                self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

    def test_rejects_missing_marker_ambiguous_jobs_stale_and_replayed_evidence(self):
        value = self.fixture()
        build = next(job for job in value["jobs"] if job["name"] == "Build SHA-bound runtime artifact")
        build["steps"] = []
        self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

        value = self.fixture()
        value["jobs"].append(copy.deepcopy(value["jobs"][0]))
        self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

        value = self.fixture()
        value["now"] += timedelta(days=8)
        self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

        value = self.fixture()
        value["run"]["run_attempt"] = 2
        self.assertFalse(reuse.admit_lifecycle_reuse(**value)["reuse"])

    def test_provider_lookup_requires_one_exact_workflow_run_and_fails_closed(self):
        value = self.fixture()
        pr = value.pop("pull_request")
        run = value.pop("run")
        jobs = value.pop("jobs")
        for job in jobs:
            job["head_sha"] = run["head_sha"]
        value.pop("reconstructed_tree")
        git_values = {
            ("rev-parse", f"{value['resulting_sha']}^{{tree}}"): value["resulting_tree"],
            ("log", "-1", "--format=%P", value["resulting_sha"]): " ".join(value["resulting_parents"]),
            ("show", "-s", "--format=%B", value["resulting_sha"]): "Merge pull request #2816 from tonykslee/feature/runtime-lifecycle\n",
            ("log", "-1", "--format=%P", run["tested_sha"]): " ".join(run["tested_parents"]),
            ("rev-parse", f"{run['tested_sha']}^{{tree}}"): run["tested_tree"],
        }
        responses = {
            "https://api.github.com/repos/tonykslee/ClashCookies/pulls/2816": pr,
        }

        def request(url, _token):
            if url in responses:
                return responses[url]
            if "/actions/workflows/runtime-artifact.yml/runs?" in url:
                return {"total_count": 1, "workflow_runs": [run]}
            raise AssertionError(f"unexpected provider URL: {url}")

        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=request), \
                mock.patch.object(reuse, "_jobs_for_run", return_value=jobs), \
                mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=value["resulting_tree"]):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertTrue(decision["reuse"], decision["reason"])

        # The PR API base.sha may move after merge; the marker is bound to the
        # immutable dev merge parent instead of that mutable branch snapshot.
        pr["base"]["sha"] = "8" * 40
        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=request), \
                mock.patch.object(reuse, "_jobs_for_run", return_value=jobs), \
                mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=value["resulting_tree"]):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertTrue(decision["reuse"], decision["reason"])

        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=lambda url, _token:
                                  {"total_count": 2, "workflow_runs": [run, run]} if "workflows/" in url else pr), \
                mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=value["resulting_tree"]):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertFalse(decision["reuse"])

        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=OSError("provider unavailable")):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertFalse(decision["reuse"])

    def test_workflow_aggregate_accepts_only_verified_dev_or_promotion_matrix_skip(self):
        root = Path(__file__).resolve().parents[1]
        workflow = (root / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
        start = workflow.index("      - name: Require every validation group to succeed")
        run_start = workflow.index("        run: |", start) + len("        run: |\n")
        lines = []
        for line in workflow[run_start:].splitlines():
            if line.startswith("  publish-production-candidate-handoff:"):
                break
            if line.startswith("          "):
                lines.append(line[10:])
            elif not line.strip():
                lines.append("")
            else:
                break
        aggregate = "\n".join(lines)
        base = {
            "BUILD_RESULT": "success",
            "ATTEST_RESULT": "success",
            "VALIDATION_RUN_FULL": "true",
            "CLASSIFICATION": "high-risk",
            "PROFILE": "full-push",
            "INTEGRATION_PROFILE": "full",
            "ARTIFACT_INTEGRITY_RESULT": "success",
            "PUBLIC_LIFECYCLE_RESULT": "skipped",
            "SSH_DELIVERY_RESULT": "success",
            "COORDINATOR_RESULT": "success",
            "EVENT_NAME": "push",
            "REF_NAME": "dev",
            "LIFECYCLE_REUSE": "true",
        }
        for overrides, expected_success in (
            ({}, True),
            ({"LIFECYCLE_REUSE": "false"}, False),
            ({"REF_NAME": "main"}, False),
            ({"ARTIFACT_INTEGRITY_RESULT": "failure"}, False),
        ):
            environment = os.environ.copy()
            environment.update({**base, **overrides})
            result = subprocess.run(["bash", "-euo", "pipefail", "-c", aggregate], cwd=root,
                                    env=environment, text=True, capture_output=True)
            self.assertEqual(result.returncode == 0, expected_success, result.stdout + result.stderr)

        promotion = {**base, "EVENT_NAME": "pull_request", "REF_NAME": "2825/merge",
                     "PR_BASE_REF": "main", "LIFECYCLE_REUSE": "true",
                     "PROFILE": "high-risk-or-unknown", "CLASSIFICATION": "high-risk",
                     "PUBLIC_LIFECYCLE_RESULT": "skipped"}
        environment = os.environ.copy()
        environment.update(promotion)
        result = subprocess.run(["bash", "-euo", "pipefail", "-c", aggregate], cwd=root,
                                env=environment, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for overrides in ({"SSH_DELIVERY_RESULT": "failure"}, {"COORDINATOR_RESULT": "skipped"},
                          {"ARTIFACT_INTEGRITY_RESULT": "failure"}):
            environment = os.environ.copy()
            environment.update({**promotion, **overrides})
            result = subprocess.run(["bash", "-euo", "pipefail", "-c", aggregate], cwd=root,
                                    env=environment, text=True, capture_output=True)
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

        public_job = workflow[workflow.index("  public-lifecycle-integration:"):]
        self.assertIn("needs.attest-runtime-artifact.outputs.reuse_lifecycle == 'true'", public_job)
        self.assertIn("needs.build-runtime-artifact.outputs.reuse_lifecycle", workflow)


if __name__ == "__main__":
    unittest.main()
