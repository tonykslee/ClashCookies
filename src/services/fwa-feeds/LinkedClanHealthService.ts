/**
 * Clan health for FWA clans that servers link and Dusk does not track: their war log, and similar lineups from the
 * war rosters the FWA list sweep already stores. For the owner console only; nothing treats these clans as tracked.
 */
import { scoreFwaWarLineupSimilarity } from "../../helper/fwaLineupSimilarity";
import { formatError } from "../../helper/formatError";
import { prisma } from "../../prisma";
import { CompoOperationalReferenceService, type CompoOperationalReference } from "../CompoOperationalReferenceService";
import { collectionGuildIds } from "../GuildCollectionAccess";
import { heldClans, type HeldClan } from "../GuildClanHold";
import { isActivePollingMode } from "../PollingModeService";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { mapWithConcurrency } from "./concurrency";
import { FwaClanWarsSyncService } from "./FwaClanWarsSyncService";

export const LINKED_CLAN_LIMIT = 100;
/** At one tick per 15 minutes, twice what 100 clans read every 12 hours need. */
export const LINKED_SYNCS_PER_TICK = 5;
const SYNC_CONCURRENCY = 2;
const SYNC_INTERVAL_MS = 12 * 60 * 60_000;
const LINEUPS_PER_TICK = 20;
const LINEUP_INTERVAL_MS = 24 * 60 * 60_000;
const ROSTER_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const REFERENCE_BUDGET_MS = 30_000;
const REFERENCE_RETRY_MS = 60 * 60_000;

type Deps = {
  db?: Pick<typeof prisma, "guildClan" | "trackedClan" | "fwaClanCatalog" | "fwaFeedSyncState" | "fwaWarMemberCurrent" | "linkedClanHealth">;
  syncClanWars?: (clanTag: string, now: Date) => Promise<unknown>;
  loadReference?: (now: Date, signal: AbortSignal) => Promise<CompoOperationalReference>;
  guildIds?: () => Promise<string[] | null>;
  heldClans?: () => Promise<HeldClan>;
  isActive?: () => boolean;
};

export class LinkedClanHealthService {
  private readonly deps: Required<Deps>;
  private referenceLoading = false;
  private referenceRetryAt = 0;

  constructor(deps: Deps = {}) {
    const warsSync = new FwaClanWarsSyncService();
    this.deps = {
      db: prisma,
      // No minimum interval is passed: it would also hold back a `/clan-health` refresh for 12 hours.
      syncClanWars: (clanTag, now) => warsSync.syncClan(clanTag, { now }),
      loadReference: (now, signal) => new CompoOperationalReferenceService({ now: () => now, signal }).load(),
      guildIds: collectionGuildIds,
      heldClans,
      isActive: () => isActivePollingMode(process.env),
      ...deps,
    };
  }

  /** Purpose: one bounded tick. The caller prevents overlap. */
  async run(now: Date = new Date()): Promise<void> {
    if (!this.deps.isActive()) return;
    const tags = await this.eligibleClans();
    if (!tags.length) return;
    const reads = await this.syncWarLogs(tags, now);
    const lineups = await this.computeLineups(tags, now);
    if (reads.tried || lineups) {
      console.info(`[fwa-feed] job=linked_clan_health eligible=${tags.length} war_logs=${reads.tried} failed=${reads.failed} lineups=${lineups}`);
    }
  }

  /** Clans a turned-on server runs and Dusk may collect for, in a stable order. */
  private async eligibleClans(): Promise<string[]> {
    const guildIds = await this.deps.guildIds();
    if (!guildIds?.length) return [];
    const { db } = this.deps;
    const listed = await db.guildClan.findMany({
      where: { guildId: { in: guildIds }, type: "FWA" },
      select: { guildId: true, clanTag: true },
    });
    const isHeld = await this.deps.heldClans();
    const running = [...new Set(listed.filter((row) => !isHeld(row.guildId, row.clanTag)).map((row) => row.clanTag))];
    const [catalog, tracked] = await Promise.all([
      db.fwaClanCatalog.findMany({ where: { clanTag: { in: running } }, select: { clanTag: true } }),
      db.trackedClan.findMany({ where: { tag: { in: running } }, select: { tag: true } }),
    ]);
    const onList = new Set(catalog.map((row) => row.clanTag));
    const own = new Set(tracked.map((row) => row.tag));
    return running.filter((tag) => onList.has(tag) && !own.has(tag)).sort().slice(0, LINKED_CLAN_LIMIT);
  }

  /** Oldest attempt first. A failed read records its attempt too, so it waits its turn like any other. */
  private async syncWarLogs(tags: string[], now: Date): Promise<{ tried: number; failed: number }> {
    const { db } = this.deps;
    const states = await db.fwaFeedSyncState.findMany({
      where: { feedType: "CLAN_WARS", scopeType: "CLAN_TAG", scopeKey: { in: tags } },
      select: { scopeKey: true, lastAttemptAt: true },
    });
    const triedAt = new Map(states.map((row) => [row.scopeKey, row.lastAttemptAt?.getTime() ?? 0]));
    const due = tags
      .filter((tag) => now.getTime() - (triedAt.get(tag) ?? 0) >= SYNC_INTERVAL_MS)
      .sort((left, right) => (triedAt.get(left) ?? 0) - (triedAt.get(right) ?? 0))
      .slice(0, LINKED_SYNCS_PER_TICK);
    let failed = 0;
    await mapWithConcurrency(due, SYNC_CONCURRENCY, async (clanTag) => {
      if (runtimeLifecycle.isShuttingDown()) return;
      try {
        // Marked before the first read, so these rows are never taken for anyone else's evidence.
        if (!triedAt.has(clanTag)) {
          await db.linkedClanHealth.upsert({
            where: { clanTag },
            create: { clanTag, warLogConsoleOnly: true },
            update: { warLogConsoleOnly: true },
          });
        }
        await this.deps.syncClanWars(clanTag, now);
      } catch (error) {
        failed += 1;
        console.warn(`[fwa-feed] job=linked_clan_health event=war_log_failed clan=${clanTag} error=${formatError(error)}`);
      }
    });
    return { tried: due.length, failed };
  }

  /** Daily per clan, or when its roster is newer. A roster that can no longer be compared clears the old figure. */
  private async computeLineups(tags: string[], now: Date): Promise<number> {
    if (now.getTime() < this.referenceRetryAt) return 0;
    const { db } = this.deps;
    const [stored, members] = await Promise.all([
      db.linkedClanHealth.findMany({
        where: { clanTag: { in: tags } },
        select: { clanTag: true, rosterSyncedAt: true, computedAt: true },
      }),
      db.fwaWarMemberCurrent.findMany({
        where: { clanTag: { in: tags } },
        select: { clanTag: true, playerTag: true, weight: true, sourceSyncedAt: true },
      }),
    ]);
    const rosters = new Map<string, { syncedAt: Date; members: Array<{ playerTag: string; weight: number | null }> }>();
    for (const row of members) {
      const roster = rosters.get(row.clanTag) ?? { syncedAt: row.sourceSyncedAt, members: [] };
      if (row.sourceSyncedAt > roster.syncedAt) roster.syncedAt = row.sourceSyncedAt;
      roster.members.push({ playerTag: row.playerTag, weight: row.weight && row.weight > 0 ? row.weight : null });
      rosters.set(row.clanTag, roster);
    }
    const storedOf = new Map(stored.map((row) => [row.clanTag, row]));
    const computed = (tag: string) => storedOf.get(tag)?.computedAt?.getTime() ?? 0;
    const due = [...rosters]
      .filter(([tag, roster]) => {
        if (now.getTime() - roster.syncedAt.getTime() > ROSTER_MAX_AGE_MS) return false;
        const seen = storedOf.get(tag)?.rosterSyncedAt;
        return now.getTime() - computed(tag) >= LINEUP_INTERVAL_MS || !seen || roster.syncedAt > seen;
      })
      .sort(([left], [right]) => computed(left) - computed(right) || left.localeCompare(right))
      .slice(0, LINEUPS_PER_TICK);
    if (!due.length) return 0;

    const reference = await this.reference(now);
    if (reference?.status !== "ELIGIBLE") {
      this.referenceRetryAt = now.getTime() + REFERENCE_RETRY_MS;
      return 0;
    }
    let written = 0;
    for (const [clanTag, roster] of due) {
      if (runtimeLifecycle.isShuttingDown()) break;
      try {
        const score = scoreFwaWarLineupSimilarity(clanTag, roster.members, reference.population, now);
        const data = {
          lineupCapture: score && JSON.stringify({ fwaLineupSimilarity: score }),
          rosterSyncedAt: roster.syncedAt,
          computedAt: now,
        };
        await db.linkedClanHealth.upsert({ where: { clanTag }, create: { clanTag, ...data }, update: data });
        written += 1;
      } catch (error) {
        console.warn(`[fwa-feed] job=linked_clan_health event=lineup_failed clan=${clanTag} error=${formatError(error)}`);
      }
    }
    return written;
  }

  /** One load per tick, bounded and aborted like the sync capture's. A read still pending is never overlapped. */
  private async reference(now: Date): Promise<CompoOperationalReference | null> {
    if (this.referenceLoading) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REFERENCE_BUDGET_MS);
    try {
      this.referenceLoading = true;
      const loading = Promise.resolve()
        .then(() => this.deps.loadReference(now, controller.signal))
        .finally(() => { this.referenceLoading = false; });
      return await Promise.race([
        loading,
        new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null), { once: true })),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }
}
