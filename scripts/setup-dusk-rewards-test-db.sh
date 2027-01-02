#!/usr/bin/env bash
# Build the migration SQL that the Dusk reward suites need into an empty, disposable, loopback database.
# Reservation and grant safeguards are triggers, CHECKs and partial indexes, which `prisma db push` omits.
set -euo pipefail

url="${1:?usage: setup-dusk-rewards-test-db.sh postgresql://user@127.0.0.1:port/database}"
[[ "$url" =~ ^postgresql://[^/?#@]+@(127\.0\.0\.1|localhost|\[::1\]):[0-9]+/[a-z0-9_]+$ ]] ||
  { echo "a loopback database URL is required" >&2; exit 1; }
root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

for migration in 20261112120000_add_dusk_wallet_ledger_foundation 20261218210000_tb7_guild_local_wallets \
  20261222000000_add_dusk_reservations_and_entitlements 20261222100000_add_transfer_swaps \
  20261225120000_snapshot_transfer_reward_terms 20261225130000_add_dusk_guild_enrollment \
  20261227040000_add_guild_shop 20270102120000_add_dusk_reward_grants; do
  psql "$url" -X -q -v ON_ERROR_STOP=1 -f "$root/prisma/migrations/$migration/migration.sql"
done
psql "$url" -X -q -v ON_ERROR_STOP=1 -c \
  'CREATE TABLE "BotSetting" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL)' \
  -c 'CREATE INDEX "BotSetting_updatedAt_idx" ON "BotSetting"("updatedAt")'
