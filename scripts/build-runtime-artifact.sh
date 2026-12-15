#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 --output DIR [--image IMAGE@sha256:DIGEST] [--platform linux/amd64] [--expected-sha SHA] [--prepared-node-modules DIR --node-modules-abi ABI]" >&2
  exit 2
}

output_dir=""
image="node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5"
platform="linux/amd64"
expected_sha=""
prepared_node_modules=""
node_modules_abi=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output_dir="${2:-}"; shift 2 ;;
    --image) image="${2:-}"; shift 2 ;;
    --platform) platform="${2:-}"; shift 2 ;;
    --expected-sha) expected_sha="${2:-}"; shift 2 ;;
    --prepared-node-modules) prepared_node_modules="${2:-}"; shift 2 ;;
    --node-modules-abi) node_modules_abi="${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done

[ -n "${output_dir}" ] || usage
command -v git >/dev/null 2>&1 || { echo "git is required" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "Docker is required for the off-host artifact builder" >&2; exit 1; }
case "${image}" in *@sha256:*) ;; *) echo "--image must be digest-pinned" >&2; exit 1 ;; esac
if [ -n "${prepared_node_modules}" ] || [ -n "${node_modules_abi}" ]; then
  [ -n "${prepared_node_modules}" ] && [ -n "${node_modules_abi}" ] || { echo "prepared dependencies require their Node modules ABI" >&2; exit 1; }
  [ -d "${prepared_node_modules}" ] || { echo "preinstalled node_modules are missing" >&2; exit 1; }
  [ -s "${prepared_node_modules}/.yarn-integrity" ] || { echo "preinstalled node_modules lack Yarn integrity metadata" >&2; exit 1; }
  [ -s "${prepared_node_modules}/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node" ] || { echo "preinstalled Prisma client engine for the pinned runtime platform is missing" >&2; exit 1; }
  [ -s "${prepared_node_modules}/@prisma/engines/schema-engine-debian-openssl-3.0.x" ] || { echo "preinstalled Prisma schema engine for the pinned runtime platform is missing" >&2; exit 1; }
fi

source_sha="$(git rev-parse --verify HEAD)"
if [ -n "${expected_sha}" ] && [ "${source_sha}" != "${expected_sha}" ]; then
  echo "checked-out SHA ${source_sha} does not match expected SHA ${expected_sha}" >&2
  exit 1
fi
mkdir -p "${output_dir}"
if [ -n "$(find "${output_dir}" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
  echo "output directory must be empty: ${output_dir}" >&2
  exit 1
fi

source_tar="$(mktemp)"
cleanup() { rm -f "${source_tar}"; }
trap cleanup EXIT
git archive --format=tar --output="${source_tar}" "${source_sha}"
artifact_name="clashcookies-runtime-${source_sha}.tar.gz"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
started_epoch_ms="$(date +%s%3N)"

docker_mount_args=()
docker_network_args=()
use_preinstalled_node_modules=false
if [ -n "${prepared_node_modules}" ]; then
  prepared_node_modules_path="$(cd "${prepared_node_modules}" && pwd)"
  docker_mount_args+=(-v "${prepared_node_modules_path}:/work/preinstalled-node-modules:ro")
  docker_network_args+=(--network none)
  use_preinstalled_node_modules=true
fi

docker run --rm --platform "${platform}" -i \
  -e "SOURCE_SHA=${source_sha}" \
  -e "BUILD_IMAGE=${image}" \
  -e "BUILD_PLATFORM=${platform}" \
  -e "BUILD_ARCHITECTURE=${platform#*/}" \
  -e "GITHUB_EVENT_NAME=${GITHUB_EVENT_NAME:-local}" \
  -e "GITHUB_WORKFLOW=${GITHUB_WORKFLOW:-local}" \
  -e "GITHUB_RUN_ID=${GITHUB_RUN_ID:-local}" \
  -e "GITHUB_RUN_ATTEMPT=${GITHUB_RUN_ATTEMPT:-1}" \
  -e "GITHUB_REF=${GITHUB_REF:-local}" \
  -e "GITHUB_WORKFLOW_PATH=${GITHUB_WORKFLOW_PATH:-local}" \
  -e "GITHUB_WORKFLOW_SHA=${GITHUB_WORKFLOW_SHA:-local}" \
  -e "GITHUB_REPOSITORY=${GITHUB_REPOSITORY:-local}" \
  -e "GITHUB_REPOSITORY_ID=${GITHUB_REPOSITORY_ID:-local}" \
  -e "GITHUB_REPOSITORY_OWNER_ID=${GITHUB_REPOSITORY_OWNER_ID:-local}" \
  -e "GITHUB_SHA=${GITHUB_SHA:-}" \
  -e "GITHUB_SERVER_URL=${GITHUB_SERVER_URL:-}" \
  -e "ARTIFACT_NAME=${artifact_name}" \
  -e "BUILD_STARTED_AT=${started_at}" \
  -e "BUILD_STARTED_EPOCH_MS=${started_epoch_ms}" \
  -e "USE_PREINSTALLED_NODE_MODULES=${use_preinstalled_node_modules}" \
  -e "EXPECTED_NODE_MODULES_ABI=${node_modules_abi}" \
  -v "$(cd "${output_dir}" && pwd):/output" \
  "${docker_network_args[@]}" \
  "${docker_mount_args[@]}" \
  "${image}" bash -euo pipefail -c '
    mkdir -p /work/source /work/package
    tar -xf - -C /work/source
    cd /work/source
    export NODE_VERSION="$(node --version)"
    if [ "${USE_PREINSTALLED_NODE_MODULES}" = true ]; then
      test "$(node -p 'process.versions.modules')" = "${EXPECTED_NODE_MODULES_ABI}"
      test ! -e node_modules
      cp -a /work/preinstalled-node-modules node_modules
      test -s node_modules/.yarn-integrity
      test -s node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x
      test -s node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node
      export YARN_VERSION=1.22.22
    else
      corepack enable
      corepack prepare yarn@1.22.22 --activate
      export YARN_VERSION="$(yarn --version)"
      yarn install --frozen-lockfile
    fi
    npm run build
    export BUILD_DURATION_MS="$(( $(date +%s%3N) - BUILD_STARTED_EPOCH_MS ))"
    node scripts/runtime-artifact-manifest.js --root /work/source --output /work/package/runtime-artifact-manifest.json
    cp -a dist node_modules prisma package.json yarn.lock /work/package/
    bash scripts/normalize-runtime-artifact-permissions.sh /work/package
    tar --format=gnu -czf "/output/${ARTIFACT_NAME}" -C /work/package dist node_modules prisma package.json yarn.lock runtime-artifact-manifest.json
    archive_sha="$(sha256sum "/output/${ARTIFACT_NAME}" | awk "{print \$1}")"
    archive_bytes="$(stat -c %s "/output/${ARTIFACT_NAME}")"
    node scripts/finalize-runtime-artifact.js \
      --root /work/package \
      --embedded /work/package/runtime-artifact-manifest.json \
      --output "/output/${ARTIFACT_NAME}.manifest.json" \
      --sha256 "${archive_sha}" \
      --archive-bytes "${archive_bytes}"
    printf "%s  %s\n" "${archive_sha}" "${ARTIFACT_NAME}" > "/output/${ARTIFACT_NAME}.sha256"
  ' < "${source_tar}"

echo "Built ${output_dir}/${artifact_name}"
