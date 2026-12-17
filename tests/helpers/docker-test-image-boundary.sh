#!/usr/bin/env bash
set -euo pipefail

real_docker="${DEPLOY_TEST_REAL_DOCKER:?DEPLOY_TEST_REAL_DOCKER is required}"
call_log="${DEPLOY_TEST_DOCKER_CALLS:?DEPLOY_TEST_DOCKER_CALLS is required}"
printf '%s\n' "$*" >> "$call_log"

if [[ "${DEPLOY_PROD_ARTIFACT_TEST_MODE:-0}" == 1 && "${1:-}" == run ]]; then
  shift
  printf '%s\n' "run --pull=never $*" >> "$call_log"
  exec "$real_docker" run --pull=never "$@"
fi

exec "$real_docker" "$@"
