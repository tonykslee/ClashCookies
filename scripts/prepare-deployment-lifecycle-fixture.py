#!/usr/bin/env python3
"""Wrap the exact local runtime build as a non-deployable lifecycle test input.

This removes the GitHub artifact-download dependency from provider-independent
coordinator/lifecycle tests. The test fixture still validates candidate bytes
and manifests and uses real signed activation records; it makes no claim about
GitHub-native provenance or production eligibility.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import re
import sys
from zipfile import ZIP_STORED, BadZipFile, ZipFile


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import runtime_artifact_provenance as provenance  # noqa: E402


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def prepare(artifact_root: Path, output_root: Path, expected_sha: str) -> tuple[Path, Path]:
    if not re.fullmatch(r"[0-9a-f]{40}", expected_sha):
        raise ValueError("expected source SHA must be a full lowercase Git SHA")
    archive_name = f"clashcookies-runtime-{expected_sha}.tar.gz"
    archive = artifact_root / archive_name
    manifest_path = artifact_root / f"{archive_name}.manifest.json"
    checksum_path = artifact_root / f"{archive_name}.sha256"
    if not archive.is_file() or not manifest_path.is_file() or not checksum_path.is_file():
        raise ValueError("exact runtime build archive, manifest, and checksum are required")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    archive_digest = sha256(archive)
    archive_bytes = archive.stat().st_size
    checksum_fields = checksum_path.read_text(encoding="utf-8").strip().split()
    if len(checksum_fields) != 2 or checksum_fields != [archive_digest, archive_name]:
        raise ValueError("runtime builder checksum does not match the exact archive")
    if manifest.get("source", {}).get("gitSha") != expected_sha:
        raise ValueError("runtime manifest source SHA does not match the checked-out revision")
    if manifest.get("artifact", {}).get("name") != archive_name:
        raise ValueError("runtime manifest artifact name does not match the exact archive")
    if manifest.get("artifact", {}).get("artifactClass") != provenance.DEVELOPMENT_ARTIFACT_CLASS:
        raise ValueError("lifecycle test runtime must remain development-only evidence")
    if manifest.get("identity", {}).get("deployableRelease") is not False:
        raise ValueError("lifecycle test runtime must not be marked deployable")

    output_root.mkdir(parents=True, exist_ok=True)
    service_zip = output_root / "lifecycle-test-artifact-service.zip"
    with ZipFile(service_zip, "w", compression=ZIP_STORED) as service:
        service.write(archive, archive_name)
        service.write(checksum_path, f"{archive_name}.sha256")
        service.write(manifest_path, f"{archive_name}.manifest.json")

    identity = provenance.TrustedReleaseIdentity(
        repository=provenance.RELEASE_REPOSITORY,
        repository_id=provenance.RELEASE_REPOSITORY_ID,
        repository_owner_id=provenance.RELEASE_REPOSITORY_OWNER_ID,
        source_ref="refs/heads/gitlab-lifecycle-fixture",
        source_sha=expected_sha,
        event="push",
        producer_workflow=provenance.RELEASE_PRODUCER_WORKFLOW,
        producer_revision=expected_sha,
        signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
        signer_revision=expected_sha,
        run_id=1,
        run_attempt=1,
        artifact_id=1,
        artifact_name=provenance.expected_artifact_name(1, 1),
        artifact_class=provenance.DEVELOPMENT_ARTIFACT_CLASS,
        artifact_service_zip_sha256=sha256(service_zip),
        artifact_service_zip_bytes=service_zip.stat().st_size,
        archive_name=archive_name,
        archive_sha256=archive_digest,
        archive_bytes=archive_bytes,
        platform=provenance.RELEASE_PLATFORM,
        image=provenance.RELEASE_IMAGE,
        image_digest=provenance.RELEASE_IMAGE.split("@", 1)[1],
        authorization_context="ci-selection-only",
    )
    identity_path = output_root / "lifecycle-test-identity.json"
    identity_path.write_text(json.dumps(asdict(identity), sort_keys=True) + "\n", encoding="utf-8")
    return service_zip, identity_path


def verify_and_extract(service_zip: Path, identity_path: Path, output_root: Path, expected_sha: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{40}", expected_sha):
        raise ValueError("expected source SHA must be a full lowercase Git SHA")
    archive_name = f"clashcookies-runtime-{expected_sha}.tar.gz"
    archive_path = f"{archive_name}"
    checksum_path = f"{archive_name}.sha256"
    manifest_path = f"{archive_name}.manifest.json"
    identity = json.loads(identity_path.read_text(encoding="utf-8"))
    service_digest = sha256(service_zip)
    if identity.get("source_sha") != expected_sha or identity.get("artifact_class") != provenance.DEVELOPMENT_ARTIFACT_CLASS:
        raise ValueError("fixture identity is not bound to this development runtime SHA")
    if identity.get("artifact_service_zip_sha256") != service_digest or identity.get("artifact_service_zip_bytes") != service_zip.stat().st_size:
        raise ValueError("fixture service ZIP does not match its identity")
    try:
        with ZipFile(service_zip) as service:
            if sorted(service.namelist()) != sorted((archive_path, checksum_path, manifest_path)):
                raise ValueError("fixture service ZIP has missing, duplicate, or unexpected entries")
            archive_bytes = service.read(archive_path)
            checksum_text = service.read(checksum_path).decode("utf-8").strip().split()
            manifest = json.loads(service.read(manifest_path))
    except (BadZipFile, KeyError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("fixture service ZIP is invalid") from error
    archive_digest = hashlib.sha256(archive_bytes).hexdigest()
    if checksum_text != [archive_digest, archive_name]:
        raise ValueError("embedded runtime archive checksum does not match")
    if identity.get("archive_name") != archive_name or identity.get("archive_sha256") != archive_digest or identity.get("archive_bytes") != len(archive_bytes):
        raise ValueError("embedded runtime archive does not match its fixture identity")
    if manifest.get("source", {}).get("gitSha") != expected_sha:
        raise ValueError("embedded runtime manifest has a different source SHA")
    if manifest.get("artifact", {}).get("name") != archive_name or manifest.get("artifact", {}).get("artifactClass") != provenance.DEVELOPMENT_ARTIFACT_CLASS:
        raise ValueError("embedded runtime manifest is not the expected development artifact")
    if manifest.get("identity", {}).get("deployableRelease") is not False:
        raise ValueError("embedded runtime manifest is marked deployable")

    output_root.mkdir(parents=True, exist_ok=True)
    output = output_root / archive_name
    output.write_bytes(archive_bytes)
    (output_root / checksum_path).write_text("  ".join(checksum_text) + "\n", encoding="utf-8")
    (output_root / manifest_path).write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
    return output


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--artifact-root", type=Path)
    parser.add_argument("--output-root", type=Path, required=True)
    parser.add_argument("--service-zip", type=Path)
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--expected-sha", required=True)
    args = parser.parse_args()
    try:
        if args.service_zip or args.identity:
            if not args.service_zip or not args.identity or args.artifact_root:
                raise ValueError("fixture verification requires service ZIP and identity paths only")
            archive = verify_and_extract(args.service_zip, args.identity, args.output_root, args.expected_sha)
            print(f"verified_runtime_archive={archive}")
            return 0
        if not args.artifact_root:
            raise ValueError("artifact root is required when creating a fixture")
        service_zip, identity = prepare(args.artifact_root, args.output_root, args.expected_sha)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"deployment lifecycle fixture preparation failed: {error}", file=sys.stderr)
        return 2
    print(f"lifecycle_test_service_zip={service_zip}")
    print(f"lifecycle_test_identity={identity}")
    print("artifact_class=development-runtime-evidence; deployable=false; provider_attestation=not_claimed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
