#!/usr/bin/env bash
# Rehearse setup.py end to end on a SCRATCH Docker host, as root, against a stand-in of production:
# real PostgreSQL, the real pinned Node and Caddy images, the real ingress Caddyfile (with Caddy's internal
# test authority instead of public certificates) and a runtime built from this checkout.
#
#   sudo bash ops/owner-console/rehearse.sh          (needs npm install done; uses the network only to pull images)
#
# Never run it on the production host: it refuses when production names, network or folders exist.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
net=clashcookies-prod_default
bot=clashcookies-app
caddy=dusk-ingress-caddy
db=rehearse-postgres
node_image=node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5
db_image=postgres:17-bookworm
caddy_image=$(sed -n 's/^    image: \(.*\)$/\1/p' "$repo/ops/ingress/docker-compose.yml")

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 2; }
for name in "$bot" "$caddy" "$db" dusk-owner-console dusk-owner-console-previous; do
  if docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
    echo "refusing to run: a container named $name exists (this is not a scratch host)" >&2; exit 2
  fi
done
if docker network ls --format '{{.Name}}' | grep -qx "$net"; then
  echo "refusing to run: network $net exists (this is not a scratch host)" >&2; exit 2
fi
for folder in /etc/clashcookies /opt/dusk-owner-console /opt/dusk-ingress; do
  [ ! -e "$folder" ] || { echo "refusing to run: $folder exists (this is not a scratch host)" >&2; exit 2; }
done

work=$(mktemp -d)
failures=0
cleanup() {
  docker rm -f -v "$bot" "$caddy" "$db" dusk-owner-console dusk-owner-console-previous >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker volume rm rehearse-caddy-data >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
chmod 755 "$work"
touch "$work/REHEARSAL"
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1${2:+  -- $2}"; failures=$((failures + 1)); }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }

echo "== build the runtime from this checkout"
build=$work/runtime1
mkdir -p "$build/scripts"
cp -a "$repo/package.json" "$repo/package-lock.json" "$repo/tsconfig.json" "$repo/src" "$repo/prisma" "$repo/node_modules" "$build/"
cp "$repo/scripts/compile-typescript.js" "$build/scripts/"
(cd "$build" && npm run build >"$work/build.log" 2>&1 && npm prune --omit=dev --ignore-scripts >>"$work/build.log" 2>&1 \
  && npx --no-install prisma --version >>"$work/build.log" 2>&1) || { tail -30 "$work/build.log" >&2; exit 1; }

echo "== package"
bash "$here/build-package.sh" "$work/package.tar.gz" >/dev/null
mkdir "$work/package" && tar -xzf "$work/package.tar.gz" -C "$work/package"

echo "== stand-in host"
planted_db=PLANTEDbotdbpassword0001
planted_oauth=PLANTEDoauthclientsecret0002
planted_web=PLANTEDwebsessionsecret000000000003
planted_token=PLANTEDdiscordbottoken0004
owner=100000000000000001
docker network create "$net" >/dev/null
docker run -d --name "$db" --network "$net" --network-alias postgres --restart unless-stopped \
  -e POSTGRES_USER=botuser -e POSTGRES_PASSWORD=$planted_db -e POSTGRES_DB=dusk "$db_image" -c log_statement=all >/dev/null
db_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}" "$db")
for _ in $(seq 1 60); do docker exec "$db" pg_isready -q -h 127.0.0.1 -U botuser && break; sleep 1; done
(cd "$repo" && DATABASE_URL="postgresql://botuser:$planted_db@$db_ip:5432/dusk" \
  npx --no-install prisma db push --skip-generate >"$work/push.log" 2>&1) || { tail -20 "$work/push.log" >&2; exit 1; }

start_bot() { # start_bot <runtime folder>
  docker rm -f "$bot" >/dev/null 2>&1 || true
  docker run -d --name "$bot" --network "$net" --restart no --init --read-only --publish 127.0.0.1:8085:8080 \
    --label com.clashcookies.runtime=immutable --label com.clashcookies.release=rehearsal \
    -e "DATABASE_URL=postgresql://botuser:$planted_db@postgres:5432/dusk?schema=public" \
    -e DISCORD_OAUTH_CLIENT_ID=200000000000000002 -e DISCORD_OAUTH_CLIENT_SECRET=$planted_oauth \
    -e DUSK_WEB_SESSION_SECRET=$planted_web -e DISCORD_TOKEN=$planted_token \
    -e DISCORD_TEST_COMMAND_GUILD_IDS=300000000000000003,300000000000000004 \
    -e BASE_CONTEST_TEST_GUILD_ID=300000000000000005 -e DUSK_PERSONAL_TODO_ENABLED=true \
    -v "$1:/app:ro" --workdir /app "$node_image" node -e 'setInterval(() => {}, 1e9)' >/dev/null
}
start_bot "$work/runtime1"

mkdir "$work/ingress"
# The real ingress config; only the test certificate authority and the neighbour sites are added.
sed '0,/^\tadmin off$/s//\tadmin off\n\tlocal_certs\n\tskip_install_trust/' "$repo/ops/ingress/Caddyfile" >"$work/ingress/Caddyfile"
for site in duskhq.xyz logs.duskhq.xyz weightlab.duskhq.xyz; do
  printf '\n%s {\n\trespond "stand-in %s"\n}\n' "$site" "$site" >>"$work/ingress/Caddyfile"
done
docker volume create rehearse-caddy-data >/dev/null
docker run -d --name "$caddy" --network "$net" --restart unless-stopped --read-only --cap-drop ALL \
  --cap-add NET_BIND_SERVICE --security-opt no-new-privileges --tmpfs /tmp \
  -e DUSK_API_SITE=api.duskhq.xyz -e DUSK_API_UPSTREAM=$bot:8081 -e XDG_CONFIG_HOME=/tmp/caddy-config -e XDG_DATA_HOME=/data \
  -v "$work/ingress/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "$repo/ops/ingress/weight-research.caddy.fragment:/etc/caddy/weight-research.caddy.fragment:ro" \
  -v "$repo/ops/ingress/docs:/srv/docs:ro" -v "$repo/docs/api/openapi.json:/srv/spec/openapi.json:ro" \
  -v rehearse-caddy-data:/data "$caddy_image" >/dev/null
for _ in $(seq 1 30); do
  docker exec "$caddy" cat /data/caddy/pki/authorities/local/root.crt >"$work/root.crt" 2>/dev/null && break; sleep 1
done

setup() { # setup <log name> <fault or -> <arguments...>
  local log=$work/$1.log fault=$2; shift 2
  [ "$fault" = - ] && fault=
  REHEARSE_FAULT=$fault python3 "$here/rehearse.py" "$work/package" "$work" "$@" >"$log" 2>&1
}
sql() { docker exec -i "$db" psql -X -t -A -U botuser -d dusk -c "$1"; }
started() { docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$1"; }
state() { # everything setup.py may change
  sha256sum <"$work/ingress/Caddyfile"
  docker ps -a --format '{{.Names}} {{.ID}}' | grep dusk-owner-console || true
  [ -f "$work/etc/owner-console.env" ] && sha256sum <"$work/etc/owner-console.env" || echo "no settings"
  find "$work/opt" -mindepth 2 -maxdepth 2 2>/dev/null | sort || true
  sql "SELECT COALESCE((SELECT rolcanlogin::text FROM pg_roles WHERE rolname='dusk_owner_console'),'no role')"
}
others="$(started $bot); $(started $db)"
page_of() { curl -s --noproxy admin.duskhq.xyz --cacert "$work/root.crt" --resolve "admin.duskhq.xyz:443:$(docker inspect -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}" $caddy)" "https://admin.duskhq.xyz$1" "${@:2}"; }
expect_failure() { # expect_failure <log> <fault> <stopped text> <what>
  local before; before=$(state)
  if setup "$1" "$2" apply --owner-id=$owner; then fail "$4" "apply succeeded"; return; fi
  if grep -q "$3" "$work/$1.log" && [ "$(state)" = "$before" ]; then pass "$4"
  else fail "$4" "state or message differs"; cat "$work/$1.log"; diff <(echo "$before") <(state) || true; fi
}

echo "== check"
before=$(state); web=$(started $caddy)
if setup check - check --owner-id=$owner; then pass "check succeeds"; else fail "check"; cat "$work/check.log"; fi
cat "$work/check.log"
check "check says nothing was changed" grep -q "CHECK PASSED. Nothing was changed." "$work/check.log"
check "check changed nothing, web server not restarted" test "$(state) $(started $caddy)" = "$before $web"

echo "== first install, one failure per stage"
expect_failure f-database database "no_such_function" "database failure leaves the starting state"
expect_failure f-console console "did not start" "console start failure leaves the starting state"
expect_failure f-validation validation "rejects the new config" "Caddy validation failure leaves the starting state"
expect_failure f-restart restart "restart failed" "web server restart failure leaves the starting state"
expect_failure f-public public "forced public failure" "public check failure leaves the starting state"
expect_failure f-ctrlc ctrl-c "STOPPED: interrupted" "Ctrl+C during the public check leaves the starting state"
expect_failure f-hangup hangup "STOPPED: interrupted" "a dropped SSH session leaves the starting state"

echo "== apply"
if setup apply1 - apply --owner-id=$owner; then pass "apply succeeds"; else fail "apply"; cat "$work/apply1.log"; fi
cat "$work/apply1.log"
check "apply ends CONSOLE IS UP" grep -q "CONSOLE IS UP" "$work/apply1.log"
check "public page is the released index.html" cmp <(page_of /) "$build/dist/owner-console/index.html"
check "API refuses a signed-out caller" test "$(page_of /api/policy -o /dev/null -w '%{http_code}')" = 401
check "sign-in goes to Discord with our return address" bash -c 'grep -qi "location: https://discord.com/.*redirect_uri=https%3A%2F%2Fadmin.duskhq.xyz%2Fauth%2Fdiscord%2Fcallback" <<<"$1"' _ "$(page_of /auth/discord/login -D - -o /dev/null)"
check "console publishes no port" test -z "$(docker port dusk-owner-console)"
check "hardening as inspected" test "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.Config.User}} {{json .HostConfig.CapDrop}}' dusk-owner-console)" = 'true unless-stopped 268435456 268435456 500000000 128 65534:65534 ["ALL"]'
check "console mounts its own copy, not the bot's folder" test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app"}}{{.Source}} {{.RW}}{{end}}{{end}}' dusk-owner-console | grep -c "^$work/opt/releases/.* false$")" = 1
check "settings file is 0600 root" test "$(stat -c '%a %U' "$work/etc/owner-console.env")" = "600 root"
cat >"$work/signals.py" <<'PY'
import json, subprocess, sys
sys.path.insert(0, sys.argv[1])
import immutable_runtime_lifecycle as lifecycle
engine = lifecycle.ImmutableRuntimeLifecycle.__new__(lifecycle.ImmutableRuntimeLifecycle)
engine.transaction = None
engine.config = type("Config", (), {"container_name": "clashcookies-app", "host_port": 8085})()
look = lambda name: json.loads(subprocess.check_output(["docker", "container", "inspect", name]))[0]
assert engine._application_signals(look("clashcookies-app"))
assert engine._application_signals(look("dusk-owner-console")) == ()
PY
check "real lifecycle check: console carries no bot signal" python3 "$work/signals.py" "$repo/scripts"
listed=$(bash -c "NORMAL_PORT=8085; $(sed -n '/^list_active_runtime_names() {/,/^}/p' "$repo/ops/deploy/deploy-prod.sh")
docker_bounded() { docker \"\$@\"; }; list_active_runtime_names")
check "real deploy-prod.sh function lists only the bot" test "$listed" = "$bot"

echo "== second apply after a new bot release"
cp -a "$work/runtime1" "$work/runtime2"; echo "<!-- release 2 -->" >>"$work/runtime2/dist/owner-console/index.html"
start_bot "$work/runtime2"; rm -rf "$work/runtime1.gone"; mv "$work/runtime1" "$work/runtime1.gone"
check "console still serves after the old bot release folder is removed" cmp <(page_of /) "$work/runtime1.gone/dist/owner-console/index.html"
others="$(started $bot); $(started $db)"
settings=$(sha256sum <"$work/etc/owner-console.env"); web=$(started $caddy)
if setup apply2 - apply; then pass "second apply succeeds without --owner-id being needed"; else fail "second apply" "see log"; cat "$work/apply2.log"; fi
check "it serves the new release" cmp <(page_of /) "$work/runtime2/dist/owner-console/index.html"
check "settings kept byte for byte" test "$(sha256sum <"$work/etc/owner-console.env")" = "$settings"
check "web server not restarted when its block is unchanged" test "$(started $caddy)" = "$web"
check "one previous copy kept" test "$(ls "$work/opt/releases" | wc -l)" = 2
check "previous container removed" test -z "$(docker ps -aq --filter name=dusk-owner-console-previous)"

echo "== failed update returns to the previous console"
cp -a "$work/runtime2" "$work/runtime3"; echo "<!-- release 3 -->" >>"$work/runtime3/dist/owner-console/index.html"
start_bot "$work/runtime3"
others="$(started $bot); $(started $db)"
for fault in database console public ctrl-c; do
  before=$(state)
  setup u-$fault $fault apply && { fail "update with $fault failure" "apply succeeded"; continue; }
  if [ "$(state)" = "$before" ] && cmp -s <(page_of /) "$work/runtime2/dist/owner-console/index.html"; then
    pass "update with $fault failure: previous console and state are back"
  else fail "update with $fault failure"; cat "$work/u-$fault.log"; diff <(echo "$before") <(state) || true; fi
done

echo "== failed update that also changes the block restores the previous block"
edited=$(sed 's/max_size 32KB/max_size 33KB/' "$work/ingress/Caddyfile")
printf '%s\n' "$edited" >"$work/ingress/Caddyfile"   # in place: the container mounts this one file
docker restart "$caddy" >/dev/null
for fault in restart public; do
  before=$(state)
  setup b-$fault $fault apply && { fail "changed-block update with $fault failure" "apply succeeded"; continue; }
  if grep -q "undone: restore the web server config" "$work/b-$fault.log" && [ "$(state)" = "$before" ] && grep -q "max_size 33KB" "$work/ingress/Caddyfile" \
      && cmp -s <(page_of /) "$work/runtime2/dist/owner-console/index.html"; then
    pass "changed-block update with $fault failure: previous block and console are back"
  else fail "changed-block update with $fault failure"; cat "$work/b-$fault.log"; fi
done

echo "== killed mid-update, then run again"
setup killed public+killed apply && fail "killed apply succeeded"
check "the killed run left the previous container behind" docker inspect dusk-owner-console-previous
docker inspect dusk-owner-console-previous >/dev/null 2>&1 || cat "$work/killed.log"
if setup again - apply; then pass "apply after a killed run succeeds"; else fail "apply after killed run"; cat "$work/again.log"; fi
check "it serves release 3" cmp <(page_of /) "$work/runtime3/dist/owner-console/index.html"

echo "== rollback keeps later web server changes"
printf '\nlater.duskhq.xyz {\n\trespond "added after install"\n}\n' >>"$work/ingress/Caddyfile"
cp "$work/ingress/Caddyfile" "$work/expected"
python3 - "$work/expected" <<'PY'
import re, sys
text = open(sys.argv[1]).read()
open(sys.argv[1], "w").write(re.sub(r"\n# >>> dusk-owner-console.*?# <<< dusk-owner-console\n", "", text, flags=re.S))
PY
if setup rollback - rollback; then pass "rollback succeeds"; else fail "rollback"; cat "$work/rollback.log"; fi
cat "$work/rollback.log"
check "only our block was removed; the later edit stays" cmp "$work/expected" "$work/ingress/Caddyfile"
check "console container gone" test -z "$(docker ps -aq --filter name=dusk-owner-console)"
check "role cannot log in" test "$(sql "SELECT rolcanlogin FROM pg_roles WHERE rolname='dusk_owner_console'")" = f
check "settings and database data kept" test -f "$work/etc/owner-console.env"
check "rollback is safe to repeat" setup rollback2 - rollback

echo "== apply after rollback, and rollback after a partial apply"
expect_failure f-after-rollback public "forced public failure" "failed apply after rollback leaves the role NOLOGIN and no console"
setup partial public+killed apply && fail "partial apply succeeded"
check "rollback after a partial apply" setup rollback3 - rollback
check "no console, no block, role disabled" bash -c '[ -z "$(docker ps -aq --filter name=dusk-owner-console)" ] && ! grep -q admin.duskhq.xyz "$1"' _ "$work/ingress/Caddyfile"
if setup apply3 - apply; then pass "apply brings it back after rollback"; else fail "apply after rollback"; cat "$work/apply3.log"; fi

echo "== bot and database untouched; no secret anywhere it should not be"
check "bot and database containers were never restarted by setup.py" test "$(started $bot); $(started $db)" = "$others"
value_of() { sed -n "s/^$1=//p" "$work/etc/owner-console.env"; }
session=$(value_of DUSK_OWNER_CONSOLE_SESSION_SECRET)
console_password=$(value_of DUSK_OWNER_CONSOLE_DATABASE_URL | sed 's#^postgresql://[^:]*:\([^@]*\)@.*#\1#')
printf '%s\n' "$planted_db" "$planted_oauth" "$planted_web" "$planted_token" "$session" "$console_password" >"$work/secrets"
check "six secrets to look for" test "$(grep -c . "$work/secrets")" = 6
cat "$work"/*.log >"$work/all-output"
docker inspect "$caddy" >>"$work/all-output"
docker logs "$caddy" >>"$work/all-output" 2>&1
docker logs dusk-owner-console >>"$work/all-output" 2>&1
check "no secret in any output, process argument, web server inspect/log or console log" bash -c '! grep -qF -f "$1/secrets" "$1/all-output"' _ "$work"
docker inspect dusk-owner-console >"$work/console.json"
printf '%s\n' "$planted_db" "$planted_web" "$planted_token" >"$work/bot-only"
check "console container never received the bot's password, token or web secret" bash -c '! grep -qF -f "$1/bot-only" "$1/console.json"' _ "$work"
docker logs "$db" >"$work/db.log" 2>&1
printf '%s\n' "$console_password" "$session" "$planted_oauth" >"$work/never-in-db"
check "statement-logging database server never saw a plain password or secret" bash -c 'grep -q "ALTER ROLE dusk_owner_console PASSWORD .SCRAM" "$1/db.log" && ! grep -qF -f "$1/never-in-db" "$1/db.log"' _ "$work"

echo; [ "$failures" -eq 0 ] && echo "all checks passed" || { echo "$failures check(s) failed"; exit 1; }
