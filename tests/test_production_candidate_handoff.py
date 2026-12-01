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
        "authorizationContext": provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        "identity": identity,
        "selection": {
            "byteVerified": True,
            "artifactServiceZipSha256": identity["artifactServiceZipSha256"],
            "archiveSha256": identity["archiveSha256"],
        },
        "authenticatedProvenance": {"authenticated": True},
        "validation": {"sha256": identity["archiveSha256"]},
    }


def producer_candidate_evidence() -> dict[str, object]:
    """Build the exact evidence shape emitted by the canonical producer."""
    request = provenance.ArtifactSelectionRequest(
        repository=provenance.RELEASE_REPOSITORY,
        repository_id=provenance.RELEASE_REPOSITORY_ID,
        repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        source_ref=provenance.RELEASE_SOURCE_REF,
        source_sha=SOURCE_SHA,
        event=provenance.RELEASE_EVENT,
        signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
        signer_revision="2" * 40,
        run_id=RUN_ID,
        run_attempt=RUN_ATTEMPT,
        artifact_name=provenance.expected_artifact_name(RUN_ID, RUN_ATTEMPT),
        artifact_class=provenance.PRODUCTION_CANDIDATE_ARTIFACT_CLASS,
        archive_name=f"clashcookies-runtime-{SOURCE_SHA}.tar.gz",
        platform=provenance.RELEASE_PLATFORM,
        image=provenance.RELEASE_IMAGE,
        image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
        authorization_context=provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT,
        run_head_repository=provenance.RELEASE_REPOSITORY,
        run_head_repository_id=provenance.RELEASE_REPOSITORY_ID,
        run_head_repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        run_head_ref=provenance.RELEASE_SOURCE_REF,
        run_head_sha=SOURCE_SHA,
        pull_request_number=None,
        pull_request_head_sha=None,
        pull_request_head_ref=None,
        pull_request_base_sha=None,
        pull_request_base_ref=None,
        producer_revision="2" * 40,
    )
    selection = provenance.ExactArtifactSelection(
        artifact_id=456,
        artifact_name=request.artifact_name,
        artifact_service_zip_sha256="3" * 64,
        artifact_service_zip_bytes=10,
        archive_name=request.archive_name,
        archive_sha256="4" * 64,
        archive_bytes=10,
        byte_verified=True,
    )
    diagnostic = {
        "contract": provenance.PROVENANCE_CONTRACT,
        "contractVersion": provenance.PROVENANCE_CONTRACT_VERSION,
        "status": "verified-provenance-only",
        "authenticated": True,
        "subject": {"name": request.archive_name, "sha256": selection.archive_sha256, "bytes": selection.archive_bytes, "artifactClass": request.artifact_class},
        "source": {"repository": request.repository, "repositoryId": request.repository_id, "ref": request.source_ref, "gitSha": request.source_sha, "event": request.event},
        "signer": {"workflow": request.signer_workflow, "revision": request.signer_revision, "runner": provenance.GITHUB_HOSTED_RUNNER},
        "run": {"id": request.run_id, "attempt": request.run_attempt},
        "build": {"platform": request.platform, "image": request.image, "imageDigest": request.image_digest},
        "verification": {field: True for field in ("subjectDigestAuthenticated", "certificateClaimsAuthenticated", "predicateClaimsWorkflowControlled", "runMetadataIndependentlyChecked")},
        "productionEligibility": {"eligible": False, "authoritative": False},
    }
    return provenance.build_candidate_evidence(
        request,
        selection,
        diagnostic,
        {"sha256": selection.archive_sha256, "archiveBytes": selection.archive_bytes, "sourceSha": request.source_sha, "authenticatedProvenance": diagnostic, "measurements": {"elapsedMs": 1}},
    )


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

    def test_handoff_consumes_canonical_producer_evidence_and_requires_selection_context(self) -> None:
        evidence = producer_candidate_evidence()
        self.assertNotIn("authorizationContext", evidence["identity"])
        result = handoff.build_handoff(evidence, source_sha=SOURCE_SHA, source_ref="refs/heads/main", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=self.gates())
        self.assertEqual(result["candidateEvidence"]["authorizationContext"], provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT)
        for mutation in ("missing", "invalid", "substituted"):
            candidate = copy.deepcopy(evidence)
            if mutation == "missing":
                candidate.pop("authorizationContext")
            elif mutation == "invalid":
                candidate["authorizationContext"] = "ci-selection-only"
            else:
                candidate["authorizationContext"] = provenance.OWNER_APPROVED_CANDIDATE_AUTHORIZATION_CONTEXT
            with self.subTest(mutation=mutation), self.assertRaisesRegex(handoff.HandoffError, "authorization context"):
                handoff.build_handoff(candidate, source_sha=SOURCE_SHA, source_ref="refs/heads/main", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=self.gates())

        contradictory = copy.deepcopy(evidence)
        contradictory["identity"]["authorizationContext"] = "ci-selection-only"
        with self.assertRaisesRegex(handoff.HandoffError, "contradictory"):
            handoff.build_handoff(contradictory, source_sha=SOURCE_SHA, source_ref="refs/heads/main", event="push", run_id=str(RUN_ID), run_attempt=str(RUN_ATTEMPT), gate_results=self.gates())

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
