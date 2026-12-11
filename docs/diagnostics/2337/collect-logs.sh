#!/usr/bin/env bash
# #2337 read-only log + runtime evidence. No restarts, no writes. Needs docker log access (sudo docker for interactive tilo).
# Usage: ./collect-logs.sh <app-container-name> [docker-cmd]   e.g. ./collect-logs.sh clashcookies-app "sudo docker"
set -u
C="${1:?app container name}"; D="${2:-docker}"
SINCE="2026-12-11T20:30:00Z"; UNTIL="2026-12-11T21:30:00Z"   # 12:30-13:30 PST window around 13:15 PST
sanitize() { sed -E 's/guild=[0-9]+/guild=<g>/g; s/[0-9]{17,20}/<id>/g; s/error=.{0,160}.*/error=<trimmed>/'; }
echo "== A runtime identity =="
$D ps --no-trunc --format '{{.Names}} {{.Image}} {{.CreatedAt}} {{.Status}}' | grep -i -E 'clash|dusk' 
$D inspect "$C" --format 'image={{.Config.Image}} started={{.State.StartedAt}} restarts={{.RestartCount}} labels={{json .Config.Labels}}' | sed -E 's/(TOKEN|KEY|SECRET)[^,"]*/<redacted>/gI'
echo "== B Rocky Road transition events (12:30-13:30 PST) =="
$D logs --since "$SINCE" --until "$UNTIL" "$C" 2>&1 | grep -E '2RYGLU2UY' | grep -E 'war-events|fwa-match-identity|fwa-mail' | sanitize | head -150
echo "== C all-clan counts of blocking events, same window =="
for e in archive_recovery_failed archive_recovery_success archive_recovery_skipped 'current_war_rollover result=skipped' 'rollover rejected' 'reconciliation_skipped' war_fetch_unsuccessful targeted_poll_failed 'current_war_pending_event'; do
  printf '%-40s %s\n' "$e" "$($D logs --since "$SINCE" --until "$UNTIL" "$C" 2>&1 | grep -c -- "$e")"; done
echo "== D clans named in archive_recovery_failed, last 24h (tag + reason only) =="
$D logs --since 24h "$C" 2>&1 | grep 'archive_recovery_failed' | sed -E 's/.*clan=(#?[A-Z0-9]+).*reason=([a-z_]+).*/\1 \2/' | sort | uniq -c | sort -rn | head -30
echo "== E recovery since: any later Rocky Road rollover/created/success lines =="
$D logs --since "$SINCE" "$C" 2>&1 | grep -E '2RYGLU2UY' | grep -E 'current_war_pending_event result=created|archive_recovery_success|war_started|battle_day' | sanitize | head -20
