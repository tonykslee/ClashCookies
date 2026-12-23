-- One synthetic clean FWA war for the Duskit pilot dry-run, after dusk-market-test-guild-seed.sql.
-- DISPOSABLE dry-run database only. Ownership is only proven from the moment the link exists, so the war starts
-- just after the link; it becomes creditable 24 hours after it ends.
--   psql "<disposable database URL>" -v ON_ERROR_STOP=1 -v guild=<testGuildId> -f docs/runbooks/duskit-pilot-war.sql
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'dusk_dryrun'
    OR NOT EXISTS (SELECT 1 FROM "AllianceClanMembershipInterval" WHERE "id" = 'seed-membership') THEN
    RAISE EXCEPTION 'refusing: expected the seeded database named dusk_dryrun';
  END IF;
END $$;
WITH link AS (
  SELECT "createdAt" AS at FROM "PlayerLink" WHERE "playerTag" = '#PYLQ0'
), war AS (
  INSERT INTO "ClanWarHistory" ("syncNumber", "matchType", "clanTag", "opponentTag", "warStartTime", "warEndTime", "updatedAt")
  SELECT 1000, 'FWA', '#2PP0PP', '#2QQ0QQ', at + INTERVAL '1 second', at + INTERVAL '2 seconds', at FROM link
  RETURNING "warId", "warStartTime", "warEndTime"
), part AS (
  INSERT INTO "ClanWarParticipation" ("id", "guildId", "warId", "clanTag", "playerTag", "attacksUsed",
    "attacksMissed", "starsEarned", "trueStars", "missedBoth", "matchType", "warStartTime", "warEndTime", "createdAt")
  SELECT 'pilot-part', :'guild', "warId"::TEXT, '#2PP0PP', '#PYLQ0', 2, 0, 6, 6, false, 'FWA',
    "warStartTime", "warEndTime", "warEndTime" FROM war
)
INSERT INTO "WarPlanComplianceEvaluation" ("id", "guildId", "warId", "status", "matchType", "completedAt", "updatedAt")
SELECT 'pilot-eval', :'guild', "warId", 'COMPLETED', 'FWA', "warEndTime", "warEndTime" FROM war;
COMMIT;
