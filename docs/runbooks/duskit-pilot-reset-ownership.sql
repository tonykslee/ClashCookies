-- Replaces the pushed ownership-history tables with the migration that also installs their triggers.
-- DISPOSABLE dry-run database only. It refuses any database that already has a linked account.
-- Run from the repository root:
--   psql "<disposable database URL>" -v ON_ERROR_STOP=1 -f docs/runbooks/duskit-pilot-reset-ownership.sql
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database() <> 'dusk_dryrun' OR EXISTS (SELECT 1 FROM "PlayerLink") THEN
    RAISE EXCEPTION 'refusing: expected an empty database named dusk_dryrun';
  END IF;
END $$;
DROP TABLE "PlayerLinkOwnershipEvent", "PlayerLinkOwnershipEpoch";
DROP TYPE "PlayerLinkOwnershipEventKind";
\ir ../../prisma/migrations/20261219000000_add_player_link_ownership_history/migration.sql
