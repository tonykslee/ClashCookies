-- Additive evidence table for matchmaking evidence collection (#2297). No existing table or row is changed.
-- Rollback is disabling FWA_MATCHUP_CAPTURE_ENABLED; the table and its rows are intentionally retained.

-- CreateTable
CREATE TABLE "FwaMatchupSighting" (
    "id" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "opponentTag" TEXT NOT NULL,
    "observationId" TEXT NOT NULL,
    "captureSchemaVersion" TEXT NOT NULL,
    "sourceContractVersion" TEXT NOT NULL,
    "exactWarBindingStatus" TEXT NOT NULL,
    "previousFetchAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "fetchCount" INTEGER NOT NULL DEFAULT 1,
    "maxGapSeconds" INTEGER NOT NULL DEFAULT 0,
    "sealedAt" TIMESTAMP(3),
    "sealReason" TEXT,
    "clanInCatalog" BOOLEAN NOT NULL,
    "clanCatalogWeightSubmitDate" TIMESTAMP(3),
    "clanCatalogEstimatedWeight" INTEGER,
    "opponentInCatalog" BOOLEAN NOT NULL,
    "opponentCatalogWeightSubmitDate" TIMESTAMP(3),
    "opponentCatalogEstimatedWeight" INTEGER,
    "opponentRegistryStatus" TEXT NOT NULL,
    "opponentRegistrySource" TEXT,
    "opponentRegistryFirstSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FwaMatchupSighting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FwaMatchupSighting_clanTag_firstSeenAt_idx" ON "FwaMatchupSighting"("clanTag", "firstSeenAt");

-- CreateIndex
CREATE INDEX "FwaMatchupSighting_opponentTag_firstSeenAt_idx" ON "FwaMatchupSighting"("opponentTag", "firstSeenAt");

-- CreateIndex
CREATE INDEX "FwaMatchupSighting_firstSeenAt_idx" ON "FwaMatchupSighting"("firstSeenAt");

-- CreateIndex
CREATE INDEX "FwaMatchupSighting_observationId_idx" ON "FwaMatchupSighting"("observationId");

-- AddForeignKey
ALTER TABLE "FwaMatchupSighting" ADD CONSTRAINT "FwaMatchupSighting_observationId_fkey" FOREIGN KEY ("observationId") REFERENCES "FwaWarMembersObservation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
