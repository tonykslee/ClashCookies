#!/usr/bin/env bash
# Validate the real, pinned ingress Compose project on a SCRATCH Docker host and an isolated network.
#
#   bash ops/ingress/validate-compose.sh
#
# Starts a stand-in upstream named like the production app (clashcookies-app:8081, a plain
# responder from the same pinned image), the real docker-compose.yml + Caddyfile on a throwaway
# network, then checks the container's hardening, published ports, routing, outage response and
# recovery after the upstream container is destroyed and recreated under the same name (new
# container, new IP). Never run it on the production host: it refuses when production names or the
# production network exist, and uses its own project name, container name and volume.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
compose_file="$here/docker-compose.yml"
image=$(sed -n 's/^    image: \(.*\)$/\1/p' "$compose_file")
net=dusk-ingress-validate-net
project=dusk-ingress-validate
front_container=dusk-ingress-validate-caddy
front_port=${VALIDATE_PORT:-18480}
work=$(mktemp -d)
failures=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1${2:+  -- $2}"; failures=$((failures + 1)); }
check() { # check "name" command...
  local name=$1; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

for name in clashcookies-app dusk-ingress-caddy; do
  if docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
    echo "refusing to run: a container named $name exists (this is not a scratch host)" >&2; exit 2
  fi
done
if docker network ls --format '{{.Name}}' | grep -qx clashcookies-prod_default; then
  echo "refusing to run: network clashcookies-prod_default exists (this is not a scratch host)" >&2; exit 2
fi

cleanup() {
  docker compose -p "$project" -f "$compose_file" -f "$work/override.yml" down -v >/dev/null 2>&1 || true
  docker rm -f clashcookies-app spacer-1 >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The only differences from production: scratch network, loopback-only published ports, plain http
# (no certificate authority is reachable), and a distinct container name.
cat >"$work/override.yml" <<YML
services:
  caddy:
    container_name: $front_container
    environment:
      DUSK_API_SITE: http://:80
    ports: !override
      - "127.0.0.1:$front_port:80"
networks:
  app:
    name: $net
YML

docker network create --internal=false "$net" >/dev/null
start_app() {
  docker run -d --name clashcookies-app --network "$net" "$image" \
    caddy respond --listen :8081 --header "Content-Type: application/json" --body '{"standin":"'"$1"'"}' >/dev/null
}
start_app first
first_ip=$(docker inspect clashcookies-app --format "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}")

docker compose -p "$project" -f "$compose_file" -f "$work/override.yml" up -d >/dev/null 2>&1 \
  && pass "real compose file starts the pinned image on the scratch network" \
  || { fail "compose up"; exit 1; }

get() { curl -s -m 5 -o "$work/body" -w '%{http_code}' -H 'Authorization: Bearer SENTINEL_KEY' "http://127.0.0.1:$front_port$1" || true; }
wait_for() { # wait_for expected_status path seconds
  local end=$((SECONDS + $3)) code=""
  while [ "$SECONDS" -lt "$end" ]; do code=$(get "$2"); [ "$code" = "$1" ] && return 0; sleep 0.3; done
  echo "last status: $code" >&2; return 1
}

inspect() { docker inspect "$front_container" --format "$1"; }
check "root filesystem is read-only" test "$(inspect '{{.HostConfig.ReadonlyRootfs}}')" = true
check "all capabilities dropped except NET_BIND_SERVICE" test "$(inspect '{{json .HostConfig.CapDrop}} {{json .HostConfig.CapAdd}}')" = '["ALL"] ["CAP_NET_BIND_SERVICE"]'
check "no-new-privileges" test "$(inspect '{{json .HostConfig.SecurityOpt}}')" = '["no-new-privileges:true"]'
check "memory capped at 96 MiB, no extra swap" test "$(inspect '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}')" = "100663296 100663296"
check "CPU capped at 0.5" test "$(inspect '{{.HostConfig.NanoCpus}}')" = 500000000
check "process count capped" test "$(inspect '{{.HostConfig.PidsLimit}}')" = 128
check "restart policy unless-stopped" test "$(inspect '{{.HostConfig.RestartPolicy.Name}}')" = unless-stopped
check "log rotation bounded (10m x 3)" test "$(inspect '{{index .HostConfig.LogConfig.Config "max-size"}} {{index .HostConfig.LogConfig.Config "max-file"}}')" = "10m 3"
check "attached only to the scratch network" test "$(inspect '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}')" = "$net "
check "no docker socket or host mount other than the read-only Caddyfile, documentation files and OpenAPI file" test "$(inspect '{{range .Mounts}}{{.Destination}}:{{.RW}} {{end}}' | tr ' ' '\n' | sort | tr '\n' ' ')" = " /data:true /etc/caddy/Caddyfile:false /srv/docs:false /srv/spec/openapi.json:false "
check "image is the pinned digest" test "$(docker inspect "$front_container" --format '{{.Image}}')" = "$(docker image inspect "$image" --format '{{.Id}}')"
check "only the front port is published, on loopback (scratch override of the 80/443 mapping)" test "$(docker port "$front_container" | tr '\n' ' ')" = "80/tcp -> 127.0.0.1:$front_port "
check "upstream publishes nothing" test -z "$(docker port clashcookies-app)"

wait_for 200 /api/v1/commands 15 && grep -q first "$work/body" && pass "allowed route reaches the upstream by container name" || fail "allowed route"
for path in /healthz /metrics /api/v1/commands/ /API/V1/commands "/api/v1/commands/../healthz"; do
  [ "$(get "$path")" = 404 ] && ! grep -q standin "$work/body" && pass "404 without upstream contact: $path" || fail "404 for $path"
done

# Interactive documentation: served by Caddy itself from read-only files, pinned by SHA-256, with the
# repository's single OpenAPI file mounted unchanged. None of it may reach the upstream.
docs_status() { curl -s -m 5 -o "$work/doc" -D "$work/doc.headers" -w '%{http_code}' "http://127.0.0.1:$front_port$1" || true; }
repo_root=$(cd "$here/../.." && pwd)
[ "$(docs_status /docs)" = 200 ] && grep -qi '^content-security-policy:.*connect-src .self.' "$work/doc.headers" && ! grep -q standin "$work/doc" \
  && pass "/docs serves the page with a same-origin-only CSP, without contacting the upstream" || fail "/docs"
[ "$(docs_status /docs/openapi.json)" = 200 ] && cmp -s "$work/doc" "$repo_root/docs/api/openapi.json" \
  && pass "/docs/openapi.json is byte-identical to docs/api/openapi.json (single source of truth)" || fail "openapi.json differs"
docs_ok=1
while read -r hash file; do
  case "$file" in init.js) url=/docs/init.js ;; index.html) continue ;; *) url=/docs/$file ;; esac
  [ "$(docs_status "$url")" = 200 ] && [ "$(sha256sum "$work/doc" | cut -d' ' -f1)" = "$hash" ] || { docs_ok=0; echo "mismatch: $url" >&2; }
done <"$here/docs/SHA256SUMS"
[ "$docs_ok" = 1 ] && pass "served init.js and Swagger UI files match the pinned SHA-256 list" || fail "pinned asset hashes"
for path in /docs/ /DOCS /docs/index.html /docs/SHA256SUMS /docs/assets/README.md /docs/assets/LICENSE /docs/assets/init.js /docs/openapi.json/; do
  [ "$(docs_status "$path")" = 404 ] && ! grep -q standin "$work/doc" && pass "404 for unlisted documentation path: $path" || fail "404 for $path"
done
[ "$(curl -s -m 5 -o /dev/null -X POST -w '%{http_code}' "http://127.0.0.1:$front_port/docs")" = 405 ] && pass "POST /docs is 405" || fail "POST /docs"

# Upstream destroyed: clean fast 503, never a hang or an upstream address.
docker rm -f clashcookies-app >/dev/null
started=$SECONDS
wait_for 503 /api/v1/commands 10 && grep -q data_unavailable "$work/body" && ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|dial' "$work/body" \
  && pass "upstream gone: clean 503 envelope in $((SECONDS - started))s" || fail "outage response"

# The upstream is absent right now: documentation is answered by Caddy itself, and the API route is 503.
[ "$(docs_status /docs)" = 200 ] && [ "$(docs_status /docs/openapi.json)" = 200 ] && [ "$(docs_status /docs/init.js)" = 200 ] \
  && [ -z "$(docker ps -aq --filter name='^clashcookies-app$')" ] \
  && pass "documentation is served while the upstream is absent (container destroyed)" || fail "documentation during outage"

# Recreate under the same name with a different container and address, without touching Caddy.
old_ip=$(echo "$first_ip")
docker run -d --name spacer-1 --network "$net" "$image" sleep 300 >/dev/null
start_app second
second_ip=$(docker inspect clashcookies-app --format "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}")
[ "$second_ip" != "$old_ip" ] && pass "recreated upstream has a different container and a different address" || fail "address did not change" "$old_ip"
started=$SECONDS
wait_for 200 /api/v1/commands 20 && grep -q second "$work/body" \
  && pass "recovered automatically to the recreated upstream in $((SECONDS - started))s (Caddy untouched)" || fail "recovery"
check "ingress container was not restarted" test "$(inspect '{{.RestartCount}} {{.State.Running}}')" = "0 true"

# Nothing caller-controlled in the container log.
get "/api/v1/commands?SENTINEL_QUERY=SENTINEL_VALUE" >/dev/null
curl -s -m 5 -o /dev/null -H 'Authorization: Bearer SENTINEL_TOKEN' "http://127.0.0.1:$front_port/docs?SENTINEL_DOCS_QUERY=1" || true
curl -s -m 5 -o /dev/null -H 'Cookie: SENTINEL_COOKIE=1' -H 'X-Probe: SENTINEL_HEADER' "http://127.0.0.1:$front_port/api/v1/SENTINEL_PATH" || true
sleep 1
logs=$(docker logs "$front_container" 2>&1)
if grep -q SENTINEL <<<"$logs"; then fail "container log contains caller-controlled data"; else pass "container log contains no target, query, header or credential"; fi
grep -q '"status":200' <<<"$logs" && grep -q '"route":"commands"' <<<"$logs" && pass "container log keeps bounded status/route telemetry" || fail "telemetry"
mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$front_container")
echo "INFO  idle memory: $mem"

echo; [ "$failures" -eq 0 ] && echo "all checks passed" || { echo "$failures check(s) failed"; exit 1; }
