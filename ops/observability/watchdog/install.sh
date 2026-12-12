#!/usr/bin/env bash
# Repository-managed install, rollback and removal of the observability watchdog (#2290).
# Never restarts Dusk, VictoriaLogs, Grafana or the forwarder, never changes the timer's
# enabled/active state on apply, and never reads or prints the secret env file.
#
#   install.sh --preflight
#   install.sh --apply --sha256-script=H --sha256-service=H --sha256-timer=H
#   install.sh --rollback
#   install.sh --remove                 (units and releases; keeps env file, state and the account)
#
# The service runs as the static account clashcookies-watchdog (system account, nologin shell, no
# home, no supplementary groups, not in the docker group). --apply creates it if absent, validates
# it if present (and refuses to adopt an account that does not match), and migrates state left by an
# earlier DynamicUser install. Rollback restores that layout. The account is never deleted.
#
# Run it only from a root-owned staging directory that is not writable by anyone else, populated
# from the reviewed revision. Every file that will run as root or under systemd is pinned by a
# digest supplied by the operator from the reviewed revision (never derived from the staged
# files). Verify this script's own digest the same way before running it.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="${WATCHDOG_ROOT:-}"
SYSTEMCTL="${WATCHDOG_SYSTEMCTL:-systemctl}"
ANALYZE="${WATCHDOG_ANALYZE:-systemd-analyze}"
NODE="${WATCHDOG_NODE:-/opt/clashcookies-node24/bin/node}"
ACCT=clashcookies-watchdog
GETENT=getent
USERADD=useradd
IDCMD=id
CHOWN=chown
OPT="$ROOT/opt/clashcookies-observability-watchdog"
UNITDIR="$ROOT/etc/systemd/system"
STATE="$ROOT/var/lib/clashcookies-observability-watchdog"
PRIV="$ROOT/var/lib/private/clashcookies-observability-watchdog"
SERVICE=clashcookies-observability-watchdog.service
TIMER=clashcookies-observability-watchdog.timer
SCRIPT_SRC="$HERE/../scripts/health-watchdog.js"
TEST_MODE=0
if [ -n "$ROOT" ] && [ "${WATCHDOG_TEST_ALLOW_NONROOT:-}" = 1 ]; then TEST_MODE=1; fi
TRUSTED_UID=0
TRUST_STOP="/"
if [ "$TEST_MODE" -eq 1 ]; then
  TRUSTED_UID="${WATCHDOG_TRUSTED_UID:-0}"
  TRUST_STOP="${WATCHDOG_TRUST_STOP:-/}"
  GETENT="${WATCHDOG_GETENT:-getent}"
  USERADD="${WATCHDOG_USERADD:-useradd}"
  IDCMD="${WATCHDOG_ID:-id}"
  CHOWN="${WATCHDOG_CHOWN:-chown}"
fi
WORK=""

die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
cleanup() { if [ -n "$WORK" ]; then rm -rf "${WORK:?}"; fi; }
trap cleanup EXIT
need_root() {
  [ "$TEST_MODE" -eq 1 ] && return 0
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
}

# Owner must be root (or the test uid) and the path must not be group/other writable. Ancestors
# may be root-owned sticky directories (for example /tmp); the staging directory itself may not.
trusted_one() { # path kind(final|ancestor)
  local p="$1" kind="$2" uid mode g o sticky=0
  read -r uid mode < <(stat -c '%u %a' "$p")
  if [ "$uid" != 0 ] && [ "$uid" != "$TRUSTED_UID" ]; then die "not root-owned: $p (uid $uid)"; fi
  mode="$(printf '%04d' "$((10#$mode))")"
  if [ $(( 10#${mode:0:1} & 1 )) -ne 0 ]; then sticky=1; fi
  g=$(( 10#${mode:2:1} & 2 ))
  o=$(( 10#${mode:3:1} & 2 ))
  if [ "$g" -ne 0 ] || [ "$o" -ne 0 ]; then
    if [ "$kind" = ancestor ] && [ "$sticky" -eq 1 ] && [ "$uid" = 0 ]; then
      return 0
    fi
    die "writable by group/other: $p (mode $mode)"
  fi
}
trusted_chain() { # path: the file or directory plus every ancestor
  local p="$1" d
  if [ -L "$p" ]; then die "symlink not allowed: $p"; fi
  trusted_one "$p" final
  d="$(dirname "$p")"
  while [ "$d" != "/" ] && [ "$d" != "." ] && [ "$d" != "$TRUST_STOP" ]; do
    trusted_one "$d" ancestor
    d="$(dirname "$d")"
  done
}

# The account must be a plain system account: no login, no home, one group of its own, nobody else in
# that group and no supplementary groups (so never docker, sudo, adm or root).
validate_account() {
  local pw uid gid shell grp gname ggid gmembers gids
  pw="$("$GETENT" passwd "$ACCT" || true)"
  [ -n "$pw" ] || die "account $ACCT does not exist"
  IFS=: read -r _ _ uid gid _ _ shell <<<"$pw"
  [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ ]] || die "account $ACCT has an unreadable uid/gid"
  { [ "$uid" -ne 0 ] && [ "$uid" -lt 1000 ]; } || die "account $ACCT must be a non-root system account (uid $uid); refusing to use it"
  [ "$gid" -ne 0 ] || die "account $ACCT has root as its primary group; refusing to use it"
  case "$shell" in
    */nologin | */false) ;;
    *) die "account $ACCT has a login shell ($shell); refusing to use it" ;;
  esac
  grp="$("$GETENT" group "$ACCT" || true)"
  [ -n "$grp" ] || die "group $ACCT does not exist"
  IFS=: read -r gname _ ggid gmembers <<<"$grp"
  [ "$gname" = "$ACCT" ] && [ "$ggid" = "$gid" ] || die "the primary group of $ACCT is not the group $ACCT; refusing to use it"
  if [ -n "$gmembers" ] && [ "$gmembers" != "$ACCT" ]; then die "group $ACCT has other members ($gmembers); refusing to use it"; fi
  gids="$("$IDCMD" -G "$ACCT")" || die "cannot read the groups of $ACCT"
  [ "$gids" = "$gid" ] || die "account $ACCT has supplementary groups (gids: $gids); refusing to use it"
}

ensure_account() { # prints created|existing
  if "$GETENT" passwd "$ACCT" >/dev/null 2>&1; then
    validate_account
    echo existing
    return 0
  fi
  if "$GETENT" group "$ACCT" >/dev/null 2>&1; then die "group $ACCT exists without the account; refusing to adopt it"; fi
  "$USERADD" --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin \
    --comment "ClashCookies observability watchdog" "$ACCT" >&2 || die "useradd failed; nothing else was changed"
  validate_account
  echo created
}

# State left by a DynamicUser run lives in /var/lib/private with a symlink at the public path. Move it
# back to a real directory owned by the account. Only when the service is not running.
migrate_state() { # checkpoint dir
  local bak="$1" busy
  if [ -L "$STATE" ]; then
    [ "$(readlink "$STATE")" = "private/clashcookies-observability-watchdog" ] || die "unexpected state link target: $(readlink "$STATE")"
    [ -d "$PRIV" ] || die "state link without $PRIV; resolve manually"
    busy="$("$SYSTEMCTL" is-active "$SERVICE" 2>/dev/null || true)"
    case "$busy" in active | activating) die "the watchdog service is running; wait for it to finish, then re-run" ;; esac
    echo dynamic > "$bak/state.layout"
    rm -f "$STATE" || die "could not remove the state link"
    if ! mv "$PRIV" "$STATE"; then
      ln -s private/clashcookies-observability-watchdog "$STATE" || true
      die "could not move the state directory; restored the link"
    fi
  fi
  if [ -d "$STATE" ] && [ ! -L "$STATE" ]; then
    "$CHOWN" -R --no-dereference "$ACCT:$ACCT" "$STATE" || die "could not give $ACCT ownership of $STATE; the state was moved, so run --rollback to restore it or fix the cause and re-run --apply"
    chmod 0700 "$STATE" || die "could not restrict $STATE; run --rollback to restore it or fix the cause and re-run --apply"
  fi
}

# Reverse of migrate_state, for rolling back to a DynamicUser unit.
restore_state_layout() {
  # Interrupted before the move finished: the link is gone but the private directory is intact.
  if [ ! -e "$STATE" ] && [ ! -L "$STATE" ] && [ -d "$PRIV" ]; then
    ln -s private/clashcookies-observability-watchdog "$STATE" || die "could not restore the state link; rollback incomplete" 2
    return 0
  fi
  [ -d "$STATE" ] && [ ! -L "$STATE" ] || return 0
  [ ! -e "$PRIV" ] || die "$PRIV already exists; rollback incomplete" 2
  install -d -m 0700 "$(dirname "$PRIV")" || die "could not create $(dirname "$PRIV"); rollback incomplete" 2
  mv "$STATE" "$PRIV" || die "could not move the state directory back; rollback incomplete" 2
  ln -s private/clashcookies-observability-watchdog "$STATE" || die "could not restore the state link; rollback incomplete" 2
  "$CHOWN" -R --no-dereference root:root "$PRIV" || die "could not reset state ownership; rollback incomplete" 2
}

preflight() {
  need_root
  local f
  for f in "$SCRIPT_SRC" "$HERE/$SERVICE" "$HERE/$TIMER" "$HERE/watchdog.env.example" "$HERE/install.sh"; do
    [ -f "$f" ] || die "missing source: $f"
    trusted_chain "$f"
  done
  trusted_chain "$HERE"
  trusted_chain "$(cd "$HERE/../scripts" && pwd -P)"
  [ -x "$NODE" ] || die "Node executable not found: $NODE"
  "$NODE" --check "$SCRIPT_SRC" || die "watchdog script failed syntax check"
  grep -q "^User=$ACCT\$" "$HERE/$SERVICE" || die "service unit must run as User=$ACCT"
  grep -q "^Group=$ACCT\$" "$HERE/$SERVICE" || die "service unit must set Group=$ACCT"
  grep -q '^SupplementaryGroups=$' "$HERE/$SERVICE" || die "service unit must clear SupplementaryGroups"
  if grep -qE '^(DynamicUser=yes|RuntimeMaxSec=)' "$HERE/$SERVICE"; then die "service unit must not use DynamicUser=yes or RuntimeMaxSec"; fi
  if grep -q 'docker' "$HERE/$SERVICE"; then die "service unit must not reference Docker"; fi
  echo "staging directory is trusted (root-owned, not group/other writable)"
  if "$GETENT" passwd "$ACCT" >/dev/null 2>&1; then
    validate_account
    echo "account $ACCT exists and is a valid unprivileged system account"
  else
    if "$GETENT" group "$ACCT" >/dev/null 2>&1; then die "group $ACCT exists without the account; refusing to adopt it"; fi
    echo "account $ACCT will be created by --apply (system, nologin, no home, own group only)"
  fi
  echo "COMPARE these with the reviewed revision before --apply (git show <sha>:<path> | sha256sum):"
  echo "  script  $(sha "$SCRIPT_SRC")  ops/observability/scripts/health-watchdog.js"
  echo "  service $(sha "$HERE/$SERVICE")  ops/observability/watchdog/$SERVICE"
  echo "  timer   $(sha "$HERE/$TIMER")  ops/observability/watchdog/$TIMER"
  echo "PREFLIGHT OK (this does not prove the files match the reviewed revision)"
}

timer_state() { # prints "<enabled-state> <active-state>"
  local e a
  e="$("$SYSTEMCTL" is-enabled "$TIMER" 2>/dev/null || true)"
  [ -n "$e" ] || e=absent
  a="$("$SYSTEMCTL" is-active "$TIMER" 2>/dev/null || true)"
  [ -n "$a" ] || a=inactive
  echo "$e $a"
}

apply() {
  local exp_script="" exp_service="" exp_timer="" arg h
  for arg in "$@"; do
    case "$arg" in
      --sha256-script=*) exp_script="${arg#*=}" ;;
      --sha256-service=*) exp_service="${arg#*=}" ;;
      --sha256-timer=*) exp_timer="${arg#*=}" ;;
      *) die "unknown option: $arg" ;;
    esac
  done
  for h in "$exp_script" "$exp_service" "$exp_timer"; do
    [[ "$h" =~ ^[0-9a-f]{64}$ ]] || die "--apply requires --sha256-script, --sha256-service and --sha256-timer (64 hex each) from the reviewed revision"
  done
  preflight >/dev/null

  install -d -m 0755 "$OPT" "$OPT/releases" "$UNITDIR"
  install -d -m 0755 "$OPT/backup"
  WORK="$(mktemp -d "$OPT/.stage.XXXXXX")"
  # Copy first, then verify the copies against the pinned digests and install only the copies.
  cp "$SCRIPT_SRC" "$WORK/health-watchdog.js"
  cp "$HERE/$SERVICE" "$WORK/$SERVICE"
  cp "$HERE/$TIMER" "$WORK/$TIMER"
  [ "$(sha "$WORK/health-watchdog.js")" = "$exp_script" ] || die "script digest does not match the pinned value; nothing changed"
  [ "$(sha "$WORK/$SERVICE")" = "$exp_service" ] || die "service unit digest does not match the pinned value; nothing changed"
  [ "$(sha "$WORK/$TIMER")" = "$exp_timer" ] || die "timer unit digest does not match the pinned value; nothing changed"

  local rel="$OPT/releases/${exp_script:0:12}"
  if [ -f "$rel/health-watchdog.js" ] && [ "$(basename "$(readlink "$OPT/current" 2>/dev/null || true)")" = "${exp_script:0:12}" ] \
     && [ -f "$UNITDIR/$SERVICE" ] && [ "$(sha "$UNITDIR/$SERVICE")" = "$exp_service" ] \
     && [ -f "$UNITDIR/$TIMER" ] && [ "$(sha "$UNITDIR/$TIMER")" = "$exp_timer" ] \
     && [ "$(sha "$rel/health-watchdog.js")" = "$exp_script" ] \
     && ( validate_account ) >/dev/null 2>&1; then
    echo "ALREADY INSTALLED: identical release and units; rollback checkpoint left untouched"
    echo "timer state unchanged: $(timer_state)"
    return 0
  fi

  local bak
  bak="$(mktemp -d "$OPT/backup/$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
  if [ -e "$UNITDIR/$SERVICE" ]; then cp -p "$UNITDIR/$SERVICE" "$bak/$SERVICE"; fi
  if [ -e "$UNITDIR/$TIMER" ]; then cp -p "$UNITDIR/$TIMER" "$bak/$TIMER"; fi
  if [ -L "$OPT/current" ]; then readlink "$OPT/current" > "$bak/current.target"; fi
  timer_state > "$bak/timer.state"
  # Publish the checkpoint BEFORE any account or state change, so a failure in the middle of the
  # migration can always be rolled back (or retried) from this checkpoint. Invalid accounts were
  # already refused by the preflight above, before anything was published.
  basename "$bak" > "$OPT/backup/LATEST.tmp"
  mv -f "$OPT/backup/LATEST.tmp" "$OPT/backup/LATEST"
  local acct_result
  acct_result="$(ensure_account)" || exit 1
  echo "$acct_result" > "$bak/account"
  migrate_state "$bak"

  install -d -m 0755 "$rel"
  install -m 0644 "$WORK/health-watchdog.js" "$rel/health-watchdog.js"
  [ "$(sha "$rel/health-watchdog.js")" = "$exp_script" ] || die "installed script does not match the pinned digest"
  ln -sfn "$rel" "$OPT/current.new"
  mv -T "$OPT/current.new" "$OPT/current"
  install -m 0644 "$WORK/$SERVICE" "$UNITDIR/$SERVICE.new"
  mv -f "$UNITDIR/$SERVICE.new" "$UNITDIR/$SERVICE"
  install -m 0644 "$WORK/$TIMER" "$UNITDIR/$TIMER.new"
  mv -f "$UNITDIR/$TIMER.new" "$UNITDIR/$TIMER"

  "$SYSTEMCTL" daemon-reload || die "daemon-reload failed after installing; run --rollback" 2
  if command -v "$ANALYZE" >/dev/null 2>&1; then
    "$ANALYZE" verify "$UNITDIR/$SERVICE" "$UNITDIR/$TIMER" || die "systemd-analyze verify failed; run --rollback" 2
  else
    echo "WARNING: $ANALYZE not found; verify the units manually before enabling"
  fi
  if [ ! -e "$ROOT/etc/clashcookies/observability-watchdog.env" ]; then
    echo "NOTE: no /etc/clashcookies/observability-watchdog.env (notifications off until the owner creates it, root 0600)"
  fi
  echo "release=${exp_script:0:12} checkpoint=$(basename "$bak")"
  echo "timer state unchanged by apply: $(timer_state) (enable only with: systemctl enable --now $TIMER)"
  echo "APPLY OK"
}

rollback() {
  need_root
  [ -f "$OPT/backup/LATEST" ] || die "no unconsumed rollback checkpoint; use --remove to uninstall"
  local name bak prev_enabled prev_active unit want got
  name="$(cat "$OPT/backup/LATEST")"
  [[ "$name" =~ ^[0-9A-Za-z.]+$ ]] || die "invalid checkpoint name"
  bak="$OPT/backup/$name"
  [ -d "$bak" ] && [ -f "$bak/timer.state" ] || die "checkpoint is incomplete: $bak"
  read -r prev_enabled prev_active < "$bak/timer.state"

  if [ -e "$UNITDIR/$TIMER" ]; then
    "$SYSTEMCTL" disable --now "$TIMER" || die "could not stop/disable the timer; nothing was restored" 2
  fi
  for unit in "$SERVICE" "$TIMER"; do
    if [ -e "$bak/$unit" ]; then
      install -m 0644 "$bak/$unit" "$UNITDIR/$unit.new" && mv -f "$UNITDIR/$unit.new" "$UNITDIR/$unit" \
        || die "failed restoring $unit; rollback incomplete" 2
      [ "$(sha "$UNITDIR/$unit")" = "$(sha "$bak/$unit")" ] || die "restored $unit does not match the checkpoint; rollback incomplete" 2
    else
      rm -f "${UNITDIR:?}/${unit:?}" || die "failed removing $unit; rollback incomplete" 2
    fi
  done
  if [ -e "$bak/current.target" ]; then
    ln -sfn "$(cat "$bak/current.target")" "$OPT/current.new" && mv -T "$OPT/current.new" "$OPT/current" \
      || die "failed restoring the release link; rollback incomplete" 2
  else
    rm -f "${OPT:?}/current" || die "failed removing the release link; rollback incomplete" 2
  fi
  if [ "$(cat "$bak/state.layout" 2>/dev/null || true)" = dynamic ]; then restore_state_layout; fi
  "$SYSTEMCTL" daemon-reload || die "daemon-reload failed; rollback incomplete" 2

  if [ -e "$UNITDIR/$TIMER" ]; then
    case "$prev_enabled" in
      enabled | enabled-runtime)
        "$SYSTEMCTL" enable "$TIMER" || die "failed re-enabling the previously enabled timer; rollback incomplete" 2
        ;;
    esac
    if [ "$prev_active" = active ]; then
      "$SYSTEMCTL" start "$TIMER" || die "failed restarting the previously active timer; rollback incomplete" 2
    fi
  fi
  got="$(timer_state)"
  want="$prev_enabled $prev_active"
  if [ -e "$UNITDIR/$TIMER" ]; then
    [ "${got%% *}" = "$prev_enabled" ] || die "timer is '$got' but was '$want'; rollback incomplete" 2
    [ "${got##* }" = "$prev_active" ] || die "timer is '$got' but was '$want'; rollback incomplete" 2
  fi
  mv "$OPT/backup/LATEST" "$OPT/backup/LATEST.consumed-$name"
  if [ "$(cat "$bak/account" 2>/dev/null || true)" = created ]; then
    echo "NOTE: account $ACCT was created by this install and is kept (remove manually with userdel if wanted)"
  fi
  echo "timer state before the upgrade: $want; now: $got"
  echo "ROLLBACK OK"
}

remove() {
  need_root
  if [ -e "$UNITDIR/$TIMER" ]; then
    "$SYSTEMCTL" disable --now "$TIMER" || die "could not stop/disable the timer; nothing was removed" 2
  fi
  rm -f "${UNITDIR:?}/${SERVICE:?}" "${UNITDIR:?}/${TIMER:?}" || die "failed removing units" 2
  rm -rf "${OPT:?}" || die "failed removing the release directory" 2
  "$SYSTEMCTL" daemon-reload || die "daemon-reload failed after removal" 2
  echo "REMOVE OK (env file, /var/lib state and account $ACCT kept)"
}

case "${1:-}" in
  --preflight) preflight ;;
  --apply) shift; apply "$@" ;;
  --rollback) rollback ;;
  --remove) remove ;;
  *) die "usage: $0 --preflight | --apply --sha256-script=H --sha256-service=H --sha256-timer=H | --rollback | --remove" 64 ;;
esac
