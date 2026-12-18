\set ON_ERROR_STOP on

DO $$
DECLARE
  protected_names TEXT[] := ARRAY[
    'DuskLedgerEntry_immutable',
    'DuskRewardPolicyVersion_immutable',
    'DuskLedgerSourceEvent_immutable',
    'DuskLedgerSourceEventClaim_immutable',
    'DuskLedgerReversalRequest_immutable',
    'DuskLedgerReversalResolution_immutable'
  ];
  observed_names TEXT[];
  expected_constraint_count INTEGER := 8;
BEGIN
  SELECT array_agg(t.tgname ORDER BY t.tgname)
  INTO observed_names
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND NOT t.tgisinternal
    AND t.tgname = ANY(protected_names)
    AND t.tgenabled = 'O';
  IF observed_names IS DISTINCT FROM (
    SELECT array_agg(name ORDER BY name) FROM unnest(protected_names) AS name
  ) THEN
    RAISE EXCEPTION 'Expected all six original immutable triggers enabled; observed %', observed_names;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'DuskIdentityErasure'
      AND t.tgname = 'DuskIdentityErasure_immutable' AND t.tgenabled = 'O' AND NOT t.tgisinternal
  ) THEN RAISE EXCEPTION 'Erasure projection immutable trigger is missing or disabled'; END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conname = ANY(ARRAY[
        'DuskWallet_balance_nonnegative', 'DuskLedgerEntry_amount_nonzero',
        'DuskLedgerEntry_beneficiary_shape', 'DuskLedgerEntry_earning_positive',
        'DuskLedgerEntry_spend_negative', 'DuskLedgerEntry_reversal_reference',
        'DuskLedgerReversalRequest_requestedAmount_nonzero', 'DuskIdentityErasure_journalSequence_positive'
      ]) AND convalidated) <> expected_constraint_count THEN
    RAISE EXCEPTION 'Expected all eight validated wallet/ledger CHECK constraints';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ANY(ARRAY[
        'DuskWallet', 'DuskLedgerEntry', 'DuskLedgerSourceEvent', 'DuskLedgerSourceEventClaim',
        'DuskLedgerReversalRequest', 'DuskLedgerReversalResolution', 'DuskRewardPolicyVersion'
      ])
      AND column_name = ANY(ARRAY['discordUserId', 'actorDiscordUserId', 'createdByDiscordUserId', 'beneficiaryKey', 'attribution'])
  ) THEN RAISE EXCEPTION 'Direct or untyped personal attribution column remains in immutable accounting tables'; END IF;
END;
$$;

INSERT INTO "DuskIdentity" ("id") VALUES
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskIdentityBinding" ("discordUserId", "identityId") VALUES
  ('synthetic-principal-a', '11111111-1111-4111-8111-111111111111'),
  ('synthetic-admin', '22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskIdentityErasure" ("identityId", "journalSequence")
VALUES ('22222222-2222-4222-8222-222222222222', 1);
INSERT INTO "DuskWallet" ("walletId", "guildId", "identityId", "balance", "updatedAt") VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'guild-a', '11111111-1111-4111-8111-111111111111', 7, CURRENT_TIMESTAMP),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'guild-b', '11111111-1111-4111-8111-111111111111', 3, CURRENT_TIMESTAMP),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'guild-a', '22222222-2222-4222-8222-222222222222', 0, CURRENT_TIMESTAMP);
INSERT INTO "DuskRewardPolicyVersion" ("version", "policyKey", "definition", "createdByIdentityId")
VALUES ('policy-v1', 'global-test-policy', '{"test":true}', '22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskLedgerEntry" (
  "id", "guildId", "walletId", "amount", "transactionType", "beneficiaryMode",
  "sourceEventType", "sourceEventId", "idempotencyKey", "policyVersion", "reason"
) VALUES
  ('entry-a', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 7, 'EARNING', 'SINGLE_RECIPIENT', 'synthetic', 'event-a', 'key-a', 'policy-v1', 'synthetic test'),
  ('entry-b', 'guild-b', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 3, 'EARNING', 'SINGLE_RECIPIENT', 'synthetic', 'event-b', 'key-b', 'policy-v1', 'synthetic test'),
  ('entry-a2', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, 'CORRECTION', NULL, 'synthetic', 'event-b', 'key-a2', 'policy-v1', 'synthetic test'),
  ('entry-a3', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, 'CORRECTION', NULL, 'synthetic', 'correction-a3', 'key-a3', 'policy-v1', 'synthetic test'),
  ('entry-a-other-wallet', 'guild-a', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 1, 'CORRECTION', NULL, 'synthetic', 'correction-other-wallet', 'key-other-wallet', 'policy-v1', 'synthetic test');
INSERT INTO "DuskLedgerSourceEvent" ("id", "sourceEventType", "sourceEventId", "beneficiaryMode", "responsibleGuildId")
VALUES ('event-row-a', 'synthetic', 'event-a', 'SINGLE_RECIPIENT', 'guild-a');
INSERT INTO "DuskLedgerSourceEventClaim" ("id", "sourceEventId", "guildId", "walletId", "ledgerEntryId")
VALUES ('claim-a', 'event-row-a', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'entry-a');
INSERT INTO "DuskLedgerSourceEvent" ("id", "sourceEventType", "sourceEventId", "beneficiaryMode", "responsibleGuildId")
VALUES ('event-row-b', 'synthetic', 'event-b', 'SINGLE_RECIPIENT', 'guild-a');
INSERT INTO "DuskLedgerReversalRequest" (
  "id", "guildId", "walletId", "originalEntryId", "requestedAmount", "sourceEventType",
  "sourceEventId", "idempotencyKey", "reason", "actorIdentityId"
) VALUES ('request-a', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'entry-a', -7,
  'synthetic-reversal', 'case-a', 'case-a-key', 'synthetic test', '22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskLedgerReversalRequest" (
  "id", "guildId", "walletId", "originalEntryId", "requestedAmount", "sourceEventType",
  "sourceEventId", "idempotencyKey", "reason", "actorIdentityId"
) VALUES ('request-b', 'guild-b', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'entry-b', -3,
  'synthetic-reversal', 'case-b', 'case-b-key', 'synthetic test', '22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskLedgerReversalRequest" (
  "id", "guildId", "walletId", "originalEntryId", "requestedAmount", "sourceEventType",
  "sourceEventId", "idempotencyKey", "reason", "actorIdentityId"
) VALUES ('request-a2', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'entry-a2', -1,
  'synthetic-reversal', 'case-a2', 'case-a2-key', 'synthetic test', '22222222-2222-4222-8222-222222222222');
INSERT INTO "DuskLedgerReversalResolution" (
  "id", "reversalRequestId", "resolutionType", "guildId", "walletId", "actorIdentityId", "reason"
) VALUES ('resolution-a', 'request-a', 'DECLINED', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '22222222-2222-4222-8222-222222222222', 'synthetic test');

DO $$
DECLARE
  account_table TEXT;
  row_key TEXT;
  expected_message TEXT;
  observed_message TEXT;
  observed_state TEXT;
  table_name TEXT;
BEGIN
  BEGIN
    UPDATE "DuskIdentityErasure" SET "erasedAt" = "erasedAt" WHERE "identityId" = '22222222-2222-4222-8222-222222222222';
    RAISE EXCEPTION 'erasure projection UPDATE unexpectedly succeeded';
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE IS DISTINCT FROM 'P0001' OR SQLERRM IS DISTINCT FROM 'Dusk identity erasure projections are append-only' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM "DuskIdentityErasure" WHERE "identityId" = '22222222-2222-4222-8222-222222222222';
    RAISE EXCEPTION 'erasure projection DELETE unexpectedly succeeded';
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE IS DISTINCT FROM 'P0001' OR SQLERRM IS DISTINCT FROM 'Dusk identity erasure projections are append-only' THEN RAISE; END IF;
  END;
  IF (SELECT balance FROM "DuskWallet" WHERE "walletId" = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') <> 7
     OR (SELECT balance FROM "DuskWallet" WHERE "walletId" = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') <> 3 THEN
    RAISE EXCEPTION 'Guild-local wallet isolation failed';
  END IF;

  -- Wallet, entry, source event, claim, reversal request and resolution references stay scoped.
  BEGIN
    INSERT INTO "DuskLedgerSourceEventClaim" ("id", "sourceEventId", "guildId", "walletId", "ledgerEntryId")
    VALUES ('cross-guild-claim', 'event-row-b', 'guild-b', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'entry-b');
    RAISE EXCEPTION 'cross-guild source claim unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerSourceEventClaim" ("id", "sourceEventId", "guildId", "walletId", "ledgerEntryId")
    VALUES ('same-guild-wrong-wallet-claim', 'event-row-b', 'guild-a', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'entry-a2');
    RAISE EXCEPTION 'same-guild cross-wallet source claim unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerEntry" (
      "id", "guildId", "walletId", "amount", "transactionType", "sourceEventType",
      "sourceEventId", "idempotencyKey", "reversalOfId", "reason"
    ) VALUES ('same-guild-wrong-wallet-reversal', 'guild-a', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', -1,
      'REVERSAL', 'synthetic-reversal', 'wrong-wallet-reversal', 'wrong-wallet-reversal', 'entry-a2', 'synthetic test');
    RAISE EXCEPTION 'same-guild cross-wallet reversal entry unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerReversalRequest" (
      "id", "guildId", "walletId", "originalEntryId", "requestedAmount", "sourceEventType",
      "sourceEventId", "idempotencyKey", "reason", "actorIdentityId"
    ) VALUES ('same-guild-wrong-wallet-request', 'guild-a', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'entry-a3', -1,
      'synthetic-reversal', 'wrong-wallet-request', 'wrong-wallet-request', 'synthetic test', '22222222-2222-4222-8222-222222222222');
    RAISE EXCEPTION 'same-guild cross-wallet reversal request unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerReversalResolution" (
      "id", "reversalRequestId", "resolutionEntryId", "resolutionType", "guildId", "walletId", "actorIdentityId", "reason"
    ) VALUES ('same-guild-wrong-wallet-resolution', 'request-a2', 'entry-a-other-wallet', 'APPLIED', 'guild-a',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '22222222-2222-4222-8222-222222222222', 'synthetic test');
    RAISE EXCEPTION 'same-guild cross-wallet reversal resolution unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerEntry" ("id", "guildId", "walletId", "amount", "transactionType", "beneficiaryMode", "beneficiaryIdentityId", "sourceEventType", "sourceEventId", "idempotencyKey", "reason")
    VALUES ('cross-guild-beneficiary', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, 'EARNING', 'MULTI_BENEFICIARY', '22222222-2222-4222-8222-222222222222', 'synthetic', 'cross', 'cross', 'test');
    RAISE EXCEPTION 'wallet-beneficiary mismatch unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerSourceEvent" ("id", "sourceEventType", "sourceEventId", "beneficiaryMode", "responsibleGuildId")
    VALUES ('duplicate-global-event', 'synthetic', 'event-a', 'SINGLE_RECIPIENT', 'guild-b');
    RAISE EXCEPTION 'global source-event dedupe unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerEntry" ("id", "guildId", "walletId", "amount", "transactionType", "sourceEventType", "sourceEventId", "idempotencyKey", "policyVersion", "reason")
    VALUES ('policy-global-entry', 'guild-b', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1, 'CORRECTION', 'synthetic', 'shared-policy', 'shared-policy', 'policy-v1', 'test');
  END;
  IF (SELECT count(*) FROM "DuskLedgerEntry" WHERE "policyVersion" = 'policy-v1' AND "guildId" IN ('guild-a','guild-b')) <> 6 THEN
    RAISE EXCEPTION 'global policy reference across guild wallets failed';
  END IF;
  BEGIN
    INSERT INTO "DuskWallet" ("guildId", "identityId", "balance", "updatedAt")
    VALUES ('guild-a', '11111111-1111-4111-8111-111111111111', 0, CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'duplicate per-guild wallet unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskWallet" ("guildId", "identityId", "balance", "updatedAt")
    VALUES ('guild-c', '11111111-1111-4111-8111-111111111111', -1, CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'negative wallet balance unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerEntry" ("id", "guildId", "walletId", "amount", "transactionType", "sourceEventType", "sourceEventId", "idempotencyKey", "reason")
    VALUES ('zero-amount', 'guild-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 0, 'CORRECTION', 'synthetic', 'zero', 'zero', 'test');
    RAISE EXCEPTION 'zero ledger amount unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    INSERT INTO "DuskLedgerReversalResolution" ("id", "reversalRequestId", "resolutionType", "guildId", "walletId", "actorIdentityId", "reason")
    VALUES ('cross-guild-resolution', 'request-b', 'DECLINED', 'guild-a', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222', 'test');
    RAISE EXCEPTION 'cross-guild reversal resolution unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;

  FOREACH account_table IN ARRAY ARRAY[
    'DuskLedgerEntry', 'DuskRewardPolicyVersion', 'DuskLedgerSourceEvent',
    'DuskLedgerSourceEventClaim', 'DuskLedgerReversalRequest', 'DuskLedgerReversalResolution'
  ] LOOP
    row_key := CASE account_table
      WHEN 'DuskLedgerEntry' THEN 'entry-a'
      WHEN 'DuskRewardPolicyVersion' THEN 'policy-v1'
      WHEN 'DuskLedgerSourceEvent' THEN 'event-row-a'
      WHEN 'DuskLedgerSourceEventClaim' THEN 'claim-a'
      WHEN 'DuskLedgerReversalRequest' THEN 'request-a'
      ELSE 'resolution-a' END;
    expected_message := CASE account_table
      WHEN 'DuskLedgerEntry' THEN 'Dusk ledger entries are append-only'
      WHEN 'DuskRewardPolicyVersion' THEN 'Dusk policy versions are append-only'
      ELSE 'Dusk source event claims are append-only' END;

    observed_message := NULL; observed_state := NULL;
    BEGIN
      EXECUTE format('UPDATE %I SET "createdAt" = "createdAt" WHERE %I = %L',
        account_table, CASE WHEN account_table = 'DuskRewardPolicyVersion' THEN 'version' ELSE 'id' END, row_key);
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS observed_message = MESSAGE_TEXT, observed_state = RETURNED_SQLSTATE; END;
    IF observed_state IS DISTINCT FROM 'P0001' OR observed_message IS DISTINCT FROM expected_message THEN
      RAISE EXCEPTION 'UPDATE immutable control failed for %: state %, message %', account_table, observed_state, observed_message;
    END IF;

    observed_message := NULL; observed_state := NULL;
    BEGIN
      EXECUTE format('DELETE FROM %I WHERE %I = %L',
        account_table, CASE WHEN account_table = 'DuskRewardPolicyVersion' THEN 'version' ELSE 'id' END, row_key);
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS observed_message = MESSAGE_TEXT, observed_state = RETURNED_SQLSTATE; END;
    IF observed_state IS DISTINCT FROM 'P0001' OR observed_message IS DISTINCT FROM expected_message THEN
      RAISE EXCEPTION 'DELETE immutable control failed for %: state %, message %', account_table, observed_state, observed_message;
    END IF;
    RAISE NOTICE 'CASE % UPDATE+DELETE blocked with exact immutable trigger', account_table;
  END LOOP;
END;
$$;

SELECT 'CASE two_guild_wallets=' || count(*) || '; balances=' || string_agg("guildId" || ':' || balance, ',' ORDER BY "guildId")
FROM "DuskWallet";
