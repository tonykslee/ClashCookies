import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";
import { cwlEventResolutionService } from "./CwlEventResolutionService";
import {
  cwlStateService,
  canonicalizeCwlSeasonRosterEntries,
  type CwlActualLineup,
  type CwlSeasonRosterEntry,
} from "./CwlStateService";
import { normalizeClanTag, normalizePersistedPlayerName, normalizePlayerTag } from "./PlayerLinkService";
import { FwaClanMembersSyncService } from "./fwa-feeds/FwaClanMembersSyncService";
import { homeRosterFilter } from "./RosterHomeGuild";
import { rosterService, ROSTER_LIFECYCLE_STATE } from "./RosterService";

type CwlRotationPlanPlayerRow = {
  playerTag: string;
  playerName: string;
  assignmentOrder: number;
  manualOverride?: boolean;
};

type CwlRotationSeedRosterEntry = CwlSeasonRosterEntry & {
  weight: number | null;
  sourcePosition: number | null;
};

type CwlRotationMetadataRosterRow = {
  playerTag: string;
  playerName: string;
  townHall: number | null;
  weight: number | null;
  sourcePosition: number | null;
};

type CwlRotationPlayerIdentity = {
  playerTag: string;
  playerName: string | null;
};

type CwlRotationPlanDayWriteInput = {
  roundDay: number;
  lineupSize: number;
  locked: boolean;
  metadata: Prisma.InputJsonValue;
  members: CwlRotationPlanPlayerRow[];
};

type CwlRotationPlanWriteInput = {
  eventInstanceId: string;
  clanTag: string;
  season: string;
  version: number;
  rosterSize: number;
  generatedFromRoundDay: number | null;
  excludedPlayerTags: string[];
  warningSummary: string | null;
  metadata: Prisma.InputJsonValue;
  days: CwlRotationPlanDayWriteInput[];
};

export type CwlRotationPlanExportDayRow = {
  playerTag: string;
  playerName: string;
  subbedOut: boolean;
  assignmentOrder: number;
  townHall: number | null;
  weight: number | null;
  sourcePosition: number | null;
};

export type CwlRotationPlanExportDay = {
  roundDay: number;
  lineupSize: number;
  locked: boolean;
  rows: CwlRotationPlanExportDayRow[];
  metadata: Record<string, unknown> | null;
};

export type CwlRotationPlanExport = {
  eventInstanceId: string;
  season: string;
  clanTag: string;
  clanName: string | null;
  leagueLabel?: string | null;
  rosterId: string | null;
  rosterTitle: string | null;
  rosterShortName: string | null;
  clanDisplayName: string | null;
  sourceLabel: string | null;
  version: number;
  updatedAt: Date;
  rosterSize: number;
  generatedFromRoundDay: number | null;
  excludedPlayerTags: string[];
  warningSummary: string | null;
  metadata: Record<string, unknown> | null;
  days: CwlRotationPlanExportDay[];
};

type CwlRotationPlanWriteTx = Prisma.TransactionClient;

type CwlRotationEligibilitySourceMode = "manual_observed_season_roster" | "explicit_signup_roster";

type CwlRotationNotEnoughPlayersDiagnostics = {
  sourceMode: CwlRotationEligibilitySourceMode;
  observedSeasonRosterCount: number;
  correspondingSignupRosterCount: number | null;
  currentRoundMemberCount: number | null;
  excludedCount: number;
  eligibleAfterExclusionsCount: number;
};

type ParsedCwlRotationExcludeTags = {
  excludeTags: string[];
  invalidTokens: string[];
};

function parseCwlRotationExcludeTags(raw: unknown): ParsedCwlRotationExcludeTags {
  const rawValue = String(raw ?? "").trim();
  if (!rawValue) {
    return { excludeTags: [], invalidTokens: [] };
  }

  const excludeTags: string[] = [];
  const invalidTokens: string[] = [];
  const seenExcludeTags = new Set<string>();
  const seenInvalidTokens = new Set<string>();

  for (const token of rawValue.split(/[,\s]+/)) {
    const trimmed = String(token ?? "").trim();
    if (!trimmed) continue;

    const normalizedTag = normalizePlayerTag(trimmed);
    if (normalizedTag) {
      if (!seenExcludeTags.has(normalizedTag)) {
        seenExcludeTags.add(normalizedTag);
        excludeTags.push(normalizedTag);
      }
      continue;
    }

    if (!seenInvalidTokens.has(trimmed)) {
      seenInvalidTokens.add(trimmed);
      invalidTokens.push(trimmed);
    }
  }

  return { excludeTags, invalidTokens };
}

export type CreateCwlRotationPlanResult =
  | {
      outcome: "created";
      season: string;
      clanTag: string;
      clanName: string | null;
      version: number;
      lineupSize: number;
      playersIncludedCount: number;
      excludedPlayers: CwlRotationPlayerIdentity[];
      warnings: string[];
    }
  | {
      outcome: "blocked_existing";
      season: string;
      clanTag: string;
      existingVersion: number;
    }
  | {
      outcome: "invalid_size";
      season: string;
      clanTag: string;
      requestedLineupSize: number | null;
    }
  | {
      outcome: "not_tracked";
      season: string;
      clanTag: string;
    }
  | {
      outcome: "no_current_event";
      season: string;
      clanTag: string;
    }
  | {
      outcome: "not_preparation";
      season: string;
      clanTag: string;
    }
  | {
      outcome: "invalid_excludes";
      season: string;
      clanTag: string;
      invalidTags: string[];
    }
  | {
      outcome: "invalid_exclude_input";
      season: string;
      clanTag: string;
      invalidTokens: string[];
    }
  | {
      outcome: "not_enough_players";
      season: string;
      clanTag: string;
      lineupSize: number;
      availablePlayers: number;
      diagnostics?: CwlRotationNotEnoughPlayersDiagnostics;
    };

export type CreateCwlRotationRosterPlanResult =
  | {
      outcome: "created";
      season: string;
      clanTag: string;
      clanName: string | null;
      rosterId: string;
      rosterTitle: string;
      rosterPostedMessageUrl: string | null;
      version: number;
      lineupSize: number;
      playersIncludedCount: number;
      excludedPlayers: CwlRotationPlayerIdentity[];
      warnings: string[];
      sourceLabel: string;
    }
  | {
      outcome: "blocked_existing";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
      existingVersion: number;
    }
  | {
      outcome: "invalid_size";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
      requestedLineupSize: number | null;
    }
  | {
      outcome: "not_tracked";
      season: string;
      clanTag: string;
      rosterId: string;
    }
  | {
      outcome: "no_current_event";
      season: string;
      clanTag: string;
      rosterId: string;
    }
  | {
      outcome: "roster_not_found";
      season: string;
      clanTag: string;
      rosterId: string;
    }
  | {
      outcome: "roster_not_cwl";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterType: string;
    }
  | {
      outcome: "roster_clan_mismatch";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
      rosterClanTag: string | null;
    }
  | {
      outcome: "roster_archived";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
    }
  | {
      outcome: "roster_not_open_or_closed";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
      lifecycleState: string;
    }
  | {
      outcome: "not_enough_players";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
      lineupSize: number;
      availablePlayers: number;
      diagnostics?: CwlRotationNotEnoughPlayersDiagnostics;
    }
  | {
      outcome: "no_confirmed_players";
      season: string;
      clanTag: string;
      rosterId: string;
      rosterTitle: string;
    };

export type DeleteCwlRotationPlanResult =
  | {
      outcome: "deleted";
      season: string;
      clanTag: string;
      clanName: string | null;
      version: number;
    }
  | {
      outcome: "not_found";
      season: string;
      clanTag: string;
    }
  | {
      outcome: "invalid_clan";
      season: string;
      clanTag: string;
    }
  | {
      outcome: "no_current_event";
      season: string;
      clanTag: string;
    };

export type PersistImportedCwlRotationPlanResult =
  | {
      outcome: "created";
      season: string;
      clanTag: string;
      clanName: string | null;
      version: number;
      dayCount: number;
      warnings: string[];
      sourceTabName: string;
    }
  | {
      outcome: "blocked_existing";
      season: string;
      clanTag: string;
      clanName: string | null;
      existingVersion: number;
      sourceTabName: string;
    }
  | {
      outcome: "not_tracked";
      season: string;
      clanTag: string;
      clanName: string | null;
      sourceTabName: string;
    }
  | {
      outcome: "no_current_event";
      season: string;
      clanTag: string;
      clanName: string | null;
      sourceTabName: string;
    }
  | {
      outcome: "event_changed";
      season: string;
      clanTag: string;
      clanName: string | null;
      sourceTabName: string;
    };

export type CwlRotationValidationResult = {
  season: string;
  clanTag: string;
  roundDay: number;
  plannedPlayerTags: string[];
  plannedPlayerNames: string[];
  actualPlayerTags: string[];
  actualPlayerNames: string[];
  missingExpectedPlayerTags: string[];
  extraActualPlayerTags: string[];
  complete: boolean;
  actualAvailable: boolean;
  currentState: string | null;
};

export type CwlRotationOverviewEntry = {
  season: string;
  clanTag: string;
  clanName: string | null;
  version: number;
  roundDay: number | null;
  battleDayStartAt: Date | null;
  leaderNames: string[];
  status: "complete" | "mismatch" | "no_active_round" | "no_plan_day";
  missingExpectedPlayerTags: string[];
  extraActualPlayerTags: string[];
};

type CwlRotationOverviewPlanRecord = {
  id: string;
  clanTag: string;
  eventInstanceId: string;
  season: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

type CwlRotationOverviewReason =
  | "NO_TRACKED_CLANS"
  | "NO_CURRENT_EVENT"
  | "CURRENT_EVENT_SEASON_MISMATCH"
  | "NO_ACTIVE_PLAN_FOR_RESOLVED_EVENT"
  | "ACTIVE_PLAN_EVENT_MISMATCH_DETECTED"
  | "SUMMARY";

type CwlClanLeadershipRow = {
  clanTag: string;
  playerTag: string;
  playerName: string | null;
  role: unknown;
};

function normalizeClanMemberRole(input: unknown): "leader" | "coleader" | null {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (normalized === "leader") return "leader";
  if (normalized === "coleader") return "coleader";
  return null;
}

const fwaClanMembersSyncService = new FwaClanMembersSyncService();

function buildClanLeadershipNamesByClanTag(rows: CwlClanLeadershipRow[]): Map<string, string[]> {
  const leaderNamesByClanTag = new Map<string, string[]>();
  const leaderRowsByClanTag = new Map<
    string,
    Array<{ roleRank: number; playerName: string; playerTag: string }>
  >();
  for (const row of rows) {
    const clanTag = normalizeClanTag(row.clanTag);
    const role = normalizeClanMemberRole(row.role);
    if (!clanTag || !role) continue;
    const roleRank = role === "leader" ? 0 : 1;
    const entries = leaderRowsByClanTag.get(clanTag) ?? [];
    entries.push({
      roleRank,
      playerName: String(row.playerName ?? "").trim() || row.playerTag,
      playerTag: String(row.playerTag ?? "").trim() || "",
    });
    leaderRowsByClanTag.set(clanTag, entries);
  }
  for (const [clanTag, rowsByClanTag] of leaderRowsByClanTag.entries()) {
    leaderNamesByClanTag.set(
      clanTag,
      rowsByClanTag
        .sort((a, b) => {
          if (a.roleRank !== b.roleRank) return a.roleRank - b.roleRank;
          const byName = a.playerName.localeCompare(b.playerName, undefined, { sensitivity: "base" });
          if (byName !== 0) return byName;
          return a.playerTag.localeCompare(b.playerTag);
        })
        .map((row) => row.playerName),
    );
  }
  return leaderNamesByClanTag;
}

function compareRosterEntries(
  a: CwlRotationSeedRosterEntry,
  b: CwlRotationSeedRosterEntry,
  stableIndexByTag: Map<string, number>,
  totalCountByTag: Map<string, number>,
): number {
  const aCount = totalCountByTag.get(a.playerTag) ?? 0;
  const bCount = totalCountByTag.get(b.playerTag) ?? 0;
  if (aCount !== bCount) return aCount - bCount;
  const aStable = stableIndexByTag.get(a.playerTag) ?? Number.MAX_SAFE_INTEGER;
  const bStable = stableIndexByTag.get(b.playerTag) ?? Number.MAX_SAFE_INTEGER;
  if (aStable !== bStable) return aStable - bStable;
  const byName = a.playerName.localeCompare(b.playerName, undefined, {
    sensitivity: "base",
  });
  if (byName !== 0) return byName;
  return a.playerTag.localeCompare(b.playerTag);
}

function buildStableRosterOrder(input: {
  roster: CwlRotationSeedRosterEntry[];
  currentLineupTags: string[];
}): CwlRotationSeedRosterEntry[] {
  const currentTagSet = new Set(input.currentLineupTags);
  const currentByTag = new Map(input.currentLineupTags.map((tag, index) => [tag, index]));
  const currentEntries = input.roster
    .filter((entry) => currentTagSet.has(entry.playerTag))
    .sort((a, b) => {
      const aIndex = currentByTag.get(a.playerTag) ?? Number.MAX_SAFE_INTEGER;
      const bIndex = currentByTag.get(b.playerTag) ?? Number.MAX_SAFE_INTEGER;
      return aIndex - bIndex;
    });
  const remainingEntries = input.roster
    .filter((entry) => !currentTagSet.has(entry.playerTag))
    .sort((a, b) => {
      if (a.daysParticipated !== b.daysParticipated) {
        return a.daysParticipated - b.daysParticipated;
      }
      const byName = a.playerName.localeCompare(b.playerName, undefined, {
        sensitivity: "base",
      });
      if (byName !== 0) return byName;
      return a.playerTag.localeCompare(b.playerTag);
    });
  return [...currentEntries, ...remainingEntries];
}

function buildPlanDays(input: {
  roster: CwlRotationSeedRosterEntry[];
  lineupSize: number;
  currentRoundDay: number;
  currentLineupTags: string[];
  seedRoundAlreadyCountedInParticipation?: boolean;
}): Array<{ roundDay: number; members: CwlRotationSeedRosterEntry[] }> {
  const stableRoster = buildStableRosterOrder({
    roster: input.roster,
    currentLineupTags: input.currentLineupTags,
  });
  const stableIndexByTag = new Map(
    stableRoster.map((entry, index) => [entry.playerTag, index]),
  );
  const totalCountByTag = new Map(
    stableRoster.map((entry) => [entry.playerTag, Math.max(0, entry.daysParticipated)]),
  );
  const rosterByTag = new Map(stableRoster.map((entry) => [entry.playerTag, entry]));
  const days: Array<{ roundDay: number; members: CwlRotationSeedRosterEntry[] }> = [];

  const currentDayMembers = input.currentLineupTags
    .map((tag) => rosterByTag.get(tag))
    .filter((entry): entry is CwlRotationSeedRosterEntry => Boolean(entry))
    .slice(0, input.lineupSize);
  if (currentDayMembers.length < input.lineupSize) {
    const currentTagSet = new Set(currentDayMembers.map((member) => member.playerTag));
    const remainingCandidates = [...stableRoster]
      .filter((entry) => !currentTagSet.has(entry.playerTag))
      .sort((a, b) => compareRosterEntries(a, b, stableIndexByTag, totalCountByTag));
    currentDayMembers.push(...remainingCandidates.slice(0, input.lineupSize - currentDayMembers.length));
  }
  if (!input.seedRoundAlreadyCountedInParticipation) {
    for (const member of currentDayMembers) {
      totalCountByTag.set(member.playerTag, (totalCountByTag.get(member.playerTag) ?? 0) + 1);
    }
  }
  days.push({
    roundDay: input.currentRoundDay,
    members: currentDayMembers,
  });

  for (let roundDay = input.currentRoundDay + 1; roundDay <= 7; roundDay += 1) {
    const selected = [...stableRoster]
      .sort((a, b) => compareRosterEntries(a, b, stableIndexByTag, totalCountByTag))
      .slice(0, input.lineupSize)
      .sort((a, b) => {
        const aIndex = stableIndexByTag.get(a.playerTag) ?? Number.MAX_SAFE_INTEGER;
        const bIndex = stableIndexByTag.get(b.playerTag) ?? Number.MAX_SAFE_INTEGER;
        return aIndex - bIndex;
      });
    for (const member of selected) {
      totalCountByTag.set(member.playerTag, (totalCountByTag.get(member.playerTag) ?? 0) + 1);
    }
    days.push({
      roundDay,
      members: selected,
    });
  }

  return days;
}

function buildCoverageWarnings(input: {
  roster: CwlRotationSeedRosterEntry[];
  planDays: Array<{ roundDay: number; members: CwlRotationSeedRosterEntry[] }>;
  currentRoundDay: number;
  seedRoundAlreadyCountedInParticipation?: boolean;
}): string[] {
  const plannedDaysByTag = new Map<string, number>();
  for (const day of input.planDays) {
    if (input.seedRoundAlreadyCountedInParticipation && day.roundDay === input.currentRoundDay) {
      continue;
    }
    for (const member of day.members) {
      plannedDaysByTag.set(member.playerTag, (plannedDaysByTag.get(member.playerTag) ?? 0) + 1);
    }
  }

  const underCovered = input.roster
    .map((entry) => ({
      playerTag: entry.playerTag,
      playerName: entry.playerName,
      totalDays: entry.daysParticipated + (plannedDaysByTag.get(entry.playerTag) ?? 0),
    }))
    .filter((entry) => entry.totalDays < 5)
    .sort((a, b) => a.totalDays - b.totalDays || a.playerName.localeCompare(b.playerName));
  if (underCovered.length <= 0) return [];

  const names = underCovered
    .map((entry) => `${entry.playerName} (${entry.playerTag}) -> ${entry.totalDays}/5`)
    .join(", ");
  return [
    `Could not reach 5 planned CWL days for: ${names}`,
    "Consider excluding lower-priority players to improve 5-day coverage.",
  ];
}

type CwlRosterRotationSourceEntry = {
  playerTag: string;
  playerName: string;
  townHall: number | null;
  weight: number | null;
  signedUpAt: Date;
};

function compareCwlRosterRotationSourceEntries(
  left: CwlRosterRotationSourceEntry,
  right: CwlRosterRotationSourceEntry,
): number {
  const leftHasWeight = left.weight !== null;
  const rightHasWeight = right.weight !== null;
  if (leftHasWeight !== rightHasWeight) {
    return leftHasWeight ? -1 : 1;
  }
  if (leftHasWeight && rightHasWeight && left.weight !== right.weight) {
    const leftWeight = left.weight ?? -1;
    const rightWeight = right.weight ?? -1;
    return rightWeight - leftWeight;
  }
  const leftTownHall = left.townHall ?? -1;
  const rightTownHall = right.townHall ?? -1;
  if (leftTownHall !== rightTownHall) {
    return rightTownHall - leftTownHall;
  }
  const byName = left.playerName.localeCompare(right.playerName, undefined, {
    sensitivity: "base",
  });
  if (byName !== 0) return byName;
  return left.playerTag.localeCompare(right.playerTag);
}

function buildCwlRosterRotationSourceLabel(rosterTitle: string | null | undefined): string {
  const title = String(rosterTitle ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return title.length > 0 ? `CWL roster - ${title}` : "CWL roster";
}

export function buildCwlRosterRotationShortName(
  rosterTitle: string | null | undefined,
): string | null {
  const title = String(rosterTitle ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return null;

  const shortMatch = title.match(/^Masters\s+(\d+)(\s*\[[^\]]+\])?/i);
  if (shortMatch) {
    const tier = shortMatch[1] ? `M${shortMatch[1]}` : null;
    const bracket = shortMatch[2] ? shortMatch[2].replace(/\s+/g, " ").trim() : "";
    if (tier) {
      return `${tier}${bracket ? ` ${bracket}` : ""}`.trim();
    }
  }

  return title;
}

function formatCwlRosterRotationPlayerLabel(input: { playerName: string | null; playerTag: string }): string {
  const playerName = normalizePersistedPlayerName(input.playerName);
  return playerName ? `${playerName} (${input.playerTag})` : input.playerTag;
}

function buildCwlRotationNotEnoughPlayersDiagnostics(input: CwlRotationNotEnoughPlayersDiagnostics): CwlRotationNotEnoughPlayersDiagnostics {
  return input;
}

// Keep overview plan selection deterministic when multiple active rows exist for one clan.
function compareCwlRotationOverviewPlanRecords(
  a: CwlRotationOverviewPlanRecord,
  b: CwlRotationOverviewPlanRecord,
): number {
  const byVersion = b.version - a.version;
  if (byVersion !== 0) return byVersion;
  const byUpdatedAt = b.updatedAt.getTime() - a.updatedAt.getTime();
  if (byUpdatedAt !== 0) return byUpdatedAt;
  const byCreatedAt = b.createdAt.getTime() - a.createdAt.getTime();
  if (byCreatedAt !== 0) return byCreatedAt;
  return b.id.localeCompare(a.id);
}

// Pick the newest active plan row for a clan-scoped overview entry.
function pickLatestCwlRotationOverviewPlanRecord(
  plans: CwlRotationOverviewPlanRecord[],
): CwlRotationOverviewPlanRecord | null {
  return [...plans].sort(compareCwlRotationOverviewPlanRecords)[0] ?? null;
}

// Emit structured overview diagnostics with stable reason codes and entity context.
function formatCwlRotationOverviewLog(input: {
  operation: string;
  season: string;
  reason: CwlRotationOverviewReason;
  clanTag?: string | null;
  currentEventId?: string | null;
  currentEventSeason?: string | null;
  currentEventIsCurrent?: boolean | null;
  activePlanId?: string | null;
  activePlanVersion?: number | null;
  activePlanEventInstanceId?: string | null;
  mismatchedActivePlanId?: string | null;
  mismatchedActivePlanVersion?: number | null;
  mismatchedActivePlanEventInstanceId?: string | null;
  activePlanCount?: number | null;
  mismatchedActivePlanCount?: number | null;
  matchedActivePlanCount?: number | null;
  trackedClanCount?: number | null;
  returnedOverviewCount?: number | null;
  noCurrentEventCount?: number | null;
  currentEventSeasonMismatchCount?: number | null;
  noActivePlanCount?: number | null;
  activePlanMismatchCount?: number | null;
}): string {
  const parts = [
    "[cwl-rotation] event=list_overview",
    `operation=${input.operation}`,
    `season=${input.season}`,
    `reason=${input.reason}`,
  ];
  if (input.clanTag !== undefined) {
    parts.push(`clan_tag=${input.clanTag ?? "none"}`);
  }
  if (input.currentEventId !== undefined) {
    parts.push(`current_event_id=${input.currentEventId ?? "none"}`);
  }
  if (input.currentEventSeason !== undefined) {
    parts.push(`current_event_season=${input.currentEventSeason ?? "none"}`);
  }
  if (input.currentEventIsCurrent !== undefined) {
    parts.push(`current_event_is_current=${input.currentEventIsCurrent ? "true" : "false"}`);
  }
  if (input.activePlanId !== undefined) {
    parts.push(`active_plan_id=${input.activePlanId ?? "none"}`);
  }
  if (input.activePlanVersion !== undefined && input.activePlanVersion !== null) {
    parts.push(`active_plan_version=${input.activePlanVersion}`);
  }
  if (input.activePlanEventInstanceId !== undefined) {
    parts.push(`active_plan_event_instance_id=${input.activePlanEventInstanceId ?? "none"}`);
  }
  if (input.mismatchedActivePlanId !== undefined) {
    parts.push(`mismatched_active_plan_id=${input.mismatchedActivePlanId ?? "none"}`);
  }
  if (input.mismatchedActivePlanVersion !== undefined && input.mismatchedActivePlanVersion !== null) {
    parts.push(`mismatched_active_plan_version=${input.mismatchedActivePlanVersion}`);
  }
  if (input.mismatchedActivePlanEventInstanceId !== undefined) {
    parts.push(`mismatched_active_plan_event_instance_id=${input.mismatchedActivePlanEventInstanceId ?? "none"}`);
  }
  if (input.activePlanCount !== undefined && input.activePlanCount !== null) {
    parts.push(`active_plan_count=${input.activePlanCount}`);
  }
  if (input.mismatchedActivePlanCount !== undefined && input.mismatchedActivePlanCount !== null) {
    parts.push(`mismatched_active_plan_count=${input.mismatchedActivePlanCount}`);
  }
  if (input.matchedActivePlanCount !== undefined && input.matchedActivePlanCount !== null) {
    parts.push(`matched_active_plan_count=${input.matchedActivePlanCount}`);
  }
  if (input.trackedClanCount !== undefined && input.trackedClanCount !== null) {
    parts.push(`tracked_clan_count=${input.trackedClanCount}`);
  }
  if (input.returnedOverviewCount !== undefined && input.returnedOverviewCount !== null) {
    parts.push(`returned_overview_count=${input.returnedOverviewCount}`);
  }
  if (input.noCurrentEventCount !== undefined && input.noCurrentEventCount !== null) {
    parts.push(`no_current_event_count=${input.noCurrentEventCount}`);
  }
  if (input.currentEventSeasonMismatchCount !== undefined && input.currentEventSeasonMismatchCount !== null) {
    parts.push(`current_event_season_mismatch_count=${input.currentEventSeasonMismatchCount}`);
  }
  if (input.noActivePlanCount !== undefined && input.noActivePlanCount !== null) {
    parts.push(`no_active_plan_count=${input.noActivePlanCount}`);
  }
  if (input.activePlanMismatchCount !== undefined && input.activePlanMismatchCount !== null) {
    parts.push(`active_plan_mismatch_count=${input.activePlanMismatchCount}`);
  }
  return parts.join(" ");
}

// Load active plans once per clan so overview can classify matched, stale, and missing rows.
async function loadActivePlansForOverview(input: {
  season: string;
  clanTags: string[];
}): Promise<Map<string, CwlRotationOverviewPlanRecord[]>> {
  const clanTags = [...new Set(input.clanTags.map((clanTag) => normalizeClanTag(clanTag)).filter(Boolean))];
  if (clanTags.length <= 0) {
    return new Map();
  }

  const plans = (await prisma.cwlRotationPlan.findMany({
    where: {
      season: input.season,
      isActive: true,
      clanTag: { in: clanTags },
    },
    select: {
      id: true,
      clanTag: true,
      eventInstanceId: true,
      season: true,
      version: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [
      { clanTag: "asc" },
      { eventInstanceId: "asc" },
      { version: "desc" },
      { updatedAt: "desc" },
      { id: "desc" },
    ],
  })) as CwlRotationOverviewPlanRecord[];

  const plansByClanTag = new Map<string, CwlRotationOverviewPlanRecord[]>();
  for (const plan of plans) {
    const clanTag = normalizeClanTag(plan.clanTag);
    if (!clanTag) continue;
    const clanPlans = plansByClanTag.get(clanTag) ?? [];
    clanPlans.push(plan);
    plansByClanTag.set(clanTag, clanPlans);
  }
  return plansByClanTag;
}

export const CWL_ROTATION_SUPPORTED_EXPLICIT_LINEUP_SIZES = [11, 15, 30] as const;
export type CwlRotationSupportedExplicitLineupSize =
  (typeof CWL_ROTATION_SUPPORTED_EXPLICIT_LINEUP_SIZES)[number];

export function formatCwlRotationSupportedExplicitLineupSizes(): string {
  const sizes = CWL_ROTATION_SUPPORTED_EXPLICIT_LINEUP_SIZES;
  return `${sizes.slice(0, -1).join(", ")}, or ${sizes[sizes.length - 1]}`;
}

function normalizeCwlRotationLineupSize(input: unknown): CwlRotationSupportedExplicitLineupSize | null {
  const size = Math.trunc(Number(input));
  if (!Number.isFinite(size)) return null;
  if (!(CWL_ROTATION_SUPPORTED_EXPLICIT_LINEUP_SIZES as readonly number[]).includes(size)) return null;
  return size as CwlRotationSupportedExplicitLineupSize;
}

async function loadActivePlan(input: {
  eventInstanceId: string;
  clanTag: string;
  db?: Prisma.TransactionClient;
}) {
  return (input.db ?? prisma).cwlRotationPlan.findFirst({
    where: {
      eventInstanceId: input.eventInstanceId,
      clanTag: input.clanTag,
      isActive: true,
    },
    orderBy: [{ version: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
  });
}

type CwlRotationCurrentEventScope = {
  eventInstanceId: string;
  season: string;
  clanTag: string;
};

async function resolveCurrentCwlRotationEventScope(input: {
  clanTag: string;
  season: string;
  operation: string;
}): Promise<CwlRotationCurrentEventScope | null> {
  const currentEvent = await cwlEventResolutionService.resolveCurrentCwlEventForClan({
    clanTag: input.clanTag,
  });
  if (!currentEvent || currentEvent.season !== input.season) {
    console.warn(
      [
        "[cwl-rotation] event=no_current_event",
        `operation=${input.operation}`,
        `season=${input.season}`,
        `clan_tag=${input.clanTag}`,
        `event_instance_id=${currentEvent?.id ?? "none"}`,
      ].join(" "),
    );
    return null;
  }
  return {
    eventInstanceId: currentEvent.id,
    season: currentEvent.season,
    clanTag: input.clanTag,
  };
}

const CWL_ROTATION_PLAN_WRITE_RETRY_LIMIT = 3;

function isRetryableCwlRotationPlanWriteError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "");
  return code === "P2002" || code === "P2034";
}

async function loadNextRotationPlanVersion(
  tx: CwlRotationPlanWriteTx,
  input: {
    eventInstanceId: string;
    clanTag: string;
  },
): Promise<number> {
  const latestPlan = await tx.cwlRotationPlan.findFirst({
    where: {
      eventInstanceId: input.eventInstanceId,
      clanTag: input.clanTag,
    },
    select: {
      version: true,
    },
    orderBy: [{ version: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
  });
  return (latestPlan?.version ?? 0) + 1;
}

async function loadActiveRotationPlanInTransaction(
  tx: CwlRotationPlanWriteTx,
  input: {
    eventInstanceId: string;
    clanTag: string;
  },
) {
  return tx.cwlRotationPlan.findFirst({
    where: {
      eventInstanceId: input.eventInstanceId,
      clanTag: input.clanTag,
      isActive: true,
    },
    select: {
      version: true,
    },
    orderBy: [{ version: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
  });
}

type CwlRotationPlanWriteRetryResult<T> =
  | { outcome: "created"; value: T }
  | { outcome: "blocked_existing"; existingVersion: number };

async function runCwlRotationPlanWriteWithRetry<T>(input: {
  eventInstanceId: string;
  clanTag: string;
  season: string;
  overwriteAuthorized: boolean;
  write: (tx: CwlRotationPlanWriteTx, version: number) => Promise<T>;
}): Promise<CwlRotationPlanWriteRetryResult<T>> {
  let lastError: unknown = null;
  let attempts = 0;

  for (let attempt = 1; attempt <= CWL_ROTATION_PLAN_WRITE_RETRY_LIMIT; attempt += 1) {
    attempts = attempt;
    try {
      const transactionResult = await prisma.$transaction(async (tx) => {
        const activePlan = await loadActiveRotationPlanInTransaction(tx, {
          eventInstanceId: input.eventInstanceId,
          clanTag: input.clanTag,
        });
        if (activePlan && !input.overwriteAuthorized) {
          return {
            outcome: "blocked_existing" as const,
            existingVersion: activePlan.version,
          };
        }
        if (activePlan && input.overwriteAuthorized) {
          await tx.cwlRotationPlan.updateMany({
            where: {
              eventInstanceId: input.eventInstanceId,
              clanTag: input.clanTag,
              season: input.season,
              isActive: true,
            },
            data: { isActive: false },
          });
          console.info(
            [
              "[cwl-rotation] event=overwrite_limited_to_event",
              `operation=write_plan`,
              `season=${input.season}`,
              `clan_tag=${input.clanTag}`,
              `event_instance_id=${input.eventInstanceId}`,
              `plan_version=${activePlan.version}`,
            ].join(" "),
          );
        }
        const version = await loadNextRotationPlanVersion(tx, {
          eventInstanceId: input.eventInstanceId,
          clanTag: input.clanTag,
        });
        return input.write(tx, version);
        }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
      if (
        transactionResult &&
        typeof transactionResult === "object" &&
        (transactionResult as { outcome?: unknown }).outcome === "blocked_existing"
      ) {
        return transactionResult as { outcome: "blocked_existing"; existingVersion: number };
      }
      return { outcome: "created", value: transactionResult as Awaited<T> };
    } catch (error) {
      lastError = error;
      if (!isRetryableCwlRotationPlanWriteError(error) || attempt >= CWL_ROTATION_PLAN_WRITE_RETRY_LIMIT) {
        break;
      }
    }
  }

  const attemptsText = attempts > 0 ? attempts.toString() : "0";
  const code = lastError && typeof lastError === "object" ? String((lastError as { code?: unknown }).code ?? "") : "";
  const message =
    lastError instanceof Error && String(lastError.message ?? "").trim() ? lastError.message : "unknown error";
  const error = new Error(`Failed to persist CWL rotation plan after ${attemptsText} attempt(s): ${message}`);
  if (code) {
    (error as { code?: string }).code = code;
  }
  (error as { attempts?: number }).attempts = attempts;
  throw error;
}

async function loadTrackedClanTagsForSeason(season: string): Promise<string[]> {
  const trackedClans = await prisma.cwlTrackedClan.findMany({
    where: { season },
    select: { tag: true },
    orderBy: [{ tag: "asc" }],
  });
  return [...new Set(trackedClans.map((row) => normalizeClanTag(row.tag)).filter(Boolean))];
}

async function loadPlanDaysWithMembers(planId: string) {
  return prisma.cwlRotationPlanDay.findMany({
    where: { planId },
    include: {
      members: {
        orderBy: [{ assignmentOrder: "asc" }, { playerName: "asc" }, { playerTag: "asc" }],
      },
    },
    orderBy: [{ roundDay: "asc" }],
  });
}

async function loadCwlRotationExportClanMetadataMaps(input: {
  season: string;
  eventScopePairs: Array<{ clanTag: string; eventInstanceId: string }>;
}): Promise<{
  clanNameByClanTag: Map<string, string>;
  leagueLabelByClanTag: Map<string, string | null>;
}> {
  const eventScopePairs = input.eventScopePairs
    .map((scope) => ({
      clanTag: normalizeClanTag(scope.clanTag),
      eventInstanceId: String(scope.eventInstanceId ?? "").trim(),
    }))
    .filter(
      (scope): scope is { clanTag: string; eventInstanceId: string } =>
        Boolean(scope.clanTag) && Boolean(scope.eventInstanceId),
    );
  const clanTagFilter = [...new Set(eventScopePairs.map((scope) => scope.clanTag))];
  const clanNameByClanTag = new Map<string, string>();
  const leagueLabelByClanTag = new Map<string, string | null>();
  if (clanTagFilter.length <= 0) return { clanNameByClanTag, leagueLabelByClanTag };

  const setClanName = (clanTag: string, clanName: string | null | undefined) => {
    const normalizedClanTag = normalizeClanTag(clanTag);
    const normalizedClanName = sanitizeDisplayText(clanName);
    if (!normalizedClanTag || !normalizedClanName || clanNameByClanTag.has(normalizedClanTag)) return;
    clanNameByClanTag.set(normalizedClanTag, normalizedClanName);
  };
  const setLeagueLabel = (clanTag: string, leagueLabel: string | null | undefined) => {
    const normalizedClanTag = normalizeClanTag(clanTag);
    if (!normalizedClanTag || leagueLabelByClanTag.has(normalizedClanTag)) return;
    const normalizedLeagueLabel = sanitizeDisplayText(leagueLabel);
    leagueLabelByClanTag.set(normalizedClanTag, normalizedLeagueLabel || null);
  };

  const trackedClanRows = await prisma.cwlTrackedClan.findMany({
    where: {
      season: input.season,
      tag: { in: clanTagFilter },
    },
    select: { tag: true, name: true, leagueLabel: true },
    orderBy: [{ tag: "asc" }],
  });
  for (const row of trackedClanRows) {
    setClanName(row.tag, row.name);
    setLeagueLabel(row.tag, row.leagueLabel);
  }

  const prepRows = eventScopePairs.length > 0
    ? await prisma.currentCwlPrepSnapshot.findMany({
        where: {
          season: input.season,
          OR: eventScopePairs,
        },
        select: { clanTag: true, clanName: true },
        orderBy: [{ clanTag: "asc" }],
      })
    : [];
  for (const row of prepRows) {
    setClanName(row.clanTag, row.clanName);
  }

  const historyRows = eventScopePairs.length > 0
    ? await prisma.cwlRoundHistory.findMany({
        where: {
          season: input.season,
          OR: eventScopePairs,
        },
        select: { clanTag: true, clanName: true, roundDay: true, updatedAt: true },
        orderBy: [{ clanTag: "asc" }, { roundDay: "desc" }, { updatedAt: "desc" }],
      })
    : [];
  for (const row of historyRows) {
    setClanName(row.clanTag, row.clanName);
  }

  return { clanNameByClanTag, leagueLabelByClanTag };
}

type CwlRotationExportRosterRecord = {
  id: string;
  clanTag: string | null;
  title: string;
  lifecycleState: string;
  postedAt: Date | null;
  updatedAt: Date;
  createdAt: Date;
};

async function loadCwlRotationExportRosterDetailsMap(input: {
  season: string;
  plans: Array<{
    id: string;
    clanTag: string;
    metadata: Prisma.JsonValue;
  }>;
}): Promise<Map<string, { rosterTitle: string; rosterShortName: string | null }>> {
  const rosterIdByPlanId = new Map<string, string>();
  const clanTags = new Set<string>();
  for (const plan of input.plans) {
    const planMetadata = toRecordValue(plan.metadata);
    const rosterId = sanitizeDisplayText(String(planMetadata?.rosterId ?? "")) || null;
    if (rosterId) {
      rosterIdByPlanId.set(plan.id, rosterId);
    }
    const clanTag = normalizeClanTag(plan.clanTag);
    if (clanTag) {
      clanTags.add(clanTag);
    }
  }

  const rosterIds = [...new Set(rosterIdByPlanId.values())];
  const rosterFilter: Prisma.RosterWhereInput[] = [];
  if (rosterIds.length > 0) {
    rosterFilter.push({ id: { in: rosterIds } });
  }
  if (clanTags.size > 0) {
    rosterFilter.push({ clanTag: { in: [...clanTags] } });
  }

  const resolvedByPlanId = new Map<string, { rosterTitle: string; rosterShortName: string | null }>();
  if (rosterFilter.length <= 0) {
    return resolvedByPlanId;
  }

  // Any server may make a roster for this clan; only the configured server's may label its export.
  const rosterRows = (await prisma.roster.findMany({
    where: {
      ...homeRosterFilter(),
      rosterType: "CWL",
      rosterCategory: "signup",
      OR: rosterFilter,
    },
    select: {
      id: true,
      clanTag: true,
      title: true,
      lifecycleState: true,
      postedAt: true,
      updatedAt: true,
      createdAt: true,
    },
  })) as CwlRotationExportRosterRecord[];

  const rosterById = new Map<string, CwlRotationExportRosterRecord>();
  const rosterByClanTag = new Map<string, CwlRotationExportRosterRecord[]>();
  for (const roster of rosterRows) {
    rosterById.set(roster.id, roster);
    const clanTag = normalizeClanTag(roster.clanTag ?? "");
    if (!clanTag) continue;
    const existing = rosterByClanTag.get(clanTag) ?? [];
    existing.push(roster);
    rosterByClanTag.set(clanTag, existing);
  }

  for (const plan of input.plans) {
    const planMetadata = toRecordValue(plan.metadata);
    const explicitRosterTitle = sanitizeDisplayText(String(planMetadata?.rosterTitle ?? ""));
    if (explicitRosterTitle) {
      resolvedByPlanId.set(plan.id, {
        rosterTitle: explicitRosterTitle,
        rosterShortName:
          sanitizeDisplayText(String(planMetadata?.rosterShortName ?? "")) ||
          buildCwlRosterRotationShortName(explicitRosterTitle),
      });
      continue;
    }

    const explicitRosterId = sanitizeDisplayText(String(planMetadata?.rosterId ?? ""));
    const explicitRoster = explicitRosterId ? rosterById.get(explicitRosterId) ?? null : null;
    const clanTag = normalizeClanTag(plan.clanTag);
    const clanRosters = clanTag ? rosterByClanTag.get(clanTag) ?? [] : [];
    const resolvedRoster =
      explicitRoster ??
      pickCwlRotationExportRosterCandidate(clanRosters, input.season) ??
      null;

    if (!resolvedRoster) continue;

    const rosterTitle = sanitizeDisplayText(resolvedRoster.title);
    if (!rosterTitle) continue;
    resolvedByPlanId.set(plan.id, {
      rosterTitle,
      rosterShortName:
        sanitizeDisplayText(String(planMetadata?.rosterShortName ?? "")) ||
        buildCwlRosterRotationShortName(rosterTitle),
    });
  }

  return resolvedByPlanId;
}

function pickCwlRotationExportRosterCandidate(
  rosterRows: CwlRotationExportRosterRecord[],
  season: string,
): CwlRotationExportRosterRecord | null {
  if (rosterRows.length <= 0) {
    return null;
  }
  return [...rosterRows].sort((left, right) => {
    const leftLifecycleScore = scoreCwlRotationExportRosterLifecycle(left.lifecycleState);
    const rightLifecycleScore = scoreCwlRotationExportRosterLifecycle(right.lifecycleState);
    if (leftLifecycleScore !== rightLifecycleScore) {
      return rightLifecycleScore - leftLifecycleScore;
    }

    const leftSeasonScore = scoreCwlRotationExportRosterSeasonMatch(left.title, season);
    const rightSeasonScore = scoreCwlRotationExportRosterSeasonMatch(right.title, season);
    if (leftSeasonScore !== rightSeasonScore) {
      return rightSeasonScore - leftSeasonScore;
    }

    const leftPostedAt = left.postedAt?.getTime() ?? 0;
    const rightPostedAt = right.postedAt?.getTime() ?? 0;
    if (leftPostedAt !== rightPostedAt) {
      return rightPostedAt - leftPostedAt;
    }

    const leftUpdatedAt = left.updatedAt.getTime();
    const rightUpdatedAt = right.updatedAt.getTime();
    if (leftUpdatedAt !== rightUpdatedAt) {
      return rightUpdatedAt - leftUpdatedAt;
    }

    const leftCreatedAt = left.createdAt.getTime();
    const rightCreatedAt = right.createdAt.getTime();
    if (leftCreatedAt !== rightCreatedAt) {
      return rightCreatedAt - leftCreatedAt;
    }

    return left.id.localeCompare(right.id);
  })[0] ?? null;
}

function scoreCwlRotationExportRosterLifecycle(lifecycleState: string): number {
  const normalized = sanitizeDisplayText(lifecycleState).toUpperCase();
  if (normalized === ROSTER_LIFECYCLE_STATE.OPEN) return 3;
  if (normalized === ROSTER_LIFECYCLE_STATE.CLOSED) return 2;
  if (normalized === ROSTER_LIFECYCLE_STATE.ACTIVE) return 1;
  return 0;
}

function scoreCwlRotationExportRosterSeasonMatch(title: string, season: string): number {
  const normalizedTitle = sanitizeDisplayText(title).toLowerCase();
  const normalizedSeason = sanitizeDisplayText(season).toLowerCase();
  if (!normalizedTitle || !normalizedSeason) return 0;
  return normalizedTitle.includes(normalizedSeason) ? 1 : 0;
}

function buildRosterRowsForMetadata(roster: CwlRotationSeedRosterEntry[]): CwlRotationMetadataRosterRow[] {
  return roster.map((entry) => ({
    playerTag: entry.playerTag,
    playerName: entry.playerName,
    townHall: entry.townHall ?? null,
    weight: entry.weight ?? null,
    sourcePosition: entry.sourcePosition ?? null,
  }));
}

function shouldShowRotationSubbedOutMember(input: {
  playerTag: string;
  excludedPlayerTags: string[];
  scheduledInTagSet: Set<string>;
}): boolean {
  const playerTag = normalizePlayerTag(input.playerTag);
  if (!playerTag) return false;
  const excludedTagSet = new Set(
    input.excludedPlayerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean),
  );
  if (excludedTagSet.has(playerTag)) return false;
  return input.scheduledInTagSet.has(playerTag);
}

function buildRotationShowScheduledInTagSet(input: {
  days: Array<{
    rows: Array<{
      playerTag: string;
      subbedOut: boolean;
    }>;
  }>;
}): Set<string> {
  const scheduledInTagSet = new Set<string>();
  for (const day of input.days) {
    for (const row of day.rows) {
      if (row.subbedOut) continue;
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) continue;
      scheduledInTagSet.add(playerTag);
    }
  }
  return scheduledInTagSet;
}

function sanitizeDisplayText(input: unknown): string {
  return String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function toRecordValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeRosterRows(value: unknown): CwlRotationMetadataRosterRow[] {
  if (!Array.isArray(value)) return [];
  const rows = value
    .map((row) => {
      const record = toRecordValue(row);
      if (!record) return null;
      const playerTag = normalizePlayerTag(String(record.playerTag ?? ""));
      if (!playerTag) return null;
      const playerName = sanitizeDisplayText(record.playerName);
      const townHall = Number.isFinite(Number(record.townHall)) ? Math.trunc(Number(record.townHall)) : null;
      const weight = Number.isFinite(Number(record.weight)) ? Math.trunc(Number(record.weight)) : null;
      const sourcePosition = Number.isFinite(Number(record.sourcePosition))
        ? Math.trunc(Number(record.sourcePosition))
        : null;
      return {
        playerTag,
        playerName: playerName || playerTag,
        townHall,
        weight,
        sourcePosition,
      };
    })
    .filter((row): row is CwlRotationMetadataRosterRow => Boolean(row));
  return [...new Map(rows.map((row) => [row.playerTag, row])).values()];
}

function normalizeExportRows(value: unknown): CwlRotationPlanExportDayRow[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((row, index) => {
      const record = toRecordValue(row);
      if (!record) return null;
      const playerTag = normalizePlayerTag(String(record.playerTag ?? ""));
      if (!playerTag) return null;
      const playerName = sanitizeDisplayText(record.playerName) || playerTag;
      const townHall = Number.isFinite(Number(record.townHall)) ? Math.trunc(Number(record.townHall)) : null;
      const weight = Number.isFinite(Number(record.weight)) ? Math.trunc(Number(record.weight)) : null;
      const sourcePosition = Number.isFinite(Number(record.sourcePosition))
        ? Math.trunc(Number(record.sourcePosition))
        : null;
      const subbedOut =
        typeof record.subbedOut === "boolean"
          ? record.subbedOut
          : typeof record.subbedOut === "string"
            ? ["1", "true", "yes", "y", "x"].includes(record.subbedOut.trim().toLowerCase())
            : false;
      const assignmentOrder =
        typeof record.assignmentOrder === "number"
          ? Math.trunc(record.assignmentOrder)
          : index;
      return {
        playerTag,
        playerName,
        subbedOut,
        assignmentOrder,
        townHall,
        weight,
        sourcePosition,
      };
    })
    .filter((row): row is CwlRotationPlanExportDayRow => Boolean(row));
}

function buildExportRowsFromMembersAndRoster(input: {
  dayMembers: Array<{
    playerTag: string;
    playerName: string;
    assignmentOrder: number;
    manualOverride?: boolean;
    townHall?: number | null;
    weight?: number | null;
    sourcePosition?: number | null;
  }>;
  rosterRows: Array<{
    playerTag: string;
    playerName: string;
    townHall?: number | null;
    weight?: number | null;
    sourcePosition?: number | null;
  }>;
}): CwlRotationPlanExportDayRow[] {
  const activeMemberByTag = new Map(
    input.dayMembers.map((member) => [member.playerTag, member]),
  );
  const rows: CwlRotationPlanExportDayRow[] = [];
  const seenTags = new Set<string>();

  for (const rosterRow of input.rosterRows) {
    const activeMember = activeMemberByTag.get(rosterRow.playerTag);
    rows.push({
      playerTag: rosterRow.playerTag,
      playerName: rosterRow.playerName,
      subbedOut: !activeMember,
      assignmentOrder: activeMember?.assignmentOrder ?? rows.length,
      townHall: rosterRow.townHall ?? activeMember?.townHall ?? null,
      weight: rosterRow.weight ?? activeMember?.weight ?? null,
      sourcePosition: rosterRow.sourcePosition ?? activeMember?.sourcePosition ?? null,
    });
    seenTags.add(rosterRow.playerTag);
  }

  for (const member of [...input.dayMembers].sort((a, b) => a.assignmentOrder - b.assignmentOrder)) {
    if (seenTags.has(member.playerTag)) continue;
    rows.push({
      playerTag: member.playerTag,
      playerName: member.playerName,
      subbedOut: false,
      assignmentOrder: member.assignmentOrder,
      townHall: member.townHall ?? null,
      weight: member.weight ?? null,
      sourcePosition: member.sourcePosition ?? null,
    });
  }

  return rows;
}

async function persistRotationPlanVersion(
  tx: CwlRotationPlanWriteTx,
  input: CwlRotationPlanWriteInput,
): Promise<{ version: number }> {
  const createdPlan = await tx.cwlRotationPlan.create({
    data: {
      eventInstanceId: input.eventInstanceId,
      clanTag: input.clanTag,
      season: input.season,
      version: input.version,
      isActive: true,
      rosterSize: input.rosterSize,
      generatedFromRoundDay: input.generatedFromRoundDay,
      excludedPlayerTags: input.excludedPlayerTags,
      warningSummary: input.warningSummary,
      metadata: input.metadata,
    },
  });

  for (const day of input.days) {
    const createdDay = await tx.cwlRotationPlanDay.create({
      data: {
        planId: createdPlan.id,
        roundDay: day.roundDay,
        lineupSize: day.lineupSize,
        locked: day.locked,
        metadata: day.metadata,
      },
    });
    if (day.members.length > 0) {
      await tx.cwlRotationPlanMember.createMany({
        data: day.members.map((member) => ({
          planDayId: createdDay.id,
          playerTag: member.playerTag,
          playerName: member.playerName,
          assignmentOrder: member.assignmentOrder,
          manualOverride: Boolean(member.manualOverride),
        })),
      });
    }
  }

  return { version: input.version };
}

/** Purpose: own CWL rotation-plan generation and validation using persisted CWL state only. */
export class CwlRotationService {
  /** Purpose: determine which planned day rows should be rendered for CWL show pages. */
  getVisibleRotationShowDayRows(input: {
    excludedPlayerTags: string[];
    days: Array<{
      rows: Array<{
        playerTag: string;
        playerName: string;
        subbedOut: boolean;
        assignmentOrder: number;
      }>;
    }>;
    day: {
      rows: Array<{
        playerTag: string;
        playerName: string;
        subbedOut: boolean;
        assignmentOrder: number;
      }>;
    };
  }): Array<{
    playerTag: string;
    playerName: string;
    subbedOut: boolean;
    assignmentOrder: number;
  }> {
    const scheduledInTagSet = buildRotationShowScheduledInTagSet({
      days: input.days,
    });
    return input.day.rows.filter((row) => {
      if (!row.subbedOut) return true;
      return shouldShowRotationSubbedOutMember({
        playerTag: row.playerTag,
        excludedPlayerTags: input.excludedPlayerTags,
        scheduledInTagSet,
      });
    });
  }

  async getPreferredDisplayDay(input: {
    clanTag: string;
    season?: string;
    eventInstanceId?: string | null;
  }): Promise<number | null> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) return null;
    const eventInstanceId =
      String(input.eventInstanceId ?? "").trim() ||
      (await resolveCurrentCwlRotationEventScope({
        clanTag,
        season,
        operation: "preferred_display_day",
      }))?.eventInstanceId;
    if (!eventInstanceId) return null;

    const [currentRound, prepSnapshot] = await Promise.all([
      cwlStateService.getCurrentRoundForClan({ clanTag, season, eventInstanceId }),
      cwlStateService.getCurrentPreparationSnapshotForClan({ clanTag, season, eventInstanceId }),
    ]);
    return prepSnapshot?.roundDay ?? currentRound?.roundDay ?? null;
  }

  async createPlan(input: {
    clanTag: string;
    excludeTagsRaw?: string | null;
    lineupSize?: number | null;
    overwrite?: boolean;
    guildId?: string | null;
    season?: string;
  }): Promise<CreateCwlRotationPlanResult> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) {
      return { outcome: "not_tracked", season, clanTag: "" };
    }

    const explicitLineupSize =
      typeof input.lineupSize === "undefined" || input.lineupSize === null
        ? null
        : normalizeCwlRotationLineupSize(input.lineupSize);
    if (typeof input.lineupSize !== "undefined" && input.lineupSize !== null && explicitLineupSize === null) {
      return {
        outcome: "invalid_size",
        season,
        clanTag,
        requestedLineupSize: Math.trunc(Number(input.lineupSize)),
      };
    }

    const trackedClan = await prisma.cwlTrackedClan.findFirst({
      where: { season, tag: clanTag },
      select: { tag: true, name: true },
    });
    if (!trackedClan) {
      return { outcome: "not_tracked", season, clanTag };
    }

    const eventScope = await resolveCurrentCwlRotationEventScope({
      clanTag,
      season,
      operation: "create_plan",
    });
    if (!eventScope) {
      return { outcome: "no_current_event", season, clanTag };
    }

    const [currentRound, prepSnapshot] = await Promise.all([
      cwlStateService.getCurrentRoundForClan({ clanTag, season, eventInstanceId: eventScope.eventInstanceId }),
      cwlStateService.getCurrentPreparationSnapshotForClan({ clanTag, season, eventInstanceId: eventScope.eventInstanceId }),
    ]);
    const currentRoundState = currentRound?.roundState.toLowerCase() ?? "";
    const hasOverlapPreparation =
      currentRound !== null &&
      currentRoundState.includes("inwar") &&
      prepSnapshot !== null &&
      prepSnapshot.roundDay > currentRound.roundDay;
    const hasPreparationWindow =
      currentRoundState.includes("preparation") || hasOverlapPreparation;
    if (!currentRound || !hasPreparationWindow) {
      return { outcome: "not_preparation", season, clanTag };
    }

    const existingActivePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (existingActivePlan && !input.overwrite) {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        existingVersion: existingActivePlan.version,
      };
    }

    const parsedExcludeTags = parseCwlRotationExcludeTags(input.excludeTagsRaw);
    if (parsedExcludeTags.invalidTokens.length > 0) {
      return {
        outcome: "invalid_exclude_input",
        season,
        clanTag,
        invalidTokens: parsedExcludeTags.invalidTokens,
      };
    }
    const excludeTags = parsedExcludeTags.excludeTags;
    const seasonRoster = canonicalizeCwlSeasonRosterEntries(
      await cwlStateService.listSeasonRosterForClan({ clanTag, season, eventInstanceId: eventScope.eventInstanceId }),
    );
    const seasonRosterByTag = new Map(seasonRoster.map((entry) => [entry.playerTag, entry]));
    const invalidTags = excludeTags.filter((tag) => !seasonRosterByTag.has(tag));
    if (invalidTags.length > 0) {
      return { outcome: "invalid_excludes", season, clanTag, invalidTags };
    }
    const liveSourcePositionByTag = new Map(
      currentRound.members
        .map((member) => {
          const playerTag = normalizePlayerTag(member.playerTag);
          if (!playerTag) return null;
          const sourcePosition = Number.isFinite(Number(member.mapPosition))
            ? Math.trunc(Number(member.mapPosition))
            : null;
          return [playerTag, sourcePosition] as const;
        })
        .filter((entry): entry is readonly [string, number | null] => Boolean(entry)),
    );
    const excludeTagSet = new Set(excludeTags);
    const eligibleRosterEntries = seasonRoster
      .filter((entry) => !excludeTagSet.has(entry.playerTag))
      .map((entry) => ({
        ...entry,
        weight: entry.currentWeight ?? null,
        sourcePosition: liveSourcePositionByTag.get(entry.playerTag) ?? null,
      }));
    const currentLineupTags = currentRound.members
      .filter((member) => member.subbedIn)
      .map((member) => member.playerTag);
    const currentLineupSeedTags =
      currentLineupTags.length > 0
        ? currentLineupTags
        : currentRound.members.map((member) => member.playerTag).filter(Boolean);
    const eligibleLineupTags = currentLineupSeedTags.filter((tag) =>
      eligibleRosterEntries.some((entry) => entry.playerTag === tag),
    );
    const lineupSize = explicitLineupSize ?? Math.max(0, currentLineupSeedTags.length);
    const seedRoundAlreadyCountedInParticipation = hasOverlapPreparation;
    if (eligibleRosterEntries.length < lineupSize) {
      return {
        outcome: "not_enough_players",
        season,
        clanTag,
        lineupSize,
        availablePlayers: eligibleRosterEntries.length,
        diagnostics: buildCwlRotationNotEnoughPlayersDiagnostics({
          sourceMode: "manual_observed_season_roster",
          observedSeasonRosterCount: seasonRoster.length,
          correspondingSignupRosterCount: null,
          currentRoundMemberCount: currentRound.members.length,
          excludedCount: excludeTags.length,
          eligibleAfterExclusionsCount: eligibleRosterEntries.length,
        }),
      };
    }

    const sourceOrderedRoster = buildStableRosterOrder({
      roster: eligibleRosterEntries,
      currentLineupTags: eligibleLineupTags,
    });
    const planDays = buildPlanDays({
      roster: sourceOrderedRoster,
      lineupSize,
      currentRoundDay: currentRound.roundDay,
      currentLineupTags: eligibleLineupTags,
      seedRoundAlreadyCountedInParticipation,
    });
    const warnings = buildCoverageWarnings({
      roster: sourceOrderedRoster,
      planDays,
      currentRoundDay: currentRound.roundDay,
      seedRoundAlreadyCountedInParticipation,
    });
    const rosterRows = buildRosterRowsForMetadata(sourceOrderedRoster);

    const writeResult = await runCwlRotationPlanWriteWithRetry({
      eventInstanceId: eventScope.eventInstanceId,
      clanTag,
      season,
      overwriteAuthorized: Boolean(input.overwrite),
      write: async (tx, version) =>
        persistRotationPlanVersion(tx, {
          eventInstanceId: eventScope.eventInstanceId,
          clanTag,
          season,
          version,
          rosterSize: lineupSize,
          generatedFromRoundDay: currentRound.roundDay,
          excludedPlayerTags: excludeTags,
          warningSummary: warnings.join(" | ") || null,
          metadata: {
            source: "manual",
            clanName: currentRound.clanName,
            createdFromRoundState: currentRound.roundState,
            hasOverlapPreparation,
            currentLineupTags: eligibleLineupTags,
            rosterRows,
          } as Prisma.InputJsonValue,
          days: planDays.map((day) => ({
            roundDay: day.roundDay,
            lineupSize,
            locked: hasOverlapPreparation
              ? day.roundDay <= currentRound.roundDay
              : day.roundDay < currentRound.roundDay,
            metadata: {
              source: "manual",
              generatedFromRoundDay: currentRound.roundDay,
              rosterRows: buildRosterRowsForMetadata(day.members),
            } as Prisma.InputJsonValue,
            members: day.members.map((member, index) => ({
              playerTag: member.playerTag,
              playerName: member.playerName,
              assignmentOrder: index,
              manualOverride: false,
            })),
          })),
        }),
    });
    if (writeResult.outcome === "blocked_existing") {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        existingVersion: writeResult.existingVersion,
      };
    }
    const version = writeResult.value.version;

    return {
      outcome: "created",
      season,
      clanTag,
      clanName: sanitizeDisplayText(trackedClan.name) || null,
      version,
      lineupSize,
      playersIncludedCount: sourceOrderedRoster.length,
      excludedPlayers: excludeTags.map((playerTag) => ({
        playerTag,
        playerName: seasonRosterByTag.get(playerTag)?.playerName ?? null,
      })),
      warnings,
    };
  }

  async deleteActivePlan(input: {
    clanTag: string;
    season?: string;
  }): Promise<DeleteCwlRotationPlanResult> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) {
      return {
        outcome: "invalid_clan",
        season,
        clanTag: "",
      };
    }

    const eventScope = await resolveCurrentCwlRotationEventScope({
      clanTag,
      season,
      operation: "delete_active_plan",
    });
    if (!eventScope) {
      return {
        outcome: "no_current_event",
        season,
        clanTag,
      };
    }

    const activePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (!activePlan) {
      return {
        outcome: "not_found",
        season,
        clanTag,
      };
    }

    await prisma.cwlRotationPlan.updateMany({
      where: {
        eventInstanceId: eventScope.eventInstanceId,
        season,
        clanTag,
        isActive: true,
      },
      data: {
        isActive: false,
      },
    });

    const trackedClan = await prisma.cwlTrackedClan.findFirst({
      where: {
        season,
        tag: clanTag,
      },
      select: {
        name: true,
      },
    });
    const planMetadata = toRecordValue(activePlan.metadata);
    const clanName =
      sanitizeDisplayText(String(trackedClan?.name ?? planMetadata?.clanName ?? "")) || null;

    return {
      outcome: "deleted",
      season,
      clanTag,
      clanName,
      version: activePlan.version,
    };
  }

  async createPlanFromRoster(input: {
    clanTag: string;
    rosterId: string;
    guildId?: string | null;
    lineupSize?: number | null;
    overwrite?: boolean;
    season?: string;
  }): Promise<CreateCwlRotationRosterPlanResult> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    const rosterId = String(input.rosterId ?? "").trim();
    if (!clanTag) {
      return { outcome: "not_tracked", season, clanTag: "", rosterId };
    }

    const explicitLineupSize =
      typeof input.lineupSize === "undefined" || input.lineupSize === null
        ? null
        : normalizeCwlRotationLineupSize(input.lineupSize);
    if (typeof input.lineupSize !== "undefined" && input.lineupSize !== null && explicitLineupSize === null) {
      return {
        outcome: "invalid_size",
        season,
        clanTag,
        rosterId,
        rosterTitle: "",
        requestedLineupSize: Math.trunc(Number(input.lineupSize)),
      };
    }

    const trackedClan = await prisma.cwlTrackedClan.findFirst({
      where: { season, tag: clanTag },
      select: { tag: true, name: true },
    });
    if (!trackedClan) {
      return { outcome: "not_tracked", season, clanTag, rosterId };
    }

    const eventScope = await resolveCurrentCwlRotationEventScope({
      clanTag,
      season,
      operation: "create_plan_from_roster",
    });
    if (!eventScope) {
      return { outcome: "no_current_event", season, clanTag, rosterId };
    }

    const rosterView = await rosterService.getRosterView(rosterId);
    if (!rosterView) {
      return { outcome: "roster_not_found", season, clanTag, rosterId };
    }

    const roster = rosterView.roster;
    if (input.guildId && roster.guildId !== input.guildId) {
      return { outcome: "roster_not_found", season, clanTag, rosterId };
    }

    const rosterTitle = roster.title;
    const rosterPostedMessageUrl = String(roster.postedMessageUrl ?? "").trim() || null;
    const rosterClanTag = normalizeClanTag(roster.clanTag ?? "");
    if (roster.rosterType !== "CWL") {
      return { outcome: "roster_not_cwl", season, clanTag, rosterId, rosterType: roster.rosterType };
    }
    if (roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      return { outcome: "roster_archived", season, clanTag, rosterId, rosterTitle };
    }
    if (
      roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.OPEN &&
      roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.CLOSED
    ) {
      return {
        outcome: "roster_not_open_or_closed",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        lifecycleState: roster.lifecycleState,
      };
    }
    if (!rosterClanTag || rosterClanTag !== clanTag) {
      return {
        outcome: "roster_clan_mismatch",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        rosterClanTag,
      };
    }

    const seasonRoster = canonicalizeCwlSeasonRosterEntries(
      await cwlStateService.listSeasonRosterForClan({ clanTag, season, eventInstanceId: eventScope.eventInstanceId }),
    );
    const seasonRosterByTag = new Map(seasonRoster.map((entry) => [entry.playerTag, entry]));
    const confirmedSignups = rosterView.signups.filter((signup) => signup.group?.key === "confirmed");
    const normalizedConfirmedSignups = confirmedSignups
      .map((signup) => ({
        playerTag: normalizePlayerTag(signup.playerTag),
        playerName: normalizePersistedPlayerName(signup.playerName) ?? signup.playerTag,
        townHall: signup.townHall ?? null,
        weight: signup.weight ?? null,
        signedUpAt: signup.signedUpAt,
      }))
      .filter((signup) => Boolean(signup.playerTag));
    if (normalizedConfirmedSignups.length <= 0) {
      return { outcome: "no_confirmed_players", season, clanTag, rosterId, rosterTitle };
    }

    const invalidTagPlayers = confirmedSignups
      .filter((signup) => !normalizePlayerTag(signup.playerTag))
      .map((signup) => formatCwlRosterRotationPlayerLabel({
        playerName: signup.playerName ?? null,
        playerTag: String(signup.playerTag ?? "").trim() || "unknown",
      }));
    const missingTownHallPlayers = normalizedConfirmedSignups
      .filter((signup) => signup.townHall === null)
      .map((signup) => formatCwlRosterRotationPlayerLabel({
        playerName: signup.playerName,
        playerTag: signup.playerTag,
      }));

    const dedupedConfirmedSignups = [...normalizedConfirmedSignups]
      .sort(compareCwlRosterRotationSourceEntries)
      .filter((signup, index, rows) => rows.findIndex((candidate) => candidate.playerTag === signup.playerTag) === index);
    if (dedupedConfirmedSignups.length <= 0) {
      return { outcome: "no_confirmed_players", season, clanTag, rosterId, rosterTitle };
    }

    const eligibleConfirmedSignups = dedupedConfirmedSignups.filter((signup) =>
      seasonRosterByTag.has(signup.playerTag),
    );
    const notInCurrentCwlPlayers = dedupedConfirmedSignups.filter(
      (signup) => !seasonRosterByTag.has(signup.playerTag),
    );
    if (eligibleConfirmedSignups.length <= 0) {
      return {
        outcome: "not_enough_players",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        lineupSize: explicitLineupSize ?? 1,
        availablePlayers: 0,
        diagnostics: buildCwlRotationNotEnoughPlayersDiagnostics({
          sourceMode: "explicit_signup_roster",
          observedSeasonRosterCount: seasonRoster.length,
          correspondingSignupRosterCount: dedupedConfirmedSignups.length,
          currentRoundMemberCount: null,
          excludedCount: 0,
          eligibleAfterExclusionsCount: 0,
        }),
      };
    }

    const configuredLineupSize = roster.maxMembers && roster.maxMembers > 0 ? roster.maxMembers : 15;
    const defaultLineupSize = Math.max(1, Math.min(15, configuredLineupSize, eligibleConfirmedSignups.length));
    const lineupSize = explicitLineupSize ?? defaultLineupSize;
    if (eligibleConfirmedSignups.length < lineupSize) {
      return {
        outcome: "not_enough_players",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        lineupSize,
        availablePlayers: eligibleConfirmedSignups.length,
        diagnostics: buildCwlRotationNotEnoughPlayersDiagnostics({
          sourceMode: "explicit_signup_roster",
          observedSeasonRosterCount: seasonRoster.length,
          correspondingSignupRosterCount: dedupedConfirmedSignups.length,
          currentRoundMemberCount: null,
          excludedCount: 0,
          eligibleAfterExclusionsCount: eligibleConfirmedSignups.length,
        }),
      };
    }
    const rosterEntries = eligibleConfirmedSignups.map<CwlRotationSeedRosterEntry>((signup, index) => ({
      season,
      clanTag,
      playerTag: signup.playerTag,
      playerName: signup.playerName,
      townHall: signup.townHall,
      weight: signup.weight,
      sourcePosition: index,
      linkedDiscordUserId: null,
      linkedDiscordUsername: null,
      daysParticipated: 0,
      currentRound: null,
    }));
    const currentLineupTags = rosterEntries.slice(0, lineupSize).map((entry) => entry.playerTag);
    const planDays = buildPlanDays({
      roster: rosterEntries,
      lineupSize,
      currentRoundDay: 1,
      currentLineupTags,
      seedRoundAlreadyCountedInParticipation: false,
    });
    const warnings = [
      ...(invalidTagPlayers.length > 0
        ? [
            `Skipped invalid confirmed roster tags: ${invalidTagPlayers.join(", ")}.`,
          ]
        : []),
      ...(notInCurrentCwlPlayers.length > 0
        ? [
            `Skipped confirmed roster players not observed in current CWL: ${notInCurrentCwlPlayers
              .map((entry) => formatCwlRosterRotationPlayerLabel({
                playerName: entry.playerName,
                playerTag: entry.playerTag,
              }))
              .join(", ")}.`,
          ]
        : []),
      ...(missingTownHallPlayers.length > 0
        ? [
            `Missing Town Hall data for confirmed roster players: ${missingTownHallPlayers.join(", ")}.`,
          ]
        : []),
      ...buildCoverageWarnings({
        roster: rosterEntries,
        planDays,
        currentRoundDay: 1,
        seedRoundAlreadyCountedInParticipation: false,
      }),
    ];
    const sourceLabel = buildCwlRosterRotationSourceLabel(rosterTitle);
    const rosterShortName = buildCwlRosterRotationShortName(rosterTitle) ?? rosterTitle;
    const rosterRows = buildRosterRowsForMetadata(rosterEntries);
    const excludedPlayers: CwlRotationPlayerIdentity[] = [
      ...confirmedSignups
        .filter((signup) => !normalizePlayerTag(signup.playerTag))
        .map((signup) => ({
          playerTag: String(signup.playerTag ?? "").trim() || "unknown",
          playerName: normalizePersistedPlayerName(signup.playerName) ?? null,
        })),
      ...notInCurrentCwlPlayers.map((signup) => ({
        playerTag: signup.playerTag,
        playerName: signup.playerName,
      })),
    ];
    const existingActivePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (existingActivePlan && !input.overwrite) {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        existingVersion: existingActivePlan.version,
      };
    }

    const writeResult = await runCwlRotationPlanWriteWithRetry({
      eventInstanceId: eventScope.eventInstanceId,
      clanTag,
      season,
      overwriteAuthorized: Boolean(input.overwrite),
      write: async (tx, version) =>
        persistRotationPlanVersion(tx, {
          eventInstanceId: eventScope.eventInstanceId,
          clanTag,
          season,
          version,
          rosterSize: lineupSize,
          generatedFromRoundDay: null,
          excludedPlayerTags: [],
          warningSummary: warnings.join(" | ") || null,
          metadata: {
            source: sourceLabel,
            clanName: trackedClan.name,
            rosterId,
            rosterTitle,
            rosterShortName,
            rosterClanTag,
            rosterRows,
            confirmedRosterSize: rosterEntries.length,
            lineupSize,
          } as Prisma.InputJsonValue,
          days: planDays.map((day) => ({
            roundDay: day.roundDay,
            lineupSize,
            locked: false,
            metadata: {
              source: sourceLabel,
              clanName: trackedClan.name,
              rosterId,
              rosterTitle,
              rosterShortName,
              generatedFromRoundDay: null,
            } as Prisma.InputJsonValue,
            members: day.members.map((member, index) => ({
              playerTag: member.playerTag,
              playerName: member.playerName,
              assignmentOrder: index,
              manualOverride: false,
            })),
          })),
        }),
    });
    if (writeResult.outcome === "blocked_existing") {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        rosterId,
        rosterTitle,
        existingVersion: writeResult.existingVersion,
      };
    }
    const version = writeResult.value.version;

    return {
      outcome: "created",
      season,
      clanTag,
      clanName: sanitizeDisplayText(trackedClan.name) || null,
      rosterId,
      rosterTitle,
      rosterPostedMessageUrl,
      version,
      lineupSize,
      playersIncludedCount: rosterEntries.length,
      excludedPlayers,
      warnings,
      sourceLabel,
    };
  }

  /** Purpose: persist one confirmed imported CWL planner plan into the active-season planner tables. */
  async persistImportedPlan(input: {
    eventInstanceId: string;
    clanTag: string;
    clanName: string | null;
    sourceSheetId: string;
    sourceSheetTitle: string | null;
    sourceTabName: string;
    season?: string;
    overwrite?: boolean;
    generatedFromRoundDay?: number | null;
    warningSummary?: string | null;
    metadata?: Prisma.InputJsonValue;
    rosterRows: Array<{
      playerTag: string;
      playerName: string;
    }>;
    days: Array<{
      roundDay: number;
      lineupSize: number;
      locked: boolean;
      rows: Array<{
        playerTag: string;
        playerName: string;
        subbedOut: boolean;
        assignmentOrder: number;
      }>;
      activeMembers: Array<{
        playerTag: string;
        playerName: string;
        assignmentOrder: number;
      }>;
    }>;
  }): Promise<PersistImportedCwlRotationPlanResult> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) {
      return {
        outcome: "not_tracked",
        season,
        clanTag: "",
        clanName: input.clanName,
        sourceTabName: input.sourceTabName,
      };
    }

    const trackedClan = await prisma.cwlTrackedClan.findFirst({
      where: { season, tag: clanTag },
      select: { tag: true },
    });
    if (!trackedClan) {
      return {
        outcome: "not_tracked",
        season,
        clanTag,
        clanName: input.clanName,
        sourceTabName: input.sourceTabName,
      };
    }

    const eventScope = await resolveCurrentCwlRotationEventScope({
      clanTag,
      season,
      operation: "persist_imported_plan",
    });
    const capturedEventInstanceId = String(input.eventInstanceId ?? "").trim();
    if (!eventScope) {
      console.warn(
        [
          "[cwl-rotation] event=no_current_event",
          "operation=persist_imported_plan",
          `season=${season}`,
          `clan_tag=${clanTag}`,
          `event_instance_id=${capturedEventInstanceId || "none"}`,
        ].join(" "),
      );
      return {
        outcome: "no_current_event",
        season,
        clanTag,
        clanName: input.clanName,
        sourceTabName: input.sourceTabName,
      };
    }
    if (!capturedEventInstanceId || eventScope.eventInstanceId !== capturedEventInstanceId) {
      console.warn(
        [
          "[cwl-rotation] event=stale_import_preview_rejected",
          "operation=persist_imported_plan",
          `season=${season}`,
          `clan_tag=${clanTag}`,
          `event_instance_id=${capturedEventInstanceId || "none"}`,
          `current_event_instance_id=${eventScope?.eventInstanceId ?? "none"}`,
          ].join(" "),
      );
      return {
        outcome: "event_changed",
        season,
        clanTag,
        clanName: input.clanName,
        sourceTabName: input.sourceTabName,
      };
    }

    const existingActivePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (existingActivePlan && !input.overwrite) {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        clanName: input.clanName,
        existingVersion: existingActivePlan.version,
        sourceTabName: input.sourceTabName,
      };
    }

    const activeDays: CwlRotationPlanDayWriteInput[] = input.days.map((day) => ({
      roundDay: day.roundDay,
      lineupSize: day.lineupSize,
      locked: day.locked,
      metadata: {
        source: "sheet-import",
        sheetId: input.sourceSheetId,
        sheetTitle: input.sourceSheetTitle,
        tabName: input.sourceTabName,
        roundDay: day.roundDay,
        rows: day.rows,
      } as Prisma.InputJsonValue,
      members: day.activeMembers.map((member, index) => ({
        playerTag: member.playerTag,
        playerName: member.playerName,
        assignmentOrder: member.assignmentOrder ?? index,
        manualOverride: false,
      })),
    }));
    const rosterRows = [...new Map(input.rosterRows.map((row) => [row.playerTag, row])).values()];
    const activeMemberCountByDay = activeDays.map((day) => day.members.length);
    const rosterSize = Math.max(...activeMemberCountByDay, 0);
    const warningSummary = input.warningSummary?.trim() || null;
    const inputMetadata = toRecordValue(input.metadata);
    const metadata = ({
      source: "sheet-import",
      sheetId: input.sourceSheetId,
      sheetTitle: input.sourceSheetTitle,
      tabName: input.sourceTabName,
      clanName: input.clanName,
      rosterRows,
      ...(inputMetadata ?? {}),
    } as Prisma.InputJsonValue);

    const writeResult = await runCwlRotationPlanWriteWithRetry({
      eventInstanceId: eventScope.eventInstanceId,
      clanTag,
      season,
      overwriteAuthorized: Boolean(input.overwrite),
      write: async (tx, version) =>
        persistRotationPlanVersion(tx, {
          eventInstanceId: eventScope.eventInstanceId,
          clanTag,
          season,
          version,
          rosterSize,
          generatedFromRoundDay: input.generatedFromRoundDay ?? null,
          excludedPlayerTags: [],
          warningSummary,
          metadata,
          days: activeDays,
        }),
    });
    if (writeResult.outcome === "blocked_existing") {
      return {
        outcome: "blocked_existing",
        season,
        clanTag,
        clanName: input.clanName,
        existingVersion: writeResult.existingVersion,
        sourceTabName: input.sourceTabName,
      };
    }
    const version = writeResult.value.version;

    return {
      outcome: "created",
      season,
      clanTag,
      clanName: input.clanName,
      version,
      dayCount: input.days.length,
      warnings: warningSummary ? [warningSummary] : [],
      sourceTabName: input.sourceTabName,
    };
  }

  /** Purpose: summarize active plan data for sheet export without hydrating live lineup state. */
  async listActivePlanExports(input?: {
    season?: string;
    clanTags?: string[];
  }): Promise<CwlRotationPlanExport[]> {
    const season = input?.season ?? resolveCurrentCwlSeasonKey();
    const trackedClanTags = await loadTrackedClanTagsForSeason(season);
    if (trackedClanTags.length <= 0) {
      return [];
    }
    const clanTags = [...new Set((input?.clanTags ?? []).map((tag) => normalizeClanTag(tag)).filter(Boolean))];
    const activeClanTags =
      clanTags.length > 0 ? clanTags.filter((tag) => trackedClanTags.includes(tag)) : trackedClanTags;
    if (activeClanTags.length <= 0) {
      return [];
    }
    const currentEventsByClanTag = await cwlEventResolutionService.resolveCurrentCwlEventSummariesForClanTags({
      clanTags: activeClanTags,
    });
    const eventScopePairs = activeClanTags
      .map((clanTag) => {
        const currentEvent = currentEventsByClanTag.get(clanTag);
        if (!currentEvent || currentEvent.season !== season) {
          console.info(
            [
              "[cwl-rotation] event=no_current_event",
              "operation=list_active_plan_exports",
              `season=${season}`,
              `clan_tag=${clanTag}`,
              `event_instance_id=${currentEvent?.id ?? "none"}`,
            ].join(" "),
          );
          return null;
        }
        return { clanTag, eventInstanceId: currentEvent.id };
      })
      .filter((entry): entry is { clanTag: string; eventInstanceId: string } => Boolean(entry));
    if (eventScopePairs.length <= 0) {
      return [];
    }
    const activePlans = await prisma.cwlRotationPlan.findMany({
      where: {
        season,
        isActive: true,
        OR: eventScopePairs.map((scope) => ({
          clanTag: scope.clanTag,
          eventInstanceId: scope.eventInstanceId,
        })),
      },
      orderBy: [{ clanTag: "asc" }, { eventInstanceId: "asc" }, { version: "desc" }],
    });

    const uniquePlans = new Map<string, (typeof activePlans)[number]>();
    for (const plan of activePlans) {
      const key = `${plan.eventInstanceId}:${plan.clanTag}`;
      if (!uniquePlans.has(key)) {
        uniquePlans.set(key, plan);
      }
    }

    const { clanNameByClanTag, leagueLabelByClanTag } = await loadCwlRotationExportClanMetadataMaps({
      season,
      eventScopePairs,
    });
    const rosterDetailsByPlanId = await loadCwlRotationExportRosterDetailsMap({
      season,
      plans: [...uniquePlans.values()].map((plan) => ({
        id: plan.id,
        clanTag: plan.clanTag,
        metadata: plan.metadata,
      })),
    });
    const exports: CwlRotationPlanExport[] = [];
    for (const plan of uniquePlans.values()) {
      const days = await loadPlanDaysWithMembers(plan.id);
      const planMetadata = toRecordValue(plan.metadata);
      const rosterRows = normalizeRosterRows(
        Array.isArray(planMetadata?.rosterRows) ? planMetadata.rosterRows : [],
      );
      const normalizedClanTag = normalizeClanTag(plan.clanTag) || plan.clanTag;
      const resolvedRosterDetails = rosterDetailsByPlanId.get(plan.id) ?? null;
      const clanName =
        sanitizeDisplayText(String(planMetadata?.clanName ?? "")) ||
        clanNameByClanTag.get(normalizedClanTag) ||
        normalizedClanTag ||
        null;
      const leagueLabel = leagueLabelByClanTag.get(normalizedClanTag) ?? null;
      const rosterTitle =
        sanitizeDisplayText(String(planMetadata?.rosterTitle ?? "")) ||
        resolvedRosterDetails?.rosterTitle ||
        null;
      const rosterShortName =
        sanitizeDisplayText(String(planMetadata?.rosterShortName ?? "")) ||
        buildCwlRosterRotationShortName(rosterTitle) ||
        null;
      const sourceLabel = sanitizeDisplayText(String(planMetadata?.source ?? "")) || null;
      exports.push({
        eventInstanceId: plan.eventInstanceId,
        season: plan.season,
        clanTag: plan.clanTag,
        clanName,
        leagueLabel,
        rosterId: sanitizeDisplayText(String(planMetadata?.rosterId ?? "")) || null,
        rosterTitle,
        rosterShortName,
        clanDisplayName: clanName,
        sourceLabel,
        version: plan.version,
        updatedAt: plan.updatedAt,
        rosterSize: plan.rosterSize,
        generatedFromRoundDay: plan.generatedFromRoundDay ?? null,
        excludedPlayerTags: [...plan.excludedPlayerTags],
        warningSummary: plan.warningSummary ?? null,
        metadata: planMetadata,
        days: days.map((day) => {
          const dayMetadata = toRecordValue(day.metadata);
          const rowSource = normalizeExportRows(
            Array.isArray(dayMetadata?.rows) ? dayMetadata.rows : [],
          );
          const rows =
            rowSource.length > 0
              ? rowSource
              : buildExportRowsFromMembersAndRoster({
                  dayMembers: day.members.map((member) => ({
                    playerTag: member.playerTag,
                    playerName: member.playerName,
                    assignmentOrder: member.assignmentOrder,
                    manualOverride: member.manualOverride,
                  })),
                  rosterRows,
                });
          return {
            roundDay: day.roundDay,
            lineupSize: day.lineupSize,
            locked: day.locked,
        metadata: dayMetadata,
            rows,
          };
        }),
      });
    }

    return exports.sort((a, b) => a.clanTag.localeCompare(b.clanTag));
  }

  /** Purpose: compare one planned day against persisted actual CWL lineup data when available. */
  async validatePlanDay(input: {
    clanTag: string;
    roundDay: number;
    season?: string;
    eventInstanceId?: string | null;
  }): Promise<CwlRotationValidationResult | null> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) return null;

    const explicitEventInstanceId = String(input.eventInstanceId ?? "").trim();
    const eventScope = explicitEventInstanceId
      ? { eventInstanceId: explicitEventInstanceId, season, clanTag }
      : await resolveCurrentCwlRotationEventScope({
          clanTag,
          season,
          operation: "validate_plan_day",
        });
    if (!eventScope) return null;

    const activePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (!activePlan) return null;
    const planDays = await loadPlanDaysWithMembers(activePlan.id);
    const planDay = planDays.find((day) => day.roundDay === input.roundDay);
    if (!planDay) {
      return {
        season,
        clanTag,
        roundDay: input.roundDay,
        plannedPlayerTags: [],
        plannedPlayerNames: [],
        actualPlayerTags: [],
        actualPlayerNames: [],
        missingExpectedPlayerTags: [],
        extraActualPlayerTags: [],
        complete: false,
        actualAvailable: false,
        currentState: null,
      };
    }

    const actual = await cwlStateService.getActualLineupForDay({
      clanTag,
      season,
      roundDay: input.roundDay,
      eventInstanceId: eventScope.eventInstanceId,
    });
    const plannedPlayerTags = planDay.members.map((member) => member.playerTag);
    const plannedPlayerNames = planDay.members.map((member) => member.playerName);
    const actualMembers = actual?.members.filter((member) => member.subbedIn) ?? [];
    const actualPlayerTags = actualMembers.map((member) => member.playerTag);
    const actualPlayerNames = actualMembers.map((member) => member.playerName);
    const actualTagSet = new Set(actualPlayerTags);
    const plannedTagSet = new Set(plannedPlayerTags);
    const missingExpectedPlayerTags = plannedPlayerTags.filter((tag) => !actualTagSet.has(tag));
    const extraActualPlayerTags = actualPlayerTags.filter((tag) => !plannedTagSet.has(tag));

    return {
      season,
      clanTag,
      roundDay: input.roundDay,
      plannedPlayerTags,
      plannedPlayerNames,
      actualPlayerTags,
      actualPlayerNames,
      missingExpectedPlayerTags,
      extraActualPlayerTags,
      complete:
        Boolean(actual) &&
        missingExpectedPlayerTags.length <= 0 &&
        extraActualPlayerTags.length <= 0,
      actualAvailable: Boolean(actual),
      currentState: actual?.roundState ?? null,
    };
  }

  private async loadClanLeadershipNamesByClanTag(input: {
    clanTags: string[];
    refreshLeadershipMembers?: boolean;
  }): Promise<{
    leaderNamesByClanTag: Map<string, string[]>;
    failedLeadershipClanTags: Set<string>;
  }> {
    const clanTags = [...new Set(input.clanTags.map((tag) => normalizeClanTag(tag)).filter(Boolean))];

    const failedLeadershipClanTags = new Set<string>();
    if (input.refreshLeadershipMembers && clanTags.length > 0) {
      try {
        const refreshResult = await fwaClanMembersSyncService.refreshCurrentClanMembersForClanTags(
          clanTags,
        );
        for (const clanTag of refreshResult.failedClans) {
          failedLeadershipClanTags.add(clanTag);
        }
        console.info(
          `[cwl] overview leadership refresh requested=${refreshResult.clanCount} rows=${refreshResult.rowCount} changed=${refreshResult.changedRowCount} failed=${refreshResult.failedClans.length}`,
        );
      } catch (error) {
        for (const clanTag of clanTags) {
          failedLeadershipClanTags.add(clanTag);
        }
        console.warn(
          `[cwl] overview leadership refresh failed requested=${clanTags.length} error=${String(
            (error as { message?: unknown })?.message ?? error,
          ).slice(0, 200)}`,
        );
      }
    }

    const leaderRows = clanTags.length > 0
      ? await prisma.fwaClanMemberCurrent.findMany({
          where: {
            clanTag: { in: clanTags },
            role: { not: null },
          },
          select: {
            clanTag: true,
            playerTag: true,
            playerName: true,
            role: true,
          },
          orderBy: [
            { clanTag: "asc" },
            { role: "asc" },
            { playerName: "asc" },
            { playerTag: "asc" },
          ],
        })
      : [];

    return {
      leaderNamesByClanTag: buildClanLeadershipNamesByClanTag(leaderRows),
      failedLeadershipClanTags,
    };
  }

  async listClanLeadershipNames(input: {
    clanTag: string;
    refreshLeadershipMembers?: boolean;
  }): Promise<string[]> {
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) {
      return [];
    }

    const { leaderNamesByClanTag } = await this.loadClanLeadershipNamesByClanTag({
      clanTags: [clanTag],
      refreshLeadershipMembers: input.refreshLeadershipMembers,
    });
    return leaderNamesByClanTag.get(clanTag) ?? [];
  }

  /** Purpose: summarize current-day plan-vs-actual status across all active CWL rotation plans. */
  async listOverview(input?: {
    season?: string;
    refreshLeadershipMembers?: boolean;
  }): Promise<CwlRotationOverviewEntry[]> {
    const season = input?.season ?? resolveCurrentCwlSeasonKey();
    const trackedClanTags = await loadTrackedClanTagsForSeason(season);
    if (trackedClanTags.length <= 0) {
      console.info(
        formatCwlRotationOverviewLog({
          operation: "list_overview",
          season,
          reason: "NO_TRACKED_CLANS",
          trackedClanCount: 0,
          returnedOverviewCount: 0,
        }),
      );
      return [];
    }
    const [currentEventsByClanTag, activePlansByClanTag] = await Promise.all([
      cwlEventResolutionService.resolveCurrentCwlEventSummariesForClanTags({
        clanTags: trackedClanTags,
      }),
      loadActivePlansForOverview({
        season,
        clanTags: trackedClanTags,
      }),
    ]);

    const clanTags = [...new Set([...activePlansByClanTag.keys()])];

    const { leaderNamesByClanTag, failedLeadershipClanTags } = await this.loadClanLeadershipNamesByClanTag({
      clanTags,
      refreshLeadershipMembers: input?.refreshLeadershipMembers,
    });

    const entries: CwlRotationOverviewEntry[] = [];
    let noCurrentEventCount = 0;
    let currentEventSeasonMismatchCount = 0;
    let noActivePlanCount = 0;
    let activePlanMismatchCount = 0;
    for (const clanTag of trackedClanTags) {
      const currentEvent = currentEventsByClanTag.get(clanTag);
      if (!currentEvent) {
        noCurrentEventCount += 1;
        console.warn(
          formatCwlRotationOverviewLog({
            operation: "list_overview",
            season,
            reason: "NO_CURRENT_EVENT",
            clanTag,
            currentEventId: null,
            currentEventSeason: null,
            currentEventIsCurrent: false,
          }),
        );
        continue;
      }
      if (currentEvent.season !== season) {
        currentEventSeasonMismatchCount += 1;
        console.warn(
          formatCwlRotationOverviewLog({
            operation: "list_overview",
            season,
            reason: "CURRENT_EVENT_SEASON_MISMATCH",
            clanTag,
            currentEventId: currentEvent.id,
            currentEventSeason: currentEvent.season,
            currentEventIsCurrent: true,
          }),
        );
        continue;
      }

      const activePlans = activePlansByClanTag.get(clanTag) ?? [];
      const currentEventPlans = activePlans.filter((plan) => plan.eventInstanceId === currentEvent.id);
      const currentPlan = pickLatestCwlRotationOverviewPlanRecord(currentEventPlans);
      const mismatchedActivePlans = activePlans.filter((plan) => plan.eventInstanceId !== currentEvent.id);

      if (currentPlan && mismatchedActivePlans.length > 0) {
        activePlanMismatchCount += 1;
        const mismatchedPlan = pickLatestCwlRotationOverviewPlanRecord(mismatchedActivePlans);
        console.warn(
          formatCwlRotationOverviewLog({
            operation: "list_overview",
            season,
            reason: "ACTIVE_PLAN_EVENT_MISMATCH_DETECTED",
            clanTag,
            currentEventId: currentEvent.id,
            currentEventSeason: currentEvent.season,
            currentEventIsCurrent: true,
            activePlanId: currentPlan.id,
            activePlanVersion: currentPlan.version,
            activePlanEventInstanceId: currentPlan.eventInstanceId,
            mismatchedActivePlanId: mismatchedPlan?.id ?? null,
            mismatchedActivePlanVersion: mismatchedPlan?.version ?? null,
            mismatchedActivePlanEventInstanceId: mismatchedPlan?.eventInstanceId ?? null,
            activePlanCount: activePlans.length,
            mismatchedActivePlanCount: mismatchedActivePlans.length,
            matchedActivePlanCount: currentEventPlans.length,
          }),
        );
      }

      if (!currentPlan) {
        if (activePlans.length <= 0) {
          noActivePlanCount += 1;
          console.info(
            formatCwlRotationOverviewLog({
              operation: "list_overview",
              season,
              reason: "NO_ACTIVE_PLAN_FOR_RESOLVED_EVENT",
              clanTag,
              currentEventId: currentEvent.id,
              currentEventSeason: currentEvent.season,
              currentEventIsCurrent: true,
              activePlanId: null,
              activePlanCount: 0,
              mismatchedActivePlanCount: 0,
              matchedActivePlanCount: 0,
            }),
          );
        } else {
          activePlanMismatchCount += 1;
          const latestActivePlan = pickLatestCwlRotationOverviewPlanRecord(activePlans);
          console.warn(
            formatCwlRotationOverviewLog({
              operation: "list_overview",
              season,
              reason: "ACTIVE_PLAN_EVENT_MISMATCH_DETECTED",
              clanTag,
              currentEventId: currentEvent.id,
              currentEventSeason: currentEvent.season,
              currentEventIsCurrent: true,
              activePlanId: latestActivePlan?.id ?? null,
              activePlanVersion: latestActivePlan?.version ?? null,
              activePlanEventInstanceId: latestActivePlan?.eventInstanceId ?? null,
              activePlanCount: activePlans.length,
              mismatchedActivePlanCount: activePlans.filter((plan) => plan.eventInstanceId !== currentEvent.id).length,
              matchedActivePlanCount: 0,
            }),
          );
        }
        continue;
      }

      const refreshFailed = failedLeadershipClanTags.has(clanTag);
      const leaderNames = refreshFailed ? [] : leaderNamesByClanTag.get(clanTag) ?? [];
      if (input?.refreshLeadershipMembers) {
        console.info(
          `[cwl] overview leadership clan=${clanTag} leaders=${leaderNames.length} refresh_failed=${refreshFailed ? "yes" : "no"}`,
        );
      }
      const [currentRound, preferredDay] = await Promise.all([
        cwlStateService.getCurrentRoundForClan({
          clanTag,
          season,
          eventInstanceId: currentEvent.id,
        }),
        this.getPreferredDisplayDay({
          clanTag,
          season,
          eventInstanceId: currentEvent.id,
        }),
      ]);
      if (!currentRound) {
        entries.push({
          season,
          clanTag,
          clanName: null,
          version: currentPlan.version,
          roundDay: null,
          battleDayStartAt: null,
          leaderNames,
          status: "no_active_round",
          missingExpectedPlayerTags: [],
          extraActualPlayerTags: [],
        });
        continue;
      }
      const targetRoundDay = preferredDay ?? currentRound.roundDay;
      const [validation, battleDayStartAt] = await Promise.all([
        this.validatePlanDay({
          clanTag,
          season,
          roundDay: targetRoundDay,
          eventInstanceId: currentEvent.id,
        }),
        cwlStateService.getBattleDayStartForClanDay({
          clanTag,
          season,
          roundDay: targetRoundDay,
          eventInstanceId: currentEvent.id,
        }),
      ]);
      if (!validation || validation.plannedPlayerTags.length <= 0) {
        entries.push({
          season,
          clanTag,
          clanName: currentRound.clanName,
          version: currentPlan.version,
          roundDay: targetRoundDay,
          battleDayStartAt,
          leaderNames,
          status: "no_plan_day",
          missingExpectedPlayerTags: [],
          extraActualPlayerTags: [],
        });
        continue;
      }
      entries.push({
        season,
        clanTag,
        clanName: currentRound.clanName,
        version: currentPlan.version,
        roundDay: targetRoundDay,
        battleDayStartAt,
        leaderNames,
        status: validation.complete ? "complete" : "mismatch",
        missingExpectedPlayerTags: validation.missingExpectedPlayerTags,
        extraActualPlayerTags: validation.extraActualPlayerTags,
      });
    }
    console.info(
      formatCwlRotationOverviewLog({
        operation: "list_overview",
        season,
        reason: "SUMMARY",
        trackedClanCount: trackedClanTags.length,
        returnedOverviewCount: entries.length,
        noCurrentEventCount,
        currentEventSeasonMismatchCount,
        noActivePlanCount,
        activePlanMismatchCount,
      }),
    );
    return entries.sort((a, b) => a.clanTag.localeCompare(b.clanTag));
  }

  /** Purpose: expose one active plan with ordered day/member assignments for command rendering. */
  /**
   * Purpose: read the active plan of one already resolved event without weights, warnings or
   * metadata. Version selection is the same as every other plan reader.
   */
  async readActivePlanAssignments(input: {
    clanTag: string;
    season: string;
    eventInstanceId: string;
    db?: Prisma.TransactionClient;
  }) {
    const db = input.db ?? prisma;
    const plan = await loadActivePlan({
      eventInstanceId: input.eventInstanceId,
      clanTag: input.clanTag,
      db,
    });
    if (!plan || plan.season !== input.season) return null;
    const days = await db.cwlRotationPlanDay.findMany({
      where: { planId: plan.id, roundDay: { gte: 1, lte: 7 } },
      orderBy: { roundDay: "asc" },
      take: 7,
      select: {
        roundDay: true,
        lineupSize: true,
        members: {
          orderBy: [{ assignmentOrder: "asc" }, { playerName: "asc" }, { playerTag: "asc" }],
          take: 50,
          select: { playerTag: true, playerName: true, assignmentOrder: true },
        },
      },
    });
    return {
      version: plan.version,
      createdAt: plan.createdAt,
      excludedPlayerTags: plan.excludedPlayerTags,
      days,
    };
  }

  async getActivePlanView(input: {
    clanTag: string;
    season?: string;
  }): Promise<{
    season: string;
    clanTag: string;
    version: number;
    warningSummary: string | null;
    excludedPlayerTags: string[];
    days: Array<{
      roundDay: number;
      lineupSize: number;
      members: Array<{ playerTag: string; playerName: string }>;
      actual: CwlActualLineup | null;
    }>;
  } | null> {
    const season = input.season ?? resolveCurrentCwlSeasonKey();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!clanTag) return null;

    const trackedClanTags = await loadTrackedClanTagsForSeason(season);
    if (!trackedClanTags.includes(clanTag)) return null;

    const eventScope = await resolveCurrentCwlRotationEventScope({
      clanTag,
      season,
      operation: "get_active_plan_view",
    });
    if (!eventScope) return null;

    const activePlan = await loadActivePlan({ eventInstanceId: eventScope.eventInstanceId, clanTag });
    if (!activePlan) return null;
    const planDays = await loadPlanDaysWithMembers(activePlan.id);
    const days = [];
    for (const day of planDays) {
      const actual = await cwlStateService.getActualLineupForDay({
        clanTag,
        season,
        roundDay: day.roundDay,
        eventInstanceId: eventScope.eventInstanceId,
      });
      days.push({
        roundDay: day.roundDay,
        lineupSize: day.lineupSize,
        members: day.members.map((member) => ({
          playerTag: member.playerTag,
          playerName: member.playerName,
        })),
        actual,
      });
    }

    return {
      season,
      clanTag,
      version: activePlan.version,
      warningSummary: activePlan.warningSummary,
      excludedPlayerTags: activePlan.excludedPlayerTags,
      days,
    };
  }
}

export const cwlRotationService = new CwlRotationService();
