ALTER TABLE "TransferSwap"
  ADD COLUMN "paidRewardAtAcceptance" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "paidRewardStartsAt" TIMESTAMP(3),
  ADD COLUMN "rewardPolicyVersion" TEXT;

CREATE INDEX "TransferSwap_paid_reward_lookup_idx"
  ON "TransferSwap"("guildId", "paidRewardAtAcceptance", "acceptedAt");
