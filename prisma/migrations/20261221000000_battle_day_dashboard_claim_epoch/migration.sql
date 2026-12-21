BEGIN;
ALTER TYPE "TrackedMessageFeatureType" ADD VALUE 'FWA_BATTLE_DAY_DASHBOARD';
ALTER TYPE "SyncReactionObservationPhase" ADD VALUE 'CLAIM_EPOCH';
ALTER TABLE "SyncReactionHistory" ALTER COLUMN "syncTime" DROP NOT NULL;
ALTER TABLE "SyncReactionHistory" ADD CONSTRAINT "SyncReactionHistory_claim_epoch_time_check"
  CHECK (("syncTime" IS NULL) = ("observationPhase"::text = 'CLAIM_EPOCH'));
COMMIT;
