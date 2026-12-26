CREATE TABLE "GuildClanWar" (
    "clanTag" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3) NOT NULL,
    "warEndTime" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL,
    "teamSize" INTEGER NOT NULL,
    "attacksPerMember" INTEGER NOT NULL,
    "opponentTag" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuildClanWar_pkey" PRIMARY KEY ("clanTag","warStartTime")
);

CREATE TABLE "GuildClanWarMember" (
    "clanTag" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3) NOT NULL,
    "playerTag" TEXT NOT NULL,
    "playerName" TEXT,
    "mapPosition" INTEGER,
    "townHall" INTEGER,

    CONSTRAINT "GuildClanWarMember_pkey" PRIMARY KEY ("clanTag","warStartTime","playerTag")
);

CREATE TABLE "GuildClanWarAttack" (
    "clanTag" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3) NOT NULL,
    "playerTag" TEXT NOT NULL,
    "attackOrder" INTEGER NOT NULL,
    "defenderTag" TEXT,
    "defenderPosition" INTEGER,
    "defenderTownHall" INTEGER,
    "stars" INTEGER NOT NULL,
    "destruction" INTEGER NOT NULL,
    "firstSeenAt" TIMESTAMP(3),

    CONSTRAINT "GuildClanWarAttack_pkey" PRIMARY KEY ("clanTag","warStartTime","playerTag","attackOrder")
);
