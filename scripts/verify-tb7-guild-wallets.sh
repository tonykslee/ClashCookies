#!/usr/bin/env bash
set -euo pipefail

scenario="TB7 guild-local wallet migration PostgreSQL scenario"
empty_url="${TB7_EMPTY_DATABASE_URL:?TB7_EMPTY_DATABASE_URL is required}"
nonempty_url="${TB7_NONEMPTY_DATABASE_URL:?TB7_NONEMPTY_DATABASE_URL is required}"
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
psql "$empty_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
psql "$nonempty_url" -X -q -v ON_ERROR_STOP=1 -f "$baseline"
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
echo "$scenario: actual baseline+TB7 SQL passed; two-guild isolation, global policy/source keys, responsible-guild composites, six trigger UPDATE/DELETE controls, valid inserts, and nonempty refusal+rollback verified."
