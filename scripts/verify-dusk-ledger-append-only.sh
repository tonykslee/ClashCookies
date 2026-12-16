#!/usr/bin/env bash
set -euo pipefail

scenario="Dusk ledger append-only PostgreSQL scenario"
test_url="${LEDGER_TEST_DATABASE_URL:?LEDGER_TEST_DATABASE_URL is required}"
control_url="${LEDGER_CONTROL_DATABASE_URL:?LEDGER_CONTROL_DATABASE_URL is required}"
sql="scripts/dusk-ledger-append-only.sql"
control_sql="scripts/dusk-ledger-append-only-control.sql"
started=$SECONDS
scratch="$(mktemp -d)"
evidence="$scratch/cases.log"
canonical="$scratch/canonical-migration.sql"
trap 'rm -rf "$scratch"' EXIT

command -v psql >/dev/null 2>&1 || { echo "$scenario: psql setup is missing" >&2; exit 1; }
node scripts/check-dusk-ledger-migration-coverage.cjs --export-canonical "$canonical"
server_version="$(psql "$test_url" -X -v ON_ERROR_STOP=1 -Atc 'SHOW server_version')"
echo "$scenario: PostgreSQL=$server_version"

assert_empty() {
  local url="$1" count
  count="$(psql "$url" -X -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f');")"
  [[ "$count" == "0" ]] || { echo "$scenario: target database is not empty (public objects=$count)" >&2; exit 1; }
}

assert_empty "$test_url"
assert_empty "$control_url"
psql "$test_url" -X -q -v ON_ERROR_STOP=1 -f "$canonical"
psql "$control_url" -X -q -v ON_ERROR_STOP=1 -f "$canonical"
if ! psql "$test_url" -X -v ON_ERROR_STOP=1 -f "$sql" >>"$evidence" 2>&1; then cat "$evidence"; exit 1; fi
if ! psql "$control_url" -X -v ON_ERROR_STOP=1 -f "$control_sql" >>"$evidence" 2>&1; then cat "$evidence"; exit 1; fi
cat "$evidence"
for case_name in insert_readback protected_update protected_delete control_update control_update_protection control_delete control_delete_protection; do
  grep -Fq "CASE $case_name=" "$evidence" || { echo "$scenario: missing executed case $case_name" >&2; exit 1; }
done
case_count="$(grep -o 'CASE [a-z_]*=' "$evidence" | wc -l | tr -d ' ')"
[[ "$case_count" == "7" ]] || { echo "$scenario: expected 7 cases, observed $case_count" >&2; exit 1; }
echo "$scenario: cases_executed=$case_count; skipped=0; seconds=$((SECONDS - started)); blocked UPDATE and DELETE asserted P0001 + exact message + unchanged data; disabled-trigger control UPDATE and DELETE each affected one row and persisted; both protection assertions rejected the controls."
