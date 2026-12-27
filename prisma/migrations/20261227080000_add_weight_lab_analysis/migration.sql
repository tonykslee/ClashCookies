-- Additive: private Weight Lab history. No existing table changes.
CREATE TABLE "WeightLabAnalysis" (
    "id" TEXT NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "playerTag" TEXT NOT NULL,
    "exportCapturedAt" TIMESTAMP(3) NOT NULL,
    "measuredWeight" INTEGER NOT NULL,
    "goalWeight" INTEGER,
    "townHall" INTEGER NOT NULL,
    "village" JSONB NOT NULL,
    "calculatorVersion" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WeightLabAnalysis_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WeightLabAnalysis_discordUserId_playerTag_contentHash_key" ON "WeightLabAnalysis"("discordUserId", "playerTag", "contentHash");

CREATE INDEX "WeightLabAnalysis_discordUserId_playerTag_createdAt_idx" ON "WeightLabAnalysis"("discordUserId", "playerTag", "createdAt");
