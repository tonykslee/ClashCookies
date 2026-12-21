#!/usr/bin/env bash
# Commit what is staged, integrate the latest target, push, and create or update
# the merge request. Safe to rerun after any failure.
# Exit codes: 0 published, 1 refused or failed, 3 target merged in: revalidate, then rerun.
set -euo pipefail

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
# shellcheck source=scripts/lib/provider.sh
. "$script_dir/lib/provider.sh"

die() {
  printf '%s\n' "$@" >&2
  exit 1
}

existing_pr=""
if [ "$#" -ne 0 ]; then
  [ "$#" -eq 2 ] && [ "$1" = "--existing-pr" ] && [[ "$2" =~ ^[1-9][0-9]*$ ]] ||
    die "Usage: bash scripts/commit-feature.sh [--existing-pr NUMBER]"
  existing_pr="$2"
fi

branch="$(git branch --show-current)"
base_branch="${PR_BASE_BRANCH:-dev}"
case "$branch" in
  ''|dev|main|"$base_branch") die "Publish from a feature branch, not '${branch:-a detached HEAD}'." ;;
esac

# --git-path keeps these files separate in every clone and linked worktree.
commit_msg_file="$(git rev-parse --git-path AI_COMMIT_MSG)"
custom_body_file="$(git rev-parse --git-path AI_PR_BODY_CUSTOM.md)"
body_file="$(git rev-parse --git-path AI_PR_BODY.md)"

provider="$(provider_name)"
if [ -n "$existing_pr" ]; then
  [ "$provider" = github ] && [ "$base_branch" = dev ] ||
    die "Refusing to publish existing PR #$existing_pr: this mode requires GitHub and base dev."
  pr_repo="$(provider_github_origin_repo)" ||
    die "Refusing to publish existing PR #$existing_pr: origin must use the same single GitHub repository for fetch and push."
  pr_head="$(provider_verify_existing_github "$pr_repo" "$existing_pr" "$branch" "$base_branch")" ||
    die "Refusing to publish existing PR #$existing_pr: could not verify its open state, repository, dev base and source branch '$branch'."
  git merge-base --is-ancestor "$pr_head" HEAD ||
    die "Refusing to publish existing PR #$existing_pr: local branch must contain its current remote head. Fetch and integrate it first."
fi
bash "$script_dir/install-git-hooks.sh"

[ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ] || die "A merge is in progress. Resolve it and commit before publishing."

# Publish only what was explicitly staged. This script never stages files, and
# refuses untracked or unstaged ones so local files cannot be swept into a commit.
# --untracked-files=all overrides any local setting that hides untracked files.
worktree_status="$(git status --porcelain --untracked-files=all)"
not_staged="$(printf '%s\n' "$worktree_status" | grep '^.[^ ]' || true)"
if [ -n "$not_staged" ]; then
  die "Refusing to publish: these files are untracked or have unstaged changes." \
    "$not_staged" \
    "Stage each intended file with 'git add -- <path>'. Move unrelated files out of the checkout, or list local-only files in .git/info/exclude."
fi

if ! git diff --cached --quiet; then
  [ -f "$commit_msg_file" ] || die "Missing $commit_msg_file. Save a Conventional Commit message first."
  head -n 1 "$commit_msg_file" | grep -q '[^[:space:]]' || die "First line of $commit_msg_file cannot be blank."
  echo "Committing staged files:"
  git diff --cached --name-status
  git commit -F "$commit_msg_file"
fi

git fetch origin "$base_branch" || die "Could not fetch origin/$base_branch. Local commits are kept; rerun when origin is reachable."
target="$(git rev-parse --verify "origin/$base_branch^{commit}")"

[ "$(git rev-list --count "$target..HEAD")" -gt 0 ] || die "No changes to commit."

merge_bases="$(git merge-base --all HEAD "$target" || true)"
[ "$(printf '%s\n' "$merge_bases" | grep -c .)" -eq 1 ] || die "History has no unique merge-base with origin/$base_branch. Nothing was published."

if ! git merge-base --is-ancestor "$target" HEAD; then
  if ! git merge --no-edit "origin/$base_branch"; then
    git merge --abort || true
    die "origin/$base_branch conflicts with this branch. The merge was aborted and your commits are intact." \
      "Run 'git merge origin/$base_branch', resolve the conflicts, commit, revalidate, then rerun this script."
  fi
  echo "Merged origin/$base_branch@$(git rev-parse --short "$target") into $branch. NOT published yet."
  echo "Rerun the affected validation on this merged revision, then run this script again."
  exit 3
fi

head_sha="$(git rev-parse HEAD)"
remote_refs="$(git ls-remote origin "refs/heads/$branch" "$(provider_mr_ref_pattern "$provider")")" ||
  die "Could not read origin. Local commits are kept; rerun when origin is reachable."

finish() {
  [ -z "$title" ] || git config "branch.$branch.ccMrTitle" "$title"
  # Keep the last published text for reference without leaking it into the next change.
  [ ! -f "$commit_msg_file" ] || mv -f "$commit_msg_file" "$commit_msg_file.published"
  [ -z "$custom_body_file" ] || [ ! -f "$custom_body_file" ] || mv -f "$custom_body_file" "$custom_body_file.published"
  echo "Published $branch at $head_sha (target origin/$base_branch@$target)."
}

# A title is sent only until the first successful publication, so a follow-up
# commit does not rename the merge request.
title=""
description_file=""
published_title="$(git config --get "branch.$branch.ccMrTitle" || true)"
if [ -z "$existing_pr" ] && [ -z "$published_title" ]; then
  if [ -f "$commit_msg_file" ]; then
    title="$(head -n 1 "$commit_msg_file" | tr -d '\r')"
  else
    title="$(git log --no-merges --reverse --format=%s "$target..HEAD" | sed -n 1p)"
  fi
fi

if [ -z "$existing_pr" ] && printf '%s\n' "$remote_refs" | grep -Eq "^$head_sha[[:space:]]+refs/heads/$branch\$"; then
  # Already pushed. Push options travel only with a ref update, so a missing
  # merge request cannot be recreated by pushing again.
  if printf '%s\n' "$remote_refs" | grep -Eq "^$head_sha[[:space:]]+refs/(merge-requests|pull)/"; then
    echo "origin already has this commit and its merge request."
    # Push options travel only with a new commit, so keep unsent text in place.
    if [ -n "$published_title" ] && [ -f "$custom_body_file" ]; then
      echo "WARNING: the description was NOT sent by this run. Edit the merge request in GitLab, or publish it with the next commit."
      echo "It remains in $custom_body_file"
      custom_body_file=""
    fi
    finish
    exit 0
  fi
  die "origin has this commit but no merge request was found. Open one here:" \
    "  $(provider_new_mr_url "$provider" "$branch" "$base_branch")" \
    "Use the description in $([ -f "$custom_body_file" ] && echo "$custom_body_file" || echo "$body_file")."
fi

source_body=""
if [ -f "$custom_body_file" ] && grep -q '[^[:space:]]' "$custom_body_file"; then
  source_body="$custom_body_file"
fi
if [ -n "$source_body" ] || { [ -z "$existing_pr" ] && [ -z "$published_title" ]; }; then
  {
    if [ -n "$source_body" ]; then
      cat "$source_body"
      echo
    else
      echo "## Summary"
      echo "- $title"
      echo
      echo "## Commits"
      git log --reverse --format='- %s (%h)' "$target..HEAD"
      echo
      echo "## Changed Files"
      git diff --name-only "$target..HEAD" | sed -n '1,30s/^/- /p'
    fi
    echo
    echo "## Publication"
    echo "- Head: \`$head_sha\`"
    echo "- Integrated target: \`origin/$base_branch@$target\`"
  } > "$body_file"
  description_file="$body_file"
fi

status=0
if [ -n "$existing_pr" ]; then
  if ! provider_publish_existing_github "$pr_repo" "$existing_pr" "$branch" "$base_branch" "$pr_head" "$head_sha" "$description_file"; then
    die "Existing PR #$existing_pr was not confirmed. Inspect that PR and rerun with --existing-pr $existing_pr. Never force-push or open a replacement."
  fi
  finish
  exit 0
fi
provider_publish "$provider" "$branch" "$base_branch" "$title" "$description_file" || status=$?
if [ "$status" -eq 2 ]; then
  die "The push succeeded but the merge request was not confirmed. Rerun this script to check, or open it here:" \
    "  $(provider_new_mr_url "$provider" "$branch" "$base_branch")"
fi
[ "$status" -eq 0 ] || die "Publication failed. Local commits are kept; fix the cause and rerun. Never force-push."

finish
