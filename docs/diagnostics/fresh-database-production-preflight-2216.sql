-- #2216 read-only production preflight. NOT AUTHORIZED TO RUN: it needs the owner's separate approval, a named
-- read-only role, and a restored copy first. Every statement only reads the catalog or runs a bounded count.
-- Run with: psql -X -v ON_ERROR_STOP=1 -f this-file (the SET lines below make writes impossible and bound the cost).
SET default_transaction_read_only = on;
SET statement_timeout = '15s';
SET lock_timeout = '1s';
BEGIN READ ONLY;

\echo '== 1. Server and migration history'
SELECT current_setting('server_version') AS server_version;
SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
  FROM "_prisma_migrations" ORDER BY started_at DESC, migration_name DESC LIMIT 15;

\echo '== 2. Repaired objects: exists, kind, relation, definition, validity (catalog only)'
SELECT c.relname, c.relkind, i.indrelid::regclass AS on_table, i.indisvalid, i.indisready, i.indislive,
       pg_get_indexdef(c.oid) AS definition
  FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid
 WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN (
   'ClanNotifyConfig', 'ClanNotifyConfig_guildId_idx', 'ClanNotifyConfig_guildId_clanTag_key',
   'DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx',
   'DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key', 'DuskLedgerSourceEvent_createdAt_idx');
SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS "default"
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = to_regclass('public."ClanNotifyConfig"') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attname;
SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
 WHERE conname = 'HomeAwaySyncAlertDelivery_alertScheduleId_fkey';

\echo '== 3. Sizes (statistics only, no table scan): decide index-build lock risk'
SELECT c.relname, NULLIF(c.reltuples, -1)::bigint AS estimated_rows_null_if_never_analyzed, pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname IN
   ('ClanNotifyConfig', 'DuskLedgerEntry', 'DuskLedgerReversalResolution', 'DuskLedgerSourceEvent',
    'HomeAwaySyncAlertDelivery', 'HomeAwaySyncAlertSchedule', 'NativeHeatMapReferenceLineage',
    'WarClanHistory', 'ClanWarHistory', 'CurrentWar', 'WarAttacks', 'RecruitmentCooldown', 'RecruitmentTemplate');

\echo '== 4. Orphaned HomeAwaySyncAlertDelivery rows (bounded: stops counting at 1001)'
SELECT count(*) AS orphans_up_to_1001 FROM (
  SELECT 1 FROM "HomeAwaySyncAlertDelivery" d
   WHERE NOT EXISTS (SELECT 1 FROM "HomeAwaySyncAlertSchedule" s WHERE s."id" = d."alertScheduleId") LIMIT 1001) x;

\echo '== 5. Duplicates that would block the unique indexes (bounded)'
SELECT count(*) AS duplicate_groups_up_to_101 FROM (
  SELECT 1 FROM "DuskLedgerReversalResolution" GROUP BY "resolutionEntryId", "guildId", "walletId" HAVING count(*) > 1 LIMIT 101) x;

\echo '== 6. Deferred objects: do they exist in production, and does narrowing generationId fit?'
SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
  'WarClanHistory_clanTag_warStartTime_key', 'WarEventLogSubscription_guildId_clanTag_key',
  'RecruitmentCooldown_userId_expiresAt_idx', 'RecruitmentTemplate_clanTag_idx', 'WarAttacks_warId_playerTag_attackNumber_key');
SELECT format_type(atttypid, atttypmod) AS lineage_generationId_type FROM pg_attribute
 WHERE attrelid = to_regclass('public."NativeHeatMapReferenceLineage"') AND attname = 'generationId';
SELECT count(*) AS lineage_ids_longer_than_128_up_to_1001 FROM (
  SELECT 1 FROM "NativeHeatMapReferenceLineage" WHERE length("generationId") > 128 LIMIT 1001) x;

\echo '== 7. Other drift the diff cannot see: triggers, check constraints, partial indexes (touched and deferred tables)'
SELECT tgrelid::regclass AS table_name, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text ~
  '^"?(Dusk|HomeAway|ClanNotify|NativeHeatMapReferenceLineage|WarClanHistory|ClanWarHistory|CurrentWar|WarAttacks|Recruitment)';
SELECT conrelid::regclass AS table_name, conname, pg_get_constraintdef(oid) FROM pg_constraint
 WHERE contype = 'c' AND conrelid::regclass::text ~
  '^"?(Dusk|HomeAway|ClanNotify|NativeHeatMapReferenceLineage|WarClanHistory|ClanWarHistory|CurrentWar|WarAttacks|Recruitment)';
SELECT indexrelid::regclass AS index_name, pg_get_expr(indpred, indrelid) AS predicate FROM pg_index
 WHERE indpred IS NOT NULL AND indrelid::regclass::text ~
  '^"?(Dusk|HomeAway|ClanNotify|NativeHeatMapReferenceLineage|WarClanHistory|ClanWarHistory|CurrentWar|WarAttacks|Recruitment)';
ROLLBACK;
