-- One stored weekly quest per guild and member, so the pick and its threshold never change mid-week.
CREATE TABLE "DuskQuestAssignment" (
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "questId" TEXT NOT NULL,
    "threshold" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DuskQuestAssignment_pkey" PRIMARY KEY ("guildId","identityId","weekStart")
);
