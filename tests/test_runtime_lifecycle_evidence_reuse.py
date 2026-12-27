from __future__ import annotations

import copy
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from scripts import runtime_artifact_profile, runtime_lifecycle_evidence_reuse as reuse


def workflow_aggregate_script() -> tuple[str, str]:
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
    return workflow, "\n".join(lines)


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

    def test_promotion_profile_reproduces_exact_full_dev_push_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.run(["git", *args], cwd=root, check=True,
                                      capture_output=True, text=True).stdout.strip()

            def commit(path, content, message):
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                git("add", path)
                git("commit", "-qm", message)
                return git("rev-parse", "HEAD")

            git("init", "-q", "--initial-branch=main")
            git("config", "user.email", "ci-test@example.invalid")
            git("config", "user.name", "CI test")
            main = commit("README.md", "base\n", "main base")
            git("update-ref", "refs/remotes/origin/main", main)
            git("checkout", "-qb", "dev")
            commit("prisma/schema.prisma", "// schema change\n", "high risk dev change")
            dev_head = git("rev-parse", "HEAD")
            git("checkout", "-q", "main")
            git("merge", "-q", "--no-ff", "-m", "promotion test merge", "dev")
            merge = git("rev-parse", "HEAD")
            repository = reuse.REPOSITORY

            promotion = runtime_artifact_profile.classify(
                root=root, base=main, head=merge, event="pull_request", ref_name="2821/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository=repository, repository=repository,
            )
            dev_push = runtime_artifact_profile.classify(
                root=root, base=main, head=dev_head, event="push", ref_name="dev",
                pr_base_ref="", pr_head_sha="", repository=repository,
            )
            self.assertTrue(promotion["runFull"])
            self.assertEqual(promotion["classification"], "high-risk")
            self.assertEqual(promotion["profile"], "high-risk-or-unknown")
            self.assertEqual(promotion["integrationProfile"], "full")
            self.assertEqual(promotion["validationBaseSha"], main)
            self.assertEqual(promotion["treeSha"], dev_push["treeSha"])
            self.assertEqual(promotion["evidenceSha"], dev_push["evidenceSha"])

            fork = runtime_artifact_profile.classify(
                root=root, base=main, head=merge, event="pull_request", ref_name="2821/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository="fork/ClashCookies", repository=repository,
            )
            self.assertTrue(fork["runFull"])
            self.assertNotIn("evidenceSha", fork)

            git("checkout", "--detach", merge)
            (root / "README.md").write_text("not the dev tree\n", encoding="utf-8")
            git("add", "README.md")
            git("commit", "--amend", "-qm", "mismatched test merge tree")
            changed_tree_merge = git("rev-parse", "HEAD")
            mismatched_tree = runtime_artifact_profile.classify(
                root=root, base=main, head=changed_tree_merge, event="pull_request", ref_name="2821/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository=repository, repository=repository,
            )
            self.assertTrue(mismatched_tree["runFull"])
            self.assertNotIn("evidenceSha", mismatched_tree)

            bad_base = runtime_artifact_profile.classify(
                root=root, base="9" * 40, head=merge, event="pull_request", ref_name="2821/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository=repository, repository=repository,
            )
            self.assertTrue(bad_base["runFull"])
            self.assertNotIn("evidenceSha", bad_base)

            git("checkout", "-q", "main")
            moved_main = commit("README.md", "moved\n", "main moved")
            git("update-ref", "refs/remotes/origin/main", moved_main)
            moved = runtime_artifact_profile.classify(
                root=root, base=main, head=merge, event="pull_request", ref_name="2821/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository=repository, repository=repository,
            )
            self.assertTrue(moved["runFull"])
            self.assertNotIn("evidenceSha", moved)
            self.assertNotIn("validationBaseSha", moved)

    def test_promotion_classification_and_verified_reuse_pass_exact_aggregate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.run(["git", *args], cwd=root, check=True,
                                      capture_output=True, text=True).stdout.strip()

            def commit(path, content, message):
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                git("add", path)
                git("commit", "-qm", message)
                return git("rev-parse", "HEAD")

            git("init", "-q", "--initial-branch=main")
            git("config", "user.email", "ci-test@example.invalid")
            git("config", "user.name", "CI test")
            (root / reuse.WORKFLOW_PATH).parent.mkdir(parents=True)
            commit("README.md", "base\n", "main base")
            commit(reuse.WORKFLOW_PATH, "name: runtime test workflow\n", "workflow input")
            main_base = git("rev-parse", "HEAD")
            git("update-ref", "refs/remotes/origin/main", main_base)
            git("checkout", "-qb", "dev")
            git("checkout", "-qb", "feature/high-risk")
            commit("prisma/schema.prisma", "// schema change\n", "high-risk schema change")
            git("checkout", "-q", "dev")
            git("merge", "-q", "--no-ff", "-m", "dev merge", "feature/high-risk")
            dev_head = git("rev-parse", "HEAD")
            dev_parents = git("rev-list", "--parents", "-n", "1", dev_head).split()[1:]
            git("checkout", "-q", "main")
            git("merge", "-q", "--no-ff", "-m", "promotion test merge", "dev")
            test_merge = git("rev-parse", "HEAD")
            promotion = runtime_artifact_profile.classify(
                root=root, base=main_base, head=test_merge, event="pull_request", ref_name="2829/merge",
                pr_base_ref="main", pr_head_sha=dev_head, pr_head_ref="dev",
                pr_head_repository=reuse.REPOSITORY, repository=reuse.REPOSITORY,
            )
            self.assertEqual(promotion["classification"], "high-risk")
            self.assertEqual(promotion["profile"], "high-risk-or-unknown")
            self.assertEqual(promotion["integrationProfile"], "full")
            self.assertTrue(promotion["runFull"])

            value = self.promotion_fixture()
            workflow_blob = git("rev-parse", f"{dev_head}:{reuse.WORKFLOW_PATH}")
            value.update(
                main_base_sha=main_base, dev_head_sha=dev_head, test_merge_sha=test_merge,
                tested_tree=promotion["treeSha"], workflow_blob=workflow_blob,
                fingerprint=promotion["evidenceSha"],
            )
            value["pull_request"]["base"]["sha"] = main_base
            value["pull_request"]["head"]["sha"] = dev_head
            value["pull_request"]["head"]["ref"] = "dev"
            marker = reuse.push_evidence_step_name(
                tested_sha=dev_head, tree_sha=promotion["treeSha"], parents=dev_parents,
                validation_base_sha=main_base, fingerprint=promotion["evidenceSha"],
                integration_profile="full", workflow_blob=workflow_blob,
            )
            value["run"]["head_sha"] = dev_head
            build_job = next(job for job in value["jobs"]
                             if job["name"] == "Build SHA-bound runtime artifact")
            build_job["steps"] = [{"name": marker, "conclusion": "success"}]
            with mock.patch.object(reuse, "_git", side_effect=lambda *args: git(*args)), \
                    mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=promotion["treeSha"]):
                verified = reuse.admit_promotion_reuse(**value)
            self.assertTrue(verified["reuse"], verified["reason"])

            _workflow, aggregate = workflow_aggregate_script()
            common = {
                "BUILD_RESULT": "success", "ATTEST_RESULT": "success",
                "VALIDATION_RUN_FULL": str(promotion["runFull"]).lower(),
                "CLASSIFICATION": promotion["classification"], "PROFILE": promotion["profile"],
                "INTEGRATION_PROFILE": promotion["integrationProfile"],
                "ARTIFACT_INTEGRITY_RESULT": "success", "SSH_DELIVERY_RESULT": "success",
                "COORDINATOR_RESULT": "success", "EVENT_NAME": "pull_request",
                "REF_NAME": "2829/merge", "PR_BASE_REF": "main",
            }
            cases = (
                ("false", "success", True),       # full fallback executed every group
                ("true", "skipped", True),        # verified lifecycle matrix reused
                ("false", "skipped", False),      # cannot omit lifecycle without evidence
                ("true", "failure", False),       # reuse cannot hide a failed group
                ("true", "skipped", False, {"SSH_DELIVERY_RESULT": "skipped"}),
                ("true", "skipped", False, {"COORDINATOR_RESULT": "failure"}),
                ("true", "skipped", False, {"ATTEST_RESULT": "failure"}),
            )
            for case in cases:
                reuse_enabled, lifecycle_result, expected, *extra = case
                environment = os.environ.copy()
                environment.update({**common, "LIFECYCLE_REUSE": reuse_enabled,
                                    "PUBLIC_LIFECYCLE_RESULT": lifecycle_result,
                                    **(extra[0] if extra else {})})
                result = subprocess.run(["bash", "-euo", "pipefail", "-c", aggregate], cwd=root,
                                        env=environment, text=True, capture_output=True)
                self.assertEqual(result.returncode == 0, expected, result.stdout + result.stderr)


    def test_runtime_normalizes_only_verified_static_website_pr_profile(self):
        safe_static = {
            "classification": "static-website", "profile": "static-website-pr",
            "prIntegrationProfile": "static-website-pr", "staticSiteProfile": "weights",
            "integrationProfile": "full", "runFull": False,
            "validationBaseSha": "a" * 40, "evidenceSha": "1" * 64,
            "changedFiles": ["ops/weights/lab.css"], "reasons": [],
        }
        with mock.patch.object(runtime_artifact_profile.ci_validation, "classify_changes", return_value=safe_static):
            normalized = runtime_artifact_profile.classify(
                root=Path("."), base="a" * 40, head="b" * 40, event="pull_request", ref_name="1/merge",
                pr_base_ref="dev", pr_head_sha="c" * 40, pr_head_ref="feature/weights",
                pr_head_repository=reuse.REPOSITORY, repository=reuse.REPOSITORY,
            )
        self.assertEqual(normalized["classification"], "ordinary")
        self.assertEqual(normalized["profile"], "ordinary-application")
        self.assertEqual(normalized["integrationProfile"], "ordinary-smoke")
        self.assertTrue(normalized["runFull"])
        self.assertNotIn("evidenceSha", normalized)
        combined_static = {**safe_static, "staticSiteProfile": "legal-pages,weights"}
        with mock.patch.object(runtime_artifact_profile.ci_validation, "classify_changes", return_value=combined_static):
            combined = runtime_artifact_profile.classify(
                root=Path("."), base="a" * 40, head="b" * 40, event="pull_request", ref_name="1/merge",
                pr_base_ref="dev", pr_head_sha="c" * 40, pr_head_ref="feature/sites",
                pr_head_repository=reuse.REPOSITORY, repository=reuse.REPOSITORY,
            )
        self.assertEqual(combined["integrationProfile"], "ordinary-smoke")
        self.assertTrue(combined["runFull"])

        unsafe_static = {**safe_static, "staticSiteProfile": "unknown", "prIntegrationProfile": "full"}
        with mock.patch.object(runtime_artifact_profile.ci_validation, "classify_changes", return_value=unsafe_static):
            fallback = runtime_artifact_profile.classify(
                root=Path("."), base="a" * 40, head="b" * 40, event="pull_request", ref_name="1/merge",
                pr_base_ref="dev", pr_head_sha="c" * 40, pr_head_ref="feature/weights",
                pr_head_repository=reuse.REPOSITORY, repository=reuse.REPOSITORY,
            )
        self.assertEqual(fallback["classification"], "high-risk")
        self.assertEqual(fallback["integrationProfile"], "full")
        self.assertTrue(fallback["runFull"])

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
        # The pushed dev merge's first parent is its prior dev tip, while its
        # validation base is the main SHA from which the promotion is made.
        # They are different commit identities in real dev -> main promotion.
        dev_parent = "8" * 40
        marker = reuse.push_evidence_step_name(
            tested_sha=dev, tree_sha=tree, parents=[dev_parent, "c" * 40], validation_base_sha=base,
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
            ("log", "-1", "--format=%P", "b" * 40): f"{'8'*40} {'c'*40}",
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
        synthetic_merge_sha = "d5c609617b056989ec24be595f36b6cac1d01961"
        run["tested_sha"] = synthetic_merge_sha
        build = next(job for job in jobs if job["name"] == "Build SHA-bound runtime artifact")
        build["steps"] = [{
            "name": reuse.evidence_step_name(
                pr_number=pr["number"], merge_base_sha=value["merge_base_sha"],
                validation_base_sha=value["validation_base_sha"], head_sha=value["head_sha"],
                tested_sha=synthetic_merge_sha, tree_sha=value["tested_tree"],
                fingerprint=value["fingerprint"], integration_profile=value["integration_profile"],
                workflow_blob=value["workflow_blob"],
            ),
            "conclusion": "success",
        }]
        value.pop("reconstructed_tree")
        git_values = {
            ("rev-parse", f"{value['resulting_sha']}^{{tree}}"): value["resulting_tree"],
            ("log", "-1", "--format=%P", value["resulting_sha"]): " ".join(value["resulting_parents"]),
            ("show", "-s", "--format=%B", value["resulting_sha"]): "Merge pull request #2816 from tonykslee/feature/runtime-lifecycle\n",
        }
        commit_url = f"https://api.github.com/repos/{reuse.REPOSITORY}/git/commits/{synthetic_merge_sha}"
        responses = {
            "https://api.github.com/repos/tonykslee/ClashCookies/pulls/2816": pr,
            commit_url: {"sha": synthetic_merge_sha, "tree": {"sha": value["tested_tree"]},
                         "parents": [{"sha": value["merge_base_sha"]}, {"sha": value["head_sha"]}]},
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

        # The exact synthetic merge object is intentionally absent locally. Its
        # immutable provider commit metadata must bind the same two parents/tree.
        self.assertNotIn(("rev-parse", f"{synthetic_merge_sha}^{{tree}}"), git_values)
        responses[commit_url] = {"sha": synthetic_merge_sha, "tree": {"sha": "9" * 40},
                                 "parents": [{"sha": value["merge_base_sha"]}, {"sha": value["head_sha"]}]}
        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=request), \
                mock.patch.object(reuse, "_jobs_for_run", return_value=jobs), \
                mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=value["resulting_tree"]):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertFalse(decision["reuse"])
        responses[commit_url] = {"sha": synthetic_merge_sha, "tree": {"sha": value["tested_tree"]},
                                 "parents": [{"sha": value["merge_base_sha"]}, {"sha": "9" * 40}]}
        with mock.patch.object(reuse, "_git", side_effect=lambda *args: git_values[args]), \
                mock.patch.object(reuse, "_request", side_effect=request), \
                mock.patch.object(reuse, "_jobs_for_run", return_value=jobs), \
                mock.patch.object(reuse, "_reconstruct_pr_tree", return_value=value["resulting_tree"]):
            decision = reuse.find_lifecycle_reuse(**value, token="fixture-token")
        self.assertFalse(decision["reuse"])
        responses[commit_url] = {"sha": synthetic_merge_sha, "tree": {"sha": value["tested_tree"]},
                                 "parents": [{"sha": value["merge_base_sha"]}, {"sha": value["head_sha"]}]}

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
        self.assertIn(r"\(.reuse)", workflow)
        self.assertNotIn(r"\\(.reuse)", workflow)
        build_job = workflow[workflow.index("  build-runtime-artifact:"):workflow.index("  attest-runtime-artifact:")]
        self.assertIn('--pr-head-ref "$RUNTIME_ARTIFACT_PR_HEAD_REF"', build_job)
        self.assertIn('--pr-head-repository "$PR_HEAD_REPOSITORY"', build_job)


if __name__ == "__main__":
    unittest.main()
