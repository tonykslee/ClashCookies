#!/usr/bin/env bash
# Translate GitLab's context to immutable inputs to repository validation.
set -euo pipefail

head_sha="${CI_COMMIT_SHA:?}"
test "$(git rev-parse HEAD)" = "$head_sha"

case "${CI_PIPELINE_SOURCE:?}" in
  merge_request_event)
    target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:?}"
    case "$target" in
      dev) context=feature ;;
      main)
        test "${CI_MERGE_REQUEST_SOURCE_BRANCH_NAME:?}" = dev
        test "${CI_MERGE_REQUEST_SOURCE_PROJECT_ID:?}" = "${CI_PROJECT_ID:?}"
        context=promotion
        ;;
      *) exit 1 ;;
    esac
    test "${CI_MERGE_REQUEST_TARGET_PROJECT_ID:?}" = "${CI_PROJECT_ID:?}"
    git fetch --no-tags origin "refs/heads/$target"
    base="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
    case "${CI_MERGE_REQUEST_EVENT_TYPE:?}" in
      detached)
        if ! git merge-base --is-ancestor "$base" "$head_sha"; then
          echo "Target advanced. Integrate $target@$base and run a new MR pipeline." >&2
          exit 1
        fi
        ;;
      merged_result)
        test "${CI_MERGE_REQUEST_TARGET_BRANCH_SHA:?}" = "$base"
        test "$(git rev-parse "$head_sha^1")" = "$base"
        ;;
      *) echo "Unsupported MR pipeline type." >&2; exit 1 ;;
    esac
    ;;
  push)
    case "${CI_COMMIT_BRANCH:?}" in
      dev) context=integration ;;
      main) context=release ;;
      *) exit 1 ;;
    esac
    test "${CI_COMMIT_REF_PROTECTED:?}" = true
    base="${CI_COMMIT_BEFORE_SHA:?}"
    ;;
  schedule)
    case "${CI_COMMIT_BRANCH:?}" in dev|main) ;; *) exit 1 ;; esac
    test "${CI_COMMIT_REF_PROTECTED:?}" = true
    context=scheduled
    base=
    ;;
  *) exit 1 ;;
esac

bash scripts/verify-ci.sh "$context" "$base" "$head_sha"

if [[ "$context" == feature || "$context" == promotion ]]; then
  current="$(git ls-remote --exit-code origin "refs/heads/$target")"
  if [[ "$current" != "$base"$'\t'"refs/heads/$target" ]]; then
    echo "Target moved during validation. Integrate the current target and run a new MR pipeline." >&2
    exit 1
  fi
fi
