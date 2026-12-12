import { prisma } from "../../prisma";
import { formatError } from "../../helper/formatError";
import { normalizeClanTag, normalizePlayerTag } from "../PlayerLinkService";
import { trackedMessageService } from "../TrackedMessageService";

/**
 * Purpose: single eligibility decision for FWA Bases-check carryover.
 *
 * Carryover is DERIVED from existing state owners and never persisted:
 * - completion state stays in the existing `bases_completion` TrackedMessage rows;
 * - previous-war rosters come from ClanWarParticipation (cross-checked with WarAttacks);
 * - the current roster comes from the DB-first FwaTrackedClanWarRosterCurrent snapshot;
 * - war ordering/match types come from ClanWarHistory.
 * Because it is recomputed from durable rows, results are stable across refreshes and restarts,
 * and checklist rendering, reminder candidate selection and scheduler rechecks all share it.
 */

/** Max previous wars inspected when walking the carryover chain. */
export const FWA_BASES_CARRYOVER_MAX_LOOKBACK_WARS = 8;
/** Max gap between one war ending and the next war's battle day starting before continuity is unproven. */
export const FWA_BASES_CARRYOVER_MAX_GAP_MS = 48 * 60 * 60 * 1000;
export const FWA_BASES_CARRIED_FORWARD_LABEL = "Base check not required (carried forward)";

export type FwaBasesCarryoverIncomingPlayer = {
  playerTag: string;
  position: number;
  playerName: string;
};

export type FwaBasesCarryoverDecision =
  | {
      status: "carried_forward";
      /** War whose fresh human confirmation anchors the chain. */
      originWarId: number;
      /** Number of consecutive FWA wars carried since the anchor, including this one. */
      carriedWarCount: number;
    }
  | {
      status: "delta_required";
      originWarId: number;
      incoming: FwaBasesCarryoverIncomingPlayer[];
    }
  | {
      /** Normal full-check behavior applies. */
      status: "not_eligible";
      reason: string;
    };

export type FwaBasesCarryoverCurrentWar = {
  guildId: string;
  clanTag: string;
  warId: string | number | null;
  opponentTag: string | null;
  prepStartTime?: Date | null;
  startTime: Date | null;
  matchType: string | null;
};

type RosterMember = { playerTag: string; playerName: string; position: number | null };

type HistoryWar = {
  warId: number;
  matchType: string | null;
  warStartTime: Date;
  warEndTime: Date | null;
  prepStartTime: Date | null;
  opponentTag: string | null;
};

export type FwaBasesCarryoverDeps = {
  loadHistory(input: { clanTag: string; before: Date; limit: number }): Promise<HistoryWar[]>;
  loadPreviousRoster(input: { guildId: string; clanTag: string; war: HistoryWar }): Promise<RosterMember[] | null>;
  loadCurrentRoster(input: { clanTag: string; warId: number; startTime: Date; opponentTag: string }): Promise<RosterMember[] | null>;
  hasFreshConfirmation(input: { guildId: string; clanTag: string; warId: number; startTime: Date; opponentTag: string }): Promise<boolean>;
  hasExplicitUncheck(input: { guildId: string; clanTag: string; warId: number; startTime: Date; opponentTag: string }): Promise<boolean>;
  hasUnresolvedBaseIssues(input: { guildId: string; clanTag: string }): Promise<boolean>;
};

function clanTagVariants(tag: string): string[] {
  const normalized = normalizeClanTag(tag);
  if (!normalized) return [];
  return [normalized, normalized.replace(/^#/, "")];
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(String(value ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function validDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

/** Purpose: build a tag-keyed roster, rejecting empty/duplicate/invalid tags so partial evidence never compares as complete. */
function toRosterMap(members: readonly RosterMember[] | null): Map<string, RosterMember> | null {
  if (!members || members.length === 0) return null;
  const map = new Map<string, RosterMember>();
  for (const member of members) {
    const tag = normalizePlayerTag(member.playerTag);
    if (!tag || map.has(tag)) return null;
    map.set(tag, { ...member, playerTag: tag });
  }
  return map;
}

const defaultDeps: FwaBasesCarryoverDeps = {
  async loadHistory({ clanTag, before, limit }) {
    const rows = await prisma.clanWarHistory.findMany({
      where: { clanTag: { in: clanTagVariants(clanTag) }, warStartTime: { lt: before } },
      orderBy: { warStartTime: "desc" },
      take: limit,
      select: {
        warId: true,
        matchType: true,
        warStartTime: true,
        warEndTime: true,
        prepStartTime: true,
        opponentTag: true,
      },
    });
    return rows.map((row) => ({ ...row, matchType: row.matchType ?? null }));
  },
  async loadPreviousRoster({ guildId, clanTag, war }) {
    const rows = await prisma.clanWarParticipation.findMany({
      where: { guildId, warId: String(war.warId), clanTag: { in: clanTagVariants(clanTag) } },
      select: { playerTag: true, playerName: true, playerPosition: true, warStartTime: true },
    });
    if (rows.length === 0) return null;
    // Rows must belong to this exact war instance.
    if (rows.some((row) => row.warStartTime.getTime() !== war.warStartTime.getTime())) return null;
    const roster = rows.map((row) => ({
      playerTag: row.playerTag,
      playerName: row.playerName ?? row.playerTag,
      position: row.playerPosition ?? null,
    }));
    // Cross-check with attack evidence: any attacker missing from the roster means the roster is incomplete.
    const attackers = await prisma.warAttacks.findMany({
      where: { warId: war.warId, clanTag: { in: clanTagVariants(clanTag) } },
      distinct: ["playerTag"],
      select: { playerTag: true },
    });
    const rosterTags = new Set(roster.map((member) => normalizePlayerTag(member.playerTag)));
    if (attackers.some((row) => !rosterTags.has(normalizePlayerTag(row.playerTag)))) return null;
    return roster;
  },
  async loadCurrentRoster({ clanTag, warId, startTime, opponentTag }) {
    const row = await prisma.fwaTrackedClanWarRosterCurrent.findFirst({
      where: { clanTag: { in: clanTagVariants(clanTag) } },
      include: { members: true },
    });
    if (!row) return null;
    const sourceStart = validDate(row.sourceWarStartTime);
    if (!sourceStart || sourceStart.getTime() !== startTime.getTime()) return null;
    if (row.sourceWarId !== null && row.sourceWarId !== warId) return null;
    if (row.opponentTag && normalizeClanTag(row.opponentTag) !== opponentTag) return null;
    if (row.rosterSize !== row.members.length) return null;
    return row.members.map((member) => ({
      playerTag: member.playerTag,
      playerName: member.playerName,
      position: member.position,
    }));
  },
  async hasFreshConfirmation(input) {
    const completion = await trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
      guildId: input.guildId,
      clanTag: input.clanTag,
      warId: input.warId,
      warStartTime: input.startTime,
      opponentTag: input.opponentTag,
    });
    return Boolean(completion);
  },
  async hasExplicitUncheck(input) {
    return trackedMessageService.hasExplicitFwaMatchChecklistBasesUncheck({
      guildId: input.guildId,
      clanTag: input.clanTag,
      warId: input.warId,
      warStartTime: input.startTime,
      opponentTag: input.opponentTag,
    });
  },
  async hasUnresolvedBaseIssues(input) {
    return trackedMessageService.hasUnresolvedFwaBaseSwapIssuesForClan(input);
  },
};

const notEligible = (reason: string): FwaBasesCarryoverDecision => ({ status: "not_eligible", reason });

/**
 * Purpose: decide whether the current FWA war's Bases check is carried forward, needs only a roster-delta
 * review, or falls back to the normal full check. Missing/ambiguous evidence always falls back.
 */
export async function resolveFwaBasesCarryoverDecision(
  war: FwaBasesCarryoverCurrentWar,
  overrides?: Partial<FwaBasesCarryoverDeps>,
): Promise<FwaBasesCarryoverDecision> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    return await resolveDecision(war, deps);
  } catch (err) {
    console.warn(
      `[fwa bases-carryover] decision_failed guild=${war.guildId} clan=${war.clanTag} error=${formatError(err)}`,
    );
    return notEligible("evidence_read_failed");
  }
}

async function resolveDecision(
  war: FwaBasesCarryoverCurrentWar,
  deps: FwaBasesCarryoverDeps,
): Promise<FwaBasesCarryoverDecision> {
  const guildId = String(war.guildId ?? "").trim();
  const clanTag = normalizeClanTag(war.clanTag);
  const opponentTag = normalizeClanTag(String(war.opponentTag ?? ""));
  const warId = positiveInt(war.warId);
  const startTime = validDate(war.startTime);
  if (!guildId || !clanTag || !opponentTag || !warId || !startTime) {
    return notEligible("incomplete_current_war_identity");
  }
  if (String(war.matchType ?? "").toUpperCase() !== "FWA") return notEligible("current_war_not_fwa");
  const identity = { guildId, clanTag, warId, startTime, opponentTag };

  if (await deps.hasExplicitUncheck(identity)) return notEligible("explicit_uncheck");
  if (await deps.hasUnresolvedBaseIssues({ guildId, clanTag })) return notEligible("unresolved_base_issues");

  const currentRoster = toRosterMap(await deps.loadCurrentRoster({ clanTag, warId, startTime, opponentTag }));
  if (!currentRoster) return notEligible("current_roster_unavailable");

  const history = (
    await deps.loadHistory({ clanTag, before: startTime, limit: FWA_BASES_CARRYOVER_MAX_LOOKBACK_WARS })
  ).slice().reverse(); // oldest -> newest
  if (history.length === 0) return notEligible("no_previous_war");

  type Chain = { tags: Set<string>; originWarId: number; carried: number };
  let chain: Chain | null = null;
  let previous: HistoryWar | null = null;
  for (const hist of history) {
    // Continuity: a missing or stale link breaks the chain instead of silently skipping a war.
    if (previous) {
      const prevEnd = validDate(previous.warEndTime);
      if (!prevEnd || prevEnd.getTime() > hist.warStartTime.getTime() ||
          hist.warStartTime.getTime() - prevEnd.getTime() > FWA_BASES_CARRYOVER_MAX_GAP_MS) {
        chain = null;
      }
    }
    previous = hist;
    const type = String(hist.matchType ?? "").toUpperCase();
    const histIdentity = {
      guildId,
      clanTag,
      warId: hist.warId,
      startTime: hist.warStartTime,
      opponentTag: normalizeClanTag(String(hist.opponentTag ?? "")),
    };
    if (type === "FWA") {
      if (!histIdentity.opponentTag || (await deps.hasExplicitUncheck(histIdentity))) {
        chain = null;
        continue;
      }
      const roster = toRosterMap(await deps.loadPreviousRoster({ guildId, clanTag, war: hist }));
      if (!roster) {
        chain = null;
        continue;
      }
      const tags = new Set(roster.keys());
      if (await deps.hasFreshConfirmation(histIdentity)) {
        chain = { tags, originWarId: hist.warId, carried: 0 };
      } else if (chain && [...tags].every((tag) => chain!.tags.has(tag))) {
        // Same or reduced roster: still covered by the anchoring confirmation.
        chain = { tags, originWarId: chain.originWarId, carried: chain.carried + 1 };
      } else {
        // Unconfirmed FWA war with incoming players (or no prior eligibility): never skip over it.
        chain = null;
      }
    } else if (type === "BL" || type === "MM") {
      // Non-FWA wars only bridge the chain when their own roster evidence is reliable.
      if (!chain || !toRosterMap(await deps.loadPreviousRoster({ guildId, clanTag, war: hist }))) chain = null;
    } else {
      chain = null; // unknown match type => unproven continuity
    }
  }
  if (!chain || !previous) return notEligible("no_eligible_previous_confirmation");

  const lastEnd = validDate(previous.warEndTime);
  if (!lastEnd || lastEnd.getTime() > startTime.getTime() ||
      startTime.getTime() - lastEnd.getTime() > FWA_BASES_CARRYOVER_MAX_GAP_MS) {
    return notEligible("previous_war_not_contiguous");
  }

  const incoming: FwaBasesCarryoverIncomingPlayer[] = [];
  for (const [tag, member] of currentRoster) {
    if (chain.tags.has(tag)) continue;
    if (member.position === null) return notEligible("incoming_player_position_unknown");
    incoming.push({ playerTag: tag, position: member.position, playerName: member.playerName || tag });
  }
  if (incoming.length === 0) {
    return { status: "carried_forward", originWarId: chain.originWarId, carriedWarCount: chain.carried + 1 };
  }
  incoming.sort((a, b) => a.position - b.position || a.playerTag.localeCompare(b.playerTag));
  return { status: "delta_required", originWarId: chain.originWarId, incoming };
}

const MAX_RENDERED_INCOMING = 12;

/** Purpose: compact checklist suffix naming the exact incoming players to review. */
export function formatFwaBasesCarryoverDeltaSuffix(incoming: readonly FwaBasesCarryoverIncomingPlayer[]): string {
  const shown = incoming.slice(0, MAX_RENDERED_INCOMING).map((p) => `#${p.position} ${p.playerName}`);
  const extra = incoming.length - shown.length;
  return `Check new: ${shown.join(", ")}${extra > 0 ? ` +${extra} more` : ""}`;
}
