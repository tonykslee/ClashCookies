import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts.check_integration_test_preservation import check, load_justifications, test_names as extract_test_names


class IntegrationTestPreservationTests(unittest.TestCase):
    def test_extracts_direct_parameterized_and_conditional_test_names(self):
        """Cover test declaration forms used in the TypeScript and Python suites."""
        self.assertEqual(
            extract_test_names(
                'it("direct case", () => {});\n'
                'it.each([[1], [2]])("parameterized %s", () => {});\n'
                'it.skipIf(false)("conditional case", () => {});\n'
                'def test_python_case(self): pass\n'
            ),
            {"direct case", "parameterized %s", "conditional case", "test_python_case"},
        )

    def setUp(self):
        """Create a disposable Git history with one baseline test file."""
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.run_git("init", "-q")
        self.run_git("config", "user.name", "Test")
        self.run_git("config", "user.email", "test@example.invalid")
        (self.root / "tests").mkdir()
        self.write("tests/slice.test.ts", 'test("keeps wallet scoped", () => {});\n')
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "base")
        self.base = self.run_git("rev-parse", "HEAD")

    def tearDown(self):
        """Remove the disposable repository after each scenario."""
        self.temp.cleanup()

    def write(self, path, content):
        """Write fixture content beneath the temporary repository root."""
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    def run_git(self, *args):
        """Run a Git command against the scenario's disposable repository."""
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def test_detects_missing_case_from_source_head(self):
        """Reject an integration candidate that silently drops a source test."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("drops stale confirmation", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "source slice")
        source = self.run_git("rev-parse", "HEAD")
        self.write("tests/slice.test.ts", 'test("keeps wallet scoped", () => {});\n')
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "integrate but lose test")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [source], set(), self.root), [
            f"{source}: tests/slice.test.ts: drops stale confirmation"
        ])

    def test_accepts_missing_case_only_with_reviewed_justification(self):
        """Allow a removed source test when its replacement has a recorded reason."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("drops stale confirmation", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "source slice")
        source = self.run_git("rev-parse", "HEAD")
        self.write("tests/slice.test.ts", 'test("keeps wallet scoped", () => {});\n')
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "intentional replacement")
        candidate = self.run_git("rev-parse", "HEAD")
        justification = self.root / "justifications.tsv"
        justification.write_text(
            f"{source}\ttests/slice.test.ts\tdrops stale confirmation\treplaced by the combined lifecycle case\n",
            encoding="utf-8",
        )

        self.assertEqual(
            check(self.base, candidate, [source], load_justifications(str(justification)), self.root), []
        )

    def test_detects_missing_entire_source_test_file(self):
        """Reject an integration candidate that omits a source test file."""
        self.write("tests/new.test.ts", 'test("new behavior", () => {});\n')
        self.run_git("add", "tests/new.test.ts")
        self.run_git("commit", "-qm", "add test file")
        source = self.run_git("rev-parse", "HEAD")
        self.run_git("rm", "tests/new.test.ts")
        self.run_git("commit", "-qm", "drop test file")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [source], set(), self.root), [
            f"{source}: tests/new.test.ts (test file missing)"
        ])

    def test_two_dependent_source_slices_pass_on_one_combined_candidate(self):
        """Accept dependent source refs when the candidate keeps both test slices."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("first slice", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "first slice")
        first_source = self.run_git("rev-parse", "HEAD")
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("first slice", () => {});\ntest("dependent slice", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "dependent slice")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [first_source, candidate], set(), self.root), [])

    def test_source_removal_requires_a_reviewed_reason_when_candidate_also_loses_case(self):
        """Require a reason when both source and candidate omit a prior test case."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("old behavior", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "base with old case")
        base = self.run_git("rev-parse", "HEAD")
        self.write("tests/slice.test.ts", 'test("keeps wallet scoped", () => {});\n')
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "remove case in source")
        source = self.run_git("rev-parse", "HEAD")
        candidate = source

        self.assertEqual(check(base, candidate, [source], set(), self.root), [
            f"{source}: tests/slice.test.ts: removed test old behavior needs justification"
        ])


if __name__ == "__main__":
    unittest.main()
