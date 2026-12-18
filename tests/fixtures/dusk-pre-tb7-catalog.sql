-- Restore the SQL-only part of the canonical Dusk foundation after Prisma db push.
-- db push creates the tables represented in schema.prisma, but cannot recreate
-- these CHECK constraints, partial unique indexes, functions, or append-only triggers.
-- Keep definitions aligned with prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql.
\set ON_ERROR_STOP on

DO $$
DECLARE
  table_name TEXT;
  row_count BIGINT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'DuskWallet', 'DuskLedgerEntry', 'DuskLedgerSourceEvent',
    'DuskLedgerSourceEventClaim', 'DuskLedgerReversalRequest',
    'DuskLedgerReversalResolution', 'DuskRewardPolicyVersion'
  ] LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', table_name) INTO row_count;
    IF row_count <> 0 THEN
      RAISE EXCEPTION 'Dusk baseline fixture requires empty %. Found % row(s).', table_name, row_count;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = ANY(ARRAY[
      'DuskWallet_balance_nonnegative', 'DuskLedgerEntry_amount_nonzero',
      'DuskLedgerEntry_beneficiary_shape', 'DuskLedgerEntry_earning_positive',
      'DuskLedgerEntry_spend_negative', 'DuskLedgerEntry_reversal_reference',
      'DuskLedgerReversalRequest_requestedAmount_nonzero'
    ])
  ) OR EXISTS (
    SELECT 1 FROM pg_class
    WHERE relname = ANY(ARRAY[
      'DuskLedgerEntry_wallet_source_single_key', 'DuskLedgerEntry_wallet_source_multi_key',
      'DuskLedgerSourceEventClaim_single_event_key', 'DuskLedgerSourceEventClaim_multi_event_beneficiary_key'
    ])
  ) OR EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = ANY(ARRAY[
      'DuskLedgerEntry_immutable', 'DuskRewardPolicyVersion_immutable',
      'DuskLedgerSourceEvent_immutable', 'DuskLedgerSourceEventClaim_immutable',
      'DuskLedgerReversalRequest_immutable', 'DuskLedgerReversalResolution_immutable'
    ]) AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Dusk baseline fixture found partially initialized SQL-only catalog objects.';
  END IF;
END;
$$;

ALTER TABLE public."DuskWallet"
  ADD CONSTRAINT "DuskWallet_balance_nonnegative" CHECK ("balance" >= 0);

ALTER TABLE public."DuskLedgerEntry"
  ADD CONSTRAINT "DuskLedgerEntry_amount_nonzero" CHECK ("amount" <> 0),
  ADD CONSTRAINT "DuskLedgerEntry_beneficiary_shape" CHECK (
    ("transactionType" = 'EARNING' AND (
      ("beneficiaryMode" = 'SINGLE_RECIPIENT' AND "beneficiaryKey" IS NULL)
      OR ("beneficiaryMode" = 'MULTI_BENEFICIARY' AND "beneficiaryKey" IS NOT NULL)
    ))
    OR ("transactionType" <> 'EARNING' AND "beneficiaryMode" IS NULL AND "beneficiaryKey" IS NULL)
  ),
  ADD CONSTRAINT "DuskLedgerEntry_earning_positive" CHECK ("transactionType" <> 'EARNING' OR "amount" > 0),
  ADD CONSTRAINT "DuskLedgerEntry_spend_negative" CHECK ("transactionType" <> 'SPEND' OR "amount" < 0),
  ADD CONSTRAINT "DuskLedgerEntry_reversal_reference" CHECK ("transactionType" <> 'REVERSAL' OR "reversalOfId" IS NOT NULL);

ALTER TABLE public."DuskLedgerReversalRequest"
  ADD CONSTRAINT "DuskLedgerReversalRequest_requestedAmount_nonzero" CHECK ("requestedAmount" <> 0);

CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_single_key"
  ON public."DuskLedgerEntry"("walletId", "sourceEventType", "sourceEventId")
  WHERE "beneficiaryKey" IS NULL;
CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_multi_key"
  ON public."DuskLedgerEntry"("walletId", "sourceEventType", "sourceEventId", "beneficiaryKey")
  WHERE "beneficiaryKey" IS NOT NULL;
CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_single_event_key"
  ON public."DuskLedgerSourceEventClaim"("sourceEventId")
  WHERE "beneficiaryKey" IS NULL;
CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_multi_event_beneficiary_key"
  ON public."DuskLedgerSourceEventClaim"("sourceEventId", "beneficiaryKey")
  WHERE "beneficiaryKey" IS NOT NULL;

CREATE OR REPLACE FUNCTION public."dusk_ledger_entry_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Dusk ledger entries are append-only';
END;
$$;

CREATE TRIGGER "DuskLedgerEntry_immutable"
BEFORE UPDATE OR DELETE ON public."DuskLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION public."dusk_ledger_entry_immutable"();

CREATE OR REPLACE FUNCTION public."dusk_policy_version_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Dusk policy versions are append-only';
END;
$$;

CREATE TRIGGER "DuskRewardPolicyVersion_immutable"
BEFORE UPDATE OR DELETE ON public."DuskRewardPolicyVersion"
FOR EACH ROW EXECUTE FUNCTION public."dusk_policy_version_immutable"();

CREATE OR REPLACE FUNCTION public."dusk_source_event_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Dusk source event claims are append-only';
END;
$$;

CREATE TRIGGER "DuskLedgerSourceEvent_immutable"
BEFORE UPDATE OR DELETE ON public."DuskLedgerSourceEvent"
FOR EACH ROW EXECUTE FUNCTION public."dusk_source_event_immutable"();
CREATE TRIGGER "DuskLedgerSourceEventClaim_immutable"
BEFORE UPDATE OR DELETE ON public."DuskLedgerSourceEventClaim"
FOR EACH ROW EXECUTE FUNCTION public."dusk_source_event_immutable"();
CREATE TRIGGER "DuskLedgerReversalRequest_immutable"
BEFORE UPDATE OR DELETE ON public."DuskLedgerReversalRequest"
FOR EACH ROW EXECUTE FUNCTION public."dusk_source_event_immutable"();
CREATE TRIGGER "DuskLedgerReversalResolution_immutable"
BEFORE UPDATE OR DELETE ON public."DuskLedgerReversalResolution"
FOR EACH ROW EXECUTE FUNCTION public."dusk_source_event_immutable"();

-- Fail fixture setup if the complete pre-TB7 SQL-only Dusk catalog was not restored.
DO $$
DECLARE
  expected_constraints TEXT[] := ARRAY[
    'DuskWallet_balance_nonnegative', 'DuskLedgerEntry_amount_nonzero',
    'DuskLedgerEntry_beneficiary_shape', 'DuskLedgerEntry_earning_positive',
    'DuskLedgerEntry_spend_negative', 'DuskLedgerEntry_reversal_reference',
    'DuskLedgerReversalRequest_requestedAmount_nonzero'
  ];
  expected_indexes TEXT[] := ARRAY[
    'DuskLedgerEntry_wallet_source_single_key', 'DuskLedgerEntry_wallet_source_multi_key',
    'DuskLedgerSourceEventClaim_single_event_key', 'DuskLedgerSourceEventClaim_multi_event_beneficiary_key',
    'DuskLedgerSourceEventClaim_sourceEventId_beneficiaryKey_idx'
  ];
  expected_triggers TEXT[] := ARRAY[
    'DuskLedgerEntry_immutable', 'DuskRewardPolicyVersion_immutable',
    'DuskLedgerSourceEvent_immutable', 'DuskLedgerSourceEventClaim_immutable',
    'DuskLedgerReversalRequest_immutable', 'DuskLedgerReversalResolution_immutable'
  ];
  observed TEXT[];
BEGIN
  SELECT array_agg(conname ORDER BY conname) INTO observed
  FROM pg_constraint
  WHERE conname = ANY(expected_constraints) AND convalidated;
  IF observed IS DISTINCT FROM (SELECT array_agg(name ORDER BY name) FROM unnest(expected_constraints) name) THEN
    RAISE EXCEPTION 'Dusk foundation CHECK catalog mismatch.';
  END IF;

  SELECT array_agg(c.relname ORDER BY c.relname) INTO observed
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'i' AND c.relname = ANY(expected_indexes);
  IF observed IS DISTINCT FROM (SELECT array_agg(name ORDER BY name) FROM unnest(expected_indexes) name) THEN
    RAISE EXCEPTION 'Dusk foundation index catalog mismatch.';
  END IF;
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY(expected_indexes) AND i.indisvalid AND i.indisready) <> cardinality(expected_indexes)
     OR (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY(expected_indexes) AND i.indpred IS NOT NULL) <> 4 THEN
    RAISE EXCEPTION 'Dusk foundation indexes are invalid or partial-index predicates are missing.';
  END IF;

  SELECT array_agg(t.tgname ORDER BY t.tgname) INTO observed
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname = ANY(expected_triggers)
    AND t.tgenabled = 'O' AND t.tgtype = 27;
  IF observed IS DISTINCT FROM (SELECT array_agg(name ORDER BY name) FROM unnest(expected_triggers) name) THEN
    RAISE EXCEPTION 'Dusk foundation immutable trigger catalog mismatch.';
  END IF;
END;
$$;
