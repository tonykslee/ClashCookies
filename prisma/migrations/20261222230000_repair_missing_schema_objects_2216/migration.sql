-- Forward repair for #2216. Earlier migrations are unchanged: this adds the five objects the committed chain
-- never created (a fresh database lacks them; a database that already has them must be unchanged).
-- Every object is created only when absent. When one with the same name is present its definition must be
-- exactly the expected one, otherwise the whole migration fails and nothing is applied.
-- Index builds and the foreign key take brief write locks on the tables they name.
DO $$
DECLARE
  expected_columns CONSTANT text :=
    'channelId|text|t|;clanTag|text|t|;createdAt|timestamp(3) without time zone|t|CURRENT_TIMESTAMP;embedEnabled|boolean|t|true;guildId|text|t|;pingEnabled|boolean|t|true;roleId|text|f|;updatedAt|timestamp(3) without time zone|t|';
  actual_columns text;
  spec record;
  actual_definition text;
BEGIN
  -- 1. ClanNotifyConfig (read and written by WarEventLogService) and its two indexes.
  IF to_regclass('public."ClanNotifyConfig"') IS NULL THEN
    CREATE TABLE "ClanNotifyConfig" (
      "clanTag" TEXT NOT NULL,
      "guildId" TEXT NOT NULL,
      "channelId" TEXT NOT NULL,
      "roleId" TEXT,
      "pingEnabled" BOOLEAN NOT NULL DEFAULT true,
      "embedEnabled" BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL
    );
  END IF;

  SELECT string_agg(format('%s|%s|%s|%s', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                           coalesce(pg_get_expr(d.adbin, d.adrelid), '')), ';' ORDER BY a.attname::text COLLATE "C")
    INTO actual_columns
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public."ClanNotifyConfig"'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF actual_columns IS DISTINCT FROM expected_columns THEN
    RAISE EXCEPTION '#2216 repair: ClanNotifyConfig exists with unexpected columns: %', actual_columns;
  END IF;

  -- 2. Indexes (name, table, expected pg_get_indexdef text, definition to create).
  FOR spec IN SELECT * FROM (VALUES
    ('ClanNotifyConfig_guildId_idx',
     'CREATE INDEX "ClanNotifyConfig_guildId_idx" ON public."ClanNotifyConfig" USING btree ("guildId")'),
    ('ClanNotifyConfig_guildId_clanTag_key',
     'CREATE UNIQUE INDEX "ClanNotifyConfig_guildId_clanTag_key" ON public."ClanNotifyConfig" USING btree ("guildId", "clanTag")'),
    ('DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx',
     'CREATE INDEX "DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx" ON public."DuskLedgerEntry" USING btree ("walletId", "sourceEventType", "sourceEventId", "beneficiaryIdentityId")'),
    ('DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key',
     'CREATE UNIQUE INDEX "DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key" ON public."DuskLedgerReversalResolution" USING btree ("resolutionEntryId", "guildId", "walletId")'),
    ('DuskLedgerSourceEvent_createdAt_idx',
     'CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON public."DuskLedgerSourceEvent" USING btree ("createdAt")')
  ) AS t(name, definition) LOOP
    SELECT indexdef INTO actual_definition FROM pg_indexes WHERE schemaname = 'public' AND indexname = spec.name;
    IF actual_definition IS NULL THEN
      EXECUTE spec.definition;
    ELSIF actual_definition <> spec.definition THEN
      RAISE EXCEPTION '#2216 repair: index % exists with a different definition: %', spec.name, actual_definition;
    END IF;
  END LOOP;

  -- 3. HomeAwaySyncAlertDelivery -> HomeAwaySyncAlertSchedule. Added NOT VALID so existing rows are never
  -- rewritten or deleted; validated here only when no orphan exists. Otherwise the orphans stay and the
  -- constraint remains NOT VALID (enforced for new and changed rows) until they are resolved separately.
  SELECT pg_get_constraintdef(c.oid) INTO actual_definition
    FROM pg_constraint c
   WHERE c.conrelid = 'public."HomeAwaySyncAlertDelivery"'::regclass AND c.conname = 'HomeAwaySyncAlertDelivery_alertScheduleId_fkey';
  IF actual_definition IS NULL THEN
    ALTER TABLE "HomeAwaySyncAlertDelivery" ADD CONSTRAINT "HomeAwaySyncAlertDelivery_alertScheduleId_fkey"
      FOREIGN KEY ("alertScheduleId") REFERENCES "HomeAwaySyncAlertSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
    IF NOT EXISTS (SELECT 1 FROM "HomeAwaySyncAlertDelivery" d
                    WHERE NOT EXISTS (SELECT 1 FROM "HomeAwaySyncAlertSchedule" s WHERE s."id" = d."alertScheduleId")) THEN
      ALTER TABLE "HomeAwaySyncAlertDelivery" VALIDATE CONSTRAINT "HomeAwaySyncAlertDelivery_alertScheduleId_fkey";
    ELSE
      RAISE NOTICE '#2216 repair: orphaned HomeAwaySyncAlertDelivery rows exist; foreign key left NOT VALID';
    END IF;
  ELSIF replace(actual_definition, ' NOT VALID', '') <>
        'FOREIGN KEY ("alertScheduleId") REFERENCES "HomeAwaySyncAlertSchedule"(id) ON UPDATE CASCADE ON DELETE CASCADE' THEN
    RAISE EXCEPTION '#2216 repair: foreign key HomeAwaySyncAlertDelivery_alertScheduleId_fkey exists with a different definition: %', actual_definition;
  END IF;
END $$;
