import { prisma } from "../../prisma";
import { formatError } from "../../helper/formatError";
import { normalizeClanTag, normalizePlayerTag } from "../PlayerLinkService";
import type { FwaMatchChecklistBasesCompletionMetadata } from "../TrackedMessageService";
import {
  clanTagQueryVariants,
  loadFwaBasesCurrentRosterEvidence,
  type FwaBasesCurrentRosterEvidence,
  type FwaBasesRosterMember,
} from "./FwaBasesRosterEvidence";

/**
 * Purpose: the single eligibility decision for FWA Bases checks (checklist rendering/refresh, reminder
 * candidate selection and scheduler pre-delivery rechecks all call it).
 *
 * State ownership (nothing here is persisted):
 * - confirmations and unchecks: existing `bases_completion` TrackedMessage rows (the completion owner), which
 *   also carry the roster the human actually reviewed (`reviewedRosterTags`);
 * - historical rosters: ClanWarParticipation (canonical), gated by the existing archive-completeness check;
 * - current roster: DB-first FwaTrackedClanWarRosterCurrent, identity/freshness/completeness validated;
 * - war order, match type and sync continuity: ClanWarHistory.syncNumber vs CurrentWar sync number;
 * - game-war identity of historical wars: ClanPointsSync (never the internal ClanWarHistory.warId).
 */

export const FWA_BASES_CARRIED_FORWARD_LABEL = "Base check not required (carried forward)";

export type FwaBasesIncomingPlayer = {
  playerTag: string;
  position: number;
  playerName: string;
};

export type FwaBasesCheckDecision =
  | { status: "confirmed"; rosterDigest: string | null }
  | {
      status: "carried_forward";
      /** War whose fresh human confirmation anchors the chain. */
      originWarId: number;
      /** Consecutive FWA wars carried since the anchor, including this one. */
      carriedWarCount: number;
      rosterDigest: string;
    }
  | {
      status: "delta_required";
      incoming: FwaBasesIncomingPlayer[];
      rosterDigest: string;
      basis: "reviewed_confirmation" | "carried_baseline";
    }
  | { status: "not_eligible"; reason: string; rosterDigest: string | null }
  | { status: "evidence_error"; reason: string };

export type FwaBasesCheckWar = {
  guildId: string;
  clanTag: string;
  warId: string | number | null;
  opponentTag: string | null;
  prepStartTime?: Date | null;
  startTime: Date | null;
  matchType: string | null;
};

export type FwaBasesCompletionLike = { metadata: FwaMatchChecklistBasesCompletionMetadata } | null;

type CompletionRow = {
  messageId: string;
  status: string;
  metadata: FwaMatchChecklistBasesCompletionMetadata;
};

type HistoryWar = {
  warId: number;
  syncNumber: number | null;
  matchType: string | null;
  warStartTime: Date;
  warEndTime: Date | null;
  prepStartTime: Date | null;
  opponentTag: string | null;
};

type GameWarId = { startMs: number; opponentTag: string; warId: string };

export type FwaBasesCheckDeps = {
  loadCurrentRoster(input: {
    guildId: string;
    clanTag: string;
    warId: number;
    startTime: Date;
    opponentTag: string;
  }): Promise<FwaBasesCurrentRosterEvidence | null>;
  listCompletionRows(input: { guildId: string; clanTag: string }): Promise<CompletionRow[]>;
  loadHistorySince(input: { clanTag: string; from: Date; before: Date }): Promise<HistoryWar[]>;
  loadGameWarIds(input: { guildId: string; clanTag: string; from: Date; before: Date }): Promise<GameWarId[]>;
  loadPreviousRoster(input: { guildId: string; clanTag: string; war: HistoryWar }): Promise<FwaBasesRosterMember[] | null>;
  hasUnresolvedBaseIssues(input: { guildId: string; clanTag: string; since: Date }): Promise<boolean>;
};

function positiveInt(value: unknown): number | null {
  const parsed = Number(String(value ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function validDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

function toRosterMap(members: readonly FwaBasesRosterMember[] | null): Map<string, FwaBasesRosterMember> | null {
  if (!members || members.length === 0) return null;
  const map = new Map<string, FwaBasesRosterMember>();
  for (const member of members) {
    const tag = normalizePlayerTag(member.playerTag);
    if (!tag || map.has(tag)) return null;
    map.set(tag, { ...member, playerTag: tag });
  }
  return map;
}

let historyServicePromise: Promise<{ isWarEndArchiveComplete: (input: any) => Promise<boolean> }> | null = null;
/** Purpose: lazily reuse the canonical archive-completeness validator without a static import cycle. */
async function getArchiveValidator() {
  historyServicePromise ??= import("../war-events/history").then(
    ({ WarEventHistoryService }) => new WarEventHistoryService({} as never),
  );
  return historyServicePromise;
}

const defaultDeps: FwaBasesCheckDeps = {
  loadCurrentRoster: loadFwaBasesCurrentRosterEvidence,
  async listCompletionRows({ guildId, clanTag }) {
    const { trackedMessageService } = await import("../TrackedMessageService");
    return trackedMessageService.listFwaMatchChecklistBasesCompletionRowsForClan({ guildId, clanTag });
  },
  async loadHistorySince({ clanTag, from, before }) {
    const rows = await prisma.clanWarHistory.findMany({
      where: { clanTag: { in: clanTagQueryVariants(clanTag) }, warStartTime: { gte: from, lt: before } },
      orderBy: { warStartTime: "asc" },
      select: {
        warId: true,
        syncNumber: true,
        matchType: true,
        warStartTime: true,
        warEndTime: true,
        prepStartTime: true,
        opponentTag: true,
      },
    });
    return rows.map((row) => ({ ...row, matchType: row.matchType ?? null }));
  },
  async loadGameWarIds({ guildId, clanTag, from, before }) {
    const rows = await prisma.clanPointsSync.findMany({
      where: { guildId, clanTag: { in: clanTagQueryVariants(clanTag) }, warStartTime: { gte: from, lt: before } },
      select: { warId: true, warStartTime: true, opponentTag: true },
    });
    return rows.flatMap((row) =>
      row.warId ? [{ startMs: row.warStartTime.getTime(), opponentTag: normalizeClanTag(row.opponentTag), warId: String(row.warId) }] : [],
    );
  },
  async loadPreviousRoster({ guildId, clanTag, war }) {
    const validator = await getArchiveValidator();
    const complete = await validator.isWarEndArchiveComplete({
      guildId,
      clanTag,
      opponentTag: war.opponentTag,
      warStartTime: war.warStartTime,
      warId: war.warId,
    });
    if (!complete) return null;
    const rows = await prisma.clanWarParticipation.findMany({
      where: { guildId, warId: String(war.warId), clanTag: { in: clanTagQueryVariants(clanTag) } },
      select: { playerTag: true, playerName: true, playerPosition: true, warStartTime: true },
    });
    if (rows.length === 0 || rows.some((row) => row.warStartTime.getTime() !== war.warStartTime.getTime())) return null;
    return rows.map((row) => ({
      playerTag: row.playerTag,
      playerName: row.playerName ?? row.playerTag,
      position: row.playerPosition ?? null,
    }));
  },
  async hasUnresolvedBaseIssues(input) {
    const { trackedMessageService } = await import("../TrackedMessageService");
    return trackedMessageService.hasUnresolvedFwaBaseSwapIssuesForClan(input);
  },
};

const notEligible = (reason: string, rosterDigest: string | null = null): FwaBasesCheckDecision => ({
  status: "not_eligible",
  reason,
  rosterDigest,
});

/**
 * Purpose: decide whether a war's Bases check is confirmed, carried forward, needs only a roster-delta review,
 * or falls back to a full check. Read failures are reported distinctly so delivery can fail closed.
 */
export async function resolveFwaBasesCheckDecision(
  war: FwaBasesCheckWar,
  completion: FwaBasesCompletionLike,
  overrides?: Partial<FwaBasesCheckDeps>,
): Promise<FwaBasesCheckDecision> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    return await resolveDecision(war, completion, deps);
  } catch (err) {
    console.warn(
      `[fwa bases-check] decision_failed guild=${war.guildId} clan=${war.clanTag} error=${formatError(err)}`,
    );
    return { status: "evidence_error", reason: "evidence_read_failed" };
  }
}

/** Purpose: shared rule for matching a persisted completion row to a historical war by exact canonical identity. */
export function matchesHistoricalCompletion(
  metadata: FwaMatchChecklistBasesCompletionMetadata,
  identity: { clanTag: string; startTime: Date; opponentTag: string; gameWarIds: readonly string[] },
): boolean {
  if (normalizeClanTag(metadata.clanTag) !== identity.clanTag) return false;
  if (!metadata.warStartTimeIso || new Date(metadata.warStartTimeIso).getTime() !== identity.startTime.getTime()) return false;
  if (normalizeClanTag(metadata.opponentTag ?? "") !== identity.opponentTag) return false;
  // Persisted game-war id (when present) must agree with canonical correlation; never compare to the internal id.
  if (metadata.warId && identity.gameWarIds.length > 0 && !identity.gameWarIds.includes(String(metadata.warId))) return false;
  return true;
}

type WarCompletionState =
  | { state: "confirmed"; reviewed: Set<string> | null }
  | { state: "unchecked" }
  | { state: "none" };

function completionStateForWar(
  rows: readonly CompletionRow[],
  identity: { clanTag: string; startTime: Date; opponentTag: string; gameWarIds: readonly string[] },
): WarCompletionState {
  const matching = rows.filter((row) => matchesHistoricalCompletion(row.metadata, identity));
  const active = matching.filter((row) => row.status === "ACTIVE" && row.metadata.checked);
  if (active.length > 0) {
    const reviewed = new Set<string>();
    let any = false;
    for (const row of active) {
      for (const tag of row.metadata.reviewedRosterTags ?? []) {
        reviewed.add(tag);
        any = true;
      }
    }
    return { state: "confirmed", reviewed: any ? reviewed : null };
  }
  if (matching.some((row) => row.status === "REPLACED" && !row.metadata.checked)) return { state: "unchecked" };
  return { state: "none" };
}

function incomingFrom(current: Map<string, FwaBasesRosterMember>, baseline: ReadonlySet<string>): FwaBasesIncomingPlayer[] | null {
  const incoming: FwaBasesIncomingPlayer[] = [];
  for (const [tag, member] of current) {
    if (baseline.has(tag)) continue;
    if (member.position === null) return null;
    incoming.push({ playerTag: tag, position: member.position, playerName: member.playerName || tag });
  }
  return incoming.sort((a, b) => a.position - b.position || a.playerTag.localeCompare(b.playerTag));
}

async function resolveDecision(
  war: FwaBasesCheckWar,
  completion: FwaBasesCompletionLike,
  deps: FwaBasesCheckDeps,
): Promise<FwaBasesCheckDecision> {
  const guildId = String(war.guildId ?? "").trim();
  const clanTag = normalizeClanTag(war.clanTag);
  const opponentTag = normalizeClanTag(String(war.opponentTag ?? ""));
  const warId = positiveInt(war.warId);
  const startTime = validDate(war.startTime);
  const isFwa = String(war.matchType ?? "").toUpperCase() === "FWA";
  const reviewed = completion?.metadata.reviewedRosterTags ?? [];
  // Legacy (pre-roster-binding) confirmations keep their own-war acknowledgement meaning without roster evidence.
  if (completion && reviewed.length === 0) return { status: "confirmed", rosterDigest: null };
  if (!guildId || !clanTag || !opponentTag || !warId || !startTime || !isFwa) {
    if (!completion) return notEligible("not_applicable");
    // Roster-bound completion on a non-FWA war keeps its meaning; an FWA war with unusable identity is unverified.
    return isFwa ? notEligible("roster_bound_identity_incomplete") : { status: "confirmed", rosterDigest: null };
  }
  const identity = { guildId, clanTag, warId, startTime, opponentTag };
  const evidence = await deps.loadCurrentRoster(identity);
  const digest = evidence?.digest ?? null;
  const current = toRosterMap(evidence?.members ?? null);

  // A fresh human confirmation covers exactly the roster that was reviewed; it is never "confirmed" without
  // valid current-roster evidence to compare against.
  if (completion) {
    if (!current) return notEligible("roster_bound_evidence_unavailable", digest);
    const incoming = incomingFrom(current, new Set(reviewed));
    if (incoming === null) return notEligible("incoming_player_position_unknown", digest);
    return incoming.length === 0
      ? { status: "confirmed", rosterDigest: digest }
      : { status: "delta_required", incoming, rosterDigest: digest!, basis: "reviewed_confirmation" };
  }
  if (!current || !digest) return notEligible("current_roster_unavailable");

  const rows = await deps.listCompletionRows({ guildId, clanTag });
  const currentState = completionStateForWar(rows, {
    clanTag,
    startTime,
    opponentTag,
    gameWarIds: [String(warId)],
  });
  if (currentState.state === "unchecked") return notEligible("explicit_uncheck", digest);

  // Anchor candidates: confirmed earlier wars whose reviewed roster is recorded, newest first.
  const anchorCandidates = rows
    .filter(
      (row) =>
        row.status === "ACTIVE" &&
        row.metadata.checked &&
        (row.metadata.reviewedRosterTags?.length ?? 0) > 0 &&
        row.metadata.warStartTimeIso &&
        new Date(row.metadata.warStartTimeIso).getTime() < startTime.getTime(),
    )
    .sort((a, b) => new Date(b.metadata.warStartTimeIso!).getTime() - new Date(a.metadata.warStartTimeIso!).getTime());
  // A confirmation recorded on a BL/MM war is not an FWA base check: it never anchors, and never hides the
  // earlier FWA confirmation. That BL/MM war is still validated as part of the chain below.
  let anchorRow: CompletionRow | null = null;
  let anchorStart = startTime;
  let history: HistoryWar[] = [];
  for (const candidate of anchorCandidates) {
    anchorRow = candidate;
    anchorStart = new Date(candidate.metadata.warStartTimeIso!);
    history = await deps.loadHistorySince({ clanTag, from: anchorStart, before: startTime });
    const type = String(history[0]?.matchType ?? "").toUpperCase();
    if (history[0]?.warStartTime.getTime() !== anchorStart.getTime() || (type !== "BL" && type !== "MM")) break;
    anchorRow = null;
  }
  if (!anchorRow) return notEligible("no_reviewed_confirmation", digest);

  const gameWarIds = await deps.loadGameWarIds({ guildId, clanTag, from: anchorStart, before: startTime });
  const gameIdsFor = (hist: HistoryWar): string[] =>
    gameWarIds
      .filter((entry) => entry.startMs === hist.warStartTime.getTime() && entry.opponentTag === normalizeClanTag(hist.opponentTag ?? ""))
      .map((entry) => entry.warId);

  const first = history[0];
  if (!first || first.warStartTime.getTime() !== anchorStart.getTime() || String(first.matchType ?? "").toUpperCase() !== "FWA") {
    return notEligible("anchor_war_not_in_history", digest);
  }
  if (
    !matchesHistoricalCompletion(anchorRow.metadata, {
      clanTag,
      startTime: first.warStartTime,
      opponentTag: normalizeClanTag(first.opponentTag ?? ""),
      gameWarIds: gameIdsFor(first),
    })
  ) {
    return notEligible("anchor_identity_mismatch", digest);
  }

  // The reviewed roster must cover the anchor war's canonical final roster, which is the next baseline
  // (members who left before the war ended no longer count as reviewed).
  const anchorFinal = toRosterMap(await deps.loadPreviousRoster({ guildId, clanTag, war: first }));
  if (!anchorFinal) return notEligible("anchor_final_roster_unavailable", digest);
  const anchorReviewed = new Set(anchorRow.metadata.reviewedRosterTags);
  if ([...anchorFinal.keys()].some((tag) => !anchorReviewed.has(tag))) {
    return notEligible("anchor_final_roster_not_reviewed", digest);
  }
  let baseline: Set<string> = new Set(anchorFinal.keys());
  let carried = 0;
  let previous: HistoryWar = first;
  const continuous = (from: HistoryWar, toSync: number | null, toStart: Date): boolean => {
    const end = validDate(from.warEndTime);
    return (
      from.syncNumber !== null &&
      toSync !== null &&
      toSync === from.syncNumber + 1 &&
      end !== null &&
      end.getTime() <= toStart.getTime()
    );
  };
  for (const hist of history.slice(1)) {
    if (!continuous(previous, hist.syncNumber, hist.warStartTime)) return notEligible("sync_continuity_unproven", digest);
    const type = String(hist.matchType ?? "").toUpperCase();
    const histOpponent = normalizeClanTag(hist.opponentTag ?? "");
    if (!histOpponent) return notEligible("history_identity_incomplete", digest);
    const completionState = completionStateForWar(rows, {
      clanTag,
      startTime: hist.warStartTime,
      opponentTag: histOpponent,
      gameWarIds: gameIdsFor(hist),
    });
    if (completionState.state === "unchecked") return notEligible("explicit_uncheck_in_chain", digest);
    const roster = toRosterMap(await deps.loadPreviousRoster({ guildId, clanTag, war: hist }));
    if (!roster) return notEligible("previous_roster_unavailable", digest);
    if (type === "FWA") {
      if (completionState.state === "confirmed" && completionState.reviewed) {
        // Confirmed war: its final roster must be covered by what was reviewed, and becomes the baseline.
        const reviewedTags = completionState.reviewed;
        if ([...roster.keys()].some((tag) => !reviewedTags.has(tag))) {
          return notEligible("confirmed_war_final_roster_not_reviewed", digest);
        }
        baseline = new Set(roster.keys());
        carried = 0;
      } else {
        const unseen = [...roster.keys()].filter((tag) => !baseline.has(tag));
        if (unseen.length > 0) return notEligible("unconfirmed_intervening_fwa_war", digest);
        baseline = new Set(roster.keys());
        carried += 1;
      }
    } else if (type !== "BL" && type !== "MM") {
      return notEligible("unknown_match_type_in_chain", digest);
    }
    previous = hist;
  }
  if (!continuous(previous, validNumber(evidence?.syncNumber), startTime)) return notEligible("sync_continuity_unproven", digest);

  const sinceBase = validDate(first.prepStartTime) ?? new Date(anchorStart.getTime() - 24 * 60 * 60 * 1000);
  if (await deps.hasUnresolvedBaseIssues({ guildId, clanTag, since: sinceBase })) {
    return notEligible("unresolved_base_issues", digest);
  }

  const incoming = incomingFrom(current, baseline);
  if (incoming === null) return notEligible("incoming_player_position_unknown", digest);
  if (incoming.length === 0) {
    return { status: "carried_forward", originWarId: warIdOrdinal(first), carriedWarCount: carried + 1, rosterDigest: digest };
  }
  return { status: "delta_required", incoming, rosterDigest: digest, basis: "carried_baseline" };
}

function validNumber(value: unknown): number | null {
  const n = Number(value);
  return value !== null && value !== undefined && Number.isInteger(n) ? n : null;
}

function warIdOrdinal(hist: HistoryWar): number {
  return hist.warId;
}

const INLINE_INCOMING_MAX_CHARS = 120;

/** Purpose: row suffix naming incoming players inline when short; otherwise a count pointing at the full list. */
export function formatFwaBasesIncomingSuffix(incoming: readonly FwaBasesIncomingPlayer[]): string {
  const names = incoming.map((p) => `#${p.position} ${escapeChecklistName(p.playerName)}`).join(", ");
  return names.length <= INLINE_INCOMING_MAX_CHARS
    ? `Check new: ${names}`
    : `Check ${incoming.length} new players (see New players)`;
}

/** Purpose: one full, untruncated detail line per incoming player. */
export function buildFwaBasesIncomingDetailLines(incoming: readonly FwaBasesIncomingPlayer[]): string[] {
  return incoming.map((p) => `#${p.position} ${escapeChecklistName(p.playerName)} (${p.playerTag})`);
}

function escapeChecklistName(name: string): string {
  return String(name ?? "").replace(/[\\*_~`|>@#<:]/g, (ch) => `\\${ch}`).trim();
}

const DISCORD_MESSAGE_LIMIT = 2000;

/** Purpose: pack detail lines into ephemeral-message-sized chunks without ever dropping a line. */
export function chunkFwaBasesIncomingLines(sections: Array<{ title: string; lines: string[] }>): string[] {
  const chunks: string[] = [];
  let buffer = "";
  const push = (line: string) => {
    const safe = line.length > DISCORD_MESSAGE_LIMIT ? line.slice(0, DISCORD_MESSAGE_LIMIT) : line;
    if (buffer && buffer.length + 1 + safe.length > DISCORD_MESSAGE_LIMIT) {
      chunks.push(buffer);
      buffer = "";
    }
    buffer = buffer ? `${buffer}\n${safe}` : safe;
  };
  for (const section of sections) {
    push(`**${section.title}**`);
    for (const line of section.lines) push(`- ${line}`);
  }
  if (buffer) chunks.push(buffer);
  return chunks;
}
