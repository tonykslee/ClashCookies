#!/usr/bin/env bash
# Run focused checks for the named static website packages.
set -euo pipefail

profile="${1:-}"
[[ -n "$profile" ]] || { echo "Usage: $0 legal-pages[,weights]" >&2; exit 2; }
IFS=',' read -r -a sites <<<"$profile"

seen_legal=false
seen_weights=false
for site in "${sites[@]}"; do
  case "$site" in
    legal-pages)
      [[ "$seen_legal" == false ]] || { echo "duplicate site in profile" >&2; exit 2; }
      seen_legal=true
      ;;
    weights)
      [[ "$seen_weights" == false ]] || { echo "duplicate site in profile" >&2; exit 2; }
      seen_weights=true
      ;;
    *) echo "unknown static website profile: $site" >&2; exit 2 ;;
  esac
done

if [[ "$seen_legal" == true ]]; then
  python3 -m unittest ops/legal-pages/test_preview.py
fi

if [[ "$seen_weights" == true ]]; then
  python3 -m unittest ops/weights/test_preview.py
  node_tests=(ops/weights/*.test.mjs ops/weights/local-assets/*.test.mjs)
  filtered=()
  for test_file in "${node_tests[@]}"; do
    # Keep the exhaustive interactive scenario out of static CI. A focused
    # browser smoke runs below against the actual local preview instead.
    [[ "$test_file" == "ops/weights/browser.test.mjs" ]] || filtered+=("$test_file")
  done
  node --test "${filtered[@]}"
fi

# Requires the pinned Playwright driver supplied by CI and a preinstalled browser.
# The smoke uses loopback previews and blocks any non-fixture external request.
node scripts/static-website-browser-smoke.mjs "$profile"
