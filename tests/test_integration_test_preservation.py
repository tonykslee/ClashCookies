import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from scripts.check_integration_test_preservation import (
    check,
    load_justifications,
    test_declarations as extract_test_declarations,
)


class IntegrationTestPreservationTests(unittest.TestCase):
    def test_counts_direct_parameterized_python_and_skipped_declarations(self):
        """Keep formats and active versus skipped states distinct in the multiset."""
        declarations = extract_test_declarations(
            'it("duplicate", () => {});\n'
            'it("duplicate", () => {});\n'
            'it.skip("disabled", () => {});\n'
            'it.each([[1], [2]])("row %s", () => {});\n'
            'it.skipIf(false)("conditional", () => {});\n'
            'def test_python_case(self): pass\n'
        )
        self.assertEqual(declarations[("direct", "duplicate", "active")], 2)
        self.assertEqual(declarations[("direct", "disabled", "skipped")], 1)
        self.assertEqual(declarations[("each", "row %s", "active")], 1)
        self.assertEqual(declarations[("direct", "conditional", "conditional")], 1)
        self.assertEqual(declarations[("python", "test_python_case", "active")], 1)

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

    def run_checker(self, *args):
        """Run the preservation command-line interface against this fixture repository."""
        checker = Path(__file__).resolve().parents[1] / "scripts/check_integration_test_preservation.py"
        return subprocess.run(
            [sys.executable, str(checker), *args], cwd=self.root, text=True, capture_output=True, check=False
        )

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
            f"{source}: tests/slice.test.ts: drops stale confirmation (1 declaration missing)"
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
            'test("keeps wallet scoped", () => {});\n'
            'test("first slice", () => {});\n'
            'test("dependent slice", () => {});\n',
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

    def test_detects_loss_of_one_duplicate_named_declaration(self):
        """Count declarations so one of two identically named source cases cannot vanish silently."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\n'
            'test("duplicate case", () => {});\ntest("duplicate case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "source duplicate cases")
        source = self.run_git("rev-parse", "HEAD")
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\ntest("duplicate case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "lose duplicate case")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [source], set(), self.root), [
            f"{source}: tests/slice.test.ts: duplicate case (1 declaration missing)"
        ])
        result = self.run_checker(
            "--base", self.base, "--candidate", candidate, "--source", source
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("duplicate case (1 declaration missing)", result.stderr)

    def test_detects_active_case_converted_to_direct_skip(self):
        """Treat an active source test changed to it.skip as lost coverage."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\nit("active case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "active source case")
        source = self.run_git("rev-parse", "HEAD")
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\nit.skip("active case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "skip source case")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [source], set(), self.root), [
            f"{source}: tests/slice.test.ts: active case (1 active declaration converted to skipped)"
        ])

    def test_preserves_conditional_skip_as_conditional_not_definitely_skipped(self):
        """Do not infer that a skipIf condition evaluates to true on every platform."""
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\nit("active case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "active source case")
        source = self.run_git("rev-parse", "HEAD")
        self.write(
            "tests/slice.test.ts",
            'test("keeps wallet scoped", () => {});\nit.skipIf(false)("active case", () => {});\n',
        )
        self.run_git("add", "tests/slice.test.ts")
        self.run_git("commit", "-qm", "conditional case")
        candidate = self.run_git("rev-parse", "HEAD")

        self.assertEqual(check(self.base, candidate, [source], set(), self.root), [])

    def test_rejects_invalid_candidate_even_when_source_has_no_test_changes(self):
        """Validate refs before relying on the changed-test path list."""
        with self.assertRaisesRegex(ValueError, "candidate ref does not resolve"):
            check(self.base, "missing-candidate-ref", [self.base], set(), self.root)
        result = self.run_checker(
            "--base", self.base, "--candidate", "missing-candidate-ref", "--source", self.base
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("candidate ref does not resolve", result.stderr)

    def test_rejects_invalid_source_even_when_no_test_paths_would_be_checked(self):
        """Validate every source ref before looking for changed test files."""
        with self.assertRaisesRegex(ValueError, "source ref does not resolve"):
            check(self.base, self.base, ["missing-source-ref"], set(), self.root)


if __name__ == "__main__":
    unittest.main()
