#!/usr/bin/env bash
# Single entry point for every real-PostgreSQL scenario run by Standard CI.
#
# CC_POSTGRES_SUITES_SERVER_URL must name a disposable loopback server, without a database:
#   postgresql://user:password@127.0.0.1:5432
# The server needs shared_preload_libraries=pg_stat_statements. This script creates every database it uses
# and fails if one already exists. It never drops or reuses a database, so discard the server afterwards.
#
# The suite schema comes from `prisma db push`, which is not migration-equivalent (#2216): it has none of
# the triggers or partial indexes that exist only in migration SQL. The ledger scenario is separate and
# applies its canonical migration to empty databases.
set -euo pipefail

server="${CC_POSTGRES_SUITES_SERVER_URL:?CC_POSTGRES_SUITES_SERVER_URL is required}"
if [[ ! "$server" =~ ^postgresql://[^/?#@]+@(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$ ]]; then
  echo "CC_POSTGRES_SUITES_SERVER_URL must be a loopback postgresql://user@host:port without a database" >&2
  exit 1
fi
for tool in psql createdb node npx; do
  command -v "$tool" >/dev/null || { echo "PostgreSQL suites: $tool is missing" >&2; exit 1; }
done

marker="clashcookies:disposable-test-database"
blacklist_timezone="America/Los_Angeles"
schema_template="suite_schema_template"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
started=$SECONDS

sql() { psql "$server/postgres" -X -q -v ON_ERROR_STOP=1 -c "$1"; }
create_database() { createdb --maintenance-db="$server/postgres" "$@"; }
# A copy of the pushed schema, marked as disposable. Database comments are not copied from a template.
create_suite_database() {
  create_database --template="$schema_template" "$1"
  sql "COMMENT ON DATABASE $1 IS '$marker'"
}

create_database "$schema_template"
DATABASE_URL="$server/$schema_template" npx prisma db push --skip-generate

# suite file | opt-in variable | database
suites=(
  "tests/autorole.memberState.postgres.test.ts|AUTOROLE_PG_TEST_URL|autorole_replay"
  "tests/blacklistClan.postgres.test.ts|BLACKLIST_REGISTRY_PG_TEST_URL|blacklist_registry_test"
  "tests/nativeHeatMapRefPopulation.postgres.test.ts|HEATMAPREF_POPULATION_PG_TEST_URL|heatmapref_regen_test_population"
  "tests/nativeHeatMapRefRegeneration.postgres.test.ts|HEATMAPREF_REGEN_PG_TEST_URL|heatmapref_regen_test_regeneration"
  "tests/playerCurrent.postgres.test.ts|PLAYER_CURRENT_PG_TEST_URL|player_current_test"
  "tests/warArchiveReconciliation.postgres.integration.test.ts|WAR_ARCHIVE_TEST_DATABASE_URL|war_archive_reconcile_test"
)
files=()
opt_ins=()
for suite in "${suites[@]}"; do
  IFS='|' read -r file variable database <<<"$suite"
  create_suite_database "$database"
  files+=("$file")
  opt_ins+=("$variable=$server/$database")
done
# The blacklist fence compares UTC wall-clock columns, so it runs where the session is not UTC.
sql "ALTER DATABASE blacklist_registry_test SET timezone TO '$blacklist_timezone'"

echo "::group::PostgreSQL suites"
env "${opt_ins[@]}" CC_ENABLE_WAR_ARCHIVE_POSTGRES=1 BLACKLIST_REGISTRY_EXPECTED_TIMEZONE="$blacklist_timezone" \
  CI_VITEST_EXCLUDE= npx vitest run "${files[@]}" --reporter=verbose --reporter=json --outputFile.json="$scratch/suites.json"
echo "::endgroup::"
node scripts/check-postgres-suite-results.cjs suites "$scratch/suites.json"
suites_seconds=$((SECONDS - started))

# Negative control: with the blacklist row lock removed at load time, the two concurrency cases must fail.
control_started=$SECONDS
control_database="blacklist_registry_test_control"
create_suite_database "$control_database"
sql "ALTER DATABASE $control_database SET timezone TO '$blacklist_timezone'"
control_status=0
echo "::group::Row-lock negative control (failures are expected here)"
env BLACKLIST_REGISTRY_PG_TEST_URL="$server/$control_database" \
  BLACKLIST_REGISTRY_EXPECTED_TIMEZONE="$blacklist_timezone" CI_VITEST_EXCLUDE= \
  npx vitest run tests/blacklistClan.postgres.test.ts --config scripts/vitest.row-lock-control.config.ts --root . \
  --reporter=verbose --reporter=json --outputFile.json="$scratch/control.json" || control_status=$?
echo "::endgroup::"
[[ "$control_status" != 0 ]] || { echo "Row-lock negative control: the suite passed without the row lock" >&2; exit 1; }
node scripts/check-postgres-suite-results.cjs row-lock-control "$scratch/control.json"
control_seconds=$((SECONDS - control_started))

# The ledger scenario requires two empty databases.
ledger_started=$SECONDS
create_database ledger_protected
create_database ledger_control
LEDGER_TEST_DATABASE_URL="$server/ledger_protected" LEDGER_CONTROL_DATABASE_URL="$server/ledger_control" \
  bash scripts/verify-dusk-ledger-append-only.sh

echo "PostgreSQL scenarios passed: suites_with_setup=${suites_seconds}s; row_lock_control=${control_seconds}s; ledger=$((SECONDS - ledger_started))s; total=$((SECONDS - started))s"
