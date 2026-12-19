#!/usr/bin/env bash
set -euo pipefail

scenario="TB7 guild-local wallet migration PostgreSQL scenario"
empty_url="${TB7_EMPTY_DATABASE_URL:?TB7_EMPTY_DATABASE_URL is required}"
nonempty_url="${TB7_NONEMPTY_DATABASE_URL:?TB7_NONEMPTY_DATABASE_URL is required}"
concurrent_url="${TB7_CONCURRENT_DATABASE_URL:?TB7_CONCURRENT_DATABASE_URL is required}"
rollback_url="${TB7_ROLLBACK_DATABASE_URL:?TB7_ROLLBACK_DATABASE_URL is required}"
baseline="prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql"
migration="prisma/migrations/20261218210000_tb7_guild_local_wallets/migration.sql"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
assert_empty() {
  local url="$1" objects marker
  objects="$(psql "$url" -X -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')")"
  marker="$(psql "$url" -X -v ON_ERROR_STOP=1 -Atc "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d WHERE d.datname=current_database()")"
  [[ "$objects" == "0" ]] || { echo "$scenario: database is not empty" >&2; exit 1; }
  [[ "$marker" == "clashcookies:disposable-test-database" ]] || { echo "$scenario: disposable database marker missing" >&2; exit 1; }
}

assert_empty "$empty_url"
assert_empty "$nonempty_url"
assert_empty "$concurrent_url"
assert_empty "$rollback_url"
psql "$empty_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
psql "$nonempty_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
psql "$concurrent_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
psql "$empty_url" -X -q -v ON_ERROR_STOP=1 -f "$migration"
psql "$empty_url" -X -q -v ON_ERROR_STOP=1 -f scripts/tb7-guild-wallets.postgres.sql

# A nonempty legacy wallet is a fail-closed restore sentinel; failed migration must roll back fully.
psql "$nonempty_url" -X -q -v ON_ERROR_STOP=1 -c \
  "INSERT INTO \"DuskWallet\" (\"discordUserId\", \"balance\", \"updatedAt\") VALUES ('synthetic-legacy-row', 4, CURRENT_TIMESTAMP)"
if psql "$nonempty_url" -X -q -v ON_ERROR_STOP=1 -f "$migration" > "$scratch/nonempty-migration.log" 2>&1; then
  echo "$scenario: migration unexpectedly accepted a nonempty legacy wallet table" >&2
  exit 1
fi
grep -Fq 'TB7 migration requires empty DuskWallet. Found 1 row(s)' "$scratch/nonempty-migration.log" || {
  cat "$scratch/nonempty-migration.log" >&2
  echo "$scenario: nonempty refusal did not produce the expected guard evidence" >&2
  exit 1
}
psql "$nonempty_url" -X -q -v ON_ERROR_STOP=1 -c \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='DuskWallet' AND column_name='discordUserId') THEN RAISE EXCEPTION 'legacy schema changed despite rollback'; END IF; IF (SELECT count(*) FROM \"DuskWallet\") <> 1 THEN RAISE EXCEPTION 'legacy row changed despite rollback'; END IF; END \$\$"

# Force a late DDL error after the identity tables and destructive ALTERs have run.
psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -c \
  'CREATE TABLE "tb7_rollback_conflict" (id integer); CREATE INDEX "DuskLedgerSourceEventClaim_source_beneficiary_idx" ON "tb7_rollback_conflict" (id);'
if psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -f "$migration" > "$scratch/rollback-migration.log" 2>&1; then
  echo "$scenario: injected late DDL conflict unexpectedly allowed migration" >&2
  exit 1
fi
grep -Fq 'already exists' "$scratch/rollback-migration.log" || { cat "$scratch/rollback-migration.log" >&2; exit 1; }
psql "$rollback_url" -X -q -v ON_ERROR_STOP=1 -c \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='DuskWallet' AND column_name='discordUserId') THEN RAISE EXCEPTION 'late failure did not restore legacy wallet schema'; END IF; IF to_regclass('public.\"DuskIdentity\"') IS NOT NULL THEN RAISE EXCEPTION 'late failure left identity DDL behind'; END IF; IF to_regclass('public.\"DuskLedgerEntry_wallet_source_single_key\"') IS NULL THEN RAISE EXCEPTION 'late failure did not restore dropped partial index'; END IF; END \$\$"

# Hold a real legacy INSERT open while migration requests ACCESS EXCLUSIVE. After the
# writer commits, the migration obtains its fence, sees the row and refuses atomically.
PGAPPNAME=tb7-lock-writer psql "$concurrent_url" -X -q -v ON_ERROR_STOP=1 \
  -c "BEGIN; INSERT INTO \"DuskWallet\" (\"discordUserId\", \"balance\", \"updatedAt\") VALUES ('synthetic-concurrent-row', 2, CURRENT_TIMESTAMP); SELECT pg_sleep(2); COMMIT;" \
  > "$scratch/concurrent-writer.log" 2>&1 &
writer_pid=$!
writer_ready=0
for _ in $(seq 1 60); do
  active="$(psql "$concurrent_url" -X -q -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_stat_activity WHERE application_name='tb7-lock-writer' AND state='active' AND query LIKE '%pg_sleep%'")"
  if [[ "$active" == "1" ]]; then writer_ready=1; break; fi
  sleep 0.1
done
[[ "$writer_ready" == "1" ]] || { kill "$writer_pid" 2>/dev/null || true; echo "$scenario: concurrent writer did not reach its locked sleep" >&2; exit 1; }
if psql "$concurrent_url" -X -q -v ON_ERROR_STOP=1 -f "$migration" > "$scratch/concurrent-migration.log" 2>&1; then
  wait "$writer_pid" || true
  echo "$scenario: concurrent legacy insert was not detected by the locked emptiness guard" >&2
  exit 1
fi
wait "$writer_pid"
grep -Fq 'TB7 migration requires empty DuskWallet. Found 1 row(s)' "$scratch/concurrent-migration.log" || { cat "$scratch/concurrent-migration.log" >&2; exit 1; }
psql "$concurrent_url" -X -q -v ON_ERROR_STOP=1 -c \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='DuskWallet' AND column_name='discordUserId') THEN RAISE EXCEPTION 'concurrent refusal did not roll back legacy schema'; END IF; IF (SELECT count(*) FROM \"DuskWallet\" WHERE \"discordUserId\"='synthetic-concurrent-row') <> 1 THEN RAISE EXCEPTION 'concurrent writer row was lost'; END IF; END \$\$"
echo "$scenario: actual baseline+TB7 SQL passed; two-guild isolation, global policy/source dedupe, responsible-guild composites, same-guild wallet claim/reversal guards, six trigger UPDATE/DELETE controls, valid inserts, nonempty refusal, late-DDL rollback and concurrent-write refusal verified."
