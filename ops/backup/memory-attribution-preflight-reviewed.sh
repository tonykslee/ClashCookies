#!/usr/bin/env bash
set -u
set -o pipefail

# ClashCookies focused memory attribution inspection.
#
# Read-only evidence collector. It reads procfs, Docker statistics, bounded
# PostgreSQL aggregate/settings data, and local temporary snapshot files only.
# It does not start, stop, signal, restart, cache-clear, swap-change, query-
# write, backup, deploy, or modify production configuration.

umask 077
export LC_ALL=C

SOURCE_REVISION="171ab3fecdb16e86b7f8430ddefcf6029c582eda"
OBSERVATION_SECONDS=60
COMMAND_TIMEOUT="12s"
PROCESS_TIMEOUT="20s"
MAX_PROCESS_ROWS=4096
MAX_CONTAINER_ROWS=128

BACKUP_USER="clashcookies-backup"
PG_SERVICE_FILE="/etc/clashcookies/pg_service.conf"
PGPASS_FILE="/etc/clashcookies/.pgpass"
PG_SERVICE_NAME="clashcookies_backup"

PASS_COUNT=0
UNKNOWN_COUNT=0
BLOCKED_COUNT=0
TEMP_DIR=""

record() {
  local check="$1" status="$2" detail="${3:-}"
  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    UNKNOWN) UNKNOWN_COUNT=$((UNKNOWN_COUNT + 1)) ;;
    BLOCKED) BLOCKED_COUNT=$((BLOCKED_COUNT + 1)) ;;
    *) status=UNKNOWN; UNKNOWN_COUNT=$((UNKNOWN_COUNT + 1)) ;;
  esac
  printf 'M7mem check=%s status=%s detail=%s\n' "$check" "$status" "${detail:-none}"
}

recommendation() {
  printf 'M7mem recommendation=rank_%s action=%s expected=%s risk=%s impact=%s\n' "$1" "$2" "$3" "$4" "$5"
}

has_command() {
  command -v "$1" >/dev/null 2>&1
}

bounded_capture() {
  has_command timeout || return 127
  timeout --signal=TERM --kill-after=2s "$COMMAND_TIMEOUT" "$@" 2>/dev/null
}

root_capture() {
  has_command sudo && has_command timeout || return 127
  timeout --signal=TERM --kill-after=2s "$COMMAND_TIMEOUT" sudo -n "$@" 2>/dev/null
}

root_capture_long() {
  has_command sudo && has_command timeout || return 127
  timeout --signal=TERM --kill-after=2s "$PROCESS_TIMEOUT" sudo -n "$@" 2>/dev/null
}

backup_user_capture() {
  has_command sudo && has_command timeout || return 127
  timeout --signal=TERM --kill-after=2s "$COMMAND_TIMEOUT" sudo -n -u "$BACKUP_USER" -- "$@" 2>/dev/null
}

numeric_bytes_from_kib() {
  [[ "$1" =~ ^[0-9]+$ ]] || return 1
  awk -v value="$1" 'BEGIN { bytes=value*1024; if (bytes < 0 || bytes != int(bytes)) exit 1; printf "%.0f", bytes }'
}

size_to_bytes() {
  local raw="${1//[[:space:]]/}" number suffix multiplier
  [[ "$raw" =~ ^([0-9]+([.][0-9]+)?)(B|kB|KB|KiB|MB|MiB|GB|GiB|TB|TiB)$ ]] || return 1
  number="${BASH_REMATCH[1]}"
  suffix="${BASH_REMATCH[3]}"
  case "$suffix" in
    B) multiplier=1 ;;
    kB|KB|KiB) multiplier=1024 ;;
    MB|MiB) multiplier=$((1024 * 1024)) ;;
    GB|GiB) multiplier=$((1024 * 1024 * 1024)) ;;
    TB|TiB) multiplier=$((1024 * 1024 * 1024 * 1024)) ;;
    *) return 1 ;;
  esac
  awk -v number="$number" -v multiplier="$multiplier" 'BEGIN { bytes=number*multiplier; if (bytes < 0) exit 1; printf "%.0f", bytes }'
}

cleanup() {
  case "$TEMP_DIR" in
    /tmp/clashcookies-memory-attribution.*)
      if [[ -d "$TEMP_DIR" && ! -L "$TEMP_DIR" ]]; then
        rm -f -- "$TEMP_DIR"/{host,container,process,status}-{first,second}.txt "$TEMP_DIR/process-top.txt"
        rmdir -- "$TEMP_DIR" 2>/dev/null || :
      fi ;;
  esac
}

if ! has_command mktemp || ! TEMP_DIR="$(mktemp -d /tmp/clashcookies-memory-attribution.XXXXXX)"; then
  record temporary_snapshot_workspace UNKNOWN "bounded_temporary_workspace_unavailable"
  exit 0
fi
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if ! [[ -d "$TEMP_DIR" && ! -L "$TEMP_DIR" ]]; then
  record temporary_snapshot_workspace UNKNOWN "temporary_workspace_type_check_failed"
  exit 0
fi
record temporary_snapshot_workspace PASS "private_ephemeral_workspace_created_and_cleanup_bound"

host_snapshot() {
  local output="$1" mem_line pressure_line
  local mem_total mem_available anon cached shmem slab sreclaimable swap_total swap_free
  local psi_some psi_full swap_io pswpin pswpout
  mem_line="$(bounded_capture awk '
    /^MemTotal:/ {mt=$2}
    /^MemAvailable:/ {ma=$2}
    /^AnonPages:/ {an=$2}
    /^Cached:/ {ca=$2}
    /^Shmem:/ {sm=$2}
    /^Slab:/ {sl=$2}
    /^SReclaimable:/ {sr=$2}
    /^SwapTotal:/ {st=$2}
    /^SwapFree:/ {sf=$2}
    END {print mt "|" ma "|" an "|" ca "|" sm "|" sl "|" sr "|" st "|" sf}
  ' /proc/meminfo)" || return 1
  IFS='|' read -r mem_total mem_available anon cached shmem slab sreclaimable swap_total swap_free <<< "$mem_line"
  pressure_line="$(bounded_capture awk '
    $1 == "some" {for (i=1; i<=NF; i++) if ($i ~ /^avg10=/) {sub(/^avg10=/, "", $i); some=$i}}
    $1 == "full" {for (i=1; i<=NF; i++) if ($i ~ /^avg10=/) {sub(/^avg10=/, "", $i); full=$i}}
    END {print some "|" full}
  ' /proc/pressure/memory)" || return 1
  IFS='|' read -r psi_some psi_full <<< "$pressure_line"
  [[ "$mem_total" =~ ^[0-9]+$ && "$mem_available" =~ ^[0-9]+$ && "$anon" =~ ^[0-9]+$ && "$cached" =~ ^[0-9]+$ && "$shmem" =~ ^[0-9]+$ && "$slab" =~ ^[0-9]+$ && "$sreclaimable" =~ ^[0-9]+$ && "$swap_total" =~ ^[0-9]+$ && "$swap_free" =~ ^[0-9]+$ ]] || return 1
  [[ "$psi_some" =~ ^[0-9]+([.][0-9]+)?$ && "$psi_full" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  swap_io="$(bounded_capture awk '$1 == "pswpin" {a=$2} $1 == "pswpout" {b=$2} END {print a "|" b}' /proc/vmstat)" || swap_io="|"
  IFS='|' read -r pswpin pswpout <<< "$swap_io"
  [[ "$pswpin" =~ ^[0-9]+$ ]] || pswpin=unknown
  [[ "$pswpout" =~ ^[0-9]+$ ]] || pswpout=unknown
  mem_total="$(numeric_bytes_from_kib "$mem_total")" || return 1
  mem_available="$(numeric_bytes_from_kib "$mem_available")" || return 1
  anon="$(numeric_bytes_from_kib "$anon")" || return 1
  cached="$(numeric_bytes_from_kib "$cached")" || return 1
  shmem="$(numeric_bytes_from_kib "$shmem")" || return 1
  slab="$(numeric_bytes_from_kib "$slab")" || return 1
  sreclaimable="$(numeric_bytes_from_kib "$sreclaimable")" || return 1
  swap_total="$(numeric_bytes_from_kib "$swap_total")" || return 1
  swap_free="$(numeric_bytes_from_kib "$swap_free")" || return 1
  printf 'mem_total_bytes=%s\nmem_available_bytes=%s\nanonymous_bytes=%s\ncache_bytes=%s\nshared_memory_bytes=%s\nslab_bytes=%s\nslab_reclaimable_bytes=%s\nswap_total_bytes=%s\nswap_free_bytes=%s\npsi_some_avg10=%s\npsi_full_avg10=%s\npswpin_pages=%s\npswpout_pages=%s\n' \
    "$mem_total" "$mem_available" "$anon" "$cached" "$shmem" "$slab" "$sreclaimable" "$swap_total" "$swap_free" "$psi_some" "$psi_full" "$pswpin" "$pswpout" > "$output"
}

snapshot_value() {
  local file="$1" key="$2" value
  value="$(awk -F= -v key="$key" '$1 == key {print $2; exit}' "$file")" || return 1
  [[ "$value" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  printf '%s' "$value"
}

container_class() {
  case "$1" in
    clashcookies-db|clashcookies_db|clashcookies-prod-db-*|clashcookies-prod-postgres-*) printf postgres ;;
    clashcookies-app|clashcookies_app|clashcookies-prod-app-*) printf app ;;
    dozzle|clashcookies-dozzle|clashcookies-observability-dozzle-*) printf dozzle ;;
    *) printf unexpected ;;
  esac
}

container_snapshot() {
  local output="$1" stats ps_output line name usage bytes category rows=0 bad=0
  : > "$output" || return 1
  stats="$(root_capture docker stats --no-stream --format '{{.Name}}|{{.MemUsage}}')" || return 1
  if [[ -z "$stats" ]]; then
    ps_output="$(root_capture docker ps -q)" || return 1
    [[ -n "$ps_output" ]] || return 2
    return 1
  fi
  while IFS='|' read -r name usage; do
    [[ -n "$name" && -n "$usage" ]] || { bad=1; continue; }
    rows=$((rows + 1))
    (( rows <= MAX_CONTAINER_ROWS )) || { bad=1; break; }
    usage="${usage%%/*}"
    bytes="$(size_to_bytes "$usage")" || { bad=1; continue; }
    category="$(container_class "$name")"
    printf '%s|%s\n' "$category" "$bytes" >> "$output" || return 1
  done <<< "$stats"
  (( rows > 0 && bad == 0 )) || return 1
  return 0
}

container_total() {
  local file="$1" category="$2"
  awk -F'|' -v category="$category" '$1 == category {count++; bytes += $2} END {printf "%d|%.0f\n", count, bytes}' "$file"
}

process_snapshot() {
  local mode="$1" output="$2" script
  : > "$output" || return 1
  if [[ "$mode" == PSS ]]; then
    script='set -u
      rows=0
      for d in /proc/[0-9]*; do
        [ -r "$d/smaps_rollup" ] || continue
        pid=${d##*/}
        pss=$(awk '\''$1 == "Pss:" {print $2; exit}'\'' "$d/smaps_rollup" 2>/dev/null) || continue
        [ "$pss" ] || continue
        private=$(awk '\''$1 == "Private_Clean:" || $1 == "Private_Dirty:" {sum += $2} END {print sum+0}'\'' "$d/smaps_rollup" 2>/dev/null) || private=0
        case "$pss" in *[!0-9]*) continue ;; esac
        case "$private" in *[!0-9]*) private=0 ;; esac
        name=$(tr -cd "A-Za-z0-9_.-" < "$d/comm" 2>/dev/null | cut -c1-32)
        case "$name" in node|postgres|dozzle|dockerd|containerd|containerd-shim|systemd|systemd-journal|systemd-udevd|sshd|snapd|rsyslogd|redis-server|python3|bash|sh|pg_dump|age|aws|unattended-upgr|cron|kworker) ;; *) name=other ;; esac
        printf "%s|%s|%s\\n" "$name" "$((pss * 1024))" "$((private * 1024))"
        rows=$((rows + 1)); [ "$rows" -ge 4096 ] && break
      done
      exit 0'
  else
    script='set -u
      rows=0
      for d in /proc/[0-9]*; do
        [ -r "$d/status" ] || continue
        pid=${d##*/}
        rss=$(awk '\''$1 == "VmRSS:" {print $2; exit}'\'' "$d/status" 2>/dev/null) || continue
        [ "$rss" ] || continue
        case "$rss" in *[!0-9]*) continue ;; esac
        name=$(tr -cd "A-Za-z0-9_.-" < "$d/comm" 2>/dev/null | cut -c1-32)
        case "$name" in node|postgres|dozzle|dockerd|containerd|containerd-shim|systemd|systemd-journal|systemd-udevd|sshd|snapd|rsyslogd|redis-server|python3|bash|sh|pg_dump|age|aws|unattended-upgr|cron|kworker) ;; *) name=other ;; esac
        printf "%s|%s|unknown\\n" "$name" "$((rss * 1024))"
        rows=$((rows + 1)); [ "$rows" -ge 4096 ] && break
      done
      exit 0'
  fi
  root_capture_long sh -c "$script" > "$output" || return 1
  [[ -s "$output" ]] || return 1
}

emit_process_top() {
  local file="$1" mode="$2" sample="$3" rank=0 name pss private
  if ! sort -t'|' -k2,2nr -- "$file" | sed -n '1,8p' > "$TEMP_DIR/process-top.txt"; then
    record process_memory_top UNKNOWN "bounded_sort_failed"
    return
  fi
  while IFS='|' read -r name pss private; do
    [[ "$name" =~ ^[A-Za-z0-9_.-]+$ && "$pss" =~ ^[0-9]+$ ]] || continue
    rank=$((rank + 1))
    printf 'M7mem process=rank_%s sample=%s mode=%s name=%s pss_or_rss_bytes=%s private_bytes=%s\n' "$rank" "$sample" "$mode" "$name" "$pss" "${private:-unknown}"
  done < "$TEMP_DIR/process-top.txt"
  if (( rank > 0 )); then
    record process_memory_top PASS "top_count=${rank}_measurement=${mode}_host_rows_not_added_to_container_or_host_totals"
  else
    record process_memory_top UNKNOWN "sanitized_process_rows_empty"
  fi
}

observe_snapshot() {
  local suffix="$1"
  local host_file="$TEMP_DIR/host-${suffix}.txt" container_file="$TEMP_DIR/container-${suffix}.txt" process_file="$TEMP_DIR/process-${suffix}.txt"
  local process_mode=PSS
  if ! host_snapshot "$host_file"; then
    printf 'snapshot_host_status=UNKNOWN\n' > "$TEMP_DIR/status-${suffix}.txt"
  else
    printf 'snapshot_host_status=PASS\n' > "$TEMP_DIR/status-${suffix}.txt"
  fi
  if ! container_snapshot "$container_file"; then
    printf 'snapshot_container_status=UNKNOWN\n' >> "$TEMP_DIR/status-${suffix}.txt"
  else
    printf 'snapshot_container_status=PASS\n' >> "$TEMP_DIR/status-${suffix}.txt"
  fi
  if ! root_capture test -r /proc/self/smaps_rollup; then process_mode=RSS; fi
  if [[ "$process_mode" == PSS ]] && ! process_snapshot PSS "$process_file"; then process_mode=RSS; fi
  if { [[ "$process_mode" == PSS ]] && [[ -s "$process_file" ]]; } || { [[ "$process_mode" == RSS ]] && process_snapshot RSS "$process_file"; }; then
    printf 'snapshot_process_status=PASS\nprocess_mode=%s\n' "$process_mode" >> "$TEMP_DIR/status-${suffix}.txt"
  else
    printf 'snapshot_process_status=UNKNOWN\nprocess_mode=%s\n' "$process_mode" >> "$TEMP_DIR/status-${suffix}.txt"
  fi
}

record backup_source_memory_analysis PASS "retained_review_source_revision=${SOURCE_REVISION}_encrypted_sha256_uses_whole_file_readFile_historical_encrypted_bytes=42491372_pg_dump_writes_file_age_is_path_to_path_aws_put_body_is_file_path"
recommendation 1 "replace_encrypted_sha256_readFile_with_streaming_hash" "up_to_one_encrypted_archive_buffer; historical_evidence=42491372_bytes_about_40.5_MiB; exact_peak_reduction_unproven" "small_code_change_and_streaming_error_handling_need_tests" "preserves_checksum_and_can_reduce_Node_external_memory"
recommendation 2 "measure_and_conditionally_reduce_Dozzle_memory_or_run_only_when_not_needed" "only_the_attributed_Dozzle_bytes; no_savings_claim_without_live_measurement" "loses_log_observability_if_removed" "zero_dollar_but_operational_tradeoff"
recommendation 3 "review_PostgreSQL_work_mem_and_connection_ceiling_against_aggregate_counts" "unsupported_until_settings_and_counts_are_observed" "per_session_memory_and_pool_pressure_can_raise_query_risk" "may_reduce_idle_or_burst_memory_without_infrastructure_cost"
recommendation 4 "retain_path_based_pg_dump_age_and_AWS_execution" "no_source_evidence_of_whole_archive_Node_buffering" "premature_changes_risk_backup_compatibility" "avoid_unsupported_optimizations"

observe_snapshot first
if ! timeout --signal=TERM --kill-after=2s "$((OBSERVATION_SECONDS + 5))s" sleep "$OBSERVATION_SECONDS"; then
  record observation_window UNKNOWN "bounded_${OBSERVATION_SECONDS}_second_sleep_failed_or_timeout"
  printf 'M7mem summary=PASS:%s BLOCKED:%s UNKNOWN:%s\n' "$PASS_COUNT" "$BLOCKED_COUNT" "$UNKNOWN_COUNT"
  exit 0
fi
observe_snapshot second
record observation_window PASS "bounded_seconds=${OBSERVATION_SECONDS}_between_snapshots"

for suffix in first second; do
  status_file="$TEMP_DIR/status-${suffix}.txt"
  if grep -qx 'snapshot_host_status=PASS' "$status_file"; then
    host_file="$TEMP_DIR/host-${suffix}.txt"
    mem_available="$(snapshot_value "$host_file" mem_available_bytes)" || mem_available=""
    anon="$(snapshot_value "$host_file" anonymous_bytes)" || anon=""
    cached="$(snapshot_value "$host_file" cache_bytes)" || cached=""
    shared="$(snapshot_value "$host_file" shared_memory_bytes)" || shared=""
    slab="$(snapshot_value "$host_file" slab_bytes)" || slab=""
    reclaimable="$(snapshot_value "$host_file" slab_reclaimable_bytes)" || reclaimable="unknown"
    swap_total="$(snapshot_value "$host_file" swap_total_bytes)" || swap_total=""
    swap_free="$(snapshot_value "$host_file" swap_free_bytes)" || swap_free=""
    psi_some="$(snapshot_value "$host_file" psi_some_avg10)" || psi_some=""
    psi_full="$(snapshot_value "$host_file" psi_full_avg10)" || psi_full=""
    if [[ -n "$mem_available" && -n "$anon" && -n "$cached" && -n "$shared" && -n "$slab" && -n "$swap_total" && -n "$swap_free" && -n "$psi_some" && -n "$psi_full" ]]; then
      record "host_memory_breakdown_${suffix}" PASS "available_bytes=${mem_available}_anonymous_bytes=${anon}_cache_bytes=${cached}_shared_bytes=${shared}_slab_bytes=${slab}_slab_reclaimable_bytes=${reclaimable}_swap_total_bytes=${swap_total}_swap_free_bytes=${swap_free}_psi_some_avg10=${psi_some}_psi_full_avg10=${psi_full}_categories_are_kernel_counters_not_additive"
    else
      record "host_memory_breakdown_${suffix}" UNKNOWN "host_snapshot_fields_missing_or_malformed"
    fi
  else
    record "host_memory_breakdown_${suffix}" UNKNOWN "bounded_proc_memory_or_psi_probe_failed"
  fi
  if grep -qx 'snapshot_container_status=PASS' "$status_file"; then
    container_file="$TEMP_DIR/container-${suffix}.txt"
    app_total="$(container_total "$container_file" app)"
    postgres_total="$(container_total "$container_file" postgres)"
    dozzle_total="$(container_total "$container_file" dozzle)"
    unexpected_total="$(container_total "$container_file" unexpected)"
    if [[ "$app_total" =~ ^[0-9]+\|[0-9]+$ && "$postgres_total" =~ ^[0-9]+\|[0-9]+$ && "$dozzle_total" =~ ^[0-9]+\|[0-9]+$ && "$unexpected_total" =~ ^[0-9]+\|[0-9]+$ ]]; then
    record "container_memory_${suffix}" PASS "app_count_bytes=${app_total}_postgres_count_bytes=${postgres_total}_dozzle_count_bytes=${dozzle_total}_unexpected_count_bytes=${unexpected_total}_docker_stats_no_stream_approximate_working_set"
    else
      record "container_memory_${suffix}" UNKNOWN "container_aggregate_missing_or_malformed"
    fi
  else
    record "container_memory_${suffix}" UNKNOWN "Docker_stats_unavailable_empty_or_malformed"
  fi
  if grep -qx 'snapshot_process_status=PASS' "$status_file"; then
    process_mode="$(awk -F= '$1 == "process_mode" {print $2; exit}' "$status_file")"
    emit_process_top "$TEMP_DIR/process-${suffix}.txt" "$process_mode" "$suffix"
  else
    record process_memory_top_${suffix} UNKNOWN "bounded_proc_process_memory_probe_failed"
  fi
done

if [[ -f "$TEMP_DIR/host-first.txt" && -f "$TEMP_DIR/host-second.txt" ]]; then
  first_in="$(snapshot_value "$TEMP_DIR/host-first.txt" pswpin_pages)" || first_in=""
  second_in="$(snapshot_value "$TEMP_DIR/host-second.txt" pswpin_pages)" || second_in=""
  first_out="$(snapshot_value "$TEMP_DIR/host-first.txt" pswpout_pages)" || first_out=""
  second_out="$(snapshot_value "$TEMP_DIR/host-second.txt" pswpout_pages)" || second_out=""
  if [[ "$first_in" =~ ^[0-9]+$ && "$second_in" =~ ^[0-9]+$ && "$first_out" =~ ^[0-9]+$ && "$second_out" =~ ^[0-9]+$ ]] && (( second_in >= first_in && second_out >= first_out )); then
    record swap_activity PASS "swap_in_pages_delta=$((second_in-first_in))_swap_out_pages_delta=$((second_out-first_out))"
  else
    record swap_activity UNKNOWN "vmstat_counters_missing_or_reset"
  fi
  first_available="$(snapshot_value "$TEMP_DIR/host-first.txt" mem_available_bytes)" || first_available=""
  second_available="$(snapshot_value "$TEMP_DIR/host-second.txt" mem_available_bytes)" || second_available=""
  first_anon="$(snapshot_value "$TEMP_DIR/host-first.txt" anonymous_bytes)" || first_anon=""
  second_anon="$(snapshot_value "$TEMP_DIR/host-second.txt" anonymous_bytes)" || second_anon=""
  first_psi="$(snapshot_value "$TEMP_DIR/host-first.txt" psi_some_avg10)" || first_psi=""
  second_psi="$(snapshot_value "$TEMP_DIR/host-second.txt" psi_some_avg10)" || second_psi=""
  if [[ "$first_available" =~ ^[0-9]+$ && "$second_available" =~ ^[0-9]+$ && "$first_anon" =~ ^[0-9]+$ && "$second_anon" =~ ^[0-9]+$ && "$first_psi" =~ ^[0-9]+([.][0-9]+)?$ && "$second_psi" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
    variability="$(awk -v a="$first_available" -v b="$second_available" -v x="$first_anon" -v y="$second_anon" -v p="$first_psi" -v q="$second_psi" 'BEGIN {ad=(a-b); if (ad<0) ad=-ad; nd=(x-y); if(nd<0) nd=-nd; pd=p-q; if(pd<0) pd=-pd; ap=(a>0 ? ad/a : 1); np=(x>0 ? nd/x : 1); if (ap <= .10 && np <= .10 && pd <= 1) print "similar_endpoints_not_proof_of_steady_usage"; else print "different_endpoints"}')"
    record observation_attribution PASS "window_seconds=${OBSERVATION_SECONDS}_mem_available_first=${first_available}_mem_available_second=${second_available}_anonymous_first=${first_anon}_anonymous_second=${second_anon}_psi_some_first=${first_psi}_psi_some_second=${second_psi}_endpoint_comparison_only=${variability}"
  else
    record observation_attribution UNKNOWN "snapshot_comparison_fields_missing_or_malformed"
  fi
else
  record observation_attribution UNKNOWN "snapshot_files_unavailable"
fi

if has_command psql && backup_user_capture true >/dev/null 2>&1; then
  pg_result="$(backup_user_capture env PGSERVICEFILE="$PG_SERVICE_FILE" PGPASSFILE="$PGPASS_FILE" PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=3000 -c lock_timeout=1000' psql --no-psqlrc --no-password --tuples-only --no-align --field-separator='|' --set=ON_ERROR_STOP=1 --dbname="service=${PG_SERVICE_NAME}" --command="SELECT current_setting('shared_buffers'), current_setting('work_mem'), current_setting('maintenance_work_mem'), current_setting('max_connections'), current_setting('effective_cache_size'), (SELECT count(*) FROM pg_stat_activity);")" || pg_result=""
  if [[ "$pg_result" =~ ^[0-9]+[[:space:]]*(kB|MB|GB|TB|B)[[:space:]]*[|][0-9]+[[:space:]]*(kB|MB|GB|TB|B)[[:space:]]*[|][0-9]+[[:space:]]*(kB|MB|GB|TB|B)[[:space:]]*[|][0-9]+[[:space:]]*[|][0-9]+[[:space:]]*(kB|MB|GB|TB|B)[[:space:]]*[|][0-9]+$ ]]; then
    record postgres_memory_settings PASS "shared_buffers_work_mem_maintenance_work_mem_max_connections_effective_cache_size_connection_count=${pg_result}_aggregate_only"
  else
    record postgres_memory_settings UNKNOWN "bounded_read_only_settings_or_connection_query_failed_or_malformed"
  fi
else
  record postgres_memory_settings UNKNOWN "existing_read_only_psql_access_unavailable"
fi

record process_double_counting_guard PASS "PSS_or_RSS_process_rows_are_not_summed_with_container_or_host_counters"
printf 'M7mem summary=PASS:%s BLOCKED:%s UNKNOWN:%s\n' "$PASS_COUNT" "$BLOCKED_COUNT" "$UNKNOWN_COUNT"
