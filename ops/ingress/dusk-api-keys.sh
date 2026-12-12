#!/usr/bin/env bash
# Manage Dusk API service keys in the production runtime configuration file.
#
#   dusk-api-keys.sh ENV_FILE status             list key fingerprints (never key values)
#   dusk-api-keys.sh ENV_FILE generate           add one new key; print it once on stdout
#   dusk-api-keys.sh ENV_FILE revoke FINGERPRINT remove one key (add --allow-empty to remove the last)
#
# Run it as the user that owns ENV_FILE (no sudo): the immutable runtime refuses a configuration
# file that is not private (mode 0600) and owned by the deploying user. Nothing is restarted.
#
# IMPORTANT: the file is applied only by an owner-approved ACTIVATION, which starts a fresh container
# from the file as it is at that moment. The lifecycle's committed-runtime restart compares the running
# container with the current file and REFUSES an edited one. So edit the file only immediately before
# starting an approved launcher run (it does not pause before dispatch), after keeping a private backup,
# and follow the recovery rules in docs/runbooks/dusk-api-https-ingress.md. Needs only bash, openssl and
# sha256sum. Key values are handled by shell builtins and pipes only, never as arguments of
# another process (arguments are visible in the process list); the tests enforce this.
set -euo pipefail
umask 077

readonly MAX_KEYS=4 MIN_KEY_LENGTH=32

die() { echo "dusk-api-keys: $*" >&2; exit 1; }
warn_activation() { echo "dusk-api-keys: file changed. It takes effect only at the next owner-approved activation; do not run a committed-runtime restart until then." >&2; }

[ "$#" -ge 2 ] || die "usage: dusk-api-keys.sh ENV_FILE status|generate|revoke FINGERPRINT [--allow-empty]"
env_file=$1
command=$2
shift 2

[ -f "$env_file" ] && [ ! -L "$env_file" ] || die "configuration file must be an existing regular file"
[ -O "$env_file" ] || die "configuration file is not owned by the current user"
mode=$(stat -c '%a' -- "$env_file")
[ $((8#$mode & 8#077)) -eq 0 ] || die "configuration file mode is $mode; run chmod 600 first"

fingerprint() { printf '%s' "$1" | sha256sum | cut -c1-8; }

# The value of the one DUSK_API_KEYS line; empty when absent. More than one line is ambiguous.
count=$(grep -c '^DUSK_API_KEYS=' "$env_file" || true)
[ "$count" -le 1 ] || die "DUSK_API_KEYS appears $count times; fix the file by hand first"
current=$(sed -n 's/^DUSK_API_KEYS=//p' "$env_file")

keys=()
if [ -n "$current" ]; then
  IFS=',' read -r -a keys <<<"$current"
fi
# The API refuses a key under 32 characters or with anything but printable non-space characters.
problems=()
for key in "${keys[@]+"${keys[@]}"}"; do
  if [ -z "$key" ]; then problems+=("an empty entry")
  elif [ "${#key}" -lt "$MIN_KEY_LENGTH" ] || [[ ! "$key" =~ ^[\!-\~]+$ ]]; then problems+=("a malformed key (fingerprint $(fingerprint "$key"))")
  fi
done
for ((i = 0; i < ${#keys[@]}; i++)); do
  for ((j = i + 1; j < ${#keys[@]}; j++)); do
    [ "${keys[i]}" != "${keys[j]}" ] || problems+=("a duplicate key (fingerprint $(fingerprint "${keys[i]}"))")
  done
done
if [ "${#problems[@]}" -gt 0 ] && [ "$command" != status ]; then
  die "DUSK_API_KEYS has ${problems[*]}; fix the file by hand before changing keys"
fi

# Atomic write: same directory, private temporary file, other lines kept byte for byte.
write_keys() {
  local joined="" key tmp
  for key in "$@"; do joined="${joined:+$joined,}$key"; done
  tmp=$(mktemp -- "${env_file}.XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  if [ "$count" -eq 1 ]; then
    # Builtins only: the key list must never appear in another process's arguments.
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" == DUSK_API_KEYS=* ]]; then printf 'DUSK_API_KEYS=%s\n' "$joined"; else printf '%s\n' "$line"; fi
    done <"$env_file" >"$tmp"
  else
    { cat -- "$env_file"; [ -z "$(tail -c1 "$env_file")" ] || echo; printf 'DUSK_API_KEYS=%s\n' "$joined"; } >"$tmp"
  fi
  chmod 600 -- "$tmp"
  mv -f -- "$tmp" "$env_file"
  trap - EXIT
}

case "$command" in
  status)
    echo "keys: ${#keys[@]} of $MAX_KEYS allowed"
    for problem in "${problems[@]+"${problems[@]}"}"; do echo "  WARNING: $problem"; done
    for key in "${keys[@]+"${keys[@]}"}"; do
      echo "  fingerprint=$(fingerprint "$key") length=${#key}"
    done
    ;;
  generate)
    [ "${#keys[@]}" -lt "$MAX_KEYS" ] || die "already $MAX_KEYS keys; revoke one first"
    new=$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)
    [ "${#new}" -ge "$MIN_KEY_LENGTH" ] || die "key generation failed"
    write_keys "${keys[@]+"${keys[@]}"}" "$new"
    warn_activation
    echo "added key fingerprint=$(fingerprint "$new"); the value below is shown once" >&2
    printf '%s\n' "$new"
    ;;
  revoke)
    [ "$#" -ge 1 ] || die "revoke needs a fingerprint from 'status'"
    target=$1
    allow_empty=${2:-}
    [[ "$target" =~ ^[0-9a-f]{8}$ ]] || die "fingerprint must be 8 lowercase hex characters"
    kept=()
    removed=0
    for key in "${keys[@]+"${keys[@]}"}"; do
      if [ "$(fingerprint "$key")" = "$target" ]; then removed=$((removed + 1)); else kept+=("$key"); fi
    done
    [ "$removed" -eq 1 ] || die "no single key matches fingerprint $target"
    if [ "${#kept[@]}" -eq 0 ] && [ "$allow_empty" != "--allow-empty" ]; then
      die "that is the last key; the API will not start without one. Add a new key first, or pass --allow-empty"
    fi
    write_keys "${kept[@]+"${kept[@]}"}"
    warn_activation
    echo "revoked fingerprint=$target; ${#kept[@]} key(s) remain" >&2
    ;;
  *) die "unknown command: $command" ;;
esac
