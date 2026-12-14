#!/usr/bin/env bash
# Create feature/<slug> at the exact current origin/dev in an available slot.
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: ./scripts/start-feature.sh <2-4 word description>"
  exit 1
fi

description="$*"
slug="$(echo "$description" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//')"

if [ -z "$slug" ]; then
  echo "Could not derive a branch slug from input."
  exit 1
fi

branch="feature/$slug"
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

bash "$script_dir/install-git-hooks.sh"

# A slot is available only when nothing in it could be left behind.
if [ -n "$(git status --porcelain --untracked-files=all)" ]; then
  echo "Refusing to create $branch: this checkout has uncommitted or untracked files."
  exit 1
fi
if [ -n "$(git rev-list --max-count=1 HEAD --not --remotes=origin)" ]; then
  echo "Refusing to create $branch: the current checkout has commits that are not on origin."
  exit 1
fi

if ! git fetch origin dev; then
  echo "Refusing to create $branch: could not fetch origin/dev."
  exit 1
fi
latest_dev="$(git rev-parse --verify 'origin/dev^{commit}')"

if git show-ref --verify --quiet "refs/heads/$branch" || git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
  echo "Refusing to create $branch: that branch already exists. Choose another description."
  exit 1
fi

git switch --no-track -c "$branch" "$latest_dev"

# Publication text from an earlier task must not reach this one.
for name in AI_COMMIT_MSG AI_PR_BODY_CUSTOM.md; do
  file="$(git rev-parse --git-path "$name")"
  [ ! -f "$file" ] || mv -f "$file" "$file.previous"
done

echo "Created and switched to $branch at $latest_dev"
