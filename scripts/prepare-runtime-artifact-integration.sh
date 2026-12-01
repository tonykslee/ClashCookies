#!/usr/bin/env bash
set -euo pipefail

# Prepare one isolated Linux runner for a genuine runtime-artifact integration
# group. The artifact and attestation are downloaded by the calling job; this
# script binds the runner-local custody material to the exact GitHub artifact
# service ZIP before any integration test starts.

test -n "${GITHUB_ENV:-}"
test -n "${GH_ATTESTATION_CLI:-}"

artifact_root="$RUNNER_TEMP/retrieved-runtime-artifact"
attestation_root="$RUNNER_TEMP/retrieved-runtime-attestation"
archive="$(find "$artifact_root" -maxdepth 1 -type f -name '*.tar.gz' -print -quit)"
bundle="$(find "$attestation_root" -maxdepth 2 -type f -name '*.json' -print -quit)"
test -n "$archive" -a -n "$bundle"

trusted_root_dir="$RUNNER_TEMP/trusted-root-custody"
rm -rf "$trusted_root_dir"
install -d -m 700 "$trusted_root_dir"
trusted_root="$trusted_root_dir/trusted_root.jsonl"
GH_TOKEN="${GH_TOKEN:?}" "$GH_ATTESTATION_CLI" attestation trusted-root > "$trusted_root"
test -s "$trusted_root"
chmod 600 "$trusted_root"
trusted_root_version="$(sha256sum "$trusted_root" | awk '{ print substr($1,1,16) }')"

archive_name="$(basename "$archive")"
jq -n \
  --arg repository "$GITHUB_REPOSITORY" \
  --argjson repository_id "$RUNTIME_ARTIFACT_REPOSITORY_ID" \
  --argjson repository_owner_id "$RUNTIME_ARTIFACT_REPOSITORY_OWNER_ID" \
  --arg source_ref "$GITHUB_REF" \
  --arg source_sha "$GITHUB_SHA" \
  --arg event "$GITHUB_EVENT_NAME" \
  --arg signer_workflow "$RUNTIME_ARTIFACT_SIGNER_WORKFLOW" \
  --arg signer_revision "$RUNTIME_ARTIFACT_SIGNER_REVISION" \
  --arg producer_revision "$RUNTIME_ARTIFACT_PRODUCER_REVISION" \
  --argjson run_id "$GITHUB_RUN_ID" \
  --argjson run_attempt "$GITHUB_RUN_ATTEMPT" \
  --arg artifact_name "runtime-artifact-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" \
  --arg artifact_class "$RUNTIME_ARTIFACT_ARTIFACT_CLASS" \
  --arg archive_name "$archive_name" \
  --arg platform "$RUNTIME_ARTIFACT_PLATFORM" \
  --arg image "$RUNTIME_ARTIFACT_IMAGE" \
  --arg image_digest "${RUNTIME_ARTIFACT_IMAGE##*@}" \
  --arg authorization_context "ci-selection-only" \
  --arg run_head_repository "$RUNTIME_ARTIFACT_RUN_HEAD_REPOSITORY" \
  --argjson run_head_repository_id "$RUNTIME_ARTIFACT_RUN_HEAD_REPOSITORY_ID" \
  --argjson run_head_repository_owner_id "$RUNTIME_ARTIFACT_RUN_HEAD_OWNER_ID" \
  --arg run_head_ref "$RUNTIME_ARTIFACT_RUN_HEAD_REF" \
  --arg run_head_sha "$RUNTIME_ARTIFACT_RUN_HEAD_SHA" \
  --arg pr_number "$RUNTIME_ARTIFACT_PR_NUMBER" \
  --arg pr_head_sha "$RUNTIME_ARTIFACT_PR_HEAD_SHA" \
  --arg pr_head_ref "$RUNTIME_ARTIFACT_PR_HEAD_REF" \
  --arg pr_base_sha "$RUNTIME_ARTIFACT_PR_BASE_SHA" \
  --arg pr_base_ref "$RUNTIME_ARTIFACT_PR_BASE_REF" \
  '{repository:$repository,repository_id:$repository_id,repository_owner_id:$repository_owner_id,source_ref:$source_ref,source_sha:$source_sha,event:$event,producer_revision:$producer_revision,signer_workflow:$signer_workflow,signer_revision:$signer_revision,run_id:$run_id,run_attempt:$run_attempt,artifact_name:$artifact_name,artifact_class:$artifact_class,archive_name:$archive_name,platform:$platform,image:$image,image_digest:$image_digest,authorization_context:(if $artifact_class == "production-candidate-runtime-evidence-v1" then "production-candidate-selection-only" else $authorization_context end),run_head_repository:$run_head_repository,run_head_repository_id:$run_head_repository_id,run_head_repository_owner_id:$run_head_repository_owner_id,run_head_ref:(if $event == "push" then $source_ref else ("refs/heads/" + $run_head_ref) end),run_head_sha:$run_head_sha,pull_request_number:(if $pr_number == "" then null else ($pr_number|tonumber) end),pull_request_head_sha:(if $pr_head_sha == "" then null else $pr_head_sha end),pull_request_head_ref:(if $pr_head_ref == "" then null else ("refs/heads/" + $pr_head_ref) end),pull_request_base_sha:(if $pr_base_sha == "" then null else $pr_base_sha end),pull_request_base_ref:(if $pr_base_ref == "" then null else ("refs/heads/" + $pr_base_ref) end)}' \
  > "$RUNNER_TEMP/exact-selection-request.json"

python scripts/runtime_artifact_provenance.py \
  --selection-request "$RUNNER_TEMP/exact-selection-request.json" \
  --selection-download-service-zip "$RUNNER_TEMP/artifact-service.zip" \
  | tee "$RUNNER_TEMP/exact-selection.json"
jq -e '.authoritative == false and .byteVerified == true and .selection.archiveName == $name and .selection.archiveSha256 == $digest' \
  --arg name "$archive_name" \
  --arg digest "$(sha256sum "$archive" | awk '{ print $1 }')" \
  "$RUNNER_TEMP/exact-selection.json" >/dev/null

selection="$(jq -c '.selection' "$RUNNER_TEMP/exact-selection.json")"
custody="$RUNNER_TEMP/receiver-custody"
rm -rf "$custody"
mkdir -m 700 "$custody"
install -m 600 "$RUNNER_TEMP/artifact-service.zip" "$custody/artifact-service.zip"
install -m 600 "$bundle" "$custody/attestation-bundle.json"
install -m 600 "$trusted_root" "$custody/trusted_root.jsonl"

jq -n \
  --arg repository "$GITHUB_REPOSITORY" \
  --argjson repository_id "$RUNTIME_ARTIFACT_REPOSITORY_ID" \
  --argjson repository_owner_id "$RUNTIME_ARTIFACT_REPOSITORY_OWNER_ID" \
  --arg source_ref "$GITHUB_REF" \
  --arg source_sha "$GITHUB_SHA" \
  --arg event "$GITHUB_EVENT_NAME" \
  --arg producer_workflow "$RUNTIME_ARTIFACT_SIGNER_WORKFLOW" \
  --arg producer_revision "$RUNTIME_ARTIFACT_SIGNER_REVISION" \
  --arg signer_workflow "$RUNTIME_ARTIFACT_SIGNER_WORKFLOW" \
  --arg signer_revision "$RUNTIME_ARTIFACT_SIGNER_REVISION" \
  --argjson run_id "$GITHUB_RUN_ID" \
  --argjson run_attempt "$GITHUB_RUN_ATTEMPT" \
  --argjson selection "$selection" \
  --arg platform "$RUNTIME_ARTIFACT_PLATFORM" \
  --arg image "$RUNTIME_ARTIFACT_IMAGE" \
  --arg image_digest "${RUNTIME_ARTIFACT_IMAGE##*@}" \
  --arg authorization_context "ci-selection-only" \
  '{repository:$repository,repository_id:$repository_id,repository_owner_id:$repository_owner_id,source_ref:$source_ref,source_sha:$source_sha,event:$event,producer_workflow:$producer_workflow,producer_revision:$producer_revision,signer_workflow:$signer_workflow,signer_revision:$signer_revision,run_id:$run_id,run_attempt:$run_attempt,artifact_id:$selection.artifactId,artifact_name:$selection.artifactName,artifact_class:"development-runtime-evidence",artifact_service_zip_sha256:$selection.artifactServiceZipSha256,artifact_service_zip_bytes:$selection.artifactServiceZipBytes,archive_name:$selection.archiveName,archive_sha256:$selection.archiveSha256,archive_bytes:$selection.archiveBytes,platform:$platform,image:$image,image_digest:$image_digest,authorization_context:$authorization_context}' \
  > "$custody/receiver-expected-identity.json"

jq -n \
  --arg repository "$GITHUB_REPOSITORY" \
  --arg repository_id "$RUNTIME_ARTIFACT_REPOSITORY_ID" \
  --arg repository_owner_id "$RUNTIME_ARTIFACT_REPOSITORY_OWNER_ID" \
  --arg repository_visibility "$RUNTIME_ARTIFACT_REPOSITORY_VISIBILITY" \
  --arg producer_workflow "$RUNTIME_ARTIFACT_SIGNER_WORKFLOW" \
  --arg producer_revision "$RUNTIME_ARTIFACT_SIGNER_REVISION" \
  --arg signer_workflow "$RUNTIME_ARTIFACT_SIGNER_WORKFLOW" \
  --arg signer_revision "$RUNTIME_ARTIFACT_SIGNER_REVISION" \
  --arg source_ref "$GITHUB_REF" \
  --arg source_sha "$GITHUB_SHA" \
  --arg event "$GITHUB_EVENT_NAME" \
  --arg workflow_name "$GITHUB_WORKFLOW" \
  --argjson run_id "$GITHUB_RUN_ID" \
  --argjson run_attempt "$GITHUB_RUN_ATTEMPT" \
  --argjson selection "$selection" \
  --arg platform "$RUNTIME_ARTIFACT_PLATFORM" \
  --arg image "$RUNTIME_ARTIFACT_IMAGE" \
  --arg image_digest "${RUNTIME_ARTIFACT_IMAGE##*@}" \
  '{repository:$repository,repository_id:$repository_id,repository_owner_id:$repository_owner_id,repository_visibility:$repository_visibility,producer_workflow:$producer_workflow,producer_revision:$producer_revision,signer_workflow:$signer_workflow,signer_revision:$signer_revision,source_ref:$source_ref,source_sha:$source_sha,event:$event,workflow_name:$workflow_name,run_id:$run_id,run_attempt:$run_attempt,artifact_id:$selection.artifactId,artifact_name:$selection.artifactName,artifact_service_zip_sha256:$selection.artifactServiceZipSha256,artifact_service_zip_bytes:$selection.artifactServiceZipBytes,archive_name:$selection.archiveName,archive_sha256:$selection.archiveSha256,archive_bytes:$selection.archiveBytes,platform:$platform,image:$image,image_digest:$image_digest,artifact_class:"development-runtime-evidence"}' \
  > "$custody/receiver-offline-expectation.json"
chmod 600 "$custody/receiver-expected-identity.json" "$custody/receiver-offline-expectation.json"

namespace="${RUNTIME_ARTIFACT_CI_NAMESPACE:?}"
network="${namespace}-network"
container="${namespace}-postgres"
publication="$RUNNER_TEMP/receiver-publication-capture"
{
  echo "CC_REAL_RECEIVER=1"
  echo "CC_RECEIVER_NETWORK_DISABLED=1"
  echo "CC_RECEIVER_REPOSITORY_ROOT=$GITHUB_WORKSPACE"
  echo "CC_RECEIVER_SERVICE_ZIP=$custody/artifact-service.zip"
  echo "CC_RECEIVER_BUNDLE=$custody/attestation-bundle.json"
  echo "CC_RECEIVER_EXPECTED_IDENTITY=$custody/receiver-expected-identity.json"
  echo "CC_RECEIVER_TRUSTED_ROOT=$custody/trusted_root.jsonl"
  echo "CC_RECEIVER_OFFLINE_EXPECTATION=$custody/receiver-offline-expectation.json"
  echo "CC_RECEIVER_GH=$GH_ATTESTATION_CLI"
  echo "CC_REAL_RETENTION_OFFLINE=1"
  echo "CC_RETENTION_REPOSITORY_ROOT=$GITHUB_WORKSPACE"
  echo "CC_RETENTION_SERVICE_ZIP=$custody/artifact-service.zip"
  echo "CC_RETENTION_BUNDLE=$custody/attestation-bundle.json"
  echo "CC_RETENTION_TRUSTED_ROOT=$custody/trusted_root.jsonl"
  echo "CC_RETENTION_TRUSTED_ROOT_VERSION=$trusted_root_version"
  echo "CC_RETENTION_EXPECTED_IDENTITY=$custody/receiver-expected-identity.json"
  echo "CC_RETENTION_OFFLINE_EXPECTATION=$custody/receiver-offline-expectation.json"
  echo "CC_RECEIVER_PUBLICATION_CAPTURE=$publication"
  echo "CC_RETENTION_PUBLICATION_CAPTURE=$publication"
  echo "CC_PREPARED_CANDIDATE_DOCKER_NETWORK=$network"
  echo "CC_RUNTIME_ARTIFACT_POSTGRES=$container"
  echo "CC_RUNTIME_ARTIFACT_DOCKER_NETWORK=$network"
} >> "$GITHUB_ENV"

sudo apt-get update
sudo apt-get install --yes --no-install-recommends openssh-server

docker network create "$network"
docker run -d --name "$container" \
  --network "$network" \
  -e POSTGRES_PASSWORD=artifact-test-password \
  -e POSTGRES_DB=artifact_probe \
  postgres:17-alpine
for attempt in $(seq 1 30); do
  if docker exec -e PGPASSWORD=artifact-test-password "$container" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d artifact_probe >/dev/null 2>&1 \
    && docker exec -e PGPASSWORD=artifact-test-password "$container" psql -h 127.0.0.1 -p 5432 -U postgres -d artifact_probe -At -c 'SELECT current_setting('"'"'server_version_num'"'"');' >/dev/null 2>&1; then
    exit 0
  fi
  sleep 1
done
exit 1
