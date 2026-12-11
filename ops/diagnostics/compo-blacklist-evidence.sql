-- Dusk: existing blacklist evidence. Read-only, aggregate output only.
-- No player tags, player names, opponent tags or Discord ids are printed.
-- Usage: psql -X -v ON_ERROR_STOP=1 [-v days=365] -d <db> -f compo-blacklist-evidence.sql
-- Sections 1, 2, 3, 8 and 9 cover ALL TIME. Sections 4, 5, 6 (current rows) and 7 are limited to the window printed in section 0.
\if :{?days}
\else
\set days 365
\endif
\pset footer off
\pset null '-'

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';

\qecho
\qecho == 0. Scope
SELECT current_setting('transaction_read_only') AS read_only,
       (:days)::int AS window_days,
       (now() - make_interval(days => (:days)::int))::date AS window_start,
       now()::date AS window_end;

\qecho
\qecho == 1. Stored blacklist samples (ALL TIME)
SELECT confidence,
       count(*) AS samples,
       count(DISTINCT "sourceClanTag") AS our_clans,
       count(DISTINCT "opponentBlacklistTag") AS opponents,
       min("warStartTime")::date AS first_war,
       max("warStartTime")::date AS last_war,
       -- updatedAt is when the sample row was last rebuilt, not when any weight was submitted.
       round(percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM ("updatedAt" - "warStartTime")) / 86400)::numeric, 1)
         AS median_days_war_start_to_sample_rebuild
FROM "BlacklistMatchSample"
GROUP BY confidence
ORDER BY confidence;

\qecho
\qecho == 2. How often the same opponent appears in stored samples (ALL TIME)
SELECT times_seen, count(*) AS opponents
FROM (SELECT "opponentBlacklistTag", count(*) AS times_seen
      FROM "BlacklistMatchSample" GROUP BY 1) t
GROUP BY times_seen
ORDER BY times_seen;

\qecho
\qecho == 3. Registry by source (ALL TIME)
SELECT active, "sourceLabel" AS source, count(*) AS clans,
       min("firstSeenAt")::date AS first_added, max("firstSeenAt")::date AS last_added
FROM "BlacklistClan"
GROUP BY active, "sourceLabel"
ORDER BY active DESC, clans DESC
LIMIT 30;

\qecho
\qecho == 4. All recorded wars in the window, by recorded match type (full denominator)
SELECT coalesce(t."shortName", h."clanTag") AS clan,
       count(*) AS wars,
       count(*) FILTER (WHERE h."matchType" = 'FWA') AS fwa,
       count(*) FILTER (WHERE h."matchType" = 'BL') AS bl,
       count(*) FILTER (WHERE h."matchType" = 'MM') AS mm,
       count(*) FILTER (WHERE h."matchType" = 'SKIP') AS skip,
       count(*) FILTER (WHERE h."matchType" IS NULL) AS no_type
FROM "ClanWarHistory" h
LEFT JOIN "TrackedClan" t
  ON upper(replace(t.tag, '#', '')) = upper(replace(h."clanTag", '#', ''))
WHERE h."warStartTime" >= now() - make_interval(days => (:days)::int)
GROUP BY 1
ORDER BY 1
LIMIT 40;

\qecho
\qecho == 5. Recorded match type against the registry (window)
WITH wars AS (
  SELECT h."matchType", h."warStartTime", h."opponentTag", b."firstSeenAt" AS registered_at
  FROM "ClanWarHistory" h
  LEFT JOIN "BlacklistClan" b
    ON b.active
   AND upper(replace(b."clanTag", '#', '')) = upper(replace(h."opponentTag", '#', ''))
  WHERE h."warStartTime" >= now() - make_interval(days => (:days)::int)
)
SELECT coalesce("matchType"::text, 'NONE') AS recorded_type,
       count(*) AS wars,
       count(DISTINCT "opponentTag") AS opponents,
       count(*) FILTER (WHERE registered_at <= "warStartTime") AS registered_before_war,
       count(*) FILTER (WHERE registered_at > "warStartTime") AS registered_after_war,
       count(*) FILTER (WHERE registered_at IS NULL) AS not_registered
FROM wars
GROUP BY 1
ORDER BY 1;

\qecho
\qecho == 6. Confirmation still visible on current-war rows (CURRENT ROWS ONLY, not windowed; history does not keep it)
SELECT coalesce("matchType"::text, 'NONE') AS match_type,
       CASE WHEN "inferredMatchType" THEN 'inferred' ELSE 'confirmed' END AS provenance,
       count(*) AS current_war_rows
FROM "CurrentWar"
GROUP BY 1, 2
ORDER BY 1, 2;

\qecho
\qecho == 7. Can recorded BL wars be reconstructed? (window)
WITH bl AS (
  SELECT "warId", upper(replace("clanTag", '#', '')) AS bare, "warStartTime", "warEndTime"
  FROM "ClanWarHistory"
  WHERE "matchType" = 'BL'
    AND "warStartTime" >= now() - make_interval(days => (:days)::int)
),
roster AS (
  SELECT DISTINCT bl."warId", upper(replace(p."playerTag", '#', '')) AS player
  FROM bl
  JOIN "ClanWarParticipation" p
    ON p."warId" = bl."warId"::text
   AND upper(replace(p."clanTag", '#', '')) = bl.bare
),
current_weights AS (
  SELECT r."warId",
         count(*) AS players,
         count(*) FILTER (WHERE c."latestKnownWeight" > 0) AS with_weight,
         count(*) FILTER (WHERE c."latestKnownWeight" BETWEEN 181000 AND 190000) AS at_181_to_190k
  FROM roster r
  LEFT JOIN "FwaPlayerCatalog" c ON upper(replace(c."playerTag", '#', '')) = r.player
  GROUP BY r."warId"
),
nearby AS (
  SELECT bl."warId", o.id AS observation_id
  FROM bl
  JOIN "FwaWarMembersObservation" o
    ON o."clanTag" IN ('#' || bl.bare, bl.bare)
   AND o."firstObservedAt" >= bl."warStartTime" - interval '48 hours'
   AND o."firstObservedAt" <= coalesce(bl."warEndTime", bl."warStartTime" + interval '24 hours')
                              + interval '24 hours'
),
overlap AS (
  SELECT n."warId", n.observation_id,
         count(DISTINCT r.player) AS shared,
         count(DISTINCT r.player) FILTER (WHERE m."rawWeight" > 0) AS shared_with_weight
  FROM nearby n
  JOIN "FwaWarMembersObservationMember" m ON m."observationId" = n.observation_id
  JOIN roster r ON r."warId" = n."warId" AND r.player = upper(replace(m."playerTag", '#', ''))
  GROUP BY n."warId", n.observation_id
),
best AS (
  SELECT "warId", max(shared) AS shared,
         max(shared_with_weight) FILTER (WHERE shared >= 45) AS shared_with_weight
  FROM overlap
  GROUP BY "warId"
)
SELECT count(*) AS bl_wars,
       count(*) FILTER (WHERE w.players = 50) AS full_50_roster,
       count(*) FILTER (WHERE w.players = 50 AND w.at_181_to_190k > 0)
         AS full_roster_with_181k_plus_today,
       count(*) FILTER (WHERE w.players = 50 AND w.with_weight >= 45) AS full_roster_45_weights_today,
       count(*) FILTER (WHERE b.shared >= 45) AS with_matching_roster_near_war,
       count(*) FILTER (WHERE b.shared >= 45 AND b.shared_with_weight >= 45)
         AS matching_roster_with_45_weights
FROM bl
LEFT JOIN current_weights w ON w."warId" = bl."warId"
LEFT JOIN best b ON b."warId" = bl."warId";

\qecho
\qecho == 8. Wars against registered clans that have no stored sample (ALL TIME)
SELECT count(*) AS wars_vs_active_registry,
       count(s."warId") AS with_stored_sample,
       count(*) - count(s."warId") AS without_stored_sample
FROM "ClanWarHistory" h
JOIN "BlacklistClan" b
  ON b.active
 AND upper(replace(b."clanTag", '#', '')) = upper(replace(h."opponentTag", '#', ''))
LEFT JOIN "BlacklistMatchSample" s
  ON s."warId" = h."warId"::text
 AND upper(replace(s."sourceClanTag", '#', '')) = upper(replace(h."clanTag", '#', ''))
 AND upper(replace(s."opponentBlacklistTag", '#', '')) = upper(replace(h."opponentTag", '#', ''));

\qecho
\qecho == 9. Retained war rosters available (ALL TIME)
SELECT count(*) AS observations,
       count(DISTINCT "clanTag") AS clans,
       min("firstObservedAt")::date AS earliest,
       max("firstObservedAt")::date AS latest
FROM "FwaWarMembersObservation";

ROLLBACK;
\qecho
\qecho result=COMPLETE
