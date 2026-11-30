from __future__ import annotations

import copy
import json
from pathlib import Path
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import production_candidate_handoff as handoff
import runtime_artifact_provenance as provenance


SOURCE_SHA = "1" * 40
RUN_ID = 45506759751
RUN_ATTEMPT = 2


def candidate_evidence() -> dict[str, object]:
    identity = {
        "repository": provenance.RELEASE_REPOSITORY,
        "repositoryId": provenance.RELEASE_REPOSITORY_ID,
        "repositoryOwnerId": provenance.RELEASE_REPOSITORY_OWNER_ID,
        "sourceRef": provenance.RELEASE_SOURCE_REF,
        "sourceSha": SOURCE_SHA,
        "event": provenance.RELEASE_EVENT,
        "producerWorkflow": provenance.RELEASE_PRODUCER_WORKFLOW,
        "producerRevision": "2" * 40,
        "signerWorkflow": provenance.RELEASE_SIGNER_WORKFLOW,
        "signerRevision": "2" * 40,
        "runId": RUN_ID,
        "runAttempt": RUN_ATTEMPT,
        "artifactId": 456,
        "artifactName": provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT),
        "artifactClass": provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        "artifactServiceZipSha256": "3" * 64,
        "artifactServiceZipBytes": 10,
        "archiveName": f"clashcookies-runtime-{SOURCE_SHA}.tar.gz",
        "archiveSha256": "4" * 64,
        "archiveBytes": 10,
        "platform": provenance.RELEASE_PLATFORM,
        "image": provenance.RELEASE_IMAGE,
        "imageDigest": provenance.RELEASE_IMAGE.split("@", 1)[1],
        "authorizationContext": provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
    }
    return {
        "contract": provenance.CANDIDATE_EVIDENCE_CONTRACT,
        "version": provenance.CANDIDATE_EVIDENCE_VERSION,
        "authoritative": False,
        "productionEligible": False,
        "authorizationRequired": True,
        "bearerCredential": False,
        "identity": identity,
        "selection": {
            "byteVerified": True,
            "artifactServiceZipSha256": identity["artifactServiceZipSha256"],
            "archiveSha256": identity["archiveSha256"],
        },
        "authenticatedProvenance": {"authenticated": True},
        "validation": {"sha256": identity["archiveSha256"]},
    }


class ProductionCandidateHandoffTests(unittest.TestCase):
    def gates(self, **overrides: str) -> dict[str, str]:
        values = {name: "success" for name in handoff.GATE_NAMES}
        values.update(overrides)
        return values

    def test_handoff_requires_all_validation_groups_and_preserves_non_authority(self) -> None:
        result = handoff.build_handoff(
            candidate_evidence(),
            source_sha=SOURCE_SHA,
            source_ref="refs/heads/main",
            event="push",
            run_id=str(RUN_ID),
            run_attempt=str(RUN_ATTEMPT),
            gate_results=self.gates(),
        )
        self.assertFalse(result["authoritative"])
        self.assertFalse(result["productionEligible"])
        self.assertTrue(result["authorizationRequired"])
        self.assertFalse(result["activationAuthorized"])
        self.assertEqual(result["run"]["sourceSha"], SOURCE_SHA)
        self.assertEqual(result["run"]["validationGates"], self.gates())
        self.assertEqual(len(result["candidateIdentitySha256"]), 64)

    def test_failed_or_incomplete_validation_cannot_create_handoff(self) -> None:
        for gates in (self.gates(**{"public-lifecycle-integration": "failure"}), {"artifact-integrity-validation": "success"}):
            with self.subTest(gates=gates), self.assertRaisesRegex(handoff.HandoffError, "validation"):
                handoff.build_handoff(candidate_evidence(), source_sha=SOURCE_SHA, source_ref="refs/heads/main", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=gates)

    def test_non_main_and_identity_substitution_are_rejected(self) -> None:
        with self.assertRaisesRegex(handoff.HandoffError, "main"):
            handoff.build_handoff(candidate_evidence(), source_sha=SOURCE_SHA, source_ref="refs/heads/dev", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=self.gates())
        substituted = copy.deepcopy(candidate_evidence())
        substituted["identity"]["sourceSha"] = "9" * 40
        substituted["identity"]["archiveName"] = "clashcookies-runtime-" + "9" * 40 + ".tar.gz"
        with self.assertRaisesRegex(handoff.HandoffError, "source SHA"):
            handoff.build_handoff(substituted, source_sha=SOURCE_SHA, source_ref="refs/heads/main", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=self.gates())

    def test_cli_writes_exact_handoff_record(self) -> None:
        with self.subTest("schema is JSON"), __import__("tempfile").TemporaryDirectory() as directory:
            root = Path(directory)
            evidence_path = root / "candidate.json"
            output_path = root / "handoff.json"
            evidence_path.write_text(json.dumps(candidate_evidence()), encoding="utf-8")
            args = [
                sys.executable,
                str(ROOT / "scripts" / "production_candidate_handoff.py"),
                "--candidate-evidence", str(evidence_path),
                "--output", str(output_path),
                "--source-sha", SOURCE_SHA,
                "--source-ref", "refs/heads/main",
                "--event", "push",
                "--run-id", str(RUN_ID),
                "--run-attempt", str(RUN_ATTEMPT),
            ]
            for gate in handoff.GATE_NAMES:
                args.extend([f"--{gate}-result", "success"])
            import subprocess
            completed = subprocess.run(args, cwd=ROOT, capture_output=True, text=True, check=False)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(json.loads(output_path.read_text(encoding="utf-8"))["run"]["attempt"], RUN_ATTEMPT)


if __name__ == "__main__":
    unittest.main()
