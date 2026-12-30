-- CreateTable
CREATE TABLE "BlacklistMemberTie" (
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "memberCount" INTEGER NOT NULL,
    "leaderMemberCount" INTEGER NOT NULL,
    "accountCount" INTEGER NOT NULL,
    "firstFoundAt" TIMESTAMP(3) NOT NULL,
    "lastConfirmedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlacklistMemberTie_pkey" PRIMARY KEY ("guildId","clanTag")
);

-- CreateTable
CREATE TABLE "BlacklistMemberTieCoverage" (
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlacklistMemberTieCoverage_pkey" PRIMARY KEY ("guildId","clanTag")
);

-- CreateTable
CREATE TABLE "BlacklistMemberTieCheck" (
    "clanTag" TEXT NOT NULL,
    "attemptDay" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "lastAttemptedAt" TIMESTAMP(3) NOT NULL,
    "lastSucceededAt" TIMESTAMP(3),
    "lastFailedAt" TIMESTAMP(3),
    "lastFailureCategory" TEXT,

    CONSTRAINT "BlacklistMemberTieCheck_pkey" PRIMARY KEY ("clanTag")
);
