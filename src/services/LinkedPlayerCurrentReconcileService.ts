import { prisma } from "../prisma";
import { dozzleLog } from "../helper/dozzleLogger";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import {
  isAuthoritativeLivePlayerCurrentSource,
  playerCurrentService,
  type PlayerCurrentLike,
} from "./PlayerCurrentService";
import {
  LINKED_PLAYER_RETRY_BASE_DELAY_MS,
  LINKED_PLAYER_RETRY_MAX_DELAY_MS,
  nextPlayerRetryState,
  type PlayerRetryState,
} from "./PlayerRetryBackoff";

/** Routine outside/clanless maintenance runs at roughly twice the default 30-minute observe cadence. */
export const DEFAULT_LINKED_PLAYER_RECONCILE_FRESHNESS_MS = 60 * 60 * 1000;
export const DEFAULT_LINKED_PLAYER_RECONCILE_BATCH_SIZE = 100;
export { LINKED_PLAYER_RETRY_BASE_DELAY_MS, LINKED_PLAYER_RETRY_MAX_DELAY_MS };
/** Batch share reserved for due retries while never-failed candidates are also waiting. */
export const LINKED_PLAYER_RETRY_BATCH_SHARE = 0.2;

export type LinkedPlayerObservedTrackedClan = {
  clanTag: string;
  memberTags: string[];
};

export type LinkedPlayerCurrentReconcileInput = {
  configuredTrackedClanTags: string[];
  successfullyObservedTrackedClanTags: string[];
  observedTrackedClans: LinkedPlayerObservedTrackedClan[];
  failedTrackedClanTags: string[];
  cocService: Pick<{ getPlayerRaw: (tag: string) => Promise<unknown> }, "getPlayerRaw"> | null;
  now?: Date;
  freshnessMs?: number;
  batchSize?: number;
};

export type LinkedPlayerCurrentReconcileResult = {
  linkedPlayersConsidered: number;
  alreadyObservedTrackedPlayersSkipped: number;
  departureCandidates: number;
  staleOutsideOrClanlessCandidates: number;
  refreshAttempted: number;
  refreshSucceeded: number;
  refreshFailed: number;
  /** Requests for tags the API does not know. They back off like failures but are not failures. */
  refreshNotFound?: number;
  /** Selected tags the CoC queue skipped before any request was sent. */
  refreshDeferred: number;
  deferredByBatchBound: number;
  deferredByRetryBackoff: number;
  unknownMembershipCandidates: number;
  failedTrackedClanTags: string[];
};

type Candidate = {
  playerTag: string;
  priority: 0 | 1 | 2;
  lastFetchedAtMs: number;
};

/**
 * Purpose: keep repeatedly failing tags from monopolizing the batch. Due retries get a bounded
 * share; either group may use capacity the other leaves idle.
 */
function selectBatch(
  candidates: Candidate[],
  retryStateByTag: ReadonlyMap<string, PlayerRetryState>,
  batchSize: number,
): Candidate[] {
  const fresh = candidates
    .filter((candidate) => !retryStateByTag.has(candidate.playerTag))
    .sort(compareCandidates);
  const retryDueAt = (candidate: Candidate) =>
    retryStateByTag.get(candidate.playerTag)?.nextEligibleAtMs ?? 0;
  const retries = candidates
    .filter((candidate) => retryStateByTag.has(candidate.playerTag))
    .sort((left, right) => retryDueAt(left) - retryDueAt(right) || compareCandidates(left, right));
  const reservedRetries = Math.min(
    retries.length,
    Math.floor(batchSize * LINKED_PLAYER_RETRY_BATCH_SHARE),
  );
  const selectedFresh = fresh.slice(0, batchSize - reservedRetries);
  return [...selectedFresh, ...retries.slice(0, batchSize - selectedFresh.length)];
}

function normalizePositiveDuration(input: unknown, fallback: number): number {
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isStale(record: PlayerCurrentLike | null, now: Date, freshnessMs: number): boolean {
  if (!record?.lastFetchedAt) return true;
  return now.getTime() - record.lastFetchedAt.getTime() >= freshnessMs;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  if (left.priority !== right.priority) return left.priority - right.priority;
  if (left.priority === 2 && left.lastFetchedAtMs !== right.lastFetchedAtMs) {
    return left.lastFetchedAtMs - right.lastFetchedAtMs;
  }
  return left.playerTag.localeCompare(right.playerTag, undefined, { sensitivity: "base" });
}

function emptyResult(failedTrackedClanTags: string[] = []): LinkedPlayerCurrentReconcileResult {
  return {
    linkedPlayersConsidered: 0,
    alreadyObservedTrackedPlayersSkipped: 0,
    departureCandidates: 0,
    staleOutsideOrClanlessCandidates: 0,
    refreshAttempted: 0,
    refreshSucceeded: 0,
    refreshFailed: 0,
    refreshDeferred: 0,
    deferredByBatchBound: 0,
    deferredByRetryBackoff: 0,
    unknownMembershipCandidates: 0,
    failedTrackedClanTags,
  };
}

function logResult(result: LinkedPlayerCurrentReconcileResult): void {
  dozzleLog.info(
    `[activity-observe] event=linked_player_current_reconcile linked_players_considered=${result.linkedPlayersConsidered} already_observed_tracked_players_skipped=${result.alreadyObservedTrackedPlayersSkipped} departure_candidates=${result.departureCandidates} unknown_membership_candidates=${result.unknownMembershipCandidates} stale_outside_or_clanless_candidates=${result.staleOutsideOrClanlessCandidates} refresh_attempted=${result.refreshAttempted} refresh_succeeded=${result.refreshSucceeded} refresh_failed=${result.refreshFailed} refresh_not_found=${result.refreshNotFound ?? 0} refresh_deferred=${result.refreshDeferred} deferred_by_batch_bound=${result.deferredByBatchBound} deferred_by_retry_backoff=${result.deferredByRetryBackoff} failed_tracked_clan_tags=${result.failedTrackedClanTags.join(",") || "none"}`,
  );
}

/** Purpose: reconcile linked PlayerCurrent rows after the activity cycle has observed tracked rosters. */
export class LinkedPlayerCurrentReconcileService {
  /** Process-local pacing only: it records no observation and resets on restart. */
  private readonly retryStateByTag = new Map<string, PlayerRetryState>();

  async reconcile(
    input: LinkedPlayerCurrentReconcileInput,
  ): Promise<LinkedPlayerCurrentReconcileResult> {
    const configuredTrackedClanTags = new Set(
      input.configuredTrackedClanTags.map((tag) => normalizeClanTag(tag)).filter(Boolean),
    );
    const successfullyObservedTrackedClanTags = new Set(
      input.successfullyObservedTrackedClanTags
        .map((tag) => normalizeClanTag(tag))
        .filter((tag) => configuredTrackedClanTags.has(tag)),
    );
    const failedTrackedClanTags = [
      ...new Set(input.failedTrackedClanTags.map((tag) => normalizeClanTag(tag)).filter(Boolean)),
    ].sort();

    const linkedRows = await prisma.playerLink.findMany({
      where: { discordUserId: { not: null } },
      select: { playerTag: true, discordUserId: true },
    });
    const linkedTags = [
      ...new Set(
        linkedRows
          .filter((row) => String(row.discordUserId ?? "").trim().length > 0)
          .map((row) => normalizePlayerTag(row.playerTag))
          .filter(Boolean),
      ),
    ];
    if (linkedTags.length === 0) {
      const result = emptyResult(failedTrackedClanTags);
      logResult(result);
      return result;
    }

    const playerCurrentByTag = await playerCurrentService.listPlayerCurrentByTags(linkedTags);
    const observedMemberTags = new Set<string>();
    const observedMemberTagsByClanTag = new Map<string, Set<string>>();
    for (const observed of input.observedTrackedClans) {
      const clanTag = normalizeClanTag(observed.clanTag);
      if (!clanTag || !successfullyObservedTrackedClanTags.has(clanTag)) continue;
      const memberTags = observedMemberTagsByClanTag.get(clanTag) ?? new Set<string>();
      for (const tag of observed.memberTags) {
        const playerTag = normalizePlayerTag(tag);
        if (!playerTag) continue;
        memberTags.add(playerTag);
        observedMemberTags.add(playerTag);
      }
      observedMemberTagsByClanTag.set(clanTag, memberTags);
    }

    const now = input.now ?? new Date();
    const freshnessMs = normalizePositiveDuration(
      input.freshnessMs,
      DEFAULT_LINKED_PLAYER_RECONCILE_FRESHNESS_MS,
    );
    const batchSize = normalizePositiveDuration(
      input.batchSize,
      DEFAULT_LINKED_PLAYER_RECONCILE_BATCH_SIZE,
    );
    const candidates: Candidate[] = [];
    let alreadyObservedTrackedPlayersSkipped = 0;
    let departureCandidates = 0;
    let staleOutsideOrClanlessCandidates = 0;
    let unknownMembershipCandidates = 0;

    for (const playerTag of linkedTags) {
      if (observedMemberTags.has(playerTag)) {
        alreadyObservedTrackedPlayersSkipped += 1;
        continue;
      }

      const current = playerCurrentByTag.get(playerTag) ?? null;
      const currentClanTag = normalizeClanTag(current?.currentClanTag ?? "");
      if (current && currentClanTag && successfullyObservedTrackedClanTags.has(currentClanTag)) {
        const observedMembers = observedMemberTagsByClanTag.get(currentClanTag) ?? new Set<string>();
        if (!observedMembers.has(playerTag)) {
          candidates.push({
            playerTag,
            priority: 0,
            lastFetchedAtMs: current.lastFetchedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
          });
          departureCandidates += 1;
          continue;
        }
      }

      const isMissingPlayerCurrent = !current;
      const isUnknownMembership = Boolean(
        current &&
        !currentClanTag &&
        !isAuthoritativeLivePlayerCurrentSource(current.lastSource),
      );
      const isOutsideTrackedClans = Boolean(
        current && currentClanTag && !configuredTrackedClanTags.has(currentClanTag),
      );
      const isConfirmedClanlessCandidate = Boolean(
        current &&
        !currentClanTag &&
        isAuthoritativeLivePlayerCurrentSource(current.lastSource),
      );
      if (
        (isMissingPlayerCurrent || isUnknownMembership || isOutsideTrackedClans || isConfirmedClanlessCandidate) &&
        isStale(current, now, freshnessMs)
      ) {
        candidates.push({
          playerTag,
          priority: isMissingPlayerCurrent || isUnknownMembership ? 1 : 2,
          lastFetchedAtMs: current?.lastFetchedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
        });
        if (isUnknownMembership) {
          unknownMembershipCandidates += 1;
        } else if (current) {
          staleOutsideOrClanlessCandidates += 1;
        }
      }
    }

    const linkedTagSet = new Set(linkedTags);
    for (const playerTag of this.retryStateByTag.keys()) {
      // Drop unlinked tags, and tags the roster observation has since seen.
      if (!linkedTagSet.has(playerTag) || observedMemberTags.has(playerTag)) {
        this.retryStateByTag.delete(playerTag);
      }
    }
    const eligibleCandidates = candidates.filter(
      (candidate) =>
        (this.retryStateByTag.get(candidate.playerTag)?.nextEligibleAtMs ?? 0) <= now.getTime(),
    );
    const deferredByRetryBackoff = candidates.length - eligibleCandidates.length;
    const selectedCandidates = selectBatch(eligibleCandidates, this.retryStateByTag, batchSize);
    const deferredByBatchBound = eligibleCandidates.length - selectedCandidates.length;
    let refreshSucceeded = 0;
    let refreshFailed = 0;
    let refreshDeferred = 0;
    let refreshNotFound = 0;
    if (selectedCandidates.length > 0) {
      const refresh = await playerCurrentService.refreshCurrentPlayersFromLiveTags({
        playerTags: selectedCandidates.map((candidate) => candidate.playerTag),
        cocService: input.cocService,
        concurrency: 4,
        source: "live_refresh",
      });
      const deferredTags = new Set(refresh.deferredPlayerTags);
      const failedTags = new Set(refresh.failedPlayerTags.filter((tag) => !deferredTags.has(tag)));
      refreshSucceeded = refresh.successCount;
      refreshNotFound = refresh.notFoundPlayerTags?.length ?? 0;
      refreshFailed = failedTags.size - refreshNotFound;
      refreshDeferred = deferredTags.size;
      for (const { playerTag } of selectedCandidates) {
        if (deferredTags.has(playerTag)) continue;
        if (!failedTags.has(playerTag)) {
          this.retryStateByTag.delete(playerTag);
          continue;
        }
        this.retryStateByTag.set(
          playerTag,
          nextPlayerRetryState(this.retryStateByTag.get(playerTag), now.getTime()),
        );
      }
    }

    const result: LinkedPlayerCurrentReconcileResult = {
      linkedPlayersConsidered: linkedTags.length,
      alreadyObservedTrackedPlayersSkipped,
      departureCandidates,
      staleOutsideOrClanlessCandidates,
      refreshAttempted: selectedCandidates.length,
      refreshSucceeded,
      refreshFailed,
      ...(refreshNotFound > 0 ? { refreshNotFound } : {}),
      refreshDeferred,
      deferredByBatchBound,
      deferredByRetryBackoff,
      unknownMembershipCandidates,
      failedTrackedClanTags,
    };
    logResult(result);
    return result;
  }
}

export const linkedPlayerCurrentReconcileService = new LinkedPlayerCurrentReconcileService();
