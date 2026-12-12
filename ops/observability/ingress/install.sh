#!/usr/bin/env bash
# Install, or roll back, the owner-only Grafana ingress (issue #2360).
# Recreates only the Grafana and Caddy containers. Never touches VictoriaLogs, Dusk, PostgreSQL,
# volumes, the firewall or DNS, and never prints a secret.
#
#   install.sh --preflight --owner-id=N
#   install.sh --apply     --owner-id=N
#   install.sh --rollback
#
# Run as root from a root-owned copy of this directory taken from the reviewed revision.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEST="${DUSK_LOGS_DIR:-/opt/dusk-logs-ingress}"
ETC="${DUSK_LOGS_ETC:-/etc/clashcookies}"
ENV_FILE="$ETC/logs-ingress.env"
NETWORK=dusk-logs-edge
GRAFANA=clashcookies-grafana
CADDY=dusk-ingress-caddy
API_HOST=api.duskhq.xyz
LOGS_HOST=logs.duskhq.xyz
FILES=(logs.caddy Caddyfile.with-logs docker-compose.ingress.yml docker-compose.grafana.yml install.sh)
TEST_MODE=0
if [ -n "${DUSK_LOGS_DIR:-}" ] && [ "${DUSK_LOGS_TEST:-}" = 1 ]; then TEST_MODE=1; fi
RETRIES="${DUSK_LOGS_RETRIES:-60}"

die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }
need_root() { [ "$TEST_MODE" -eq 1 ] || [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"; }
label() { docker inspect "$1" --format "{{index .Config.Labels \"com.docker.compose.$2\"}}"; }

# Base compose files of the running services. Recorded before anything changes, because a failed
# recreation can remove the container that carried the labels.
load_base() {
  local g c
  if g="$(label "$GRAFANA" project.config_files)" && c="$(label "$CADDY" project.config_files)" \
    && [ -n "$g" ] && [ -n "$c" ]; then
    # The first file listed is the base; overlays follow it.
    BASE_GRAFANA="${g%%,*}"
    BASE_CADDY="${c%%,*}"
    GRAFANA_PROJECT="$(label "$GRAFANA" project)"
    CADDY_PROJECT="$(label "$CADDY" project)"
  elif [ -f "$DEST/base.env" ]; then
    # shellcheck disable=SC1091
    . "$DEST/base.env"
  else
    die "containers $GRAFANA and $CADDY not found and no recorded base files"
  fi
  [ -f "$BASE_GRAFANA" ] || die "base Grafana compose file not found: $BASE_GRAFANA"
  [ -f "$BASE_CADDY" ] || die "base ingress compose file not found: $BASE_CADDY"
  export DUSK_LOGS_DIR="$DEST"
  export DUSK_API_CADDYFILE="${BASE_CADDY%/*}/Caddyfile"
}

grafana_compose() { # overlay-dir|"" args...
  local overlay="$1"; shift
  if [ -n "$overlay" ]; then
    docker compose -p "$GRAFANA_PROJECT" --env-file "$ENV_FILE" -f "$BASE_GRAFANA" -f "$overlay/docker-compose.grafana.yml" --profile grafana "$@"
  else
    docker compose -p "$GRAFANA_PROJECT" -f "$BASE_GRAFANA" --profile grafana "$@"
  fi
}
caddy_compose() { # overlay-dir|"" args...
  local overlay="$1"; shift
  if [ -n "$overlay" ]; then
    docker compose -p "$CADDY_PROJECT" -f "$BASE_CADDY" -f "$overlay/docker-compose.ingress.yml" "$@"
  else
    docker compose -p "$CADDY_PROJECT" -f "$BASE_CADDY" "$@"
  fi
}

# HTTP status of a URL on this host's own ingress, with normal certificate verification.
status() { curl -s -m 10 -o /dev/null -w '%{http_code}' --resolve "$1:443:127.0.0.1" "https://$1$2" || true; }
expect() { # host path status
  local i got=""
  for ((i = 0; i < RETRIES; i++)); do
    got="$(status "$1" "$2")"
    [ "$got" = "$3" ] && return 0
    sleep 2
  done
  echo "expected $3 from https://$1$2, last status: $got" >&2
  return 1
}
grafana_ready() {
  local i
  for ((i = 0; i < RETRIES; i++)); do
    curl -fsS -m 5 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && return 0
    sleep 2
  done
  echo "Grafana did not become ready on 127.0.0.1:3000" >&2
  return 1
}

write_env() { # owner-id target
  (umask 077; printf 'DUSK_LOGS_OWNER_GITHUB_ID=%s\n' "$1" >"$2")
}

preflight() { # owner-id
  need_root
  [[ "$1" =~ ^[1-9][0-9]{0,18}$ ]] || die "--owner-id must be the owner's numeric GitHub user ID"
  local f s
  for f in "${FILES[@]}"; do [ -f "$HERE/$f" ] || die "missing source: $HERE/$f"; done
  for f in grafana-admin-password grafana-github-client-id grafana-github-client-secret; do
    [ -s "$ETC/$f" ] || die "missing or empty secret file: $ETC/$f (see the runbook)"
    s="$(stat -c '%a %u %g' "$ETC/$f")"
    [ "$TEST_MODE" -eq 1 ] || [ "$s" = "440 0 0" ] || die "$ETC/$f must be mode 0440 root:root (is $s)"
  done
  load_base
  grafana_ready || die "Grafana is not healthy before the change; fix that first"

  local want got
  want="$(getent ahostsv4 "$API_HOST" | awk 'NR==1{print $1}')"
  got="$(getent ahostsv4 "$LOGS_HOST" | awk '{print $1}' | sort -u | tr '\n' ' ')"
  [ -n "$want" ] && [ "$got" = "$want " ] || die "DNS: $LOGS_HOST resolves to '${got% }', expected only '$want' (create the A record first)"
  if getent ahosts "$LOGS_HOST" | awk '{print $1}' | grep -v '^::ffff:' | grep -q ':'; then
    die "DNS: $LOGS_HOST has an IPv6 address; remove the AAAA record"
  fi

  expect "$API_HOST" /api/v1/commands 401 || die "the API ingress is not healthy before the change; fix that first"

  local tmp
  tmp="$(mktemp -d)"
  write_env "$1" "$tmp/env"
  ENV_FILE="$tmp/env" grafana_compose "$HERE" config -q || die "Grafana compose configuration is invalid"
  DUSK_LOGS_DIR="$HERE" caddy_compose "$HERE" config -q || die "ingress compose configuration is invalid"
  local image
  image="$(docker inspect "$CADDY" --format '{{.Config.Image}}')"
  docker run --rm --network none --memory 96m -e DUSK_API_SITE="$API_HOST" -e DUSK_API_UPSTREAM=clashcookies-app:8081 \
    -e DUSK_LOGS_SITE="$LOGS_HOST" -e DUSK_LOGS_UPSTREAM="$GRAFANA:3000" \
    -v "$HERE/Caddyfile.with-logs:/etc/caddy/Caddyfile:ro" -v "$HERE/logs.caddy:/etc/caddy/logs.caddy:ro" \
    -v "$DUSK_API_CADDYFILE:/etc/caddy/Caddyfile.api:ro" \
    "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || die "combined Caddy configuration failed validation"
  rm -rf "${tmp:?}"
  echo "PREFLIGHT OK"
}

restore() {
  local failed=0
  # Ingress first: it closes the public side before Grafana is touched.
  caddy_compose "" up -d --no-deps caddy || failed=1
  grafana_compose "" up -d --no-deps --no-build grafana || failed=1
  grafana_ready || failed=1
  if docker network inspect "$NETWORK" >/dev/null 2>&1; then docker network rm "$NETWORK" >/dev/null || failed=1; fi
  expect "$API_HOST" /api/v1/commands 401 || failed=1
  return "$failed"
}

apply() { # owner-id
  preflight "$1"
  install -d -m 0755 "$DEST"
  local f
  for f in "${FILES[@]}"; do
    if [ "$HERE/$f" != "$DEST/$f" ]; then install -m 0644 "$HERE/$f" "$DEST/$f"; fi
  done
  write_env "$1" "$ENV_FILE"
  printf 'BASE_GRAFANA=%q\nBASE_CADDY=%q\nGRAFANA_PROJECT=%q\nCADDY_PROJECT=%q\n' \
    "$BASE_GRAFANA" "$BASE_CADDY" "$GRAFANA_PROJECT" "$CADDY_PROJECT" >"$DEST/base.env"
  docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create --internal "$NETWORK" >/dev/null

  if grafana_compose "$DEST" up -d --no-deps --no-build grafana \
    && grafana_ready \
    && caddy_compose "$DEST" up -d --no-deps caddy \
    && expect "$API_HOST" /api/v1/commands 401 \
    && expect "$API_HOST" /docs 200 \
    && expect "$LOGS_HOST" /api/user 401 \
    && expect "$LOGS_HOST" /metrics 403; then
    echo "APPLY OK. Now sign in at https://$LOGS_HOST and run the external checks in the runbook."
    return 0
  fi
  echo "apply failed; rolling back" >&2
  if restore; then die "apply failed; previous configuration restored"; fi
  die "apply failed and rollback is INCOMPLETE; follow the runbook's break-glass steps" 2
}

rollback() {
  need_root
  load_base
  restore || die "rollback incomplete; follow the runbook's break-glass steps" 2
  echo "ROLLBACK OK (Grafana data, secrets, certificates and DNS are unchanged)"
}

mode="${1:-}"
owner=""
case "${2:-}" in
  --owner-id=*) owner="${2#*=}" ;;
  "") ;;
  *) die "unknown option: $2" 64 ;;
esac
case "$mode" in
  --preflight) preflight "$owner" ;;
  --apply) apply "$owner" ;;
  --rollback) rollback ;;
  *) die "usage: $0 --preflight --owner-id=N | --apply --owner-id=N | --rollback" 64 ;;
esac
