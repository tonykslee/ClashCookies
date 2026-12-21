#!/usr/bin/env bash
# Builds the Dusk wallet/ledger tables and the Dusk Market purchase table from the checked-in migration SQL on
# an empty disposable database, then runs the purchase scenarios against it. `prisma db push` is not used: the
# one-held-slot partial unique index, the ledger triggers and the purchase guard exist only in migration SQL.
set -euo pipefail

scenario="Dusk Market purchase PostgreSQL scenario"
test_url="${DUSK_MARKET_DATABASE_URL:?DUSK_MARKET_DATABASE_URL is required}"
prerequisites=(
  20261112120000_add_dusk_wallet_ledger_foundation
  20261218210000_tb7_guild_local_wallets
  20261221000000_add_dusk_market_purchases
)
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

objects="$(psql "$test_url" -X -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')")"
marker="$(psql "$test_url" -X -v ON_ERROR_STOP=1 -Atc "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d WHERE d.datname=current_database()")"
[[ "${objects%$'\r'}" == "0" ]] || { echo "$scenario: database is not empty" >&2; exit 1; }
[[ "${marker%$'\r'}" == "clashcookies:disposable-test-database" ]] || { echo "$scenario: disposable database marker missing" >&2; exit 1; }
for name in "${prerequisites[@]}"; do
  psql "$test_url" -X -q -v ON_ERROR_STOP=1 -f "prisma/migrations/$name/migration.sql"
done

report="$scratch/result.json"
DUSK_MARKET_PG_TEST_URL="$test_url" CI_VITEST_EXCLUDE= \
  npx vitest run tests/duskMarket.postgres.test.ts --reporter=verbose --reporter=json --outputFile.json="$report"
node -e '
const r = require(require("path").resolve(process.argv[1]));
if (!r.success || r.numTotalTests === 0 || r.numPassedTests !== r.numTotalTests) {
  console.error(`expected every Dusk Market case to run and pass: ${r.numPassedTests}/${r.numTotalTests}`);
  process.exit(1);
}
console.log(`Dusk Market cases_executed=${r.numPassedTests}; skipped=0`);
' "$(command -v cygpath >/dev/null && cygpath -w "$report" || echo "$report")"
echo "$scenario: actual migration SQL, one-slot constraint and purchase behavior verified."
