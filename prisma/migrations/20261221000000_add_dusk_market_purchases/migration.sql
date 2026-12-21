-- Dusk Market purchase state for the single agreed item (dedicated Duskits +1 entitlement).
-- Additive only: no existing table, row or ledger entry is changed. The ledger stays the sole money record;
-- this table records which purchase attempt owns a member's one entitlement slot and how far fulfilment got.
CREATE TYPE "DuskMarketPurchaseState" AS ENUM (
  'CHARGE_PENDING',
  'CHARGED',
  'GRANTING',
  'ACTIVE',
  'GRANT_FAILED',
  'GRANT_UNKNOWN',
  'NOT_CHARGED',
  'REVERSED'
);

CREATE TABLE "DuskMarketPurchase" (
  "id"            TEXT                      NOT NULL,
  "guildId"       TEXT                      NOT NULL,
  "identityId"    UUID                      NOT NULL,
  "walletId"      UUID                      NOT NULL,
  "requestId"     VARCHAR(128)              NOT NULL,
  "itemKey"       VARCHAR(64)               NOT NULL,
  "priceDuskits"  INTEGER                   NOT NULL,
  "roleId"        VARCHAR(32)               NOT NULL,
  "state"         "DuskMarketPurchaseState" NOT NULL,
  "chargeEntryId" TEXT,
  "detailCode"    VARCHAR(64),
  "createdAt"     TIMESTAMP(3)              NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3)              NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskMarketPurchase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DuskMarketPurchase_price_positive" CHECK ("priceDuskits" > 0),
  CONSTRAINT "DuskMarketPurchase_charge_evidence" CHECK (
    "state" IN ('CHARGE_PENDING', 'NOT_CHARGED') OR "chargeEntryId" IS NOT NULL
  ),
  CONSTRAINT "DuskMarketPurchase_wallet_fkey"
    FOREIGN KEY ("walletId", "guildId", "identityId")
    REFERENCES "DuskWallet"("walletId", "guildId", "identityId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DuskMarketPurchase_chargeEntry_fkey"
    FOREIGN KEY ("chargeEntryId", "guildId", "walletId")
    REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "DuskMarketPurchase_request_key"
  ON "DuskMarketPurchase"("guildId", "identityId", "requestId");
CREATE UNIQUE INDEX "DuskMarketPurchase_chargeEntryId_key"
  ON "DuskMarketPurchase"("chargeEntryId");
CREATE INDEX "DuskMarketPurchase_identity_createdAt_idx"
  ON "DuskMarketPurchase"("guildId", "identityId", "createdAt");

-- One slot per member per guild and item: every state except the two terminal "slot released" states holds it.
-- Prisma cannot express a partial unique index, so this lives only in migration SQL.
CREATE UNIQUE INDEX "DuskMarketPurchase_one_held_slot_key"
  ON "DuskMarketPurchase"("guildId", "identityId", "itemKey")
  WHERE "state" NOT IN ('NOT_CHARGED', 'REVERSED');

-- Purchases are never deleted, and only the fulfilment progress columns may change.
CREATE OR REPLACE FUNCTION "dusk_market_purchase_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Dusk market purchases are never deleted';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."guildId" IS DISTINCT FROM OLD."guildId"
    OR NEW."identityId" IS DISTINCT FROM OLD."identityId"
    OR NEW."walletId" IS DISTINCT FROM OLD."walletId"
    OR NEW."requestId" IS DISTINCT FROM OLD."requestId"
    OR NEW."itemKey" IS DISTINCT FROM OLD."itemKey"
    OR NEW."priceDuskits" IS DISTINCT FROM OLD."priceDuskits"
    OR NEW."roleId" IS DISTINCT FROM OLD."roleId"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR (OLD."chargeEntryId" IS NOT NULL AND NEW."chargeEntryId" IS DISTINCT FROM OLD."chargeEntryId") THEN
    RAISE EXCEPTION 'Dusk market purchase identity and charge evidence are immutable';
  END IF;
  IF OLD."state" IN ('NOT_CHARGED', 'REVERSED') AND NEW."state" IS DISTINCT FROM OLD."state" THEN
    RAISE EXCEPTION 'A released Dusk market purchase cannot change state';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "DuskMarketPurchase_guard"
BEFORE UPDATE OR DELETE ON "DuskMarketPurchase"
FOR EACH ROW EXECUTE FUNCTION "dusk_market_purchase_guard"();
