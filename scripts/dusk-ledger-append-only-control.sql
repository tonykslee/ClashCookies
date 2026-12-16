\set ON_ERROR_STOP on
DO $$
DECLARE trigger_count integer;
BEGIN
  SELECT count(*) INTO trigger_count FROM pg_trigger t WHERE t.tgrelid = '"DuskLedgerEntry"'::regclass AND NOT t.tgisinternal;
  IF trigger_count <> 1 OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = '"DuskLedgerEntry"'::regclass AND t.tgname = 'DuskLedgerEntry_immutable' AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'control fixture must contain only the enabled intended ledger trigger';
  END IF;
END;
$$;
BEGIN;
INSERT INTO "DuskWallet" ("discordUserId", "balance", "updatedAt") VALUES ('tb1-ledger-user', 5, CURRENT_TIMESTAMP);
INSERT INTO "DuskLedgerEntry" ("id", "walletId", "amount", "transactionType", "beneficiaryMode", "sourceEventType", "sourceEventId", "idempotencyKey", "reason") VALUES
  ('tb1-control-update', 'tb1-ledger-user', 5, 'EARNING', 'SINGLE_RECIPIENT', 'TB1', 'control-update', 'tb1-control-update', 'initial'),
  ('tb1-control-delete', 'tb1-ledger-user', 5, 'EARNING', 'SINGLE_RECIPIENT', 'TB1', 'control-delete', 'tb1-control-delete', 'initial');
ALTER TABLE "DuskLedgerEntry" DISABLE TRIGGER "DuskLedgerEntry_immutable";
DO $$
DECLARE state text; message text; rejected boolean := false; affected integer; actual_amount integer;
BEGIN
  BEGIN
    UPDATE "DuskLedgerEntry" SET "amount" = 6, "reason" = 'control update persisted' WHERE "id" = 'tb1-control-update';
    GET DIAGNOSTICS affected = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
    IF state = 'P0001' AND message = 'Dusk ledger entries are append-only' THEN rejected := true;
    ELSE RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = format('control UPDATE raised unexpected SQLSTATE %s: %s', state, message); END IF;
  END;
  IF rejected THEN RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'control UPDATE protection assertion unexpectedly passed'; END IF;
  IF affected <> 1 THEN RAISE EXCEPTION 'control UPDATE affected % rows; expected 1', affected; END IF;
  SELECT "amount" INTO actual_amount FROM "DuskLedgerEntry" WHERE "id" = 'tb1-control-update';
  IF actual_amount <> 6 THEN RAISE EXCEPTION 'control UPDATE did not persist'; END IF;
  RAISE NOTICE 'CASE control_update=PASS rows=1 persisted=true';
  RAISE NOTICE 'CASE control_update_protection=REJECTED_AS_EXPECTED mutation_succeeded=true';
END;
$$;
DO $$
DECLARE state text; message text; rejected boolean := false; affected integer; remaining integer;
BEGIN
  BEGIN
    DELETE FROM "DuskLedgerEntry" WHERE "id" = 'tb1-control-delete';
    GET DIAGNOSTICS affected = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
    IF state = 'P0001' AND message = 'Dusk ledger entries are append-only' THEN rejected := true;
    ELSE RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = format('control DELETE raised unexpected SQLSTATE %s: %s', state, message); END IF;
  END;
  IF rejected THEN RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'control DELETE protection assertion unexpectedly passed'; END IF;
  IF affected <> 1 THEN RAISE EXCEPTION 'control DELETE affected % rows; expected 1', affected; END IF;
  SELECT count(*) INTO remaining FROM "DuskLedgerEntry" WHERE "id" = 'tb1-control-delete';
  IF remaining <> 0 THEN RAISE EXCEPTION 'control DELETE left row persisted'; END IF;
  RAISE NOTICE 'CASE control_delete=PASS rows=1 absent=true';
  RAISE NOTICE 'CASE control_delete_protection=REJECTED_AS_EXPECTED mutation_succeeded=true';
END;
$$;
COMMIT;
