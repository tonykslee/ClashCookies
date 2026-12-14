# Git hosting provider adapter, sourced by scripts/commit-feature.sh.
# Everything else in the workflow is plain Git against the `origin` remote.
#
# A provider implements:
#   publish:  push HEAD and create or update the merge request
#   mr refs:  the ls-remote pattern that lists merge request heads
#   new URL:  where the owner can open a merge request by hand

# gitlab.com is detected from the URL. Any other host must be chosen explicitly
# with `git config --local clashcookies.provider <gitlab|github>`.
provider_name() {
  local configured url
  configured="$(git config --get clashcookies.provider || true)"
  url="$(git remote get-url --push origin)" || return 1
  case "$url" in
    *github.com*)
      if [ "$configured" != github ]; then
        echo "origin points to GitHub, which is not the publish target. Point origin at GitLab (see docs/ai-development-details.md)." >&2
        return 1
      fi
      ;;
  esac
  if [ -z "$configured" ]; then
    case "$url" in
      https://gitlab.com/*|git@gitlab.com:*|ssh://git@gitlab.com/*) configured=gitlab ;;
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
