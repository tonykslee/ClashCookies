-- Pre-war FWA point balances seen on the points site, kept for every clan.
CREATE TABLE "FwaClanPointsBaseline" (
    "id" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "opponentTag" TEXT NOT NULL,
    "syncNumber" INTEGER NOT NULL,
    "balance" INTEGER NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FwaClanPointsBaseline_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FwaClanPointsBaseline_clanTag_syncNumber_opponentTag_key"
    ON "FwaClanPointsBaseline"("clanTag", "syncNumber", "opponentTag");
CREATE INDEX "FwaClanPointsBaseline_clanTag_observedAt_idx"
    ON "FwaClanPointsBaseline"("clanTag", "observedAt");
