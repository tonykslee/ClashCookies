-- TB8 expands shared clan identity into guild-local settings. Legacy columns stay
-- readable/writable through the compatibility adapter until an explicitly
-- verified ownership backfill is separately approved and applied.
BEGIN;

CREATE TABLE "TrackedClanGuildConfig" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "mailConfig" JSONB,
    "clanBadge" TEXT,
    "shortName" TEXT,
    "mailChannelId" TEXT,
    "logChannelId" TEXT,
    "leaderChannelId" TEXT,
    "chatChannelId" TEXT,
    "clanRoleId" TEXT,
    "leadRoleId" TEXT,
    "repRoleId" TEXT,
    "notifyChannelId" TEXT,
    "notifyRole" TEXT,
    "notifyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "fwaPoliceDmEnabled" BOOLEAN NOT NULL DEFAULT false,
    "fwaPoliceLogEnabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackedClanGuildConfig_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TrackedClanGuildConfig_clanTag_fkey"
      FOREIGN KEY ("clanTag") REFERENCES "TrackedClan"("tag") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TrackedClanGuildConfig_guildId_clanTag_key"
  ON "TrackedClanGuildConfig"("guildId", "clanTag");
CREATE UNIQUE INDEX "TrackedClanGuildConfig_guildId_repRoleId_key"
  ON "TrackedClanGuildConfig"("guildId", "repRoleId");
CREATE INDEX "TrackedClanGuildConfig_clanTag_idx"
  ON "TrackedClanGuildConfig"("clanTag");

-- Preserve existing reminder claims while moving their dedupe namespace to the owning guild.
-- Refuse any unexpected pre-existing target key rather than overwriting or dropping a claim.
-- Rollback boundary: pre-TB8 binaries query unprefixed keys and will miss these claims after
-- this rewrite. Do not start an old binary against the migrated database; it can resend due
-- reminders. This migration is forward-only after application processing resumes.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "ReminderFireLog" legacy
    JOIN "ReminderFireLog" target
      ON target."dedupeKey" = legacy."guildId" || '|' || legacy."dedupeKey"
     AND target."id" <> legacy."id"
  ) THEN
    RAISE EXCEPTION 'TB8 reminder dedupe key collision; refusing migration';
  END IF;
END $$;

UPDATE "ReminderFireLog"
SET "dedupeKey" = "guildId" || '|' || "dedupeKey";

COMMIT;
