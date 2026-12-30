-- CreateTable
CREATE TABLE "PlatformPolicyGuild" (
    "guildId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL,
    "joined" BOOLEAN NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "errorCategory" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformPolicyGuild_pkey" PRIMARY KEY ("guildId")
);
