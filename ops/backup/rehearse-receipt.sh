#!/usr/bin/env bash
# Only on a newly provisioned standard GitHub VM. No production inputs.
set -Eeuo pipefail
phase=runner-guard
begin() { phase=$1; printf 'Rehearsal phase: %s\n' "$phase"; }
on_error() {
  printf 'Rehearsal failed: phase=%s line=%s status=%s\n' "$phase" "$1" "$2" >&2
}
trap 'on_error "$LINENO" "$?"' ERR
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_REF:-}" = refs/heads/rehearsal/run-backup-receipt-8e468bc2
test "${GITHUB_RUN_ATTEMPT:-}" = 1
test "$(id -u)" = 0
test "$(ps -p 1 -o comm=)" = systemd
test -d /run/systemd/system
grep -qw memory /sys/fs/cgroup/cgroup.controllers
reject() { if "$@"; then echo "Unexpected success in rejection check: $1" >&2; return 1; fi; }
release="$(realpath "$1")"; node="$(realpath "$2")"
test "$(git -c safe.directory="$release" -C "$release" rev-parse HEAD)" = 8e468bc2a35ffe501365bdf9081e72db0cae5f84
test "$("$node" -p 'process.versions.node.split(".")[0]')" = 24
unit=clashcookies-backup.service; unit_path="/etc/systemd/system/$unit"
rule=/etc/sudoers.d/clashcookies-backup-deploy
config=/etc/clashcookies; staging=/var/lib/clashcookies-backup
receipt_dir=/var/lib/clashcookies-backup-receipts; receipt="$receipt_dir/deploy-success.json"
fixture="$staging/fixture-store"; lock=/home/tilo/apps/clashcookies-prod-deploy.lock.flock
install_dir=/opt/clashcookies; node_dir=/opt/clashcookies-node24
shim=/opt/backup-rehearsal/bin; pg=/usr/lib/postgresql/17/bin
begin fixture-collision-check
for path in "$unit_path" "$rule" "$config" "$staging" "$receipt_dir" /home/tilo "$install_dir" "$node_dir" /opt/backup-rehearsal; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    printf 'Rehearsal fixture path already exists: %s\n' "$path" >&2
    exit 1
  fi
done
for account in tilo clashcookies-backup; do reject getent passwd "$account"; done
reject getent group clashcookies-backup-read
work="$(mktemp -d /var/tmp/backup-receipt-rehearsal.XXXXXX)"; chmod 0755 "$work"
db="$work/pg"; unit_owned=0; swap_on=0; fw4=0; fw6=0
cleanup() {
  if [ "$unit_owned" = 1 ]; then
    systemctl stop "$unit" || :
    rm -f -- "$unit_path" "$rule"
    systemctl daemon-reload || :
  fi
  if [ "$fw4" = 1 ]; then iptables -w -D OUTPUT -m owner --uid-owner "$backup_uid" ! -o lo -j REJECT || :; fi
  if [ "$fw6" = 1 ]; then ip6tables -w -D OUTPUT -m owner --uid-owner "$backup_uid" ! -o lo -j REJECT || :; fi
  if [ -f "$db/postmaster.pid" ]; then runuser -u postgres -- "$pg/pg_ctl" -D "$db" -m fast -w stop || :; fi
  if [ "$swap_on" = 1 ]; then swapoff "$work/swap" || :; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
begin synthetic-host-setup
if [ "$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)" -lt 65536 ]; then
  dd if=/dev/zero of="$work/swap" bs=1M count=128 status=none; chmod 0600 "$work/swap"
  mkswap "$work/swap" >/dev/null; swapon "$work/swap"; swap_on=1
fi
test "$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)" -ge 65536
useradd -m -s /bin/bash tilo
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin clashcookies-backup
groupadd --system clashcookies-backup-read; usermod -aG clashcookies-backup-read tilo
backup_uid="$(id -u clashcookies-backup)"
iptables -w -I OUTPUT 1 -m owner --uid-owner "$backup_uid" ! -o lo -j REJECT; fw4=1
ip6tables -w -I OUTPUT 1 -m owner --uid-owner "$backup_uid" ! -o lo -j REJECT; fw6=1
install -d -m 0700 -o tilo -g tilo "$(dirname "$lock")"
install -m 0600 -o tilo -g tilo /dev/null "$lock"
install -d -m 0700 -o clashcookies-backup -g clashcookies-backup "$staging" "$fixture"
install -d -m 2750 -o clashcookies-backup -g clashcookies-backup-read "$receipt_dir"
# Pin the documented mode literally; do not rely on install's handling of
# special bits or a distribution-specific umask. No broader access is allowed.
chmod 2750 "$receipt_dir"
install -d -m 0755 "$config" "$install_dir/dist/scripts" "$install_dir/dist/backup" "$node_dir/bin" "$shim"
install -m 0755 "$node" "$node_dir/bin/node"
for f in scripts/backup.js backup/BackupService.js; do
  install -m 0644 "$release/dist/$f" "$install_dir/dist/$f"
  cmp "$release/dist/$f" "$install_dir/dist/$f"
done
test "$(sha256sum "$release/ops/backup/systemd/$unit" | cut -d' ' -f1)" = 9ad57e2da470ea14e96e744e35f4dfc7aabc9000e122ada9a13a95e5a285b3c0
unit_owned=1
install -m 0644 "$release/ops/backup/systemd/$unit" "$unit_path"
install -m 0440 "$release/ops/backup/clashcookies-backup-deploy.sudoers" "$rule"
visudo -cf "$rule" >/dev/null
sudo -l -U tilo | grep -F -- "/usr/bin/systemctl start $unit"
reject runuser -u tilo -- sudo -n -l /usr/bin/systemctl stop "$unit"
begin synthetic-postgres
install -d -o postgres -g postgres -m 0700 "$db"
runuser -u postgres -- "$pg/initdb" -D "$db" -U fixture_owner -A trust --locale=C --encoding=UTF8 >/dev/null
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
runuser -u postgres -- "$pg/pg_ctl" -D "$db" -l "$db/start.log" -o "-h 127.0.0.1 -p $port -c unix_socket_directories= -c cluster_name=cc-receipt-fixture" -w -t 15 start >/dev/null
conn=(-XAtw -h 127.0.0.1 -p "$port" -U fixture_owner -d postgres -v ON_ERROR_STOP=1)
test "$("$pg/psql" "${conn[@]}" -c 'SHOW cluster_name')" = cc-receipt-fixture
"$pg/psql" "${conn[@]}" -q <<'SQL'
CREATE ROLE fixture_reader LOGIN;
CREATE TABLE fixture_payload (id int);
INSERT INTO fixture_payload VALUES (42);
GRANT CONNECT ON DATABASE postgres TO fixture_reader;
GRANT USAGE ON SCHEMA public TO fixture_reader;
GRANT SELECT ON TABLE fixture_payload TO fixture_reader;
SQL
cat >"$config/pg_service.conf" <<CFG
[clashcookies_backup]
host=127.0.0.1
port=$port
dbname=postgres
user=fixture_reader
CFG
chmod 0644 "$config/pg_service.conf"
install -m 0600 -o clashcookies-backup -g clashcookies-backup /dev/null "$config/.pgpass"
age-keygen -o "$work/one.key" 2>/dev/null; age-keygen -o "$work/two.key" 2>/dev/null
install -m 0600 /dev/null "$config/backup.env"
cat >"$config/backup.env" <<CFG
PATH=$shim:/usr/sbin:/usr/bin:/sbin:/bin
BACKUP_DATABASE_SERVICE=clashcookies_backup
BACKUP_PG_DUMP_PATH=$pg/pg_dump
BACKUP_PSQL_PATH=$pg/psql
BACKUP_PG_SERVICEFILE=$config/pg_service.conf
BACKUP_PGPASSFILE=$config/.pgpass
BACKUP_STAGING_DIR=$staging
BACKUP_DEPLOYMENT_LOCK_FILE=$lock
BACKUP_DEPLOYMENT_LOCK_OWNER_UID=$(id -u tilo)
BACKUP_RUNNER_SHA256=$(sha256sum "$install_dir/dist/scripts/backup.js" | cut -d' ' -f1)
BACKUP_SERVICE_SHA256=$(sha256sum "$install_dir/dist/backup/BackupService.js" | cut -d' ' -f1)
BACKUP_B2_BUCKET=synthetic-only
BACKUP_B2_ENDPOINT=http://127.0.0.1:9
BACKUP_B2_PREFIX=clashcookies-prod
AWS_ACCESS_KEY_ID=synthetic-only
AWS_SECRET_ACCESS_KEY=synthetic-only
AWS_DEFAULT_REGION=us-west-004
BACKUP_AGE_RECIPIENT_PRIMARY=$(age-keygen -y "$work/one.key")
BACKUP_AGE_RECIPIENT_EMERGENCY=$(age-keygen -y "$work/two.key")
BACKUP_MAX_ATTEMPTS=1
BACKUP_EXECUTION_ATTEMPTS=1
CFG
cat >"$shim/aws" <<'MOCK'
#!/usr/bin/python3
import hashlib, json, pathlib, sys, time
args = sys.argv[1:]
assert args[0] == "s3api"
def val(flag):
    assert args.count(flag) == 1
    return args[args.index(flag) + 1]
assert val("--bucket") == "synthetic-only" and val("--endpoint-url") == "http://127.0.0.1:9"
key = val("--key")
assert key.startswith("clashcookies-prod/")
store = pathlib.Path("/var/lib/clashcookies-backup/fixture-store")
obj = store / hashlib.sha256(key.encode()).hexdigest()
op = args[1]
if op == "put-object":
    data = pathlib.Path(val("--body")).read_bytes()
    tags = dict(x.split("=", 1) for x in val("--metadata").split(","))
    assert hashlib.sha256(data).hexdigest() == tags["sha256"] and val("--object-lock-mode") == "GOVERNANCE"
    obj.write_text(json.dumps({"head": {"ContentLength": len(data), "Metadata": tags},
        "retention": {"Mode": "GOVERNANCE", "RetainUntilDate": val("--object-lock-retain-until-date")}}))
    print("{}")
elif op in {"head-object", "get-object-retention"}:
    if not obj.is_file():
        sys.stderr.write("NoSuchKey\n")
        sys.exit(1)
    entry = json.loads(obj.read_text())
    if op == "head-object":
        if (store / "hold").exists():
            (store / "at-head").touch()
            deadline = time.monotonic() + 30
            while (store / "hold").exists() and time.monotonic() < deadline:
                time.sleep(.05)
            assert not (store / "hold").exists()
        if (store / "bad-head").exists():
            entry["head"]["Metadata"]["sha256"] = "0" * 64
        print(json.dumps(entry["head"]))
    else:
        print(json.dumps({"Retention": entry["retention"]}))
else:
    raise AssertionError("unexpected synthetic AWS operation")
MOCK
chmod 0755 "$shim/aws"
begin exact-unit-static-verify
systemd-analyze verify "$unit_path"
begin manager-reload
systemctl daemon-reload
begin manager-readback
expect_property() {
  local actual
  actual="$(systemctl show -p "$1" --value "$unit")"
  printf 'Manager property: %s=%s (expected %s)\n' "$1" "$actual" "$2"
  test "$actual" = "$2"
}
expect_property FragmentPath "$unit_path"
# systemd exports the enum as "yes" even when the unit spells it "true".
expect_property ProtectHome yes
start() { runuser -u tilo -- sudo -n /usr/bin/systemctl start "$unit"; }
hold() {
  rm -f "$fixture/at-head"
  touch "$fixture/hold"
  start &
  starter=$!
  for ((i=0;i<150;i++)); do [ ! -e "$fixture/at-head" ] || return 0; sleep .1; done
  echo 'The service did not reach synthetic object verification within 15s.' >&2
  systemctl show -p ActiveState -p SubState -p Result -p MainPID -p ExecMainStatus "$unit" >&2 || :
  journalctl --no-pager -u "$unit" -n 20 >&2 || :
  return 1
}
digest() { sha256sum "$receipt" | cut -d' ' -f1; }
finish() {
  rm "$fixture/hold"
  wait "$starter"
  test "$(systemctl show -p Result --value "$unit")" = success
  test "$(systemctl show -p MainPID --value "$unit")" = 0
  runuser -u tilo -- flock -xn "$lock" /bin/true
  test "$(stat -c '%U %G %a' "$receipt")" = 'clashcookies-backup clashcookies-backup-read 640'
}
begin first-live-start
hold
begin first-start-fd-and-lock
test ! -e "$receipt"
pid="$(systemctl show -p MainPID --value "$unit")"
first_invocation="$(systemctl show -p InvocationID --value "$unit")"
[[ "$first_invocation" =~ ^[a-f0-9]{32}$ ]]
test "$(awk '/^Uid:/ {print $2}' "/proc/$pid/status")" = "$backup_uid"
test "$(readlink "/proc/$pid/fd/3")" = "$lock"
grep -zFxq 'LISTEN_FDNAMES=fb027-deploy-lock' "/proc/$pid/environ"
python3 -c 'import re,sys; f=open(sys.argv[1]).read(); assert (int(re.search(r"^flags:\s*([0-7]+)",f,re.M)[1],8)&3)==0' "/proc/$pid/fdinfo/3"
blocked=0
runuser -u tilo -- flock -xn -E 42 "$lock" /bin/true || blocked=$?
test "$blocked" = 42
begin first-receipt-acl
finish
namei -l "$receipt"
runuser -u tilo -- id
test "$(stat -c '%U %G %a' "$receipt_dir")" = 'clashcookies-backup clashcookies-backup-read 2750'
receipt_reader_gid="$(getent group clashcookies-backup-read | cut -d: -f3)"
test -n "$receipt_reader_gid"
# Verify kernel access as a fresh deploy-account process, not a shell test or
# a root proxy. Check explicit group membership and never print receipt bytes.
reader_digest="$(runuser -u tilo -- python3 - "$receipt" "$receipt_reader_gid" <<'PYCODE'
import errno, hashlib, os, sys
path, group = sys.argv[1:]
assert os.geteuid() != 0 and os.geteuid() == os.getuid(), "wrong receipt reader identity"
assert int(group) in os.getgroups(), "receipt reader is missing the supplementary group"
with open(path, "rb") as receipt:
    data = receipt.read(4097)
assert 0 < len(data) <= 4096, "incorrect receipt length"
try:
    fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW)
except OSError as error:
    assert error.errno in {errno.EPERM, errno.EACCES}, "unexpected receipt write failure"
else:
    os.close(fd)
    raise AssertionError("receipt reader can open receipt for writing")
print(hashlib.sha256(data).hexdigest())
PYCODE
)"
test "$reader_digest" = "$(digest)"
reject runuser -u tilo -- touch "$receipt_dir/tilo-write-must-fail"
original="$(digest)"
cp "$receipt" "$work/prior.json"
begin second-live-start
hold
test "$(digest)" = "$original"
second_invocation="$(systemctl show -p InvocationID --value "$unit")"
[[ "$second_invocation" =~ ^[a-f0-9]{32}$ ]]
finish
begin receipt-identity-and-object-evidence
observation="$("$pg/psql" "${conn[@]}" -c "SELECT json_build_object('database',current_database(),'schema',current_schema(),'server_address',inet_server_addr()::text,'server_port',inet_server_port(),'server_version',current_setting('server_version_num'))::text")"
python3 - "$release" "$work/prior.json" "$receipt" "$fixture" "$first_invocation" "$second_invocation" "$observation" <<'PY'
import hashlib, json, pathlib, sys
release, old, new, fixture, first, second, observation = sys.argv[1:]
sys.dont_write_bytecode = True
sys.path.insert(0, release + "/scripts")
from migration_compatibility import database_observation_identity
def read(path):
    data = pathlib.Path(path).read_bytes()
    assert 0 < len(data) <= 4096
    return json.loads(data)
prior, receipt = read(old), read(new)
assert receipt["contract"] == "clashcookies.backup-success-receipt" and receipt["version"] == 1
assert prior["invocationId"] == first and receipt["invocationId"] == second and second != first
assert receipt["receiptId"] != prior["receiptId"] and receipt["backupId"] != prior["backupId"]
assert receipt["createdAt"] >= prior["completedAt"] and receipt["completedAt"] > prior["completedAt"]
identity = database_observation_identity(json.loads(observation))
assert receipt["databaseIdentitySha256"] == prior["databaseIdentitySha256"] == identity
assert sum(x["retentionClass"] == "daily" for x in receipt["objects"]) == 1
for item in receipt["objects"]:
    key = hashlib.sha256(item["key"].encode()).hexdigest()
    record = read(pathlib.Path(fixture) / key)
    assert record["head"]["ContentLength"] == receipt["bytes"] == item["bytes"]
    assert record["head"]["Metadata"]["sha256"] == receipt["sha256"] == item["sha256"]
    assert record["head"]["Metadata"]["databaseidentity"] == identity
    assert record["retention"]["Mode"] == "GOVERNANCE"
PY
echo 'PASS: real systemd fd/lock, ACL and receipt replacement with synthetic objects'
original="$(digest)"
begin reject-bad-object-checksum
touch "$fixture/bad-head"
reject start
test "$(digest)" = "$original"
rm "$fixture/bad-head"
begin reject-stopped-backup
hold
test "$(digest)" = "$original"
systemctl stop "$unit"
wait "$starter" || :
rm "$fixture/hold"
test "$(digest)" = "$original"
test "$(systemctl show -p MainPID --value "$unit")" = 0
runuser -u tilo -- flock -xn "$lock" /bin/true
begin reject-held-deployment-lock
objects_before="$(find "$fixture" -maxdepth 1 -type f | wc -l)"
exec 8<>"$lock"
flock -xn 8
reject start
flock -u 8
exec 8>&-
test "$(digest)" = "$original"
test "$(find "$fixture" -maxdepth 1 -type f | wc -l)" = "$objects_before"
test -z "$(find "$receipt_dir" -type f ! -name deploy-success.json -print -quit)"
test -z "$(find "$staging" -mindepth 1 -maxdepth 1 ! -name fixture-store -print -quit)"
echo 'PASS: synthetic verification failure, pre-publication stop and exclusive lock preserved the receipt'
