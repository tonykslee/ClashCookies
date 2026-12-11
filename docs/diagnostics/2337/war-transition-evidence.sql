-- #2337 read-only evidence. Run as clashcookies_dusk_readonly (SELECT-only).
-- psql -X -v ON_ERROR_STOP=1 -f war-transition-evidence.sql
-- Output is sanitized: guild ids are shown only as 6-char hashes; no player tags, names or Discord ids.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
\echo '== 0 session =='
SELECT current_user, current_setting('transaction_read_only') AS read_only, now() AS db_now_utc;

\echo '== 1 Rocky Road CurrentWar (persisted identity) =='
SELECT left(md5("guildId"),6) AS g, "clanTag", "warId","state","startTime","endTime","prepStartTime",
       "opponentTag","teamSize","syncNumber","syncNum","matchType","inferredMatchType",
       "pendingEventType","pendingEventTargetState","updatedAt", now()-"updatedAt" AS row_age
FROM "CurrentWar" WHERE "clanTag" IN ('#2RYGLU2UY','2RYGLU2UY');

\echo '== 2 Rocky Road last 4 archived wars =='
SELECT h."warId", h."opponentTag", h."warStartTime", h."warEndTime", h."syncNumber", h."createdAt", h."updatedAt",
       (l."warId" IS NOT NULL) AS has_lookup, (l.payload IS NOT NULL) AS has_payload,
       l.payload->'warMeta'->>'teamSize' AS lookup_team_size,
       (SELECT count(*) FROM "ClanWarParticipation" p WHERE p."warId"=h."warId"::text AND p."clanTag" IN ('#2RYGLU2UY','2RYGLU2UY')) AS participation_rows
FROM "ClanWarHistory" h LEFT JOIN "WarLookup" l ON l."warId"=h."warId"::text
WHERE h."clanTag" IN ('#2RYGLU2UY','2RYGLU2UY') ORDER BY h."warStartTime" DESC LIMIT 4;

\echo '== 3 Rocky Road staged WarAttacks per war start (counts only) =='
SELECT "warStartTime","opponentClanTag", count(*) AS rows, count(DISTINCT "warId") AS distinct_war_ids,
       min("updatedAt") AS first_upd, max("updatedAt") AS last_upd
FROM "WarAttacks" WHERE "clanTag" IN ('#2RYGLU2UY','2RYGLU2UY')
GROUP BY 1,2 ORDER BY 1 DESC LIMIT 4;

\echo '== 4 Rocky Road points sync row =='
SELECT "warStartTime","opponentTag","warId","syncNum","lastKnownSyncNumber","needsValidation","confirmedByClanMail","lastSuccessfulPointsApiFetchAt"
FROM "ClanPointsSync" WHERE "clanTag" IN ('#2RYGLU2UY','2RYGLU2UY');

\echo '== 5 all tracked clans: persisted war identity vs time (breadth) =='
-- Lagging suspects: row still on a finished/old war while its start is >2h past, or notInWar with an
-- archived-incomplete previous war. Live identity is NOT available in SQL; see live check in README.
SELECT left(md5(c."guildId"),6) AS g, c."clanTag", c."state", c."startTime", c."endTime", c."opponentTag",
       c."pendingEventType", c."updatedAt", now()-c."updatedAt" AS row_age,
       CASE WHEN c."state"='inWar' AND c."endTime" < now() - interval '15 minutes' THEN 'inWar_past_end'
            WHEN c."state"='preparation' AND c."startTime" < now() - interval '15 minutes' THEN 'prep_past_start'
            WHEN c."state"='notInWar' THEN 'notInWar'
            ELSE 'ok_by_time' END AS time_check,
       (SELECT h."warId" FROM "ClanWarHistory" h WHERE upper(replace(h."clanTag",'#',''))=upper(replace(c."clanTag",'#','')) AND h."warStartTime"=c."startTime" LIMIT 1) AS archived_warId_for_row_start
FROM "CurrentWar" c
WHERE upper(replace(c."clanTag",'#','')) IN (SELECT upper(replace(t.tag,'#','')) FROM "TrackedClan" t)
ORDER BY time_check, c."updatedAt" LIMIT 100;

\echo '== 6 notInWar rows whose previous war lacks a complete archive (H1 candidates) =='
SELECT left(md5(c."guildId"),6) AS g, c."clanTag", c."startTime", c."teamSize",
       h."warId" AS hist_war_id, (l."warId" IS NOT NULL AND l.payload IS NOT NULL) AS lookup_ok,
       l.payload->'warMeta'->>'teamSize' AS lookup_team_size,
       (SELECT count(*) FROM "ClanWarParticipation" p WHERE p."warId"=h."warId"::text AND upper(replace(p."clanTag",'#',''))=upper(replace(c."clanTag",'#','')) AND p."guildId"=c."guildId") AS participation_rows,
       (SELECT count(*) FROM "WarAttacks" a WHERE upper(replace(a."clanTag",'#',''))=upper(replace(c."clanTag",'#','')) AND a."warStartTime"=c."startTime") AS staged_attack_rows
FROM "CurrentWar" c
LEFT JOIN "ClanWarHistory" h ON upper(replace(h."clanTag",'#',''))=upper(replace(c."clanTag",'#','')) AND h."warStartTime"=c."startTime"
LEFT JOIN "WarLookup" l ON l."warId"=h."warId"::text
WHERE c."state"='notInWar' AND c."startTime" IS NOT NULL
ORDER BY c."updatedAt" DESC LIMIT 60;

\echo '== 7 archive timing: gap between war end and archive row creation, last 10 days (reconciliation latency) =='
SELECT h."clanTag", h."warStartTime", h."warEndTime", h."createdAt", h."createdAt"-h."warEndTime" AS archive_lag
FROM "ClanWarHistory" h WHERE h."warEndTime" > now()-interval '10 days'
ORDER BY archive_lag DESC NULLS LAST LIMIT 25;
COMMIT;
