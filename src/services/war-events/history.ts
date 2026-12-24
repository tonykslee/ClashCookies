import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { formatError } from "../../helper/formatError";
import type { ClanWarLogResult, CoCService } from "../CoCService";
import { PointsSyncService } from "../PointsSyncService";
import { WarComplianceService } from "../WarComplianceService";
import { WarPlanViolationService } from "../WarPlanViolationService";
import { SyncCycleService } from "../SyncCycleService";
import { BlacklistClanService } from "../BlacklistClanService";
import {
  type EventType,
  type FwaLoseStyle,
  type MatchType,
  type WarComplianceSnapshot,
  type WarEndResultSnapshot,
  computeWarPointsDeltaForTest,
  normalizeOutcome,
  normalizeTag,
  parseCocTime,
} from "./core";
import {
  buildParticipationRows,
  type ParticipationAttackInput,
  type ParticipationParticipantInput,
} from "./participationRowBuilder";
import {
  resolveCanonicalWarEndTimestamp,
  type WarEndTimestampDecision,
  type WarEndTimestampObservation,
} from "./warEndTimestampResolver";
import { resolveArchiveWarId } from "./warIdAllocator";

/** Purpose: select the authoritative guild scope for participation persistence with explicit precedence. */
export function resolveParticipationGuildId(input: {
  payloadGuildId: string | null | undefined;
  snapshotGuildId: string | null | undefined;
}): string | null {
  const payloadGuildId = String(input.payloadGuildId ?? "").trim();
  if (payloadGuildId) return payloadGuildId;
  const snapshotGuildId = String(input.snapshotGuildId ?? "").trim();
  if (snapshotGuildId) return snapshotGuildId;
  return null;
}

const RECOVERY_TRANSACTION_OPTIONS = {
  isolationLevel: "Serializable" as const,
  maxWait: 10_000,
  timeout: 30_000,
};

class RetryableArchiveInputError extends Error {
  readonly code = "archive_input_retryable";
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "RetryableArchiveInputError";
  }
}

function normalizeAuthoritativeTeamSize(value: unknown): number | null {
  const teamSize = Number(value);
  return Number.isInteger(teamSize) && teamSize > 0 ? teamSize : null;
}

function normalizedWarId(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
}

function sameDate(left: Date | null | undefined, right: Date | null | undefined): boolean {
  return (
    left instanceof Date &&
    right instanceof Date &&
    Number.isFinite(left.getTime()) &&
    Number.isFinite(right.getTime()) &&
    left.getTime() === right.getTime()
  );
}

function sameIdentity(input: {
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
  warId: number | null;
  row: {
    clanTag: string | null;
    opponentTag: string | null;
    warStartTime: Date | null;
    warId: number | null;
  };
}): boolean {
  return (
    normalizeTag(input.row.clanTag ?? "") === input.clanTag &&
    normalizeTag(input.row.opponentTag ?? "") === input.opponentTag &&
    sameDate(input.row.warStartTime, input.warStartTime) &&
    (input.warId === null || normalizedWarId(input.row.warId) === null || normalizedWarId(input.row.warId) === input.warId)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function canonicalArchiveParticipantTags(payload: unknown): string[] | null {
  const root = asRecord(payload);
  const warMeta = asRecord(root?.warMeta);
  const compliance = asRecord(root?.compliance);
  const canonical = asRecord(compliance?.canonical);
  const clan = asRecord(root?.clan);
  const participants = canonical?.participants;
  const clanMembers = clan?.members;
  if (!warMeta || !canonical || !Array.isArray(participants) || !Array.isArray(clanMembers)) {
    return null;
  }
  if (participants.length === 0 || clanMembers.length === 0) return null;

  const participantTags = participants.map((participant) => {
    const row = asRecord(participant);
    const tag = normalizeTag(String(row?.playerTag ?? ""));
    const attacksUsed = Number(row?.attacksUsed);
    return tag && Number.isInteger(attacksUsed) && attacksUsed >= 0 ? tag : null;
  });
  const memberTags = clanMembers.map((member) => {
    const row = asRecord(member);
    return normalizeTag(String(row?.tag ?? ""));
  });
  if (
    participantTags.some((tag) => !tag) ||
    memberTags.some((tag) => !tag) ||
    new Set(participantTags).size !== participantTags.length ||
    new Set(memberTags).size !== memberTags.length
  ) {
    return null;
  }
  const participantSet = new Set(participantTags as string[]);
  if (
    memberTags.length !== participantTags.length ||
    memberTags.some((tag) => !participantSet.has(tag))
  ) {
    return null;
  }

  const canonicalAttacks = canonical.attacks;
  if (!Array.isArray(canonicalAttacks)) return null;
  for (const attack of canonicalAttacks) {
    const row = asRecord(attack);
    const tag = normalizeTag(String(row?.playerTag ?? ""));
    const attackOrder = Number(row?.attackOrder);
    if (!tag || !participantSet.has(tag) || !Number.isInteger(attackOrder) || attackOrder <= 0) {
      return null;
    }
  }

  const warMetaWarId = normalizedWarId(warMeta.warId);
  const teamSize = warMeta.teamSize;
  if (warMetaWarId === null || warMeta.synced !== true || warMeta.state !== "warEnded") {
    return null;
  }
  if (
    teamSize !== null &&
    teamSize !== undefined &&
    (!Number.isInteger(Number(teamSize)) || Number(teamSize) <= 0)
  ) {
    return null;
  }
  if (
    teamSize !== null &&
    teamSize !== undefined &&
    participantTags.length !== Number(teamSize)
  ) {
    return null;
  }
  return participantTags as string[];
}

function sameTagSet(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((tag) => right.includes(tag))
  );
}

/** Purpose: verify the canonical archived own-clan roster against an exact war identity. */
export function completeArchiveParticipantsForIdentity(input: {
  payload: unknown;
  warId: number;
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
}): string[] | null {
  const tags = canonicalArchiveParticipantTags(input.payload);
  const root = asRecord(input.payload);
  const warMeta = asRecord(root?.warMeta);
  const payloadStartValue = String(warMeta?.startTime ?? "");
  const payloadStartTime =
    parseCocTime(payloadStartValue) ??
    (() => {
      const parsed = new Date(payloadStartValue);
      return Number.isFinite(parsed.getTime()) ? parsed : null;
    })();
  if (
    !tags ||
    normalizedWarId(warMeta?.warId) !== input.warId ||
    normalizeTag(String(warMeta?.clanTag ?? "")) !== normalizeTag(input.clanTag) ||
    normalizeTag(String(warMeta?.opponentTag ?? "")) !== normalizeTag(input.opponentTag) ||
    !sameDate(payloadStartTime, input.warStartTime)
  ) {
    return null;
  }
  return tags;
}

function warAttackEvidenceFingerprint(row: Record<string, unknown>): string {
  return JSON.stringify({
    warId: normalizedWarId(row.warId),
    clanTag: normalizeTag(String(row.clanTag ?? "")),
    opponentClanTag: normalizeTag(String(row.opponentClanTag ?? "")),
    warStartTime:
      row.warStartTime instanceof Date ? row.warStartTime.toISOString() : String(row.warStartTime ?? ""),
    warEndTime:
      row.warEndTime instanceof Date ? row.warEndTime.toISOString() : String(row.warEndTime ?? ""),
    warState: row.warState ?? null,
    playerTag: normalizeTag(String(row.playerTag ?? "")),
    playerName: row.playerName ?? null,
    playerPosition: row.playerPosition ?? null,
    attacksUsed: row.attacksUsed ?? null,
    attackOrder: row.attackOrder ?? null,
    attackNumber: row.attackNumber ?? null,
    defenderTag: normalizeTag(String(row.defenderTag ?? "")) || null,
    defenderName: row.defenderName ?? null,
    defenderPosition: row.defenderPosition ?? null,
    stars: row.stars ?? null,
    trueStars: row.trueStars ?? null,
    destruction: row.destruction ?? null,
    attackSeenAt:
      row.attackSeenAt instanceof Date ? row.attackSeenAt.toISOString() : String(row.attackSeenAt ?? ""),
  });
}

function logWarEndTimestampDecision(input: {
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
  decision: WarEndTimestampDecision;
}): void {
  const level = input.decision.evidenceStatus === "VERIFIED" ? "info" : "warn";
  const message =
    `[war-events] event=war_end_timestamp_resolution status=${input.decision.evidenceStatus.toLowerCase()} ` +
    `source=${input.decision.source} reason=${input.decision.reasonCode} ` +
    `clan=${input.clanTag} opponent=${input.opponentTag} ` +
    `war_start=${input.warStartTime.toISOString()} ` +
    `war_end=${input.decision.timestamp?.toISOString() ?? "unknown"}`;
  if (level === "info") console.info(message);
  else console.warn(message);
}

/**
 * One-time historical recovery only (#2279). Live archival never sets this. It makes the
 * archive insert-only, ignores CurrentWar, writes neither CurrentWar nor points records,
 * and re-checks the caller's conditions inside a serializable transaction.
 */
export type HistoricalRecoveryOptions = {
  /** Official result; star counts alone cannot decide an equal-star war. */
  actualOutcome: "WIN" | "LOSE" | "TIE";
  /** Throws to abort before any write. */
  assertWriteBoundary: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Throws to roll back, after the archive rows exist and before staged evidence is deleted. */
  assertBeforeCommit: (tx: Prisma.TransactionClient, warId: number) => Promise<void>;
};

type WarEndResultEvidence = WarEndResultSnapshot & {
  warLogEvidence:
    | Extract<ClanWarLogResult, { status: "unavailable" }>
    | { status: "available"; match: "none" | "ambiguous" | "exact" };
  resultSource: "war_log" | "local_score" | "unknown";
};

/** Reject missing and invalid scores without coercing them to a real zero. */
function validStars(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 150
    ? value
    : null;
}

/** Keep missing destruction distinct from an observed zero percent. */
function validDestruction(value: number | undefined): number | null {
  return typeof value === "number" && value >= 0 && value <= 100 ? value : null;
}

/** Compare only complete scores from a single source. */
function scoreOutcome(clan: number | null, opponent: number | null) {
  if (clan === null || opponent === null) return null;
  if (clan === opponent) return "TIE";
  return clan > opponent ? "WIN" : "LOSE";
}

/** Purpose: encapsulate war-end history, compliance, and war-plan related logic. */
export class WarEventHistoryService {
  private readonly coc: Pick<CoCService, "getClanWarLogResult">;
  private readonly pointsSync: PointsSyncService;
  private readonly compliance: WarComplianceService;
  private readonly warPlanViolations: WarPlanViolationService;
  private readonly syncCycles: SyncCycleService;

  /** Purpose: initialize war history service dependencies. */
  constructor(
    coc: Pick<CoCService, "getClanWarLogResult">,
    pointsSync = new PointsSyncService(),
    compliance = new WarComplianceService(),
    warPlanViolations?: WarPlanViolationService,
    syncCycles = new SyncCycleService(),
  ) {
    this.coc = coc;
    this.pointsSync = pointsSync;
    this.compliance = compliance;
    this.warPlanViolations = warPlanViolations ?? new WarPlanViolationService(compliance);
    this.syncCycles = syncCycles;
  }

  /** Purpose: build the war-end points line text shown in event embeds. */
  buildWarEndPointsLine(
    payload: {
      clanName: string;
      matchType: MatchType;
      warStartFwaPoints: number | null;
      warEndFwaPoints: number | null;
    },
    finalResult: WarEndResultSnapshot,
  ): string {
    const _finalResult = finalResult;
    void _finalResult;
    const before =
      payload.warStartFwaPoints !== null &&
      Number.isFinite(payload.warStartFwaPoints)
        ? Math.trunc(payload.warStartFwaPoints)
        : null;
    const after =
      payload.warEndFwaPoints !== null &&
      Number.isFinite(payload.warEndFwaPoints)
        ? Math.trunc(payload.warEndFwaPoints)
        : null;
    if (before === null && after === null) {
      return `${payload.clanName}: unknown -> unknown (expected post-war points unavailable)`;
    }
    if (before === null || after === null) {
      return `${payload.clanName}: ${before ?? "unknown"} -> ${after ?? "unknown"}`;
    }
    const delta = after - before;
    const deltaText = delta >= 0 ? `+${delta}` : String(delta);
    if (payload.matchType === "BL") {
      return `${payload.clanName}: ${before} -> ${after} (${deltaText}) [BL]`;
    }
    if (payload.matchType === "MM") {
      return `${payload.clanName}: ${before} -> ${after} (+0) [MM]`;
    }
    return `${payload.clanName}: ${before} -> ${after} (${deltaText})`;
  }

  /** Purpose: resolve canonical persisted ended-war identity/metadata for downstream notify rendering. */
  async resolveExactCanonicalWarEndedHistoryRow(input: {
    clanTag: string;
    opponentTag: string | null | undefined;
    warStartTime: Date | null;
  }): Promise<{
    warId: number;
    syncNumber: number | null;
    matchType: MatchType | null;
    expectedOutcome: string | null;
    actualOutcome: string | null;
    pointsAfterWar: number | null;
    clanName: string | null;
    clanTag: string;
    opponentTag: string | null;
    opponentName: string | null;
    warStartTime: Date;
    warEndTime: Date | null;
  } | null> {
    const clanTag = normalizeTag(input.clanTag);
    const opponentTag = normalizeTag(input.opponentTag ?? "");
    if (!clanTag || !opponentTag || !input.warStartTime) return null;

    const row = await prisma.clanWarHistory.findFirst({
      where: {
        clanTag,
        warStartTime: input.warStartTime,
        opponentTag,
      },
      orderBy: [{ updatedAt: "desc" }],
      select: {
        warId: true,
        syncNumber: true,
        matchType: true,
        expectedOutcome: true,
        actualOutcome: true,
        pointsAfterWar: true,
        clanName: true,
        clanTag: true,
        opponentTag: true,
        opponentName: true,
        warStartTime: true,
        warEndTime: true,
      },
    });
    if (!row) return null;

    return {
      warId:
        row.warId !== null &&
        row.warId !== undefined &&
        Number.isFinite(Number(row.warId))
          ? Math.trunc(Number(row.warId))
          : 0,
      syncNumber:
        row.syncNumber !== null &&
        row.syncNumber !== undefined &&
        Number.isFinite(Number(row.syncNumber))
          ? Math.trunc(Number(row.syncNumber))
          : null,
      matchType: row.matchType ?? null,
      expectedOutcome: row.expectedOutcome ?? null,
      actualOutcome: row.actualOutcome ?? null,
      pointsAfterWar:
        row.pointsAfterWar !== null &&
        row.pointsAfterWar !== undefined &&
        Number.isFinite(Number(row.pointsAfterWar))
          ? Math.trunc(Number(row.pointsAfterWar))
          : null,
      clanName: row.clanName ?? null,
      clanTag: normalizeTag(row.clanTag),
      opponentTag: normalizeTag(row.opponentTag ?? "") || null,
      opponentName: row.opponentName ?? null,
      warStartTime: row.warStartTime,
      warEndTime: row.warEndTime ?? null,
    };
  }

  /** Purpose: verify that the canonical history transaction also committed its lookup payload. */
  async isWarEndArchiveComplete(input: {
    guildId?: string | null;
    clanTag: string;
    opponentTag: string | null | undefined;
    warStartTime: Date | null;
    warId?: number | null;
    expectedTeamSize?: number | null;
  }): Promise<boolean> {
    const requestedWarId = normalizedWarId(input.warId);
    const exactRow =
      requestedWarId !== null
        ? await prisma.clanWarHistory.findUnique({
            where: { warId: requestedWarId },
            select: {
              warId: true,
              clanTag: true,
              opponentTag: true,
              warStartTime: true,
            },
          })
        : await this.resolveExactCanonicalWarEndedHistoryRow(input);
    if (!exactRow || exactRow.warId <= 0) return false;
    if (
      requestedWarId !== null &&
      exactRow.warId !== requestedWarId
    ) {
      return false;
    }
    if (
      normalizeTag(exactRow.clanTag ?? "") !== normalizeTag(input.clanTag) ||
      normalizeTag(exactRow.opponentTag ?? "") !== normalizeTag(input.opponentTag ?? "") ||
      !sameDate(exactRow.warStartTime, input.warStartTime)
    ) {
      return false;
    }
    if (!input.warStartTime) return false;

    const lookup = await prisma.warLookup.findUnique({
      where: { warId: String(exactRow.warId) },
      select: {
        warId: true,
        clanTag: true,
        opponentTag: true,
        startTime: true,
        payload: true,
      },
    });
    if (!lookup || lookup.payload === null || lookup.payload === undefined) {
      return false;
    }
    const identityMatches =
      normalizeTag(lookup.clanTag) === normalizeTag(input.clanTag) &&
      normalizeTag(lookup.opponentTag ?? "") === normalizeTag(input.opponentTag ?? "") &&
      sameDate(lookup.startTime, exactRow.warStartTime);
    if (!identityMatches) return false;
    const archiveParticipantTags = completeArchiveParticipantsForIdentity({
      payload: lookup.payload,
      warId: exactRow.warId,
      clanTag: input.clanTag,
      opponentTag: input.opponentTag ?? "",
      warStartTime: input.warStartTime,
    });
    if (!archiveParticipantTags) return false;
    if (input.expectedTeamSize !== null && input.expectedTeamSize !== undefined) {
      const expectedTeamSize = normalizeAuthoritativeTeamSize(input.expectedTeamSize);
      const warMeta = asRecord(asRecord(lookup.payload)?.warMeta);
      const archivedTeamSize = normalizeAuthoritativeTeamSize(warMeta?.teamSize);
      if (expectedTeamSize === null || archivedTeamSize !== expectedTeamSize) {
        return false;
      }
    }
    const guildId = String(input.guildId ?? "").trim();
    if (guildId) {
      const participationRows = await prisma.clanWarParticipation.findMany({
        where: {
          guildId,
          warId: String(exactRow.warId),
          clanTag: normalizeTag(input.clanTag),
        },
        select: { playerTag: true },
      });
      const persistedParticipantTags = new Set(
        participationRows.map((row) => normalizeTag(row.playerTag)),
      );
      if (
        !sameTagSet(
          archiveParticipantTags,
          [...persistedParticipantTags].filter((tag) => Boolean(tag)),
        )
      ) {
        return false;
      }
    }
    return true;
  }

  /** Purpose: resolve canonical persisted ended-war identity/metadata for downstream notify rendering. */
  async resolveCanonicalWarEndedContext(input: {
    clanTag: string;
    opponentTag: string | null | undefined;
    warStartTime: Date | null;
  }): Promise<{
    warId: number | null;
    syncNumber: number | null;
    clanName: string | null;
    opponentTag: string | null;
    opponentName: string | null;
    warStartTime: Date | null;
    warEndTime: Date | null;
  } | null> {
    const clanTag = normalizeTag(input.clanTag);
    if (!clanTag) return null;
    const opponentTag = normalizeTag(input.opponentTag ?? "");

    if (input.warStartTime) {
      const exactRow = await this.resolveExactCanonicalWarEndedHistoryRow({
        clanTag,
        opponentTag,
        warStartTime: input.warStartTime,
      });
      return exactRow;
    }
    const row = await prisma.clanWarHistory.findFirst({
      where: {
        clanTag,
        ...(opponentTag ? { opponentTag } : {}),
      },
      orderBy: [
        { warEndTime: "desc" },
        { warStartTime: "desc" },
        { updatedAt: "desc" },
      ],
      select: {
        warId: true,
        syncNumber: true,
        clanName: true,
        opponentTag: true,
        opponentName: true,
        warStartTime: true,
        warEndTime: true,
      },
    });
    if (!row) return null;

    return {
      warId:
        row.warId !== null &&
        row.warId !== undefined &&
        Number.isFinite(Number(row.warId))
          ? Math.trunc(Number(row.warId))
          : null,
      syncNumber:
        row.syncNumber !== null &&
        row.syncNumber !== undefined &&
        Number.isFinite(Number(row.syncNumber))
          ? Math.trunc(Number(row.syncNumber))
          : null,
      clanName: row.clanName ?? null,
      opponentTag: normalizeTag(row.opponentTag ?? "") || null,
      opponentName: row.opponentName ?? null,
      warStartTime: row.warStartTime ?? null,
      warEndTime: row.warEndTime ?? null,
    };
  }

  /** Purpose: build per-clan war-plan instruction text for start/battle embeds. */
  async buildWarPlanText(
    guildIdOrMatchType: string | null | undefined,
    matchTypeOrExpectedOutcome: MatchType | "WIN" | "LOSE" | null,
    expectedOutcomeOrClanTag: "WIN" | "LOSE" | string | null,
    clanTagOrOpponentName?: string | null,
    opponentNameInput?: string | null,
    _phase: "prep" | "battle" = "battle",
    clanNameInput?: string | null,
    options?: { forcedLoseStyle?: FwaLoseStyle | null },
  ): Promise<string | null> {
    let guildId: string | null | undefined = guildIdOrMatchType;
    let matchType = matchTypeOrExpectedOutcome as MatchType;
    let expectedOutcome = expectedOutcomeOrClanTag as "WIN" | "LOSE" | null;
    let clanTag = clanTagOrOpponentName ?? "";
    let opponentNameInputResolved = opponentNameInput;

    const legacyMatchType = String(guildIdOrMatchType ?? "").toUpperCase();
    if (
      legacyMatchType === "FWA" ||
      legacyMatchType === "BL" ||
      legacyMatchType === "MM"
    ) {
      guildId = null;
      matchType = legacyMatchType as MatchType;
      expectedOutcome =
        matchTypeOrExpectedOutcome === "WIN" ||
        matchTypeOrExpectedOutcome === "LOSE"
          ? matchTypeOrExpectedOutcome
          : null;
      clanTag = String(expectedOutcomeOrClanTag ?? "");
      opponentNameInputResolved = clanTagOrOpponentName ?? null;
    }

    const normalizedClanTag = normalizeTag(clanTag);
    const normalizedClanTagWithHash = normalizedClanTag || "";
    const normalizedClanTagBare = normalizedClanTag.replace(/^#/, "");
    const opponentName =
      String(opponentNameInputResolved ?? "").trim() || "Unknown";
    const clanName =
      String(clanNameInput ?? "").trim() ||
      normalizedClanTagWithHash ||
      "Our Clan";
    const applyPlaceholders = (planText: string): string =>
      planText
        .replace(/\{opponent\}/gi, opponentName)
        .replace(/\{clan\}/gi, clanName);
    const forcedLoseStyle =
      options?.forcedLoseStyle === "TRADITIONAL" ||
      options?.forcedLoseStyle === "TRIPLE_TOP_30"
        ? options.forcedLoseStyle
        : null;
    let loseStyleCache: FwaLoseStyle | null = null;
    const getLoseStyle = async (): Promise<FwaLoseStyle> => {
      if (forcedLoseStyle) return forcedLoseStyle;
      if (!loseStyleCache) {
        loseStyleCache = await this.getLoseStyleForClan(normalizedClanTag);
      }
      return loseStyleCache;
    };
    if (guildId) {
      const matchTypeKey: "FWA" | "BL" | "MM" =
        matchType === "BL" || matchType === "MM" || matchType === "FWA"
          ? matchType
          : "FWA";
      const outcomeKey =
        matchTypeKey === "FWA"
          ? expectedOutcome === "WIN" || expectedOutcome === "LOSE"
            ? expectedOutcome
            : "ANY"
          : "ANY";
      const loseStyle =
        matchTypeKey === "FWA" && outcomeKey === "LOSE"
          ? await getLoseStyle()
          : "ANY";
      const loseStyleKey =
        matchTypeKey === "FWA" && outcomeKey === "LOSE" ? loseStyle : "ANY";
      try {
        const customPlan = await prisma.clanWarPlan.findFirst({
          where: {
            guildId,
            scope: "CUSTOM",
            OR: [
              {
                clanTag: {
                  equals: normalizedClanTagWithHash,
                  mode: "insensitive",
                },
              },
              {
                clanTag: { equals: normalizedClanTagBare, mode: "insensitive" },
              },
            ],
            matchType: matchTypeKey,
            outcome: outcomeKey,
            loseStyle: { in: [loseStyleKey, "ANY"] },
          },
          orderBy: [{ loseStyle: "desc" }],
          select: {
            planText: true,
          },
        });
        if (customPlan?.planText && customPlan.planText.trim().length > 0) {
          return applyPlaceholders(customPlan.planText);
        }

        const defaultPlan = await prisma.clanWarPlan.findFirst({
          where: {
            guildId,
            scope: "DEFAULT",
            clanTag: "",
            matchType: matchTypeKey,
            outcome: outcomeKey,
            loseStyle: { in: [loseStyleKey, "ANY"] },
          },
          orderBy: [{ loseStyle: "desc" }],
          select: {
            planText: true,
          },
        });
        if (defaultPlan?.planText && defaultPlan.planText.trim().length > 0) {
          return applyPlaceholders(defaultPlan.planText);
        }
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          (error.code !== "P2021" && error.code !== "P2022")
        ) {
          throw error;
        }
      }
    }

    if (matchType === "BL") {
      return [
        `# \u26ab\ufe0f __**BLACKLIST**__ vs ${opponentName} \ud83c\udff4\u200d\u2620\ufe0f`,
        "Everyone switch to WAR BASES!!",
        "This is our opportunity to gain some extra FWA points!",
        "\u2795 30+ people switch to war base = +1 point",
        "\u2795 60% total destruction = +1 point",
        "\u2795 win war or perfect war = +1 point",
        "---",
        "If you need war base, check https://clashofclans-layouts.com/ or bases",
      ].join("\n");
    }

    if (matchType === "MM") {
      return [
        `# \u26aa\ufe0f __**MISMATCH**__ vs ${opponentName} :sob:`,
        "Keep WA base active, attack what you can!",
      ].join("\n");
    }

    if (matchType !== "FWA") return null;
    if (expectedOutcome === "WIN") {
      return [
        `# \ud83d\udfe2 __**WIN**__ vs ${opponentName} \ud83d\udc9a`,
        "\ud83d\udde1\ufe0f 1st Attack: \u2605 \u2605 \u2605 -> Mirror",
        "\ud83d\udde1\ufe0f 2nd Attack: \u2605 \u2605 \u2606 -> any",
        "\u231b\ufe0f Only after 101+ stars -> Attack ANY base",
      ].join("\n");
    }
    if (expectedOutcome === "LOSE") {
      const loseStyle = await getLoseStyle();
      if (loseStyle === "TRIPLE_TOP_30") {
        return [
          `# \ud83d\udd34 __**LOSE**__ vs ${opponentName} \u2764\ufe0f`,
          "\ud83d\udde1\ufe0f Attack any of the top 30 bases for 1-3 stars",
          "\ud83d\udeab Do NOT attack the bottom 20 bases",
          "\ud83c\udfaf Goal is 90 stars (do not cross)",
        ].join("\n");
      }
      return [
        `# \ud83d\udd34 __**LOSE**__ vs ${opponentName} \u2764\ufe0f`,
        "\ud83d\udde1\ufe0f 1st Attack: 2\u2605 -> Mirror",
        "\ud83d\udde1\ufe0f 2nd Attack: 0-1\u2605 -> non-mirror",
        "\u23f3 Last 12hrs: 0-2\u2605 -> any",
        "\ud83c\udfaf Do NOT surpass 100 \u2605",
      ].join("\n");
    }
    return "FWA plan unavailable (expected outcome unknown).";
  }

  /** Purpose: persist clan-level war-end summary and full attack payload into history/lookup tables. */
  async persistWarEndHistory(payload: {
    eventType: EventType;
    guildId?: string | null;
    clanTag: string;
    clanName: string;
    opponentTag: string;
    opponentName: string;
    syncNumber: number | null;
    notifyRole: string | null;
    fwaPoints: number | null;
    opponentFwaPoints: number | null;
    outcome: "WIN" | "LOSE" | null;
    matchType: MatchType;
    warStartFwaPoints: number | null;
    warEndFwaPoints: number | null;
    clanStars: number | null;
    opponentStars: number | null;
    teamSize?: number | null;
    prepStartTime: Date | null;
    warStartTime: Date | null;
    preserveCurrentWar?: boolean;
    recovery?: HistoricalRecoveryOptions;
  }): Promise<number | null> {
    if (payload.eventType !== "war_ended") return null;

    const clanTag = normalizeTag(payload.clanTag);
    const opponentTag = normalizeTag(payload.opponentTag);
    if (!clanTag || !opponentTag) return null;
    let warStartTime = payload.warStartTime;
    if (!warStartTime) {
      const startCandidates = await prisma.warAttacks.findMany({
        where: { clanTag, opponentClanTag: opponentTag, attackOrder: 0 },
        select: { warStartTime: true },
      });
      const uniqueStarts = [
        ...new Map(
          startCandidates
            .filter(
              (row) =>
                row.warStartTime instanceof Date && Number.isFinite(row.warStartTime.getTime()),
            )
            .map((row) => [row.warStartTime.getTime(), row.warStartTime]),
        ).values(),
      ];
      if (uniqueStarts.length === 0 && typeof prisma.warAttacks.findFirst === "function") {
        const fallbackStart = await prisma.warAttacks.findFirst({
          where: { clanTag, opponentClanTag: opponentTag, attackOrder: 0 },
          select: { warStartTime: true },
        });
        if (
          fallbackStart?.warStartTime instanceof Date &&
          Number.isFinite(fallbackStart.warStartTime.getTime())
        ) {
          uniqueStarts.push(fallbackStart.warStartTime);
        }
      }
      if (uniqueStarts.length !== 1) return null;
      warStartTime = uniqueStarts[0];
    }

    const attacks = await prisma.warAttacks.findMany({
      where: { clanTag, warStartTime },
      orderBy: [
        { attackSeenAt: "asc" },
        { attackOrder: "asc" },
        { playerTag: "asc" },
      ],
    });

    const scopedGuildId = String(payload.guildId ?? "").trim() || null;
    const currentWhere = {
      clanTag,
      startTime: warStartTime,
      opponentTag,
      ...(scopedGuildId ? { guildId: scopedGuildId } : {}),
    };
    const currentSelect = {
      warId: true,
      guildId: true,
      inferredMatchType: true,
      matchType: true,
      state: true,
      outcome: true,
      clanName: true,
      clanTag: true,
      opponentTag: true,
      opponentName: true,
      startTime: true,
      endTime: true,
      updatedAt: true,
    };
    const currentRows = payload.recovery
      ? []
      : typeof prisma.currentWar.findMany === "function"
        ? await prisma.currentWar.findMany({ where: currentWhere, select: currentSelect })
        : await prisma.currentWar
            .findFirst({ where: currentWhere, select: currentSelect })
            .then((row) => (row ? [row] : []));
    const currentSnapshot = currentRows.length === 1 ? currentRows[0] : null;
    const attackWarIds = [
      ...new Set(
        attacks
          .map((row) => normalizedWarId(row.warId))
          .filter((warId): warId is number => warId !== null),
      ),
    ];
    const compatibleAttackWarId = attackWarIds.length === 1 ? attackWarIds[0] : null;
    const exactAttackRows = attacks.filter(
      (row) =>
        normalizeTag(row.clanTag ?? "") === clanTag &&
        normalizeTag(row.opponentClanTag ?? "") === opponentTag &&
        sameDate(row.warStartTime, warStartTime) &&
        (compatibleAttackWarId === null || normalizedWarId(row.warId) === compatibleAttackWarId),
    );
    if (attacks.length > 0 && exactAttackRows.length !== attacks.length) {
      throw new RetryableArchiveInputError(
        `[war-events] war-attacks identity mismatch; refusing archive clan=${clanTag} opponent=${opponentTag} war_start=${warStartTime.toISOString()}`,
      );
    }
    if (attackWarIds.length > 1) {
      throw new RetryableArchiveInputError(
        `[war-events] war-attacks contain multiple canonical war ids; refusing archive clan=${clanTag} opponent=${opponentTag} war_start=${warStartTime.toISOString()}`,
      );
    }
    const currentSnapshotIdentity = currentSnapshot
      ? {
          ...currentSnapshot,
          clanTag: currentSnapshot.clanTag ?? clanTag,
          opponentTag: currentSnapshot.opponentTag ?? opponentTag,
        }
      : null;
    const currentWarExact =
      currentSnapshotIdentity !== null &&
      sameIdentity({
        clanTag,
        opponentTag,
        warStartTime,
        warId: compatibleAttackWarId,
        row: {
          clanTag: currentSnapshotIdentity.clanTag,
          opponentTag: currentSnapshotIdentity.opponentTag,
          warStartTime: currentSnapshotIdentity.startTime,
          warId: currentSnapshotIdentity.warId,
        },
      });
    const timestampObservations: WarEndTimestampObservation[] = [
      ...attacks.map((row) => ({
        source: "WAR_ATTACKS" as const,
        timestamp: row.warEndTime,
        exactWar: exactAttackRows.includes(row) && attackWarIds.length <= 1,
        directApiObserved: true,
      })),
      {
        source: "CURRENT_WAR",
        timestamp: currentSnapshot?.endTime ?? null,
        exactWar: currentWarExact,
        directApiObserved: false,
      },
    ];
    const timestampDecision = resolveCanonicalWarEndTimestamp({
      observations: timestampObservations,
    });
    logWarEndTimestampDecision({
      clanTag,
      opponentTag,
      warStartTime,
      decision: timestampDecision,
    });
    const finalResultSnapshot = await this.getWarEndResultSnapshot({
      clanTag: payload.clanTag,
      opponentTag: payload.opponentTag,
      fallbackClanStars: payload.clanStars,
      fallbackOpponentStars: payload.opponentStars,
      warStartTime,
      verifiedWarEndTime: timestampDecision.timestamp,
    });
    const finalResult = {
      ...finalResultSnapshot,
      warEndTime: timestampDecision.timestamp,
    };

    const pointsDelta = this.computeWarPointsDelta({
      matchType: payload.matchType,
      before: payload.warStartFwaPoints,
      after: payload.warEndFwaPoints,
      finalResult,
    });
    const resolvedPointsAfterWar =
      payload.warEndFwaPoints !== null &&
      Number.isFinite(payload.warEndFwaPoints)
        ? payload.warEndFwaPoints
        : payload.warStartFwaPoints !== null &&
            Number.isFinite(payload.warStartFwaPoints) &&
            pointsDelta !== null &&
            Number.isFinite(pointsDelta)
          ? payload.warStartFwaPoints + pointsDelta
          : null;
    const resolvedActualOutcome = payload.recovery?.actualOutcome ?? finalResult.resultLabel;

    const participationGuildId = resolveParticipationGuildId({
      payloadGuildId: scopedGuildId,
      snapshotGuildId: currentSnapshot?.guildId ?? null,
    });
    const syncRow = participationGuildId
      ? await this.pointsSync.getCurrentSyncForClan({
          guildId: participationGuildId,
          clanTag,
          warId:
            currentSnapshot?.warId !== null &&
            currentSnapshot?.warId !== undefined
              ? String(currentSnapshot.warId)
              : null,
          warStartTime,
        })
      : null;

    const resolvedExpectedOutcome: "WIN" | "LOSE" | null =
      normalizeOutcome(payload.outcome) ??
      normalizeOutcome(currentSnapshot?.outcome ?? null) ??
      (payload.matchType === "FWA" &&
      (resolvedActualOutcome === "WIN" || resolvedActualOutcome === "LOSE")
        ? resolvedActualOutcome
        : null);

    const warIdResult = await prisma.$transaction(async (tx) => {
      if (payload.recovery) await payload.recovery.assertWriteBoundary(tx);
      if (
        timestampDecision.source === "CURRENT_WAR" &&
        currentSnapshot &&
        participationGuildId &&
        typeof tx.currentWar?.findUnique === "function"
      ) {
        const currentAtCommit = await tx.currentWar.findUnique({
          where: {
            clanTag_guildId: {
              clanTag,
              guildId: participationGuildId,
            },
          },
          select: {
            warId: true,
            clanTag: true,
            opponentTag: true,
            startTime: true,
            endTime: true,
            updatedAt: true,
          },
        });
        const stableCurrentWar =
          currentAtCommit !== null &&
          sameIdentity({
            clanTag,
            opponentTag,
            warStartTime,
            warId: compatibleAttackWarId,
            row: {
              clanTag: currentAtCommit.clanTag,
              opponentTag: currentAtCommit.opponentTag,
              warStartTime: currentAtCommit.startTime,
              warId: currentAtCommit.warId,
            },
          }) &&
          sameDate(currentAtCommit.updatedAt, currentSnapshot.updatedAt) &&
          sameDate(currentAtCommit.endTime, currentSnapshot.endTime);
        if (!stableCurrentWar) {
          throw new RetryableArchiveInputError(
            `[war-events] current-war identity changed before archive guild=${participationGuildId} clan=${clanTag} war_start=${warStartTime.toISOString()}`,
          );
        }
      }
      // Recovery never overwrites: a row created since preflight leaves nothing returned.
      const historyConflictClause = payload.recovery
        ? Prisma.sql`ON CONFLICT DO NOTHING`
        : Prisma.sql`
          ON CONFLICT ("warStartTime","clanTag","opponentTag")
          DO UPDATE SET
            "syncNumber" = EXCLUDED."syncNumber",
            "matchType" = EXCLUDED."matchType",
            "clanStars" = EXCLUDED."clanStars",
            "clanDestruction" = EXCLUDED."clanDestruction",
            "opponentStars" = EXCLUDED."opponentStars",
            "opponentDestruction" = EXCLUDED."opponentDestruction",
            "pointsAfterWar" = EXCLUDED."pointsAfterWar",
            "expectedOutcome" = EXCLUDED."expectedOutcome",
            "actualOutcome" = COALESCE(EXCLUDED."actualOutcome", "ClanWarHistory"."actualOutcome", 'UNKNOWN'),
            "prepStartTime" = EXCLUDED."prepStartTime",
            "warEndTime" = COALESCE("ClanWarHistory"."warEndTime", EXCLUDED."warEndTime"),
            "clanName" = EXCLUDED."clanName",
            "opponentName" = EXCLUDED."opponentName",
            "opponentTag" = EXCLUDED."opponentTag",
            "updatedAt" = NOW()`;
      const currentWarIds = [
        ...new Set(
          currentRows
            .map((current) => normalizedWarId(current.warId))
            .filter((warId): warId is number => warId !== null),
        ),
      ];
      const archiveWarId = await resolveArchiveWarId(tx, {
        clanTag,
        warStartTime,
        opponentTag,
        liveWarId: compatibleAttackWarId ?? (currentWarIds.length === 1 ? currentWarIds[0] : null),
      });
      const row = await tx.$queryRaw<Array<{ warId: number; warEndTime: Date | null }>>(
        Prisma.sql`
          INSERT INTO "ClanWarHistory"
            ("warId","syncNumber","matchType","clanStars","clanDestruction","opponentStars","opponentDestruction","pointsAfterWar","expectedOutcome","actualOutcome","prepStartTime","warStartTime","warEndTime","clanName","clanTag","opponentName","opponentTag","updatedAt")
          VALUES
            (${archiveWarId}, ${payload.syncNumber}, CAST(${payload.matchType} AS "WarMatchType"), ${finalResult.clanStars}, ${finalResult.clanDestruction}, ${finalResult.opponentStars}, ${finalResult.opponentDestruction}, ${resolvedPointsAfterWar}, ${resolvedExpectedOutcome}, ${resolvedActualOutcome}, ${payload.prepStartTime}, ${warStartTime}, ${finalResult.warEndTime}, ${payload.clanName}, ${clanTag}, ${payload.opponentName}, ${opponentTag}, NOW())
          ${historyConflictClause}
          RETURNING "warId", "warEndTime"
        `,
      );
      const persistedWarId = Number(row[0]?.warId ?? NaN);
      if (!Number.isFinite(persistedWarId)) {
        if (payload.recovery) throw new RetryableArchiveInputError("recovery_history_conflict");
        return null;
      }
      const persistedWarEndTime = row[0]?.warEndTime ?? null;
      let archiveTransition:
        | Awaited<
            ReturnType<WarPlanViolationService["syncArchivedEvaluationState"]>
          >
        | null = null;
      if (participationGuildId) {
        archiveTransition =
          await this.warPlanViolations.syncArchivedEvaluationState({
            tx,
            guildId: participationGuildId,
            warId: persistedWarId,
          });
      }
      const hasLiveAttacks = attacks.length > 0;
      const authoritativeTeamSize = normalizeAuthoritativeTeamSize(payload.teamSize);
      const lookupPayload = hasLiveAttacks
        ? (() => {
            const participants = attacks.filter((a) => Number(a.attackOrder) === 0);
            const pointsAwarded =
              payload.warStartFwaPoints !== null &&
              Number.isFinite(payload.warStartFwaPoints) &&
              resolvedPointsAfterWar !== null &&
              Number.isFinite(resolvedPointsAfterWar)
                ? resolvedPointsAfterWar - payload.warStartFwaPoints
                : pointsDelta;
            const attacksPayload = attacks
              .filter((a) => Number(a.attackOrder) > 0)
              .map((a) => ({
                attackerTag: a.playerTag,
                attackerName: a.playerName,
                attackerPosition: a.playerPosition,
                defenderTag: a.defenderTag,
                defenderName: a.defenderName,
                defenderPosition: a.defenderPosition,
                stars: a.stars,
                trueStars: a.trueStars,
                destruction: a.destruction,
                order: a.attackOrder,
                attackSeenAt:
                  a.attackSeenAt instanceof Date
                    ? a.attackSeenAt.toISOString()
                    : null,
              }));
            const mirrorHits = attacksPayload.filter((a) => {
              const row = attacks.find(
                (x) =>
                  x.playerTag === a.attackerTag &&
                  x.defenderTag === a.defenderTag &&
                  Number(x.attackOrder) === Number(a.order),
              );
              if (!row) return false;
              return (
                Number.isFinite(Number(row.playerPosition)) &&
                Number.isFinite(Number(row.defenderPosition)) &&
                Number(row.playerPosition) === Number(row.defenderPosition)
              );
            }).length;
            const nonMirrorHits = Math.max(0, attacksPayload.length - mirrorHits);
            return {
              warMeta: {
                warId: String(persistedWarId),
                clanTag,
                opponentTag: normalizeTag(payload.opponentTag) || null,
                state: "warEnded",
                teamSize: authoritativeTeamSize,
                teamSizeSource:
                  authoritativeTeamSize === null ? "unknown" : "war_event_snapshot",
                participantCount: participants.length,
                startTime: warStartTime.toISOString(),
                endTime: persistedWarEndTime ? persistedWarEndTime.toISOString() : null,
                result: resolvedActualOutcome.toLowerCase(),
                resultSource: payload.recovery ? "recovery" : finalResult.resultSource,
                warLogEvidence: finalResult.warLogEvidence,
                synced: true,
              },
              score: {
                clanStars: finalResult.clanStars,
                opponentStars: finalResult.opponentStars,
                clanDestruction: finalResult.clanDestruction,
                opponentDestruction: finalResult.opponentDestruction,
              },
              fwa: {
                syncNumber: payload.syncNumber ?? syncRow?.syncNum ?? null,
                pointsAwarded: pointsAwarded ?? null,
                inferred: Boolean(currentSnapshot?.inferredMatchType),
                mismatch: payload.matchType === "MM",
                blacklist: payload.matchType === "BL",
              },
              clan: {
                tag: clanTag,
                name: payload.clanName ?? currentSnapshot?.clanName ?? clanTag,
                members: participants.map((p) => ({
                  tag: p.playerTag,
                  name: p.playerName,
                  mapPosition: p.playerPosition,
                  townHall: null,
                })),
              },
              opponent: {
                tag:
                  normalizeTag(payload.opponentTag) ||
                  currentSnapshot?.opponentTag ||
                  null,
                name: payload.opponentName ?? currentSnapshot?.opponentName ?? null,
                members: Array.from(
                  new Map(
                    attacks
                      .filter((a) => Number(a.attackOrder) > 0 && a.defenderTag)
                      .map((a) => [
                        a.defenderTag,
                        {
                          tag: a.defenderTag,
                          name: a.defenderName,
                          mapPosition: a.defenderPosition,
                          townHall: null,
                        },
                      ]),
                  ).values(),
                ),
              },
              attacks: attacksPayload,
              compliance: {
                mirrorHits,
                nonMirrorHits,
                lateHits: 0,
                violations: [] as string[],
                canonical: {
                  warEndTime: persistedWarEndTime ? persistedWarEndTime.toISOString() : null,
                  participants: participants.map((p) => ({
                    playerTag: p.playerTag,
                    playerName: p.playerName,
                    playerPosition: p.playerPosition,
                    attacksUsed: p.attacksUsed,
                  })),
                  attacks: attacksPayload.map((attack) => ({
                    playerTag: attack.attackerTag,
                    playerName: attack.attackerName,
                    playerPosition: attack.attackerPosition,
                    defenderPosition: attack.defenderPosition,
                    stars: attack.stars,
                    trueStars: attack.trueStars,
                    attackOrder: attack.order,
                    attackSeenAt: attack.attackSeenAt,
                  })),
                },
              },
            };
          })()
        : await tx.$queryRaw<Array<{ payload: Prisma.JsonValue }>>(
            Prisma.sql`
              SELECT "payload"
              FROM "WarLookup"
              WHERE "warId" = ${String(persistedWarId)}
              LIMIT 1
            `,
          ).then((rows) => {
            const existingPayload = rows[0]?.payload ?? null;
            if (existingPayload === null || existingPayload === undefined) {
              throw new RetryableArchiveInputError(
                `[war-events] archive input missing live attacks and existing lookup guild=${participationGuildId ?? scopedGuildId ?? "unknown"} clan=${clanTag} war_id=${persistedWarId}`,
              );
            }
            return existingPayload;
          });
      const lookupConflictClause = payload.recovery
        ? Prisma.sql`ON CONFLICT DO NOTHING`
        : Prisma.sql`
          ON CONFLICT ("warId")
          DO UPDATE SET
            "clanTag" = EXCLUDED."clanTag",
            "opponentTag" = EXCLUDED."opponentTag",
            "startTime" = EXCLUDED."startTime",
            "endTime" = COALESCE("WarLookup"."endTime", EXCLUDED."endTime"),
            "result" = EXCLUDED."result",
          "payload" = EXCLUDED."payload"`;
      const lookupWritten = await tx.$executeRaw(
        Prisma.sql`
          INSERT INTO "WarLookup" ("warId","clanTag","opponentTag","startTime","endTime","result","payload","createdAt")
          VALUES (${String(persistedWarId)}, ${clanTag}, ${opponentTag}, ${warStartTime}, ${persistedWarEndTime}, ${resolvedActualOutcome.toLowerCase()}, ${JSON.stringify(lookupPayload)}::jsonb, NOW())
          ${lookupConflictClause}
        `,
      );
      if (payload.recovery && lookupWritten !== 1) {
        throw new RetryableArchiveInputError("recovery_lookup_conflict");
      }
      const durableLookupRows = await tx.$queryRaw<Array<{ payload: Prisma.JsonValue }>>(
        Prisma.sql`
          SELECT "payload"
          FROM "WarLookup"
          WHERE "warId" = ${String(persistedWarId)}
          LIMIT 1
        `,
      );
      const durableLookupPayload = durableLookupRows[0]?.payload ?? null;
      if (durableLookupPayload === null || durableLookupPayload === undefined) {
        throw new RetryableArchiveInputError(
          `[war-events] archive completeness verification missing durable lookup clan=${clanTag} war_id=${persistedWarId}`,
        );
      }
      if (hasLiveAttacks) {
        const participants = attacks.filter((a) => Number(a.attackOrder) === 0);
        await this.persistWarParticipationSnapshot({
          tx,
          guildId: participationGuildId,
          warId: String(persistedWarId),
          clanTag,
          opponentTag:
            normalizeTag(payload.opponentTag) ||
            currentSnapshot?.opponentTag ||
            null,
            warStartTime: currentSnapshot?.startTime ?? warStartTime,
            warEndTime: persistedWarEndTime,
          matchType: currentSnapshot?.matchType ?? payload.matchType,
          participantRows: participants,
          attackRows: attacks.filter((a) => Number(a.attackOrder) > 0),
        });
      }

      const archiveParticipantTags = completeArchiveParticipantsForIdentity({
        payload: durableLookupPayload,
        warId: persistedWarId,
        clanTag,
        opponentTag,
        warStartTime,
      });
      if (!archiveParticipantTags) {
        throw new RetryableArchiveInputError(
          `[war-events] archive completeness verification failed clan=${clanTag} opponent=${opponentTag} war_start=${warStartTime.toISOString()} war_id=${persistedWarId}`,
        );
      }
      if (participationGuildId && typeof tx.clanWarParticipation?.findMany === "function") {
        const persistedParticipation = await tx.clanWarParticipation.findMany({
          where: {
            guildId: participationGuildId,
            warId: String(persistedWarId),
            clanTag,
          },
          select: { playerTag: true },
        });
        const persistedParticipantTags = persistedParticipation.map((row) =>
          normalizeTag(row.playerTag),
        );
        if (!sameTagSet(archiveParticipantTags, persistedParticipantTags)) {
          throw new RetryableArchiveInputError(
            `[war-events] archive participation completeness verification failed guild=${participationGuildId} clan=${clanTag} war_start=${warStartTime.toISOString()} war_id=${persistedWarId}`,
          );
        }
      }

      let stagedAtCommit: Array<Record<string, unknown>> | null = null;
      if (typeof tx.warAttacks?.findMany === "function") {
        stagedAtCommit = await tx.warAttacks.findMany({
          where: { clanTag, warStartTime },
        });
        const initialEvidence = attacks.map((row) => warAttackEvidenceFingerprint(row));
        const commitEvidence = stagedAtCommit.map((row: Record<string, unknown>) =>
          warAttackEvidenceFingerprint(row),
        );
        if (
          initialEvidence.length !== commitEvidence.length ||
          initialEvidence.some((fingerprint) => !commitEvidence.includes(fingerprint))
        ) {
          throw new RetryableArchiveInputError(
            `[war-events] staged war evidence changed before archive cleanup clan=${clanTag} opponent=${opponentTag} war_start=${warStartTime.toISOString()} war_id=${persistedWarId}`,
          );
        }
        const durableRoot = asRecord(durableLookupPayload);
        const durableCompliance = asRecord(durableRoot?.compliance);
        const durableCanonical = asRecord(durableCompliance?.canonical);
        const durableAttackKeys = new Set(
          Array.isArray(durableCanonical?.attacks)
            ? durableCanonical.attacks.map((attack) => {
                const row = asRecord(attack);
                return `${normalizeTag(String(row?.playerTag ?? ""))}|${Number(row?.attackOrder)}`;
              })
            : [],
        );
        const participantSet = new Set(archiveParticipantTags);
        for (const stagedRow of stagedAtCommit) {
          const playerTag = normalizeTag(String(stagedRow.playerTag ?? ""));
          const attackOrder = Number(stagedRow.attackOrder);
          const stagedOpponentTag = normalizeTag(String(stagedRow.opponentClanTag ?? ""));
          const represented =
            attackOrder === 0
              ? participantSet.has(playerTag)
              : durableAttackKeys.has(`${playerTag}|${attackOrder}`);
          if (
            normalizeTag(String(stagedRow.clanTag ?? "")) !== clanTag ||
            stagedOpponentTag !== opponentTag ||
            !represented
          ) {
            throw new RetryableArchiveInputError(
              `[war-events] staged war evidence is not represented by durable archive clan=${clanTag} opponent=${opponentTag} war_start=${warStartTime.toISOString()} war_id=${persistedWarId} player=${playerTag || "unknown"} attack_order=${Number.isFinite(attackOrder) ? attackOrder : "unknown"}`,
            );
          }
        }
      }
      if (payload.recovery) await payload.recovery.assertBeforeCommit(tx, persistedWarId);
      if (
        typeof tx.warAttacks?.deleteMany === "function" &&
        (attacks.length > 0 || (stagedAtCommit?.length ?? 0) > 0)
      ) {
        await tx.warAttacks.deleteMany({
          where: {
            clanTag,
            opponentClanTag: opponentTag,
            warStartTime,
          },
        });
      }

      return {
        persistedWarId,
        archiveTransition,
      };
    }, payload.recovery ? RECOVERY_TRANSACTION_OPTIONS : undefined);
    if (
      warIdResult === null ||
      warIdResult === undefined ||
      !Number.isFinite(Number(warIdResult.persistedWarId))
    ) {
      return null;
    }
    const persistedWarId = Math.trunc(Number(warIdResult.persistedWarId));

    // Registry auto-registration: only a live, exact CurrentWar row that a leader explicitly
    // confirmed as BL qualifies. Recovery has no snapshot, and inferred/unknown types never register.
    // The pre-archive snapshot can be stale (a leader may have corrected the type meanwhile), so the
    // registry insert re-checks and locks the exact CurrentWar row in one transaction.
    if (
      !payload.recovery &&
      currentWarExact &&
      payload.matchType === "BL" &&
      currentSnapshot?.matchType === "BL" &&
      currentSnapshot.inferredMatchType === false
    ) {
      try {
        const registration = await new BlacklistClanService().registerConfirmedBlacklistOpponent({
          opponentTag,
          opponentName: payload.opponentName ?? currentSnapshot.opponentName ?? null,
          warId: persistedWarId,
          warStartTime,
          fence: { clanTag, guildId: scopedGuildId },
        });
        console.info(
          `[blacklist-registry] event=confirmed_war_registration outcome=${registration.outcome} war_id=${persistedWarId} opponent=${opponentTag}`,
        );
      } catch (error) {
        console.warn(
          `[blacklist-registry] event=confirmed_war_registration outcome=failure war_id=${persistedWarId} error=${formatError(error)}`,
        );
      }
    }

    try {
      const historyReader = (prisma as unknown as {
        clanWarHistory?: { findUnique?: (args: unknown) => Promise<{
          syncNumber: number | null;
          matchType: string | null;
          prepStartTime: Date | null;
        } | null> };
      }).clanWarHistory?.findUnique;
      if (historyReader) {
        const canonicalHistory = await historyReader({
          where: { warId: persistedWarId },
          select: {
            syncNumber: true,
            matchType: true,
            prepStartTime: true,
          },
        });
        await this.syncCycles.bindFromEndedWar({
          guildId: participationGuildId,
          syncNumber: canonicalHistory?.syncNumber ?? null,
          matchType: canonicalHistory?.matchType ?? null,
          preparationStartTime: canonicalHistory?.prepStartTime ?? null,
        });
      }
    } catch (error) {
      console.warn(
        `[sync-cycle] event=bind outcome=failure guild_id=${participationGuildId ?? "unknown"} war_id=${persistedWarId} error=${formatError(error)}`,
      );
    }

    // Normalize the retained CurrentWar row before the optional active-row cleanup.
    // Both writes below are not guild-scoped, so historical recovery skips them.
    if (!payload.recovery) {
      await prisma.currentWar.updateMany({
        where: { clanTag, startTime: warStartTime, warId: null },
        data: { warId: persistedWarId },
      });
      await this.pointsSync.attachWarId({
        clanTag,
        warStartTime,
        warId: String(persistedWarId),
      });
    }

    if (participationGuildId) {
      try {
        await this.warPlanViolations.finalizeEvaluation({
          guildId: participationGuildId,
          warId: persistedWarId,
        });
      } catch (error) {
        console.error(
          `[war-plan-violation] event=finalization_error guild=${participationGuildId} war_id=${persistedWarId} clan_tag=${clanTag} error=${formatError(error)}`,
        );
      }
    }

    const archiveTransition = warIdResult.archiveTransition;
    if (archiveTransition && archiveTransition.action !== "created") {
      const action =
        archiveTransition.action === "terminalized"
          ? "evaluation_terminalized_non_fwa"
          : archiveTransition.action === "reactivated"
            ? "evaluation_reactivated"
            : "evaluation_canonical_reset";
      console.info(
        [
          `[war-plan-violation] event=${action}`,
          `guild=${archiveTransition.guildId}`,
          `war_id=${archiveTransition.warId}`,
          `evaluation_id=${archiveTransition.evaluationId || "unknown"}`,
          `previous_status=${archiveTransition.previousStatus ?? "null"}`,
          `stored_match_type=${archiveTransition.previousMatchType ?? "null"}`,
          `stored_expected_outcome=${
            archiveTransition.previousExpectedOutcome ?? "null"
          }`,
          `current_match_type=${archiveTransition.currentMatchType ?? "null"}`,
          `current_expected_outcome=${
            archiveTransition.currentExpectedOutcome ?? "null"
          }`,
          `violation_count=${archiveTransition.violationCount}`,
        ].join(" "),
      );
    }

    // Ephemeral lifecycle: staged WarAttacks were cleared atomically in the archive transaction.
    if (!payload.preserveCurrentWar && !payload.recovery) {
      await prisma.currentWar.deleteMany({
        where: { warId: persistedWarId },
      });
    }
    return persistedWarId;
  }

  /** Purpose: resolve final result snapshot from war log with fallbacks. */
  async getWarEndResultSnapshot(input: {
    clanTag: string;
    opponentTag: string;
    fallbackClanStars: number | null;
    fallbackOpponentStars: number | null;
    warStartTime: Date | null;
    verifiedWarEndTime?: Date | null;
  }): Promise<WarEndResultEvidence> {
    const log = await this.coc.getClanWarLogResult(input.clanTag, 10);
    const normalizedOpponentTag = normalizeTag(input.opponentTag);
    // Compare the full API timestamp. parseCocTime drops milliseconds.
    const end = input.verifiedWarEndTime;
    const endTime = end && Number.isFinite(end.getTime())
      ? end.toISOString().replace(/[-:]/g, "")
      : null;
    const matches =
      log.status === "available" && normalizedOpponentTag && endTime
        ? log.entries.filter(
            (entry) => entry?.endTime === endTime && normalizeTag(entry.opponent?.tag) === normalizedOpponentTag,
          )
        : [];
    const matched = matches.length === 1 ? matches[0] : null;
    const warLogEvidence: WarEndResultEvidence["warLogEvidence"] = log.status === "unavailable"
      ? log
      : { status: "available", match: matched ? "exact" : matches.length ? "ambiguous" : "none" };

    // Never manufacture a result by combining one side of each score.
    const logClan = validStars(matched?.clan?.stars);
    const logOpponent = validStars(matched?.opponent?.stars);
    const localClan = validStars(input.fallbackClanStars);
    const localOpponent = validStars(input.fallbackOpponentStars);
    const result = String(matched?.result ?? "").toUpperCase();
    const logOutcome = scoreOutcome(logClan, logOpponent) ??
      (result === "WIN" || result === "LOSE" || result === "TIE" ? result : null);
    const localOutcome = scoreOutcome(localClan, localOpponent);

    return {
      warLogEvidence,
      resultSource: logOutcome ? "war_log" : localOutcome ? "local_score" : "unknown",
      resultLabel: logOutcome ?? localOutcome ?? "UNKNOWN",
      clanStars: logOutcome ? logClan : localClan,
      opponentStars: logOutcome ? logOpponent : localOpponent,
      clanDestruction: validDestruction(matched?.clan?.destructionPercentage),
      opponentDestruction: validDestruction(matched?.opponent?.destructionPercentage),
      // Clan-war-log entries do not carry the exact war start or ID. Their
      // timestamp is therefore never promoted to canonical archive authority.
      warEndTime: null,
    };
  }

  /** Purpose: compute missed-both and not-following-plan member lists for the target war. */
  async getWarComplianceSnapshot(
    clanTagInput: string,
    preferredWarStartTime: Date | null,
    matchType: MatchType,
    expectedOutcome: "WIN" | "LOSE" | null,
  ): Promise<WarComplianceSnapshot> {
    return this.compliance.getComplianceSnapshot({
      clanTag: clanTagInput,
      preferredWarStartTime,
      matchType,
      expectedOutcome,
    });
  }

  /** Purpose: read configured lose-war style for a tracked clan. */
  private async getLoseStyleForClan(
    clanTagInput: string,
  ): Promise<FwaLoseStyle> {
    const clanTagWithHash = normalizeTag(clanTagInput);
    const clanTagBare = clanTagWithHash.replace(/^#/, "");
    if (!clanTagWithHash) return "TRIPLE_TOP_30";
    const row = await prisma.trackedClan.findFirst({
      where: {
        OR: [
          { tag: { equals: clanTagWithHash, mode: "insensitive" } },
          { tag: { equals: clanTagBare, mode: "insensitive" } },
        ],
      },
      select: { loseStyle: true },
    });
    const loseStyle = String(row?.loseStyle ?? "").toUpperCase();
    if (loseStyle === "TRADITIONAL" || loseStyle === "TRIPLE_TOP_30") {
      return loseStyle;
    }
    return "TRIPLE_TOP_30";
  }

  /** Purpose: delegate war-end points delta calculation to shared core logic. */
  private computeWarPointsDelta(input: {
    matchType: MatchType;
    before: number | null;
    after: number | null;
    finalResult: WarEndResultSnapshot;
  }): number | null {
    // An unknown result cannot establish a zero change in archived points.
    if (input.finalResult.resultLabel === "UNKNOWN" && input.matchType !== "MM") return null;
    return computeWarPointsDeltaForTest(input);
  }

  /** Purpose: snapshot per-player war participation before current-war rows are deleted. */
  private async persistWarParticipationSnapshot(input: {
    tx: Prisma.TransactionClient;
    guildId: string | null;
    warId: string;
    clanTag: string;
    opponentTag: string | null;
    warStartTime: Date;
    warEndTime: Date | null;
    matchType: MatchType | null;
    participantRows: ParticipationParticipantInput[];
    attackRows: ParticipationAttackInput[];
  }): Promise<void> {
    if (!input.guildId) return;
    const rows = buildParticipationRows({ ...input, guildId: input.guildId });
    if (rows.length === 0) return;

    await input.tx.clanWarParticipation.createMany({
      data: rows,
      skipDuplicates: true,
    });
  }
}
