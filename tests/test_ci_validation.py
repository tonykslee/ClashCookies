import json
from datetime import datetime
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import ci_validation, runtime_artifact_profile, runtime_artifact_provenance
from scripts import ci_tested_tree_admission


ROOT = Path(__file__).resolve().parents[1]
PR_2301_PATHS = ("ops/backup/README.md", "scripts/backup-freshness-monitor.js", "tests/backup-freshness-monitor.test.ts")
ISOLATED_PATHS = (
    "ops/backup/README.md",
    "scripts/backup-freshness-monitor.js",
    "src/scripts/diagnoseNativeHeatMapRef.ts",
    "src/scripts/importHistoricalWars.ts",
    "src/scripts/recoverUnarchivedWars.ts",
    "tests/helpers/fakeRetainedObservationDb.ts",
)
DEV_PR_CONDITION = "github.event_name == 'pull_request' && github.base_ref == 'dev'"
PARALLEL_STEP = "Lint, test and build in parallel"
DOCKER_TEST = "tests/deploy-prod-docker.integration.test.ts"
READINESS_TEST = "tests/deploy-prod-readiness.test.ts"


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


def ci_jobs():
    """Job id -> (display name, {step name: step text}) parsed from ci.yml."""
    text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    body = text[text.index("\njobs:\n") + len("\njobs:\n"):]
    parts = re.split(r"(?m)^  ([\w-]+):\n", body)
    jobs = {}
    for job_id, block in zip(parts[1::2], parts[2::2]):
        name = re.search(r"(?m)^    name: (.+)$", block)
        steps = {}
        for step in re.split(r"(?m)^      - ", block)[1:]:
            match = re.match(r"name: (.+)", step)
            if match:
                steps[match.group(1).strip()] = step
        jobs[job_id] = (name.group(1).strip() if name else job_id, steps)
    return jobs


def run_parallel_step(integration_profile, failing="", *, ordinary_pr=False, selector_scope="missing"):
    """Execute the real workflow script with stand-ins for the slow tools."""
    step = ci_jobs()["checks"][1][PARALLEL_STEP]
    lines = step[step.index("        run: |\n") + len("        run: |\n"):].splitlines()
    script = "\n".join(line[10:] for line in lines if line.startswith("          ") or not line.strip())
    with tempfile.TemporaryDirectory() as directory:
        stubs = f'''
export INTEGRATION_PROFILE="{integration_profile}"
export EVENT_NAME="{'pull_request' if ordinary_pr else 'push'}" PROFILE="{'ordinary-application' if ordinary_pr else 'full'}" PR_BASE_REF="{'dev' if ordinary_pr else ''}" PR_BASE_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" TREE_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" GITHUB_SHA="cccccccccccccccccccccccccccccccccccccccc"
export RUNNER_TEMP="$(mktemp -d)"
export GITHUB_OUTPUT="$RUNNER_TEMP/output"
trap 'rm -rf "$RUNNER_TEMP"' EXIT
record() {{ echo "RAN $1"; if [[ "{failing}" == "$1" ]]; then return 7; fi; }}
npx() {{ record generate; }}
npm() {{
  if [[ "$*" == "run lint" ]]; then record lint; else echo "EXCLUDE=$CI_VITEST_EXCLUDE"; record vitest; fi
}}
node() {{
  if [[ "$*" == scripts/related-tests.cjs* ]]; then
    if [[ "{selector_scope}" == affected ]]; then echo "unit_test_scope=affected" >> "$GITHUB_OUTPUT"; fi
    if [[ "{selector_scope}" == invalid ]]; then echo "unit_test_scope=unknown" >> "$GITHUB_OUTPUT"; fi
    record selector
  else echo "HEAP=${{CI_TSC_MAX_OLD_SPACE_MB:-}}"; record build; fi
}}
python() {{ record "${{!#}}"; }}
'''
        result = subprocess.run(["bash", "-c", stubs + script + '\necho "OUTPUT:"; cat "$GITHUB_OUTPUT"'], cwd=directory, text=True, capture_output=True)
    return result.returncode, result.stdout + result.stderr


SERVER_ID = "cc-disposable-" + "0123456789abcdef" * 2


def run_postgres_entry_point(identity, *, server_id=SERVER_ID, server="postgresql://postgres@127.0.0.1:5432", query_fails=False):
    """Run the real entry point against a synthetic server. Returns (exit code, output, client calls)."""
    with tempfile.TemporaryDirectory() as directory:
        log = Path(directory) / "calls.log"
        reply = "return 2" if query_fails else "echo '" + identity + "'"
        stubs = f'''
psql() {{ echo "psql ${{PGOPTIONS:-}} ${{*//$'\\n'/ }}" >> "{log.as_posix()}"; {reply}; }}
createdb() {{ echo "createdb $*" >> "{log.as_posix()}"; return 9; }}
source scripts/verify-postgres-suites.sh
'''
        environment = os.environ.copy()
        environment.update(CC_POSTGRES_SUITES_SERVER_URL=server, CC_POSTGRES_SUITES_SERVER_ID=server_id)
        result = subprocess.run(["bash", "-c", stubs], cwd=ROOT, env=environment, text=True, capture_output=True)
        calls = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
    return result.returncode, result.stdout + result.stderr, calls


def run_scenario_selection(profile, answer="false"):
    """Run the real selection step with a stand-in for the dependency selector."""
    step = ci_jobs()["checks"][1]["Select PostgreSQL scenarios"]
    lines = step[step.index("        run: |\n") + len("        run: |\n"):].splitlines()
    script = "\n".join(line[10:] for line in lines if line.startswith("          ") or not line.strip())
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / "output"
        stubs = f'''
export INTEGRATION_PROFILE="{profile}" BASE_SHA=base GITHUB_SHA=head
export GITHUB_OUTPUT="{output.as_posix()}" GITHUB_STEP_SUMMARY="{(Path(directory) / "summary").as_posix()}"
node() {{ [[ "$*" == "scripts/ci-test-selection.cjs --postgres-scenarios base head" ]] || return 8; echo "{answer}"; }}
'''
        result = subprocess.run(["bash", "-c", stubs + script], cwd=ROOT, text=True, capture_output=True)
        written = output.read_text(encoding="utf-8").strip() if output.exists() else ""
    return result.returncode, written


def classify_process(changes, event, *, invalid_base=False, ref_name="main", pr_base_ref="dev"):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "README.md").write_text("base\n", encoding="utf-8")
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
            [sys.executable, "scripts/ci_validation.py", "classify", "--root", str(root), "--base", "0" * 40 if invalid_base else base, "--head", head, "--event", event, "--ref-name", ref_name, "--pr-base-ref", pr_base_ref],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=True,
        )
        return json.loads(result.stdout)


def classify_entries(entries, **context):
    context.setdefault("event", "pull_request")
    context.setdefault("pr_base_ref", "dev")
    context.setdefault("base", "a" * 40)
    context.setdefault("head", "b" * 40)
    context.setdefault("pr_head_sha", "c" * 40)

    def fake_git(_root, *arguments):
        if arguments[:3] == ("rev-list", "--parents", "-n"):
            return f"{'b' * 40} {'a' * 40} {'c' * 40}"
        return "tree"

    with mock.patch.object(ci_validation, "_changed_entries", lambda *_args: entries), mock.patch.object(ci_validation, "_git", fake_git):
        return ci_validation.classify_changes(root=Path("."), **context)


def git_repository(directory):
    root = Path(directory)

    def run(*args):
        return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()

    def commit(path, content):
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        run("add", ".")
        run("commit", "-m", path)
        return run("rev-parse", "HEAD")

    run("init", "--initial-branch=main")
    run("config", "user.email", "ci-test@example.invalid")
    run("config", "user.name", "CI test")
    return root, run, commit


class ClassificationTests(unittest.TestCase):
    def test_dev_pr_evidence_uses_cumulative_main_inputs_and_same_tree_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            run("checkout", "-b", "dev")
            risk = commit("prisma/schema.prisma", "// schema\n")
            run("checkout", "-b", "feature/ordinary", risk)
            pr_head = commit("src/helper/score.ts", "export const score = 1;\n")
            run("checkout", "--detach", risk)
            run("merge", "--no-ff", "-m", "PR test merge", "feature/ordinary")
            target = run("rev-parse", "HEAD")
            run("update-ref", "refs/remotes/origin/main", main)
            pr = ci_validation.classify_changes(
                root=root, base=risk, head=target, event="pull_request", pr_base_ref="dev", pr_head_sha=pr_head
            )
            push = ci_validation.classify_changes(
                root=root, base=risk, head=target, event="push", ref_name="dev"
            )
            self.assertEqual(pr["classification"], "ordinary")
            self.assertEqual(pr["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)
            self.assertEqual(pr["evidenceSha"], push["evidenceSha"])

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_dev_pr_without_main_context_has_no_reusable_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            base = commit("README.md", "base\n")
            head = commit("src/helper/score.ts", "export const score = 1;\n")
            value = ci_validation.classify_changes(
                root=root, base=base, head=head, event="pull_request", pr_base_ref="dev"
            )
            self.assertTrue(value["runFull"])
            self.assertNotIn("evidenceSha", value)

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_static_website_pr_uses_own_diff_while_pending_migration_stays_in_dev_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            run("checkout", "-b", "dev")
            base = commit("prisma/schema.prisma", "// pending migration input\n")
            run("checkout", "-b", "feature/website", base)
            pr_head = commit("ops/weights/lab.css", "/* website change */\n")
            run("checkout", "--detach", base)
            run("merge", "--no-ff", "-m", "PR test merge", "feature/website")
            tested = run("rev-parse", "HEAD")

            pr = ci_validation.classify_changes(
                root=root, base=base, head=tested, event="pull_request", pr_base_ref="dev", pr_head_sha=pr_head
            )
            push = ci_validation.classify_changes(root=root, base=base, head=tested, event="push", ref_name="dev")

            self.assertEqual(pr["classification"], "static-website")
            self.assertEqual(pr["staticSiteProfile"], "weights")
            self.assertFalse(pr["runFull"])
            self.assertEqual(pr["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)
            self.assertIn("evidenceSha", pr)  # cumulative evidence exists, but the static PR does not record it
            self.assertEqual(push["classification"], "high-risk")
            self.assertTrue(push["runFull"])
            self.assertEqual(pr["evidenceSha"], push["evidenceSha"])

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_runtime_profile_consumes_static_ci_classification_without_lifecycle_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            run("checkout", "-b", "dev")
            dev_base = commit("prisma/schema.prisma", "// pending migration\n")
            run("checkout", "-b", "feature/weights", dev_base)
            pr_head = commit("ops/weights/lab.css", "/* static website change */\n")
            run("checkout", "--detach", dev_base)
            run("merge", "--no-ff", "-m", "PR test merge", "feature/weights")
            tested = run("rev-parse", "HEAD")
            repository = "tonykslee/ClashCookies"
            arguments = {
                "root": root, "base": dev_base, "head": tested, "event": "pull_request",
                "ref_name": "2822/merge", "pr_base_ref": "dev", "pr_head_sha": pr_head,
                "pr_head_ref": "feature/weights", "pr_head_repository": repository,
                "repository": repository,
            }

            standard = ci_validation.classify_changes(
                root=root, base=dev_base, head=tested, event="pull_request", pr_base_ref="dev",
                pr_head_sha=pr_head, pr_head_ref="feature/weights",
                pr_head_repository=repository, repository=repository,
            )
            runtime = runtime_artifact_profile.classify(**arguments)

            self.assertEqual(standard["classification"], "static-website")
            self.assertEqual(standard["staticSiteProfile"], "weights")
            self.assertFalse(standard["runFull"])
            self.assertEqual(runtime["classification"], "ordinary")
            self.assertEqual(runtime["integrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)
            self.assertTrue(runtime["runFull"])
            self.assertNotIn("evidenceSha", runtime)
            self.assertNotIn("validationBaseSha", runtime)

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_mixed_migration_and_website_pr_keeps_full_profile_and_runs_site_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            run("checkout", "-b", "dev")
            base = commit("src/helper/existing.ts", "export const existing = 1;\n")
            run("checkout", "-b", "feature/mixed", base)
            commit("prisma/schema.prisma", "// migration-sensitive change\n")
            pr_head = commit("ops/legal-pages/home.css", "/* website change */\n")
            run("checkout", "--detach", base)
            run("merge", "--no-ff", "-m", "PR test merge", "feature/mixed")
            tested = run("rev-parse", "HEAD")

            value = ci_validation.classify_changes(
                root=root, base=base, head=tested, event="pull_request", pr_base_ref="dev", pr_head_sha=pr_head
            )
            self.assertEqual(value["classification"], "high-risk")
            self.assertTrue(value["runFull"])
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)
            self.assertEqual(value["staticSiteProfile"], "legal-pages")

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_static_site_changes_with_unknown_or_structurally_uncertain_inputs_fail_closed(self):
        for extra_path in ("ops/weights/research-intake/app.py", "new/unknown/input.txt", ".github/workflows/ci.yml"):
            with self.subTest(path=extra_path):
                with tempfile.TemporaryDirectory() as directory:
                    root, run, commit = git_repository(directory)
                    main = commit("README.md", "base\n")
                    run("update-ref", "refs/remotes/origin/main", main)
                    run("checkout", "-b", "dev")
                    base = commit("src/helper/existing.ts", "export const existing = 1;\n")
                    run("checkout", "-b", "feature/unknown", base)
                    commit("ops/weights/lab.css", "/* website change */\n")
                    pr_head = commit(extra_path, "unknown\n")
                    run("checkout", "--detach", base)
                    run("merge", "--no-ff", "-m", "PR test merge", "feature/unknown")
                    tested = run("rev-parse", "HEAD")

                    mixed = ci_validation.classify_changes(
                        root=root, base=base, head=tested, event="pull_request", pr_base_ref="dev", pr_head_sha=pr_head
                    )
                    structurally_uncertain = ci_validation.classify_changes(
                        root=root, base=base, head=tested, event="pull_request", pr_base_ref="dev", pr_head_sha=base
                    )
                    self.assertEqual(mixed["classification"], "high-risk")
                    self.assertTrue(mixed["runFull"])
                    self.assertEqual(structurally_uncertain["classification"], "unknown")
                    self.assertTrue(structurally_uncertain["runFull"])
                    self.assertNotIn("evidenceSha", structurally_uncertain)

    def test_static_website_allowlist_excludes_routes_research_and_new_paths(self):
        safe = (
            "ops/legal-pages/account.css", "ops/legal-pages/fonts/anybody.woff2",
            "ops/legal-pages/home.js", "ops/weights/model.mjs", "ops/weights/model.test.mjs",
            "ops/weights/local-assets/public-package.mjs", "ops/weights/test_preview.py",
        )
        unsafe = (
            "ops/legal-pages/account.js", "ops/legal-pages/account.html",
            "ops/legal-pages/site-config.js", "ops/legal-pages/site.js",
            "ops/legal-pages/account-route.caddy.fragment", "ops/weights/weights-route.caddy.fragment",
            "ops/legal-pages/new-page.css",
            "ops/weights/research-app.mjs", "ops/weights/research-intake/app.py", "ops/weights/new-server.py",
            "ops/weights/new-view.mjs", "ops/weights/browser.test.mjs", "ops/weights/local-assets/stills.py",
            "ops/weights/assets/fankit/new-defense.webp",
        )
        for path in safe:
            self.assertIsNotNone(ci_validation._static_website(path), path)
        for path in unsafe:
            self.assertIsNone(ci_validation._static_website(path), path)
        for path in (
            "ops/legal-pages/account.js", "ops/legal-pages/account.html",
            "ops/legal-pages/site-config.js", "ops/legal-pages/site.js",
        ):
            with self.subTest(auth_or_public_config=path):
                value = classify_entries([("M", [path])])
                self.assertTrue(value["runFull"], path)
                self.assertNotEqual(value["classification"], "static-website", path)

    def test_static_website_deletion_and_rename_keep_full_validation(self):
        for entry in (
            ("D", ["ops/legal-pages/home.css"]),
            ("R100", ["ops/weights/lab.css", "ops/weights/new-lab.css"]),
        ):
            with self.subTest(entry=entry):
                value = classify_entries([entry])
                self.assertEqual(value["classification"], "high-risk")
                self.assertTrue(value["runFull"])
                self.assertEqual(value["staticSiteProfile"], "")


    def test_docs_classifier_differs_by_event_and_main_push_is_full(self):
        entries = [("M", ["docs/ci.md", "README.md"])]
        pr = classify_entries(entries)
        push = classify_entries(entries, event="push", ref_name="main")
        self.assertEqual(pr["classification"], "docs-only")
        self.assertFalse(pr["runFull"])
        self.assertEqual(pr["prIntegrationProfile"], ci_validation.DOCS_ONLY_PROFILE)
        self.assertTrue(push["runFull"])
        self.assertEqual(push["profile"], ci_validation.FULL_PUSH_PROFILE)
        self.assertEqual(push["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

    def test_ordinary_application_paths_use_smoke_integration(self):
        for path in (
            "src/commands/ClanHealth.ts",
            "src/services/TrackedMessageService.ts",
            "src/services/telemetry/ingest.ts",
            "src/listeners/interactionCreate.ts",
            "src/helper/clashTag.ts",
            "src/Commands.ts",
            "tests/warMailLifecycle.service.test.ts",
        ):
            value = classify_entries([("M", [path]), ("A", ["docs/commands.md"])])
            self.assertEqual(value["classification"], "ordinary", path)
            self.assertEqual(value["prIntegrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE, path)
            self.assertTrue(value["runFull"], path)

    def test_high_risk_and_unknown_paths_are_full(self):
        for path in (
            ".github/workflows/ci.yml",
            "scripts/ci_validation.py",
            "package.json",
            "package-lock.json",
            "yarn.lock",
            "Dockerfile",
            "tsconfig.json",
            "prisma/schema.prisma",
            "prisma/migrations/20261206_gate/migration.sql",
            "src/ClashCookies.ts",
            "src/prisma.ts",
            "src/bootstrap/installDozzleConsole.ts",
            "src/listeners/ready.ts",
            "src/services/HealthcheckServer.ts",
            "src/services/StartupCommandRegistrationService.ts",
            "src/services/MirrorSyncService.ts",
            "src/backup/BackupService.ts",
            "src/scripts/backup.ts",
            "src/generated/coc-api/api.ts",
            "src/unrecognized.ts",
            "ops/deploy/anything",
            "AGENTS.md",
            "tests/deploy-prod-docker.integration.test.ts",
            "tests/cwlEventInstance.migration.test.ts",
            "tests/test_ci_validation.py",
            "tests/fixtures/deploy-prod-readiness-harness.sh",
        ):
            value = classify_entries([("M", ["src/helper/clashTag.ts"]), ("M", [path])])
            self.assertEqual(value["classification"], "high-risk", path)
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, path)
            self.assertTrue(value["runFull"], path)

    def test_pr_2301_backup_monitor_change_is_ordinary(self):
        entries = [("M", [path]) for path in PR_2301_PATHS]
        value = classify_entries(entries)
        self.assertEqual(value["classification"], "ordinary")
        self.assertEqual(value["prIntegrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)
        self.assertTrue(value["runFull"])
        main_push = classify_entries(entries, event="push", ref_name="main")
        self.assertEqual(main_push["profile"], ci_validation.FULL_PUSH_PROFILE)
        self.assertEqual(main_push["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_pr_2301_change_keeps_smoke_integration_on_dev_push(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            for path in PR_2301_PATHS:
                head = commit(path, "changed\n")
            value = ci_validation.classify_changes(root=root, base=main, head=head, event="push", ref_name="dev")
            self.assertEqual(sorted(value["changedFiles"]), sorted(PR_2301_PATHS))
            self.assertEqual(value["integrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)

    def test_each_isolated_path_is_ordinary_only_by_exact_name(self):
        for path in ISOLATED_PATHS:
            self.assertTrue((ROOT / path).is_file(), path)
            value = classify_entries([("M", [path])])
            self.assertEqual(value["classification"], "ordinary", path)
            self.assertEqual(value["prIntegrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE, path)

    def test_isolated_paths_mixed_with_high_risk_or_unknown_are_full(self):
        for path in (
            "scripts/deploy_prod.py",
            ".github/workflows/backup-freshness.yml",
            "prisma/schema.prisma",
            "ops/backup/backup.env.example",
            "ops/backup/systemd/clashcookies-backup.service",
            "ops/observability/docker-compose.yml",
            "scripts/backup-freshness-monitor.js.bak",
            "scripts/new-monitor.js",
            "src/backup/BackupService.ts",
            "src/scripts/unlisted.ts",
            "tests/helpers/unlisted.ts",
        ):
            entries = [("M", [isolated]) for isolated in PR_2301_PATHS] + [("M", [path])]
            value = classify_entries(entries)
            self.assertEqual(value["classification"], "high-risk", path)
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, path)

    def test_isolated_path_deletion_and_rename_are_full(self):
        for path in ISOLATED_PATHS:
            for entries in ([("D", [path])], [("R090", [path, path + ".moved"])]):
                value = classify_entries(entries)
                self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, entries)

    def test_deployment_readiness_inputs_are_all_high_risk(self):
        """Ordinary PRs skip the readiness suite, so none of its inputs may be ordinary."""
        source = (ROOT / READINESS_TEST).read_text(encoding="utf-8")
        inputs = {
            "/".join(re.findall(r'"([^"]+)"', arguments))
            for arguments in re.findall(r'join\(process\.cwd\(\), ((?:"[^"]+"(?:, )?)+)\)', source)
        }
        self.assertIn("ops/deploy/deploy-prod.sh", inputs)
        self.assertIn("tests/fixtures/deploy-prod-readiness-harness.sh", inputs)
        for path in sorted(inputs | {READINESS_TEST}):
            value = classify_entries([("M", [path])])
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, path)

    def test_deletion_rename_and_type_change_are_full(self):
        for entries in (
            [("D", ["src/helper/old.ts"])],
            [("R100", ["src/helper/old.ts", "src/helper/new.ts"])],
            [("T", ["src/helper/old.ts"])],
        ):
            value = classify_entries(entries)
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, entries)

    def test_missing_range_is_unknown_but_full(self):
        value = ci_validation.classify_changes(root=Path("."), base=None, head="b" * 40, event="pull_request", pr_base_ref="dev")
        self.assertEqual(value["classification"], "unknown")
        self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)
        self.assertTrue(value["runFull"])

    def test_non_promotion_pull_requests_to_main_are_full(self):
        for path in ("docs/ci.md", "src/helper/clashTag.ts"):
            value = classify_entries([("M", [path])], pr_base_ref="main", pr_head_ref="feature/x")
            self.assertTrue(value["runFull"], path)
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, path)

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_only_unchanged_tree_same_repository_promotion_is_lightweight(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            base = commit("README.md", "base\n")
            run("checkout", "-b", "dev")
            dev = commit("src/prisma.ts", "export const changed = true;\n")
            run("checkout", "main")
            run("merge", "--no-ff", "-m", "promotion merge", "dev")
            merge = run("rev-parse", "HEAD")
            context = dict(root=root, base=base, head=merge, event="pull_request", pr_base_ref="main", pr_head_ref="dev", pr_head_sha=dev, pr_head_repository="owner/repo", repository="owner/repo")
            promotion = ci_validation.classify_changes(**context)
            self.assertEqual(promotion["classification"], "promotion")
            self.assertFalse(promotion["runFull"])
            self.assertNotIn("evidenceSha", promotion)
            for override in (
                {"pr_head_repository": "fork/repo"},
                {"pr_head_repository": "", "repository": ""},
                {"pr_head_ref": "feature/x"},
                {"pr_head_sha": None},
                {"pr_head_sha": base},
                {"pr_head_sha": "0" * 40},
            ):
                value = ci_validation.classify_changes(**{**context, **override})
                self.assertTrue(value["runFull"], override)
                self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, override)

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_dev_push_measures_cumulative_risk_against_main(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            context = dict(root=root, event="push", ref_name="dev")

            def classify(base, head):
                return ci_validation.classify_changes(base=base, head=head, **context)

            ordinary = commit("src/helper/score.ts", "export const score = 1;\n")
            unavailable = classify(main, ordinary)
            self.assertEqual(unavailable["classification"], "unknown")
            self.assertEqual(unavailable["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

            run("update-ref", "refs/remotes/origin/main", main)
            value = classify(main, ordinary)
            self.assertEqual(value["integrationProfile"], ci_validation.ORDINARY_INTEGRATION_PROFILE)
            self.assertTrue(value["runFull"])

            risky = commit("prisma/schema.prisma", "// schema\n")
            later = commit("src/helper/score.ts", "export const score = 2;\n")
            value = classify(risky, later)
            self.assertEqual(value["baseSha"], main)
            self.assertEqual(value["classification"], "high-risk")
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE)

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


class TestedTreeAdmissionTests(unittest.TestCase):
    def evidence(self):
        evidence_sha = "e" * 64
        base_sha = "a" * 40
        run = {
            "id": 42, "name": "CI", "run_attempt": 2, "path": ci_tested_tree_admission.WORKFLOW_PATH,
            "event": "pull_request", "status": "completed", "conclusion": "success",
            "actor": {"login": "tonykslee"}, "head_sha": "9" * 40,
            "head_branch": "feature/ci-evidence", "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:01:00Z",
            "triggering_actor": {"login": "tonykslee"}, "repository": {"id": 7}, "head_repository": {"id": 7},
            "pull_requests": [{
                "number": 91, "base": {"ref": "dev", "sha": base_sha, "repo": {"id": 7, "name": "ClashCookies"}},
                "head": {"ref": "feature/ci-evidence", "sha": "9" * 40, "repo": {"id": 7, "name": "ClashCookies"}},
            }],
        }
        merged_pr = {
            "number": 91, "state": "closed", "merged": True, "merge_commit_sha": "c" * 40,
            "base": {"ref": "dev", "repo": {"id": 7, "full_name": "tonykslee/ClashCookies"}},
            "head": {"ref": "feature/ci-evidence", "sha": "9" * 40, "repo": {"id": 7, "full_name": "tonykslee/ClashCookies"}},
            "user": {"login": "tonykslee"}, "merged_at": "2026-01-01T00:02:00Z",
        }
        checks_names = [
            "Checkout code", "Classify changed files", "Setup Node.js", "Install dependencies",
            "Lint, test and build in parallel", "Select PostgreSQL scenarios",
            "Run PostgreSQL scenarios", "Record PostgreSQL selection required=true",
            ci_tested_tree_admission.evidence_step_name(evidence_sha, "full", 91, base_sha, "9" * 40, "d" * 40, "full"),
        ]
        jobs = [
            {"name": "checks", "status": "completed", "conclusion": "success", "run_attempt": 2,
             "run_id": 42, "head_sha": "9" * 40,
             "steps": [{"name": name, "conclusion": "success"} for name in checks_names]},
        ]
        return {
            "repository": "tonykslee/ClashCookies", "actor": "tonykslee", "resulting_sha": "c" * 40,
            "resulting_tree": "d" * 40, "resulting_parents": [base_sha, "9" * 40], "evidence_sha": evidence_sha, "integration_profile": "full",
            "merged_pr": merged_pr, "run": run, "reconstructed_tree": "d" * 40, "jobs": jobs,
            "jobs_attempt": 2,
        }

    def test_identical_tree_and_equivalent_full_coverage_is_admitted(self):
        value = ci_tested_tree_admission.admit_tested_tree(**self.evidence())
        self.assertTrue(value["reuse"], value)

    def test_evidence_marker_matches_dynamic_ci_workflow_step_name(self):
        expected = ci_tested_tree_admission.evidence_step_name("e" * 64, "full", 91, "a" * 40, "9" * 40, "d" * 40, "full")
        self.assertEqual(rendered_marker("e" * 64, "full", f"pr=91 base={'a' * 40} head={'9' * 40} tree={'d' * 40}"), expected)

    def test_affected_unit_test_marker_is_not_full_tree_evidence(self):
        case = self.evidence()
        case["jobs"][0]["steps"][-1]["name"] = ci_tested_tree_admission.evidence_step_name(
            "e" * 64, "full", 91, "a" * 40, "9" * 40, "d" * 40, unit_test_scope="affected"
        )
        value = ci_tested_tree_admission.admit_tested_tree(**case)
        self.assertFalse(value["reuse"], value)
        self.assertIn("validation input marker", value["reason"])

    def test_differing_tree_falls_back_to_full(self):
        case = self.evidence()
        case["reconstructed_tree"] = "f" * 40
        self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_synthetic_merge_tree_is_reconstructed_from_immutable_base_and_head(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            base = commit("README.md", "base\n")
            run("checkout", "-b", "feature/tested-tree")
            head = commit("src/helper/score.ts", "export const score = 1;\n")
            run("remote", "add", "origin", str(root))
            tree = ci_tested_tree_admission._reconstruct_pr_tree(base, head, root)
            expected = run("rev-parse", "HEAD^{tree}")
            self.assertEqual(tree, expected)

    def test_partial_skipped_missing_and_failed_checks_fall_back(self):
        mutations = (
            lambda c: c["jobs"][0]["steps"].pop(),
            lambda c: c["jobs"][0]["steps"].__setitem__(6, {"name": "Run PostgreSQL scenarios", "conclusion": "skipped"}),
            lambda c: c["jobs"][0]["steps"].__setitem__(4, {"name": "Lint, test and build in parallel", "conclusion": "failure"}),
            lambda c: c["jobs"].pop(),
        )
        for mutate in mutations:
            with self.subTest(mutate=mutate):
                case = self.evidence()
                mutate(case)
                self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_wrong_base_attempt_event_and_revision_fall_back(self):
        changes = (
            lambda c: c["merged_pr"]["base"].update(ref="main"),
            lambda c: c["jobs"][0].update(run_attempt=1),
            lambda c: c["run"].update(event="push"),
            lambda c: c["run"]["pull_requests"][0]["head"].update(sha="f" * 40),
            lambda c: c["run"].update(updated_at="2026-01-01T00:03:00Z"),
        )
        for mutate in changes:
            with self.subTest(mutate=mutate):
                case = self.evidence()
                mutate(case)
                self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_untrusted_source_malformed_evidence_and_inadequate_profile_fall_back(self):
        changes = (
            lambda c: c["merged_pr"]["head"]["repo"].update(id=99, full_name="fork/ClashCookies"),
            lambda c: c.update(evidence_sha="self-attested"),
            lambda c: c.update(integration_profile="docs-only-pr"),
            lambda c: c.update(actor="untrusted"),
        )
        for mutate in changes:
            with self.subTest(mutate=mutate):
                case = self.evidence()
                mutate(case)
                self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_ordinary_profile_cannot_satisfy_a_full_profile_evidence_marker(self):
        case = self.evidence()
        case["integration_profile"] = "ordinary-smoke"
        self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_mismatched_or_ambiguous_provenance_falls_back(self):
        def marker(case, **overrides):
            values = {"evidence_sha": "e" * 64, "integration_profile": "full", "pr_number": 91,
                      "base_sha": "a" * 40, "head_sha": "9" * 40, "tree_sha": "d" * 40,
                      "unit_test_scope": "full", **overrides}
            case["jobs"][0]["steps"][-1]["name"] = ci_tested_tree_admission.evidence_step_name(**values)

        def add_marker(case):
            marker_step = dict(case["jobs"][0]["steps"][-1])
            marker_step["name"] += " "
            case["jobs"][0]["steps"].append(marker_step)

        other_pr = {"number": 92, "base": {"ref": "dev", "repo": {"id": 7}}, "head": {"sha": "9" * 40, "repo": {"id": 7}}}
        mutations = {
            "marker for another pull request": lambda c: marker(c, pr_number=92),
            "marker tested another base": lambda c: marker(c, base_sha="f" * 40),
            "marker tested another head": lambda c: marker(c, head_sha="f" * 40),
            "marker tested another tree": lambda c: marker(c, tree_sha="f" * 40),
            "marker for other validation inputs": lambda c: marker(c, evidence_sha="f" * 64),
            "marker without checkout context": lambda c: c["jobs"][0]["steps"][-1].update(
                name=f"Record tested tree evidence {'e' * 64} profile=full"),
            "marker skipped": lambda c: c["jobs"][0]["steps"][-1].update(conclusion="skipped"),
            "second marker": add_marker,
            "merge onto another base": lambda c: c.update(resulting_parents=["f" * 40, "9" * 40]),
            "merge of another head": lambda c: c.update(resulting_parents=["a" * 40, "f" * 40]),
            "swapped parents": lambda c: c.update(resulting_parents=["9" * 40, "a" * 40]),
            "squash commit": lambda c: c.update(resulting_parents=["a" * 40]),
            "octopus commit": lambda c: c.update(resulting_parents=["a" * 40, "9" * 40, "f" * 40]),
            "run from a fork": lambda c: c["run"].update(head_repository={"id": 8}),
            "run in another repository": lambda c: c["run"].update(repository={"id": 8}),
            "run re-triggered by another actor": lambda c: c["run"].update(triggering_actor={"login": "other"}),
            "run head differs": lambda c: c["run"].update(head_sha="f" * 40),
            "run associated with another pull request": lambda c: c["run"].update(pull_requests=[other_pr]),
            "run associated with two pull requests": lambda c: c["run"]["pull_requests"].append(other_pr),
            "run association is not a list": lambda c: c["run"].update(pull_requests=None),
            "job from another run": lambda c: c["jobs"][0].update(run_id=43),
            "job tested another head": lambda c: c["jobs"][0].update(head_sha="f" * 40),
        }
        for label, mutate in mutations.items():
            with self.subTest(label):
                case = self.evidence()
                mutate(case)
                self.assertFalse(ci_tested_tree_admission.admit_tested_tree(**case)["reuse"])

    def test_empty_provider_association_is_admitted_on_recorded_checkout_evidence(self):
        case = self.evidence()
        case["run"]["pull_requests"] = []
        value = ci_tested_tree_admission.admit_tested_tree(**case)
        self.assertTrue(value["reuse"], value)

    def test_cli_without_provider_token_returns_full_fallback(self):
        environment = os.environ.copy()
        environment["GITHUB_TOKEN"] = ""
        result = subprocess.run(
            [sys.executable, "scripts/ci_tested_tree_admission.py", "--repository", "tonykslee/ClashCookies",
             "--actor", "tonykslee", "--sha", "c" * 40, "--tree", "d" * 40,
             "--evidence-sha", "e" * 64, "--integration-profile", "full"],
            cwd=ROOT, env=environment, capture_output=True, text=True, check=True,
        )
        self.assertFalse(json.loads(result.stdout)["reuse"])



class MainTreeReuseTests(unittest.TestCase):
    """A main push may reuse dev evidence only for the identical, fully proven tree."""

    CORE = ("Lint", "Test", "Build")
    API = "https://api.github.com/repos/tonykslee/ClashCookies"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "ci@example.invalid")
        self.git("config", "user.name", "ci")
        for path in ci_tested_tree_admission.POLICY_PATHS:
            self.write(path, "policy v1\n")
        self.write("src/services/Thing.ts", "one\n")
        self.before = self.commit("base")
        self.git("checkout", "-q", "-b", "dev")
        self.write("src/services/Thing.ts", "two\n")
        self.dev = self.commit("dev change")

    def git(self, *arguments):
        return subprocess.run(["git", *arguments], cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def promote(self):
        self.git("checkout", "-q", "main")
        self.git("merge", "-q", "--no-ff", "-m", "promote", self.dev)
        return self.git("rev-parse", "HEAD")

    def dev_run(self, **changes):
        run = {
            "id": 7001, "run_attempt": 1, "path": ci_tested_tree_admission.WORKFLOW_PATH, "event": "push",
            "status": "completed", "conclusion": "success", "head_sha": self.dev, "head_branch": "dev",
            "actor": {"login": "tonykslee"}, "triggering_actor": {"login": "tonykslee"},
            "repository": {"full_name": "tonykslee/ClashCookies"},
            "head_repository": {"full_name": "tonykslee/ClashCookies"},
            "updated_at": "2026-06-01T00:00:00Z",
        }
        run.update(changes)
        return run

    def dev_jobs(self, *, reused=False, postgres="success", overrides=None):
        steps = {"Checkout code": "success", "Classify changed files": "success",
                 "Check exact merged PR validation evidence": "success"}
        core = "skipped" if reused else "success"
        for name in ("Setup Node.js", "Install dependencies", "Select PostgreSQL scenarios", *self.CORE):
            steps[name] = core
        steps["Run PostgreSQL scenarios"] = "skipped" if reused else postgres
        steps.update(overrides or {})
        jobs = [
            {"name": "checks", "steps": steps},
            {"name": "Real Docker lifecycle", "steps": {"Run production wrapper lifecycle tests": "success"}},
        ]
        return [{"name": job["name"], "status": "completed", "conclusion": "success", "run_id": 7001,
                 "run_attempt": 1, "head_sha": self.dev,
                 "steps": [{"name": name, "conclusion": value} for name, value in job["steps"].items()]}
                for job in jobs]

    def lookup(self, *, sha=None, runs=None, jobs=None, pull_request=None, actor="tonykslee", now="2026-06-02T00:00:00Z"):
        sha = sha or self.promote()
        runs = [self.dev_run()] if runs is None else runs
        jobs = self.dev_jobs() if jobs is None else jobs
        routes = {
            f"/actions/workflows/ci.yml/runs?branch=dev&event=push&head_sha={self.dev}&per_page=100": {"total_count": len(runs), "workflow_runs": runs},
            "/actions/runs/7001/attempts/1/jobs?per_page=100": {"total_count": len(jobs), "jobs": jobs},
        }
        with mock.patch.object(ci_tested_tree_admission, "_request", lambda url, token: routes[url.removeprefix(self.API)]), \
                mock.patch.object(ci_tested_tree_admission, "find_evidence", return_value=pull_request) as find:
            value = ci_tested_tree_admission.find_main_evidence(
                repository="tonykslee/ClashCookies", actor=actor, resulting_sha=sha,
                resulting_tree=self.git("rev-parse", f"{sha}^{{tree}}"), before_sha=self.before, token="token",
                root=self.root, now=datetime.fromisoformat(now.replace("Z", "+00:00")),
            )
        self.pull_request_lookup = find
        return value

    def assertFallback(self, value, fragment):
        self.assertFalse(value["reuse"], value)
        self.assertIn(fragment, value["reason"])

    def test_executed_dev_push_of_the_identical_tree_is_reused(self):
        value = self.lookup()
        self.assertTrue(value["reuse"], value)
        self.assertEqual((value["runPostgres"], value["runReadiness"], value["devRunId"]), (False, False, 7001))

    def test_dev_push_without_postgres_scenarios_leaves_them_for_main(self):
        value = self.lookup(jobs=self.dev_jobs(postgres="skipped"))
        self.assertEqual((value["reuse"], value["runPostgres"], value["runReadiness"]), (True, True, False), value)

    def test_reused_dev_push_is_followed_back_to_the_exact_pull_request_run(self):
        value = self.lookup(jobs=self.dev_jobs(reused=True),
                            pull_request={"reuse": True, "runId": 6000, "runAttempt": 1, "postgresRan": True, "reason": "ok"})
        self.assertEqual((value["reuse"], value["runPostgres"], value["runReadiness"]), (True, False, True), value)
        call = self.pull_request_lookup.call_args.kwargs
        profile, evidence = ci_validation.dev_validation_inputs(self.root, self.before, self.dev)
        self.assertEqual((call["resulting_sha"], call["resulting_tree"], call["evidence_sha"], call["integration_profile"]),
                         (self.dev, self.git("rev-parse", f"{self.dev}^{{tree}}"), evidence, profile))
        self.assertEqual(profile, "ordinary-smoke")

    def test_rejected_pull_request_evidence_falls_back(self):
        value = self.lookup(jobs=self.dev_jobs(reused=True), pull_request={"reuse": False, "reason": "marker missing"})
        self.assertFallback(value, "marker missing")

    def test_affected_pull_request_tests_cannot_satisfy_dev_or_main_reuse(self):
        value = self.lookup(jobs=self.dev_jobs(reused=True),
                            pull_request={"reuse": False, "reason": "affected unit tests are not full-tree evidence"})
        self.assertFallback(value, "affected unit tests")
        self.assertEqual(self.pull_request_lookup.call_count, 1)

    def test_tree_drift_falls_back(self):
        self.git("checkout", "-q", "main")
        self.write("src/services/Other.ts", "hotfix on main\n")
        self.before = self.commit("main only")
        self.assertFallback(self.lookup(), "tree differs")

    def test_changed_validation_policy_falls_back(self):
        for path in ci_tested_tree_admission.POLICY_PATHS:
            with self.subTest(path=path):
                self.setUp()
                self.write(path, "policy v2\n")
                self.dev = self.commit("change policy")
                self.assertFallback(self.lookup(), "policy")

    def test_non_promotion_commits_fall_back(self):
        self.git("checkout", "-q", "main")
        self.write("src/services/Thing.ts", "direct\n")
        self.assertFallback(self.lookup(sha=self.commit("direct push")), "promotion merge")

    def test_untrusted_actor_falls_back(self):
        self.assertFallback(self.lookup(actor="someone"), "not trusted")

    def test_missing_ambiguous_or_untrusted_dev_runs_fall_back(self):
        sha = self.promote()
        cases = {
            "none": [], "two": [self.dev_run(), self.dev_run(id=7002)],
            "failed": [self.dev_run(conclusion="failure")], "running": [self.dev_run(status="in_progress", conclusion=None)],
            "rerun": [self.dev_run(run_attempt=2)], "workflow": [self.dev_run(path=".github/workflows/other.yml")],
            "event": [self.dev_run(event="workflow_dispatch")], "branch": [self.dev_run(head_branch="feature/x")],
            "revision": [self.dev_run(head_sha="0" * 40)], "actor": [self.dev_run(triggering_actor={"login": "someone"})],
            "fork": [self.dev_run(head_repository={"full_name": "someone/ClashCookies"})],
        }
        for name, runs in cases.items():
            with self.subTest(name):
                self.assertFalse(self.lookup(sha=sha, runs=runs)["reuse"])

    def test_stale_evidence_falls_back(self):
        self.assertFallback(self.lookup(now="2026-06-20T00:00:00Z"), "stale")

    def test_failed_skipped_or_missing_checks_fall_back(self):
        sha = self.promote()
        cases = {}
        for name in (*self.CORE, "Setup Node.js", "Install dependencies", "Select PostgreSQL scenarios"):
            cases[f"{name} failed"] = self.dev_jobs(overrides={name: "failure"})
            cases[f"{name} skipped alone"] = self.dev_jobs(overrides={name: "skipped"})
        cases["postgres failed"] = self.dev_jobs(postgres="failure")
        cases["reuse without admission"] = self.dev_jobs(reused=True, overrides={"Check exact merged PR validation evidence": "skipped"})
        cases["partial reuse"] = self.dev_jobs(reused=True, overrides={"Lint": "success"})
        cases["no docker job"] = self.dev_jobs()[:1]
        failed_job = self.dev_jobs()
        failed_job[1]["conclusion"] = "failure"
        cases["docker failed"] = failed_job
        skipped_docker = self.dev_jobs()
        skipped_docker[1]["steps"][0]["conclusion"] = "skipped"
        cases["docker step skipped"] = skipped_docker
        other_revision = self.dev_jobs()
        other_revision[0]["head_sha"] = "0" * 40
        cases["job from another revision"] = other_revision
        for name, jobs in cases.items():
            with self.subTest(name):
                value = self.lookup(sha=sha, jobs=jobs, pull_request={"reuse": True, "postgresRan": True, "reason": "ok"})
                self.assertFalse(value["reuse"], value)

    def test_provider_errors_fall_back(self):
        sha = self.promote()
        with mock.patch.object(ci_tested_tree_admission, "_request", side_effect=OSError("down")):
            value = ci_tested_tree_admission.find_main_evidence(
                repository="tonykslee/ClashCookies", actor="tonykslee", resulting_sha=sha,
                resulting_tree=self.git("rev-parse", f"{sha}^{{tree}}"), before_sha=self.before, token="t", root=self.root)
        self.assertFallback(value, "unavailable")


def step_script(step):
    """The shell body of one parsed workflow step."""
    lines = step[step.index("        run: |\n") + len("        run: |\n"):].splitlines()
    return "\n".join(line[10:] for line in lines if line.startswith("          ") or not line.strip())


def rendered_marker(evidence_sha, integration_profile, tested_context):
    """Render the workflow's marker step name the way GitHub expands it."""
    template = next(name for name in ci_jobs()["checks"][1] if name.startswith("Record tested tree evidence "))
    for output, value in (("evidence_sha", evidence_sha), ("integration_profile", integration_profile),
                          ("tested_context", tested_context)):
        template = template.replace("${{ steps.changes.outputs." + output + " }}", value)
    template = template.replace("${{ steps.parallel.outputs.unit_test_scope }}", "full")
    return template


def run_classify_step(root, *, event, checkout, pr_number="", pr_base="", pr_head="", head_ref="", before=""):
    """Run the real classify step in a checkout of `checkout` and return its step outputs."""
    subprocess.run(["git", "checkout", "-q", "--detach", checkout], cwd=root, check=True)
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / "output"
        environment = {**os.environ, "EVENT_NAME": event, "PR_BASE_SHA": pr_base, "PR_BASE_REF": "dev" if pr_number else "",
                       "PR_HEAD_REF": head_ref, "PR_HEAD_SHA": pr_head, "PR_NUMBER": pr_number,
                       "PR_HEAD_REPOSITORY": "tonykslee/ClashCookies" if pr_number else "", "PUSH_BEFORE_SHA": before,
                       "GITHUB_SHA": checkout, "GITHUB_REF_NAME": "dev" if event == "push" else f"{pr_number}/merge",
                       "GITHUB_REPOSITORY": "tonykslee/ClashCookies", "GITHUB_OUTPUT": str(output),
                       "GITHUB_STEP_SUMMARY": str(Path(directory) / "summary")}
        script = step_script(ci_jobs()["checks"][1]["Classify changed files"])
        script = script.replace("python scripts/ci_validation.py", f'"{sys.executable}" "{ROOT / "scripts/ci_validation.py"}"')
        subprocess.run(["bash", "-c", script], cwd=root, env=environment, check=True, capture_output=True, text=True)
        return dict(line.split("=", 1) for line in output.read_text(encoding="utf-8").splitlines())


class TestedTreeReuseLookupTests(unittest.TestCase):
    """find_evidence over provider payloads shaped like the real REST responses."""

    FIXTURE = json.loads((ROOT / "tests/fixtures/ci-tested-tree-pr2643.json").read_text(encoding="utf-8"))
    EVIDENCE_SHA = "81e98502f6ccc7b06f920dd38a086d1a9d09d4e8dbccea800750c76c3913e2f8"

    def world(self, *, recorded_context=True):
        world = json.loads(json.dumps(self.FIXTURE))
        if recorded_context:
            base, head = (parent["sha"] for parent in world["commit"]["parents"])
            self.marker_step(world)["name"] = rendered_marker(
                self.EVIDENCE_SHA, "full",
                f"pr={world['pull']['number']} base={base} head={head} tree={world['commit']['commit']['tree']['sha']}",
            )
        return world

    def marker_step(self, world):
        return next(step for job in world["jobs"]["jobs"] for step in job["steps"]
                    if step["name"].startswith("Record tested tree evidence "))

    def lookup(self, world):
        run = world["runs"]["workflow_runs"][0] if world["runs"]["workflow_runs"] else {}
        routes = {
            f"/commits/{world['commit']['sha']}": world["commit"],
            f"/pulls/{world['pull']['number']}": world["pull"],
            f"/actions/workflows/ci.yml/runs?event=pull_request&head_sha={world['pull']['head']['sha']}&per_page=100": world["runs"],
            f"/actions/runs/{run.get('id')}/attempts/{run.get('run_attempt')}/jobs?per_page=100": world["jobs"],
        }
        prefix = "https://api.github.com/repos/tonykslee/ClashCookies"
        tree = self.FIXTURE["commit"]["commit"]["tree"]["sha"]
        with mock.patch.object(ci_tested_tree_admission, "_request", lambda url, token: routes[url.removeprefix(prefix)]), \
                mock.patch.object(ci_tested_tree_admission, "_reconstruct_pr_tree", return_value=tree):
            return ci_tested_tree_admission.find_evidence(
                repository="tonykslee/ClashCookies", actor="tonykslee", resulting_sha=self.FIXTURE["commit"]["sha"],
                resulting_tree=tree, evidence_sha=self.EVIDENCE_SHA, integration_profile="full", token="token",
            )

    def test_merged_pull_request_with_empty_run_association_is_reused(self):
        world = self.world()
        self.assertEqual(world["runs"]["workflow_runs"][0]["pull_requests"], [])
        value = self.lookup(world)
        self.assertEqual((value["reuse"], value.get("runId"), value.get("runAttempt")), (True, 51304131124, 1), value)

    def test_matching_commit_and_fingerprint_without_recorded_checkout_is_not_reused(self):
        # The payload exactly as GitHub returned it: same head SHA, fingerprint and tree.
        value = self.lookup(self.world(recorded_context=False))
        self.assertEqual(value, {"reuse": False, "reason": "exact validation input marker is missing or unsuccessful"})

    def test_ambiguous_or_incomplete_provider_listings_fall_back(self):
        def second_run(world):
            world["runs"]["workflow_runs"].append(dict(world["runs"]["workflow_runs"][0], id=51304131125))
            world["runs"]["total_count"] = 2

        mutations = {
            "two runs for the head": second_run,
            "truncated run listing": lambda w: w["runs"].update(total_count=2),
            "no run for the head": lambda w: w["runs"].update(total_count=0, workflow_runs=[]),
            "truncated job listing": lambda w: w["jobs"].update(total_count=3),
            "commit is not a merge": lambda w: w["commit"]["parents"].pop(),
            "provider tree differs": lambda w: w["commit"]["commit"]["tree"].update(sha="f" * 40),
            "provider commit differs": lambda w: w["pull"].update(merge_commit_sha="f" * 40),
            "latest attempt failed": lambda w: w["runs"]["workflow_runs"][0].update(run_attempt=2, conclusion="failure"),
            "jobs kept from an earlier attempt": lambda w: w["runs"]["workflow_runs"][0].update(run_attempt=2),
        }
        for label, mutate in mutations.items():
            with self.subTest(label):
                world = self.world()
                mutate(world)
                self.assertFalse(self.lookup(world)["reuse"])

    @unittest.skipUnless(all(map(shutil.which, ("git", "bash", "jq"))), "git, bash and jq are required")
    def test_recorded_pr_checkout_is_admitted_for_the_canonical_merge_commit(self):
        """Real git and the real workflow step on both sides; only the REST transport is replaced."""
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            run("remote", "add", "origin", str(root))
            main = commit("README.md", "base\n")
            run("update-ref", "refs/remotes/origin/main", main)
            base = commit("src/helper/existing.ts", "export const existing = 1;\n")
            run("checkout", "-q", "-b", "feature/reuse")
            head = commit("scripts/migration_compatibility.py", "value = 1\n")

            # GitHub's PR test merge and the later dev merge: same parents and tree, different commit ids.
            def merge(message):
                run("checkout", "-q", "--detach", base)
                run("merge", "-q", "--no-ff", "-m", message, head)
                return run("rev-parse", "HEAD")

            tested = merge(f"Merge {head} into {base}")
            merged = merge("Merge pull request #91 from tonykslee/feature/reuse")
            self.assertNotEqual(tested, merged)

            pull_outputs = run_classify_step(root, event="pull_request", checkout=tested, pr_number="91",
                                             pr_base=base, pr_head=head, head_ref="feature/reuse")
            push_outputs = run_classify_step(root, event="push", checkout=merged, before=base)
            tree = push_outputs["tree_sha"]
            self.assertEqual(pull_outputs["evidence_sha"], push_outputs["evidence_sha"])
            self.assertEqual(pull_outputs["tested_context"], f"pr=91 base={base} head={head} tree={tree}")
            self.assertEqual(push_outputs["tested_context"], "")
            # A checkout that is not the PR's two-parent test merge records nothing.
            for checkout, pr_head in ((head, head), (tested, base)):
                outputs = run_classify_step(root, event="pull_request", checkout=checkout, pr_number="91",
                                            pr_base=base, pr_head=pr_head, head_ref="feature/reuse")
                self.assertEqual(outputs["tested_context"], "")

            repository = {"id": 7, "full_name": "tonykslee/ClashCookies"}
            steps = [{"name": name, "conclusion": "success"} for name in (
                "Checkout code", "Classify changed files", "Setup Node.js", "Install dependencies",
                "Lint, test and build in parallel", "Select PostgreSQL scenarios", "Run PostgreSQL scenarios",
                "Record PostgreSQL selection required=true",
                rendered_marker(pull_outputs["evidence_sha"], pull_outputs["integration_profile"], pull_outputs["tested_context"]),
            )]
            payloads = {
                "/commits/": {"parents": [{"sha": base}, {"sha": head}], "commit": {
                    "message": "Merge pull request #91 from tonykslee/feature/reuse", "tree": {"sha": tree}}},
                "/pulls/": {"number": 91, "state": "closed", "merged": True, "merge_commit_sha": merged,
                            "merged_at": "2026-01-01T00:02:00Z", "user": {"login": "tonykslee"},
                            "base": {"ref": "dev", "repo": repository},
                            "head": {"ref": "feature/reuse", "sha": head, "repo": repository}},
                "/runs?": {"total_count": 1, "workflow_runs": [{
                    "id": 42, "name": "CI", "path": ci_tested_tree_admission.WORKFLOW_PATH, "event": "pull_request",
                    "status": "completed", "conclusion": "success", "run_attempt": 1, "head_sha": head,
                    "head_branch": "feature/reuse", "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:01:00Z", "pull_requests": [], "actor": {"login": "tonykslee"},
                    "triggering_actor": {"login": "tonykslee"}, "repository": repository, "head_repository": repository}]},
                "/jobs?": {"total_count": 1, "jobs": [{"name": "checks", "status": "completed", "conclusion": "success",
                                                       "run_id": 42, "run_attempt": 1, "head_sha": head, "steps": steps}]},
            }
            reconstruct = ci_tested_tree_admission._reconstruct_pr_tree
            with mock.patch.object(ci_tested_tree_admission, "_request",
                                   lambda url, token: next(value for key, value in payloads.items() if key in url)), \
                    mock.patch.object(ci_tested_tree_admission, "_reconstruct_pr_tree",
                                      lambda left, right: reconstruct(left, right, root)):
                value = ci_tested_tree_admission.find_evidence(
                    repository="tonykslee/ClashCookies", actor="tonykslee", resulting_sha=merged, resulting_tree=tree,
                    evidence_sha=push_outputs["evidence_sha"], integration_profile=push_outputs["integration_profile"],
                    token="token",
                )
            self.assertTrue(value["reuse"], value)


@unittest.skipUnless(shutil.which("node"), "node is required")
class CompilerHeapTests(unittest.TestCase):
    def compiler_options(self, requested=None, node_options=""):
        """NODE_OPTIONS the real build script would hand to tsc."""
        script = (
            "const build = require('./scripts/compile-typescript.js');"
            "process.stdout.write(build.normalizeNodeOptions(process.env.TEST_NODE_OPTIONS,"
            " build.resolveHeapMb(process.env.CI_TSC_MAX_OLD_SPACE_MB)));"
        )
        environment = {key: value for key, value in os.environ.items() if key != "CI_TSC_MAX_OLD_SPACE_MB"}
        environment["TEST_NODE_OPTIONS"] = node_options
        if requested is not None:
            environment["CI_TSC_MAX_OLD_SPACE_MB"] = requested
        return subprocess.run(["node", "-e", script], cwd=ROOT, env=environment, text=True, capture_output=True)

    def test_default_build_heap_fits_the_compile(self):
        # Docker and runtime artifact builds set no allowance, and the compile does not fit in 1024 MB.
        for requested in (None, ""):
            result = self.compiler_options(requested)
            self.assertEqual(result.stdout, "--max-old-space-size=2048", result.stderr)

    def test_ci_allowance_applies_within_its_bounds(self):
        for requested in ("1024", "1536", "2048"):
            result = self.compiler_options(requested)
            self.assertEqual(result.stdout, f"--max-old-space-size={requested}", result.stderr)

    def test_external_node_options_cannot_set_the_heap(self):
        for requested, expected in ((None, "2048"), ("1536", "1536")):
            result = self.compiler_options(requested, "--trace-warnings --max-old-space-size=8192")
            self.assertEqual(result.stdout, f"--trace-warnings --max-old-space-size={expected}", result.stderr)

    def test_invalid_or_out_of_bounds_allowance_fails(self):
        for requested in ("512", "2049", "8192", "2048MB", "1.5e3", "-1", " ", "max"):
            with self.subTest(requested=requested):
                result = self.compiler_options(requested)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("CI_TSC_MAX_OLD_SPACE_MB must be", result.stderr)


class StandardCiWorkflowTests(unittest.TestCase):
    @unittest.skipUnless(all(map(shutil.which, ("git", "bash", "jq"))), "git, bash and jq are required")
    def test_real_standard_workflow_routes_static_pr_and_keeps_dev_push_full(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            main = commit("README.md", "base\n")
            run("remote", "add", "origin", str(root))
            run("update-ref", "refs/remotes/origin/main", main)
            run("checkout", "-b", "dev")
            base = commit("prisma/schema.prisma", "// migration on dev\n")
            run("checkout", "-b", "feature/static", base)
            head = commit("ops/legal-pages/home.css", "/* static website change */\n")
            run("checkout", "--detach", base)
            run("merge", "-q", "--no-ff", "-m", "PR test merge", "feature/static")
            tested = run("rev-parse", "HEAD")

            pr = run_classify_step(root, event="pull_request", checkout=tested, pr_number="81",
                                   pr_base=base, pr_head=head, head_ref="feature/static")
            push = run_classify_step(root, event="push", checkout=tested, before=base)

            self.assertEqual(pr["run_full"], "false")
            self.assertEqual(pr["profile"], ci_validation.STATIC_WEBSITE_PROFILE)
            self.assertEqual(pr["static_site_profile"], "legal-pages")
            self.assertEqual(pr["integration_profile"], "full")
            self.assertEqual(push["run_full"], "true")
            self.assertEqual(push["integration_profile"], "full")
            self.assertEqual(pr["evidence_sha"], push["evidence_sha"])

            checks = ci_jobs()["checks"][1]
            self.assertIn("steps.changes.outputs.static_site_profile != ''", checks["Run focused static website checks"])
            self.assertIn("bash scripts/verify-static-sites.sh", checks["Run focused static website checks"])
            self.assertIn("steps.changes.outputs.run_full == 'true'", ci_jobs()["docker-lifecycle"][1]["Run production wrapper lifecycle tests"])
            evidence = next(name for name in checks if name.startswith("Record tested tree evidence "))
            self.assertIn("steps.changes.outputs.run_full == 'true'", checks[evidence])
            self.assertIn("unit_tests=${{ steps.parallel.outputs.unit_test_scope }}", evidence)

    def test_static_site_entrypoint_has_exact_site_scopes_and_no_bot_suite(self):
        script = (ROOT / "scripts/verify-static-sites.sh").read_text(encoding="utf-8")
        self.assertIn("python3 -m unittest ops/legal-pages/test_preview.py", script)
        self.assertIn("python3 -m unittest ops/weights/test_preview.py", script)
        self.assertIn("node --test", script)
        self.assertIn("scripts/static-website-browser-smoke.mjs", script)
        for forbidden in ("npm run", "vitest", "prisma", "docker", "postgres"):
            self.assertNotIn(forbidden, script.lower())

    def test_tested_tree_reuse_is_push_only_and_full_fallback_is_wired(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("actions: read", workflow)
        self.assertIn("pull-requests: read", workflow)
        self.assertIn("github.event_name == 'push' && steps.changes.outputs.run_full == 'true' && (github.ref_name == 'main'", workflow)
        steps = ci_jobs()["checks"][1]
        self.assertIn("github.ref_name == 'main' && steps.reuse.outputs.run_reuse == 'true'", steps["Reuse exact dev tree validation"])
        for name in ("Select PostgreSQL scenarios", "Setup Node.js", "Install dependencies"):
            self.assertIn("steps.reuse.outputs.run_postgres == 'true'", steps[name], name)
        self.assertIn("tests/deploy-prod-readiness.test.ts", steps["Run readiness suite excluded from reused evidence"])
        self.assertIn("steps.reuse.outputs.run_reuse != 'true'", workflow)
        for name in ("Setup Node.js", "Install dependencies", "Lint", "Test", "Build", "Lint, test and build in parallel"):
            step = ci_jobs()["checks"][1][name]
            self.assertIn("steps.reuse.outputs.run_reuse != 'true'", step, name)
        docker = ci_jobs()["docker-lifecycle"][1]
        self.assertIn("Run production wrapper lifecycle tests", docker)
        self.assertNotIn("steps.reuse", "\n".join(docker.values()))

    def test_job_and_step_identities_match_release_admission(self):
        jobs = ci_jobs()
        by_name = {name: steps for name, steps in jobs.values()}
        self.assertEqual(set(by_name), set(runtime_artifact_provenance.STANDARD_CI_REQUIRED_JOBS))
        for name, required in runtime_artifact_provenance.STANDARD_CI_REQUIRED_JOBS.items():
            self.assertLessEqual(required, set(by_name[name]), name)
        self.assertLessEqual(set(runtime_artifact_provenance.STANDARD_CI_REUSE_CHECKS_STEPS), set(by_name["checks"]))

    def test_postgres_scenarios_refuse_an_unidentified_server_before_writing(self):
        refused = {
            "unmarked production tunnel": "main|configuration file|3",
            "no cluster name": "|default|0",
            "another disposable server": "cc-disposable-" + "f" * 32 + "|command line|0",
            "name set in a configuration file": SERVER_ID + "|configuration file|0",
            "already holds a database": SERVER_ID + "|command line|1",
        }
        for case, identity in refused.items():
            code, output, calls = run_postgres_entry_point(identity)
            self.assertNotEqual(code, 0, case)
            self.assertIn("nothing was written", output, case)
            self.assertEqual(len(calls), 1, case)
            self.assertIn("default_transaction_read_only=on", calls[0], case)

        code, output, calls = run_postgres_entry_point("", query_fails=True)
        self.assertNotEqual(code, 0)
        self.assertIn("could not be identified", output)
        self.assertEqual(len(calls), 1)

    def test_postgres_scenarios_do_not_connect_without_a_valid_identity_and_loopback_url(self):
        for overrides in ({"server_id": ""}, {"server_id": "main"}, {"server": "postgresql://postgres@db.example.com:5432"}):
            code, _output, calls = run_postgres_entry_point(SERVER_ID + "|command line|0", **overrides)
            self.assertNotEqual(code, 0, overrides)
            self.assertEqual(calls, [], overrides)

    def test_postgres_scenarios_write_only_after_the_identity_matches(self):
        code, _output, calls = run_postgres_entry_point(SERVER_ID + "|command line|0")
        self.assertEqual(code, 9)
        self.assertEqual([call.split()[0] for call in calls], ["psql", "createdb"])

    def test_postgres_scenario_selection_is_independent_and_fails_closed(self):
        self.assertEqual(run_scenario_selection("full"), (0, "required=true"))
        self.assertEqual(run_scenario_selection("ordinary-smoke", "true"), (0, "required=true"))
        self.assertEqual(run_scenario_selection("ordinary-smoke", "false"), (0, "required=false"))
        for answer in ("", "maybe"):
            code, written = run_scenario_selection("ordinary-smoke", answer)
            self.assertNotEqual(code, 0, answer)
            self.assertEqual(written, "", answer)

        steps = ci_jobs()["checks"][1]
        for name in ("Install PostgreSQL client for database profile", "Start disposable PostgreSQL for database scenarios",
                     "Run PostgreSQL scenarios", "Remove disposable PostgreSQL"):
            self.assertIn("steps.postgres.outputs.required == 'true'", steps[name], name)
        start = steps["Start disposable PostgreSQL for database scenarios"]
        self.assertIn('server_id="cc-disposable-$(openssl rand -hex 16)"', start)
        self.assertIn('-c cluster_name="$server_id"', start)
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertEqual(workflow.count("steps.postgres.outputs"), 7)
        self.assertNotIn("--postgres-scenarios", (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8"))

    def test_only_dev_pull_requests_leave_the_separate_steps(self):
        steps = ci_jobs()["checks"][1]
        for name in ("Lint", "Test", "Build"):
            self.assertIn(f"if: steps.changes.outputs.run_full == 'true' && steps.reuse.outputs.run_reuse != 'true' && !({DEV_PR_CONDITION})\n", steps[name], name)
        self.assertIn(f"if: steps.changes.outputs.run_full == 'true' && steps.reuse.outputs.run_reuse != 'true' && {DEV_PR_CONDITION}\n", steps[PARALLEL_STEP])
        self.assertIn("npm run test\n", steps["Test"])
        self.assertIn(f"CI_VITEST_EXCLUDE: {DOCKER_TEST}", steps["Test"])
        self.assertIn("process.env.CI_VITEST_EXCLUDE", (ROOT / "vitest.config.ts").read_text(encoding="utf-8"))

    def test_affected_vitest_is_limited_to_ordinary_dev_prs_and_marks_coverage(self):
        steps = ci_jobs()["checks"][1]
        parallel = steps[PARALLEL_STEP]
        self.assertIn("PROFILE: ${{ steps.changes.outputs.profile }}", parallel)
        self.assertIn('"${PROFILE:-}" == "ordinary-application"', parallel)
        self.assertIn('"${PR_BASE_REF:-}" == "dev"', parallel)
        self.assertIn("--ci --run --base", parallel)
        self.assertIn('--head "${GITHUB_SHA:-}" --tree "${TREE_SHA:-}"', parallel)
        self.assertIn('echo "unit_test_scope=full"', parallel)
        self.assertIn("CI_VITEST_EXCLUDE=\"$excluded\" node scripts/related-tests.cjs", parallel)
        record = next((name for name in steps if name.startswith("Record tested tree evidence ")), "")
        self.assertIn("unit_tests=${{ steps.parallel.outputs.unit_test_scope }}", record)
        self.assertIn('[[ "$UNIT_TEST_SCOPE" == "full" || "$UNIT_TEST_SCOPE" == "affected" ]]', steps[record])
        self.assertIn("Selector scope output is missing or invalid; running the full Vitest suite", parallel)
        self.assertGreater(list(steps).index(record), list(steps).index(PARALLEL_STEP))
        self.assertIn("npm run test\n", steps["Test"])
        self.assertNotIn("related-tests.cjs", steps["Test"])

    def test_missing_or_invalid_selector_scope_runs_the_full_suite_before_marking_full(self):
        for scope in ("missing", "invalid"):
            with self.subTest(scope=scope):
                status, output = run_parallel_step("ordinary-smoke", ordinary_pr=True, selector_scope=scope)
                self.assertEqual(status, 0, output)
                self.assertIn("RAN selector", output)
                self.assertIn("RAN vitest", output)
                self.assertIn("unit_test_scope=full", output)

    def test_valid_affected_selector_scope_is_preserved(self):
        status, output = run_parallel_step("ordinary-smoke", ordinary_pr=True, selector_scope="affected")
        self.assertEqual(status, 0, output)
        self.assertIn("unit_test_scope=affected", output)

    def test_docker_lifecycle_job_still_runs_the_excluded_docker_test(self):
        step = ci_jobs()["docker-lifecycle"][1]["Run production wrapper lifecycle tests"]
        self.assertIn(f"npx vitest run {DOCKER_TEST}", step)
        self.assertIn('REQUIRE_DOCKER_LIFECYCLE: "1"', step)
        self.assertIn("if: steps.changes.outputs.run_full == 'true'\n", step)
        self.assertNotIn("CI_VITEST_EXCLUDE", step)
        self.assertIn("process.env.CI_VITEST_EXCLUDE", (ROOT / "vitest.config.ts").read_text(encoding="utf-8"))

    def test_docker_suite_is_excluded_from_general_runs_and_kept_for_full_event_profiles(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        checks = ci_jobs()["checks"][1]
        docker = ci_jobs()["docker-lifecycle"][1]
        self.assertRegex(
            workflow,
            r"(?ms)^  push:\n    branches:\n      - dev\n      - main\n  pull_request:\n    branches:\n      - dev\n      - main\n",
        )
        self.assertIn(f"CI_VITEST_EXCLUDE: {DOCKER_TEST}", checks["Test"])
        self.assertIn(f"excluded=\"{DOCKER_TEST}\"", checks[PARALLEL_STEP])
        self.assertIn("process.env.CI_VITEST_EXCLUDE", (ROOT / "vitest.config.ts").read_text(encoding="utf-8"))
        for step_name in ("Acquire wrapper lifecycle test image", "Run production wrapper lifecycle tests"):
            self.assertIn("if: steps.changes.outputs.run_full == 'true'", docker[step_name], step_name)

        cases = (
            ("feature PR to dev", {"event": "pull_request", "pr_base_ref": "dev"}, True),
            ("dev push", {"event": "push", "ref_name": "dev"}, True),
            ("feature PR to main", {"event": "pull_request", "pr_base_ref": "main", "pr_head_ref": "feature/example"}, True),
            ("dev-to-main promotion PR", {
                "event": "pull_request",
                "pr_base_ref": "main",
                "pr_head_ref": "dev",
                "pr_head_sha": "b" * 40,
                "pr_head_repository": "owner/repo",
                "repository": "owner/repo",
            }, False),
            ("main push", {"event": "push", "ref_name": "main"}, True),
        )
        entries = [("M", ["src/helper/score.ts"])]
        for name, context, required in cases:
            with self.subTest(event=name):
                if name == "dev push":
                    with mock.patch.object(ci_validation, "_changed_entries", lambda *_args: entries), mock.patch.object(
                        ci_validation, "_git", lambda *_args: "a" * 40,
                    ):
                        classified = ci_validation.classify_changes(
                            root=Path("."), base="a" * 40, head="b" * 40, **context,
                        )
                else:
                    classified = classify_entries(entries, **context)
                self.assertEqual(classified["runFull"], required)
                # The Docker suite is covered by its acquired-image job exactly when full Standard CI requires tests.
                self.assertIn("if: steps.changes.outputs.run_full == 'true'", docker["Run production wrapper lifecycle tests"])

    def test_docker_images_are_acquired_once_and_consumed_without_fallback_pulls(self):
        ci_workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        ci_steps = ci_jobs()["docker-lifecycle"][1]
        self.assertIn("docker pull \"$DEPLOY_TEST_IMAGE\"", ci_steps["Acquire wrapper lifecycle test image"])
        self.assertIn("DEPLOY_TEST_IMAGE: ${{ vars.DEPLOY_TEST_IMAGE || 'node:20-bookworm' }}", ci_steps["Acquire wrapper lifecycle test image"])
        self.assertIn("DEPLOY_TEST_IMAGE: ${{ vars.DEPLOY_TEST_IMAGE || 'node:20-bookworm' }}", ci_steps["Run production wrapper lifecycle tests"])
        self.assertEqual(ci_workflow.count("docker pull \"$DEPLOY_TEST_IMAGE\""), 1)

        docker_tests = (ROOT / DOCKER_TEST).read_text(encoding="utf-8")
        self.assertNotIn('["pull", image]', docker_tests)
        self.assertEqual(docker_tests.count('"--pull=never"'), docker_tests.count('"run"'))
        self.assertIn('process.env.DEPLOY_TEST_IMAGE ?? "node:20-bookworm"', docker_tests)

        runtime_workflow = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
        public_job = runtime_workflow.split("  public-lifecycle-integration:", 1)[1].split("\n  ssh-delivery-retention-integration:", 1)[0]
        self.assertEqual(public_job.count("docker pull --platform \"$RUNTIME_ARTIFACT_PLATFORM\" \"$RUNTIME_ARTIFACT_IMAGE\""), 1)
        prepare_step = public_job.split("      - name: Prepare isolated integration runner", 1)[1].split("      - name:", 1)[0]
        self.assertIn("docker image inspect \"$RUNTIME_ARTIFACT_IMAGE\" --format '{{.Os}}/{{.Architecture}}'", prepare_step)
        self.assertIn("test \"$(docker image inspect", prepare_step)
        self.assertIn("bash ./scripts/prepare-runtime-artifact-integration.sh", prepare_step)
        self.assertNotIn("Acquire pinned lifecycle runtime image", public_job)
        self.assertEqual(runtime_workflow.count("docker pull --platform \"$RUNTIME_ARTIFACT_PLATFORM\" \"$RUNTIME_ARTIFACT_IMAGE\""), 3)

        docker_boundary = (ROOT / "tests/helpers/docker-test-image-boundary.sh").read_text(encoding="utf-8")
        self.assertIn('DEPLOY_PROD_ARTIFACT_TEST_MODE:-0', docker_boundary)
        self.assertIn('exec "$real_docker" run --pull=never', docker_boundary)

    def test_parallel_build_matches_the_package_build_script(self):
        scripts = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
        self.assertEqual(scripts["build"], "prisma generate && node scripts/compile-typescript.js")
        step = ci_jobs()["checks"][1][PARALLEL_STEP]
        self.assertLess(step.index("npx prisma generate"), step.index("node scripts/compile-typescript.js"))

    def test_only_application_ci_builds_set_the_compiler_heap(self):
        steps = ci_jobs()["checks"][1]
        self.assertIn('        env:\n          CI_TSC_MAX_OLD_SPACE_MB: "2048"\n        run: npm run build\n', steps["Build"])
        self.assertIn("CI_TSC_MAX_OLD_SPACE_MB=2048 node scripts/compile-typescript.js", steps[PARALLEL_STEP])
        # The shipped runtime artifact uses the default.
        for path in ("package.json", "scripts/build-runtime-artifact.sh", ".github/workflows/runtime-artifact.yml"):
            self.assertNotIn("CI_TSC_MAX_OLD_SPACE_MB", (ROOT / path).read_text(encoding="utf-8"), path)

    @unittest.skipUnless(shutil.which("bash"), "bash is required")
    def test_parallel_step_runs_everything_and_selects_exclusions(self):
        for profile, excluded in (
            ("ordinary-smoke", f"{DOCKER_TEST},{READINESS_TEST}"),
            ("full", DOCKER_TEST),
            ("", DOCKER_TEST),
        ):
            code, output = run_parallel_step(profile)
            self.assertEqual(code, 0, output)
            self.assertIn(f"EXCLUDE={excluded}\n", output)
            self.assertIn("HEAP=2048\n", output)
            for ran in ("generate", "lint", "vitest", "build", "tests.test_ci_validation", "tests.test_deploy_prod"):
                self.assertEqual(output.count(f"RAN {ran}\n"), 1, f"{profile}: {ran}\n{output}")

    @unittest.skipUnless(shutil.which("bash"), "bash is required")
    def test_parallel_step_fails_when_any_part_fails(self):
        for failing in ("generate", "lint", "vitest", "build", "tests.test_ci_validation", "tests.test_deploy_prod"):
            code, output = run_parallel_step("ordinary-smoke", failing)
            self.assertNotEqual(code, 0, f"{failing}\n{output}")


class AggregateWorkflowDecisionTests(unittest.TestCase):
    def test_actual_classifier_output_flows_into_aggregate_for_all_profiles(self):
        cases = [
            ({"docs/change.md": "docs\n"}, "pull_request"),
            ({"src/helper/score.ts": "export const score = (value: number) => value + 1;\n", "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n"}, "pull_request"),
            ({"src/prisma.ts": "export const service = true;\n"}, "pull_request"),
            ({"src/helper/ambiguous.ts": "export const ambiguous = true;\n"}, "pull_request", True),
            ({"docs/change.md": "docs\n"}, "push"),
            ({"src/helper/score.ts": "export const score = (value: number) => value + 1;\n", "tests/score.test.ts": "import { score } from '../src/helper/score';\ntest('score', () => expect(score(1)).toBe(2));\n"}, "push"),
            ({"src/prisma.ts": "export const service = true;\n"}, "push"),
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
            code, payload = aggregate_process(**overrides)
            self.assertEqual(code, 0, payload)

    def test_supported_event_and_profile_combinations(self):
        cases = [
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/docs", "PROFILE": "docs-only-pr", "VALIDATION_RUN_FULL": "false", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "docs-only-pr", "ATTEST_RESULT": "skipped", "ARTIFACT_INTEGRITY_RESULT": "skipped", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/ordinary", "PROFILE": "ordinary-application", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/high-risk", "PROFILE": "high-risk-or-unknown", "CLASSIFICATION": "high-risk", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "pull_request", "REF_NAME": "feature/unknown", "PROFILE": "high-risk-or-unknown", "CLASSIFICATION": "unknown", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "full-push", "CLASSIFICATION": "high-risk", "INTEGRATION_PROFILE": "full"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "ordinary-application", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, True),
            ({"EVENT_NAME": "push", "REF_NAME": "main", "PROFILE": "ordinary-application", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, False),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "ordinary-application", "CLASSIFICATION": "high-risk", "INTEGRATION_PROFILE": "ordinary-smoke", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, False),
            ({"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "ordinary-application", "CLASSIFICATION": "ordinary", "INTEGRATION_PROFILE": "ordinary-smoke", "ARTIFACT_INTEGRITY_RESULT": "failure", "PUBLIC_LIFECYCLE_RESULT": "skipped", "SSH_DELIVERY_RESULT": "skipped", "COORDINATOR_RESULT": "skipped"}, False),
            ({"EVENT_NAME": "push", "REF_NAME": "main", "PROFILE": "full-push", "CLASSIFICATION": "docs-only", "INTEGRATION_PROFILE": "full"}, True),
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
        self.assertEqual(runtime.count("(github.ref == 'refs/heads/main' || needs.attest-runtime-artifact.outputs.integration_profile == 'full')"), 3)
        self.assertEqual(runtime.count("retention-days: 14"), 4)
        self.assertNotIn("retention-days: 3\n", runtime)
        self.assertIn("bash ./scripts/runtime-boot-smoke.sh", runtime)
        self.assertEqual(ci.count('--pr-head-sha "$PR_HEAD_SHA"'), 2)
        self.assertNotIn("scenario_pids+=", runtime)
        self.assertIn("if: env.RUNTIME_ARTIFACT_ARTIFACT_CLASS == 'development-runtime-evidence'", runtime)
        self.assertIn("test_real_existing_schema_baseline_and_repeated_deployment", runtime)
        self.assertIn("test_partial_interruption_is_classified_uncertain", runtime)
        self.assertIn("test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback", runtime)
        self.assertIn("test_real_public_lifecycle_migration_interruption_reconciles", runtime)
        self.assertIn("test_real_public_lifecycle_activate_and_restart_with_signed_fixture", runtime)
        self.assertIn("test_real_public_lifecycle_historical_raid_noop_restart_and_legacy_rollback", runtime)

    def test_deployment_lifecycle_changes_select_named_gitlab_linux_integration(self):
        for path in (
            "scripts/durable_artifact_retention.py",
            "scripts/durable_activation_transaction.py",
            "scripts/immutable_runtime_lifecycle.py",
            "scripts/deploy_prod.py",
            "tests/test_durable_activation_transaction_integration.py",
            "tests/test_durable_artifact_retention.py",
            "scripts/verify_runtime_build_dependencies.py",
            "tests/test_runtime_build_dependencies.py",
        ):
            value = classify_entries([("M", [path])])
            self.assertEqual(value["integrationProfile"], ci_validation.FULL_INTEGRATION_PROFILE, path)
            self.assertTrue(ci_validation.deployment_lifecycle_path(path), path)
        self.assertFalse(ci_validation.deployment_lifecycle_path("src/helper/clashTag.ts"))
        self.assertTrue(ci_validation.deployment_lifecycle_path("docs/ci-cd-plan.md"))

        verifier = (ROOT / "scripts/verify-ci.sh").read_text(encoding="utf-8")
        selector = (ROOT / "scripts/gitlab-lifecycle-select.sh").read_text(encoding="utf-8")
        self.assertIn("requires-deployment-lifecycle", selector)
        self.assertNotIn("CC_DEPLOYMENT_LIFECYCLE_ONLY", selector)
        lifecycle = (ROOT / "scripts/verify-deployment-lifecycle.sh").read_text(encoding="utf-8")
        for name in (
            "test_post_activation_rollback_restores_prior_previous_known_good_pointer",
            "test_unknown_or_conflicting_material_is_retained",
            "test_missing_state_requires_explicit_initialization_and_existing_material_is_not_adopted",
            "test_real_existing_schema_baseline_and_repeated_deployment",
            "test_real_docker_historical_failure_and_rename_idempotence",
            "test_real_coordinator_reconciliation_and_interrupted_rollback",
            "test_real_coordinator_subprocess_termination_at_journal_boundaries",
            "test_real_coordinator_failed_rollback_recovers_with_same_authority",
            "test_real_coordinator_three_successive_activations_and_subsequent_rollback",
            "test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary",
            "test_real_public_lifecycle_migration_interruption_reconciles",
            "test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback",
        ):
            self.assertIn(name, lifecycle)
        self.assertIn("CC_REAL_RECEIVER=1", lifecycle)
        self.assertIn("CC_REAL_RUNTIME_LIFECYCLE=1", lifecycle)
        self.assertIn("CC_REAL_MIGRATION_REHEARSAL=1", lifecycle)
        self.assertIn("run_required_unittest.py", lifecycle)
        artifact_job = (ROOT / "scripts/gitlab-lifecycle-artifact.sh").read_text(encoding="utf-8")
        self.assertIn("verify_runtime_build_dependencies.py", artifact_job)

        builder = (ROOT / "scripts/build-runtime-artifact.sh").read_text(encoding="utf-8")
        for option in ("--prepared-node-modules", "--node-modules-abi", "--network none"):
            self.assertIn(option, builder)
        self.assertIn("schema-engine-debian-openssl-3.0.x", builder)
        self.assertIn("libquery_engine-debian-openssl-3.0.x.so.node", builder)

        gitlab_ci = (ROOT / ".gitlab-ci.yml").read_text(encoding="utf-8")
        self.assertIn("gitlab-lifecycle-select.sh", gitlab_ci)
        self.assertNotIn("CC_DEPLOYMENT_LIFECYCLE_ONLY", gitlab_ci)

    def test_deployment_lifecycle_selection_is_risk_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            root, run, commit = git_repository(directory)
            base = commit("README.md", "base\n")
            ordinary = commit("src/helper/clashTag.ts", "export const value = 1;\n")
            self.assertFalse(ci_validation.requires_deployment_lifecycle_integration(root, base, ordinary))
            lifecycle = commit("scripts/immutable_runtime_lifecycle.py", "# lifecycle\n")
            self.assertTrue(ci_validation.requires_deployment_lifecycle_integration(root, ordinary, lifecycle))
            ci_plan = commit("docs/ci-cd-plan.md", "CI lifecycle contract changed\n")
            self.assertEqual(ci_validation.verification_profile(root, "feature", lifecycle, ci_plan), "full")
            self.assertTrue(ci_validation.requires_deployment_lifecycle_integration(root, lifecycle, ci_plan))

    def test_required_unittest_runner_rejects_gated_skip(self):
        environment = dict(os.environ)
        environment.pop("CC_REAL_MIGRATION_REHEARSAL", None)
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts/run_required_unittest.py"),
             "tests.test_migration_compatibility.MigrationCompatibilityContractTests.test_real_existing_schema_baseline_and_repeated_deployment"],
            cwd=ROOT, env=environment, capture_output=True, text=True, check=False, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("may not be skipped", result.stderr)

    def test_gitlab_lifecycle_fixture_is_byte_bound_and_development_only(self):
        import importlib.util

        path = ROOT / "scripts/prepare-deployment-lifecycle-fixture.py"
        spec = importlib.util.spec_from_file_location("deployment_lifecycle_fixture", path)
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            artifact_root = root / "artifact"
            artifact_root.mkdir()
            output_root = root / "fixture"
            source_sha = "a" * 40
            archive_name = f"clashcookies-runtime-{source_sha}.tar.gz"
            archive = artifact_root / archive_name
            archive.write_bytes(b"synthetic exact-head runtime archive")
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            (artifact_root / f"{archive_name}.sha256").write_text(f"{digest}  {archive_name}\n", encoding="utf-8")
            (artifact_root / f"{archive_name}.manifest.json").write_text(json.dumps({
                "source": {"gitSha": source_sha},
                "artifact": {"name": archive_name, "artifactClass": "development-runtime-evidence"},
                "identity": {"deployableRelease": False},
            }), encoding="utf-8")

            service_zip, identity_path = helper.prepare(artifact_root, output_root, source_sha)
            identity = json.loads(identity_path.read_text(encoding="utf-8"))
            self.assertTrue(service_zip.is_file())
            self.assertEqual(identity["source_sha"], source_sha)
            self.assertEqual(identity["archive_sha256"], digest)
            self.assertEqual(identity["artifact_class"], "development-runtime-evidence")
            extracted = helper.verify_and_extract(service_zip, identity_path, root / "reused", source_sha)
            self.assertEqual(extracted.read_bytes(), archive.read_bytes())
            with self.assertRaisesRegex(ValueError, "fixture service ZIP does not match its identity"):
                identity_path.write_text(json.dumps({**identity, "artifact_service_zip_sha256": "0" * 64}), encoding="utf-8")
                helper.verify_and_extract(service_zip, identity_path, root / "rejected", source_sha)


LIFECYCLE_PREFIX = "tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests."
FIXTURE_STARTUP_PREFIX = "tests.test_durable_activation_transaction_integration.LegacyFixtureContainerStartupTests."
BASELINE_PREFIX = "tests.test_migration_compatibility.MigrationCompatibilityContractTests."
# Scenario -> {unittest target: database it runs against}.
LIFECYCLE_SCENARIOS = {
    "migration-activation": {
        FIXTURE_STARTUP_PREFIX + "test_timeout_inspects_and_removes_only_exact_owned_partial_container_then_retries": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_retry_exhaustion_stops_after_two_start_attempts": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_foreign_partial_container_is_never_removed_or_retried": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_fixture_safety_assertion_failure_is_not_retried": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_timeout_recovers_already_running_fixture_using_verified_full_id": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_inspect_full_id_must_match_listed_container_prefix": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_docker_readiness_reports_bounded_runner_resources": "artifact_automatic_migration",
        FIXTURE_STARTUP_PREFIX + "test_docker_readiness_failure_does_not_expose_raw_stderr": "artifact_automatic_migration",
        LIFECYCLE_PREFIX + "test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback": "artifact_automatic_migration",
    },
    "migration-interruption": {
        BASELINE_PREFIX + "test_real_existing_schema_baseline_and_repeated_deployment": "artifact_migration_incumbent",
        BASELINE_PREFIX + "test_partial_interruption_is_classified_uncertain": "artifact_migration_incumbent",
        LIFECYCLE_PREFIX + "test_real_public_lifecycle_migration_interruption_reconciles": "artifact_migration_interruption",
    },
    "partial-history-repair": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_partial_history_after_normalization_recovers": "artifact_partial_repair"},
    "partial-history-roster": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_partial_history_after_schema_repair_recovers": "artifact_partial_roster"},
    "signed-activation": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_activate_and_restart_with_signed_fixture": "artifact_code_only"},
    "raid-noop": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_historical_raid_noop_restart_and_legacy_rollback": "artifact_raid_noop"},
    "host-transition": {"tests.test_host_transition_integration": "artifact_code_only"},
    "interrupted-recovery": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_interrupted_activation_recovery": "artifact_code_only"},
    "interrupted-removal-recovery": {LIFECYCLE_PREFIX + "test_real_public_lifecycle_interrupted_incumbent_removal_recovery": "artifact_code_only"},
}
LIFECYCLE_DATABASES = {
    "migration-activation": {"artifact_migration_incumbent", "artifact_automatic_migration"},
    # The baseline rehearsal reads its own database through CC_MIGRATION_ENV_FILE.
    "migration-interruption": {"artifact_migration_baseline", "artifact_migration_interruption"},
    "partial-history-repair": {"artifact_partial_repair"},
    "partial-history-roster": {"artifact_partial_roster"},
    "signed-activation": {"artifact_code_only"},
    "raid-noop": {"artifact_raid_noop"},
    "host-transition": {"artifact_code_only"},
    "interrupted-recovery": {"artifact_code_only"},
    "interrupted-removal-recovery": {"artifact_code_only"},
}
LIFECYCLE_STEPS = (
    "Initialize verified existing-schema migration baselines",
    "Run mandatory existing-schema baseline migration rehearsal",
    "Run mandatory migration-bearing wrapper lifecycle rehearsal",
    "Run mandatory public lifecycle integration",
)
DEVELOPMENT_CLASS = "development-runtime-evidence"
CANDIDATE_CLASS = "production-candidate-runtime-evidence-v1"


def runtime_job(job_id):
    text = (ROOT / ".github/workflows/runtime-artifact.yml").read_text(encoding="utf-8")
    block = text[text.index(f"\n  {job_id}:\n") + 1:]
    following = re.search(r"(?m)^  [\w-]+:\n", block[block.index("\n") + 1:])
    return block[:block.index("\n") + 1 + following.start()] if following else block


def lifecycle_matrix():
    """The (main, development) matrix entries of the public lifecycle job."""
    match = re.search(r"include: \$\{\{ fromJSON\(github\.ref == 'refs/heads/main' && '(\[.*?\])' \|\| '(\[.*?\])'\) \}\}", runtime_job("public-lifecycle-integration"))
    return json.loads(match.group(1)), json.loads(match.group(2))


def run_lifecycle_leg(scenario, artifact_class=DEVELOPMENT_CLASS):
    """Run one leg's real step scripts, honoring step conditions, with Docker and Python stubbed."""
    steps = {}
    for step in re.split(r"(?m)^      - ", runtime_job("public-lifecycle-integration"))[1:]:
        steps[re.match(r"name: (.+)", step).group(1).strip()] = step
    stubs = r"""
export RUNNER_TEMP="$(mktemp -d)"
trap 'rm -rf "$RUNNER_TEMP"' EXIT
export CC_MIGRATION_ENV_FILE="$RUNNER_TEMP/migration.env"
: > "$CC_MIGRATION_ENV_FILE"
git() {
  if [ "$1" = archive ]; then
    tar -cf - --files-from /dev/null
  else
    echo schema
  fi
}
docker() { echo "DOCKER ${*//$'\n'/ }"; }
python() {
  if [ "$1" = - ]; then
    cat >/dev/null
    for output_path do :; done
    : > "$output_path"
    return 0
  fi
  database="${CC_PREPARED_CANDIDATE_DATABASE_URL##*/}"
  database="${database%%\?*}"
  echo "UNITTEST $database $*"
}
"""
    environment = {
        **os.environ,
        "LIFECYCLE_SCENARIO": scenario,
        "RUNTIME_ARTIFACT_ARTIFACT_CLASS": artifact_class,
        "RUNTIME_ARTIFACT_PLATFORM": "linux/amd64",
        "RUNTIME_ARTIFACT_IMAGE": "image",
        "CC_REAL_RECEIVER": "1",
        "CC_RECEIVER_NETWORK_DISABLED": "1",
        "CC_RUNTIME_ARTIFACT_POSTGRES": "postgres",
        "CC_RUNTIME_ARTIFACT_DOCKER_NETWORK": "network",
        "CC_MIGRATION_RUNTIME_ROOT": "runtime",
        "CC_AUTOMATIC_MIGRATION_DATABASE_URL": "postgresql://postgres:artifact-test-password@postgres:5432/artifact_automatic_migration?schema=public",
        "CC_PREPARED_CANDIDATE_DATABASE_URL": "artifact_migration_incumbent",
        "CC_INTERRUPTION_DATABASE_URL": "artifact_migration_interruption",
        "CC_PUBLIC_LIFECYCLE_DATABASE_URL": "artifact_code_only",
        "CC_RAID_NOOP_DATABASE_URL": "artifact_raid_noop",
        "CC_PARTIAL_REPAIR_DATABASE_URL": "artifact_partial_repair",
        "CC_PARTIAL_ROSTER_DATABASE_URL": "artifact_partial_roster",
    }
    output, executed = "", []
    for name in LIFECYCLE_STEPS:
        step = steps[name]
        condition = re.search(r"(?m)^        if: (.+)$", step)
        if condition:
            expression = condition.group(1).replace("env.RUNTIME_ARTIFACT_ARTIFACT_CLASS", repr(artifact_class)).replace("matrix.scenario", repr(scenario))
            if not eval(expression.replace("&&", " and ").replace("||", " or "), {"__builtins__": {}}):
                continue
        lines = step[step.index("        run: |\n") + len("        run: |\n"):].splitlines()
        script = "\n".join(line[10:] for line in lines if line.startswith("          ") or not line.strip())
        # A script file, because these exceed the Windows command-line limit.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "step.sh"
            path.write_text("set -e\n" + stubs + script + "\n", encoding="utf-8", newline="\n")
            result = subprocess.run(["bash", path.as_posix()], cwd=ROOT, env=environment, text=True, capture_output=True)
        executed.append(name)
        output += result.stdout + result.stderr
        if result.returncode:
            return result.returncode, executed, output
    return 0, executed, output


def unittest_runs(output):
    """[(target, database)] for every unittest invocation a leg made."""
    runs = []
    for line in output.splitlines():
        if line.startswith("UNITTEST "):
            _, database, *arguments = line.split()
            runs.extend((argument, database) for argument in arguments if argument.startswith("tests."))
    return runs


class RuntimeIntegrationShardingTests(unittest.TestCase):
    def test_development_matrix_covers_every_scenario_and_main_keeps_one_unsuffixed_job(self):
        main, development = lifecycle_matrix()
        self.assertEqual([entry["scenario"] for entry in development], list(LIFECYCLE_SCENARIOS))
        self.assertEqual([entry["suffix"] for entry in development], [""] + [f" ({name})" for name in list(LIFECYCLE_SCENARIOS)[1:]])
        self.assertEqual(main, [development[0]])
        self.assertEqual(main[0]["suffix"], "")
        job = runtime_job("public-lifecycle-integration")
        self.assertIn("\n    name: Public lifecycle integration${{ matrix.suffix }}\n", job)
        self.assertIn("\n      fail-fast: false\n", job)
        self.assertIn("\n      LIFECYCLE_SCENARIO: ${{ matrix.scenario }}\n", job)
        self.assertNotIn("continue-on-error", job)
        # The namespace names the PostgreSQL host, so it must fit a DNS label.
        namespace = re.search(r"RUNTIME_ARTIFACT_CI_NAMESPACE: (.+)", job).group(1)
        host = namespace.replace("${{ github.run_id }}", "9" * 14).replace("${{ github.run_attempt }}", "99") + "-postgres"
        self.assertNotIn("${{", host)
        self.assertLessEqual(len(host), 63)

    def test_each_leg_runs_exactly_its_scenario_against_an_initialized_database(self):
        every_run = []
        for scenario, expected in LIFECYCLE_SCENARIOS.items():
            with self.subTest(scenario=scenario):
                code, _, output = run_lifecycle_leg(scenario)
                self.assertEqual(code, 0, output)
                runs = unittest_runs(output)
                self.assertEqual(dict(runs), expected, output)
                every_run.extend(target for target, _ in runs)
                initialized = set(re.findall(r"(?m)^DOCKER exec .* -d (artifact_\w+) ", output))
                self.assertEqual(initialized, LIFECYCLE_DATABASES[scenario], output)
        self.assertCountEqual(every_run, [target for expected in LIFECYCLE_SCENARIOS.values() for target in expected])

    def test_unknown_scenario_fails_closed(self):
        for scenario in ("", "unknown", "signed-activation-typo"):
            with self.subTest(scenario=scenario):
                code, _, output = run_lifecycle_leg(scenario)
                self.assertNotEqual(code, 0, output)
                self.assertEqual(unittest_runs(output), [])

    def test_main_candidate_leg_stays_a_no_op(self):
        main, _ = lifecycle_matrix()
        code, executed, output = run_lifecycle_leg(main[0]["scenario"], CANDIDATE_CLASS)
        self.assertEqual(code, 0, output)
        self.assertEqual(executed, ["Run mandatory public lifecycle integration"])
        self.assertEqual(unittest_runs(output), [])

    def test_every_public_lifecycle_test_is_assigned_to_a_scenario(self):
        source = (ROOT / "tests/test_durable_activation_transaction_integration.py").read_text(encoding="utf-8")
        defined = set(re.findall(r"def (test_real_public_lifecycle_\w+)\(", source))
        assigned = {target.rsplit(".", 1)[1] for expected in LIFECYCLE_SCENARIOS.values() for target in expected if target.startswith(LIFECYCLE_PREFIX)}
        # Not part of required CI before the scenarios were split.
        never_required = {"test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary"}
        self.assertEqual(defined, assigned | never_required)

    def test_every_coordinator_test_runs_in_exactly_one_group(self):
        job = runtime_job("coordinator-integration")
        self.assertEqual(re.findall(r"(?m)^          - group: (\w+)$", job), ["A", "B", "C", "D"])
        assigned = re.findall(r"DurableActivationIntegrationTests\.(test_real_coordinator_\w+)", job)
        source = (ROOT / "tests/test_durable_activation_transaction_integration.py").read_text(encoding="utf-8")
        self.assertCountEqual(assigned, re.findall(r"def (test_real_coordinator_\w+)\(", source))

    def test_aggregate_rejects_any_unsuccessful_integration_group(self):
        events = (
            {},
            {"EVENT_NAME": "push", "REF_NAME": "dev", "PROFILE": "full-push"},
            {"EVENT_NAME": "push", "REF_NAME": "main", "PROFILE": "full-push"},
        )
        for event in events:
            code, output = aggregate_process(**event)
            self.assertEqual(code, 0, output)
            for group in ("PUBLIC_LIFECYCLE_RESULT", "SSH_DELIVERY_RESULT", "COORDINATOR_RESULT"):
                for result in ("failure", "cancelled", "skipped", ""):
                    with self.subTest(event=event, group=group, result=result):
                        code, output = aggregate_process(**event, **{group: result})
                        self.assertNotEqual(code, 0, output)


class RuntimeArtifactProfileTests(unittest.TestCase):
    """A dev pull request is judged by its own changes; everything else stays cumulative."""

    def profile(self, own, *, event="pull_request", pr_base_ref="dev", pr_head_sha=None, delete=()):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout.strip()

            def commit(files, message, removed=()):
                for path, content in files.items():
                    target = root / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(content, encoding="utf-8")
                for path in removed:
                    git("rm", "-q", path)
                git("add", ".")
                git("commit", "-qm", message)
                return git("rev-parse", "HEAD")

            git("init", "-q", "--initial-branch=main")
            git("config", "user.email", "ci-test@example.invalid")
            git("config", "user.name", "CI test")
            main = commit({"README.md": "base\n"}, "main")
            git("update-ref", "refs/remotes/origin/main", main)
            git("checkout", "-qb", "dev")
            # An unpromoted migration that the pull request does not touch.
            dev = commit({"prisma/migrations/1_add/migration.sql": "SELECT 1;\n", "src/services/Old.ts": "old\n"}, "dev")
            git("checkout", "-qb", "feature")
            head = commit(own, "feature", delete)
            git("checkout", "-q", "dev")
            git("merge", "-q", "--no-ff", "-m", "test merge", "feature")
            return runtime_artifact_profile.classify(
                root=root, base=dev, head=git("rev-parse", "HEAD"), event=event, ref_name="x",
                pr_base_ref=pr_base_ref, pr_head_sha=pr_head_sha or head, repository="tonykslee/ClashCookies",
            )

    def assert_profile(self, value, integration, run_full=True):
        self.assertEqual((value["integrationProfile"], value["runFull"]), (integration, run_full), value)

    def test_light_changes_skip_lifecycle_despite_unpromoted_migration(self):
        for own in ({"src/commands/Todo.ts": "x\n"}, {"ops/legal-pages/index.html": "x\n", "ops/legal-pages/home.css": "x\n"},
                    {"ops/legal-pages/README.md": "x\n"}):
            with self.subTest(own=list(own)):
                value = self.profile(own)
                self.assert_profile(value, "ordinary-smoke")
                self.assertEqual((value["profile"], value["classification"]), ("ordinary-application", "ordinary"))
                self.assertEqual(aggregate_process(
                    PROFILE=value["profile"], CLASSIFICATION=value["classification"], INTEGRATION_PROFILE="ordinary-smoke",
                    PUBLIC_LIFECYCLE_RESULT="skipped", SSH_DELIVERY_RESULT="skipped", COORDINATOR_RESULT="skipped")[0], 0)
        self.assert_profile(self.profile({"docs/note.md": "x\n"}), "docs-only-pr", run_full=False)

    def test_risky_or_unproven_changes_keep_the_full_set(self):
        for own in ({"prisma/schema.prisma": "x\n"}, {"scripts/deploy_prod.py": "x\n"},
                    {"ops/legal-pages/account-route.caddy.fragment": "x\n"},
                    {"src/commands/Todo.ts": "x\n", ".github/workflows/runtime-artifact.yml": "x\n"}):
            with self.subTest(own=list(own)):
                self.assert_profile(self.profile(own), "full")
        self.assert_profile(self.profile({"src/commands/Todo.ts": "x\n"}, delete=("src/services/Old.ts",)), "full")
        self.assert_profile(self.profile({"src/commands/Todo.ts": "x\n"}, pr_head_sha="0" * 40), "full")

    def test_promotion_and_dev_push_stay_cumulative(self):
        self.assert_profile(self.profile({"src/commands/Todo.ts": "x\n"}, pr_base_ref="main"), "full")
        self.assert_profile(self.profile({"src/commands/Todo.ts": "x\n"}, event="push"), "full")

    def test_workflow_uses_the_own_change_profile(self):
        build = runtime_job("build-runtime-artifact")
        self.assertIn("python scripts/runtime_artifact_profile.py", build)
        self.assertIn('--pr-head-sha "$RUNTIME_ARTIFACT_PR_HEAD_SHA"', build)


if __name__ == "__main__":
    unittest.main()
