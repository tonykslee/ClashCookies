import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

const PLAYER_LINK_SELECT = {
  playerTag: true,
  discordUserId: true,
  discordUsername: true,
  playerName: true,
  linkSource: true,
  verificationStatus: true,
  verificationMethod: true,
  verifiedAt: true,
  verifiedByDiscordUserId: true,
  lastVerifiedAt: true,
  verificationFailureReason: true,
  importBatchKey: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PlayerLinkSelect;

const TRACKED_CLAN_SELECT = {
  tag: true,
  name: true,
  shortName: true,
  clanRoleId: true,
  leadRoleId: true,
} satisfies Prisma.TrackedClanSelect;

type PlayerLinkRow = Prisma.PlayerLinkGetPayload<{ select: typeof PLAYER_LINK_SELECT }>;
type TrackedClanRow = Prisma.TrackedClanGetPayload<{ select: typeof TRACKED_CLAN_SELECT }>;

/**
 * Stored evidence autorole refresh decides from. Rows come back as persisted; callers normalize them and
 * pass normalized, non-empty filters.
 */
export interface AutoRoleEvidenceReader {
  listPlayerLinksByDiscordUserIds(discordUserIds: string[]): Promise<PlayerLinkRow[]>;
  listPlayerLinksByPlayerTags(playerTags: string[]): Promise<PlayerLinkRow[]>;
  listLinkedDiscordUserIds(): Promise<Array<{ discordUserId: string | null }>>;
  /** Members this guild has already evaluated. */
  listEvaluatedDiscordUserIds(guildId: string): Promise<Array<{ discordUserId: string }>>;
  /** All tracked clans, or those using one clan or lead role. */
  listTrackedClans(role?: { clanRoleId: string } | { leadRoleId: string }): Promise<TrackedClanRow[]>;
  listTrackedClanTags(clanTags?: string[]): Promise<Array<{ tag: string }>>;
  listCwlTrackedClanTags(input: { season: string; clanTags?: string[] }): Promise<Array<{ tag: string }>>;
  listFwaClanMembers(clanTags: string[]): Promise<Array<{ clanTag: string; playerTag: string }>>;
  listCwlRoundMembers(input: {
    eventInstanceIds: string[];
    clanTags: string[];
  }): Promise<Array<{ clanTag: string; playerTag: string }>>;
  listCwlSeasonMembers(input: {
    eventInstanceIds: string[];
    clanTags: string[];
  }): Promise<Array<{ cwlClanTag: string; playerTag: string }>>;
}

/** Purpose: the Prisma queries behind autorole refresh evidence, one per method. */
export class PrismaAutoRoleEvidenceReader implements AutoRoleEvidenceReader {
  /** Purpose: load linked accounts of the given Discord users. */
  listPlayerLinksByDiscordUserIds(discordUserIds: string[]) {
    return prisma.playerLink.findMany({
      where: { discordUserId: { in: discordUserIds } },
      select: PLAYER_LINK_SELECT,
    });
  }

  /** Purpose: load links that own the given player tags. */
  listPlayerLinksByPlayerTags(playerTags: string[]) {
    return prisma.playerLink.findMany({
      where: { playerTag: { in: playerTags } },
      select: PLAYER_LINK_SELECT,
    });
  }

  /** Purpose: load every Discord user with at least one link. */
  listLinkedDiscordUserIds() {
    return prisma.playerLink.findMany({
      where: { discordUserId: { not: null } },
      select: { discordUserId: true },
      distinct: ["discordUserId"],
    });
  }

  /** Purpose: load members with stored autorole state in one guild. */
  listEvaluatedDiscordUserIds(guildId: string) {
    return prisma.autoRoleMemberState.findMany({
      where: { guildId },
      select: { discordUserId: true },
    });
  }

  /** Purpose: load tracked clans with their role wiring. */
  listTrackedClans(role?: { clanRoleId: string } | { leadRoleId: string }) {
    return prisma.trackedClan.findMany({
      ...(role ? { where: role } : {}),
      select: TRACKED_CLAN_SELECT,
    });
  }

  /** Purpose: load tracked clan tags, optionally limited to the given ones. */
  listTrackedClanTags(clanTags?: string[]) {
    return prisma.trackedClan.findMany({
      ...(clanTags ? { where: { tag: { in: clanTags } } } : {}),
      select: { tag: true },
    });
  }

  /** Purpose: load CWL registry tags of one season. */
  listCwlTrackedClanTags(input: { season: string; clanTags?: string[] }) {
    return prisma.cwlTrackedClan.findMany({
      where: {
        season: input.season,
        ...(input.clanTags ? { tag: { in: input.clanTags } } : {}),
      },
      select: { tag: true },
    });
  }

  /** Purpose: load current FWA feed members of the given clans. */
  listFwaClanMembers(clanTags: string[]) {
    return prisma.fwaClanMemberCurrent.findMany({
      where: { clanTag: { in: clanTags } },
      select: { clanTag: true, playerTag: true },
    });
  }

  /** Purpose: load current round members of the given CWL events and clans. */
  listCwlRoundMembers(input: { eventInstanceIds: string[]; clanTags: string[] }) {
    return prisma.cwlRoundMemberCurrent.findMany({
      where: {
        eventInstanceId: { in: input.eventInstanceIds },
        clanTag: { in: input.clanTags },
      },
      select: { clanTag: true, playerTag: true },
    });
  }

  /** Purpose: load season participants of the given CWL events and clans. */
  listCwlSeasonMembers(input: { eventInstanceIds: string[]; clanTags: string[] }) {
    return prisma.cwlPlayerClanSeason.findMany({
      where: { eventInstanceId: { in: input.eventInstanceIds }, cwlClanTag: { in: input.clanTags } },
      select: { cwlClanTag: true, playerTag: true },
    });
  }
}
