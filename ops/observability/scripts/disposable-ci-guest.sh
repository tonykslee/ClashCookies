# Sourced by the disposable acceptance fixtures.
is_clashcookies_ci_guest() {
  local marker=/etc/clashcookies-ci/disposable-guest
  [[ "${CLASHCOOKIES_DISPOSABLE_CI:-}" == 1 && "$(uname -s)" == Linux &&
    -f "$marker" && ! -L "$marker" &&
    "$(stat -c '%u:%a' "$marker")" == 0:444 &&
    "$(<"$marker")" == "clashcookies disposable Linux CI guest v1" ]]
}
