# Blacklist evidence diagnostic (read-only)

Companion to the [blacklist intelligence assessment](compo-blacklist-targeting.md). Date: 2026-12-10.

Status: **prepared and tested locally; not run against production.** Running it needs the owner's decision.

## What it answers

| Section | Question | Why it matters |
| --- | --- | --- |
| 1–2 | How many stored samples are there, from how many clans and opponents, and how stale are their weights? | Whether the existing profile means anything |
| 3 | How large is the registry, and where did entries come from? | Classification coverage |
| 4 | All wars by recorded match type, per clan | The full denominator |
| 5 | Recorded type against the registry, and whether registration preceded the war | Coverage and conflicts |
| 6 | Confirmed vs inferred on current-war rows | History does not keep this |
| 7 | How many recorded blacklist wars have a full roster, would be rejected for 181k+ accounts, or have a roster retained from the time | Whether history can be rebuilt properly |
| 8 | Wars against registered clans with no stored sample | How much the current builder drops or has not processed |
| 9 | How far back retained rosters go | Limit on any reconstruction |

Section 7 uses today's catalog weights to approximate the existing builder, and counts a retained roster as matching when at least 45 players overlap, first observed between 48 hours before the war and 24 hours after it. Treat it as candidates, not proof.

## Safety and bounds

- One `REPEATABLE READ READ ONLY` transaction, ending in `ROLLBACK`.
- 60 s statement timeout, 1 s lock timeout.
- War sections limited to the last 365 days by default (`-v days=N`).
- Output is aggregate counts with our clans' short names. No player tags or names, opponent tags or Discord ids.

## Running it

Save the SQL below as `blacklist-evidence.sql` on a host with `psql` and database access, then run:

```bash
PGOPTIONS="-c default_transaction_read_only=on" psql -X -v ON_ERROR_STOP=1 -d <db> -f blacklist-evidence.sql > blacklist-evidence.txt
```

It needs only `SELECT` on `BlacklistMatchSample`, `BlacklistClan`, `ClanWarHistory`, `TrackedClan`, `CurrentWar`, `ClanWarParticipation`, `FwaPlayerCatalog`, `FwaWarMembersObservation` and `FwaWarMembersObservationMember`. Whether the existing `clashcookies_dusk_readonly` role has those grants was not checked; an earlier audit found it could not read some FWA tables. Do not change grants just for this without deciding to.

A complete run ends with `result=COMPLETE`.

## Local validation

Done on 2026-12-10 against a temporary PostgreSQL 18 database built from the repository's migrations (three older migrations error on replay; all nine tables used here matched `schema.prisma` column for column), seeded with synthetic wars whose correct answers were known.

| Check | Result |
| --- | --- |
| Every section against the expected values | Matched |
| Run as a role holding only the `SELECT` grants above | Completed |
| Shorter window (`days=25`) | Only the in-window war counted |
| Write attempted in the forced read-only session | Rejected |
| Empty tables | Completed |

Not validated: run time at production data volume, and the production PostgreSQL version. The timeout bounds the first.

## SQL

```sql
-- Dusk: existing blacklist evidence. Read-only, aggregate output only.
-- No player tags, player names, opponent tags or Discord ids are printed.
-- Usage: psql -X -v ON_ERROR_STOP=1 [-v days=365] -d <db> -f blacklist-evidence.sql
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

\echo
\echo == 0. Scope
SELECT current_setting('transaction_read_only') AS read_only,
       (:days)::int AS window_days,
       (now() - make_interval(days => (:days)::int))::date AS window_start,
       now()::date AS window_end;

\echo
\echo == 1. Stored blacklist samples (all time)
SELECT confidence,
       count(*) AS samples,
       count(DISTINCT "sourceClanTag") AS our_clans,
       count(DISTINCT "opponentBlacklistTag") AS opponents,
       min("warStartTime")::date AS first_war,
       max("warStartTime")::date AS last_war,
       round(percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM ("updatedAt" - "warStartTime")) / 86400)::numeric, 1)
         AS median_days_war_to_weights
FROM "BlacklistMatchSample"
GROUP BY confidence
ORDER BY confidence;

\echo
\echo == 2. How often the same opponent appears in stored samples
SELECT times_seen, count(*) AS opponents
FROM (SELECT "opponentBlacklistTag", count(*) AS times_seen
      FROM "BlacklistMatchSample" GROUP BY 1) t
GROUP BY times_seen
ORDER BY times_seen;

\echo
\echo == 3. Registry by source
SELECT active, "sourceLabel" AS source, count(*) AS clans,
       min("firstSeenAt")::date AS first_added, max("firstSeenAt")::date AS last_added
FROM "BlacklistClan"
GROUP BY active, "sourceLabel"
ORDER BY active DESC, clans DESC
LIMIT 30;

\echo
\echo == 4. All recorded wars in the window, by recorded match type (full denominator)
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

\echo
\echo == 5. Recorded match type against the registry (window)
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

\echo
\echo == 6. Confirmation still visible on current-war rows (history does not keep it)
SELECT coalesce("matchType"::text, 'NONE') AS match_type,
       CASE WHEN "inferredMatchType" THEN 'inferred' ELSE 'confirmed' END AS provenance,
       count(*) AS current_war_rows
FROM "CurrentWar"
GROUP BY 1, 2
ORDER BY 1, 2;

\echo
\echo == 7. Can recorded BL wars be reconstructed? (window)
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

\echo
\echo == 8. Wars against registered clans that have no stored sample (all time)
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

\echo
\echo == 9. Retained war rosters available
SELECT count(*) AS observations,
       count(DISTINCT "clanTag") AS clans,
       min("firstObservedAt")::date AS earliest,
       max("firstObservedAt")::date AS latest
FROM "FwaWarMembersObservation";

ROLLBACK;
\echo
\echo result=COMPLETE
```
