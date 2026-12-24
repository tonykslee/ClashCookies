-- One war ID per logical war (clan + war start), shared by every guild that tracks the clan.
-- Additive: no existing row or sequence is changed (#2693).
CREATE TABLE "WarIdReservation" (
    "clanTag" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3) NOT NULL,
    "warId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WarIdReservation_pkey" PRIMARY KEY ("clanTag","warStartTime")
);

CREATE UNIQUE INDEX "WarIdReservation_warId_key" ON "WarIdReservation"("warId");
