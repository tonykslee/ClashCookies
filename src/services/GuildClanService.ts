import { prisma } from "../prisma";
import { normalizeClashTagWithHash } from "../helper/clashTag";

/** Bounds the Clash API load one server can add once these clans are polled. */
export const GUILD_CLAN_LIMIT = 10;

const GUILD_ID = /^[1-9]\d{16,19}$/;

export type GuildClanSummary = { clanTag: string; name: string | null };
export type GuildClanAddResult = "added" | "already_added" | "limit_reached" | "invalid_tag" | "invalid_guild";
export type GuildClanRemoveResult = "removed" | "not_found" | "invalid_tag" | "invalid_guild";

/**
 * Sole owner of `GuildClan`, the list of clans each server runs. Every read and write names one server.
 * `TrackedClan` remains the separate FWA registry; nothing here reads or writes it.
 */
export class GuildClanService {
  /** Purpose: list one server's clans in a stable order. */
  async list(guildId: string): Promise<GuildClanSummary[]> {
    if (!GUILD_ID.test(guildId)) return [];
    return prisma.guildClan.findMany({
      where: { guildId },
      select: { clanTag: true, name: true },
      orderBy: [{ createdAt: "asc" }, { clanTag: "asc" }],
    });
  }

  /** Purpose: add a clan to one server, holding the limit under concurrent calls. */
  async add(input: { guildId: string; clanTag: string; name?: string | null }): Promise<GuildClanAddResult> {
    const { guildId } = input;
    if (!GUILD_ID.test(guildId)) return "invalid_guild";
    const clanTag = normalizeClashTagWithHash(input.clanTag);
    if (!clanTag) return "invalid_tag";

    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`guild-clan:${guildId}`}))`;
      const existing = await tx.guildClan.findUnique({ where: { guildId_clanTag: { guildId, clanTag } } });
      if (existing) return "already_added";
      if ((await tx.guildClan.count({ where: { guildId } })) >= GUILD_CLAN_LIMIT) return "limit_reached";
      await tx.guildClan.create({ data: { guildId, clanTag, name: input.name?.trim() || null } });
      return "added";
    });
  }

  /** Purpose: remove a clan from one server only. */
  async remove(input: { guildId: string; clanTag: string }): Promise<GuildClanRemoveResult> {
    const { guildId } = input;
    if (!GUILD_ID.test(guildId)) return "invalid_guild";
    const clanTag = normalizeClashTagWithHash(input.clanTag);
    if (!clanTag) return "invalid_tag";
    const { count } = await prisma.guildClan.deleteMany({ where: { guildId, clanTag } });
    return count > 0 ? "removed" : "not_found";
  }
}
