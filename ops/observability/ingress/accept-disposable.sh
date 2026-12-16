#!/usr/bin/env bash
# Disposable acceptance of the real overlays: pinned Caddy, Grafana and VictoriaLogs with a
# stand-in GitHub and API. Everything gets a unique project, container, network and volume name,
# publishes no host port and is removed on exit. Needs Docker Compose 2.24+.
#
#   bash ops/observability/ingress/accept-disposable.sh
#
# DRIVER_IMAGE      any image with Node (default node:24-alpine)
# BROWSER_HOLD=600  instead of testing, publish on loopback only (18080 logs site over http,
#                   13000 Grafana, 19000 stand-in provider), seed data and wait that many seconds
#                   for a manual browser check at http://logs.localhost:18080
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
source "$repo/ops/observability/scripts/disposable-ci-guest.sh"
driver_image="${DRIVER_IMAGE:-node:24-alpine}"
hold="${BROWSER_HOLD:-}"
id="dusk-logs-accept-$$-$RANDOM"
work="$(mktemp -d)"
chmod 755 "$work"

export DUSK_LOGS_DIR="$here" DUSK_API_CADDYFILE="$repo/ops/ingress/Caddyfile" DUSK_LOGS_NETWORK="$id-edge"
export GRAFANA_ADMIN_PASSWORD_FILE="$work/password"
export DUSK_LOGS_CLIENT_ID_FILE="$work/client-id" DUSK_LOGS_CLIENT_SECRET_FILE="$work/client-secret"
password="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$password" >"$work/password"
printf 'disposable-id' >"$work/client-id"
printf 'SENTINELSECRET' >"$work/client-secret"
chmod 444 "$work/password" "$work/client-id" "$work/client-secret"

# The allowlist and role expression come from the real access.sh, run against the disposable
# Grafana. Its loopback curl runs inside that container, since no port is published.
mkdir "$work/etc" "$work/bin"
cp "$work/password" "$work/etc/grafana-admin-password"
printf '#!/bin/sh\nexec docker exec -i "%s-grafana" curl "$@"\n' "$id" >"$work/bin/curl"
chmod +x "$work/bin/curl"
access() {
  # A change replaces the Grafana container, so keep its log for the redaction check.
  docker logs "$id-grafana" >>"$work/grafana.log" 2>&1 || true
  PATH="$work/bin:$PATH" DUSK_LOGS_TEST=1 DUSK_LOGS_ETC="$work/etc" DUSK_LOGS_GRAFANA="$id-grafana" bash "$here/access.sh" "$@"
}
access prepare 18295450 "$work/etc"

auth_url=http://provider.invalid/authorize
site=logs.duskhq.xyz
tls="tls internal"
grafana_ports='!reset []' caddy_ports='!reset []'
driver_publish=()
browser_url=""
if [ -n "$hold" ]; then
  auth_url=http://localhost:19000/authorize
  site=http://logs.localhost
  tls=""
  grafana_ports='!override ["127.0.0.1:13000:3000"]'
  caddy_ports='!override ["127.0.0.1:18080:80"]'
  driver_publish=(-p 127.0.0.1:19000:9000)
  browser_url=http://logs.localhost:18080
fi

cat >"$work/observability.yml" <<YML
services:
  victoria-logs:
    container_name: $id-victoria
    ports: !reset []
  grafana:
    container_name: $id-grafana
    ports: $grafana_ports
    environment:
      GF_AUTH_GITHUB_AUTH_URL: $auth_url
      GF_AUTH_GITHUB_TOKEN_URL: http://driver:9000/token
      GF_AUTH_GITHUB_API_URL: http://driver:9000/user
YML
cat >"$work/ingress.yml" <<YML
services:
  caddy:
    container_name: $id-caddy
    ports: $caddy_ports
    environment:
      DUSK_API_SITE: api.localhost
      DUSK_API_UPSTREAM: driver:8081
      DUSK_LOGS_SITE: $site
      DUSK_LOGS_TLS: "$tls"
      DUSK_LOGS_UPSTREAM: grafana:3000
networks:
  app:
    name: $id-app
YML
observability=(docker compose -p "$id-obs" --env-file "$work/etc/logs-ingress.env" -f "$repo/ops/observability/docker-compose.yml"
  -f "$here/docker-compose.grafana.yml" -f "$work/observability.yml" --profile grafana)
ingress=(docker compose -p "$id-in" -f "$repo/ops/ingress/docker-compose.yml"
  -f "$here/docker-compose.ingress.yml" -f "$work/ingress.yml")

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    # Only disposable values exist here.
    docker logs --tail 80 "$id-grafana" 2>&1 | grep -Ei 'level=(error|warn)' | tail -20 || true
    docker logs --tail 20 "$id-caddy" 2>&1 || true
  fi
  docker rm -f "$id-driver" >/dev/null 2>&1 || true
  "${ingress[@]}" down -v >/dev/null 2>&1 || true
  "${observability[@]}" down -v >/dev/null 2>&1 || true
  docker network rm "$id-app" "$id-edge" >/dev/null 2>&1 || true
  rm -rf "${work:?}"
}
trap cleanup EXIT

docker network create "$id-app" >/dev/null
docker network create --internal "$id-edge" >/dev/null
if ! docker image inspect clashcookies-grafana:13.4.0-victorialogs-0.35.0 >/dev/null 2>&1; then
  ci_build=()
  if is_clashcookies_ci_guest; then
    ci_build=(-f "$repo/ops/observability/scripts/compose.disposable-ci-build.yml")
  fi
  "${observability[@]}" "${ci_build[@]}" build grafana >/dev/null
fi
"${observability[@]}" up -d --no-build victoria-logs grafana >/dev/null
"${ingress[@]}" up -d caddy >/dev/null

fail() { echo "FAIL  $1"; exit 1; }
docker create --name "$id-driver" --network "$id-app" --network-alias driver -e ADMIN_PASSWORD="$password" \
  -e BROWSER_LOGS_URL="$browser_url" "${driver_publish[@]}" --memory 128m --entrypoint node "$driver_image" \
  /driver.js serve >/dev/null
docker network connect --alias driver "${id}-obs_default" "$id-driver"
docker cp "$here/accept-driver.js" "$id-driver:/driver.js"
docker cp "$repo/ops/observability/scripts/stream-docker-logs.js" "$id-driver:/forwarder.js"
docker start "$id-driver" >/dev/null
# Seed only once Grafana is up, so the queries follow the insert as closely on a slow host as on a
# fast one and a missing visibility wait cannot pass by luck.
for i in $(seq 1 90); do
  docker exec "$id-grafana" wget -q -O /dev/null http://127.0.0.1:3000/api/health 2>/dev/null && break
  [ "$i" -lt 90 ] || { echo "FAIL  Grafana did not become healthy"; exit 1; }
  sleep 1
done
docker exec "$id-driver" node /driver.js seed

if [ -n "$hold" ]; then
  echo "READY for browser checks; disposable admin password: $password"
  sleep "$hold"
  exit 0
fi

root_ca=/data/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 60); do
  docker cp "$id-caddy:$root_ca" "$work/ca.crt" >/dev/null 2>&1 && break
  sleep 1
done
chmod 444 "$work/ca.crt"
docker cp "$work/ca.crt" "$id-driver:/ca.crt"
docker exec "$id-driver" node /driver.js test

# Grant, downgrade and revoke a second account. Each phase checks that earlier sessions are dead.
access grant 5550001 Editor maintainer
docker exec "$id-driver" node /driver.js promoted
access grant 5550001 Viewer
docker exec "$id-driver" node /driver.js demoted
access revoke 5550001
docker exec "$id-driver" node /driver.js revoked

# A change that cannot end sessions must disconnect the public side, and sync must restore it.
rm -f "$work/etc/grafana-admin-password"
printf 'wrong' >"$work/etc/grafana-admin-password"
code=0
access sync || code=$?
[ "$code" = 2 ] || fail "sync without a working admin password exited $code"
[ "$(docker ps -a --filter "network=$id-edge" --format '{{.Names}}')" = "$id-caddy" ] || fail "public side left connected"
cp -f "$work/password" "$work/etc/grafana-admin-password"
access sync
echo "PASS  an unenforceable change closes public access and sync restores it"

# Isolation, by membership and by address, not only by name.
members="$(docker ps -a --filter "network=$id-edge" --format '{{.Names}}' | LC_ALL=C sort | tr '\n' ' ')"
[ "$members" = "$id-caddy $id-grafana " ] || fail "edge network members: $members"
victoria_ip="$(docker inspect "$id-victoria" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
[ -n "$victoria_ip" ] || fail "no VictoriaLogs address"
docker exec "$id-grafana" wget -q -T 3 -O /dev/null "http://$victoria_ip:9428/health" \
  || fail "positive control: Grafana cannot reach VictoriaLogs"
for target in "$victoria_ip" victoria-logs; do
  if docker exec "$id-caddy" wget -q -T 3 -O /dev/null "http://$target:9428/health" 2>/dev/null; then
    fail "Caddy can reach VictoriaLogs at $target"
  fi
done
[ -z "$(docker port "$id-caddy")$(docker port "$id-grafana")$(docker port "$id-victoria")" ] || fail "a host port was published"
echo "PASS  edge network holds only Caddy and Grafana; Caddy cannot reach VictoriaLogs by name or address"
docker stats --no-stream --format 'INFO  {{.Name}} {{.MemUsage}} cpu={{.CPUPerc}}' "$id-caddy" "$id-grafana" "$id-victoria"

docker stop "$id-grafana" >/dev/null
docker exec "$id-driver" node /driver.js outage
docker cp "$id-driver:/sentinels.txt" "$work/sentinels.txt"
[ "$(wc -l <"$work/sentinels.txt")" -ge 8 ] || fail "too few sentinels to prove redaction"
docker logs "$id-caddy" >"$work/caddy.log" 2>&1
docker logs "$id-grafana" >>"$work/grafana.log" 2>&1
grep -q '"status":502' "$work/caddy.log" || fail "expected the outage in the access log"
for name in caddy grafana; do
  count="$(grep -c -F -f "$work/sentinels.txt" "$work/$name.log" || true)"
  if [ "$count" != 0 ]; then
    # Show where, never what.
    grep -F -f "$work/sentinels.txt" "$work/$name.log" | awk 'NR==FNR{v[$0]=1;next}{for(k in v){while((i=index($0,k))>0){$0=substr($0,1,i-1) "<masked>" substr($0,i+length(k))}}print}' "$work/sentinels.txt" - | cut -c1-600
    fail "$name log holds a secret, OAuth code/state or cookie value on $count line(s)"
  fi
done
echo "PASS  no password, client secret, OAuth code or state, token or cookie value in Caddy or Grafana logs"

# Rollback: recreate from the base files (plus the disposable names), as install.sh --rollback does.
cat >"$work/ingress-base.yml" <<YML
services:
  caddy:
    container_name: $id-caddy
    ports: !reset []
    environment:
      DUSK_API_SITE: api.localhost
      DUSK_API_UPSTREAM: driver:8081
networks:
  app:
    name: $id-app
YML
sed '/environment:/,$d' "$work/observability.yml" >"$work/observability-base.yml"
docker compose -p "$id-in" -f "$repo/ops/ingress/docker-compose.yml" -f "$work/ingress-base.yml" \
  up -d --no-deps caddy >/dev/null 2>&1
docker compose -p "$id-obs" -f "$repo/ops/observability/docker-compose.yml" -f "$work/observability-base.yml" \
  --profile grafana up -d --no-deps --no-build grafana >/dev/null 2>&1
[ -z "$(docker ps -a --filter "network=$id-edge" --format '{{.Names}}')" ] || fail "edge network in use after rollback"
docker network rm "$id-edge" >/dev/null
docker exec "$id-driver" node /driver.js rollback
echo "all checks passed"
