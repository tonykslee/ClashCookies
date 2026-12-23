import { BanTargetKind, type BanRecord, type Prisma } from "@prisma/client";
import { prisma } from "../prisma";

/** The player tag or Discord user a ban lookup is about. */
export type BanTarget = { targetKind: BanTargetKind; playerTag?: string | null; discordUserId?: string | null };

/**
 * Stored evidence ban decisions and lists read. A ban is active for a guild while it is not removed and has
 * no expiry or one after `now`. Rows come back as persisted; callers pass normalized values.
 */
export interface BanEvidenceReader {
  /** The most recently updated active ban on the target. A writer passes its transaction as `db`. */
  findActiveBan(guildId: string, target: BanTarget, now: Date, db?: Prisma.TransactionClient): Promise<BanRecord | null>;
  /** Every active ban, newest first. */
  listActiveBans(guildId: string, now: Date): Promise<BanRecord[]>;
  findTrackedClan(clanTag: string): Promise<{ tag: string; name: string | null } | null>;
  findPlayerLinkOwner(playerTag: string): Promise<{ discordUserId: string | null } | null>;
  listPlayerCurrentNames(playerTags: string[]): Promise<Array<{ playerTag: string; playerName: string | null }>>;
  /** Links matching either filter, oldest first. */
  listPlayerLinks(input: {
    playerTags: string[];
    discordUserIds: string[];
  }): Promise<Array<{ playerTag: string; discordUserId: string | null; playerName: string | null }>>;
}

function activeAt(now: Date) {
  return { removedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/** Purpose: match every active ban on one player or Discord user in a guild. */
export function activeTargetBanWhere(guildId: string, target: BanTarget, now: Date) {
  const subject =
    target.targetKind === BanTargetKind.PLAYER
      ? { playerTag: String(target.playerTag ?? "") }
      : { discordUserId: String(target.discordUserId ?? "") };
  return { guildId, targetKind: target.targetKind, ...subject, ...activeAt(now) };
}

/** Purpose: the Prisma queries behind ban evidence, one per method. */
export class PrismaBanEvidenceReader implements BanEvidenceReader {
  /** Purpose: load the current active ban on one player or Discord user. */
  findActiveBan(guildId: string, target: BanTarget, now: Date, db: Prisma.TransactionClient = prisma) {
    return db.banRecord.findFirst({
      where: activeTargetBanWhere(guildId, target, now),
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    });
  }

  /** Purpose: load a guild's active bans for listing. */
  listActiveBans(guildId: string, now: Date) {
    return prisma.banRecord.findMany({
      where: { guildId, ...activeAt(now) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  }

  /** Purpose: load the tracked clan a ban is attributed to. */
  findTrackedClan(clanTag: string) {
    return prisma.trackedClan.findUnique({ where: { tag: clanTag }, select: { tag: true, name: true } });
  }

  /** Purpose: load the Discord user linked to a player. */
  findPlayerLinkOwner(playerTag: string) {
    return prisma.playerLink.findUnique({ where: { playerTag }, select: { discordUserId: true } });
  }

  /** Purpose: load cached player names for ban display. */
  listPlayerCurrentNames(playerTags: string[]) {
    return prisma.playerCurrent.findMany({
      where: { playerTag: { in: playerTags } },
      select: { playerTag: true, playerName: true },
    });
  }

  /** Purpose: load links by player tag and by Discord user for ban display. */
  listPlayerLinks(input: { playerTags: string[]; discordUserIds: string[] }) {
    const { playerTags, discordUserIds } = input;
    return prisma.playerLink.findMany({
      where:
        playerTags.length > 0 && discordUserIds.length > 0
          ? { OR: [{ playerTag: { in: playerTags } }, { discordUserId: { in: discordUserIds } }] }
          : playerTags.length > 0
            ? { playerTag: { in: playerTags } }
            : { discordUserId: { in: discordUserIds } },
      orderBy: [{ createdAt: "asc" }, { playerTag: "asc" }],
      select: { playerTag: true, discordUserId: true, playerName: true, createdAt: true },
    });
  }
}
