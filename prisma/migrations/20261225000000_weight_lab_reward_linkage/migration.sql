CREATE TABLE "WeightLabRewardNonce" (
  "nonceHash" CHAR(64) NOT NULL,
  "identityId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  CONSTRAINT "WeightLabRewardNonce_pkey" PRIMARY KEY ("nonceHash"),
  CONSTRAINT "WeightLabRewardNonce_expiry_check" CHECK ("expiresAt" > "createdAt"),
  CONSTRAINT "WeightLabRewardNonce_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "WeightLabRewardNonce_identityId_expiresAt_idx" ON "WeightLabRewardNonce"("identityId", "expiresAt");

CREATE TABLE "WeightLabRewardLink" (
  "receiptId" VARCHAR(128) NOT NULL,
  "evidenceId" VARCHAR(128) NOT NULL,
  "identityId" UUID NOT NULL,
  "playerRef" CHAR(64) NOT NULL,
  "nonceHash" CHAR(64) NOT NULL,
  "consentedAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "lastAttemptAt" TIMESTAMP(3),
  "claimClosedAt" TIMESTAMP(3),
  "admittedClaim" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WeightLabRewardLink_pkey" PRIMARY KEY ("receiptId"),
  CONSTRAINT "WeightLabRewardLink_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WeightLabRewardLink_revocation_check" CHECK ("revokedAt" IS NULL OR "revokedAt" >= "consentedAt")
);
CREATE UNIQUE INDEX "WeightLabRewardLink_nonceHash_key" ON "WeightLabRewardLink"("nonceHash");
CREATE INDEX "WeightLabRewardLink_identityId_playerRef_idx" ON "WeightLabRewardLink"("identityId", "playerRef");

CREATE TABLE "WeightLabRewardObservation" (
  "id" TEXT NOT NULL,
  "receiptId" VARCHAR(128) NOT NULL,
  "identityId" UUID NOT NULL,
  "playerRef" CHAR(64) NOT NULL,
  "evidenceDigest" CHAR(64) NOT NULL,
  "capturedAt" TIMESTAMP(3) NOT NULL,
  "measuredWeight" INTEGER NOT NULL,
  "rewardWeek" DATE NOT NULL,
  "rewarded" BOOLEAN NOT NULL DEFAULT false,
  "ledgerEntryId" TEXT,
  "admissionClaimId" VARCHAR(128),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WeightLabRewardObservation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WeightLabRewardObservation_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "WeightLabRewardLink"("receiptId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WeightLabRewardObservation_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WeightLabRewardObservation_ledgerEntryId_fkey" FOREIGN KEY ("ledgerEntryId") REFERENCES "DuskLedgerEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WeightLabRewardObservation_weight_check" CHECK ("measuredWeight" > 0),
  CONSTRAINT "WeightLabRewardObservation_week_check" CHECK (EXTRACT(ISODOW FROM "rewardWeek") = 1),
  CONSTRAINT "WeightLabRewardObservation_reward_shape_check" CHECK (("rewarded" AND "ledgerEntryId" IS NOT NULL) OR (NOT "rewarded" AND "ledgerEntryId" IS NULL))
);
CREATE UNIQUE INDEX "WeightLabRewardObservation_playerRef_evidenceDigest_key" ON "WeightLabRewardObservation"("playerRef", "evidenceDigest");
CREATE UNIQUE INDEX "WeightLabRewardObservation_ledgerEntryId_key" ON "WeightLabRewardObservation"("ledgerEntryId");
CREATE UNIQUE INDEX "WeightLabRewardObservation_admissionClaimId_key" ON "WeightLabRewardObservation"("admissionClaimId");
CREATE INDEX "WeightLabReward_identity_week_reward_player_idx" ON "WeightLabRewardObservation"("identityId", "rewardWeek", "rewarded", "playerRef");
CREATE INDEX "WeightLabReward_player_capture_idx" ON "WeightLabRewardObservation"("playerRef", "capturedAt");
CREATE INDEX "WeightLabReward_player_weight_idx" ON "WeightLabRewardObservation"("playerRef", "measuredWeight");
CREATE INDEX "WeightLabReward_player_week_reward_idx" ON "WeightLabRewardObservation"("playerRef", "rewardWeek", "rewarded");
