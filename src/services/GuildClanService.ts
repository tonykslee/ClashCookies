import { prisma } from "../prisma";
import { normalizeClashTagWithHash } from "../helper/clashTag";

/** Bounds the Clash API load one server can add once these clans are polled. */
export const GUILD_CLAN_LIMIT = 10;

const GUILD_ID = /^[1-9]\d{16,19}$/;

export const GUILD_CLAN_TYPES = ["COMPETITIVE", "FWA"] as const;
export type GuildClanType = (typeof GUILD_CLAN_TYPES)[number];

export type GuildClanSummary = { clanTag: string; name: string | null; type: GuildClanType };
export type GuildClanAddResult = "added" | "type_changed" | "already_added" | "limit_reached" | "invalid_tag" | "invalid_guild";
export type GuildClanRemoveResult = "removed" | "not_found" | "invalid_tag" | "invalid_guild";

/**
 * Sole owner of `GuildClan`, the list of clans each server runs. Every read and write names one server.
 * `TrackedClan` remains the separate FWA registry; nothing here reads or writes it.
 */
export class GuildClanService {
  /** Purpose: list one server's clans in a stable order. */
  async list(guildId: string): Promise<GuildClanSummary[]> {
    if (!GUILD_ID.test(guildId)) return [];
    const rows = await prisma.guildClan.findMany({
      where: { guildId },
      select: { clanTag: true, name: true, type: true },
      orderBy: [{ createdAt: "asc" }, { clanTag: "asc" }],
    });
    // An unrecognized stored value reads as competitive, so it never turns FWA behavior on.
    return rows.map((row) => ({ ...row, type: row.type === "FWA" ? "FWA" : "COMPETITIVE" }));
  }

  /** Purpose: add a clan to one server or change its type, holding the limit under concurrent calls. */
  async add(input: { guildId: string; clanTag: string; type: GuildClanType; name?: string | null }): Promise<GuildClanAddResult> {
    const { guildId, type } = input;
    if (!GUILD_ID.test(guildId)) return "invalid_guild";
    const clanTag = normalizeClashTagWithHash(input.clanTag);
    if (!clanTag) return "invalid_tag";

    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`guild-clan:${guildId}`}))`;
      const existing = await tx.guildClan.findUnique({ where: { guildId_clanTag: { guildId, clanTag } } });
      if (existing) {
        if (existing.type === type) return "already_added";
        await tx.guildClan.update({ where: { guildId_clanTag: { guildId, clanTag } }, data: { type } });
        return "type_changed";
      }
      if ((await tx.guildClan.count({ where: { guildId } })) >= GUILD_CLAN_LIMIT) return "limit_reached";
      await tx.guildClan.create({ data: { guildId, clanTag, type, name: input.name?.trim() || null } });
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

export const guildClanService = new GuildClanService();
