\set ON_ERROR_STOP on
DO $$
DECLARE
  expected_names TEXT[] := ARRAY[
    'DuskLedgerEntry_immutable', 'DuskRewardPolicyVersion_immutable',
    'DuskLedgerSourceEvent_immutable', 'DuskLedgerSourceEventClaim_immutable',
    'DuskLedgerReversalRequest_immutable', 'DuskLedgerReversalResolution_immutable'
  ];
  observed_names TEXT[];
  observed_count INTEGER;
BEGIN
  SELECT array_agg(t.tgname ORDER BY t.tgname), count(*)
    INTO observed_names, observed_count
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND NOT t.tgisinternal
    AND t.tgname = ANY(expected_names) AND t.tgenabled = 'O' AND t.tgtype = 27;
  IF observed_count <> cardinality(expected_names)
     OR observed_names IS DISTINCT FROM (SELECT array_agg(name ORDER BY name) FROM unnest(expected_names) name) THEN
    RAISE EXCEPTION 'Expected all six original immutable Dusk triggers enabled after migration.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='dusk_ledger_entry_immutable' AND pg_get_functiondef(oid) LIKE '%Dusk ledger entries are append-only%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='dusk_policy_version_immutable' AND pg_get_functiondef(oid) LIKE '%Dusk policy versions are append-only%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='dusk_source_event_immutable' AND pg_get_functiondef(oid) LIKE '%Dusk source event claims are append-only%') THEN
    RAISE EXCEPTION 'Original Dusk immutable trigger function definitions changed.';
  END IF;
END;
$$;
