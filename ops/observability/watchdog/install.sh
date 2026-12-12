#!/usr/bin/env bash
# Repository-managed install, rollback and removal of the observability watchdog (#2290).
# Never restarts Dusk, VictoriaLogs, Grafana or the forwarder; never reads or prints the env file.
#   install.sh --preflight
#   install.sh --apply [--script-sha256=<hex>] [--enable-timer]
#   install.sh --rollback
#   install.sh --remove            (units and releases; keeps env file and state)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${WATCHDOG_ROOT:-}"
SYSTEMCTL="${WATCHDOG_SYSTEMCTL:-systemctl}"
NODE="${WATCHDOG_NODE:-/opt/clashcookies-node24/bin/node}"
OPT="$ROOT/opt/clashcookies-observability-watchdog"
UNITDIR="$ROOT/etc/systemd/system"
ENVDIR="$ROOT/etc/clashcookies"
SERVICE=clashcookies-observability-watchdog.service
TIMER=clashcookies-observability-watchdog.timer
SCRIPT_SRC="$HERE/../scripts/health-watchdog.js"

die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
need_root() {
  [ -n "$ROOT" ] && [ "${WATCHDOG_TEST_ALLOW_NONROOT:-}" = 1 ] && return 0
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
}

preflight() {
  need_root
  for f in "$SCRIPT_SRC" "$HERE/$SERVICE" "$HERE/$TIMER" "$HERE/watchdog.env.example"; do
    [ -f "$f" ] && [ ! -L "$f" ] || die "missing or symlinked source: $f"
  done
  [ -x "$NODE" ] || die "Node executable not found: $NODE"
  "$NODE" --check "$SCRIPT_SRC" || die "watchdog script failed syntax check"
  grep -q '^DynamicUser=yes' "$HERE/$SERVICE" || die "service unit must keep DynamicUser=yes"
  if grep -q 'docker' "$HERE/$SERVICE"; then die "service unit must not reference Docker"; fi
  echo "script_sha256=$(sha "$SCRIPT_SRC")"
  echo "PREFLIGHT OK"
}

apply() {
  local expect="" enable=0 arg
  for arg in "$@"; do
    case "$arg" in
      --script-sha256=*) expect="${arg#--script-sha256=}" ;;
      --enable-timer) enable=1 ;;
      *) die "unknown option: $arg" ;;
    esac
  done
  preflight >/dev/null
  local digest rel stamp bak
  digest="$(sha "$SCRIPT_SRC")"
  if [ -n "$expect" ] && [ "$expect" != "$digest" ]; then die "script sha256 mismatch (got $digest)"; fi
  rel="$OPT/releases/${digest:0:12}"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  bak="$OPT/backup/$stamp"

  install -d -m 0755 "$OPT" "$OPT/releases" "$OPT/backup" "$UNITDIR" "$ENVDIR"
  install -d -m 0755 "$bak"
  [ -e "$UNITDIR/$SERVICE" ] && cp -p "$UNITDIR/$SERVICE" "$bak/$SERVICE"
  [ -e "$UNITDIR/$TIMER" ] && cp -p "$UNITDIR/$TIMER" "$bak/$TIMER"
  if [ -L "$OPT/current" ]; then readlink "$OPT/current" > "$bak/current.target"; fi
  echo "$stamp" > "$OPT/backup/LATEST.tmp" && mv "$OPT/backup/LATEST.tmp" "$OPT/backup/LATEST"

  install -d -m 0755 "$rel"
  install -m 0644 "$SCRIPT_SRC" "$rel/health-watchdog.js"
  [ "$(sha "$rel/health-watchdog.js")" = "$digest" ] || die "installed copy does not match source"
  ln -sfn "$rel" "$OPT/current.tmp" && mv -T "$OPT/current.tmp" "$OPT/current" 2>/dev/null || { rm -f "$OPT/current"; ln -s "$rel" "$OPT/current"; }

  install -m 0644 "$HERE/$SERVICE" "$UNITDIR/$SERVICE"
  install -m 0644 "$HERE/$TIMER" "$UNITDIR/$TIMER"
  # The notification secret file is never created with content, overwritten or read here.
  if [ ! -e "$ENVDIR/observability-watchdog.env" ]; then
    echo "NOTE: no $ENVDIR/observability-watchdog.env; create it from watchdog.env.example (root, 0600) to enable notifications."
  fi
  "$SYSTEMCTL" daemon-reload
  if [ "$enable" -eq 1 ]; then "$SYSTEMCTL" enable --now "$TIMER"; else echo "timer installed but NOT enabled (re-run with --enable-timer)"; fi
  echo "release=${digest:0:12} backup=$stamp"
  echo "APPLY OK"
}

rollback() {
  need_root
  [ -f "$OPT/backup/LATEST" ] || die "no backup recorded; use --remove to uninstall"
  local stamp bak
  stamp="$(cat "$OPT/backup/LATEST")"
  bak="$OPT/backup/$stamp"
  [ -d "$bak" ] || die "backup directory missing: $bak"
  "$SYSTEMCTL" disable --now "$TIMER" 2>/dev/null || true
  for unit in "$SERVICE" "$TIMER"; do
    if [ -e "$bak/$unit" ]; then install -m 0644 "$bak/$unit" "$UNITDIR/$unit"; else rm -f "$UNITDIR/$unit"; fi
  done
  if [ -e "$bak/current.target" ]; then
    ln -sfn "$(cat "$bak/current.target")" "$OPT/current"
  else
    rm -f "$OPT/current"
  fi
  "$SYSTEMCTL" daemon-reload
  echo "ROLLBACK OK (restored state before $stamp; timer left disabled)"
}

remove() {
  need_root
  "$SYSTEMCTL" disable --now "$TIMER" 2>/dev/null || true
  rm -f "$UNITDIR/$SERVICE" "$UNITDIR/$TIMER"
  rm -rf "$OPT"
  "$SYSTEMCTL" daemon-reload
  echo "REMOVE OK (env file and /var/lib state kept)"
}

case "${1:-}" in
  --preflight) preflight ;;
  --apply) shift; apply "$@" ;;
  --rollback) rollback ;;
  --remove) remove ;;
  *) die "usage: $0 --preflight | --apply [--script-sha256=HEX] [--enable-timer] | --rollback | --remove" 64 ;;
esac
