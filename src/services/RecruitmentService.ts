import { platformGuildAccess } from "./PlatformGuildAccess";
import { Client } from "discord.js";
import { Prisma } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { normalizeClashTagBareInput } from "../helper/clashTag";
import { prisma } from "../prisma";
import { recruitmentCountdownReminderPreferenceService } from "./RecruitmentCountdownReminderPreferenceService";

export type RecruitmentPlatform = "discord" | "reddit" | "band";

export type RecruitmentTemplateRecord = {
  guildId: string;
  clanTag: string;
  platform: RecruitmentPlatform;
  subject: string | null;
  body: string;
  imageUrls: string[];
  updatedAt: Date;
};

export type RecruitmentCooldownRecord = {
  id: number;
  guildId: string;
  userId: string;
  clanTag: string;
  platform: RecruitmentPlatform;
  startedAt: Date;
  expiresAt: Date;
  reminded: boolean;
};

const PLATFORM_DURATION_MS: Record<RecruitmentPlatform, number> = {
  discord: 24 * 60 * 60 * 1000,
  band: 12 * 60 * 60 * 1000,
  reddit: 7 * 24 * 60 * 60 * 1000,
};

/** Purpose: normalize clan tag. */
export function normalizeClanTag(input: string): string {
  return normalizeClashTagBareInput(input);
}

/** Purpose: format clan tag. */
export function formatClanTag(tag: string): string {
  const normalized = normalizeClanTag(tag);
  return `#${normalized}`;
}

/** Purpose: get recruitment cooldown duration ms. */
export function getRecruitmentCooldownDurationMs(platform: RecruitmentPlatform): number {
  return PLATFORM_DURATION_MS[platform];
}

/** Purpose: parse recruitment platform. */
export function parseRecruitmentPlatform(input: string): RecruitmentPlatform | null {
  const value = input.trim().toLowerCase();
  if (value === "discord" || value === "reddit" || value === "band") {
    return value;
  }
  return null;
}

/** Purpose: parse image urls csv. */
export function parseImageUrlsCsv(input: string): string[] {
  if (!input.trim()) return [];
  return [...new Set(input.split(",").map((v) => v.trim()).filter(Boolean))];
}

/** Purpose: to image urls csv. */
export function toImageUrlsCsv(imageUrls: string[]): string {
  return imageUrls.join(", ");
}

/** Purpose: get recruitment template. */
export async function getRecruitmentTemplate(
  guildId: string,
  clanTag: string,
  platform: RecruitmentPlatform
): Promise<RecruitmentTemplateRecord | null> {
  const normalized = normalizeClanTag(clanTag);
  const rows = await prisma.$queryRaw<RecruitmentTemplateRecord[]>(
    Prisma.sql`
      SELECT
        "clanTag",
        "platform",
        "subject",
        "body",
        "imageUrls",
        "updatedAt"
      FROM "RecruitmentTemplate"
      WHERE
        "guildId" = ${guildId}
        AND
        "clanTag" = ${normalized}
        AND "platform" = ${platform}::"RecruitmentPlatform"
      LIMIT 1
    `
  );
  return rows[0] ?? null;
}

/** Purpose: upsert recruitment template. */
export async function upsertRecruitmentTemplate(input: {
  guildId: string;
  clanTag: string;
  platform: RecruitmentPlatform;
  subject?: string | null;
  body: string;
  imageUrls: string[];
}): Promise<void> {
  const normalized = normalizeClanTag(input.clanTag);
  await prisma.$executeRaw(
    Prisma.sql`
      INSERT INTO "RecruitmentTemplate"
        ("guildId", "clanTag", "platform", "subject", "requiredTH", "focus", "body", "imageUrls", "createdAt", "updatedAt")
      VALUES
        (${input.guildId}, ${normalized}, ${input.platform}::"RecruitmentPlatform", ${input.subject ?? null}, '', '', ${input.body}, ${input.imageUrls}::text[], NOW(), NOW())
      ON CONFLICT ("guildId", "clanTag", "platform")
      DO UPDATE SET
        "subject" = EXCLUDED."subject",
        "body" = EXCLUDED."body",
        "imageUrls" = EXCLUDED."imageUrls",
        "updatedAt" = NOW()
    `
  );
}

/** Purpose: get recruitment cooldown. */
export async function getRecruitmentCooldown(
  guildId: string,
  userId: string,
  clanTag: string,
  platform: RecruitmentPlatform
): Promise<RecruitmentCooldownRecord | null> {
  const normalized = normalizeClanTag(clanTag);
  const rows = await prisma.$queryRaw<RecruitmentCooldownRecord[]>(
    Prisma.sql`
      SELECT
        "id",
        "guildId",
        "userId",
        "clanTag",
        "platform",
        "startedAt",
        "expiresAt",
        "reminded"
      FROM "RecruitmentCooldown"
      WHERE
        "guildId" = ${guildId}
        AND "userId" = ${userId}
        AND "clanTag" = ${normalized}
        AND "platform" = ${platform}::"RecruitmentPlatform"
      LIMIT 1
    `
  );
  return rows[0] ?? null;
}

/** Purpose: start or reset recruitment cooldown. */
export async function startOrResetRecruitmentCooldown(input: {
  guildId: string;
  userId: string;
  clanTag: string;
  platform: RecruitmentPlatform;
  startedAt: Date;
  expiresAt: Date;
}): Promise<void> {
  const normalized = normalizeClanTag(input.clanTag);
  await prisma.$executeRaw(
    Prisma.sql`
      INSERT INTO "RecruitmentCooldown"
        ("guildId", "userId", "clanTag", "platform", "startedAt", "expiresAt", "reminded", "createdAt", "updatedAt")
      VALUES
        (${input.guildId}, ${input.userId}, ${normalized}, ${input.platform}::"RecruitmentPlatform", ${input.startedAt}, ${input.expiresAt}, false, NOW(), NOW())
      ON CONFLICT ("guildId", "userId", "clanTag", "platform")
      DO UPDATE SET
        "startedAt" = EXCLUDED."startedAt",
        "expiresAt" = EXCLUDED."expiresAt",
        "reminded" = false,
        "updatedAt" = NOW()
    `
  );
}

/** Purpose: list recruitment cooldowns for user. */
export async function listRecruitmentCooldownsForUser(
  guildId: string,
  userId: string
): Promise<RecruitmentCooldownRecord[]> {
  return prisma.$queryRaw<RecruitmentCooldownRecord[]>(
    Prisma.sql`
      SELECT
        "id",
        "guildId",
        "userId",
        "clanTag",
        "platform",
        "startedAt",
        "expiresAt",
        "reminded"
      FROM "RecruitmentCooldown"
      WHERE "guildId" = ${guildId} AND "userId" = ${userId}
      ORDER BY "expiresAt" ASC
    `
  );
}

/** Purpose: list recruitment cooldowns for user by clan tags. */
export async function listRecruitmentCooldownsForUserByClanTags(
  guildId: string,
  userId: string,
  clanTags: string[]
): Promise<RecruitmentCooldownRecord[]> {
  const normalized = [...new Set(clanTags.map(normalizeClanTag).filter(Boolean))];
  if (normalized.length === 0) return [];

  return prisma.$queryRaw<RecruitmentCooldownRecord[]>(
    Prisma.sql`
      SELECT
        "id",
        "guildId",
        "userId",
        "clanTag",
        "platform",
        "startedAt",
        "expiresAt",
        "reminded"
      FROM "RecruitmentCooldown"
      WHERE
        "guildId" = ${guildId}
        AND "userId" = ${userId}
        AND "clanTag" = ANY (${normalized}::text[])
      ORDER BY "clanTag" ASC, "platform" ASC
    `
  );
}

/** Purpose: get tracked clan name map by tags. */
export async function getTrackedClanNameMapByTags(
  clanTags: string[]
): Promise<Map<string, string>> {
  const normalized = [...new Set(clanTags.map(normalizeClanTag).filter(Boolean))];
  if (normalized.length === 0) return new Map();

  const rows = await prisma.trackedClan.findMany({
    where: {
      tag: {
        in: normalized.map((t) => `#${t}`),
      },
    },
    select: { tag: true, name: true },
  });

  return new Map(
    rows.map((row) => [normalizeClanTag(row.tag), row.name?.trim() || `#${normalizeClanTag(row.tag)}`])
  );
}

/** Purpose: process recruitment cooldown reminders. */
export async function processRecruitmentCooldownReminders(
  client: Client,
  guildId: string
): Promise<void> {
  if (!platformGuildAccess.allows(guildId)) return;
  const now = new Date();
  const dueRows = await prisma.$queryRaw<RecruitmentCooldownRecord[]>(
    Prisma.sql`
      SELECT
        "id",
        "guildId",
        "userId",
        "clanTag",
        "platform",
        "startedAt",
        "expiresAt",
        "reminded"
      FROM "RecruitmentCooldown"
      WHERE
        "guildId" = ${guildId}
        AND "expiresAt" <= ${now}
        AND "reminded" = false
      ORDER BY "expiresAt" ASC
    `
  );

  if (dueRows.length === 0) return;

  const clanNameByTag = await getTrackedClanNameMapByTags(dueRows.map((row) => row.clanTag));
  for (const row of dueRows) {
    const tag = normalizeClanTag(row.clanTag);
    const clanLabel = clanNameByTag.get(tag) ?? formatClanTag(tag);
    const remindersEnabled = await recruitmentCountdownReminderPreferenceService.isEnabled(
      guildId,
      row.userId,
    );
    if (!remindersEnabled) {
      console.info(
        `[recruitment] reminder skipped guild=${guildId} user=${row.userId} platform=${row.platform} clan=${formatClanTag(
          tag,
        )} reason=RECRUITMENT_REMINDER_MUTED`,
      );
      await prisma.$executeRaw(
        Prisma.sql`
          UPDATE "RecruitmentCooldown"
          SET "reminded" = true, "updatedAt" = NOW()
          WHERE "id" = ${row.id}
        `,
      );
      continue;
    }
    const message = `Your ${row.platform} recruitment cooldown for ${clanLabel} (${formatClanTag(
      tag
    )}) has expired.`;

    try {
      const user = await client.users.fetch(row.userId);
      if (!platformGuildAccess.allows(guildId)) return;
      await user.send(message);
    } catch (err) {
      console.warn(
        `[recruitment] reminder send failed user=${row.userId} platform=${row.platform} clan=${formatClanTag(
          tag
        )} error=${formatError(err)}`
      );
    }

    await prisma.$executeRaw(
      Prisma.sql`
        UPDATE "RecruitmentCooldown"
        SET "reminded" = true, "updatedAt" = NOW()
        WHERE "id" = ${row.id}
      `
    );
  }
}
