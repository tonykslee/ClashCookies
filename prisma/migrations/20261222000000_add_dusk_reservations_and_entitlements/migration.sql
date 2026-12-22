BEGIN;
SET LOCAL search_path = public;

-- Held Duskits stay in the balance but cannot be debited. The CHECK covers every writer,
-- including manual SQL and an older image that only tests "balance >= amount".
ALTER TABLE "DuskWallet"
  ADD COLUMN "reservedBalance" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "DuskWallet_reserved_within_balance"
    CHECK ("reservedBalance" >= 0 AND "reservedBalance" <= "balance");

CREATE TYPE "DuskReservationState" AS ENUM ('HELD', 'SETTLED', 'RELEASED');
CREATE TYPE "DuskEntitlementState" AS ENUM ('PENDING', 'ACTIVE', 'FAILED', 'CONSUMED', 'REVOKED');

CREATE TABLE "DuskWalletReservation" (
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "walletId" UUID NOT NULL,
  "amount" INTEGER NOT NULL,
  "state" "DuskReservationState" NOT NULL DEFAULT 'HELD',
  "sourceEventType" VARCHAR(64) NOT NULL,
  "sourceEventId" VARCHAR(128) NOT NULL,
  "idempotencyKey" VARCHAR(128) NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "settlementEntryId" TEXT,
  "resolutionReason" VARCHAR(500),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "DuskWalletReservation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DuskWalletReservation_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "DuskWalletReservation_resolution_shape" CHECK (
    ("state" = 'HELD' AND "resolvedAt" IS NULL AND "settlementEntryId" IS NULL AND "resolutionReason" IS NULL)
    OR ("state" = 'SETTLED' AND "resolvedAt" IS NOT NULL)
    OR ("state" = 'RELEASED' AND "resolvedAt" IS NOT NULL AND "settlementEntryId" IS NULL)
  ),
  CONSTRAINT "DuskWalletReservation_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId") REFERENCES "DuskWallet"("walletId", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DuskWalletReservation_entry_wallet_guild_fkey"
    FOREIGN KEY ("settlementEntryId", "guildId", "walletId") REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DuskWalletReservation_walletId_idempotencyKey_key"
  ON "DuskWalletReservation"("walletId", "idempotencyKey");
CREATE UNIQUE INDEX "DuskWalletReservation_walletId_source_key"
  ON "DuskWalletReservation"("walletId", "sourceEventType", "sourceEventId");
CREATE UNIQUE INDEX "DuskWalletReservation_settlementEntry_key"
  ON "DuskWalletReservation"("settlementEntryId", "guildId", "walletId");
CREATE UNIQUE INDEX "DuskWalletReservation_id_guildId_walletId_key"
  ON "DuskWalletReservation"("id", "guildId", "walletId");

CREATE TABLE "DuskEntitlement" (
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "walletId" UUID NOT NULL,
  "itemKey" VARCHAR(64) NOT NULL,
  "roleId" VARCHAR(32) NOT NULL,
  "state" "DuskEntitlementState" NOT NULL DEFAULT 'PENDING',
  "reservationId" TEXT NOT NULL,
  "requestId" VARCHAR(128) NOT NULL,
  "grantAttemptedAt" TIMESTAMP(3),
  "grantRejectedAt" TIMESTAMP(3),
  "activatedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "endReason" VARCHAR(500),
  "endedByIdentityId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskEntitlement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DuskEntitlement_rejection_follows_attempt"
    CHECK ("grantRejectedAt" IS NULL OR "grantAttemptedAt" IS NOT NULL),
  CONSTRAINT "DuskEntitlement_reservation_fkey"
    FOREIGN KEY ("reservationId", "guildId", "walletId") REFERENCES "DuskWalletReservation"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DuskEntitlement_endedByIdentityId_fkey"
    FOREIGN KEY ("endedByIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DuskEntitlement_reservation_key"
  ON "DuskEntitlement"("reservationId", "guildId", "walletId");
CREATE UNIQUE INDEX "DuskEntitlement_walletId_requestId_key"
  ON "DuskEntitlement"("walletId", "requestId");
-- One open entitlement per member and item. Different items stack independently.
CREATE UNIQUE INDEX "DuskEntitlement_open_item_key"
  ON "DuskEntitlement"("walletId", "itemKey") WHERE "state" IN ('PENDING', 'ACTIVE');

-- The wallet's held total is owned by the database, so it cannot drift from the reservations.
CREATE FUNCTION "dusk_reservation_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Dusk reservations cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."state" <> 'HELD' THEN RAISE EXCEPTION 'A Dusk reservation must start HELD'; END IF;
    UPDATE "DuskWallet" SET "reservedBalance" = "reservedBalance" + NEW."amount" WHERE "walletId" = NEW."walletId";
    RETURN NEW;
  END IF;
  IF (NEW."id", NEW."guildId", NEW."walletId", NEW."amount", NEW."sourceEventType", NEW."sourceEventId",
      NEW."idempotencyKey", NEW."reason", NEW."createdAt")
    IS DISTINCT FROM
     (OLD."id", OLD."guildId", OLD."walletId", OLD."amount", OLD."sourceEventType", OLD."sourceEventId",
      OLD."idempotencyKey", OLD."reason", OLD."createdAt") THEN
    RAISE EXCEPTION 'Dusk reservation terms are immutable';
  END IF;
  IF OLD."state" = 'HELD' AND NEW."state" <> 'HELD' THEN
    UPDATE "DuskWallet" SET "reservedBalance" = "reservedBalance" - OLD."amount" WHERE "walletId" = OLD."walletId";
    RETURN NEW;
  END IF;
  -- The only later write attaches the spend to a settled hold, in the same transaction.
  IF OLD."state" = 'SETTLED' AND NEW."state" = 'SETTLED' AND OLD."settlementEntryId" IS NULL
    AND NEW."settlementEntryId" IS NOT NULL
    AND (NEW."resolutionReason", NEW."resolvedAt") IS NOT DISTINCT FROM (OLD."resolutionReason", OLD."resolvedAt") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Dusk reservation is already resolved';
END;
$$;
CREATE TRIGGER "DuskWalletReservation_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "DuskWalletReservation"
FOR EACH ROW EXECUTE FUNCTION "dusk_reservation_guard"();

-- The held total equals the HELD reservations at commit, including after a direct wallet write.
CREATE FUNCTION "dusk_wallet_held_total_check"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "DuskWallet" w
    WHERE w."walletId" = NEW."walletId" AND w."reservedBalance" <> (
      SELECT COALESCE(SUM(r."amount"), 0) FROM "DuskWalletReservation" r
      WHERE r."walletId" = w."walletId" AND r."state" = 'HELD'
    )
  ) THEN
    RAISE EXCEPTION 'A Dusk wallet held total must equal its HELD reservations';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "DuskWallet_held_total_check"
AFTER INSERT OR UPDATE OF "reservedBalance" ON "DuskWallet"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "dusk_wallet_held_total_check"();

-- A hold behind a purchase can only be released by failing that purchase, which needs proof of non-delivery.
CREATE FUNCTION "dusk_reservation_release_check"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "DuskEntitlement" WHERE "reservationId" = NEW."id" AND "state" = 'PENDING') THEN
    RAISE EXCEPTION 'A pending Dusk entitlement keeps its reservation held';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "DuskWalletReservation_release_check"
AFTER UPDATE ON "DuskWalletReservation"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW."state" = 'RELEASED') EXECUTE FUNCTION "dusk_reservation_release_check"();

-- A settled hold must end the transaction with its own spend, identified by this reservation's ID.
CREATE FUNCTION "dusk_reservation_settlement_check"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "DuskWalletReservation" r
    JOIN "DuskLedgerEntry" e ON e."id" = r."settlementEntryId"
    WHERE r."id" = NEW."id" AND e."transactionType" = 'SPEND' AND e."amount" = -r."amount"
      AND e."sourceEventType" = 'dusk-reservation' AND e."sourceEventId" = r."id"
      AND e."idempotencyKey" = 'dusk-reservation:' || r."id"
  ) THEN
    RAISE EXCEPTION 'A settled Dusk reservation requires its matching spend';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "DuskWalletReservation_settlement_check"
AFTER UPDATE ON "DuskWalletReservation"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW."state" = 'SETTLED') EXECUTE FUNCTION "dusk_reservation_settlement_check"();

CREATE FUNCTION "dusk_entitlement_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Dusk entitlements cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."state" <> 'PENDING' THEN RAISE EXCEPTION 'A Dusk entitlement must start PENDING'; END IF;
    IF NEW."grantAttemptedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A Dusk entitlement must start before any grant attempt';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "DuskWalletReservation" WHERE "id" = NEW."reservationId" AND "state" = 'HELD'
    ) THEN
      RAISE EXCEPTION 'A new Dusk entitlement requires a held reservation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."id", NEW."guildId", NEW."walletId", NEW."itemKey", NEW."roleId", NEW."reservationId", NEW."requestId", NEW."createdAt")
    IS DISTINCT FROM
     (OLD."id", OLD."guildId", OLD."walletId", OLD."itemKey", OLD."roleId", OLD."reservationId", OLD."requestId", OLD."createdAt") THEN
    RAISE EXCEPTION 'Dusk entitlement terms are immutable';
  END IF;
  -- Delivery evidence is write-once, so a sent grant can never be relabelled as unsent.
  IF (OLD."grantAttemptedAt" IS NOT NULL AND NEW."grantAttemptedAt" IS DISTINCT FROM OLD."grantAttemptedAt")
    OR (OLD."grantRejectedAt" IS NOT NULL AND NEW."grantRejectedAt" IS DISTINCT FROM OLD."grantRejectedAt") THEN
    RAISE EXCEPTION 'Dusk grant evidence is immutable';
  END IF;
  IF (OLD."state" = 'PENDING' AND NEW."state" IN ('PENDING', 'ACTIVE', 'FAILED'))
    OR (OLD."state" = 'ACTIVE' AND NEW."state" IN ('CONSUMED', 'REVOKED')) THEN
    IF NEW."state" = 'ACTIVE' AND NOT EXISTS (
      SELECT 1 FROM "DuskWalletReservation" WHERE "id" = NEW."reservationId" AND "state" = 'SETTLED'
    ) THEN
      RAISE EXCEPTION 'An active Dusk entitlement requires a settled reservation';
    END IF;
    IF NEW."state" = 'FAILED' AND NOT EXISTS (
      SELECT 1 FROM "DuskWalletReservation" WHERE "id" = NEW."reservationId" AND "state" = 'RELEASED'
    ) THEN
      RAISE EXCEPTION 'A failed Dusk entitlement requires a released reservation';
    END IF;
    IF NEW."state" = 'FAILED' AND NEW."grantAttemptedAt" IS NOT NULL AND NEW."grantRejectedAt" IS NULL THEN
      RAISE EXCEPTION 'A failed Dusk entitlement requires proof the role was not delivered';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Dusk entitlement transition is not allowed';
END;
$$;
CREATE TRIGGER "DuskEntitlement_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "DuskEntitlement"
FOR EACH ROW EXECUTE FUNCTION "dusk_entitlement_guard"();
COMMIT;
