#!/usr/bin/env bash
set -u
set -o pipefail

# ClashCookies M7a production backup readiness inspection.
#
# This is an evidence collector only.  It does not start a unit, enable a
# timer, run the backup, write a database or file, acquire a lock, or print
# configuration, journal, process, or credential contents.  A probe that is
# unavailable, fails, is malformed, or is not bound to the canonical identity
# is UNKNOWN/BLOCKED; an empty string is never sufficient evidence of PASS.

umask 077

EXPECTED_DEV_SHA="53088bfc6da79b032ecd670905c087e1029911f7"
EXPECTED_PRODUCTION_MAIN_SHA="a617a98097bda27d6dfc13ce955604a900487bb5"

BACKUP_SERVICE="clashcookies-backup.service"
BACKUP_TIMER="clashcookies-backup.timer"
BACKUP_USER="clashcookies-backup"
RUNNER_ROOT="/opt/clashcookies"
PRODUCTION_ROOT="/home/tilo/apps/clashcookies-prod"
DEPLOY_WRAPPER="/home/tilo/deploy-prod.sh"
EXPECTED_RUNTIME_NAME="/clashcookies-app"
EXPECTED_RUNTIME_NETWORK="clashcookies-prod_default"
BACKUP_ENV="/etc/clashcookies/backup.env"
PG_SERVICE_FILE="/etc/clashcookies/pg_service.conf"
PGPASS_FILE="/etc/clashcookies/.pgpass"
STAGING_DIR="/var/lib/clashcookies-backup"

PROBE_TIMEOUT_SECONDS="10s"
MAX_JOURNAL_BYTES=131072
MAX_DOCKER_CONTAINERS=64

# Reused, owner-reported evidence from the separately authorized 2026-12-04
# backup and off-host restore.  These values are historical evidence, not live
# service measurements and not a safety threshold.
HISTORICAL_CAPTURE_UTC="2026-12-04T18:26:04.069Z"
HISTORICAL_BACKUP_BYTES="42491372"
HISTORICAL_PEAK_RAM_MIB="234.7"
HISTORICAL_PEAK_SWAP_MIB="2.6"

PASS_COUNT=0
BLOCKED_COUNT=0
UNKNOWN_COUNT=0

record() {
  local check="$1" status="$2" detail="${3:-}"
  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    BLOCKED) BLOCKED_COUNT=$((BLOCKED_COUNT + 1)) ;;
    UNKNOWN) UNKNOWN_COUNT=$((UNKNOWN_COUNT + 1)) ;;
    *) status="UNKNOWN"; UNKNOWN_COUNT=$((UNKNOWN_COUNT + 1)) ;;
  esac
  printf 'M7a check=%s status=%s detail=%s\n' "$check" "$status" "${detail:-none}"
}

has_command() {
  command -v "$1" >/dev/null 2>&1
}

# Every external read is bounded.  The timeout wraps sudo so the command
# remains subject to the existing sudoers policy.
root_capture() {
  has_command sudo && has_command timeout || return 127
  timeout --signal=KILL "$PROBE_TIMEOUT_SECONDS" sudo -n "$@" 2>/dev/null
}

root_capture_user() {
  local user="$1"
  shift
  has_command sudo && has_command timeout || return 127
  timeout --signal=KILL "$PROBE_TIMEOUT_SECONDS" sudo -n -u "$user" -- "$@" 2>/dev/null
}

local_capture() {
  has_command timeout || return 127
  timeout --signal=KILL "$PROBE_TIMEOUT_SECONDS" "$@" 2>/dev/null
}

operator_capture() {
  local_capture "$@"
}

root_readable() {
  root_capture "$@" >/dev/null
}

regular_file() {
  local path="$1"
  root_capture test -f "$path" || return 1
  if root_capture test -L "$path"; then
    return 1
  fi
  return 0
}

directory_not_symlink() {
  local path="$1"
  root_capture test -d "$path" || return 1
  if root_capture test -L "$path"; then
    return 1
  fi
  return 0
}

file_sha256() {
  local path="$1" raw value
  regular_file "$path" || return 1
  raw="$(root_capture sha256sum -- "$path")" || return 1
  value="${raw%%[[:space:]]*}"
  [[ "$value" =~ ^[0-9a-fA-F]{64}$ ]] || return 1
  printf '%s' "$value"
}

safe_stat() {
  # owner|group|mode|type|bytes; never prints file contents.
  local value
  if root_capture test -L "$1"; then
    return 1
  fi
  value="$(root_capture stat -c '%U|%G|%a|%F|%s' -- "$1")" || return 1
  [[ "$value" == *"|"*"|"*"|"*"|"* ]] || return 1
  printf '%s' "$value"
}

valid_sha() {
  [[ "$1" =~ ^[0-9a-fA-F]{40}$ ]]
}

unit_property() {
  local unit="$1" property="$2" raw value
  raw="$(root_capture systemctl show --no-pager --property="$property" "$unit")" || return 1
  value="$(printf '%s\n' "$raw" | awk -F= -v property="$property" '$1 == property {sub(/^[^=]*=/, ""); print; found=1; exit} END {if (!found) exit 1}')" || return 1
  printf '%s' "$value"
}

unit_loaded() {
  local value
  value="$(unit_property "$1" LoadState)" || return 1
  [[ "$value" == "loaded" ]]
}

git_head() {
  local root="$1" value
  operator_capture test -d "$root" || return 1
  if operator_capture test -L "$root"; then return 1; fi
  value="$(operator_capture env GIT_OPTIONAL_LOCKS=0 git -C "$root" -c core.fsmonitor=false -c core.untrackedCache=false rev-parse --verify --end-of-options HEAD)" || return 1
  value="${value%%$'\n'*}"
  valid_sha "$value" || return 1
  printf '%s' "$value"
}

git_changes_read_only() {
  local root="$1" tracked staged untracked
  operator_capture test -d "$root" || return 1
  if operator_capture test -L "$root"; then return 1; fi
  tracked="$(operator_capture env GIT_OPTIONAL_LOCKS=0 git -C "$root" -c core.fsmonitor=false -c core.untrackedCache=false diff --name-only)" || return 1
  staged="$(operator_capture env GIT_OPTIONAL_LOCKS=0 git -C "$root" -c core.fsmonitor=false -c core.untrackedCache=false diff --cached --name-only)" || return 1
  untracked="$(operator_capture env GIT_OPTIONAL_LOCKS=0 git -C "$root" -c core.fsmonitor=false -c core.untrackedCache=false ls-files --others --exclude-standard)" || return 1
  if [[ -n "$tracked" || -n "$staged" || -n "$untracked" ]]; then
    printf '%s\n%s\n%s\n' "$tracked" "$staged" "$untracked"
  fi
}

config_match() {
  local path="$1" pattern="$2"
  regular_file "$path" || return 2
  root_capture grep -Eq -- "$pattern" "$path"
}

finite_systemd_duration() {
  [[ "$1" =~ ^[1-9][0-9]*(us|ms|s|min|h|d|w)([[:space:]]+[1-9][0-9]*(us|ms|s|min|h|d|w))*$ ]]
}

json_string_field() {
  local body="$1" key="$2" regex
  regex="\"${key}\"[[:space:]]*:[[:space:]]*\"([^\"]*)\""
  [[ "$body" =~ $regex ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}"
}

marker_summary() {
  local path="$1" raw
  regular_file "$path" || return 1
  raw="$(root_capture awk '
    NR == 1 && $0 ~ /^revision=[0-9a-f]{40}$/ { revision = substr($0, 10); next }
    NR == 2 && $0 ~ /^dist_digest=[0-9a-f]{64}$/ { dist = substr($0, 13); next }
    NR == 3 && $0 ~ /^node_modules_digest=[0-9a-f]{64}$/ { node = substr($0, 21); next }
    NR > 3 { bad = 1 }
    END { if (!bad && NR == 3 && revision != "" && dist != "" && node != "") print revision "|" dist "|" node; else exit 1 }
  ' -- "$path")" || return 1
  [[ "$raw" =~ ^[0-9a-f]{40}\|[0-9a-f]{64}\|[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$raw"
}

printf 'M7a evidence=production_backup_readiness_read_only revision_dev=%s expected_production_main=%s\n' \
  "$EXPECTED_DEV_SHA" "$EXPECTED_PRODUCTION_MAIN_SHA"
record authorization_boundary PASS "read_only_collector_no_activation_or_lock_acquisition"

if ! has_command sudo || ! has_command timeout || ! root_readable true; then
  record privilege_preflight BLOCKED "noninteractive_sudo_or_bounded_probe_unavailable"
else
  record privilege_preflight PASS "noninteractive_sudo_available_bounded_probes_available"
fi

# Installed units and effective drop-ins.  systemctl show is the source of
# effective properties; fragment/drop-in hashes corroborate the installed
# regular files without printing their contents.
service_fragment=""
timer_fragment=""
service_dropins=""
timer_dropins=""
service_environment_files=""
service_type=""
service_user=""
service_exec_start=""
service_working_directory=""
service_props_ok=1
timer_props_ok=1
service_contract_probe_ok=1
for _pair in \
  "service_fragment|$BACKUP_SERVICE|FragmentPath" \
  "service_dropins|$BACKUP_SERVICE|DropInPaths" \
  "service_environment_files|$BACKUP_SERVICE|EnvironmentFiles" \
  "service_type|$BACKUP_SERVICE|Type" \
  "service_user|$BACKUP_SERVICE|User" \
  "service_exec_start|$BACKUP_SERVICE|ExecStart" \
  "service_working_directory|$BACKUP_SERVICE|WorkingDirectory" \
  "timer_fragment|$BACKUP_TIMER|FragmentPath" \
  "timer_dropins|$BACKUP_TIMER|DropInPaths"; do
  IFS='|' read -r _name _unit _property <<< "$_pair"
  if ! _value="$(unit_property "$_unit" "$_property")"; then
    _value=""
    [[ "$_name" == service_* ]] && service_props_ok=0 || timer_props_ok=0
    [[ "$_name" == service_type || "$_name" == service_user || "$_name" == service_exec_start || "$_name" == service_working_directory ]] && service_contract_probe_ok=0
  fi
  case "$_name" in
    service_fragment) service_fragment="$_value" ;;
    service_dropins) service_dropins="$_value" ;;
    service_environment_files) service_environment_files="$_value" ;;
    service_type) service_type="$_value" ;;
    service_user) service_user="$_value" ;;
    service_exec_start) service_exec_start="$_value" ;;
    service_working_directory) service_working_directory="$_value" ;;
    timer_fragment) timer_fragment="$_value" ;;
    timer_dropins) timer_dropins="$_value" ;;
  esac
done
if [[ "$service_contract_probe_ok" == 1 && "$service_type" == oneshot && "$service_user" == "$BACKUP_USER" && "$service_exec_start" == *"/opt/clashcookies-node24/bin/node"* && "$service_exec_start" == *"/opt/clashcookies/dist/scripts/backup.js"* && "$service_working_directory" == "$RUNNER_ROOT" ]]; then
  record effective_backup_service_contract PASS "type=oneshot_user=expected_execstart=expected_path_workdir=expected"
elif [[ "$service_contract_probe_ok" == 1 ]]; then
  record effective_backup_service_contract BLOCKED "effective_type_user_execstart_or_working_directory_mismatch"
else
  record effective_backup_service_contract UNKNOWN "effective_type_user_execstart_or_working_directory_probe_failed"
fi

service_hash=""
timer_hash=""
service_dropin_count=0
timer_dropin_count=0
service_dropin_hashes="none"
timer_dropin_hashes="none"
for _path in $service_dropins; do
  service_dropin_count=$((service_dropin_count + 1))
  if ! _hash="$(file_sha256 "$_path")"; then
    service_props_ok=0
    _hash="unknown"
  fi
  [[ "$service_dropin_hashes" == "none" ]] && service_dropin_hashes=""
  service_dropin_hashes="${service_dropin_hashes}${service_dropin_hashes:+,}${_hash}"
done
for _path in $timer_dropins; do
  timer_dropin_count=$((timer_dropin_count + 1))
  if ! _hash="$(file_sha256 "$_path")"; then
    timer_props_ok=0
    _hash="unknown"
  fi
  [[ "$timer_dropin_hashes" == "none" ]] && timer_dropin_hashes=""
  timer_dropin_hashes="${timer_dropin_hashes}${timer_dropin_hashes:+,}${_hash}"
done
if [[ "$service_props_ok" == 1 ]] && service_hash="$(file_sha256 "$service_fragment")"; then :; else service_props_ok=0; fi
if [[ "$timer_props_ok" == 1 ]] && timer_hash="$(file_sha256 "$timer_fragment")"; then :; else timer_props_ok=0; fi
if [[ "$service_props_ok" == 1 && "$service_environment_files" == *"$BACKUP_ENV"* ]] && unit_loaded "$BACKUP_SERVICE"; then
  record installed_backup_service PASS "effective_fragment_hash=${service_hash}_dropins=${service_dropin_count}_dropin_hashes=${service_dropin_hashes}_environment_file=expected_path"
else
  record installed_backup_service UNKNOWN "effective_service_fragment_dropin_or_environment_file_probe_failed"
fi
if [[ "$timer_props_ok" == 1 ]] && unit_loaded "$BACKUP_TIMER"; then
  record installed_backup_timer PASS "effective_fragment_hash=${timer_hash}_dropins=${timer_dropin_count}_dropin_hashes=${timer_dropin_hashes}"
else
  record installed_backup_timer UNKNOWN "effective_timer_fragment_or_dropin_probe_failed"
fi

runner_sha=""
runner_status=""
if runner_sha="$(git_head "$RUNNER_ROOT")"; then
  if runner_status="$(git_changes_read_only "$RUNNER_ROOT")"; then
    if [[ -z "$runner_status" ]]; then
      record isolated_runner_revision PASS "revision=${runner_sha}_working_tree=clean"
    else
      record isolated_runner_revision BLOCKED "revision=${runner_sha}_working_tree=dirty"
    fi
  else
    record isolated_runner_revision UNKNOWN "runner_working_tree_probe_failed"
  fi
else
  record isolated_runner_revision UNKNOWN "runner_git_identity_unavailable"
fi

artifact_path="$RUNNER_ROOT/dist/scripts/backup.js"
dist_marker="$RUNNER_ROOT/dist/.clashcookies-artifact"
node_marker="$RUNNER_ROOT/node_modules/.clashcookies-artifact"
artifact_hash=""
dist_marker_value=""
node_marker_value=""
artifact_hash_status=0
marker_status=0
artifact_hash="$(file_sha256 "$artifact_path")" || artifact_hash_status=$?
dist_marker_value="$(marker_summary "$dist_marker")" || marker_status=1
node_marker_value="$(marker_summary "$node_marker")" || marker_status=1
if [[ "$marker_status" == 0 && -n "$runner_sha" && "$dist_marker_value" == "$node_marker_value" && "${dist_marker_value%%|*}" == "$runner_sha" ]]; then
  record artifact_marker_integrity PASS "paired_markers_match_runner_revision_digest_fields_present"
else
  record artifact_marker_integrity UNKNOWN "paired_immutable_marker_binding_unavailable_or_contradictory"
fi
if [[ "$artifact_hash_status" == 0 && -n "$artifact_hash" ]]; then
  # The marker is not an artifact manifest.  Do not call this provenance.
  record compiled_artifact_identity UNKNOWN "artifact_sha256=${artifact_hash}_provenance=unbound_to_compiled_backup_artifact"
else
  record compiled_artifact_identity BLOCKED "compiled_backup_artifact_missing_or_unreadable"
fi

runner_service_source="$RUNNER_ROOT/ops/backup/systemd/clashcookies-backup.service"
runner_timer_source="$RUNNER_ROOT/ops/backup/systemd/clashcookies-backup.timer"
source_service_hash="$(file_sha256 "$runner_service_source")" || source_service_hash=""
source_timer_hash="$(file_sha256 "$runner_timer_source")" || source_timer_hash=""
if [[ -n "$service_hash" && -n "$source_service_hash" && "$service_hash" == "$source_service_hash" ]]; then
  record installed_service_source_parity PASS "sha256_match"
elif [[ -n "$service_hash" && -n "$source_service_hash" ]]; then
  record installed_service_source_parity BLOCKED "sha256_mismatch"
else
  record installed_service_source_parity UNKNOWN "installed_or_runner_source_hash_unavailable"
fi
if [[ -n "$timer_hash" && -n "$source_timer_hash" && "$timer_hash" == "$source_timer_hash" ]]; then
  record installed_timer_source_parity PASS "sha256_match"
elif [[ -n "$timer_hash" && -n "$source_timer_hash" ]]; then
  record installed_timer_source_parity BLOCKED "sha256_mismatch"
else
  record installed_timer_source_parity UNKNOWN "installed_or_runner_source_hash_unavailable"
fi

prod_sha=""
prod_status=""
if prod_sha="$(git_head "$PRODUCTION_ROOT")"; then
  if prod_status="$(git_changes_read_only "$PRODUCTION_ROOT")"; then
    if [[ "$prod_sha" == "$EXPECTED_PRODUCTION_MAIN_SHA" && -z "$prod_status" ]]; then
      record production_main_checkout_reference PASS "revision=${prod_sha}_working_tree=clean_reference_only"
    elif valid_sha "$prod_sha"; then
      record production_main_checkout_reference BLOCKED "observed_revision=${prod_sha}_expected=${EXPECTED_PRODUCTION_MAIN_SHA}_checkout_not_runtime_identity"
    else
      record production_main_checkout_reference UNKNOWN "production_checkout_revision_malformed"
    fi
  else
    record production_main_checkout_reference UNKNOWN "production_checkout_working_tree_probe_failed"
  fi
else
  record production_main_checkout_reference UNKNOWN "production_checkout_identity_unavailable"
fi
if [[ "$RUNNER_ROOT" != "$PRODUCTION_ROOT" ]]; then
  record runner_isolated_from_production PASS "runner_and_production_paths_distinct"
else
  record runner_isolated_from_production BLOCKED "runner_path_equals_production_checkout"
fi

# Effective schedule and last execution.  Correct systemd property names are
# used here; Persistent=true is a catch-up behavior, not an activation proof.
timer_state=""; timer_substate=""; timer_enabled=""; timer_calendar=""
timer_persistent=""; timer_random_delay=""; timer_last_trigger=""; timer_next_trigger=""
timer_probe_ok=1
for _pair in \
  "timer_state|ActiveState" "timer_substate|SubState" "timer_enabled|UnitFileState" \
  "timer_calendar|TimersCalendar" "timer_persistent|Persistent" "timer_random_delay|RandomizedDelayUSec" \
  "timer_last_trigger|LastTriggerUSec" "timer_next_trigger|NextElapseUSecRealtime"; do
  IFS='|' read -r _name _property <<< "$_pair"
  if ! _value="$(unit_property "$BACKUP_TIMER" "$_property")"; then timer_probe_ok=0; _value="unknown"; fi
  printf -v "$_name" '%s' "$_value"
done
if [[ "$timer_probe_ok" == 1 && "$timer_calendar" == *"02:15:00 UTC" && "$timer_persistent" =~ ^(yes|true)$ && "$timer_random_delay" =~ ^(15min|900s|15m|900000000us)$ ]]; then
  record effective_schedule PASS "calendar=02:15UTC_persistent=true_randomized_delay=15m_last_trigger=${timer_last_trigger}_next_trigger=${timer_next_trigger}"
elif [[ "$timer_probe_ok" == 1 ]]; then
  record effective_schedule BLOCKED "effective_schedule_does_not_match_02:15UTC_persistent_15m_contract"
else
  record effective_schedule UNKNOWN "effective_timer_schedule_properties_unavailable"
fi
if [[ "$timer_probe_ok" == 1 && "$timer_state" == "inactive" && "$timer_substate" == "dead" && "$timer_enabled" == "disabled" ]]; then
  record timer_activation_state PASS "active=inactive_substate=dead_enabled=disabled"
elif [[ "$timer_probe_ok" == 1 ]]; then
  record timer_activation_state BLOCKED "active=${timer_state}_substate=${timer_substate}_enabled=${timer_enabled}"
else
  record timer_activation_state UNKNOWN "timer_state_unavailable"
fi
if [[ "$timer_probe_ok" == 1 && "$timer_persistent" =~ ^(no|false)$ ]]; then
  record persistent_catchup_behavior PASS "persistent=false_no_missed_run_catchup"
elif [[ "$timer_probe_ok" == 1 && "$timer_persistent" =~ ^(yes|true)$ ]]; then
  record persistent_catchup_behavior BLOCKED "persistent=true_disabled_timer_enablement_can_catch_up_missed_run"
else
  record persistent_catchup_behavior UNKNOWN "persistent_setting_unavailable"
fi

service_result=""; service_status=""; service_active=""; service_start=""; service_exit=""
service_probe_ok=1
for _pair in "service_result|Result" "service_status|ExecMainStatus" "service_active|ActiveState" "service_start|ExecMainStartTimestamp" "service_exit|ExecMainExitTimestamp"; do
  IFS='|' read -r _name _property <<< "$_pair"
  if ! _value="$(unit_property "$BACKUP_SERVICE" "$_property")"; then service_probe_ok=0; _value="unknown"; fi
  printf -v "$_name" '%s' "$_value"
done
if [[ "$service_probe_ok" == 1 && "$service_result" == "success" && "$service_status" == "0" && -n "$service_start" && -n "$service_exit" ]]; then
  record last_execution_result PASS "result=success_exit_status=0_active=${service_active}_timestamps_present"
elif [[ "$service_probe_ok" == 1 && "$service_result" != "success" ]]; then
  record last_execution_result BLOCKED "result=${service_result}_exit_status=${service_status}"
else
  record last_execution_result UNKNOWN "last_execution_result_unavailable_or_incomplete"
fi

journal_success_count=""
journal_failure_count=""
journal_text=""
if has_command journalctl && journal_text="$(local_capture journalctl --no-pager --output=cat --unit="$BACKUP_SERVICE" --lines=200)"; then
  if [[ "${#journal_text}" -ge "$MAX_JOURNAL_BYTES" ]]; then
    record sanitized_journal_history UNKNOWN "journal_probe_truncated_at_bound"
  else
    journal_success_count="$(printf '%s\n' "$journal_text" | grep -Ec '^\[backup\] completed backupId=[A-Za-z0-9._-]+ objects=[0-9]+ bytes=[0-9]+$')" || journal_success_count="0"
    journal_failure_count="$(printf '%s\n' "$journal_text" | grep -Ec '^\[backup\] failed( stage=[a-z_]+)?( code=[a-z_]+)?( exit_status=[0-9]+)?$')" || journal_failure_count="0"
    if [[ "$journal_success_count" == 0 && "$journal_failure_count" == 0 ]]; then
      record sanitized_journal_history UNKNOWN "journal_read_succeeded_but_no_allowlisted_records"
    else
      record sanitized_journal_history PASS "success_records=${journal_success_count}_failure_records=${journal_failure_count}_raw_lines_not_emitted"
    fi
  fi
else
  record sanitized_journal_history UNKNOWN "journal_probe_failed_or_unavailable"
fi

# Resource snapshot.  Every required source is checked independently before a
# PASS.  The Dec 4 peak is the backup peak from the #2151 checkpoint evidence,
# not a generic systemd service peak.
mem_total_kib=""; mem_available_kib=""; swap_total_kib=""; swap_free_kib=""; load_1m=""
mem_probe_ok=1
if ! mem_total_kib="$(local_capture awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo)"; then mem_probe_ok=0; fi
if ! mem_available_kib="$(local_capture awk '/^MemAvailable:/ {print $2; exit}' /proc/meminfo)"; then mem_probe_ok=0; fi
if ! swap_total_kib="$(local_capture awk '/^SwapTotal:/ {print $2; exit}' /proc/meminfo)"; then mem_probe_ok=0; fi
if ! swap_free_kib="$(local_capture awk '/^SwapFree:/ {print $2; exit}' /proc/meminfo)"; then mem_probe_ok=0; fi
if ! load_1m="$(local_capture awk '{print $1; exit}' /proc/loadavg)"; then mem_probe_ok=0; fi
if [[ "$mem_probe_ok" == 1 && "$mem_total_kib" =~ ^[0-9]+$ && "$mem_available_kib" =~ ^[0-9]+$ && "$swap_total_kib" =~ ^[0-9]+$ && "$swap_free_kib" =~ ^[0-9]+$ && "$load_1m" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  mem_available_mib="$(awk -v v="$mem_available_kib" 'BEGIN {printf "%.1f", v/1024}')"
  swap_used_pct="$(awk -v t="$swap_total_kib" -v f="$swap_free_kib" 'BEGIN {if (t == 0) printf "0.0"; else printf "%.1f", ((t-f)/t)*100}')"
  record resource_snapshot PASS "mem_total_mib=$(awk -v v="$mem_total_kib" 'BEGIN {printf "%.1f", v/1024}')_mem_available_mib=${mem_available_mib}_swap_used_pct=${swap_used_pct}_load1=${load_1m}"
  if awk -v current="$mem_available_mib" -v historical="$HISTORICAL_PEAK_RAM_MIB" 'BEGIN {exit !(current >= historical)}'; then
    record resource_vs_dec4_peak PASS "current_mem_available_mib=${mem_available_mib}_historical_backup_peak_ram_mib=${HISTORICAL_PEAK_RAM_MIB}_comparison_only"
  else
    record resource_vs_dec4_peak BLOCKED "current_mem_available_mib=${mem_available_mib}_historical_backup_peak_ram_mib=${HISTORICAL_PEAK_RAM_MIB}"
  fi
else
  record resource_snapshot UNKNOWN "memory_swap_or_load_probe_failed_or_malformed"
  record resource_vs_dec4_peak UNKNOWN "current_memory_unavailable"
fi

root_df=""; staging_df=""; root_inodes=""; disk_probe_ok=1
if ! root_df_raw="$(root_capture df -P -B1 /)"; then disk_probe_ok=0; else root_df="$(printf '%s\n' "$root_df_raw" | awk 'NR == 2 {print $2 "|" $3 "|" $4 "|" $5; exit}')"; fi
if directory_not_symlink "$STAGING_DIR"; then
  if ! staging_df_raw="$(root_capture df -P -B1 "$STAGING_DIR")"; then disk_probe_ok=0; else staging_df="$(printf '%s\n' "$staging_df_raw" | awk 'NR == 2 {print $2 "|" $3 "|" $4 "|" $5; exit}')"; fi
else
  disk_probe_ok=0
fi
if ! root_inodes_raw="$(root_capture df -Pi /)"; then disk_probe_ok=0; else root_inodes="$(printf '%s\n' "$root_inodes_raw" | awk 'NR == 2 {print $2 "|" $3 "|" $4 "|" $5; exit}')"; fi
if [[ "$disk_probe_ok" == 1 && -n "$root_df" && -n "$staging_df" && -n "$root_inodes" ]]; then
  record disk_inode_snapshot PASS "root_bytes_total_used_free_use=${root_df}_root_inodes_total_used_free_use=${root_inodes}_staging_filesystem=${staging_df}"
else
  record disk_inode_snapshot UNKNOWN "disk_or_inode_probe_failed_or_malformed"
fi
record historical_dec4_backup_restore PASS "provenance=issue_2151_checkpoint_evidence_capture=${HISTORICAL_CAPTURE_UTC}_encrypted_bytes=${HISTORICAL_BACKUP_BYTES}_backup_peak_ram_mib=${HISTORICAL_PEAK_RAM_MIB}_backup_peak_swap_mib=${HISTORICAL_PEAK_SWAP_MIB}_offhost_restore=PASS"

memory_peak=""; memory_swap_peak=""; memory_accounting=""; live_resource_probe_ok=1
if ! memory_peak="$(unit_property "$BACKUP_SERVICE" MemoryPeak)"; then live_resource_probe_ok=0; fi
if ! memory_swap_peak="$(unit_property "$BACKUP_SERVICE" MemorySwapPeak)"; then live_resource_probe_ok=0; fi
if ! memory_accounting="$(unit_property "$BACKUP_SERVICE" MemoryAccounting)"; then live_resource_probe_ok=0; fi
if [[ "$live_resource_probe_ok" == 1 && "$memory_accounting" == "yes" && "$memory_peak" =~ ^[0-9]+$ && "$memory_swap_peak" =~ ^[0-9]+$ ]]; then
  record live_service_resource_history PASS "systemd_memory_accounting=yes_memory_peak_bytes=${memory_peak}_memory_swap_peak_bytes=${memory_swap_peak}"
else
  record live_service_resource_history UNKNOWN "live_systemd_memory_peak_byte_properties_unavailable_or_malformed"
fi

# Canonical immutable runtime identity and singleton.  A checkout SHA, Docker
# label, name, or HTTP 200 alone is never a runtime identity proof.
docker_inventory_ok=0
docker_probe_failed=0
candidate_count=0
runtime_occupant_count=0
database_count=0
runtime_container_id=""
runtime_operation_id=""
runtime_preparation_sha=""
runtime_release_sha=""
if has_command docker && root_readable docker info; then
  if docker_ids="$(root_capture docker container ls -aq --no-trunc)"; then
    docker_inventory_ok=1
    docker_seen=0
    while IFS= read -r _id; do
      [[ -n "$_id" ]] || continue
      docker_seen=$((docker_seen + 1))
      if [[ "$docker_seen" -gt "$MAX_DOCKER_CONTAINERS" ]]; then docker_probe_failed=1; break; fi
      if ! _obs="$(root_capture docker inspect --format='{{.Id}}|{{.State.Running}}|{{.State.Restarting}}|{{.State.Status}}|{{.Name}}|{{index .Config.Labels "com.clashcookies.runtime"}}|{{index .Config.Labels "com.clashcookies.activation-operation"}}|{{index .Config.Labels "com.clashcookies.release"}}|{{index .Config.Labels "com.clashcookies.source-sha"}}|{{index .Config.Labels "com.clashcookies.preparation"}}|{{.Config.Image}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.NetworkMode}}|{{json .NetworkSettings.Ports}}|{{json .Config.Entrypoint}}|{{json .Config.Cmd}}' "$_id")"; then
        docker_probe_failed=1
        continue
      fi
      IFS='|' read -r _inspect_id _running _restarting _status _name _runtime_label _operation _release _source _prep _image _readonly _network _ports _entrypoint _cmd <<< "$_obs"
      if [[ "$_inspect_id" == "$_id" && "$_name" == "$EXPECTED_RUNTIME_NAME" && "$_running" == true && "$_restarting" == false && "$_status" == running && "$_runtime_label" == immutable && "$_release" =~ ^[0-9a-fA-F]{64}$ && "$_source" == "$EXPECTED_PRODUCTION_MAIN_SHA" && "$_operation" =~ ^[A-Za-z0-9._:-]+$ && "$_prep" =~ ^[0-9a-fA-F]{64}$ && -n "$_image" && "$_readonly" == true && "$_network" == "$EXPECTED_RUNTIME_NETWORK" && "$_ports" == *"8080/tcp"* && "$_ports" == *"8085"* && ( "$_entrypoint" == null || "$_entrypoint" == '[]' ) && "$_cmd" == '["node","/app/dist/ClashCookies.js"]' ]]; then
        candidate_count=$((candidate_count + 1))
        runtime_container_id="$_inspect_id"
        runtime_operation_id="$_operation"
        runtime_preparation_sha="$_prep"
        runtime_release_sha="$_release"
      fi
      if [[ "$_running" == true && ( "$_name" == "$EXPECTED_RUNTIME_NAME" || "$_name" == *clashcookies-app* || "$_runtime_label" =~ ^(active|immutable|legacy)$ || "$_ports" == *"8080/tcp"* || "$_ports" == *"8085"* ) ]]; then
        runtime_occupant_count=$((runtime_occupant_count + 1))
      fi
      if [[ "$_name" == *clashcookies-db* && "$_running" == true && "$_status" == running ]]; then database_count=$((database_count + 1)); fi
    done <<< "$docker_ids"
  fi
fi
if [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 && "$candidate_count" == 1 ]]; then
  record production_runtime_candidate_observation PASS "one_exact_immutable_runtime_contract_candidate_observed"
elif [[ "$docker_inventory_ok" == 1 && "$candidate_count" -gt 1 ]]; then
  record production_runtime_candidate_observation BLOCKED "multiple_exact_immutable_runtime_contract_candidates_observed"
elif [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 ]]; then
  record production_runtime_candidate_observation UNKNOWN "exact_immutable_runtime_candidate_not_observed"
else
  record production_runtime_candidate_observation UNKNOWN "docker_inventory_or_inspection_failed"
fi
if [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 && "$candidate_count" == 1 && "$runtime_occupant_count" == 1 ]]; then
  record production_runtime_singleton_verification PASS "canonical_inventory_contains_one_runtime_occupant_and_one_exact_candidate"
elif [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 && "$runtime_occupant_count" -gt 1 ]]; then
  record production_runtime_singleton_verification BLOCKED "canonical_inventory_contains_multiple_runtime_occupants"
else
  record production_runtime_singleton_verification UNKNOWN "canonical_singleton_not_proven_by_complete_runtime_inventory"
fi
if [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 && "$database_count" == 1 ]]; then
  record production_database_container PASS "one_running_named_database_container_observed"
elif [[ "$docker_inventory_ok" == 1 && "$docker_probe_failed" == 0 ]]; then
  record production_database_container UNKNOWN "database_container_count=${database_count}"
else
  record production_database_container UNKNOWN "docker_inventory_or_inspection_unavailable"
fi

if has_command curl; then
  health_code=""
  if health_code="$(local_capture curl --fail --silent --show-error --max-time 5 --max-filesize 65536 -o /dev/null -w '%{http_code}' http://127.0.0.1:8085/healthz)"; then
    if [[ "$health_code" == 200 ]]; then
      health_body=""
      if health_body="$(local_capture curl --fail --silent --show-error --max-time 5 --max-filesize 65536 http://127.0.0.1:8085/healthz)" && [[ "${#health_body}" -gt 0 && "${#health_body}" -le 65536 ]]; then
        health_status="$(json_string_field "$health_body" status)" || health_status=""
        health_service="$(json_string_field "$health_body" service)" || health_service=""
        health_identity="$(json_string_field "$health_body" runtime_identity_sha256)" || health_identity=""
        health_prep="$(json_string_field "$health_body" preparation_metadata_sha256)" || health_prep=""
        health_operation="$(json_string_field "$health_body" operation_id)" || health_operation=""
        health_provenance="$(json_string_field "$health_body" provenance)" || health_provenance=""
        health_container="$(json_string_field "$health_body" container_id)" || health_container=""
        health_timestamp="$(json_string_field "$health_body" timestamp)" || health_timestamp=""
        health_build="$(json_string_field "$health_body" build_sha)" || health_build=""
        if [[ "$candidate_count" == 1 && "$health_status" == ok && "$health_service" == clashcookies && "$health_identity" == "$runtime_release_sha" && "$health_prep" == "$runtime_preparation_sha" && "$health_operation" == "$runtime_operation_id" && "$health_provenance" == application && "$health_container" == "$runtime_container_id" && "$health_timestamp" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ && "$health_build" == "$EXPECTED_PRODUCTION_MAIN_SHA" ]]; then
          record production_health PASS "http=200_canonical_identity_and_container_binding_verified"
        else
          record production_health UNKNOWN "http=200_health_identity_contract_missing_or_not_bound_to_inspected_runtime"
        fi
      else
        record production_health UNKNOWN "health_body_probe_failed_empty_or_over_bound"
      fi
    else
      record production_health BLOCKED "healthz_http=${health_code}"
    fi
  else
    record production_health UNKNOWN "healthz_probe_failed_without_status"
  fi
else
  record production_health UNKNOWN "curl_unavailable"
fi

if has_command pgrep; then
  backup_pids=""
  deploy_pids=""
  backup_pgrep_status=0
  deploy_pgrep_status=0
  backup_pids="$(local_capture pgrep -f -- '/opt/clashcookies/dist/scripts/backup[.]js([[:space:]]|$)')" || backup_pgrep_status=$?
  deploy_pids="$(local_capture pgrep -f -- '(^|[[:space:]/])deploy-prod[.]sh([[:space:]]|$)|immutable_runtime_preparation[.]py')" || deploy_pgrep_status=$?
  if [[ "$backup_pgrep_status" == 0 || "$backup_pgrep_status" == 1 ]]; then
    backup_count="$(printf '%s\n' "$backup_pids" | awk 'NF {count++} END {print count+0}')"
    [[ "$backup_count" == 0 ]] && record active_backup_operation PASS "backup_runner_processes=0" || record active_backup_operation BLOCKED "backup_runner_processes=${backup_count}"
  else
    record active_backup_operation UNKNOWN "backup_process_probe_failed"
  fi
  if [[ "$deploy_pgrep_status" == 0 || "$deploy_pgrep_status" == 1 ]]; then
    deploy_count="$(printf '%s\n' "$deploy_pids" | awk 'NF {count++} END {print count+0}')"
    [[ "$deploy_count" == 0 ]] && record active_deployment_operation PASS "deployment_processes=0" || record active_deployment_operation BLOCKED "deployment_processes=${deploy_count}"
  else
    record active_deployment_operation UNKNOWN "deployment_process_probe_failed"
  fi
else
  record active_backup_operation UNKNOWN "pgrep_unavailable"
  record active_deployment_operation UNKNOWN "pgrep_unavailable"
fi

# Resolve the deployment lock from the installed canonical wrapper defaults.
# This reads only exact assignment forms and metadata.  It does not evaluate
# shell, inspect arbitrary symlink targets, call flock, or claim that a path's
# existence means the lock is held.  Environment overrides make the effective
# runtime identity UNKNOWN unless an active canonical wrapper exposes it.
configured_app_dir=""
configured_lock_path=""
configured_lock_file=""
configured_attempt_dir=""
wrapper_hash=""
wrapper_config_ok=1
wrapper_hash="$(file_sha256 "$DEPLOY_WRAPPER")" || wrapper_hash=""
if [[ -z "$wrapper_hash" ]]; then
  wrapper_config_ok=0
else
  if ! configured_app_dir="$(root_capture sed -nE 's/^APP_DIR="\$\{APP_DIR:-([^}]*)\}".*$/\1/p' -- "$DEPLOY_WRAPPER")"; then wrapper_config_ok=0; fi
  if ! root_capture grep -Eq '^DEPLOY_LOCK_PATH="\$\{DEPLOY_LOCK_PATH:-\$\{APP_DIR\}-deploy[.]lock\}"$' -- "$DEPLOY_WRAPPER"; then wrapper_config_ok=0; fi
  if ! root_capture grep -Eq '^DEPLOY_LOCK_FILE="\$\{DEPLOY_LOCK_FILE:-\$\{DEPLOY_LOCK_PATH\}[.]flock\}"$' -- "$DEPLOY_WRAPPER"; then wrapper_config_ok=0; fi
  if ! root_capture grep -Eq '^DEPLOY_ATTEMPT_DIR="\$\{DEPLOY_ATTEMPT_DIR:-\$\{DEPLOY_LOCK_PATH\}[.]attempts\}"$' -- "$DEPLOY_WRAPPER"; then wrapper_config_ok=0; fi
  if [[ "$configured_app_dir" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
    configured_lock_path="${configured_app_dir}-deploy.lock"
    configured_lock_file="${configured_lock_path}.flock"
    configured_attempt_dir="${configured_lock_path}.attempts"
  else
    wrapper_config_ok=0
  fi
fi
if [[ "$wrapper_config_ok" == 1 ]]; then
  record installed_deployment_wrapper PASS "wrapper_sha256=${wrapper_hash}_canonical_default_lock_assignment_verified"
else
  record installed_deployment_wrapper UNKNOWN "installed_wrapper_or_canonical_lock_assignments_unavailable"
fi

lock_observation="unknown"
if [[ "$wrapper_config_ok" == 1 ]]; then
  if directory_not_symlink "$configured_lock_path"; then
    lock_observation="metadata_directory_present"
  else
    if root_readable test -e "$configured_lock_path"; then lock_observation="unsafe_or_non_directory"; else lock_observation="metadata_directory_absent"; fi
  fi
  if root_readable test -e "$configured_lock_file"; then
    if regular_file "$configured_lock_file"; then lock_observation="${lock_observation}_lock_file_metadata_present"; else lock_observation="${lock_observation}_lock_file_unsafe"; fi
  else
    lock_observation="${lock_observation}_lock_file_absent"
  fi
  if [[ "$lock_observation" == *unsafe* ]]; then
    record deployment_lock_observation UNKNOWN "canonical_paths_observed_unsafe_metadata_only_no_lock_state_probe"
  else
    record deployment_lock_observation UNKNOWN "canonical_paths_observed=${lock_observation}_lock_state_not_probed_no_flock"
  fi
else
  record deployment_lock_observation UNKNOWN "canonical_lock_paths_unavailable"
fi
if [[ "$wrapper_config_ok" == 1 ]]; then
  record effective_deployment_lock_identity UNKNOWN "configured_default_path=${configured_lock_path}_configured_default_file=${configured_lock_file}_runtime_environment_override_unobservable"
else
  record effective_deployment_lock_identity UNKNOWN "effective_lock_identity_unavailable"
fi
if [[ "$wrapper_config_ok" == 1 && -n "$configured_attempt_dir" ]]; then
  if root_readable test -e "$configured_attempt_dir"; then
    record deployment_attempt_metadata_observation UNKNOWN "canonical_attempt_directory_present_metadata_only"
  else
    record deployment_attempt_metadata_observation UNKNOWN "canonical_attempt_directory_absent_not_a_coordination_proof"
  fi
else
  record deployment_attempt_metadata_observation UNKNOWN "canonical_attempt_directory_unavailable"
fi
# Keyword matches in BackupService.ts or a unit are deliberately not used as
# coordination proof.  The runner has no verified inherited FD or exact shared
# lock binding in the inspected evidence.
record backup_deployment_lock_coordination BLOCKED "installed_backup_runner_lock_binding_to_canonical_deployment_lock_not_verified"

# Account, database access, and protected configuration.  Only metadata and
# bounded, transaction-read-only PostgreSQL queries are observed.
passwd_record=""; backup_groups=""; passwd_status=0; groups_status=0
passwd_record="$(root_capture getent passwd "$BACKUP_USER")" || passwd_status=$?
backup_groups="$(root_capture id -nG "$BACKUP_USER")" || groups_status=$?
backup_uid="$(printf '%s\n' "$passwd_record" | awk -F: 'NF >= 7 {print $3; exit}')"
backup_shell="$(printf '%s\n' "$passwd_record" | awk -F: 'NF >= 7 {print $7; exit}')"
if [[ "$passwd_status" == 0 && "$groups_status" == 0 && "$backup_uid" =~ ^[1-9][0-9]*$ && "$backup_shell" =~ (nologin|false)$ && "$backup_groups" != *"sudo"* && "$backup_groups" != *"wheel"* ]]; then
  record backup_os_account PASS "uid=${backup_uid}_shell=${backup_shell}_sudo_or_wheel_group=absent"
elif [[ "$passwd_status" != 0 || "$groups_status" != 0 ]]; then
  record backup_os_account UNKNOWN "account_metadata_probe_failed"
elif [[ -n "$passwd_record" ]]; then
  record backup_os_account BLOCKED "uid=${backup_uid:-unknown}_shell=${backup_shell:-unknown}_sudo_or_wheel_group=present_or_unknown"
else
  record backup_os_account UNKNOWN "account_metadata_empty"
fi

config_directory_metadata="$(safe_stat /etc/clashcookies)" || config_directory_metadata=""
if [[ "$config_directory_metadata" == "root|root|755|directory|"* ]]; then
  record backup_config_directory PASS "owner_group_mode_type_verified"
elif [[ -n "$config_directory_metadata" ]]; then
  record backup_config_directory BLOCKED "owner_group_mode_type_mismatch"
else
  record backup_config_directory UNKNOWN "missing_or_unreadable"
fi
for _spec in \
  "backup_env|$BACKUP_ENV|root|root|600|regular file" \
  "pg_service_file|$PG_SERVICE_FILE|root|root|644|regular file" \
  "pgpass_file|$PGPASS_FILE|$BACKUP_USER|$BACKUP_USER|600|regular file" \
  "staging_directory|$STAGING_DIR|$BACKUP_USER|$BACKUP_USER|700|directory"; do
  IFS='|' read -r _check _path _owner _group _mode _type <<< "$_spec"
  _metadata="$(safe_stat "$_path")" || _metadata=""
  if [[ -z "$_metadata" ]]; then
    record "$_check" UNKNOWN "missing_or_unreadable"
  elif [[ "$_metadata" == "${_owner}|${_group}|${_mode}|${_type}|"* ]]; then
    record "$_check" PASS "owner_group_mode_type_verified"
  else
    record "$_check" BLOCKED "owner_group_mode_type_mismatch"
  fi
done

db_role_result=""; db_table_result=""; db_sequence_result=""; db_probe_status=0
if has_command psql && root_capture_user "$BACKUP_USER" true >/dev/null 2>&1; then
  db_role_result="$(root_capture_user "$BACKUP_USER" env PGSERVICEFILE="$PG_SERVICE_FILE" PGPASSFILE="$PGPASS_FILE" PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000' psql --no-psqlrc --no-password --tuples-only --no-align --field-separator='|' --set=ON_ERROR_STOP=1 --dbname='service=clashcookies_backup' --command="SELECT current_user, current_database(), current_setting('default_transaction_read_only'), has_database_privilege(current_user, current_database(), 'CONNECT'), has_schema_privilege(current_user, 'public', 'USAGE'), r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user;")" || db_probe_status=1
  db_table_result="$(root_capture_user "$BACKUP_USER" env PGSERVICEFILE="$PG_SERVICE_FILE" PGPASSFILE="$PGPASS_FILE" PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000' psql --no-psqlrc --no-password --tuples-only --no-align --field-separator='|' --set=ON_ERROR_STOP=1 --dbname='service=clashcookies_backup' --command="SELECT count(*) FILTER (WHERE NOT has_table_privilege(current_user, c.oid, 'SELECT')), count(*) FILTER (WHERE has_table_privilege(current_user, c.oid, 'INSERT') OR has_table_privilege(current_user, c.oid, 'UPDATE') OR has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE') OR has_table_privilege(current_user, c.oid, 'REFERENCES') OR has_table_privilege(current_user, c.oid, 'TRIGGER')) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p');")" || db_probe_status=1
  db_sequence_result="$(root_capture_user "$BACKUP_USER" env PGSERVICEFILE="$PG_SERVICE_FILE" PGPASSFILE="$PGPASS_FILE" PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000' psql --no-psqlrc --no-password --tuples-only --no-align --field-separator='|' --set=ON_ERROR_STOP=1 --dbname='service=clashcookies_backup' --command="SELECT count(*) FILTER (WHERE NOT has_sequence_privilege(current_user, c.oid, 'SELECT')), count(*) FILTER (WHERE has_sequence_privilege(current_user, c.oid, 'UPDATE')) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'S';")" || db_probe_status=1
else
  db_probe_status=1
fi
if [[ "$db_probe_status" == 0 && "$db_role_result" =~ ^clashcookies_backup\|clashcookies\|on\|t\|t\|t\|f\|f\|f\|f\|f$ ]]; then
  record backup_database_role PASS "effective_role_database_schema_and_transaction_read_only_verified"
elif [[ "$db_probe_status" != 0 || -z "$db_role_result" ]]; then
  record backup_database_role UNKNOWN "bounded_role_probe_failed_or_empty"
else
  record backup_database_role BLOCKED "effective_role_metadata_did_not_match_read_only_profile"
fi
if [[ "$db_probe_status" == 0 && "$db_table_result" =~ ^0\|0$ ]]; then
  record backup_table_privileges PASS "public_table_select_present_forbidden_table_privileges_absent"
elif [[ "$db_probe_status" != 0 || -z "$db_table_result" ]]; then
  record backup_table_privileges UNKNOWN "bounded_table_privilege_probe_failed_or_empty"
else
  record backup_table_privileges BLOCKED "public_table_select_or_forbidden_privilege_check_failed"
fi
if [[ "$db_probe_status" == 0 && "$db_sequence_result" =~ ^0\|0$ ]]; then
  record backup_sequence_privileges PASS "public_sequence_select_present_update_absent"
elif [[ "$db_probe_status" != 0 || -z "$db_sequence_result" ]]; then
  record backup_sequence_privileges UNKNOWN "bounded_sequence_privilege_probe_failed_or_empty"
else
  record backup_sequence_privileges BLOCKED "public_sequence_select_or_update_privilege_check_failed"
fi

# Monitoring configuration, notification delivery, and independent B2
# expected-object freshness are separate gates.  Presence of an endpoint is
# not delivery evidence, and a read-only preflight never sends a test POST.
heartbeat_match=0; failure_match=0; age_primary_match=0; age_emergency_match=0; freshness_match=0
heartbeat_status=2; failure_status=2; age_primary_status=2; age_emergency_status=2; freshness_status=2
config_match "$BACKUP_ENV" '^BACKUP_HEARTBEAT_URL=https://[^[:space:]]+$' && heartbeat_match=1 || heartbeat_status=$?
config_match "$BACKUP_ENV" '^BACKUP_FAILURE_ALERT_URL=https://[^[:space:]]+$' && failure_match=1 || failure_status=$?
if [[ "$heartbeat_match" == 1 && "$failure_match" == 1 ]]; then
  record monitoring_configuration PASS "success_and_failure_https_endpoints_present_values_hidden"
elif [[ "$heartbeat_status" == 2 || "$failure_status" == 2 ]]; then
  record monitoring_configuration UNKNOWN "monitoring_configuration_file_unavailable"
else
  record monitoring_configuration BLOCKED "success_or_failure_monitoring_endpoint_missing_or_not_https"
fi
record notification_delivery UNKNOWN "external_notification_ack_not_observed_and_no_test_delivery_performed"
config_match "$BACKUP_ENV" '^BACKUP_AGE_RECIPIENT_PRIMARY=age1[[:alnum:]]+$' && age_primary_match=1 || age_primary_status=$?
config_match "$BACKUP_ENV" '^BACKUP_AGE_RECIPIENT_EMERGENCY=age1[[:alnum:]]+$' && age_emergency_match=1 || age_emergency_status=$?
if [[ "$age_primary_match" == 1 && "$age_emergency_match" == 1 ]]; then
  record age_public_recipient_configuration PASS "two_age_public_recipients_present_values_hidden"
elif [[ "$age_primary_status" == 2 || "$age_emergency_status" == 2 ]]; then
  record age_public_recipient_configuration UNKNOWN "backup_configuration_file_unavailable"
else
  record age_public_recipient_configuration BLOCKED "one_or_more_public_age_recipient_settings_missing_or_malformed"
fi
config_match "$BACKUP_ENV" '^BACKUP_EXPECTED_(OBJECT|FRESHNESS|MONITOR)=|^BACKUP_B2_EXPECTED_' && freshness_match=1 || freshness_status=$?
if [[ "$freshness_match" == 1 ]]; then
  record independent_b2_freshness_monitor UNKNOWN "freshness_configuration_present_but_independent_b2_observation_not_verified"
elif [[ "$freshness_status" == 2 ]]; then
  record independent_b2_freshness_monitor UNKNOWN "backup_configuration_file_unavailable"
else
  record independent_b2_freshness_monitor BLOCKED "independent_expected_object_freshness_monitor_not_observed"
fi

# Safeguards are source evidence only; they do not establish compiled
# artifact provenance.  All reads are regular-file checked and status checked.
source_backup_service="$RUNNER_ROOT/src/backup/BackupService.ts"
source_backup_entry="$RUNNER_ROOT/src/scripts/backup.ts"
failure_probe_ok=0; cleanup_probe_ok=0
if regular_file "$source_backup_service" && regular_file "$source_backup_entry"; then
  if root_capture grep -Eq 'backup_failed|formatBackupError|finally|sendBackupNotification' -- "$source_backup_service" && root_capture grep -Eq 'formatBackupError|process[.]exitCode' -- "$source_backup_entry"; then failure_probe_ok=1; fi
  if root_capture grep -Eq 'finally[[:space:]]*\{|rm\(temporaryDirectory' -- "$source_backup_service"; then cleanup_probe_ok=1; fi
fi
if [[ "$failure_probe_ok" == 1 ]]; then
  record backup_failure_handling PASS "source_failure_notification_and_error_boundary_evidence_present"
else
  record backup_failure_handling UNKNOWN "source_failure_handling_probe_unavailable_or_incomplete"
fi

timeout_start=""; runtime_max=""; memory_max=""; memory_accounting=""; timeout_stop=""; timeout_props_ok=1; resource_props_ok=1
for _pair in "timeout_start|TimeoutStartUSec" "runtime_max|RuntimeMaxUSec" "memory_max|MemoryMax" "memory_accounting|MemoryAccounting" "timeout_stop|TimeoutStopUSec"; do
  IFS='|' read -r _name _property <<< "$_pair"
  if ! _value="$(unit_property "$BACKUP_SERVICE" "$_property")"; then
    [[ "$_property" == Memory* ]] && resource_props_ok=0 || timeout_props_ok=0
    _value="unknown"
  fi
  printf -v "$_name" '%s' "$_value"
done
if [[ "$timeout_props_ok" == 1 && "$timeout_start" != infinity && "$timeout_start" != 0 && "$timeout_start" != unknown ]] && finite_systemd_duration "$timeout_start"; then
  record backup_execution_deadline PASS "oneshot_timeout_start=${timeout_start}_runtime_max_observed=${runtime_max}_oneshot_semantics_verified"
elif [[ "$timeout_props_ok" == 1 ]]; then
  record backup_execution_deadline BLOCKED "oneshot_timeout_start=${timeout_start}_finite_start_deadline_required"
else
  record backup_execution_deadline UNKNOWN "effective_oneshot_deadline_property_unavailable"
fi
if [[ "$resource_props_ok" == 1 && "$memory_accounting" == yes && "$memory_max" != infinity && "$memory_max" != 0 && "$memory_max" != unknown ]]; then
  record backup_service_resource_limits PASS "memory_accounting=yes_finite_memory_max=${memory_max}"
elif [[ "$resource_props_ok" == 1 ]]; then
  record backup_service_resource_limits BLOCKED "memory_accounting=${memory_accounting}_memory_max=${memory_max}"
else
  record backup_service_resource_limits UNKNOWN "effective_resource_admission_properties_unavailable"
fi
record backup_specific_resource_admission BLOCKED "backup_dump_peak_admission_not_separately_verified_from_systemd_memory_limit"
if [[ "$cleanup_probe_ok" == 1 ]]; then
  record backup_normal_error_cleanup PASS "temporary_directory_finally_cleanup_source_evidence_present"
else
  record backup_normal_error_cleanup UNKNOWN "normal_cleanup_safeguard_unavailable"
fi
# A finally block covers normal error paths; without a verified signal handler
# or ExecStopPost cleanup boundary, interrupted-run cleanup is not PASS.
if [[ "$cleanup_probe_ok" == 1 && "$timeout_props_ok" == 1 && "$timeout_stop" != unknown && -n "$timeout_stop" ]]; then
  record backup_interrupted_run_cleanup UNKNOWN "normal_finally_present_but_interrupted_signal_cleanup_not_independently_verified"
else
  record backup_interrupted_run_cleanup BLOCKED "no_verified_interrupted_run_cleanup_boundary"
fi

# Staging inventory is top-level, metadata-only, and never cleans anything.
# A failed find is UNKNOWN; it cannot become an empty-directory PASS.
if directory_not_symlink "$STAGING_DIR"; then
  staging_entries=""
  if staging_entries="$(root_capture find -P "$STAGING_DIR" -mindepth 1 -maxdepth 1 -printf '%y|%s|%f\n')"; then
    staging_artifacts=0; staging_artifact_bytes=0; staging_unexpected=0; staging_inventory_ok=1
    while IFS='|' read -r _type _size _name; do
      [[ -n "$_name" ]] || continue
      if [[ "$_type" == f && ( "$_name" == .clashcookies-backup-* || "$_name" == *.dump || "$_name" == *.dump.age ) ]]; then
        staging_artifacts=$((staging_artifacts + 1))
        [[ "$_size" =~ ^[0-9]+$ ]] && staging_artifact_bytes=$((staging_artifact_bytes + _size)) || staging_inventory_ok=0
      else
        staging_unexpected=$((staging_unexpected + 1))
        _name_hash_raw="$(printf '%s' "$_name" | sha256sum)" || _name_hash_raw=""
        _name_hash="${_name_hash_raw%%[[:space:]]*}"
        record staging_unexpected_entry UNKNOWN "entry_hash=${_name_hash:-unknown}_type=${_type}_bytes=${_size:-unknown}"
      fi
    done <<< "$staging_entries"
    if [[ "$staging_inventory_ok" == 1 && "$staging_artifacts" == 0 && "$staging_unexpected" == 0 ]]; then
      record staging_inventory PASS "top_level_artifacts=0_artifact_bytes=0_unexpected_entries=0"
    elif [[ "$staging_inventory_ok" == 1 ]]; then
      record staging_inventory BLOCKED "top_level_artifacts=${staging_artifacts}_artifact_bytes=${staging_artifact_bytes}_unexpected_entries=${staging_unexpected}"
    else
      record staging_inventory UNKNOWN "staging_entry_metadata_malformed"
    fi
  else
    record staging_inventory UNKNOWN "staging_find_probe_failed"
  fi
else
  record staging_inventory UNKNOWN "staging_directory_unavailable_or_unsafe"
fi

printf 'M7a summary=PASS:%s BLOCKED:%s UNKNOWN:%s\n' "$PASS_COUNT" "$BLOCKED_COUNT" "$UNKNOWN_COUNT"
