#!/usr/bin/env bash
# Disposable acceptance of the real overlays: pinned Caddy, Grafana and VictoriaLogs with a
# stand-in GitHub and API. Everything gets a unique project, container, network and volume name,
# publishes no host port and is removed on exit. Needs Docker Compose 2.24+.
#
#   bash ops/observability/ingress/accept-disposable.sh
#
# DRIVER_IMAGE  any image with Node (default node:24-alpine)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
driver_image="${DRIVER_IMAGE:-node:24-alpine}"
id="dusk-logs-accept-$$-$RANDOM"
work="$(mktemp -d)"
chmod 755 "$work"

export DUSK_LOGS_DIR="$here" DUSK_API_CADDYFILE="$repo/ops/ingress/Caddyfile" DUSK_LOGS_NETWORK="$id-edge"
export DUSK_LOGS_OWNER_GITHUB_ID=18295450
export GRAFANA_ADMIN_PASSWORD_FILE="$work/password"
export DUSK_LOGS_CLIENT_ID_FILE="$work/client-id" DUSK_LOGS_CLIENT_SECRET_FILE="$work/client-secret"
password="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$password" >"$work/password"
printf 'disposable-id' >"$work/client-id"
printf 'disposable-secret' >"$work/client-secret"
chmod 444 "$work/password" "$work/client-id" "$work/client-secret"

cat >"$work/observability.yml" <<YML
services:
  victoria-logs:
    container_name: $id-victoria
    ports: !reset []
  grafana:
    container_name: $id-grafana
    ports: !reset []
    environment:
      GF_AUTH_GITHUB_AUTH_URL: http://provider.invalid/authorize
      GF_AUTH_GITHUB_TOKEN_URL: http://driver:9000/token
      GF_AUTH_GITHUB_API_URL: http://driver:9000/user
YML
cat >"$work/ingress.yml" <<YML
services:
  caddy:
    container_name: $id-caddy
    ports: !reset []
    environment:
      DUSK_API_SITE: api.localhost
      DUSK_API_UPSTREAM: driver:8081
      DUSK_LOGS_SITE: logs.localhost
      DUSK_LOGS_UPSTREAM: grafana:3000
networks:
  app:
    name: $id-app
YML
observability=(docker compose -p "$id-obs" -f "$repo/ops/observability/docker-compose.yml"
  -f "$here/docker-compose.grafana.yml" -f "$work/observability.yml" --profile grafana)
ingress=(docker compose -p "$id-in" -f "$repo/ops/ingress/docker-compose.yml"
  -f "$here/docker-compose.ingress.yml" -f "$work/ingress.yml")

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    docker logs --tail 60 "$id-grafana" 2>&1 | grep -Ei 'error|warn|oauth' | tail -20 || true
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
  "${observability[@]}" build grafana >/dev/null
fi
"${observability[@]}" up -d --no-build victoria-logs grafana >/dev/null
"${ingress[@]}" up -d caddy >/dev/null

root_ca=/data/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 30); do
  docker cp "$id-caddy:$root_ca" "$work/ca.crt" >/dev/null 2>&1 && break
  sleep 1
done
chmod 444 "$work/ca.crt"

docker create --name "$id-driver" --network "$id-app" --network-alias driver -e ADMIN_PASSWORD="$password" \
  --memory 128m --entrypoint node "$driver_image" /driver.js >/dev/null
docker network connect --alias driver "$id-edge" "$id-driver"
docker cp "$here/accept-driver.js" "$id-driver:/driver.js"
docker cp "$work/ca.crt" "$id-driver:/ca.crt"
docker start -a "$id-driver"

# Network isolation: the ingress can reach Grafana but not the log store.
if docker exec "$id-caddy" wget -q -T 3 -O /dev/null http://victoria-logs:9428/health 2>/dev/null; then
  echo "FAIL  Caddy can reach VictoriaLogs"; exit 1
fi
echo "PASS  Caddy cannot reach VictoriaLogs"
[ -z "$(docker port "$id-caddy")$(docker port "$id-grafana")" ] || { echo "FAIL  a host port was published"; exit 1; }
docker stats --no-stream --format 'INFO  {{.Name}} {{.MemUsage}} cpu={{.CPUPerc}}' "$id-caddy" "$id-grafana" "$id-victoria"
echo "all checks passed"
