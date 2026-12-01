#!/usr/bin/env python3
"""Create the non-authoritative handoff record for a completed main push.

This is deliberately a small workflow boundary.  It does not authorize,
deliver, prepare, or activate a production runtime.  It only makes the exact
candidate evidence discoverable after every mandatory validation group has
passed; the owner-local intake still re-verifies the completed run and signs
separate delivery and activation authorizations.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from typing import Any

import durable_artifact_retention as retention
import runtime_artifact_provenance as provenance


MAX_INPUT_BYTES = 4 * 1024 * 1024
GATE_NAMES = (
    "artifact-integrity-validation",
    "public-lifecycle-integration",
    "ssh-delivery-retention-integration",
    "coordinator-integration",
)


class HandoffError(ValueError):
    """Raised when a workflow handoff is incomplete or contradictory."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise HandoffError(message)


def _read_json(path: Path) -> dict[str, Any]:
    raw = path.read_bytes()
    _require(0 < len(raw) <= MAX_INPUT_BYTES, "candidate evidence is empty or oversized")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise HandoffError(f"candidate evidence is malformed: {error}") from error
    _require(isinstance(value, dict), "candidate evidence must be an object")
    return value


def _positive_int(value: str, label: str) -> int:
    _require(re.fullmatch(r"[1-9][0-9]{0,19}", value) is not None, f"{label} is malformed")
    return int(value)


def _candidate_identity(identity: dict[str, Any], authorization_context: str) -> provenance.TrustedReleaseIdentity:
    fields = {
        "repository": identity.get("repository"),
        "repository_id": identity.get("repositoryId"),
        "repository_owner_id": identity.get("repositoryOwnerId"),
        "source_ref": identity.get("sourceRef"),
        "source_sha": identity.get("sourceSha"),
        "event": identity.get("event"),
        "producer_workflow": identity.get("producerWorkflow"),
        "producer_revision": identity.get("producerRevision"),
        "signer_workflow": identity.get("signerWorkflow"),
        "signer_revision": identity.get("signerRevision"),
        "run_id": identity.get("runId"),
        "run_attempt": identity.get("runAttempt"),
        "artifact_id": identity.get("artifactId"),
        "artifact_name": identity.get("artifactName"),
        "artifact_class": identity.get("artifactClass"),
        "artifact_service_zip_sha256": identity.get("artifactServiceZipSha256"),
        "artifact_service_zip_bytes": identity.get("artifactServiceZipBytes"),
        "archive_name": identity.get("archiveName"),
        "archive_sha256": identity.get("archiveSha256"),
        "archive_bytes": identity.get("archiveBytes"),
        "platform": identity.get("platform"),
        "image": identity.get("image"),
        "image_digest": identity.get("imageDigest"),
        # build_candidate_evidence() places this contract field at the
        # evidence root, not inside its identity object.
        "authorization_context": authorization_context,
    }
    try:
        candidate = provenance.TrustedReleaseIdentity(**fields)
        provenance.validate_trusted_release_identity(candidate)
    except (TypeError, provenance.ProvenanceError) as error:
        raise HandoffError(f"candidate identity is invalid: {error}") from error
    return candidate


def build_handoff(
    evidence: dict[str, Any],
    *,
    source_sha: str,
    source_ref: str,
    event: str,
    run_id: str,
    run_attempt: str,
    gate_results: dict[str, str],
) -> dict[str, Any]:
    """Validate and wrap candidate evidence after the aggregate gate."""
    _require(re.fullmatch(r"[0-9a-f]{40}", source_sha) is not None, "source SHA is malformed")
    _require(source_ref == "refs/heads/main", "candidate handoff requires refs/heads/main")
    _require(event == "push", "candidate handoff requires a push event")
    run_number = _positive_int(run_id, "run ID")
    attempt_number = _positive_int(run_attempt, "run attempt")
    _require(set(gate_results) == set(GATE_NAMES), "candidate validation gate results are incomplete")
    _require(all(gate_results[name] == "success" for name in GATE_NAMES), "candidate validation did not complete successfully")
    _require(evidence.get("contract") == provenance.CANDIDATE_EVIDENCE_CONTRACT, "candidate evidence contract is unsupported")
    _require(evidence.get("version") == provenance.CANDIDATE_EVIDENCE_VERSION, "candidate evidence version is unsupported")
    _require(evidence.get("authoritative") is False, "candidate evidence must remain non-authoritative")
    _require(evidence.get("productionEligible") is False, "candidate evidence must not claim production eligibility")
    _require(evidence.get("authorizationRequired") is True and evidence.get("bearerCredential") is False, "candidate evidence authorization boundary is malformed")
    authorization_context = evidence.get("authorizationContext")
    _require(authorization_context == provenance.CANDIDATE_EVIDENCE_AUTHORIZATION_CONTEXT, "candidate evidence authorization context is invalid")
    identity_value = evidence.get("identity")
    _require(isinstance(identity_value, dict), "candidate identity evidence is missing")
    if "authorizationContext" in identity_value:
        _require(identity_value["authorizationContext"] == authorization_context, "candidate identity authorization context is contradictory")
    candidate = _candidate_identity(identity_value, authorization_context)
    _require(candidate.source_sha == source_sha, "candidate source SHA does not match the exact workflow revision")
    _require(candidate.source_ref == source_ref and candidate.event == event, "candidate source event is not the approved main push")
    _require(candidate.run_id == run_number and candidate.run_attempt == attempt_number, "candidate run identity does not match the exact workflow attempt")
    selection = evidence.get("selection")
    _require(isinstance(selection, dict) and selection.get("byteVerified") is True, "candidate artifact bytes are not verified")
    _require(selection.get("archiveSha256") == candidate.archive_sha256 and selection.get("artifactServiceZipSha256") == candidate.artifact_service_zip_sha256, "candidate artifact digests are contradictory")
    identity_payload = provenance._authorization_identity_payload(candidate)
    identity_sha256 = retention.identity_digest(identity_payload)
    return {
        "contract": "clashcookies.production-candidate-handoff",
        "version": 1,
        "authoritative": False,
        "productionEligible": False,
        "authorizationRequired": True,
        "activationAuthorized": False,
        "candidateIdentitySha256": identity_sha256,
        "candidateEvidence": evidence,
        "run": {
            "id": run_number,
            "attempt": attempt_number,
            "event": event,
            "sourceRef": source_ref,
            "sourceSha": source_sha,
            "validationGates": gate_results,
        },
        "activationWorkflow": ".github/workflows/deploy-prod.yml",
        "limitations": [
            "This record is a non-authoritative handoff, not a bearer credential.",
            "Owner-local intake must independently verify the exact completed run, attempt, artifact bytes, and attestation.",
            "Delivery and activation require separately retained signed authorizations; this workflow never mints or consumes them.",
        ],
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate-evidence", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--source-ref", required=True)
    parser.add_argument("--event", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--run-attempt", required=True)
    for gate in GATE_NAMES:
        parser.add_argument(f"--{gate}-result", required=True)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    results = {gate: getattr(args, gate.replace("-", "_") + "_result") for gate in GATE_NAMES}
    handoff = build_handoff(
        _read_json(args.candidate_evidence),
        source_sha=args.source_sha,
        source_ref=args.source_ref,
        event=args.event,
        run_id=args.run_id,
        run_attempt=args.run_attempt,
        gate_results=results,
    )
    args.output.write_text(json.dumps(handoff, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({"candidateIdentitySha256": handoff["candidateIdentitySha256"], "authoritative": False, "productionEligible": False}, sort_keys=True))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (HandoffError, OSError) as error:
        print(f"[production-candidate-handoff] blocked: {error}", file=sys.stderr)
        raise SystemExit(1)
