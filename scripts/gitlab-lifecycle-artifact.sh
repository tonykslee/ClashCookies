#!/usr/bin/env bash
set -euo pipefail
head_sha="${CI_COMMIT_SHA:?}"
test "$(git rev-parse HEAD)" = "$head_sha"
mkdir -m 700 -p lifecycle-artifact
if [[ "${CC_LIFECYCLE_REQUIRED:?}" != true ]]; then
  printf '%s\n' "$head_sha" > lifecycle-artifact/not-required
  exit 0
fi
test "$(node -p 'process.platform + "-" + process.arch')" = linux-x64
test "$(yarn --version)" = 1.22.22
python3 scripts/verify_runtime_build_dependencies.py --root "$PWD"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
printf 'yarn-offline-mirror "%s"\n' "${CI_YARN_MIRROR_DIR:-$PWD/.ci-yarn-mirror}" > "$scratch/yarnrc"
yarn install --frozen-lockfile --non-interactive --use-yarnrc "$scratch/yarnrc" --cache-folder "$scratch/yarn"
node_modules_abi="$(node -p 'process.versions.modules')"
runtime_image="node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5"
docker pull --platform linux/amd64 "$runtime_image"
bash scripts/build-runtime-artifact.sh \
  --output lifecycle-artifact --image "$runtime_image" --platform linux/amd64 \
  --expected-sha "$head_sha" --prepared-node-modules "$PWD/node_modules" --node-modules-abi "$node_modules_abi"
python3 scripts/prepare-deployment-lifecycle-fixture.py \
  --artifact-root lifecycle-artifact --output-root lifecycle-artifact/fixture --expected-sha "$head_sha"
# The fixture ZIP carries the archive, manifest and checksum as one copy. Keep
# the uploaded pipeline artifact bounded by removing the builder's duplicate.
archive="lifecycle-artifact/clashcookies-runtime-${head_sha}.tar.gz"
rm -- "$archive" "${archive}.manifest.json" "${archive}.sha256"
du -h lifecycle-artifact
