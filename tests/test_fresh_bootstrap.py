"""Database-free checks for the fresh bootstrap (#2216). Real PostgreSQL behavior is covered by
scripts/verify_fresh_bootstrap.py."""

import hashlib
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fresh_bootstrap as fresh  # noqa: E402
import verify_fresh_bootstrap as verify  # noqa: E402


class FreshBootstrapTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.prisma = verify.committed_prisma(Path(cls.temporary.name))

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def test_committed_boundary_migrations_match_their_pins(self):
        fresh.verify_pinned(self.prisma)

    def test_step_sql_is_fixed_for_the_pinned_files(self):
        # A changed digest means a compatibility step changed: review it, then update this value.
        steps = fresh.current_war_step() + fresh.war_attacks_step() + fresh.cwl_view_step(self.prisma)
        self.assertEqual(hashlib.sha256(steps.encode()).hexdigest(), "2311c6979cc706850079a239cc9f301bb5f2a4e6afe5461498cb2fa1eac7891e")

    def test_steps_never_write_migration_history(self):
        for step in (fresh.current_war_step(), fresh.war_attacks_step()):
            self.assertNotRegex(step, r'(INSERT INTO|UPDATE|DELETE FROM)\s+(public\.)?"_prisma_migrations"')
        self.assertNotRegex(fresh.cwl_view_step(self.prisma).split("CREATE VIEW")[0], r"INSERT|UPDATE|DELETE")

    def test_server_url_must_be_loopback_without_database_or_query(self):
        fresh.parse_server_url("postgresql://u:p@127.0.0.1:5432")
        for url in ("postgresql://u@db.example.com:5432", "postgresql://u@127.0.0.1:5432/app",
                    "postgresql://u@127.0.0.1:5432?host=db.example.com", "postgresql://127.0.0.1:5432"):
            with self.subTest(url=url), self.assertRaises(fresh.BootstrapRefused):
                fresh.parse_server_url(url)

    def test_identity_must_match_and_come_from_the_command_line(self):
        server_id = "cc-disposable-" + "a" * 32
        fresh.check_identity(server_id, f"{server_id}|command line")
        for reported in (f"{server_id}|configuration file", "production|command line", ""):
            with self.subTest(reported=reported), self.assertRaises(fresh.BootstrapRefused):
                fresh.check_identity(server_id, reported)
        with self.assertRaises(fresh.BootstrapRefused):
            fresh.check_identity("production", "production|command line")

    def test_acceptance_fails_on_missing_objects_and_passes_only_on_a_classified_diff(self):
        self.assertEqual(verify.acceptance_findings("-- This is an empty migration.\n", {}), [])
        drift = ('ALTER TABLE "A" DROP CONSTRAINT "kept_fkey";\nCREATE TABLE "T" ("id" TEXT);\n'
                 'CREATE INDEX "T_idx" ON "T"("id");\nCREATE UNIQUE INDEX "A_key" ON "A"("id");\n'
                 'ALTER TABLE "A" ADD CONSTRAINT "kept_fkey" FOREIGN KEY ("x") REFERENCES "B"("y");\n'
                 'ALTER TABLE "A" ADD CONSTRAINT "new_fkey" FOREIGN KEY ("z") REFERENCES "B"("y");\n')
        everything = {statement: "historical_discrepancy" for statement in verify.drift_statements(drift)}
        # Classifying a statement never excuses a missing object.
        self.assertEqual(verify.acceptance_findings(drift, everything),
                         ["missing table: T", "missing foreign key: new_fkey", "missing index: A_key"])

    def test_verdict_never_calls_deferred_decisions_resolved(self):
        self.assertEqual(verify.acceptance_verdict(["missing index: x"], ["d"]), "FAILED")
        self.assertIn("NOT FULLY RESOLVED", verify.acceptance_verdict([], ["d"]))
        self.assertEqual(verify.acceptance_verdict([], []), "PASSED (fully resolved)")

    def test_new_or_stale_drift_is_a_finding(self):
        rename = 'ALTER INDEX "old" RENAME TO "new";'
        self.assertEqual(verify.acceptance_findings(rename, {}), [f"unclassified drift: {rename.rstrip(';')}"])
        self.assertEqual(verify.acceptance_findings(rename, {rename.rstrip(";"): "historical_discrepancy"}), [])
        stale = verify.acceptance_findings("-- empty\n", {rename.rstrip(";"): "historical_discrepancy"})
        self.assertTrue(stale[0].startswith("stale classification"))

    def test_classification_manifest_is_well_formed_and_holds_no_missing_object(self):
        classes = json.loads(verify.CLASSIFICATION.read_text("utf-8"))["classes"]
        self.assertEqual(set(classes), {*verify.ACCEPTED_CLASSES, verify.DEFERRED_CLASS})
        mapping = verify.load_classification()  # raises when a statement is classified twice
        self.assertEqual(len(mapping), sum(len(v) for v in classes.values()))
        self.assertEqual(verify.acceptance_findings("\n".join(s + ";" for s in mapping), mapping), [])
        self.assertTrue(all(not re.match(r"(CREATE TABLE|CREATE (UNIQUE )?INDEX)", s) for s in mapping))

    def test_repair_migration_is_guarded(self):
        sql = (self.prisma / "migrations" / verify.REPAIR / "migration.sql").read_text("utf-8")
        for name in (*verify.REPAIR_INDEXES, verify.REPAIR_FK):
            self.assertIn(name, sql)
        self.assertRegex(sql, r"RAISE EXCEPTION")
        self.assertNotRegex(sql, r"(?i)\b(DROP|TRUNCATE)\b|DELETE\s+FROM|UPDATE\s+\"|INSERT\s+INTO")  # never rewrites or removes data
        self.assertNotRegex(sql, r"(?i)(TABLE|INDEX)\s+IF NOT EXISTS")  # a same-named object of another shape must fail, not be skipped

if __name__ == "__main__":
    unittest.main()
