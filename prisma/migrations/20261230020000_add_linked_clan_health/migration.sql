-- CreateTable
CREATE TABLE "LinkedClanHealth" (
    "clanTag" TEXT NOT NULL,
    "warLogConsoleOnly" BOOLEAN NOT NULL DEFAULT false,
    "lineupCapture" TEXT,
    "rosterSyncedAt" TIMESTAMP(3),
    "computedAt" TIMESTAMP(3),

    CONSTRAINT "LinkedClanHealth_pkey" PRIMARY KEY ("clanTag")
);
