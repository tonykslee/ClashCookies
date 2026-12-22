-- Synthetic Dusk Market eligibility evidence for ONE test member in a DISPOSABLE database.
-- Never run this against production or any database holding real data. Every tag is invented.
--
--   psql "<disposable database URL>" -v ON_ERROR_STOP=1 -v guild=<testGuildId> -v member=<testMemberDiscordId> \
--     -f docs/runbooks/dusk-market-test-guild-seed.sql
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('seed.guild', :'guild', true), set_config('seed.member', :'member', true);

DO $$
DECLARE
  guild TEXT := current_setting('seed.guild');
  member TEXT := current_setting('seed.member');
  now_utc TIMESTAMP(3) := (clock_timestamp() AT TIME ZONE 'UTC')::TIMESTAMP(3);
  war_end TIMESTAMP(3);
  war_start TIMESTAMP(3);
  war INT;
  step INT;
  month_start DATE;
BEGIN
  IF EXISTS (SELECT 1 FROM "ClanWarHistory") OR EXISTS (SELECT 1 FROM "PlayerLink") THEN
    RAISE EXCEPTION 'refusing to seed: this database already holds war or link data';
  END IF;

  INSERT INTO "TrackedClan" ("tag") VALUES ('#2PP0PP');

  -- The ownership trigger records the history event from this link.
  INSERT INTO "PlayerLink" ("playerTag", "discordUserId", "verificationStatus", "verificationMethod",
    "verifiedAt", "verifiedByDiscordUserId", "createdAt", "updatedAt")
  VALUES ('#PYLQ0', member, 'VERIFIED', 'PLAYER_API_TOKEN', now_utc, member, now_utc, now_utc);

  INSERT INTO "AllianceClanMembershipInterval" ("id", "guildId", "playerTag", "clanTag",
    "firstObservedAt", "lastObservedAt", "createdAt", "updatedAt")
  VALUES ('seed-membership', guild, '#PYLQ0', '#2PP0PP', now_utc - INTERVAL '90 days', now_utc, now_utc, now_utc);

  -- Syncs every three days from 36 days ago; each older than two days has a finished, clean FWA war.
  FOR step IN 0..12 LOOP
    war_start := now_utc - make_interval(days => 36 - 3 * step) + INTERVAL '1 day';
    war_end := war_start + INTERVAL '1 day';
    INSERT INTO "SyncCycle" ("id", "guildId", "syncNumber", "syncTime", "resolvedAt", "resolutionSource", "updatedAt")
    VALUES ('seed-sync-' || step, guild, 900 + step, war_start - INTERVAL '1 day', now_utc, 'ENDED_WAR_CANONICAL', now_utc);
    CONTINUE WHEN war_end > now_utc;

    INSERT INTO "ClanWarHistory" ("syncNumber", "matchType", "clanTag", "opponentTag", "warStartTime", "warEndTime", "updatedAt")
    VALUES (900 + step, 'FWA', '#2PP0PP', '#2QQ0QQ', war_start, war_end, now_utc)
    RETURNING "warId" INTO war;

    INSERT INTO "ClanWarParticipation" ("id", "guildId", "warId", "clanTag", "playerTag", "attacksUsed",
      "attacksMissed", "starsEarned", "trueStars", "missedBoth", "matchType", "warStartTime", "warEndTime", "createdAt")
    VALUES ('seed-part-' || war, guild, war::TEXT, '#2PP0PP', '#PYLQ0', 2, 0, 6, 6, false, 'FWA',
      war_start, war_end, now_utc);

    INSERT INTO "WarLookup" ("warId", "clanTag", "opponentTag", "startTime", "endTime", "payload")
    VALUES (war::TEXT, '#2PP0PP', '#2QQ0QQ', war_start, war_end, jsonb_build_object(
      'warMeta', jsonb_build_object('warId', war::TEXT, 'clanTag', '#2PP0PP', 'opponentTag', '#2QQ0QQ',
        'startTime', to_char(war_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'state', 'warEnded', 'synced', true,
        'teamSize', 1, 'teamSizeSource', 'war_event_snapshot'),
      'clan', jsonb_build_object('members', jsonb_build_array(jsonb_build_object('tag', '#PYLQ0'))),
      'compliance', jsonb_build_object('canonical', jsonb_build_object(
        'participants', jsonb_build_array(jsonb_build_object('playerTag', '#PYLQ0', 'attacksUsed', 2)),
        'attacks', jsonb_build_array()))));

    INSERT INTO "WarPlanComplianceEvaluation" ("id", "guildId", "warId", "status", "completedAt", "updatedAt")
    VALUES ('seed-eval-' || war, guild, war, 'COMPLETED', war_end, now_utc);
  END LOOP;

  -- A CWL registry for each touched season that does not include the test clan: no CWL obligation.
  FOR month_start IN
    SELECT generate_series(date_trunc('month', now_utc - INTERVAL '30 days'), date_trunc('month', now_utc), '1 month')::DATE
  LOOP
    INSERT INTO "CwlTrackedClan" ("season", "tag", "updatedAt") VALUES (to_char(month_start, 'YYYY-MM'), '#2CC0CC', now_utc);
  END LOOP;
END $$;
COMMIT;
