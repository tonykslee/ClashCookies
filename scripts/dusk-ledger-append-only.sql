\set ON_ERROR_STOP on
BEGIN;
INSERT INTO "DuskWallet" ("discordUserId", "balance", "updatedAt") VALUES ('tb1-ledger-user', 5, CURRENT_TIMESTAMP);
INSERT INTO "DuskLedgerEntry" ("id", "walletId", "amount", "transactionType", "beneficiaryMode", "sourceEventType", "sourceEventId", "idempotencyKey", "reason")
VALUES ('tb1-protected-update', 'tb1-ledger-user', 5, 'EARNING', 'SINGLE_RECIPIENT', 'TB1', 'protected-update', 'tb1-protected-update', 'initial');
INSERT INTO "DuskLedgerEntry" ("id", "walletId", "amount", "transactionType", "beneficiaryMode", "sourceEventType", "sourceEventId", "idempotencyKey", "reason")
VALUES ('tb1-protected-delete', 'tb1-ledger-user', 5, 'EARNING', 'SINGLE_RECIPIENT', 'TB1', 'protected-delete', 'tb1-protected-delete', 'initial');
DO $$
DECLARE found_entry text;
BEGIN
  SELECT "id" INTO found_entry FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-update' AND "amount" = 5 AND "reason" = 'initial';
  IF found_entry IS DISTINCT FROM 'tb1-protected-update' THEN RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'valid INSERT/readback failed'; END IF;
  RAISE NOTICE 'CASE insert_readback=PASS';
END;
$$;
COMMIT;

DO $$
DECLARE state text; message text; rejected boolean := false; actual_amount integer; actual_reason text;
BEGIN
  IF (SELECT count(*) FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-update') <> 1 THEN RAISE EXCEPTION 'UPDATE fixture row missing'; END IF;
  BEGIN
    UPDATE "DuskLedgerEntry" SET "amount" = 6, "reason" = 'attempted update' WHERE "id" = 'tb1-protected-update';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
    IF state = 'P0001' AND message = 'Dusk ledger entries are append-only' THEN rejected := true;
    ELSE RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = format('UPDATE raised unexpected SQLSTATE %s: %s', state, message); END IF;
  END;
  IF NOT rejected THEN RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'UPDATE protection assertion failed: mutation succeeded'; END IF;
  SELECT "amount", "reason" INTO actual_amount, actual_reason FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-update';
  IF actual_amount <> 5 OR actual_reason <> 'initial' THEN RAISE EXCEPTION 'UPDATE changed persisted data'; END IF;
  RAISE NOTICE 'CASE protected_update=PASS sqlstate=P0001 exact_message=true unchanged=true';
END;
$$;

DO $$
DECLARE state text; message text; rejected boolean := false;
BEGIN
  IF (SELECT count(*) FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-delete') <> 1 THEN RAISE EXCEPTION 'DELETE fixture row missing'; END IF;
  BEGIN
    DELETE FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-delete';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
    IF state = 'P0001' AND message = 'Dusk ledger entries are append-only' THEN rejected := true;
    ELSE RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = format('DELETE raised unexpected SQLSTATE %s: %s', state, message); END IF;
  END;
  IF NOT rejected THEN RAISE EXCEPTION USING ERRCODE = 'XX000', MESSAGE = 'DELETE protection assertion failed: mutation succeeded'; END IF;
  IF (SELECT count(*) FROM "DuskLedgerEntry" WHERE "id" = 'tb1-protected-delete') <> 1 THEN RAISE EXCEPTION 'DELETE changed persisted data'; END IF;
  RAISE NOTICE 'CASE protected_delete=PASS sqlstate=P0001 exact_message=true unchanged=true';
END;
$$;
