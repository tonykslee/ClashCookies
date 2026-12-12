#!/usr/bin/env bash
# Who may sign in to logs.duskhq.xyz with GitHub, and as what (issue #2378). Run as root.
#
#   access.sh list
#   access.sh grant <github-user-id> <Viewer|Editor> [label]
#   access.sh revoke <github-user-id>
#   access.sh sync                        re-apply the list after a failed or interrupted change
#
# The list in $ETC/grafana-access.list is the only source of truth. Every change recreates Grafana
# with it and then ends every GitHub session, so nobody keeps access or a role they no longer have.
# If that cannot be completed, the public side is disconnected. The local admin login over the SSH
# tunnel is never touched. Used by install.sh: prepare <owner-id> <directory>, revoke-sessions.
set -euo pipefail

ETC="${DUSK_LOGS_ETC:-/etc/clashcookies}"
LIST="$ETC/grafana-access.list"
ENV_FILE="$ETC/logs-ingress.env"
NETWORK="${DUSK_LOGS_NETWORK:-dusk-logs-edge}"
GRAFANA=clashcookies-grafana
URL=http://127.0.0.1:3000
RETRIES="${DUSK_LOGS_RETRIES:-60}"
TEST_MODE=0
if [ "${DUSK_LOGS_TEST:-}" = 1 ]; then
  TEST_MODE=1
  GRAFANA="${DUSK_LOGS_GRAFANA:-$GRAFANA}"
fi
# Numbers above 15 digits would not compare exactly in Grafana's role expression.
ID_RE='^[1-9][0-9]{0,14}$'
LABEL_RE='^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'

die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }
usage() { die "usage: $0 list | grant <github-user-id> <Viewer|Editor> [label] | revoke <github-user-id> | sync" 64; }

# Validated "id role [label]" lines of a list file. Anything unexpected stops the caller.
entries() { # file
  local line id role label rest seen=" "
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    read -r id role label rest <<<"$line"
    [[ "$id" =~ $ID_RE && "$role" =~ ^(Viewer|Editor)$ && -z "$rest" ]] || die "invalid line in $1: $line"
    [[ -z "$label" || "$label" =~ $LABEL_RE ]] || die "invalid label in $1: $line"
    case "$seen" in *" $id "*) die "GitHub ID listed twice in $1: $id" ;; esac
    seen+="$id "
    echo "$id $role${label:+ $label}"
  done <"$1"
}

recorded_owner() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n 's/^DUSK_LOGS_OWNER_GITHUB_ID=//p' "$ENV_FILE"
}

# JMESPath over GitHub's /user response. No match yields false, which strict mapping rejects.
role_path() { # entries
  local id role _ out=""
  while read -r id role _; do
    out+="${out:+ || }id == \`$id\` && '$role'"
  done <<<"$1"
  printf '%s' "$out"
}

# Replace the list and the compose env file together, each atomically.
write_config() { # owner-id entries directory
  (
    umask 077
    {
      echo "# <github-user-id> <Viewer|Editor> [label]. Change with access.sh, which also ends sessions."
      printf '%s\n' "$2"
    } >"$3/grafana-access.list.new"
    printf 'DUSK_LOGS_OWNER_GITHUB_ID=%s\nDUSK_LOGS_ROLE_PATH="%s"\n' "$1" "$(role_path "$2")" >"$3/logs-ingress.env.new"
  )
  mv "$3/grafana-access.list.new" "$3/grafana-access.list"
  mv "$3/logs-ingress.env.new" "$3/logs-ingress.env"
}

# The owner is always listed as Editor. A different owner is refused: a mistyped ID would otherwise
# give a stranger Editor beside the real one.
prepare() { # owner-id directory
  [[ "$1" =~ $ID_RE ]] || die "the owner ID must be a numeric GitHub user ID"
  local current was label others
  was="$(recorded_owner)"
  [ -z "$was" ] || [ "$was" = "$1" ] || die "the recorded owner is $was, not $1; edit $ENV_FILE by hand to change the owner"
  current="$(entries "$LIST")" || exit 1
  label="$(awk -v id="$1" '$1 == id { print $3 }' <<<"$current")"
  others="$(awk -v id="$1" '$1 != id && NF' <<<"$current")"
  write_config "$1" "$1 Editor${label:+ $label}${others:+$'\n'$others}" "$2"
}

# The password goes to curl on stdin, never on a command line.
admin_curl() {
  local pw
  pw="$(cat "$ETC/grafana-admin-password")" || return 1
  pw="${pw//\\/\\\\}"
  pw="${pw//\"/\\\"}"
  printf 'user = "admin:%s"\n' "$pw" | curl -fsS -m 10 -K - "$@"
}

# End every session of every account except the local admin, and confirm none remain.
revoke_sessions() {
  local users ids id left
  users="$(admin_curl "$URL/api/users?perpage=1000")" || return 1
  ids="$(printf '%s' "$users" | python3 -I -c '
import json, sys
sys.stdout.write(" ".join(str(int(u["id"])) for u in json.load(sys.stdin) if u["login"] != "admin"))
')" || return 1
  for id in $ids; do
    admin_curl -X POST "$URL/api/admin/users/$id/logout" >/dev/null || return 1
    left="$(admin_curl "$URL/api/admin/users/$id/auth-tokens")" || return 1
    [ "$left" = "[]" ] || { echo "Grafana user $id still has a session" >&2; return 1; }
  done
}

grafana_ready() {
  local i
  for ((i = 0; i < RETRIES; i++)); do
    curl -fsS -m 5 "$URL/api/health" >/dev/null 2>&1 && return 0
    sleep 2
  done
  echo "Grafana did not become ready" >&2
  return 1
}

# Is the running container using this role expression?
applied() { # entries
  local env
  env="$(docker inspect "$GRAFANA" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null)" || return 1
  # Not piped: grep -q exiting early would fail the pipeline under pipefail.
  grep -q -x -F "GF_AUTH_GITHUB_ROLE_ATTRIBUTE_PATH=$(role_path "$1")" <<<"$env"
}

# Recreate Grafana from the compose files it is running with, so only the role expression changes.
recreate_grafana() { # entries
  local files project file args=()
  files="$(docker inspect "$GRAFANA" --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}')" || return 1
  project="$(docker inspect "$GRAFANA" --format '{{index .Config.Labels "com.docker.compose.project"}}')" || return 1
  if [[ "$files" != *docker-compose.grafana.yml* ]]; then
    echo "NOTE: GitHub sign-in is not applied to $GRAFANA. The list is saved; install.sh --apply enables it."
    return 0
  fi
  local IFS=,
  for file in $files; do args+=(-f "$file"); done
  unset IFS
  docker compose -p "$project" --env-file "$ENV_FILE" "${args[@]}" --profile grafana \
    up -d --no-deps --no-build --force-recreate grafana || return 1
  grafana_ready || return 1
  applied "$1" || { echo "the running Grafana does not have the new role expression" >&2; return 1; }
}

fail_closed() {
  trap - INT TERM HUP
  if docker network disconnect "$NETWORK" "$GRAFANA" >/dev/null 2>&1; then
    echo "Public access is now CLOSED (the SSH tunnel still works)." >&2
  else
    echo "WARNING: could not disconnect $GRAFANA from $NETWORK; check that public access is closed." >&2
  fi
  die "the list is saved but NOT fully enforced. Fix the cause, then run: sudo bash $0 sync" 2
}

enforce() { # entries
  trap fail_closed INT TERM HUP
  recreate_grafana "$1" || fail_closed
  revoke_sessions || fail_closed
  trap - INT TERM HUP
  echo "Done. All GitHub sessions were ended; permitted users sign in again."
}

show() { # owner-id entries
  local id role label
  printf '%-16s %-7s %s\n' "GITHUB ID" ROLE LABEL
  while read -r id role label; do
    [ "$id" != "$1" ] || label="${label:+$label }(owner)"
    printf '%-16s %-7s %s\n' "$id" "$role" "$label"
  done <<<"$2"
  if applied "$2"; then
    echo "Applied to the running Grafana: yes"
  else
    echo "Applied to the running Grafana: NO (run: sudo bash $0 sync)"
  fi
}

main() {
  [ "$TEST_MODE" -eq 1 ] || [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
  local cmd="${1:-}"
  [ $# -eq 0 ] || shift
  case "$cmd" in list | grant | revoke | sync | prepare | revoke-sessions) ;; *) usage ;; esac

  if [ "$cmd" != list ] && command -v flock >/dev/null 2>&1; then
    exec 9>"$ETC/grafana-access.lock"
    flock -n 9 || die "another access change is running"
  fi
  case "$cmd" in
    prepare) [ $# -eq 2 ] || usage; prepare "$1" "$2"; return ;;
    revoke-sessions) revoke_sessions; return ;;
  esac

  local owner current id role label old
  owner="$(recorded_owner)"
  [ -n "$owner" ] && [ -f "$LIST" ] || die "no allowlist yet; run install.sh --apply first"
  current="$(entries "$LIST")" || exit 1
  grep -q -x -E "$owner Editor( .*)?" <<<"$current" || die "$LIST must list the owner $owner as Editor"

  case "$cmd" in
    list)
      [ $# -eq 0 ] || usage
      show "$owner" "$current"
      return
      ;;
    grant)
      [ $# -eq 2 ] || [ $# -eq 3 ] || usage
      id="$1" role="$2" label="${3:-}"
      [[ "$id" =~ $ID_RE ]] || die "not a numeric GitHub user ID: $id (find it with: gh api users/<login> --jq .id)"
      [[ "$role" =~ ^(Viewer|Editor)$ ]] || die "role must be Viewer or Editor: $role"
      [[ -z "$label" || "$label" =~ $LABEL_RE ]] || die "label must be letters, digits and hyphens (for example the GitHub login)"
      [ "$id" != "$owner" ] || [ "$role" = Editor ] || die "the owner stays Editor"
      old="$(awk -v id="$id" '$1 == id { print $3 }' <<<"$current")"
      label="${label:-$old}"
      current="$(awk -v id="$id" '$1 != id' <<<"$current")"$'\n'"$id $role${label:+ $label}"
      echo "Granting $role to GitHub ID $id"
      ;;
    revoke)
      [ $# -eq 1 ] || usage
      id="$1"
      [[ "$id" =~ $ID_RE ]] || die "not a numeric GitHub user ID: $id"
      [ "$id" != "$owner" ] || die "the owner cannot be revoked"
      # Still enforced when already absent, so a repeat completes an interrupted revocation.
      grep -q "^$id " <<<"$current" || echo "GitHub ID $id is not listed"
      current="$(awk -v id="$id" '$1 != id' <<<"$current")"
      echo "Revoking GitHub ID $id"
      ;;
    sync) [ $# -eq 0 ] || usage ;;
  esac
  [ -s "$ETC/grafana-admin-password" ] || die "missing $ETC/grafana-admin-password; sessions could not be ended"
  write_config "$owner" "$current" "$ETC"
  enforce "$current"
}

main "$@"
