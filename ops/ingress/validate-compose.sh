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
check "no docker socket or host mount other than the read-only Caddyfile, documentation files and specification" test "$(inspect '{{range .Mounts}}{{.Destination}}:{{.RW}} {{end}}' | tr ' ' '\n' | sort | tr '\n' ' ')" = " /data:true /etc/caddy/Caddyfile:false /srv/docs:false /srv/spec/openapi.json:false "
check "image is the pinned digest" test "$(docker inspect "$front_container" --format '{{.Image}}')" = "$(docker image inspect "$image" --format '{{.Id}}')"
check "only the front port is published, on loopback (scratch override of the 80/443 mapping)" test "$(docker port "$front_container" | tr '\n' ' ')" = "80/tcp -> 127.0.0.1:$front_port "
check "upstream publishes nothing" test -z "$(docker port clashcookies-app)"

wait_for 200 /api/v1/commands 15 && grep -q first "$work/body" && pass "allowed route reaches the upstream by container name" || fail "allowed route"
for path in /healthz /metrics /api/v1/commands/ /API/V1/commands "/api/v1/commands/../healthz"; do
  [ "$(get "$path")" = 404 ] && ! grep -q standin "$work/body" && pass "404 without upstream contact: $path" || fail "404 for $path"
done

# Interactive documentation: served by Caddy itself from the pinned files and the repository's one
# specification, byte for byte, never by the upstream, GET only, exactly five paths.
repo=$(cd "$here/../.." && pwd)
docs_ok=1
for file in index.html swagger-ui.css swagger-ui-bundle.js swagger-initializer.js; do
  path=/docs/$file; [ "$file" = index.html ] && path=/docs
  [ "$(get "$path")" = 200 ] && cmp -s "$work/body" "$here/docs-site/$file" || docs_ok=0
done
[ "$docs_ok" = 1 ] && pass "/docs and its three pinned files are served byte-identical to the repository" || fail "documentation files"
[ "$(get /docs/openapi.json)" = 200 ] && cmp -s "$work/body" "$repo/docs/api/openapi.json" \
  && pass "/docs/openapi.json is the repository's docs/api/openapi.json byte for byte" || fail "specification served"
check "pinned files match the recorded SHA-256 sums" bash -c "cd '$here/docs-site' && sha256sum -c --quiet SHA256SUMS"
headers=$(curl -s -m 5 -D - -o /dev/null "http://127.0.0.1:$front_port/docs")
grep -qi "^content-security-policy: default-src 'none'; script-src 'self'.*connect-src 'self'" <<<"$headers" \
  && grep -qi '^x-frame-options: DENY' <<<"$headers" && grep -qi '^cache-control: no-cache' <<<"$headers" \
  && ! grep -qi '^server:' <<<"$headers" && pass "documentation carries the same-origin CSP and no server banner" || fail "documentation headers"
for path in /docs/ /DOCS /docs/index.html /docs/LICENSE /docs/SHA256SUMS /docs/VENDORED.md /docs/Swagger-UI.css /docs/openapi.json/x /docs/../Caddyfile /docs/%2e%2e/x; do
  code=$(curl -s --path-as-is -m 5 -o "$work/body" -w '%{http_code}' "http://127.0.0.1:$front_port$path" || true)
  [ "$code" = 404 ] && ! grep -q standin "$work/body" && pass "404 without upstream contact: $path" || fail "404 for $path" "$code"
done
code=$(curl -s -m 5 -X POST -o /dev/null -w '%{http_code}' "http://127.0.0.1:$front_port/docs")
[ "$code" = 405 ] && pass "POST /docs is 405" || fail "POST /docs" "$code"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$front_port/docs")
[ "$code" = 200 ] && pass "documentation needs no credential and the upstream is not involved" || fail "documentation anonymous"

# Upstream destroyed: clean fast 503, never a hang or an upstream address.
docker rm -f clashcookies-app >/dev/null
started=$SECONDS
wait_for 503 /api/v1/commands 10 && grep -q data_unavailable "$work/body" && ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|dial' "$work/body" \
  && pass "upstream gone: clean 503 envelope in $((SECONDS - started))s" || fail "outage response"

# Documentation does not depend on the upstream.
[ "$(get /docs)" = 200 ] && pass "documentation still served while the upstream is gone" || fail "documentation during outage"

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
curl -s -m 5 -o /dev/null -H 'Cookie: SENTINEL_COOKIE=1' -H 'X-Probe: SENTINEL_HEADER' "http://127.0.0.1:$front_port/api/v1/SENTINEL_PATH" || true
curl -s -m 5 -o /dev/null -H 'X-Probe: SENTINEL_DOCS_HEADER' "http://127.0.0.1:$front_port/docs?SENTINEL_DOCS_QUERY=1" || true
sleep 1
logs=$(docker logs "$front_container" 2>&1)
if grep -q SENTINEL <<<"$logs"; then fail "container log contains caller-controlled data"; else pass "container log contains no target, query, header or credential"; fi
grep -q '"status":200' <<<"$logs" && grep -q '"route":"commands"' <<<"$logs" && pass "container log keeps bounded status/route telemetry" || fail "telemetry"
mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$front_container")
echo "INFO  idle memory: $mem"

echo; [ "$failures" -eq 0 ] && echo "all checks passed" || { echo "$failures check(s) failed"; exit 1; }
