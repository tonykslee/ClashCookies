import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

from scripts.ci_validation import requires_deployment_lifecycle_integration, verification_profile

ROOT = Path(__file__).resolve().parents[1]


def selected(rules, variables):
    for rule in rules:
        if "if" not in rule:
            return rule.get("when") != "never"
        expression = rule["if"]
        # This test evaluates only the equality and boolean grammar used by this file.
        tokens = re.findall(r'\$[A-Z_]+|"[a-z_]+"|==|&&|\|\||[()]', expression)
        if "".join(tokens) != expression.replace(" ", ""):
            raise AssertionError(f"Unexpected GitLab rule grammar: {expression}")
        operators = {"&&": "and", "||": "or"}
        operands = [
            repr(variables.get(token[1:], "")) if token.startswith("$") else operators.get(token, token)
            for token in tokens
        ]
        if eval(" ".join(operands), {"__builtins__": {}}, {}):
            return rule.get("when") != "never"
    return False


class GitLabTriggerTests(unittest.TestCase):
    def test_actual_workflow_and_job_rules(self):
        config = yaml.safe_load((ROOT / ".gitlab-ci.yml").read_text())
        self.assertEqual(config["workflow"]["auto_cancel"]["on_new_commit"], "interruptible")
        self.assertIs(config[".verify"]["interruptible"], True)
        self.assertNotIn("allow_failure", config[".verify"])
        self.assertEqual(
            set(config) - {"workflow", "variables", "stages", ".verify", ".gitlab-lifecycle-group"},
            {
                "verify-review", "verify-protected",
                "gitlab-lifecycle-select", "gitlab-lifecycle-artifact",
                "gitlab-lifecycle-state-runtime", "gitlab-lifecycle-coordinator",
                "gitlab-lifecycle-migration-baseline", "gitlab-lifecycle-migration-rollback",
                "gitlab-lifecycle-migration-activation",
            },
        )
        for source, branch, target, origin, project, open_mrs, expected in (
            ("push", "feature", "", "", "", "", None),
            ("push", "feature", "", "", "", "1", None),
            ("merge_request_event", "", "dev", "feature", "123", "", "review"),
            ("merge_request_event", "", "main", "dev", "123", "", "review"),
            ("merge_request_event", "", "main", "dev", "456", "", None),
            ("merge_request_event", "", "main", "feature", "123", "", None),
            ("merge_request_event", "", "other", "feature", "123", "", None),
            ("push", "dev", "", "", "", "1", "protected"),
            ("push", "main", "", "", "", "", "protected"),
            ("schedule", "dev", "", "", "", "1", "protected"),
            ("schedule", "main", "", "", "", "", "protected"),
            ("schedule", "feature", "", "", "", "", None),
            ("push", "", "", "", "", "", None),
            ("web", "main", "", "", "", "", None),
            ("api", "feature", "", "", "", "", None),
        ):
            with self.subTest(source=source, branch=branch, target=target, origin=origin, open_mrs=open_mrs):
                variables = dict(
                    CI_PIPELINE_SOURCE=source,
                    CI_COMMIT_BRANCH=branch,
                    CI_MERGE_REQUEST_TARGET_BRANCH_NAME=target,
                    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME=origin,
                    CI_MERGE_REQUEST_SOURCE_PROJECT_ID=project,
                    CI_PROJECT_ID="123",
                    CI_OPEN_MERGE_REQUESTS=open_mrs,
                )
                jobs = [
                    job for job in ("review", "protected")
                    if selected(config["workflow"]["rules"], variables)
                    and selected(config[f"verify-{job}"]["rules"], variables)
                ]
                self.assertEqual(jobs, [expected] if expected else [])

    def test_lifecycle_segments_reuse_one_exact_head_artifact_and_are_independently_retryable(self):
        config = yaml.safe_load((ROOT / ".gitlab-ci.yml").read_text())
        self.assertEqual(config["stages"], ["standard", "lifecycle-artifact", "lifecycle"])
        selector = config["gitlab-lifecycle-select"]
        builder = config["gitlab-lifecycle-artifact"]
        self.assertEqual(selector["artifacts"]["reports"]["dotenv"], "lifecycle.env")
        self.assertEqual(builder["needs"][0], {"job": "gitlab-lifecycle-select", "artifacts": True})
        self.assertEqual(builder["needs"][1:], [
            {"job": "verify-review", "artifacts": False, "optional": True},
            {"job": "verify-protected", "artifacts": False, "optional": True},
        ])
        self.assertEqual(builder["artifacts"]["expire_in"], "2 days")
        groups = (
            "gitlab-lifecycle-state-runtime", "gitlab-lifecycle-coordinator",
            "gitlab-lifecycle-migration-baseline", "gitlab-lifecycle-migration-rollback",
            "gitlab-lifecycle-migration-activation",
        )
        def resolved_job(name):
            job = config[name]
            parents = job.get("extends", [])
            if isinstance(parents, str):
                parents = [parents]
            inherited = {}
            for parent in parents:
                inherited.update(config[parent])
            return {**inherited, **job}

        for name in groups:
            job = resolved_job(name)
            self.assertEqual(job["stage"], "lifecycle")
            self.assertEqual(job["timeout"], "40m")
            self.assertEqual(job["needs"], [{"job": "gitlab-lifecycle-artifact", "artifacts": True}])
            self.assertNotIn("allow_failure", job)
        mr_variables = {
            "CI_PIPELINE_SOURCE": "merge_request_event",
            "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "dev",
        }
        self.assertTrue(selected(config["verify-review"]["rules"], mr_variables))
        for name in (
            "gitlab-lifecycle-select", "gitlab-lifecycle-artifact", *groups,
        ):
            self.assertTrue(selected(resolved_job(name)["rules"], mr_variables), name)
        api_variables = {
            "CI_PIPELINE_SOURCE": "api",
            "CI_COMMIT_BRANCH": "feature/phase-4a-deployment-lifecycle",
        }
        self.assertFalse(selected(config["workflow"]["rules"], api_variables))
        self.assertFalse(selected(config["verify-review"]["rules"], api_variables))
        self.assertNotIn("CC_DEPLOYMENT_LIFECYCLE_ONLY", (ROOT / ".gitlab-ci.yml").read_text())
        artifact_script = (ROOT / "scripts/gitlab-lifecycle-artifact.sh").read_text()
        lifecycle_script = (ROOT / "scripts/verify-deployment-lifecycle.sh").read_text()
        self.assertIn('test "$(git rev-parse HEAD)" = "$head_sha"', artifact_script)
        self.assertIn('--expected-sha "$head_sha"', artifact_script)
        self.assertIn('CC_LIFECYCLE_ARTIFACT_ROOT', lifecycle_script)
        self.assertIn('run_required tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback', lifecycle_script)


class GitLabRepositoryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-qb", "dev")
        self.git("config", "user.name", "CI regression")
        self.git("config", "user.email", "ci@example.invalid")
        self.base = self.commit("README.md")
        # Advertise the target as a normal remote branch even while HEAD is on a feature.
        self.git("remote", "add", "origin", ".")
        self.git("switch", "-qc", "feature")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def commit(self, path):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("fixture\n", encoding="utf-8")
        self.git("add", "--", path)
        self.git("commit", "-qm", path)
        return self.git("rev-parse", "HEAD")

    def commit_paths(self, *paths):
        for index, path in enumerate(paths):
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(f"mixed fixture {index}\n", encoding="utf-8")
            self.git("add", "--", path)
        self.git("commit", "-qm", "mixed fixture")
        return self.git("rev-parse", "HEAD")

    def test_profiles(self):
        docs = self.commit("docs/Unicode é.md")
        self.assertEqual(verification_profile(self.root, "feature", self.base, docs), "docs")
        ci_plan = self.commit("docs/ci-cd-plan.md")
        self.assertEqual(verification_profile(self.root, "feature", docs, ci_plan), "full")
        self.assertTrue(requires_deployment_lifecycle_integration(self.root, docs, ci_plan))
        executable_docs = self.commit("docs/ticket-shortcuts-and-search.md")
        self.assertEqual(verification_profile(self.root, "feature", ci_plan, executable_docs), "application")
        app = self.commit("src/commands/normal.ts")
        self.assertEqual(verification_profile(self.root, "integration", executable_docs, app), "application")
        deployment = self.commit("tests/fixtures/deploy-prod-readiness-harness.sh")
        self.assertEqual(verification_profile(self.root, "feature", app, deployment), "deployment")
        database = self.commit_paths("tests/fixtures/deploy-prod-readiness-harness.sh", "tests/test_migration_compatibility.py")
        self.assertEqual(verification_profile(self.root, "feature", deployment, database), "full")
        observability = self.commit("ops/observability/acceptance.md")
        self.assertEqual(verification_profile(self.root, "feature", database, observability), "full")
        mixed = self.commit_paths("ops/observability/acceptance.md", "src/commands/another.ts")
        self.assertEqual(verification_profile(self.root, "feature", observability, mixed), "full")
        lock = self.commit("yarn.lock")
        self.assertEqual(verification_profile(self.root, "feature", mixed, lock), "full")
        self.assertEqual(verification_profile(self.root, "feature", "0" * 40, app), "full")
        self.assertEqual(verification_profile(self.root, "feature", app, app), "full")
        self.assertEqual(verification_profile(self.root, "feature", lock, app), "full")
        for context in ("promotion", "release", "scheduled"):
            self.assertEqual(verification_profile(self.root, context, self.base, docs), "full")

    @unittest.skipUnless(shutil.which("bash"), "requires Bash")
    def test_required_failure_and_target_movement_block_mr(self):
        head = self.commit("docs/change.md")
        stub = self.root / "scripts" / "verify-ci.sh"
        stub.parent.mkdir()
        (stub.parent / "gitlab-verify.sh").write_bytes((ROOT / "scripts/gitlab-verify.sh").read_bytes())
        env = dict(
            os.environ, CI_PIPELINE_SOURCE="merge_request_event", CI_COMMIT_SHA=head,
            CI_MERGE_REQUEST_TARGET_BRANCH_NAME="dev", CI_PROJECT_ID="123",
            CI_MERGE_REQUEST_PROJECT_ID="123", CI_MERGE_REQUEST_EVENT_TYPE="detached",
        )
        command = ["bash", "scripts/gitlab-verify.sh"]
        for body, code in (("exit 0", 0), ("exit 7", 7), ("git update-ref refs/heads/dev HEAD", 1)):
            with self.subTest(body=body):
                stub.write_bytes((body + "\n").encode())
                result = subprocess.run(command, cwd=self.root, env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, code, result.stderr)

        wrong_project = subprocess.run(
            command, cwd=self.root, env=dict(env, CI_MERGE_REQUEST_PROJECT_ID="456"),
            capture_output=True, text=True,
        )
        self.assertEqual(wrong_project.returncode, 1)
        self.assertNotIn("From", wrong_project.stderr)

        self.git("switch", "-q", "dev")
        self.commit("docs/new-target.md")
        self.git("switch", "-q", "feature")
        result = subprocess.run(command, cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Target advanced", result.stderr)


if __name__ == "__main__":
    unittest.main()
