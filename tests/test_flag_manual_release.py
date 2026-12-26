"""A dev -> main promotion PR gets informational migration evidence."""

from __future__ import annotations

from pathlib import Path
import subprocess
import tempfile
import unittest

from scripts import flag_manual_release as flag

REPO = "owner/repo"
PR = 7
BASE = f"/repos/{REPO}"
MIGRATION = "20260101000000_initial"
ADDED = "20260201000000_add_thing"


class FakeGitHub:
    """The REST calls the flag makes, with GitHub's status codes."""

    def __init__(self, released_sha: str | None) -> None:
        self.released_sha = released_sha
        self.labels: set[str] = set()
        self.comments: list[dict] = []
        self.writes: list[str] = []

    def __call__(self, method: str, path: str, body: dict | None = None):
        if method != "GET":
            self.writes.append(f"{method} {path}")
        if method == "GET" and path.startswith(f"{BASE}/actions/workflows/deploy-prod.yml/runs?"):
            runs = [] if self.released_sha is None else [{"head_sha": self.released_sha, "conclusion": "success", "head_branch": "main"}]
            return 200, {"workflow_runs": runs}
        if method == "GET" and path.startswith(f"{BASE}/issues/{PR}/comments?"):
            return 200, self.comments if path.endswith("&page=1") else []
        if method == "POST" and path == f"{BASE}/labels":
            return 201, {}
        if method == "POST" and path == f"{BASE}/issues/{PR}/labels":
            self.labels.update(body["labels"])
            return 200, []
        if method == "DELETE" and path.startswith(f"{BASE}/issues/{PR}/labels/"):
            label = path.rsplit("/", 1)[1]
            if label not in self.labels:
                return 404, {}
            self.labels.remove(label)
            return 200, []
        if method == "POST" and path == f"{BASE}/issues/{PR}/comments":
            self.comments.append({"id": len(self.comments) + 1, "body": body["body"], "user": {"login": "github-actions[bot]"}})
            return 201, {}
        if method == "PATCH" and path.startswith(f"{BASE}/issues/comments/"):
            next(item for item in self.comments if item["id"] == int(path.rsplit("/", 1)[1]))["body"] = body["body"]
            return 200, {}
        raise AssertionError(f"unexpected call {method} {path}")


class FlagManualReleaseTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q")
        self.write("prisma/schema.prisma", "model A {}\n")
        self.write(f"prisma/migrations/{MIGRATION}/migration.sql", "SELECT 1;\n")
        self.released = self.commit()

    def git(self, *arguments: str) -> str:
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
        return subprocess.run(["git", *identity, *arguments], cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path: str, content: str) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    def commit(self) -> str:
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "change")
        return self.git("rev-parse", "HEAD")

    def run_flag(self, github: FakeGitHub) -> int:
        return flag.run(self.root, REPO, PR, "HEAD", github)

    def test_new_migration_labels_the_promotion_and_explains_the_limit(self) -> None:
        self.write(f"prisma/migrations/{ADDED}/migration.sql", "SELECT 2;\n")
        self.commit()
        github = FakeGitHub(self.released)

        self.assertEqual(self.run_flag(github), 0)

        self.assertEqual(github.labels, {flag.LABEL})
        body = github.comments[0]["body"]
        self.assertIn(ADDED, body)
        self.assertIn(self.released, body)
        self.assertIn("does not claim that activation is safe", body)
        self.assertIn("ordinary automatic release path", body)
        self.assertIn("no live-schema check", body)

    def test_migration_merged_to_main_but_never_released_is_still_flagged(self) -> None:
        self.write(f"prisma/migrations/{ADDED}/migration.sql", "SELECT 2;\n")
        self.commit()  # already on main; its release was refused
        self.write("src/later.ts", "export {};\n")
        self.commit()
        github = FakeGitHub(self.released)

        self.run_flag(github)

        self.assertIn(ADDED, github.comments[0]["body"])

    def test_schema_only_change_is_flagged(self) -> None:
        self.write("prisma/schema.prisma", "model B {}\n")
        self.commit()
        github = FakeGitHub(self.released)

        self.run_flag(github)

        self.assertEqual(github.labels, {flag.LABEL})
        self.assertIn("`prisma/schema.prisma` changed", github.comments[0]["body"])

    def test_edited_and_removed_migrations_are_named(self) -> None:
        self.write(f"prisma/migrations/{ADDED}/migration.sql", "SELECT 2;\n")
        released = self.commit()
        self.write(f"prisma/migrations/{MIGRATION}/migration.sql", "SELECT 3;\n")
        (self.root / f"prisma/migrations/{ADDED}/migration.sql").unlink()
        self.commit()
        github = FakeGitHub(released)

        self.run_flag(github)

        body = github.comments[0]["body"]
        self.assertIn(f"Released migrations edited: `{MIGRATION}`", body)
        self.assertIn(f"Released migrations removed: `{ADDED}`", body)

    def test_code_only_promotion_is_left_alone(self) -> None:
        self.write("src/later.ts", "export {};\n")
        self.commit()
        github = FakeGitHub(self.released)

        self.assertEqual(self.run_flag(github), 0)

        self.assertEqual((github.labels, github.comments), (set(), []))

    def test_flag_is_cleared_once_nothing_is_pending(self) -> None:
        self.write(f"prisma/migrations/{ADDED}/migration.sql", "SELECT 2;\n")
        head = self.commit()
        github = FakeGitHub(self.released)
        self.run_flag(github)
        github.released_sha = head  # the release has now activated it

        self.assertEqual(self.run_flag(github), 0)

        self.assertEqual(github.labels, set())
        self.assertEqual(len(github.comments), 1)
        self.assertIn("No pending database migration was detected", github.comments[0]["body"])
        self.assertIn("does not show that an automatic release will succeed", github.comments[0]["body"])

    def test_legacy_manual_label_is_removed_when_migration_is_routed(self) -> None:
        self.write(f"prisma/migrations/{ADDED}/migration.sql", "SELECT 2;\n")
        self.commit()
        github = FakeGitHub(self.released)
        github.labels.add(flag.LEGACY_LABEL)

        self.run_flag(github)

        self.assertEqual(github.labels, {flag.LABEL})
        self.assertIn(f"DELETE {BASE}/issues/{PR}/labels/{flag.LEGACY_LABEL}", github.writes)

    def test_a_person_quoting_the_marker_is_not_overwritten(self) -> None:
        self.write("prisma/schema.prisma", "model B {}\n")
        self.commit()
        github = FakeGitHub(self.released)
        github.comments.append({"id": 1, "body": flag.MARKER, "user": {"login": "someone"}})

        self.run_flag(github)

        self.assertEqual(github.comments[0]["body"], flag.MARKER)
        self.assertEqual(len(github.comments), 2)

    def test_unknown_released_revision_flags_and_fails_the_job(self) -> None:
        for released in (None, "0" * 40):
            with self.subTest(released=released):
                github = FakeGitHub(released)

                self.assertEqual(self.run_flag(github), 1)

                self.assertEqual(github.labels, {flag.LABEL})
                self.assertIn("could not be determined", github.comments[0]["body"])

    def test_a_refused_label_write_fails_the_job(self) -> None:
        self.write("prisma/schema.prisma", "model B {}\n")
        self.commit()
        github = FakeGitHub(self.released)

        def refused(method, path, body=None):
            return (403, {}) if method == "POST" else github(method, path, body)

        with self.assertRaises(flag.FlagError):
            flag.run(self.root, REPO, PR, "HEAD", refused)


if __name__ == "__main__":
    unittest.main()
