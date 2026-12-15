#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
source "$repo_root/ops/observability/scripts/disposable-ci-guest.sh"
compose_file="$repo_root/ops/observability/docker-compose.yml"
forwarder="$repo_root/ops/observability/scripts/stream-docker-logs.js"
forwarder_path="/usr/local/libexec/clashcookies-stream-docker-logs.js"
no_data_validator="$repo_root/ops/observability/scripts/assert-grafana-no-data.py"
helper_source="$repo_root/ops/observability/clashcookies-docker-logs"
sudoers_source="$repo_root/ops/observability/clashcookies-observability.sudoers"
helper_path="/usr/local/libexec/clashcookies-docker-logs"
sudoers_path="/etc/sudoers.d/clashcookies-observability"
service_user="clashcookies-observability"
evidence_file="${OBSERVABILITY_EVIDENCE_FILE:-${RUNNER_TEMP:-/tmp}/clashcookies-observability-runtime-evidence.json}"
tmp_dir=""
project_name="clashcookies-observability-acceptance-${GITHUB_RUN_ID:-local}-${RANDOM}"
grafana_port=""
victoria_port=""
forwarder_pid=""
created_user=0
compose_started=0
app_container_id=""
installed_files=()
fixture_log_path=""
fixture_user_id="123456789012345678"
fixture_guild_id="987654321098765432"
fixture_second_user_id="222222222222222222"

# Removes only what this invocation recorded as created. Preflight refusals happen
# before the trap is registered, so they leave the host untouched.
cleanup() {
  set +e
  if [[ -n "$forwarder_pid" ]] && kill -0 "$forwarder_pid" 2>/dev/null; then
    kill -TERM "$forwarder_pid" 2>/dev/null
    wait "$forwarder_pid" 2>/dev/null
  fi
  if [[ -n "$app_container_id" ]]; then
    docker rm -f "$app_container_id" >/dev/null 2>&1 || true
  fi
  if [[ "$compose_started" == 1 ]]; then
    COMPOSE_PROJECT_NAME="$project_name" GRAFANA_ADMIN_PASSWORD_FILE="$tmp_dir/grafana-password" \
      VICTORIA_PORT="${victoria_port:-0}" GRAFANA_PORT="${grafana_port:-0}" \
      docker compose -f "$compose_file" -f "$tmp_dir/compose-override.yml" --profile grafana down >/dev/null 2>&1 || true
  fi
  local installed_file
  for installed_file in "${installed_files[@]}"; do
    sudo rm -f "$installed_file" >/dev/null 2>&1 || true
  done
  if [[ "$created_user" == 1 ]]; then
    sudo userdel "$service_user" >/dev/null 2>&1 || true
  fi
  if [[ -n "$tmp_dir" ]]; then
    rm -rf -- "$tmp_dir"
  fi
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || { echo "missing required command: $1" >&2; exit 2; }
}

for command_name in docker curl jq python3 sudo sha256sum timeout; do
  require_command "$command_name"
done
node_path="$(command -v node)"
[[ -x "$node_path" ]] || { echo "resolved Node executable is not runnable: $node_path" >&2; exit 2; }
echo "acceptance: preflight commands available"

ci_build=()
if is_clashcookies_ci_guest; then
  ci_build=(-f "$repo_root/ops/observability/scripts/compose.disposable-ci-build.yml")
elif [[ "${GITHUB_ACTIONS:-}" != "true" || "${RUNNER_OS:-}" != "Linux" ]]; then
  echo "refusing runtime acceptance outside a recognized disposable Linux CI runner" >&2
  exit 2
fi

for required_file in "$compose_file" "$forwarder" "$helper_source" "$sudoers_source" "$no_data_validator"; do
  [[ -r "$required_file" ]] || { echo "missing required repository file: $required_file" >&2; exit 2; }
done

existing_containers="$(docker ps -a --format '{{.Names}}')"
if grep -E -x 'clashcookies-(app|victoria-logs|grafana)' <<<"$existing_containers"; then
  echo "refusing fixed-name collision" >&2
  exit 2
fi

python3 - <<'PY'
import socket
for port in (3000, 9428):
    with socket.socket() as sock:
        sock.settimeout(0.25)
        try:
            sock.connect(("127.0.0.1", port))
        except OSError:
            continue
        raise SystemExit(f"fixed port {port} is already listening")
PY
echo "acceptance: fixed ports and names are available"

# Without working sudo an existing helper file would look absent.
sudo -n true || { echo "refusing without passwordless sudo" >&2; exit 2; }
if getent passwd "$service_user" >/dev/null 2>&1; then
  echo "refusing existing helper identity collision: $service_user" >&2
  exit 2
fi
for target_path in "$helper_path" "$forwarder_path" "$sudoers_path"; do
  if sudo -n test -e "$target_path" || sudo -n test -L "$target_path"; then
    echo "refusing existing helper file collision: $target_path" >&2
    exit 2
  fi
done
echo "acceptance: helper identity and files are available"

tmp_dir="$(mktemp -d)"
trap cleanup EXIT

choose_port() {
  python3 - <<'PY'
import socket
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    print(sock.getsockname()[1])
PY
}

grafana_port="$(choose_port)"
victoria_port="$(choose_port)"
if [[ "$grafana_port" == "$victoria_port" ]]; then victoria_port="$(choose_port)"; fi
echo "acceptance: selected disposable ports"
echo "acceptance: victoria_port=$victoria_port grafana_port=$grafana_port"

python3 - <<'PY' "$evidence_file"
from pathlib import Path
import sys
path = Path(sys.argv[1])
path.parent.mkdir(parents=True, exist_ok=True)
PY
python3 - <<'PY' "$tmp_dir/grafana-password"
from pathlib import Path
import secrets, sys
path = Path(sys.argv[1])
path.write_text(secrets.token_urlsafe(32), encoding="utf-8")
path.chmod(0o600)
PY
password="$(<"$tmp_dir/grafana-password")"

cat >"$tmp_dir/compose-override.yml" <<'EOF'
services:
  victoria-logs:
    container_name: !reset null
    ports: !override
      - "127.0.0.1:${VICTORIA_PORT}:9428"
  grafana:
    container_name: !reset null
    environment:
      GF_SECURITY_ADMIN_PASSWORD: ${GRAFANA_ADMIN_PASSWORD}
      GF_SECURITY_ADMIN_PASSWORD__FILE: !reset null
    ports: !override
      - "127.0.0.1:${GRAFANA_PORT}:3000"
EOF

compose=(env "COMPOSE_PROJECT_NAME=$project_name" "GRAFANA_ADMIN_PASSWORD_FILE=$tmp_dir/grafana-password" "GRAFANA_ADMIN_PASSWORD=$password" "VICTORIA_PORT=$victoria_port" "GRAFANA_PORT=$grafana_port" docker compose -f "$compose_file" -f "$tmp_dir/compose-override.yml")
"${compose[@]}" --profile grafana config >"$tmp_dir/compose.config.yml"
if grep -Eq '^[[:space:]]*container_name:[[:space:]]*clashcookies-(victoria-logs|grafana)[[:space:]]*$|127\.0\.0\.1:(3000|9428):' "$tmp_dir/compose.config.yml"; then
  echo "compose override did not remove fixed names or ports" >&2
  exit 1
fi
if ! grep -Eq "published: ['\"]?${victoria_port}['\"]?" "$tmp_dir/compose.config.yml"; then
  echo "compose config did not publish VictoriaLogs disposable port" >&2
  exit 1
fi
if ! grep -Eq "published: ['\"]?${grafana_port}['\"]?" "$tmp_dir/compose.config.yml"; then
  echo "compose config did not publish Grafana disposable port" >&2
  grep -n -E 'ports:|published:|target:|host_ip:' "$tmp_dir/compose.config.yml" >&2 || true
  exit 1
fi
echo "acceptance: rendered compose config is isolated"

"${compose[@]}" "${ci_build[@]}" --profile grafana build grafana
compose_started=1
"${compose[@]}" --profile grafana up -d victoria-logs grafana

grafana_url="http://127.0.0.1:${grafana_port}"
victoria_url="http://127.0.0.1:${victoria_port}"
wait_for_health() {
  local attempt
  for attempt in $(seq 1 60); do
    if curl -fsS "$victoria_url/health" >/dev/null 2>&1 && curl -fsS -u "admin:$password" "$grafana_url/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "VictoriaLogs/Grafana did not become healthy" >&2
  "${compose[@]}" --profile grafana ps >&2 || true
  "${compose[@]}" --profile grafana logs --no-color --tail=200 victoria-logs grafana >&2 || true
  exit 1
}
wait_for_health
echo "acceptance: Grafana and VictoriaLogs healthy"

sudo useradd --system --home-dir /var/empty --shell /usr/sbin/nologin "$service_user"
created_user=1
sudo install -o root -g root -m 0755 "$helper_source" "$helper_path"
installed_files+=("$helper_path")
sudo install -o root -g root -m 0755 "$forwarder" "$forwarder_path"
installed_files+=("$forwarder_path")
sudo install -o root -g root -m 0440 "$sudoers_source" "$sudoers_path"
installed_files+=("$sudoers_path")
sudo visudo -cf "$sudoers_path" >/dev/null
if grep -qx docker < <(id -nG "$service_user" | tr ' ' '\n'); then
  echo "helper identity must not be in the docker group" >&2
  exit 1
fi
[[ "$(stat -c '%U %a' "$helper_path")" == "root 755" ]]

docker pull alpine:3.20 >/dev/null
alpine_digests="$(docker image inspect alpine:3.20 --format '{{json .RepoDigests}}')"

run_fixture() {
  local phase="$1"
  local script
  if [[ "$phase" == first ]]; then
    script='printf "%s\\n" "[info] [interaction] stage=command_outcome command=accounts subcommand=root user=123456789012345678 guild=987654321098765432 interaction=111111111111111111 runId=fixture:first durationMs=42 status=completed outcome=handler_completed token=[REDACTED] privateContent=[REDACTED]"; printf "%s\\n" "[info] [scheduler] event=cycle_complete status=success"; printf "%s\\n" "[warn] [console] event=fixture_stderr status=observed" >&2; sleep 20'
  else
    script='printf "%s\\n" "[info] [scheduler] event=cycle_complete status=success"; printf "%s\\n" "[error] [interaction] stage=command_outcome command=todo subcommand=root user=222222222222222222 guild=987654321098765432 interaction=222222222222222222 runId=fixture:second durationMs=91 source=slash_command status=failed outcome=handler_failed errorCategory=upstream_api errorCode=HTTP_503 status=503 exception=HTTP_503" >&2; sleep 20'
  fi
  # Create before starting so a container that fails to start is still owned and removed.
  app_container_id="$(docker create --name clashcookies-app --log-driver=json-file --log-opt max-size=10m --log-opt max-file=3 alpine:3.20 sh -c "$script")"
  docker start "$app_container_id" >/dev/null
  sleep 1
  fixture_log_path="$(docker inspect --format '{{.LogPath}}' clashcookies-app)"
  fixture_streams="$(sudo jq -r 'select(.stream != null) | .stream' "$fixture_log_path" | sort -u | tr '\n' ' ')"
  [[ "$fixture_streams" == *stdout* && "$fixture_streams" == *stderr* ]] || { echo "fixture did not produce both Docker json-file streams" >&2; exit 1; }
}

run_fixture first
echo "acceptance: first mixed-stream fixture written"
# The parent shell intentionally opens this runner-owned diagnostic file and passes
# its descriptor to the restricted forwarder; the service identity cannot traverse
# the private temporary directory itself.
# shellcheck disable=SC2024
sudo -u "$service_user" "$node_path" "$forwarder_path" \
  --source=authorized-helper --helper="$helper_path" \
  --endpoint="$victoria_url/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level" \
  --since=30s >"$tmp_dir/forwarder.log" 2>&1 &
forwarder_pid=$!
sleep 3
if ! kill -0 "$forwarder_pid" 2>/dev/null; then
  echo "forwarder exited before initial liveness assertion" >&2
  sed -n '1,120p' "$tmp_dir/forwarder.log" >&2
  exit 1
fi
grep -q 'event=source_connected' "$tmp_dir/forwarder.log"
echo "acceptance: forwarder connected through restricted helper"

if timeout 3s sudo -u "$service_user" sudo -n "$helper_path" --since=1s >/dev/null 2>&1; then
  :
else
  helper_status=$?
  [[ "$helper_status" == 124 || "$helper_status" == 143 ]] || { echo "restricted helper did not run" >&2; exit 1; }
fi
if sudo -u "$service_user" sudo -n "$helper_path" --since=1s --tail=all >/dev/null 2>&1; then
  echo "restricted helper accepted an unexpected argument" >&2
  exit 1
fi
if sudo -u "$service_user" sudo -n /usr/bin/docker ps >/dev/null 2>&1; then
  echo "helper identity can execute Docker directly" >&2
  exit 1
fi
echo "acceptance: helper allowlist and direct-Docker denial verified"

docker rm -f "$app_container_id" >/dev/null
app_container_id=""
run_fixture second
sleep 4
if ! kill -0 "$forwarder_pid" 2>/dev/null; then
  echo "forwarder exited before reconnect liveness assertion" >&2
  sed -n '1,160p' "$tmp_dir/forwarder.log" >&2
  exit 1
fi
grep -q 'event=source_gap' "$tmp_dir/forwarder.log"
grep -q 'event=source_reconnect' "$tmp_dir/forwarder.log"
echo "acceptance: source replacement, gap and reconnect verified"

dashboard="$tmp_dir/dashboard.json"
datasource="$tmp_dir/datasource.json"
datasources="$tmp_dir/datasources.json"
curl -fsS -u "admin:$password" "$grafana_url/api/dashboards/uid/dusk-operations" >"$dashboard"
curl -fsS -u "admin:$password" "$grafana_url/api/datasources/uid/clashcookies-victorialogs/health" >"$datasource"
curl -fsS -u "admin:$password" "$grafana_url/api/datasources" >"$datasources"
if ! jq -e '.dashboard.uid == "dusk-operations" and ([.dashboard.panels[]?.targets[]?] | length) >= 8' "$dashboard" >/dev/null; then
  echo "provisioned dashboard assertion failed" >&2
  jq '{uid:.dashboard.uid, panel_target_count:([.dashboard.panels[]?.targets[]?] | length), panel_titles:[.dashboard.panels[]?.title]}' "$dashboard" >&2
  exit 1
fi
if ! jq -e '.status == "OK" and (.message | startswith("Data source is working."))' "$datasource" >/dev/null; then
  echo "datasource health assertion failed" >&2
  jq '.' "$datasource" >&2
  exit 1
fi
if ! jq -e 'length == 1 and .[0].uid == "clashcookies-victorialogs"' "$datasources" >/dev/null; then
  echo "datasource inventory assertion failed" >&2
  jq '[.[] | {uid,name,type,url}]' "$datasources" >&2
  exit 1
fi
echo "acceptance: provisioned dashboard and datasource APIs verified"

panel_results="$tmp_dir/panel-results.json"
printf '{}\n' >"$panel_results"
panel_failures="$tmp_dir/panel-failures.jsonl"
: >"$panel_failures"
acceptance_failures="$tmp_dir/acceptance-failures.jsonl"
: >"$acceptance_failures"
panel_target() { jq -c --arg title "$1" '.dashboard.panels[] | select(.title == $title) | .targets[0]' "$dashboard"; }

response_excerpt() {
  local result="$1"
  if [[ -s "$result" ]]; then
    python3 - "$result" <<'PY'
import sys
with open(sys.argv[1], encoding="utf-8", errors="replace") as handle:
    sys.stdout.write(handle.read(4096))
PY
  fi
}

record_acceptance_failure() {
  local phase="$1"
  local check="$2"
  local detail="$3"
  local body="${4:-}"
  jq -n --arg phase "$phase" --arg check "$check" --arg detail "$detail" --arg body "$body" \
    '{phase:$phase,check:$check,detail:$detail,response_body:$body}' >>"$acceptance_failures"
}

record_panel_failure() {
  local title="$1"
  local phase="$2"
  local http_status="$3"
  local result="$4"
  local body_excerpt
  body_excerpt=""
  body_excerpt="$(response_excerpt "$result")" || body_excerpt="<unable to read response body>"
  jq -n --arg panel "$title" --arg phase "$phase" --arg http_status "$http_status" --arg body "$body_excerpt" \
    '{panel:$panel,phase:$phase,http_status:$http_status,response_body:$body}' >>"$panel_failures"
  record_acceptance_failure "panel_query" "$title" "$phase http_status=${http_status:-unknown}" "$body_excerpt"
  if jq --arg title "$title" --arg phase "$phase" --arg http_status "$http_status" --arg body "$body_excerpt" \
    '. + {($title): {ok: false, phase: $phase, http_status: $http_status, response_body: $body}}' "$panel_results" >"$tmp_dir/panel-results.next"; then
    mv "$tmp_dir/panel-results.next" "$panel_results"
  fi
}

query_panel() {
  local title="$1"
  local target="$tmp_dir/target-${title// /_}.json"
  local request="$tmp_dir/request-${title// /_}.json"
  local result="$tmp_dir/result-${title// /_}.json"
  local rows frames http_status
  if ! panel_target "$title" >"$target"; then
    record_panel_failure "$title" "target" "" "$result"
    return 0
  fi
  if ! jq -e 'type == "object" and .expr and .queryType' "$target" >/dev/null; then
    record_panel_failure "$title" "target" "" "$result"
    return 0
  fi
  if ! jq -n --slurpfile target "$target" \
    '{queries:[($target[0] + {refId:"A",datasource:{type:"victoriametrics-logs-datasource",uid:"clashcookies-victorialogs"},intervalMs:(($target[0].intervalMs // 1000) | tostring | tonumber)})],from:"now-15m",to:"now"}' >"$request"; then
    record_panel_failure "$title" "request" "" "$result"
    return 0
  fi
  if ! jq -e '.queries | length == 1 and .[0].refId == "A" and .[0].datasource.uid == "clashcookies-victorialogs" and (.[0].expr | type == "string") and (.[0].queryType | type == "string") and (.[0].intervalMs | type == "number") and (.[0].model | not)' "$request" >/dev/null; then
    record_panel_failure "$title" "request_schema" "" "$result"
    return 0
  fi
  if http_status="$(curl --fail-with-body -sS -u "admin:$password" -H 'Content-Type: application/json' \
    --data-binary @"$request" -o "$result" -w '%{http_code}' "$grafana_url/api/ds/query" 2>"$result.curl-error")"; then
    :
  else
    if [[ "$http_status" =~ ^[0-9]{3}$ ]]; then
      record_panel_failure "$title" "http" "$http_status" "$result"
    else
      record_panel_failure "$title" "transport" "" "$result"
    fi
    return 0
  fi
  if ! jq -e '.results.A != null and (.results.A.error // null) == null' "$result" >/dev/null; then
    record_panel_failure "$title" "response" "$http_status" "$result"
    return 0
  fi
  if ! rows="$(python3 - "$result" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1], encoding="utf-8"))
rows = []
for frame in payload.get("results", {}).get("A", {}).get("frames", []) or []:
    fields = frame.get("schema", {}).get("fields", [])
    values = frame.get("data", {}).get("values", [])
    width = max([len(value) for value in values] or [0])
    for index in range(width):
        row = {}
        for field_index, field in enumerate(fields):
            column = values[field_index] if field_index < len(values) else []
            if index < len(column):
                row[field.get("name", str(field_index))] = column[index]
                for label, value in (field.get("labels") or {}).items():
                    row.setdefault(label, value)
        if row: rows.append(row)
print(json.dumps(rows, separators=(",", ":")))
PY
)"; then
    record_panel_failure "$title" "rows" "$http_status" "$result"
    return 0
  fi
  if ! frames="$(jq '[.results.A.frames // [] | .[]] | length' "$result")"; then
    record_panel_failure "$title" "frames" "$http_status" "$result"
    return 0
  fi
  if ! jq --arg title "$title" --argjson rows "$rows" --argjson frames "$frames" --arg http_status "$http_status" \
    '. + {($title): {ok: true, http_status: $http_status, frames: $frames, rows: $rows}}' "$panel_results" >"$tmp_dir/panel-results.next"; then
    record_panel_failure "$title" "results" "$http_status" "$result"
    return 0
  fi
  mv "$tmp_dir/panel-results.next" "$panel_results"
  jq -c --arg title "$title" '.[$title]' "$panel_results"
}

query_panel "Command usage" >"$tmp_dir/command-usage.result"
query_panel "Command latency" >"$tmp_dir/command-latency.result"
query_panel "Command failures" >"$tmp_dir/command-failures.result"
query_panel "Severity trend" >"$tmp_dir/severity.result"
query_panel "Data freshness evidence" >"$tmp_dir/freshness.result"
query_panel "Last forwarded record" >"$tmp_dir/last-forwarded.result"

latest_source="$tmp_dir/latest-source.json"
if ! curl -fsS --data-urlencode 'query=_time:15m source:docker-jsonfile | sort by (_time desc) | limit 1 | fields _time' \
  "$victoria_url/select/logsql/query" >"$latest_source"; then
  record_acceptance_failure "latest_source" "query" "VictoriaLogs source query failed"
fi
collision_source="$tmp_dir/collision-source.json"
if ! curl -fsS --data-urlencode 'query=_time:15m source:docker-jsonfile app_source:=slash_command status:=failed | limit 1' \
  "$victoria_url/select/logsql/query" >"$collision_source"; then
  record_acceptance_failure "structured_collision" "query" "VictoriaLogs collision query failed"
elif ! jq -e '(.structured_conflicts | fromjson | .status) == [503] and (.errorCode == "HTTP_503") and (._msg | contains("status=503"))' "$collision_source" >/dev/null || [[ ! -s "$collision_source" ]]; then
  record_acceptance_failure "structured_collision" "fields" "expected canonical status, application source, and diagnostic status"
fi

semantic_results="$tmp_dir/semantic-results.json"
python3 - "$panel_results" "$fixture_user_id" "$fixture_second_user_id" "$latest_source" >"$semantic_results" <<'PY'
from datetime import datetime, timezone
import json, sys
panels = json.load(open(sys.argv[1], encoding="utf-8"))
user_id, second_user_id, latest_source = sys.argv[2:]
def number(value): return float(value) if value is not None else None
def rows(title): return panels.get(title, {}).get("rows", [])
def metric(row, name, value):
    return str(row.get("__name__")) == name and number(row.get("Value")) == value
failures = []
def check(name, condition, title):
    if not condition:
        failures.append({"phase": "semantic", "check": name, "detail": "expected Grafana metric-name/Value row", "rows": rows(title)[:5]})
check("command usage accounts", any(str(r.get("command")) == "accounts" and str(r.get("user")) == user_id and metric(r, "invocations", 1) for r in rows("Command usage")), "Command usage")
check("command usage todo", any(str(r.get("command")) == "todo" and str(r.get("user")) == second_user_id and metric(r, "invocations", 1) for r in rows("Command usage")), "Command usage")
check("command latency accounts", any(str(r.get("command")) == "accounts" and metric(r, "avg_duration_ms", 42) for r in rows("Command latency")), "Command latency")
check("command failures todo", any(str(r.get("command")) == "todo" and str(r.get("errorCategory")) == "upstream_api" and metric(r, "failures", 1) for r in rows("Command failures")), "Command failures")
check("severity error", any(str(r.get("level")) == "error" and metric(r, "log_count", 1) for r in rows("Severity trend")), "Severity trend")
# Grafana may put the fixture's two completion events in adjacent time buckets.
completion_values = [
    number(r.get("Value")) for r in rows("Data freshness evidence")
    if r.get("event") == "cycle_complete" and r.get("__name__") == "completions"
]
check("freshness cycle complete", all(v is not None and v > 0 and v.is_integer() for v in completion_values)
      and sum(completion_values) == 2, "Data freshness evidence")
try:
    latest = json.load(open(latest_source, encoding="utf-8"))["_time"]
    elapsed = datetime.fromisoformat(latest.replace("Z", "+00:00")) - datetime(1970, 1, 1, tzinfo=timezone.utc)
    timestamp_ms = elapsed // datetime.resolution // 1000
except (ValueError, KeyError):
    timestamp_ms = None
last_rows = rows("Last forwarded record")
check("latest source timestamp", timestamp_ms is not None and len(last_rows) == 1 and last_rows[0].get("Time") == timestamp_ms, "Last forwarded record")
print(json.dumps(failures, separators=(",", ":")))
PY

jq -c '.[]' "$semantic_results" >>"$acceptance_failures"

last_target="$tmp_dir/last-target.json"
last_request="$tmp_dir/last-request.json"
last_result="$tmp_dir/last-result.json"
panel_target "Last forwarded record" >"$last_target"
jq -n --slurpfile target "$last_target" \
  '{queries:[($target[0] + {refId:"A",datasource:{type:"victoriametrics-logs-datasource",uid:"clashcookies-victorialogs"},intervalMs:(($target[0].intervalMs // 1000) | tostring | tonumber)})],from:"2020-01-01T00:00:00Z",to:"2020-01-02T00:00:00Z"}' >"$last_request"
last_http_status=""
if ! last_http_status="$(curl --fail-with-body -sS -u "admin:$password" -H 'Content-Type: application/json' \
  --data-binary @"$last_request" -o "$last_result" -w '%{http_code}' "$grafana_url/api/ds/query" 2>"$last_result.curl-error")"; then
  body_excerpt="$(response_excerpt "$last_result")" || body_excerpt="<unable to read response body>"
  record_acceptance_failure "no_data" "http" "${last_http_status:-transport error}" "$body_excerpt"
elif ! jq -e '.results.A != null and (.results.A.error // null) == null' "$last_result" >/dev/null; then
  body_excerpt="$(response_excerpt "$last_result")" || body_excerpt="<unable to read response body>"
  record_acceptance_failure "no_data" "response" "$last_http_status" "$body_excerpt"
elif ! python3 "$no_data_validator" "$last_result"; then
  body_excerpt="$(response_excerpt "$last_result")" || body_excerpt="<unable to read response body>"
  record_acceptance_failure "no_data" "frame_semantics" "expected a valid response with no non-null metric values" "$body_excerpt"
fi

if ! "${compose[@]}" stop grafana >/dev/null; then
  record_acceptance_failure "restart" "stop_grafana" "compose stop failed"
elif curl -fsS "$grafana_url/api/health" >/dev/null 2>&1; then
  record_acceptance_failure "restart" "grafana_stopped" "Grafana remained reachable after stop"
fi
if ! curl -fsS "$victoria_url/health" >/dev/null; then
  record_acceptance_failure "restart" "victoria_survived_grafana_stop" "VictoriaLogs health failed while Grafana was stopped"
fi
if ! "${compose[@]}" start grafana >/dev/null; then
  record_acceptance_failure "restart" "start_grafana" "compose start failed"
else
  grafana_restarted=0
  for attempt in $(seq 1 30); do
    if curl -fsS -u "admin:$password" "$grafana_url/api/health" >/dev/null 2>&1; then
      grafana_restarted=1
      break
    fi
    [[ "$attempt" == 30 ]] || sleep 2
  done
  if [[ "$grafana_restarted" != 1 ]]; then
    record_acceptance_failure "restart" "grafana_recovered" "Grafana did not recover after restart"
  elif ! curl -fsS -u "admin:$password" "$grafana_url/api/dashboards/uid/dusk-operations" | jq -e '.dashboard.uid == "dusk-operations"' >/dev/null; then
    record_acceptance_failure "restart" "dashboard_persisted" "dashboard UID was not readable after Grafana restart"
  fi
fi

if [[ -s "$acceptance_failures" ]]; then
  echo "Grafana panel outcomes (all panels):" >&2
  jq '.' "$panel_results" >&2
  echo "Observability acceptance failures (all phases):" >&2
  jq -s '.' "$acceptance_failures" >&2
  exit 1
fi

grafana_container="$("${compose[@]}" ps -q grafana)"
victoria_container="$("${compose[@]}" ps -q victoria-logs)"
grafana_image_id="$(docker inspect --format '{{.Image}}' "$grafana_container")"
victoria_image_id="$(docker inspect --format '{{.Image}}' "$victoria_container")"
grafana_repo_digests="$(docker image inspect "$grafana_image_id" --format '{{json .RepoDigests}}')"
victoria_repo_digests="$(docker image inspect "$victoria_image_id" --format '{{json .RepoDigests}}')"
plugin_sha="$(sed -n 's/^ARG VICTORIALOGS_PLUGIN_SHA256=//p' "$repo_root/ops/observability/grafana/Dockerfile")"
compose_sha="$(sha256sum "$tmp_dir/compose.config.yml" | awk '{print $1}')"
dashboard_sha="$(sha256sum "$repo_root/ops/observability/grafana/dashboards/dusk-operations.json" | awk '{print $1}')"
helper_sha="$(sha256sum "$helper_source" | awk '{print $1}')"
sudoers_sha="$(sha256sum "$sudoers_source" | awk '{print $1}')"

jq -n \
  --arg workflow_sha "${GITHUB_WORKFLOW_SHA:-${CI_COMMIT_SHA:-unknown}}" --arg commit_sha "${GITHUB_SHA:-${CI_COMMIT_SHA:-unknown}}" \
  --arg run_id "${GITHUB_RUN_ID:-${CI_PIPELINE_ID:-unknown}}" --arg workflow "${GITHUB_WORKFLOW:-${CI_JOB_NAME:-unknown}}" --arg project "$project_name" \
  --arg compose_sha "$compose_sha" --arg dashboard_sha "$dashboard_sha" --arg helper_sha "$helper_sha" --arg sudoers_sha "$sudoers_sha" --arg plugin_sha "$plugin_sha" \
  --arg grafana_image_id "$grafana_image_id" --arg victoria_image_id "$victoria_image_id" --argjson grafana_repo_digests "$grafana_repo_digests" --argjson victoria_repo_digests "$victoria_repo_digests" --argjson alpine_repo_digests "$alpine_digests" \
  --arg user_id "$fixture_user_id" --arg guild_id "$fixture_guild_id" --arg second_user_id "$fixture_second_user_id" --argjson panels "$(cat "$panel_results")" \
  '{schema:1,workflow_sha:$workflow_sha,commit_sha:$commit_sha,run_id:$run_id,workflow:$workflow,compose_project:$project,compose_config_sha256:$compose_sha,dashboard_sha256:$dashboard_sha,helper_sha256:$helper_sha,sudoers_sha256:$sudoers_sha,plugin_sha256:$plugin_sha,grafana_image_id:$grafana_image_id,grafana_repo_digests:$grafana_repo_digests,victoria_image_id:$victoria_image_id,victoria_repo_digests:$victoria_repo_digests,alpine_repo_digests:$alpine_repo_digests,fixtures:{user_id:$user_id,guild_id:$guild_id,second_user_id:$second_user_id},panel_results:$panels,checks:{mixed_stdout_stderr:true,source_replacement_reconnect:true,restricted_helper_allowed:true,restricted_helper_rejected:true,direct_docker_rejected:true,grafana_datasource_healthy:true,provisioned_dashboard_queries:true,no_data_window:true,victoria_logs_survived_grafana_stop:true,dashboard_persisted_after_grafana_restart:true,cleanup_registered:true}}' >"$evidence_file"
cat "$evidence_file"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  { echo "## Disposable observability runtime acceptance"; echo; echo "- Commit: \`${GITHUB_SHA:-unknown}\`"; echo "- Workflow run: \`${GITHUB_RUN_ID:-unknown}\`"; echo "- Grafana image: \`$grafana_image_id\`"; echo "- Plugin SHA-256: \`$plugin_sha\`"; echo "- Mixed stdout/stderr, source replacement/reconnect, restricted helper, no-data, and Grafana restart persistence: passed"; echo; echo '```json'; cat "$panel_results"; echo '```'; } >>"$GITHUB_STEP_SUMMARY"
fi
