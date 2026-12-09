#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
compose_file="$repo_root/ops/observability/docker-compose.yml"
password_file="${GRAFANA_ADMIN_PASSWORD_FILE:-/etc/clashcookies/grafana-admin-password}"
project_name="clashcookies-observability-acceptance"
grafana_url="http://127.0.0.1:3000"
victoria_url="http://127.0.0.1:9428"
helper_path="${CLASHCOOKIES_LOG_HELPER:-/usr/local/libexec/clashcookies-docker-logs}"
tmp_dir="$(mktemp -d)"

cleanup() {
  rm -rf "$tmp_dir"
  COMPOSE_PROJECT_NAME="$project_name" docker compose -f "$compose_file" --profile grafana down >/dev/null 2>&1 || true
}
trap cleanup EXIT

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required command: $1" >&2
    exit 2
  }
}

require_command docker
require_command curl
require_command jq

if [[ ! -r "$password_file" ]]; then
  echo "GRAFANA_ADMIN_PASSWORD_FILE is not readable: $password_file" >&2
  exit 2
fi

password="$(<"$password_file")"
if [[ -z "$password" || "$password" == *$'\n'* ]]; then
  echo "Grafana password file must contain one non-empty line" >&2
  exit 2
fi

compose=(env COMPOSE_PROJECT_NAME="$project_name" docker compose -f "$compose_file")
"${compose[@]}" --profile grafana build grafana
"${compose[@]}" --profile grafana up -d victoria-logs grafana

for attempt in $(seq 1 30); do
  if curl -fsS "$victoria_url/health" >/dev/null 2>&1 &&
    curl -fsS -u "admin:$password" "$grafana_url/api/health" >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" == 30 ]]; then
    echo "VictoriaLogs/Grafana did not become healthy" >&2
    exit 1
  fi
  sleep 2
done

now="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
cat >"$tmp_dir/seed.jsonl" <<EOF
$(jq -nc --arg ts "$now" '{timestamp:$ts,app:"clashcookies",level:"info",source:"docker-jsonfile",component:"interaction",stage:"command_outcome",command:"accounts",subcommand:"root",user:"123456789012345678",guild:"987654321098765432",interaction:"111111111111111111",runId:"111111111111111111:accept",durationMs:42,status:"completed",outcome:"handler_completed",message:"[info] [interaction] stage=command_outcome command=accounts subcommand=root user=123456789012345678 guild=987654321098765432 durationMs=42 status=completed outcome=handler_completed"}')
$(jq -nc --arg ts "$now" '{timestamp:$ts,app:"clashcookies",level:"error",source:"docker-jsonfile",component:"interaction",stage:"command_outcome",command:"todo",subcommand:"root",user:"123456789012345679",guild:"987654321098765432",interaction:"222222222222222222",runId:"222222222222222222:accept",durationMs:91,status:"failed",outcome:"handler_failed",errorCategory:"upstream_api",errorCode:"HTTP_503",message:"[error] [interaction] stage=command_outcome command=todo subcommand=root user=123456789012345679 guild=987654321098765432 durationMs=91 status=failed outcome=handler_failed errorCategory=upstream_api errorCode=HTTP_503"}')
$(jq -nc --arg ts "$now" '{timestamp:$ts,app:"clashcookies",level:"info",source:"docker-jsonfile",component:"scheduler",event:"cycle_complete",status:"success",message:"[info] [scheduler] event=cycle_complete status=success"}')
EOF
curl -fsS --data-binary @"$tmp_dir/seed.jsonl" \
  "$victoria_url/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level" >/dev/null

dashboard="$tmp_dir/dashboard.json"
datasource="$tmp_dir/datasource.json"
curl -fsS -u "admin:$password" "$grafana_url/api/dashboards/uid/dusk-operations" >"$dashboard"
curl -fsS -u "admin:$password" "$grafana_url/api/datasources/uid/clashcookies-victorialogs/health" >"$datasource"
jq -e '.dashboard.uid == "dusk-operations" and ([.dashboard.panels[]?.targets[]?] | length) >= 8' "$dashboard" >/dev/null
jq -e '.status == "success" or .message == "Datasource is working"' "$datasource" >/dev/null

query_panel() {
  local title="$1"
  local query_type="$2"
  local expression="$3"
  local result="$tmp_dir/${title// /_}.json"
  jq -n \
    --arg expr "$expression" \
    --arg query_type "$query_type" \
    '{queries:[{refId:"A",datasource:{type:"victoriametrics-logs-datasource",uid:"clashcookies-victorialogs"},model:{refId:"A",expr:$expr,queryType:$query_type,interval:"5m",maxDataPoints:144}}],from:"now-15m",to:"now"}' |
    curl -fsS -u "admin:$password" -H 'Content-Type: application/json' -d @- "$grafana_url/api/ds/query" >"$result"
  jq -e '.results.A.error == null' "$result" >/dev/null
  local frames
  frames="$(jq '[.results.A.frames // [] | .[]] | length' "$result")"
  if [[ "$frames" -lt 1 ]]; then
    echo "$title: no Grafana data frames returned" >&2
    exit 1
  fi
  echo "$title: frames=$frames"
}

query_panel "command-usage" "statsRange" '{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome | stats by (command, subcommand) count() as invocations'
query_panel "command-latency" "statsRange" '{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome durationMs:* | stats by (command, subcommand) avg(durationMs) as avg_duration_ms, max(durationMs) as max_duration_ms'
query_panel "command-failures" "statsRange" '{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome status:failed | stats by (command, subcommand, errorCategory) count() as failures, avg(durationMs) as avg_duration_ms'
query_panel "severity-trend" "statsRange" '{app="clashcookies"} (level:warn OR level:error OR level:fatal) | stats by (level) count() as log_count'
query_panel "data-freshness" "statsRange" '{app="clashcookies"} source:docker-jsonfile (event:activity_observe_cycle_summary OR event:live_refresh_summary OR event:cycle_complete) | stats by (component, event) count() as completions'

if [[ "$(uname -s)" == "Linux" && -x "$helper_path" && "$(id -u)" == "0" ]]; then
  getent passwd clashcookies-observability >/dev/null
  sudo visudo -cf /etc/sudoers.d/clashcookies-observability >/dev/null
  if id -nG clashcookies-observability | tr ' ' '\n' | grep -qx docker; then
    echo "clashcookies-observability must not be in the docker group" >&2
    exit 1
  fi
  test "$(stat -c '%U %a' "$helper_path")" = "root 755"
  if timeout 3s sudo -u clashcookies-observability sudo -n "$helper_path" --since=1s >"$tmp_dir/helper.out" 2>"$tmp_dir/helper.err"; then
    helper_status=0
  else
    helper_status=$?
  fi
  [[ "$helper_status" == 0 || "$helper_status" == 124 || "$helper_status" == 143 ]]
  if sudo -u clashcookies-observability sudo -n "$helper_path" --since=1s --tail=all >/dev/null 2>&1; then
    echo "helper accepted an unexpected Docker argument" >&2
    exit 1
  fi
  echo "restricted helper: allowed fixed command and rejected extra argument"
else
  echo "restricted helper: SKIPPED (run this script as root on the disposable Linux host)"
fi

echo "disposable VictoriaLogs/Grafana acceptance passed"
