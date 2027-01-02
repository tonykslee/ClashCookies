import { prisma } from "../../prisma";
import type { DiscordLevelProgressReadPort } from "./viewAdapters";
import { isValidDiscordLevelProgressXp } from "./contracts";

/** Read-only access to guild-local progress. It never creates identities, enrollment, wallets or progress rows. */
export const discordLevelProgressReader: DiscordLevelProgressReadPort = {
  async findIdentityId(discordUserId) {
    const binding = await prisma.duskIdentityBinding.findUnique({
      where: { discordUserId },
      select: { identityId: true },
    });
    return binding?.identityId ?? null;
  },
  async isEnrolled(guildId, identityId) {
    return Boolean(await prisma.duskGuildEnrollment.findUnique({
      where: { guildId_identityId: { guildId, identityId } },
      select: { guildId: true },
    }));
  },
  async readProgress(guildId, identityId) {
    const progress = await prisma.discordLevelProgress.findUnique({
      where: { guildId_identityId: { guildId, identityId } },
      select: { totalXp: true },
    });
    if (progress && !isValidDiscordLevelProgressXp(progress.totalXp)) {
      throw new Error("Stored Discord level progress violates its persistence invariants.");
    }
    return progress?.totalXp ?? null;
  },
  async readLeaderboard(guildId, limit) {
    const rows = await prisma.discordLevelProgress.findMany({
      where: { guildId },
      orderBy: [{ totalXp: "desc" }, { identityId: "asc" }],
      take: Math.min(10, Math.max(0, limit)),
      select: { totalXp: true, identity: { select: { binding: { select: { discordUserId: true } } } } },
    });
    return rows.map((row) => {
      if (!isValidDiscordLevelProgressXp(row.totalXp)) {
        throw new Error("Stored Discord leaderboard progress violates its persistence invariants.");
      }
      return { discordUserId: row.identity.binding?.discordUserId ?? null, totalXp: row.totalXp };
    });
  },
};
