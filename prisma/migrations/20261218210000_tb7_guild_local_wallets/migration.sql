BEGIN;
SET LOCAL search_path = public;

-- Fence every legacy accounting table before testing the empty-ledger premise.
-- Writers already in flight finish before these locks are granted and are then
-- included in the counts below; new writers wait until this transaction ends.
LOCK TABLE public."DuskLedgerEntry", public."DuskLedgerReversalRequest",
  public."DuskLedgerReversalResolution", public."DuskLedgerSourceEvent",
  public."DuskLedgerSourceEventClaim", public."DuskWallet",
  public."DuskRewardPolicyVersion" IN ACCESS EXCLUSIVE MODE;

-- TB7 intentionally has no legacy identity conversion. Any pre-existing accounting row
-- means the previously approved empty-ledger premise has changed and requires review.
DO $$
DECLARE
  table_name TEXT;
  row_count BIGINT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'DuskWallet',
    'DuskLedgerEntry',
    'DuskLedgerSourceEvent',
    'DuskLedgerSourceEventClaim',
    'DuskLedgerReversalRequest',
    'DuskLedgerReversalResolution',
    'DuskRewardPolicyVersion'
  ] LOOP
    EXECUTE format('SELECT count(*) FROM %I', table_name) INTO row_count;
    IF row_count <> 0 THEN
      RAISE EXCEPTION 'TB7 migration requires empty %. Found % row(s); stop for owner review.', table_name, row_count;
    END IF;
  END LOOP;
END;
$$;

CREATE TABLE "DuskIdentity" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskIdentity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DuskIdentityBinding" (
  "discordUserId" TEXT NOT NULL,
  "identityId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskIdentityBinding_pkey" PRIMARY KEY ("discordUserId"),
  CONSTRAINT "DuskIdentityBinding_identityId_key" UNIQUE ("identityId"),
  CONSTRAINT "DuskIdentityBinding_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Foundation only. Actual authenticated external-journal application/erasure is not activated here.
CREATE TABLE "DuskIdentityErasure" (
  "identityId" UUID NOT NULL,
  "journalSequence" BIGINT NOT NULL,
  "erasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskIdentityErasure_pkey" PRIMARY KEY ("identityId"),
  CONSTRAINT "DuskIdentityErasure_journalSequence_key" UNIQUE ("journalSequence"),
  CONSTRAINT "DuskIdentityErasure_journalSequence_positive" CHECK ("journalSequence" > 0),
  CONSTRAINT "DuskIdentityErasure_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Wallets become (guild, opaque identity) scoped. The table is guaranteed empty above.
ALTER TABLE "DuskLedgerEntry" DROP CONSTRAINT "DuskLedgerEntry_walletId_fkey";
ALTER TABLE "DuskLedgerSourceEventClaim" DROP CONSTRAINT "DuskLedgerSourceEventClaim_walletId_fkey";
ALTER TABLE "DuskLedgerReversalRequest" DROP CONSTRAINT "DuskLedgerReversalRequest_walletId_fkey";
ALTER TABLE "DuskWallet" DROP CONSTRAINT "DuskWallet_pkey";
ALTER TABLE "DuskWallet" DROP COLUMN "discordUserId";
ALTER TABLE "DuskWallet"
  ADD COLUMN "walletId" UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN "guildId" TEXT NOT NULL,
  ADD COLUMN "identityId" UUID NOT NULL,
  ADD CONSTRAINT "DuskWallet_pkey" PRIMARY KEY ("walletId"),
  ADD CONSTRAINT "DuskWallet_guildId_identityId_key" UNIQUE ("guildId", "identityId"),
  ADD CONSTRAINT "DuskWallet_walletId_guildId_key" UNIQUE ("walletId", "guildId"),
  ADD CONSTRAINT "DuskWallet_walletId_guildId_identityId_key" UNIQUE ("walletId", "guildId", "identityId"),
  ADD CONSTRAINT "DuskWallet_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Drop dependent partial indexes before replacing the free-form beneficiary key.
DROP INDEX "DuskLedgerEntry_wallet_source_single_key";
DROP INDEX "DuskLedgerEntry_wallet_source_multi_key";
DROP INDEX "DuskLedgerSourceEventClaim_sourceEventId_beneficiaryKey_idx";
DROP INDEX "DuskLedgerSourceEventClaim_single_event_key";
DROP INDEX "DuskLedgerSourceEventClaim_multi_event_beneficiary_key";

ALTER TABLE "DuskLedgerEntry"
  DROP CONSTRAINT "DuskLedgerEntry_beneficiary_shape",
  DROP COLUMN "beneficiaryKey",
  DROP COLUMN "attribution",
  DROP COLUMN "actorDiscordUserId",
  ALTER COLUMN "walletId" TYPE UUID USING "walletId"::UUID,
  ADD COLUMN "guildId" TEXT NOT NULL,
  ADD COLUMN "beneficiaryIdentityId" UUID,
  ADD COLUMN "actorIdentityId" UUID,
  ADD CONSTRAINT "DuskLedgerEntry_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId") REFERENCES "DuskWallet"("walletId", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerEntry_id_guild_wallet_key" UNIQUE ("id", "guildId", "walletId"),
  ADD CONSTRAINT "DuskLedgerEntry_reversal_wallet_guild_fkey"
    FOREIGN KEY ("reversalOfId", "guildId", "walletId") REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerEntry_beneficiaryIdentityId_fkey"
    FOREIGN KEY ("beneficiaryIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerEntry_beneficiary_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId", "beneficiaryIdentityId")
    REFERENCES "DuskWallet"("walletId", "guildId", "identityId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerEntry_actorIdentityId_fkey"
    FOREIGN KEY ("actorIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerEntry_beneficiary_shape" CHECK (
    ("transactionType" = 'EARNING' AND (
      ("beneficiaryMode" = 'SINGLE_RECIPIENT' AND "beneficiaryIdentityId" IS NULL)
      OR ("beneficiaryMode" = 'MULTI_BENEFICIARY' AND "beneficiaryIdentityId" IS NOT NULL)
    ))
    OR ("transactionType" <> 'EARNING' AND "beneficiaryMode" IS NULL AND "beneficiaryIdentityId" IS NULL)
  );

ALTER TABLE "DuskLedgerEntry"
  ADD CONSTRAINT "DuskLedgerEntry_id_guildId_key" UNIQUE ("id", "guildId");

ALTER TABLE "DuskLedgerSourceEvent"
  ADD COLUMN "responsibleGuildId" TEXT NOT NULL,
  ADD CONSTRAINT "DuskLedgerSourceEvent_id_responsibleGuildId_key" UNIQUE ("id", "responsibleGuildId");

ALTER TABLE "DuskLedgerSourceEventClaim"
  DROP CONSTRAINT "DuskLedgerSourceEventClaim_sourceEventId_fkey",
  DROP CONSTRAINT "DuskLedgerSourceEventClaim_ledgerEntryId_fkey",
  DROP COLUMN "beneficiaryKey",
  ALTER COLUMN "walletId" TYPE UUID USING "walletId"::UUID,
  ADD COLUMN "guildId" TEXT NOT NULL,
  ADD COLUMN "beneficiaryIdentityId" UUID,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_event_guild_fkey"
    FOREIGN KEY ("sourceEventId", "guildId") REFERENCES "DuskLedgerSourceEvent"("id", "responsibleGuildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId") REFERENCES "DuskWallet"("walletId", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_entry_guild_fkey"
    FOREIGN KEY ("ledgerEntryId", "guildId") REFERENCES "DuskLedgerEntry"("id", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_entry_wallet_guild_fkey"
    FOREIGN KEY ("ledgerEntryId", "guildId", "walletId") REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_beneficiaryIdentityId_fkey"
    FOREIGN KEY ("beneficiaryIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_beneficiary_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId", "beneficiaryIdentityId")
    REFERENCES "DuskWallet"("walletId", "guildId", "identityId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DuskLedgerSourceEventClaim"
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_ledgerEntryId_guildId_key" UNIQUE ("ledgerEntryId", "guildId"),
  ADD CONSTRAINT "DuskLedgerSourceEventClaim_ledgerEntryId_guildId_walletId_key" UNIQUE ("ledgerEntryId", "guildId", "walletId");

ALTER TABLE "DuskLedgerReversalRequest"
  DROP CONSTRAINT "DuskLedgerReversalRequest_originalEntryId_fkey",
  DROP COLUMN "attribution",
  DROP COLUMN "actorDiscordUserId",
  ALTER COLUMN "walletId" TYPE UUID USING "walletId"::UUID,
  ADD COLUMN "guildId" TEXT NOT NULL,
  ADD COLUMN "actorIdentityId" UUID NOT NULL,
  ADD CONSTRAINT "DuskLedgerReversalRequest_wallet_guild_fkey"
    FOREIGN KEY ("walletId", "guildId") REFERENCES "DuskWallet"("walletId", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalRequest_originalEntry_guild_fkey"
    FOREIGN KEY ("originalEntryId", "guildId") REFERENCES "DuskLedgerEntry"("id", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalRequest_originalEntry_wallet_guild_fkey"
    FOREIGN KEY ("originalEntryId", "guildId", "walletId") REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalRequest_actorIdentityId_fkey"
    FOREIGN KEY ("actorIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalRequest_id_guildId_key" UNIQUE ("id", "guildId"),
  ADD CONSTRAINT "DuskLedgerReversalRequest_id_guildId_walletId_key" UNIQUE ("id", "guildId", "walletId");

ALTER TABLE "DuskLedgerReversalResolution"
  DROP CONSTRAINT "DuskLedgerReversalResolution_reversalRequestId_fkey",
  DROP CONSTRAINT "DuskLedgerReversalResolution_resolutionEntryId_fkey",
  DROP COLUMN "actorDiscordUserId",
  ADD COLUMN "guildId" TEXT NOT NULL,
  ADD COLUMN "walletId" UUID NOT NULL,
  ADD COLUMN "actorIdentityId" UUID NOT NULL,
  ADD CONSTRAINT "DuskLedgerReversalResolution_request_guild_fkey"
    FOREIGN KEY ("reversalRequestId", "guildId") REFERENCES "DuskLedgerReversalRequest"("id", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalResolution_request_wallet_guild_fkey"
    FOREIGN KEY ("reversalRequestId", "guildId", "walletId") REFERENCES "DuskLedgerReversalRequest"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalResolution_entry_guild_fkey"
    FOREIGN KEY ("resolutionEntryId", "guildId") REFERENCES "DuskLedgerEntry"("id", "guildId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalResolution_entry_wallet_guild_fkey"
    FOREIGN KEY ("resolutionEntryId", "guildId", "walletId") REFERENCES "DuskLedgerEntry"("id", "guildId", "walletId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalResolution_actorIdentityId_fkey"
    FOREIGN KEY ("actorIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "DuskLedgerReversalResolution_reversalRequestId_guildId_key" UNIQUE ("reversalRequestId", "guildId"),
  ADD CONSTRAINT "DuskLedgerReversalResolution_request_guild_wallet_key" UNIQUE ("reversalRequestId", "guildId", "walletId"),
  ADD CONSTRAINT "DuskLedgerReversalResolution_resolutionEntryId_guildId_key" UNIQUE ("resolutionEntryId", "guildId");

ALTER TABLE "DuskRewardPolicyVersion"
  DROP COLUMN "createdByDiscordUserId",
  ADD COLUMN "createdByIdentityId" UUID,
  ADD CONSTRAINT "DuskRewardPolicyVersion_createdByIdentityId_fkey"
    FOREIGN KEY ("createdByIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_single_key"
  ON "DuskLedgerEntry"("walletId", "sourceEventType", "sourceEventId")
  WHERE "beneficiaryIdentityId" IS NULL;
CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_multi_key"
  ON "DuskLedgerEntry"("walletId", "sourceEventType", "sourceEventId", "beneficiaryIdentityId")
  WHERE "beneficiaryIdentityId" IS NOT NULL;
CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_single_event_key"
  ON "DuskLedgerSourceEventClaim"("sourceEventId")
  WHERE "beneficiaryIdentityId" IS NULL;
CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_multi_event_beneficiary_key"
  ON "DuskLedgerSourceEventClaim"("sourceEventId", "beneficiaryIdentityId")
  WHERE "beneficiaryIdentityId" IS NOT NULL;
CREATE INDEX "DuskLedgerSourceEventClaim_source_beneficiary_idx"
  ON "DuskLedgerSourceEventClaim"("sourceEventId", "beneficiaryIdentityId");

CREATE OR REPLACE FUNCTION "dusk_identity_erasure_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Dusk identity erasure projections are append-only';
END;
$$;

CREATE TRIGGER "DuskIdentityErasure_immutable"
BEFORE UPDATE OR DELETE ON "DuskIdentityErasure"
FOR EACH ROW EXECUTE FUNCTION "dusk_identity_erasure_immutable"();

-- The six existing ledger/policy triggers are bound to unchanged table OIDs and are preserved.
COMMIT;
