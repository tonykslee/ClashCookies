import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { normalizeClashTagInput } from "../helper/clashTag";
import { normalizeDiscordUserId } from "./PlayerLinkService";

export type CompletedEvaluationRow = {
  warId: number;
  warHistory: {
    warId: number;
    clanTag: string;
    clanName: string | null;
    warStartTime: Date;
    warEndTime: Date | null;
  } | null;
  violations: Array<{
    playerTag: string;
    playerNameSnapshot: string | null;
    townHallLevelSnapshot: number | null;
  }>;
};

export type CurrentPlayerRow = {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
};

export type FwaClanMemberCurrentRow = {
  playerTag: string;
  clanTag: string;
  townHall: number | null;
  sourceSyncedAt: Date;
};

export type FwaPlayerCatalogRow = {
  playerTag: string;
  latestName: string | null;
  latestTownHall: number | null;
};

export type TodoPlayerSnapshotRow = {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
};

export type PlayerLinkRow = {
  playerTag: string;
  discordUserId: string | null;
  verificationStatus: string;
};

export type PlayerIdentityData = {
  currentByTag: Map<string, CurrentPlayerRow>;
  fwaMemberRowsByTag: Map<string, FwaClanMemberCurrentRow[]>;
  fwaCatalogByTag: Map<string, FwaPlayerCatalogRow>;
  todoSnapshotByTag: Map<string, TodoPlayerSnapshotRow>;
  playerLinkByTag: Map<string, PlayerLinkRow>;
};

/** Purpose: normalize free-form display text while preserving empty-as-null semantics. */
export function normalizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

/** Purpose: canonicalize stored or queried Clash tags into comparable #TAG form. */
export function normalizeTag(input: string | null | undefined): string {
  return normalizeClashTagInput(input);
}

/** Purpose: normalize a positive integer snapshot field when present. */
export function normalizePositiveInteger(input: unknown): number | null {
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Purpose: build the Prisma where input for the completed-history query. */
export function buildCompletedEvaluationWhere(input: {
  guildId: string;
  cutoff: Date | null;
  clanTag: string | null;
  syncNumbers?: readonly number[];
}): Prisma.WarPlanComplianceEvaluationWhereInput {
  const warHistoryFilter: Prisma.ClanWarHistoryWhereInput = {};
  if (input.cutoff) {
    warHistoryFilter.warEndTime = { gte: input.cutoff };
  }
  if (input.syncNumbers) {
    warHistoryFilter.syncNumber = { in: [...input.syncNumbers] };
  }
  if (input.clanTag) {
    warHistoryFilter.clanTag = input.clanTag;
  }

  return {
    guildId: input.guildId,
    status: "COMPLETED",
    ...(Object.keys(warHistoryFilter).length > 0
      ? {
          warHistory: {
            is: warHistoryFilter,
          },
        }
      : {}),
  };
}

/**
 * Purpose: public read seam for the persisted evidence behind the aggregate reports. Callers and tests
 * can supply plain rows here instead of reproducing Prisma query semantics.
 */
export interface WarPlanViolationEvidenceReader {
  /** Completed, guild-scoped evaluations (optionally clan/sync/cutoff-bounded) with their violations. */
  loadCompletedEvaluations(input: {
    guildId: string;
    cutoff: Date | null;
    syncNumbers?: readonly number[];
    clanTag?: string | null;
  }): Promise<CompletedEvaluationRow[]>;
  /** Persisted identity facts for violating tags, or null when no tags are supplied. */
  loadPlayerIdentityData(playerTags: string[]): Promise<PlayerIdentityData | null>;
}

/** Purpose: Prisma-backed evidence reader; the production adapter behind the seam. */
export class PrismaWarPlanViolationEvidenceReader implements WarPlanViolationEvidenceReader {
  /** Purpose: bind the reader to one Prisma client. */
  constructor(private readonly db: typeof prisma) {}

  /** Purpose: bulk-load persisted identity sources for one set of violating player tags. */
  async loadPlayerIdentityData(playerTags: string[]): Promise<PlayerIdentityData | null> {
    const normalizedTags = [...new Set(playerTags.map((tag) => normalizeTag(tag)).filter(Boolean))];
    if (normalizedTags.length === 0) return null;

    const [
      currentRows,
      fwaMemberRows,
      fwaCatalogRows,
      todoSnapshotRows,
      playerLinkRows,
    ] = await Promise.all([
      this.db.playerCurrent.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          playerName: true,
          townHall: true,
        },
      }),
      this.db.fwaClanMemberCurrent.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          clanTag: true,
          townHall: true,
          sourceSyncedAt: true,
        },
      }),
      this.db.fwaPlayerCatalog.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          latestName: true,
          latestTownHall: true,
        },
      }),
      this.db.todoPlayerSnapshot.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          playerName: true,
          townHall: true,
        },
      }),
      this.db.playerLink.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          discordUserId: true,
          verificationStatus: true,
        },
      }),
    ]);

    const currentByTag = new Map<string, CurrentPlayerRow>();
    for (const row of currentRows as Array<{ playerTag: string; playerName: string | null; townHall: number | null }>) {
      const playerTag = normalizeTag(row.playerTag);
      if (!playerTag) continue;
      currentByTag.set(playerTag, {
        playerTag,
        playerName: normalizeDisplayText(row.playerName),
        townHall: normalizePositiveInteger(row.townHall),
      });
    }

    const fwaMemberRowsByTag = new Map<string, FwaClanMemberCurrentRow[]>();
    for (const row of fwaMemberRows as Array<{
      playerTag: string;
      clanTag: string;
      townHall: number | null;
      sourceSyncedAt: Date;
    }>) {
      const playerTag = normalizeTag(row.playerTag);
      if (!playerTag) continue;
      const bucket = fwaMemberRowsByTag.get(playerTag) ?? [];
      bucket.push({
        playerTag,
        clanTag: normalizeTag(row.clanTag),
        townHall: normalizePositiveInteger(row.townHall),
        sourceSyncedAt: row.sourceSyncedAt,
      });
      fwaMemberRowsByTag.set(playerTag, bucket);
    }

    const fwaCatalogByTag = new Map<string, FwaPlayerCatalogRow>();
    for (const row of fwaCatalogRows as Array<{
      playerTag: string;
      latestName: string | null;
      latestTownHall: number | null;
    }>) {
      const playerTag = normalizeTag(row.playerTag);
      if (!playerTag) continue;
      fwaCatalogByTag.set(playerTag, {
        playerTag,
        latestName: normalizeDisplayText(row.latestName),
        latestTownHall: normalizePositiveInteger(row.latestTownHall),
      });
    }

    const todoSnapshotByTag = new Map<string, TodoPlayerSnapshotRow>();
    for (const row of todoSnapshotRows as Array<{
      playerTag: string;
      playerName: string | null;
      townHall: number | null;
    }>) {
      const playerTag = normalizeTag(row.playerTag);
      if (!playerTag) continue;
      todoSnapshotByTag.set(playerTag, {
        playerTag,
        playerName: normalizeDisplayText(row.playerName),
        townHall: normalizePositiveInteger(row.townHall),
      });
    }

    const playerLinkByTag = new Map<string, PlayerLinkRow>();
    for (const row of playerLinkRows as Array<{
      playerTag: string;
      discordUserId: string | null;
      verificationStatus: string;
    }>) {
      const playerTag = normalizeTag(row.playerTag);
      if (!playerTag) continue;
      playerLinkByTag.set(playerTag, {
        playerTag,
        discordUserId: normalizeDiscordUserId(row.discordUserId),
        verificationStatus: String(row.verificationStatus ?? ""),
      });
    }

    return {
      currentByTag,
      fwaMemberRowsByTag,
      fwaCatalogByTag,
      todoSnapshotByTag,
      playerLinkByTag,
    };
  }

  /** Purpose: load the completed canonical history rows needed for read-only aggregation. */
  async loadCompletedEvaluations(input: {
    guildId: string;
    cutoff: Date | null;
    syncNumbers?: readonly number[];
    clanTag?: string | null;
  }): Promise<CompletedEvaluationRow[]> {
    const where = buildCompletedEvaluationWhere({
      guildId: input.guildId,
      cutoff: input.cutoff,
      syncNumbers: input.syncNumbers,
      clanTag: input.clanTag ?? null,
    });
    const rows = await this.db.warPlanComplianceEvaluation.findMany({
      where,
      select: {
        warId: true,
        warHistory: {
          select: {
            warId: true,
            clanTag: true,
            clanName: true,
            warStartTime: true,
            warEndTime: true,
          },
        },
        violations: {
          select: {
            playerTag: true,
            playerNameSnapshot: true,
            townHallLevelSnapshot: true,
          },
        },
      },
    });
    return rows as CompletedEvaluationRow[];
  }
}
