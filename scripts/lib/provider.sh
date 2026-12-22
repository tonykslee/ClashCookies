# Git hosting provider adapter, sourced by scripts/commit-feature.sh.
# Everything else in the workflow is plain Git against the `origin` remote.
#
# A provider implements:
#   publish:  push HEAD and create or update the merge request
#   mr refs:  the ls-remote pattern that lists merge request heads
#   new URL:  where the owner can open a merge request by hand

# GitLab and GitHub are detected from the push URL. An explicit local setting
# can override detection for an intentional provider-specific remote.
provider_name() {
  local configured url
  configured="$(git config --get clashcookies.provider || true)"
  url="$(git remote get-url --push origin)" || return 1
  if [ -z "$configured" ]; then
    case "$url" in
      https://gitlab.com/*|git@gitlab.com:*|ssh://git@gitlab.com/*) configured=gitlab ;;
      https://github.com/*|git@github.com:*|ssh://git@github.com/*) configured=github ;;
    esac
  fi
  case "$configured" in
    gitlab|github) printf '%s\n' "$configured" ;;
    *)
      echo "Unsupported Git provider for origin. Set clashcookies.provider or fix the origin URL." >&2
      return 1
      ;;
  esac
}

provider_mr_ref_pattern() {
  case "$1" in
    gitlab) echo 'refs/merge-requests/*/head' ;;
    github) echo 'refs/pull/*/head' ;;
  esac
}

provider_new_mr_url() {
  local provider="$1" branch="$2" base="$3" web
  web="$(git remote get-url --push origin)"
  web="$(printf '%s' "$web" | sed -E 's#^(ssh://)?git@([^:/]+)[:/]#https://\2/#; s#\.git$##')"
  case "$provider" in
    gitlab) printf '%s/-/merge_requests/new?merge_request%%5Bsource_branch%%5D=%s&merge_request%%5Btarget_branch%%5D=%s\n' "$web" "$branch" "$base" ;;
    github) printf '%s/compare/%s...%s?expand=1\n' "$web" "$base" "$branch" ;;
  esac
}

# Arguments: provider branch base title body_file. An empty title or body_file
# leaves that part of an existing merge request unchanged.
provider_publish() {
  case "$1" in
    gitlab) provider_publish_gitlab "$2" "$3" "$4" "$5" ;;
    github) provider_publish_github "$2" "$3" "$4" "$5" ;;
  esac
}

# One `git push` with push options; no API token and no polling.
provider_publish_gitlab() {
  local base="$2" title="$3" body_file="$4" description log url
  local options=(-o merge_request.create -o "merge_request.target=$base")
  [ -z "$title" ] || options+=(-o "merge_request.title=$title")

  if [ -n "$body_file" ]; then
    # GitLab executes description lines such as /merge as quick actions.
    if grep -qE '^/[a-z_]+([[:space:]]|$)' <(sed 's/\r$//' "$body_file"); then
      echo "Refusing to publish: a description line starts like a GitLab quick action (/word). Indent or reword it." >&2
      return 1
    fi
    # Push options cannot hold newlines; GitLab expands a literal \n.
    description="$(sed 's/\r$//' "$body_file" | awk '{ printf "%s\\n", $0 }')"
    if [ "${#description}" -gt 20000 ]; then
      echo "Refusing to publish: the description is over 20000 characters. Shorten it." >&2
      return 1
    fi
    options+=(-o "merge_request.description=$description")
  fi

  # MSYS would otherwise rewrite option values that look like paths on Windows.
  if ! log="$(MSYS2_ARG_CONV_EXCL='*' git push -u "${options[@]}" origin HEAD 2>&1)"; then
    printf '%s\n' "$log" >&2
    return 1
  fi
  printf '%s\n' "$log"
  if printf '%s\n' "$log" | grep -q 'WARNINGS:'; then
    return 2
  fi
  url="$(printf '%s\n' "$log" | grep -oE 'https?://[^[:space:]]+/-/merge_requests/[0-9]+' | tail -n 1 || true)"
  [ -n "$url" ] || return 2
  echo "Merge request: $url"
}

# Kept so the workflow can return to GitHub; inactive unless explicitly selected.
provider_publish_github() {
  local branch="$1" base="$2" title="$3" body_file="$4" number
  git push -u origin HEAD || return 1
  number="$(gh pr view "$branch" --json number --jq .number 2>/dev/null || true)"
  if [ -n "$number" ]; then
    [ -z "$body_file" ] || gh pr edit "$number" --body-file "$body_file" >/dev/null || return 2
  else
    gh pr create --base "$base" --head "$branch" --title "$title" --body-file "$body_file" || return 2
  fi
}

# Existing-PR mode accepts only one matching GitHub fetch/push repository.
provider_github_repo_from_url() {
  local url="$1" repo
  case "$url" in
    https://github.com/*) repo="${url#https://github.com/}" ;;
    git@github.com:*) repo="${url#git@github.com:}" ;;
    ssh://git@github.com/*) repo="${url#ssh://git@github.com/}" ;;
    *) return 1 ;;
  esac
  repo="${repo%.git}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  printf '%s' "$repo" | tr '[:upper:]' '[:lower:]'
}

provider_github_origin_repo() {
  local fetch_urls push_urls fetch_repo push_repo
  fetch_urls="$(git remote get-url --all origin)" || return 1
  push_urls="$(git remote get-url --push --all origin)" || return 1
  fetch_repo="$(provider_github_repo_from_url "$fetch_urls")" || return 1
  push_repo="$(provider_github_repo_from_url "$push_urls")" || return 1
  [ "$fetch_repo" = "$push_repo" ] || return 1
  printf '%s\n' "$push_repo"
}

# Read the explicitly named PR (not a branch-based search). Also verify its head
# against the live origin ref, so an API response for a deleted or stale branch
# cannot authorize a push. Output only the verified head SHA.
provider_verify_existing_github() {
  local repo="$1" number="$2" branch="$3" base="$4"
  local metadata actual_number state base_repo base_ref head_repo head_ref head_sha remote_ref
  metadata="$(gh api --hostname github.com "repos/$repo/pulls/$number" \
    --jq '[.number, .state, (.base.repo.full_name // "" | ascii_downcase), .base.ref, (.head.repo.full_name // "" | ascii_downcase), .head.ref, .head.sha] | join("|")')" ||
    return 1
  IFS='|' read -r actual_number state base_repo base_ref head_repo head_ref head_sha <<< "$metadata"
  [ "$actual_number" = "$number" ] && [ "$state" = open ] &&
    [ "$base_repo" = "$repo" ] && [ "$base_ref" = "$base" ] &&
    [ "$head_repo" = "$repo" ] && [ "$head_ref" = "$branch" ] &&
    [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  remote_ref="$(git ls-remote --refs origin "refs/heads/$branch")" || return 1
  [ "$remote_ref" = "$head_sha"$'\t'"refs/heads/$branch" ] || return 1
  printf '%s\n' "$head_sha"
}

provider_publish_existing_github() {
  local repo="$1" number="$2" branch="$3" base="$4" expected="$5" head="$6" body_file="$7"
  local verified
  verified="$(provider_verify_existing_github "$repo" "$number" "$branch" "$base")" || return 1
  [ "$verified" = "$expected" ] || return 1
  if [ "$verified" != "$head" ]; then
    git push origin "$head:refs/heads/$branch" || return 1
    verified="$(provider_verify_existing_github "$repo" "$number" "$branch" "$base")" || return 1
    [ "$verified" = "$head" ] || return 1
  fi
  [ -z "$body_file" ] || gh pr edit "$number" --repo "github.com/$repo" --body-file "$body_file" >/dev/null || return 1
  printf 'Pull request: https://github.com/%s/pull/%s\n' "$repo" "$number"
}
