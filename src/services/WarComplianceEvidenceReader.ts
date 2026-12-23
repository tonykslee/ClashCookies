import { prisma } from "../prisma";
import {
  type WarComplianceAttack,
  type WarComplianceParticipant,
  normalizeTag,
  normalizeTagBare,
} from "./war-events/core";

export type EndedWarEvidence = {
  war: { warStartTime: Date; warId: number | null; warEndTime: Date | null };
  participants: WarComplianceParticipant[];
  attacks: WarComplianceAttack[];
};

export type ActiveWarEvidence = {
  current: {
    startTime: Date | null;
    endTime: Date | null;
    matchType: string | null;
    outcome: string | null;
    clanName: string | null;
    opponentName: string | null;
  };
  resolvedWarId: number;
  participants: Array<WarComplianceParticipant & { warStartTime: Date }>;
  attacks: Array<WarComplianceAttack & { warStartTime: Date }>;
};

export type ParticipationRow = {
  playerTag: string;
  playerName: string | null;
  playerPosition: number | null;
  attacksUsed: number;
  firstAttackAt: Date | null;
};

export type ArchivedWarEvidence = {
  historyRow: {
    warId: number;
    warStartTime: Date;
    warEndTime: Date | null;
    matchType: string | null;
    expectedOutcome: string | null;
    actualOutcome: string | null;
    clanName: string | null;
    opponentName: string | null;
  };
  lookupRow: { payload: unknown; result: string | null; endTime: Date | null } | null;
  participationRows: ParticipationRow[];
};

export type WarPlanGateRow = {
  nonMirrorTripleMinClanStars: number | null;
  allBasesOpenHoursLeft: number | null;
  traditionalRequireMirrorAfterOpen: boolean | null;
  winRequireMirrorAfterOpen: boolean | null;
};

/**
 * Stored evidence war-plan compliance is judged on. Clan tags match whether they are stored with or without
 * `#`. Loaders return null when no war matches.
 */
export interface WarComplianceEvidenceReader {
  findLoseStyle(clanTag: string): Promise<string | null>;
  /** The requested ended war (by start time, else war id), or the clan's latest ended war. */
  loadEndedWar(input: {
    clanTag: string;
    preferredWarStartTime: Date | null;
    warId: number | null;
  }): Promise<EndedWarEvidence | null>;
  /** The guild's war with this id while it is in preparation or battle. */
  loadActiveWar(input: { guildId: string; clanTag: string; warId: number }): Promise<ActiveWarEvidence | null>;
  /** War history and lookup payload, with the guild's own participation rows. */
  loadArchivedWar(input: { guildId: string; clanTag: string; warId: number }): Promise<ArchivedWarEvidence | null>;
  /** The guild's FWA plans for one outcome: its clan-specific plan and its default. */
  loadWarPlans(input: {
    guildId: string;
    clanTag: string;
    outcome: "WIN" | "LOSE";
    loseStyle: "ANY" | "TRADITIONAL";
  }): Promise<{ customPlan: WarPlanGateRow | null; defaultPlan: WarPlanGateRow | null }>;
}

/** Purpose: produce a reusable clan-tag OR filter that supports stored with/without `#`. */
function buildClanTagWhere(tagInput: string): {
  OR: Array<{ clanTag: string }>;
} {
  const normalized = normalizeTag(tagInput);
  const bare = normalizeTagBare(tagInput);
  if (!bare) {
    return { OR: [{ clanTag: normalized }] };
  }
  if (normalized === bare) {
    return { OR: [{ clanTag: normalized }] };
  }
  return { OR: [{ clanTag: normalized }, { clanTag: bare }] };
}

/** Purpose: produce a reusable tracked-clan tag OR filter that supports stored with/without `#`. */
function buildTrackedClanTagWhere(tagInput: string): {
  OR: Array<{ tag: { equals: string; mode: "insensitive" } }>;
} {
  const normalized = normalizeTag(tagInput);
  const bare = normalizeTagBare(tagInput);
  const values = normalized === bare ? [normalized] : [normalized, bare];
  return {
    OR: values.map((value) => ({
      tag: { equals: value, mode: "insensitive" },
    })),
  };
}

const warPlanGateSelect = {
  nonMirrorTripleMinClanStars: true,
  allBasesOpenHoursLeft: true,
  traditionalRequireMirrorAfterOpen: true,
  winRequireMirrorAfterOpen: true,
} as const;

/** Purpose: load compliance evidence from the application database. */
export class PrismaWarComplianceEvidenceReader implements WarComplianceEvidenceReader {
  /** Purpose: read the tracked clan's stored lose style. */
  async findLoseStyle(clanTag: string): Promise<string | null> {
    const row = await prisma.trackedClan.findFirst({
      where: buildTrackedClanTagWhere(clanTag),
      select: { loseStyle: true },
    });
    return row?.loseStyle ?? null;
  }

  /** Purpose: pick the requested or latest ended war, then load its participants and attacks. */
  async loadEndedWar(input: {
    clanTag: string;
    preferredWarStartTime: Date | null;
    warId: number | null;
  }): Promise<EndedWarEvidence | null> {
    const clanTagWhere = buildClanTagWhere(input.clanTag);
    const selector =
      input.preferredWarStartTime instanceof Date
        ? { warStartTime: input.preferredWarStartTime }
        : input.warId !== null && Number.isFinite(input.warId)
          ? { warId: Math.trunc(input.warId) }
          : {};
    const war = await prisma.warAttacks.findFirst({
      where: {
        ...clanTagWhere,
        ...selector,
        warEndTime: { not: null },
        attackOrder: 0,
      },
      orderBy: [{ warStartTime: "desc" }],
      select: { warStartTime: true, warId: true, warEndTime: true },
    });
    if (!war) return null;

    const participants = await prisma.warAttacks.findMany({
      where: {
        ...clanTagWhere,
        warStartTime: war.warStartTime,
        attackOrder: 0,
      },
      select: {
        playerName: true,
        playerTag: true,
        attacksUsed: true,
        playerPosition: true,
      },
      orderBy: [{ playerPosition: "asc" }, { playerName: "asc" }],
    });
    const attacks = await prisma.warAttacks.findMany({
      where: {
        ...clanTagWhere,
        warStartTime: war.warStartTime,
        attackOrder: { gt: 0 },
      },
      select: {
        playerTag: true,
        playerName: true,
        playerPosition: true,
        defenderPosition: true,
        stars: true,
        trueStars: true,
        attackSeenAt: true,
        warEndTime: true,
        attackOrder: true,
      },
      orderBy: [
        { attackSeenAt: "asc" },
        { attackOrder: "asc" },
        { playerTag: "asc" },
      ],
    });
    return { war, participants, attacks };
  }

  /** Purpose: load the guild's war only while it is in preparation or battle. */
  async loadActiveWar(input: { guildId: string; clanTag: string; warId: number }): Promise<ActiveWarEvidence | null> {
    const clanTagWhere = buildClanTagWhere(input.clanTag);
    const stateWhere = {
      OR: [
        { state: { equals: "preparation", mode: "insensitive" as const } },
        { state: { equals: "inWar", mode: "insensitive" as const } },
      ],
    };
    const current = await prisma.currentWar.findFirst({
      where: {
        guildId: input.guildId,
        warId: input.warId,
        AND: [clanTagWhere, stateWhere],
      },
      orderBy: [{ updatedAt: "desc" }],
      select: {
        warId: true,
        startTime: true,
        endTime: true,
        matchType: true,
        outcome: true,
        clanName: true,
        opponentName: true,
      },
    });
    if (!current) return null;

    const resolvedWarId =
      current.warId !== null &&
      current.warId !== undefined &&
      Number.isFinite(Number(current.warId))
        ? Math.trunc(Number(current.warId))
        : null;
    if (
      resolvedWarId === null ||
      resolvedWarId !== Math.trunc(Number(input.warId))
    ) {
      return null;
    }

    const warAttacksWhere = { ...clanTagWhere, warId: resolvedWarId };
    const [participants, attacks] = await Promise.all([
      prisma.warAttacks.findMany({
        where: { ...warAttacksWhere, attackOrder: 0 },
        select: {
          playerName: true,
          playerTag: true,
          attacksUsed: true,
          playerPosition: true,
          warStartTime: true,
        },
        orderBy: [{ playerPosition: "asc" }, { playerName: "asc" }],
      }),
      prisma.warAttacks.findMany({
        where: { ...warAttacksWhere, attackOrder: { gt: 0 } },
        select: {
          playerTag: true,
          playerName: true,
          playerPosition: true,
          defenderPosition: true,
          stars: true,
          trueStars: true,
          attackSeenAt: true,
          warEndTime: true,
          attackOrder: true,
          warStartTime: true,
        },
        orderBy: [
          { attackSeenAt: "asc" },
          { attackOrder: "asc" },
          { playerTag: "asc" },
        ],
      }),
    ]);
    return { current, resolvedWarId, participants, attacks };
  }

  /** Purpose: load archived war history, lookup payload and the guild's participation. */
  async loadArchivedWar(input: { guildId: string; clanTag: string; warId: number }): Promise<ArchivedWarEvidence | null> {
    const clanTagWhere = buildClanTagWhere(input.clanTag);
    const historyRow = await prisma.clanWarHistory.findFirst({
      where: {
        ...clanTagWhere,
        warId: Math.trunc(input.warId),
      },
      select: {
        warId: true,
        warStartTime: true,
        warEndTime: true,
        matchType: true,
        expectedOutcome: true,
        actualOutcome: true,
        clanName: true,
        opponentName: true,
      },
    });
    if (!historyRow) return null;

    const [lookupRow, participationRows] = await Promise.all([
      prisma.warLookup.findUnique({
        where: { warId: String(historyRow.warId) },
        select: { payload: true, result: true, endTime: true },
      }),
      prisma.clanWarParticipation.findMany({
        where: {
          guildId: input.guildId,
          warId: String(historyRow.warId),
          ...clanTagWhere,
        },
        select: {
          playerTag: true,
          playerName: true,
          playerPosition: true,
          attacksUsed: true,
          firstAttackAt: true,
        },
        orderBy: [{ playerName: "asc" }],
      }),
    ]);
    return { historyRow, lookupRow, participationRows };
  }

  /** Purpose: load the guild's clan-specific and default FWA plan thresholds. */
  async loadWarPlans(input: {
    guildId: string;
    clanTag: string;
    outcome: "WIN" | "LOSE";
    loseStyle: "ANY" | "TRADITIONAL";
  }): Promise<{ customPlan: WarPlanGateRow | null; defaultPlan: WarPlanGateRow | null }> {
    const clanTagWithHash = normalizeTag(input.clanTag);
    const clanTagBare = clanTagWithHash.replace(/^#/, "");
    const plan = { guildId: input.guildId, matchType: "FWA" as const, outcome: input.outcome, loseStyle: input.loseStyle };
    const [customPlan, defaultPlan] = await Promise.all([
      prisma.clanWarPlan.findFirst({
        where: {
          ...plan,
          scope: "CUSTOM",
          OR: [
            { clanTag: { equals: clanTagWithHash, mode: "insensitive" } },
            { clanTag: { equals: clanTagBare, mode: "insensitive" } },
          ],
        },
        select: warPlanGateSelect,
      }),
      prisma.clanWarPlan.findFirst({
        where: { ...plan, scope: "DEFAULT", clanTag: "" },
        select: warPlanGateSelect,
      }),
    ]);
    return { customPlan, defaultPlan };
  }
}
