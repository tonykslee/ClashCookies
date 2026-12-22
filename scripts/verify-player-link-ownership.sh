#!/usr/bin/env bash
# Builds PlayerLink and Dusk identity tables from the checked-in migration SQL on empty disposable
# databases, then runs the ownership-history scenario. `prisma db push` has no triggers (#2216).
set -euo pipefail

scenario="PlayerLink ownership history PostgreSQL scenario"
test_url="${PLAYER_LINK_OWNERSHIP_DATABASE_URL:?PLAYER_LINK_OWNERSHIP_DATABASE_URL is required}"
rollback_url="${PLAYER_LINK_OWNERSHIP_ROLLBACK_DATABASE_URL:?PLAYER_LINK_OWNERSHIP_ROLLBACK_DATABASE_URL is required}"
prerequisites=(
  20260224143000_add_kick_list_tables
  20260315101500_add_player_link_discord_username
  20260327110000_add_player_link_player_name
  20260401103000_add_unlinked_alerts
  20260430160000_add_playerlink_trust_state
  20261112120000_add_dusk_wallet_ledger_foundation
  20261218210000_tb7_guild_local_wallets
  20261222000000_add_dusk_reservations_and_entitlements
)
migration="prisma/migrations/20261219000000_add_player_link_ownership_history/migration.sql"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

prepare() {
  local url="$1" objects marker name
  objects="$(psql "$url" -X -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')")"
  marker="$(psql "$url" -X -v ON_ERROR_STOP=1 -Atc "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d WHERE d.datname=current_database()")"
  [[ "${objects%$'\r'}" == "0" ]] || { echo "$scenario: database is not empty" >&2; exit 1; }
  [[ "${marker%$'\r'}" == "clashcookies:disposable-test-database" ]] || { echo "$scenario: disposable database marker missing" >&2; exit 1; }
  for name in "${prerequisites[@]}"; do
    psql "$url" -X -q -v ON_ERROR_STOP=1 -f "prisma/migrations/$name/migration.sql"
  done
  # Links that exist before the history does; the scenario asserts their baseline.
  psql "$url" -X -q -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO "PlayerLink" ("playerTag", "discordUserId", "updatedAt", "linkSource", "verificationStatus",
  "verificationMethod", "verifiedAt", "verifiedByDiscordUserId") VALUES
  ('#PYLQ0', '900000000000000001', now(), 'SELF_SERVICE', 'VERIFIED', 'PLAYER_API_TOKEN', '2026-01-01', '900000000000000001'),
  ('#PYLQ2', '900000000000000001', now(), 'IMPORT_CLASHPERK', 'UNVERIFIED', 'IMPORT', NULL, NULL),
  ('#PYLQ8', NULL, now(), 'LEGACY', 'UNVERIFIED', 'LEGACY', NULL, NULL);
SQL
}

prepare "$test_url"
prepare "$rollback_url"

# A late failure must leave no history objects and no identities behind.
psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -c 'CREATE FUNCTION player_link_open_epoch(TIMESTAMP) RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$'
if psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -f "$migration" > "$scratch/rollback.log" 2>&1; then
  echo "$scenario: injected late conflict unexpectedly allowed the migration" >&2
  exit 1
fi
grep -Fq 'already exists' "$scratch/rollback.log" || { cat "$scratch/rollback.log" >&2; exit 1; }
psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -c \
  "DO \$\$ BEGIN IF to_regclass('public.\"PlayerLinkOwnershipEvent\"') IS NOT NULL THEN RAISE EXCEPTION 'history table survived rollback'; END IF; IF (SELECT count(*) FROM \"DuskIdentity\") <> 0 THEN RAISE EXCEPTION 'identities survived rollback'; END IF; END \$\$"

psql "$test_url" -X -q -v ON_ERROR_STOP=1 -f "$migration"
# Timestamps are UTC wall-clock columns, so the scenario runs where the session is not UTC.
psql "$test_url" -X -q -v ON_ERROR_STOP=1 -c \
  "DO \$\$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'America/Los_Angeles'); END \$\$"

report="$scratch/result.json"
PLAYER_LINK_OWNERSHIP_PG_TEST_URL="$test_url" CI_VITEST_EXCLUDE= \
  npx vitest run tests/playerLinkOwnership.postgres.test.ts --reporter=verbose --reporter=json --outputFile.json="$report"
node -e '
const r = require(require("path").resolve(process.argv[1]));
if (!r.success || r.numTotalTests === 0 || r.numPassedTests !== r.numTotalTests) {
  console.error(`expected every ownership case to run and pass: ${r.numPassedTests}/${r.numTotalTests}`);
  process.exit(1);
}
console.log(`PlayerLink ownership cases_executed=${r.numPassedTests}; skipped=0`);
' "$(command -v cygpath >/dev/null && cygpath -w "$report" || echo "$report")"
echo "$scenario: actual migration SQL, baseline, rollback and behavior verified."
