/**
 * Purpose: the accounts an incoming account could replace (#2163). Composition effect comes only from the shared
 * placement simulation of full rosters; leadership signals are read separately and never change it. A clan with open
 * slots has no replacements: its vacancies come first.
 */
import { prisma } from "../prisma";
import { getCompoWarDisplayBucket, type CompoWarDisplayBucket } from "../helper/compoWarWeightBuckets";
import {
  loadCompoActualStateContext,
  type CompoActualStateContext,
} from "./CompoActualStateService";
import { countRushedCompoMembers } from "./CompoAdviceService";
import { CompoPlacementService, type CompoPlacementResult } from "./CompoPlacementService";
import { InactiveWarService } from "./InactiveWarService";
import { getPlayerLinkTrustTier, normalizePlayerTag } from "./PlayerLinkService";
import { normalizeClanLeadershipRole } from "./ClanLeadershipRole";
import { inactivityFreshObservationCutoff, inactivityObservationSettings, provenInactiveDays } from "../helper/inactivityDaysEvidence";
import { eligibleFillerBucket, isStaffPlacementCandidateRole, nativePlacementBucket, type PlacementCandidateEvidence } from "../helper/compoPlaceShortlist";
import { WarPlanViolationHistoryService } from "./WarPlanViolationHistoryService";

export type CompoReplacementTypeFilter =
  | "filler"
  | "inactive"
  | "unlinked"
  | "improves"
  | "violations";

export type CompoReplacementViewMode = "priority" | "all";

export type CompoReplacementFilter = {
  clanTag?: string | null;
  view: CompoReplacementViewMode;
  types?: CompoReplacementTypeFilter[];
  minimumViolations?: number;
};

export type CompoReplacementReasonFlags = {
  filler: boolean;
  inactive: boolean;
  unlinked: boolean;
  /** Replacing this account with the incoming one raises the clan's score. */
  improves: boolean;
};

export type CompoReplacementCandidate = {
  clanTag: string;
  clanName: string;
  playerTag: string;
  playerName: string;
  resolvedWeight: number;
  resolvedBucket: CompoWarDisplayBucket;
  discordUserId: string | null;
  discordMention: string | null;
  inactiveLabel: string | null;
  /** Leadership signal: whole days since last seen, only when past the inactivity threshold. */
  lastSeenDays: number | null;
  /** Leadership signal: missed wars in the recent inactive-war window. */
  missedWars: number | null;
  /** Leadership signal: town hall above the one its weight bucket is named for. */
  rushed: boolean;
  /** Composition effect only; never mixed into the leadership signals above. */
  compositionEffect: CompoReplacementCompositionEffect | null;
  violationCount30d: number;
  reasons: CompoReplacementReasonFlags;
  shortlist?: PlacementCandidateEvidence;
};

/** Simulated effect of replacing one account with the incoming one. */
export type CompoReplacementCompositionEffect = {
  gain: number;
  similarCountDelta: number;
  conditional: boolean;
};

export type CompoReplacementClanSummary = {
  clanTag: string;
  clanName: string;
  uniqueCandidateCount: number;
  fillerCount: number;
  inactiveCount: number;
  unlinkedCount: number;
  improvesCount: number;
  evaluationStatus?: "evaluated" | "unavailable";
};

export type CompoReplacementEvaluation = {
  status:
    | "evaluated_with_candidates"
    | "evaluated_no_candidates"
    | "unavailable"
    | "partial";
  reasonCode: string | null;
  eligibleClanTags: string[];
  unavailableClanTags: string[];
  /** Clans left out because they have open slots. */
  vacancyClanTags?: string[];
};

export type CompoReplacementResolution = {
  inputWeight: number;
  bucket: CompoWarDisplayBucket | null;
  summaryByClan: CompoReplacementClanSummary[];
  candidates: CompoReplacementCandidate[];
  evaluation: CompoReplacementEvaluation;
};

export type CompoReplacementFilterResult = {
  candidates: CompoReplacementCandidate[];
  totalCandidateCount: number;
  filteredCount: number;
};

type ReplacementCandidateSeed = {
  clanTag: string;
  clanName: string;
  playerTag: string;
  playerName: string;
  resolvedWeight: number;
  resolvedBucket: CompoWarDisplayBucket;
  discordUserId: string | null;
  inactiveLabel: string | null;
  lastSeenDays: number | null;
  missedWars: number | null;
  rushed: boolean;
  compositionEffect: CompoReplacementCompositionEffect | null;
  reasons: CompoReplacementReasonFlags;
  shortlist?: PlacementCandidateEvidence;
};

function normalizeTagLike(input: string): string {
  return normalizePlayerTag(input);
}

function isPositiveWeight(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function buildDiscordMention(discordUserId: string | null): string | null {
  return discordUserId ? `<@${discordUserId}>` : null;
}

function sortCandidatesForDisplay(
  left: ReplacementCandidateSeed,
  right: ReplacementCandidateSeed,
  clanOrder: Map<string, number>,
): number {
  const leftOrder = clanOrder.get(left.clanTag) ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = clanOrder.get(right.clanTag) ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;

  const leftName = left.playerName.toLowerCase();
  const rightName = right.playerName.toLowerCase();
  if (leftName !== rightName) return leftName.localeCompare(rightName);

  return left.playerTag.localeCompare(right.playerTag);
}

function summarizeCandidatesByClan(
  candidates: CompoReplacementCandidate[],
  clanOrder: Map<string, number>,
): CompoReplacementClanSummary[] {
  const summaryByClan = new Map<string, CompoReplacementClanSummary>();
  for (const candidate of candidates) {
    const existing =
      summaryByClan.get(candidate.clanTag) ?? {
        clanTag: candidate.clanTag,
        clanName: candidate.clanName,
        uniqueCandidateCount: 0,
        fillerCount: 0,
        inactiveCount: 0,
        unlinkedCount: 0,
        improvesCount: 0,
      };
    existing.uniqueCandidateCount += 1;
    if (candidate.reasons.filler) existing.fillerCount += 1;
    if (candidate.reasons.inactive) existing.inactiveCount += 1;
    if (candidate.reasons.unlinked) existing.unlinkedCount += 1;
    if (candidate.reasons.improves) existing.improvesCount += 1;
    summaryByClan.set(candidate.clanTag, existing);
  }

  return [...summaryByClan.values()].sort((left, right) => {
    const leftOrder = clanOrder.get(left.clanTag) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = clanOrder.get(right.clanTag) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.clanName.localeCompare(right.clanName);
  });
}

function normalizeMinimumViolations(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function hasReplacementType(
  candidate: CompoReplacementCandidate,
  type: CompoReplacementTypeFilter,
): boolean {
  if (type === "filler") return candidate.reasons.filler;
  if (type === "inactive") return candidate.reasons.inactive;
  if (type === "unlinked") return candidate.reasons.unlinked;
  if (type === "improves") return candidate.reasons.improves;
  return candidate.violationCount30d > 0;
}

function isPriorityReplacementCandidate(candidate: CompoReplacementCandidate): boolean {
  return candidate.reasons.filler || candidate.reasons.inactive || candidate.violationCount30d > 0;
}

/** Purpose: rank resolved replacement candidates without changing eligibility or persistence. */
export function compareCompoReplacementCandidates(
  left: CompoReplacementCandidate,
  right: CompoReplacementCandidate,
): number {
  if (left.reasons.filler !== right.reasons.filler) {
    return left.reasons.filler ? -1 : 1;
  }
  if (left.violationCount30d !== right.violationCount30d) {
    return right.violationCount30d - left.violationCount30d;
  }
  if (left.reasons.inactive !== right.reasons.inactive) {
    return left.reasons.inactive ? -1 : 1;
  }
  if (left.reasons.unlinked !== right.reasons.unlinked) {
    return left.reasons.unlinked ? -1 : 1;
  }

  const compositionOnly = (candidate: CompoReplacementCandidate) =>
    candidate.reasons.improves &&
    !candidate.reasons.filler &&
    !candidate.reasons.inactive &&
    !candidate.reasons.unlinked &&
    candidate.violationCount30d <= 0;
  const leftOnly = compositionOnly(left);
  if (leftOnly !== compositionOnly(right)) return leftOnly ? 1 : -1;
  if (leftOnly) {
    const gain = (right.compositionEffect?.gain ?? 0) - (left.compositionEffect?.gain ?? 0);
    if (gain !== 0) return gain;
  }

  const nameCompare = left.playerName.toLowerCase().localeCompare(right.playerName.toLowerCase());
  if (nameCompare !== 0) return nameCompare;
  return left.playerTag.localeCompare(right.playerTag);
}

/** Purpose: apply pure clan/view/type/violation filters and deterministic ranking to resolved candidates. */
export function filterAndSortCompoReplacementCandidates(input: {
  candidates: CompoReplacementCandidate[];
  filter: CompoReplacementFilter;
}): CompoReplacementFilterResult {
  const hasClanFilter = Boolean(input.filter.clanTag?.trim());
  const requestedClanTag = hasClanFilter ? normalizeTagLike(input.filter.clanTag ?? "") : null;
  const types = [...new Set(input.filter.types ?? [])];
  const hasExplicitTypes = types.length > 0;
  const minimumViolations = normalizeMinimumViolations(input.filter.minimumViolations);
  const filtered = input.candidates
    .filter((candidate) => {
      if (
        hasClanFilter &&
        (!requestedClanTag || normalizeTagLike(candidate.clanTag) !== requestedClanTag)
      ) {
        return false;
      }
      if (candidate.violationCount30d < minimumViolations) return false;

      if (hasExplicitTypes) {
        return types.some((type) => hasReplacementType(candidate, type));
      }
      return input.filter.view === "all" || isPriorityReplacementCandidate(candidate);
    })
    .sort(compareCompoReplacementCandidates);

  return {
    candidates: filtered,
    totalCandidateCount: input.candidates.length,
    filteredCount: filtered.length,
  };
}

/** Purpose: resolve DB-backed replacement candidates for one incoming weight without changing anything. */
export class CompoReplacementService {
  constructor(
    private readonly inactiveWarService = new InactiveWarService(),
    private readonly violationHistoryService = new WarPlanViolationHistoryService(),
    private readonly placementService: Pick<CompoPlacementService, "evaluate"> = new CompoPlacementService(),
  ) {}

  async resolveReplacementCandidates(input: {
    guildId?: string | null;
    weight: number;
    bucket?: CompoWarDisplayBucket | null;
    context?: CompoActualStateContext | null;
    /** The request's existing placement result, so the reference is not loaded twice. */
    placement?: CompoPlacementResult | null;
    includeViolationCounts?: boolean;
    includeShortlistEvidence?: boolean;
  }): Promise<CompoReplacementResolution> {
    const bucket = input.bucket ?? getCompoWarDisplayBucket(input.weight);
    const context =
      input.context ?? (await loadCompoActualStateContext(input.guildId ?? null));
    const emptySummary = (clan: { clanTag: string; clanName: string }): CompoReplacementClanSummary => ({
      clanTag: clan.clanTag,
      clanName: clan.clanName,
      uniqueCandidateCount: 0,
      fillerCount: 0,
      inactiveCount: 0,
      unlinkedCount: 0,
      improvesCount: 0,
    });
    const buildUnavailable = (reasonCode: string): CompoReplacementResolution => ({
      inputWeight: input.weight,
      bucket,
      summaryByClan: context.clans.map((clan) => ({ ...emptySummary(clan), evaluationStatus: "unavailable" })),
      candidates: [],
      evaluation: {
        status: "unavailable",
        reasonCode,
        eligibleClanTags: [],
        unavailableClanTags: context.clans.map((clan) => clan.clanTag),
        vacancyClanTags: [],
      },
    });
    if (!bucket) return buildUnavailable("invalid_weight_bucket");
    if (context.clans.length === 0) return buildUnavailable("roster_context_empty");

    const placement =
      input.placement ??
      (await this.placementService.evaluate({
        guildId: input.guildId ?? null,
        weight: input.weight,
        context,
        fullRostersOnly: true,
      }));
    if (placement.reference?.status !== "ELIGIBLE") return buildUnavailable("reference_unavailable");

    const vacancyClanTags = placement.clans.filter((clan) => clan.availability === "vacancy").map((clan) => clan.clanTag);
    const evaluated = placement.clans.filter((clan) => clan.availability === "replacement" && clan.verdict !== "unknown");
    const eligibleClanTags = evaluated.map((clan) => clan.clanTag);
    const unavailableClanTags = placement.clans
      .filter((clan) => clan.availability !== "vacancy" && clan.verdict === "unknown")
      .map((clan) => clan.clanTag);
    // Placement order is best first, so the clans with the most useful swap lead the drill-down.
    const clanOrder = new Map(placement.clans.map((clan, index) => [clan.clanTag, index] as const));

    const rosters = context.clans.filter((clan) => eligibleClanTags.includes(clan.clanTag));
    const allPlayerTags = [...new Set(
      rosters.flatMap((clan) => clan.members.map((member) => normalizeTagLike(member.playerTag)).filter(Boolean)),
    )];
    const guildId = allPlayerTags.length > 0 ? input.guildId : null;

    const safeShortlistRead = async <T>(read: Promise<T>, fallback: T): Promise<T> =>
      input.includeShortlistEvidence ? read.catch(() => fallback) : read;
    const [fillerRows, playerLinks, playerActivityRows, inactiveWarRows] = await Promise.all([
      guildId
        ? prisma.fillerAccount.findMany({
            where: { guildId },
            orderBy: [{ createdAt: "asc" }, { playerTag: "asc" }],
            select: { playerTag: true },
          })
        : Promise.resolve([] as Array<{ playerTag: string }>),
      allPlayerTags.length > 0
        ? safeShortlistRead(prisma.playerLink.findMany({
            where: { playerTag: { in: allPlayerTags } },
            select: {
              playerTag: true,
              discordUserId: true,
              linkSource: true,
              verificationStatus: true,
              verificationMethod: true,
            },
          }), null)
        : Promise.resolve([]),
      guildId
        ? safeShortlistRead(prisma.playerActivity.findMany({
            where: {
              guildId,
              tag: { in: allPlayerTags },
            },
            select: {
              tag: true,
              lastSeenAt: true,
              updatedAt: true,
              clanTag: true,
            },
          }), [])
        : Promise.resolve([]),
      guildId
        ? safeShortlistRead(this.inactiveWarService.listInactiveWarPlayers({
            guildId, wars: 3,
            ...(input.includeShortlistEvidence ? { consecutive: true } : {}),
          }), null)
        : Promise.resolve(null),
    ]);

    const fillerTagSet = new Set(
      fillerRows
        .map((row) => normalizeTagLike(row.playerTag))
        .filter((tag): tag is string => Boolean(tag)),
    );
    const linkedUserIdByPlayerTag = new Map<string, string>();
    const linkByTag = new Map((playerLinks ?? []).map((row) => [normalizeTagLike(row.playerTag), row]));
    const now = Date.now();
    const evidenceKey = (clan: string | null, player: string | null) => `${normalizeTagLike(clan ?? "")}|${normalizeTagLike(player ?? "")}`;
    const provenDaysByClanPlayer = new Map<string, number>();
    const activityFence = inactivityFreshObservationCutoff(now);
    const minActivityCoverage = inactivityObservationSettings().minCoverage;
    const currentActivities = new Map(playerActivityRows.map((row) => [evidenceKey(row.clanTag, row.tag), row]));
    const clansWithFreshActivity = new Set(rosters.filter((clan) =>
      clan.members.length > 0 && clan.members.filter((member) =>
        (currentActivities.get(evidenceKey(clan.clanTag, member.playerTag))?.updatedAt?.getTime() ?? -1) >= activityFence.getTime(),
      ).length / clan.members.length >= minActivityCoverage,
    ).map((clan) => normalizeTagLike(clan.clanTag)));
    for (const row of playerActivityRows) {
      if (!clansWithFreshActivity.has(normalizeTagLike(row.clanTag ?? ""))) continue;
      const days = provenInactiveDays({ now, days: 6, lastSeenAt: row.lastSeenAt, observedAt: row.updatedAt });
      if (days !== null) provenDaysByClanPlayer.set(evidenceKey(row.clanTag, row.tag), days);
    }
    const threeMissedWarKeys = new Set(inactiveWarRows?.results
      .filter((row) => row.warsAvailable >= 3 && row.participationWars === 3 && row.missedWars === 3)
      .map((row) => evidenceKey(row.clanTag, row.playerTag)) ?? []);
    for (const row of playerLinks ?? []) {
      const playerTag = normalizeTagLike(row.playerTag);
      const discordUserId = String(row.discordUserId ?? "").trim();
      if (!playerTag || !discordUserId) continue;
      if (!linkedUserIdByPlayerTag.has(playerTag)) {
        linkedUserIdByPlayerTag.set(playerTag, discordUserId);
      }
    }

    const lastSeenDaysByPlayerTag = new Map<string, number>();
    const missedWarsByPlayerTag = new Map<string, number>();
    const inactiveCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    for (const row of playerActivityRows) {
      const playerTag = normalizeTagLike(row.tag);
      if (!playerTag || !row.lastSeenAt || lastSeenDaysByPlayerTag.has(playerTag)) continue;
      if (row.lastSeenAt.getTime() < inactiveCutoff.getTime()) {
        lastSeenDaysByPlayerTag.set(
          playerTag,
          Math.max(1, Math.floor((Date.now() - row.lastSeenAt.getTime()) / (24 * 60 * 60 * 1000))),
        );
      }
    }
    for (const row of inactiveWarRows?.results ?? []) {
      const playerTag = normalizeTagLike(row.playerTag);
      if (!playerTag || (row.missedWars ?? 0) <= 0) continue;
      missedWarsByPlayerTag.set(playerTag, Math.max(1, Math.trunc(row.missedWars ?? 0)));
    }

    const uniqueByKey = new Map<string, ReplacementCandidateSeed>();
    for (const clan of rosters) {
      const result = evaluated.find((entry) => entry.clanTag === clan.clanTag)!;
      const swaps = new Map(
        (result.verdict === "unknown" ? [] : result.swaps).map((swap) => [normalizeTagLike(swap.removePlayerTag), swap]),
      );
      for (const member of clan.members) {
        const playerTag = normalizeTagLike(member.playerTag);
        if (!playerTag || normalizeClanLeadershipRole(member.role) || !isPositiveWeight(member.resolvedWeight)) continue;

        const resolvedBucket = getCompoWarDisplayBucket(member.resolvedWeight);
        if (!resolvedBucket) continue;
        const swap = swaps.get(playerTag);
        const discordUserId = linkedUserIdByPlayerTag.get(playerTag) ?? null;
        const lastSeenDays = lastSeenDaysByPlayerTag.get(playerTag) ?? null;
        const missedWars = missedWarsByPlayerTag.get(playerTag) ?? null;
        const reasons: CompoReplacementReasonFlags = {
          filler: fillerTagSet.has(playerTag),
          inactive: lastSeenDays !== null || missedWars !== null,
          unlinked: discordUserId === null,
          improves: swap?.beneficial === true,
        };
        const qualifiesBySignal =
          resolvedBucket === bucket && (reasons.filler || reasons.inactive || reasons.unlinked);
        // Ensure that overflow from the main view is also discoverable in the detailed explorer.
        const incomingNative = nativePlacementBucket(placement.incomingBucket);
        const actionableSeed = reasons.filler && swap && isStaffPlacementCandidateRole(member.role)
          && incomingNative && eligibleFillerBucket(result, member.resolvedWeight, incomingNative)
          && swap.proportionalGain >= 0;
        if (!qualifiesBySignal && !reasons.improves && !actionableSeed) continue;

        const key = `${clan.clanTag}|${playerTag}`;
        if (uniqueByKey.has(key)) continue;
        uniqueByKey.set(key, {
          clanTag: clan.clanTag,
          clanName: clan.clanName,
          playerTag,
          playerName: member.playerName?.trim() || playerTag,
          resolvedWeight: member.resolvedWeight,
          resolvedBucket,
          discordUserId,
          inactiveLabel: lastSeenDays !== null ? `${lastSeenDays}d` : missedWars !== null ? `${missedWars}WAR` : null,
          lastSeenDays,
          missedWars,
          rushed: countRushedCompoMembers([member]) > 0,
          compositionEffect: swap
            ? {
                gain: swap.proportionalGain,
                similarCountDelta: swap.similarCountDelta,
                conditional: result.basis === "conditional",
              }
            : null,
          reasons,
          ...(input.includeShortlistEvidence ? {
            shortlist: {
              nonLeader: isStaffPlacementCandidateRole(member.role),
              inactiveDays: provenDaysByClanPlayer.get(evidenceKey(clan.clanTag, playerTag)) ?? null,
              noAttackWars: threeMissedWarKeys.has(evidenceKey(clan.clanTag, playerTag)),
              // A clean absence is known unlinked; revoked or untrusted rows are not evidence.
              knownUnlinked: playerLinks !== null && !linkByTag.has(playerTag),
              linkKnown: playerLinks !== null && (!linkByTag.has(playerTag) || (
                discordUserId !== null && ["verified", "trusted", "legacy"].includes(getPlayerLinkTrustTier(linkByTag.get(playerTag)!))
              )),
            },
          } : {}),
        });
      }
    }

    const violationCountByCandidateKey = new Map<string, number>();
    if (input.includeViolationCounts === true && input.guildId && uniqueByKey.size > 0) {
      const seedsByClan = new Map<string, ReplacementCandidateSeed[]>();
      for (const seed of uniqueByKey.values()) {
        const clanSeeds = seedsByClan.get(seed.clanTag) ?? [];
        clanSeeds.push(seed);
        seedsByClan.set(seed.clanTag, clanSeeds);
      }

      await Promise.all(
        [...seedsByClan.entries()].map(async ([clanTag, seeds]) => {
          const result = await safeShortlistRead(this.violationHistoryService.getClanPlayerViolationCounts({
            guildId: input.guildId as string,
            clanTag,
            playerTags: seeds.map((seed) => seed.playerTag),
            period: "30d",
          }), null);
          if (!result) return;
          for (const seed of seeds) {
            const count = result.violationCountByPlayerTag.get(seed.playerTag) ?? 0;
            violationCountByCandidateKey.set(
              `${seed.clanTag}|${seed.playerTag}`,
              Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0,
            );
          }
        }),
      );
    }

    const candidates = [...uniqueByKey.values()]
      .sort((left, right) => sortCandidatesForDisplay(left, right, clanOrder))
      .map((seed) => ({
        ...seed,
        discordMention: buildDiscordMention(seed.discordUserId),
        violationCount30d:
          violationCountByCandidateKey.get(`${seed.clanTag}|${seed.playerTag}`) ?? 0,
      }));

    const candidateSummaryByClan = summarizeCandidatesByClan(candidates, clanOrder);
    const summaryByClan = [...context.clans]
      .sort((left, right) => (clanOrder.get(left.clanTag) ?? 0) - (clanOrder.get(right.clanTag) ?? 0))
      .map((clan) => {
        const existing = candidateSummaryByClan.find((summary) => summary.clanTag === clan.clanTag);
        if (existing) return existing;
        return {
          ...emptySummary(clan),
          ...(unavailableClanTags.includes(clan.clanTag)
            ? { evaluationStatus: "unavailable" as const }
            : {}),
        };
      });

    return {
      inputWeight: input.weight,
      bucket,
      summaryByClan,
      candidates,
      evaluation: {
        status: unavailableClanTags.length === 0
          ? candidates.length > 0
            ? "evaluated_with_candidates"
            : "evaluated_no_candidates"
          : eligibleClanTags.length === 0
            ? "unavailable"
            : "partial",
        reasonCode: unavailableClanTags.length > 0 ? "partial_clan_eligibility" : null,
        eligibleClanTags,
        unavailableClanTags,
        vacancyClanTags,
      },
    };
  }
}
