#!/usr/bin/env bash
set -euo pipefail
head_sha="${CI_COMMIT_SHA:?}"
test "$(git rev-parse HEAD)" = "$head_sha"
required=true
case "${CI_PIPELINE_SOURCE:?}" in
  web|api) test "${CC_DEPLOYMENT_LIFECYCLE_ONLY:-}" = 1 ;;
  merge_request_event)
    target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:?}"
    git fetch --no-tags origin "refs/heads/$target"
    base="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
    test "${CI_MERGE_REQUEST_PROJECT_ID:?}" = "${CI_PROJECT_ID:?}"
    case "${CI_MERGE_REQUEST_EVENT_TYPE:?}" in
      detached) git merge-base --is-ancestor "$base" "$head_sha" ;;
      merged_result)
        test "${CI_MERGE_REQUEST_TARGET_BRANCH_SHA:?}" = "$base"
        test "$(git rev-parse "$head_sha^1")" = "$base"
        ;;
      *) echo "unsupported MR pipeline type" >&2; exit 1 ;;
    esac
    if [[ "$target" == dev ]]; then
      required="$(python3 scripts/ci_validation.py requires-deployment-lifecycle --base "$base" --head "$head_sha")"
    fi
    ;;
  push)
    before="${CI_COMMIT_BEFORE_SHA:?}"
    if [[ "${CI_COMMIT_BRANCH:?}" == main || "$before" == "0000000000000000000000000000000000000000" ]]; then
      required=true
    else
      required="$(python3 scripts/ci_validation.py requires-deployment-lifecycle --base "$before" --head "$head_sha")"
    fi
    ;;
  schedule) required=true ;;
  *) echo "unsupported lifecycle selection context" >&2; exit 1 ;;
esac
case "$required" in true|false) ;; *) exit 1 ;; esac
printf 'CC_LIFECYCLE_REQUIRED=%s\n' "$required" > lifecycle.env
echo "Named lifecycle verification selected: $required"
