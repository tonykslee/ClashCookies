#!/usr/bin/env bash
set -euo pipefail

head_sha="${CI_COMMIT_SHA:?}"
case "${CI_PIPELINE_SOURCE:?}" in web|api) ;; *) echo "targeted lifecycle verification requires an explicit provider pipeline" >&2; exit 1 ;; esac
test "${CC_DEPLOYMENT_LIFECYCLE_ONLY:-}" = 1
case "${CI_COMMIT_BRANCH:?}" in feature/*) ;; *) echo "targeted lifecycle verification is restricted to feature branches" >&2; exit 1 ;; esac
test "$(git rev-parse HEAD)" = "$head_sha"
test ! -e .env
if [[ -n "${DATABASE_URL+x}${PGHOST+x}${PGSERVICE+x}${PGPASSFILE+x}" ]]; then
  echo "Use an isolated checkout without inherited database settings." >&2
  exit 1
fi

export PYTHONDONTWRITEBYTECODE=1
export CI=true
yarn_version="$(yarn --version)"
test "$yarn_version" = 1.22.22
export CC_LIFECYCLE_REQUIRED=true
bash scripts/gitlab-lifecycle-artifact.sh
export CC_LIFECYCLE_ARTIFACT_ROOT="$PWD/lifecycle-artifact"
for group in state-runtime coordinator migration-baseline migration-rollback migration-activation; do
  scratch="$(mktemp -d)"
  bash scripts/verify-deployment-lifecycle.sh "$head_sha" "$scratch/deployment-lifecycle" "$group"
  rm -rf -- "$scratch"
done
