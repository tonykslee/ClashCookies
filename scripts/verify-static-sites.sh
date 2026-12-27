#!/usr/bin/env bash
# Run focused, dependency-free checks for the named static website packages.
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
    # The optional Playwright scenario is exercised separately when the
    # reusable local browser environment is available; it is not a bot test.
    [[ "$test_file" == "ops/weights/browser.test.mjs" ]] || filtered+=("$test_file")
  done
  node --test "${filtered[@]}"
fi
