#!/usr/bin/env bash
# Single entry point for every real-PostgreSQL scenario run by Standard CI.
#
# CC_POSTGRES_SUITES_SERVER_URL must name a disposable loopback server, without a database:
#   postgresql://user:password@127.0.0.1:5432
# CC_POSTGRES_SUITES_SERVER_ID is the identity whoever provisioned that server gave it at startup:
#   postgres -c cluster_name=cc-disposable-<32 hex digits, new for each server>
# A server that does not report exactly that name, set on its command line, or that already holds another
# database, is refused before anything is written. A loopback port alone proves nothing: it can be a tunnel.
# The server also needs shared_preload_libraries=pg_stat_statements. This script creates every database it
# uses and never drops or reuses one, so discard the server afterwards.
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

server_id="${CC_POSTGRES_SUITES_SERVER_ID:-}"
if [[ ! "$server_id" =~ ^cc-disposable-[0-9a-f]{32}$ ]]; then
  echo "CC_POSTGRES_SUITES_SERVER_ID must be cc-disposable-<32 hex digits>, set when the server was started" >&2
  exit 1
fi
# libpq variables that could send a connection somewhere other than the checked URL.
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS
# One read-only statement. Nothing is created until the server has identified itself.
identity="$(PGOPTIONS='-c default_transaction_read_only=on' psql "$server/postgres" -X -q -A -t -v ON_ERROR_STOP=1 -c \
  "SELECT current_setting('cluster_name') || '|'
     || (SELECT source FROM pg_settings WHERE name = 'cluster_name') || '|'
     || (SELECT count(*) FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres')")" || {
  echo "PostgreSQL suites: the server could not be identified; nothing was written" >&2
  exit 1
}
if [[ "${identity%$'\r'}" != "$server_id|command line|0" ]]; then
  echo "PostgreSQL suites: refusing this server: it is not the freshly provisioned disposable server named by CC_POSTGRES_SUITES_SERVER_ID; nothing was written" >&2
  exit 1
fi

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
  "tests/platformGuildAccess.postgres.test.ts|PLATFORM_GUILD_PG_TEST_URL|platform_guild_test"
  "tests/platformPolicyStore.postgres.test.ts|PLATFORM_POLICY_PG_TEST_URL|platform_policy_test"
  "tests/ownerConsole.postgres.test.ts|OWNER_CONSOLE_PG_TEST_URL|owner_console_test"
  "tests/blacklistMemberTies.postgres.test.ts|BLACKLIST_TIES_PG_TEST_URL|blacklist_ties_test"
  "tests/baseContest.postgres.test.ts|BASE_CONTEST_PG_TEST_URL|base_contest_test"
  "tests/baseContestVoting.postgres.test.ts|BASE_CONTEST_VOTING_PG_TEST_URL|base_contest_test_voting"
  "tests/baseContestLaunch.postgres.test.ts|BASE_CONTEST_LAUNCH_PG_TEST_URL|base_contest_test_launch"
  "tests/blacklistClan.postgres.test.ts|BLACKLIST_REGISTRY_PG_TEST_URL|blacklist_registry_test"
  "tests/commandPermissionGuildScope.postgres.test.ts|COMMAND_PERMISSION_SCOPE_PG_TEST_URL|command_permission_scope_test"
  "tests/duskEligibility.postgres.test.ts|DUSK_ELIGIBILITY_PG_TEST_URL|dusk_eligibility_test"
  "tests/duskEarning.postgres.test.ts|DUSK_EARNING_PG_TEST_URL|dusk_earning_test"
  "tests/duskPilot.postgres.test.ts|DUSK_PILOT_PG_TEST_URL|dusk_pilot_test"
  "tests/duskMarket.postgres.test.ts|DUSK_MARKET_PG_TEST_URL|dusk_market_test"
  "tests/duskMarketControl.postgres.test.ts|DUSK_MARKET_CONTROL_PG_TEST_URL|dusk_market_control_test"
  "tests/duskGuildEconomySetup.postgres.test.ts|DUSK_GUILD_ECONOMY_PG_TEST_URL|dusk_guild_economy_setup_test"
  "tests/duskRepWorkCrediting.postgres.test.ts|DUSK_REP_WORK_CREDITING_PG_TEST_URL|dusk_rep_work_crediting_test"
  "tests/guildClanRegistry.postgres.test.ts|GUILD_CLAN_PG_TEST_URL|guild_clan_test"
  "tests/guildSetup.postgres.test.ts|GUILD_SETUP_PG_TEST_URL|guild_setup_test"
  "tests/guildShop.postgres.test.ts|GUILD_SHOP_PG_TEST_URL|guild_shop_test"
  "tests/duskShopRewards.postgres.test.ts|DUSK_SHOP_REWARDS_PG_TEST_URL|dusk_reward_grants_test_shop"
  "tests/duskRewardGrants.postgres.test.ts|DUSK_REWARD_GRANTS_PG_TEST_URL|dusk_reward_grants_test"
  "tests/duskCleanNickname.postgres.test.ts|DUSK_CLEAN_NICKNAME_PG_TEST_URL|dusk_clean_nickname_test"
  "tests/duskSponsorship.postgres.test.ts|DUSK_SPONSORSHIP_PG_TEST_URL|dusk_sponsorship_test"
  "tests/fwaWarArchive.postgres.test.ts|FWA_WAR_ARCHIVE_PG_TEST_URL|fwa_war_archive_test"
  "tests/warIdAllocation.postgres.test.ts|WAR_ID_PG_TEST_URL|war_id_test"
  "tests/nativeHeatMapRefPopulation.postgres.test.ts|HEATMAPREF_POPULATION_PG_TEST_URL|heatmapref_regen_test_population"
  "tests/nativeHeatMapRefRegeneration.postgres.test.ts|HEATMAPREF_REGEN_PG_TEST_URL|heatmapref_regen_test_regeneration"
  "tests/playerCurrent.postgres.test.ts|PLAYER_CURRENT_PG_TEST_URL|player_current_test"
  "tests/playerLinkImport.postgres.test.ts|PLAYER_LINK_IMPORT_PG_TEST_URL|player_link_import_test"
  "tests/raidEvidence.postgres.test.ts|RAID_EVIDENCE_PG_TEST_URL|raid_evidence_test"
  "tests/trackedMessage.baseSwapConcurrency.postgres.test.ts|BASE_SWAP_TRACKED_PG_TEST_URL|base_swap_tracking_test"
  "tests/transferHub.postgres.test.ts|TRANSFER_HUB_PG_TEST_URL|transfer_hub_test"
  "tests/transferPilot.postgres.test.ts|TRANSFER_PILOT_PG_TEST_URL|transfer_pilot_test"
  "tests/transferSwap.postgres.test.ts|TRANSFER_SWAP_PG_TEST_URL|transfer_swap_test"
  "tests/warArchiveReconciliation.postgres.integration.test.ts|WAR_ARCHIVE_TEST_DATABASE_URL|war_archive_reconcile_test"
  "tests/warEventLog.endedWarRollover.postgres.integration.test.ts|WAR_ROLLOVER_TEST_DATABASE_URL|war_rollover_test"
  "tests/fwaMatchChecklistExpiredRoot.postgres.test.ts|FWA_CHECKLIST_CATCHUP_PG_TEST_URL|fwa_checklist_catchup_test"
  "tests/releaseAnnouncement.postgres.integration.test.ts|RELEASE_NOTE_PG_TEST_URL|release_note_test"
  "tests/warPlanViolationHistory.postgres.test.ts|VIOLATION_HISTORY_PG_TEST_URL|violation_history_test"
  "tests/warCompliance.postgres.test.ts|WAR_COMPLIANCE_PG_TEST_URL|war_compliance_test"
  "tests/autorole.refreshEvidence.postgres.test.ts|AUTOROLE_EVIDENCE_PG_TEST_URL|autorole_evidence_test"
  "tests/ban.evidence.postgres.test.ts|BAN_EVIDENCE_PG_TEST_URL|ban_evidence_test"
  "tests/cwlSeason.postgres.test.ts|CWL_SEASON_PG_TEST_URL|cwl_season_test"
  "tests/cwlSeasonPublish.postgres.test.ts|CWL_SEASON_PUBLISH_PG_TEST_URL|cwl_season_test_publish"
  "tests/weightLabHistory.postgres.test.ts|WEIGHT_LAB_HISTORY_PG_TEST_URL|weight_lab_history_test"
  "tests/weightLabReward.postgres.test.ts|WEIGHT_LAB_REWARD_PG_TEST_URL|weight_lab_reward_test"
  "tests/developerApi.postgres.test.ts|DEVELOPER_API_PG_TEST_URL|developer_api_test"
  "tests/layoutCollection.postgres.test.ts|LAYOUT_COLLECTION_PG_TEST_URL|layout_collection_test"
  "tests/layoutAdmin.postgres.test.ts|LAYOUT_ADMIN_PG_TEST_URL|layout_admin_test"
  "tests/rosterGuildScope.postgres.test.ts|ROSTER_SCOPE_PG_TEST_URL|roster_scope_test"
)
files=()
opt_ins=()
for suite in "${suites[@]}"; do
  IFS='|' read -r file variable database <<<"$suite"
  if [[ "$database" == dusk_reward_grants_test* || "$database" == "dusk_sponsorship_test" || "$database" == "dusk_clean_nickname_test" ]]; then
    create_database "$database"
    bash scripts/setup-dusk-rewards-test-db.sh "$server/$database"
    sql "COMMENT ON DATABASE $database IS '$marker'"
  elif [[ "$database" == "dusk_market_test" || "$database" == "dusk_market_control_test" || "$database" == "guild_shop_test" ]]; then
    # Reservation safeguards are triggers, CHECKs and partial indexes, so this database is built from migration SQL.
    create_database "$database"
    for migration in 20261112120000_add_dusk_wallet_ledger_foundation 20261218210000_tb7_guild_local_wallets \
      20261222000000_add_dusk_reservations_and_entitlements; do
      psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -f "prisma/migrations/$migration/migration.sql"
    done
    if [[ "$database" == "dusk_market_test" || "$database" == "dusk_market_control_test" ]]; then
      # These command-path suites run the current /duskit entry, including guild enrollment.
      for migration in 20261222100000_add_transfer_swaps 20261225120000_snapshot_transfer_reward_terms \
        20261225130000_add_dusk_guild_enrollment; do
        psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -f "prisma/migrations/$migration/migration.sql"
      done
    fi
    # The shop tables and their reward columns are read by the same command paths.
    for migration in 20261227040000_add_guild_shop 20270102120000_add_dusk_reward_grants; do
      psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -f "prisma/migrations/$migration/migration.sql"
    done
    if [[ "$database" == "dusk_market_test" || "$database" == "dusk_market_control_test" || "$database" == "guild_shop_test" ]]; then
      psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -c \
        'CREATE TABLE "BotSetting" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL)'
      psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -c \
        'CREATE INDEX "BotSetting_updatedAt_idx" ON "BotSetting"("updatedAt")'
    fi
    sql "COMMENT ON DATABASE $database IS '$marker'"
  elif [[ "$database" == "release_note_test" ]]; then
    create_database "$database"
    psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -f prisma/migrations/20261222200000_release_announcement_pipeline/migration.sql
    psql "$server/$database" -X -q -v ON_ERROR_STOP=1 -f prisma/migrations/20261228030000_release_note_verified_activation_intake/migration.sql
    sql "COMMENT ON DATABASE $database IS '$marker'"
  else
    create_suite_database "$database"
  fi
  files+=("$file")
  opt_ins+=("$variable=$server/$database")
done
# The blacklist fence compares UTC wall-clock columns, so it runs where the session is not UTC.
sql "ALTER DATABASE blacklist_registry_test SET timezone TO '$blacklist_timezone'"
# Archive history stores UTC wall-clock values; pagination must not skip ties in a non-UTC session.
sql "ALTER DATABASE fwa_war_archive_test SET timezone TO 'America/Los_Angeles'"

echo "::group::PostgreSQL suites"
env "${opt_ins[@]}" CC_ENABLE_WAR_ARCHIVE_POSTGRES=1 BLACKLIST_REGISTRY_EXPECTED_TIMEZONE="$blacklist_timezone" \
  CI_VITEST_EXCLUDE= npx vitest run "${files[@]}" --reporter=verbose --reporter=json --outputFile.json="$scratch/suites.json"
echo "::endgroup::"
node scripts/check-postgres-suite-results.cjs suites "$scratch/suites.json" "${files[@]}"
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

tb7_started=$SECONDS
create_database tb7_guild_wallets_empty
create_database tb7_guild_wallets_nonempty
create_database tb7_guild_wallets_concurrent
create_database tb7_guild_wallets_rollback
sql "COMMENT ON DATABASE tb7_guild_wallets_empty IS '$marker'"
sql "COMMENT ON DATABASE tb7_guild_wallets_nonempty IS '$marker'"
sql "COMMENT ON DATABASE tb7_guild_wallets_concurrent IS '$marker'"
sql "COMMENT ON DATABASE tb7_guild_wallets_rollback IS '$marker'"
TB7_EMPTY_DATABASE_URL="$server/tb7_guild_wallets_empty" TB7_NONEMPTY_DATABASE_URL="$server/tb7_guild_wallets_nonempty" \
  TB7_CONCURRENT_DATABASE_URL="$server/tb7_guild_wallets_concurrent" TB7_ROLLBACK_DATABASE_URL="$server/tb7_guild_wallets_rollback" \
  bash scripts/verify-tb7-guild-wallets.sh

link_ownership_started=$SECONDS
create_database player_link_ownership_test
create_database player_link_ownership_test_rollback
sql "COMMENT ON DATABASE player_link_ownership_test IS '$marker'"
sql "COMMENT ON DATABASE player_link_ownership_test_rollback IS '$marker'"
PLAYER_LINK_OWNERSHIP_DATABASE_URL="$server/player_link_ownership_test" \
  PLAYER_LINK_OWNERSHIP_ROLLBACK_DATABASE_URL="$server/player_link_ownership_test_rollback" \
  bash scripts/verify-player-link-ownership.sh
echo "PlayerLink ownership scenario: $((SECONDS - link_ownership_started))s"

echo "PostgreSQL scenarios passed: suites_with_setup=${suites_seconds}s; row_lock_control=${control_seconds}s; ledger=$((SECONDS - ledger_started))s; tb7=$((SECONDS - tb7_started))s; total=$((SECONDS - started))s"
