import type { PrismaClient } from "@prisma/client";
import type { CoCService } from "./CoCService";
import { PointsSyncService } from "./PointsSyncService";
import type { SyncCycleService } from "./SyncCycleService";
import { WarComplianceService } from "./WarComplianceService";
import type { WarPlanViolationService } from "./WarPlanViolationService";
import { WarEventHistoryService } from "./war-events/history";

// One-time, operator-run recovery of ended wars that are still held in WarAttacks (#2279).
// It reuses the normal archive transaction, never touches CurrentWar, and must not post anything.

const END_TIME_TOLERANCE_MS = 120_000;
const MAX_SYNC_TO_WAR_START_MS = 48 * 3_600_000;
// Clan-goal reconciliation considers histories that ended within the last 24 hours.
const MIN_AGE_MS = 25 * 3_600_000;

export type RecoveryWarLogEntry = {
  endTime: string;
  teamSize: number;
  result?: string | null;
  clan: { stars: number; destructionPercentage: number };
  opponent: { tag: string; stars: number; destructionPercentage: number };
};

export type RecoveryWar = {
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
  syncNumber: number;
  matchType: "FWA" | "BL" | "MM";
  expectedOutcome: "WIN" | "LOSE" | null;
  warLog: RecoveryWarLogEntry;
};

export type RecoveryInput = { guildId: string; wars: RecoveryWar[] };

export type RecoveryResult = {
  clanTag: string;
  warStartTime: string;
  syncNumber: number;
  status: "ready" | "recovered" | "already_recovered" | "blocked" | "failed" | "not_attempted";
  reasons: string[];
};

export type RecoveryHistory = Pick<
  WarEventHistoryService,
  "persistWarEndHistory" | "isWarEndArchiveComplete"
>;

export type RecoveryDb = Pick<
  PrismaClient,
  "clanWarHistory" | "warAttacks" | "currentWar" | "syncCycle"
>;

function normalizeTag(value: unknown): string {
  const bare = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
  return bare ? `#${bare}` : "";
}

/** Purpose: parse the official war log timestamp format, e.g. 20260101T120000.000Z. */
function parseWarLogTime(value: unknown): Date | null {
  const match = String(value ?? "").match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function formatWarLogTime(value: Date): string {
  return value.toISOString().replace(/[-:]/g, "");
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Purpose: reject incomplete or ambiguous operator input before any database access. */
export function parseRecoveryInput(raw: unknown): RecoveryInput {
  const root = raw as { guildId?: unknown; wars?: unknown } | null;
  const guildId = String(root?.guildId ?? "").trim();
  if (!guildId) throw new Error("Input requires guildId.");
  if (!Array.isArray(root?.wars) || root.wars.length === 0) {
    throw new Error("Input requires a non-empty wars array.");
  }
  const seen = new Set<string>();
  const wars = root.wars.map((value: any, index: number): RecoveryWar => {
    const fail = (reason: string): never => {
      throw new Error(`Invalid war at index ${index}: ${reason}`);
    };
    const clanTag = normalizeTag(value?.clanTag);
    const opponentTag = normalizeTag(value?.opponentTag);
    if (!clanTag || !opponentTag) fail("clanTag and opponentTag are required");
    const warStartTime = new Date(String(value?.warStartTime ?? ""));
    if (!/Z$/.test(String(value?.warStartTime ?? "")) || !Number.isFinite(warStartTime.getTime())) {
      fail("warStartTime must be an ISO UTC timestamp");
    }
    const syncNumber = value?.syncNumber;
    if (!Number.isInteger(syncNumber) || syncNumber <= 0) fail("syncNumber must be a positive integer");
    const matchType = value?.matchType;
    if (!["FWA", "BL", "MM"].includes(matchType)) fail("matchType must be FWA, BL or MM");
    const expectedOutcome = value?.expectedOutcome ?? null;
    if (matchType === "FWA" && expectedOutcome !== "WIN" && expectedOutcome !== "LOSE") {
      fail("FWA wars require expectedOutcome WIN or LOSE");
    }
    if (matchType !== "FWA" && expectedOutcome !== null) fail("only FWA wars take expectedOutcome");
    const log = value?.warLog;
    if (!parseWarLogTime(log?.endTime)) fail("warLog.endTime is missing or malformed");
    if (!isCount(log?.teamSize) || log.teamSize === 0) fail("warLog.teamSize is required");
    if (normalizeTag(log?.opponent?.tag) !== opponentTag) fail("warLog opponent does not match");
    for (const side of [log?.clan, log?.opponent]) {
      if (!isCount(side?.stars) || !Number.isFinite(side?.destructionPercentage)) {
        fail("warLog stars and destructionPercentage are required");
      }
    }
    const identity = `${clanTag}|${warStartTime.toISOString()}`;
    if (seen.has(identity)) fail("duplicate clan and war start");
    seen.add(identity);
    return { clanTag, opponentTag, warStartTime, syncNumber, matchType, expectedOutcome, warLog: log };
  });
  return { guildId, wars };
}

/**
 * Purpose: archive one recovered war with collaborators that cannot notify.
 * The war log is the already-verified entry, aligned to the staged end time because the
 * archive matches on exact equality. FWA wars get a terminal SKIPPED evaluation in the
 * archive transaction, so the violation scheduler never evaluates or posts them.
 */
export function createRecoveryHistory(war: RecoveryWar, stagedEndTime: Date): WarEventHistoryService {
  const coc = {
    getClanWarLog: async () => [{ ...war.warLog, endTime: formatWarLogTime(stagedEndTime) }],
  } as unknown as CoCService;
  const violations = {
    syncArchivedEvaluationState: async (input: { tx: any; guildId: string; warId: number }) => {
      if (war.matchType !== "FWA") return null;
      await input.tx.warPlanComplianceEvaluation.upsert({
        where: { guildId_warId: { guildId: input.guildId, warId: input.warId } },
        update: {},
        create: {
          guildId: input.guildId,
          warId: input.warId,
          status: "SKIPPED",
          failureCode: "HISTORICAL_RECOVERY",
          failureMessage: "Recovered war; not evaluated.",
        },
      });
      return null;
    },
    finalizeEvaluation: async () => null,
  } as unknown as WarPlanViolationService;
  // The sync cycle is already persisted and checked by preflight; recovery does not rebind it.
  const syncCycles = { bindFromEndedWar: async () => null } as unknown as SyncCycleService;
  return new WarEventHistoryService(
    coc,
    new PointsSyncService(),
    new WarComplianceService(),
    violations,
    syncCycles,
  );
}

export class UnarchivedWarRecoveryService {
  constructor(
    private readonly db: RecoveryDb,
    private readonly historyFor: (
      war: RecoveryWar,
      stagedEndTime: Date,
    ) => RecoveryHistory = createRecoveryHistory,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Purpose: report (or with apply, archive) each listed war, one transaction per war.
   * Blocked wars are left untouched. The first failed apply stops further writes.
   */
  async run(input: RecoveryInput, options: { apply: boolean }): Promise<RecoveryResult[]> {
    const results: RecoveryResult[] = [];
    let stopped = false;
    for (const war of input.wars) {
      const result = (status: RecoveryResult["status"], reasons: string[] = []) => {
        results.push({
          clanTag: war.clanTag,
          warStartTime: war.warStartTime.toISOString(),
          syncNumber: war.syncNumber,
          status,
          reasons,
        });
      };
      if (stopped) {
        result("not_attempted", ["an_earlier_war_failed"]);
        continue;
      }
      const check = await this.preflight(input.guildId, war);
      if (check.state !== "ready") {
        result(check.state, check.reasons);
        continue;
      }
      if (!options.apply) {
        result("ready");
        continue;
      }
      try {
        const history = this.historyFor(war, check.stagedEndTime);
        const warId = await history.persistWarEndHistory({
          eventType: "war_ended",
          guildId: input.guildId,
          clanTag: war.clanTag,
          clanName: check.clanName,
          opponentTag: war.opponentTag,
          opponentName: check.opponentName,
          syncNumber: war.syncNumber,
          matchType: war.matchType,
          outcome: war.expectedOutcome,
          warStartTime: war.warStartTime,
          // Not recorded in the staged evidence, so it stays unknown.
          prepStartTime: null,
          teamSize: war.warLog.teamSize,
          preserveCurrentWar: true,
          notifyRole: null,
          fwaPoints: null,
          opponentFwaPoints: null,
          warStartFwaPoints: null,
          warEndFwaPoints: null,
          clanStars: war.warLog.clan.stars,
          opponentStars: war.warLog.opponent.stars,
        });
        const complete =
          warId !== null &&
          (await history.isWarEndArchiveComplete({
            guildId: input.guildId,
            clanTag: war.clanTag,
            opponentTag: war.opponentTag,
            warStartTime: war.warStartTime,
            warId,
            expectedTeamSize: war.warLog.teamSize,
          }));
        if (!complete) throw new Error("archive_incomplete_after_write");
        result("recovered");
      } catch (error) {
        stopped = true;
        result("failed", [error instanceof Error ? error.message : String(error)]);
      }
    }
    return results;
  }

  /** Purpose: fail closed unless the staged evidence and supplied metadata agree exactly. */
  private async preflight(
    guildId: string,
    war: RecoveryWar,
  ): Promise<
    | { state: "ready"; stagedEndTime: Date; clanName: string; opponentName: string }
    | { state: "blocked" | "already_recovered"; reasons: string[] }
  > {
    const blocked = (...reasons: string[]) => ({ state: "blocked" as const, reasons });
    // The database also has a unique index on (clanTag, warStartTime) that the Prisma
    // schema does not list, so any history row at this start time matters.
    const sameStart = await this.db.clanWarHistory.findMany({
      where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
      select: {
        warId: true,
        opponentTag: true,
        syncNumber: true,
        matchType: true,
        expectedOutcome: true,
      },
    });
    const existing = sameStart.find((row) => normalizeTag(row.opponentTag) === war.opponentTag);
    if (existing) {
      if (
        existing.syncNumber !== war.syncNumber ||
        existing.matchType !== war.matchType ||
        (war.matchType === "FWA" && existing.expectedOutcome !== war.expectedOutcome)
      ) {
        return blocked("existing_history_differs_from_input");
      }
      const complete = await this.historyFor(war, war.warStartTime).isWarEndArchiveComplete({
        guildId,
        clanTag: war.clanTag,
        opponentTag: war.opponentTag,
        warStartTime: war.warStartTime,
        warId: existing.warId,
        expectedTeamSize: war.warLog.teamSize,
      });
      return complete
        ? { state: "already_recovered", reasons: [] }
        : blocked("existing_history_incomplete");
    }
    if (sameStart.length > 0) return blocked("another_history_row_has_this_start_time");

    const staged = await this.db.warAttacks.findMany({
      where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
    });
    if (staged.length === 0) return blocked("no_staged_rows");

    const reasons: string[] = [];
    const roster = new Set(
      staged.filter((row) => row.attackOrder === 0).map((row) => row.playerTag),
    );
    if (roster.size !== war.warLog.teamSize) reasons.push("roster_incomplete");
    if (new Set(staged.map((row) => row.warId)).size !== 1) reasons.push("mixed_war_ids");
    if (staged.some((row) => normalizeTag(row.opponentClanTag) !== war.opponentTag)) {
      reasons.push("opponent_differs_from_input");
    }
    if (staged.some((row) => row.warState !== "warEnded")) reasons.push("war_not_ended");
    const stars = staged.reduce((sum, row) => sum + row.trueStars, 0);
    if (stars !== war.warLog.clan.stars) reasons.push("stars_differ_from_war_log");

    const endTimes = new Set(staged.map((row) => row.warEndTime?.getTime() ?? null));
    const [endMs] = [...endTimes];
    const logEnd = parseWarLogTime(war.warLog.endTime) as Date;
    if (endTimes.size !== 1 || endMs === null || endMs === undefined) {
      reasons.push("staged_end_time_unclear");
    } else {
      if (Math.abs(logEnd.getTime() - endMs) > END_TIME_TOLERANCE_MS) {
        reasons.push("end_time_differs_from_war_log");
      }
      if (this.now().getTime() - endMs < MIN_AGE_MS) reasons.push("ended_under_25h_ago");
    }

    const current = await this.db.currentWar.findFirst({
      where: { clanTag: war.clanTag, startTime: war.warStartTime },
      select: { clanTag: true },
    });
    if (current) reasons.push("current_war_still_on_this_war");

    const cycle = await this.db.syncCycle.findUnique({
      where: { guildId_syncNumber: { guildId, syncNumber: war.syncNumber } },
      select: { syncTime: true },
    });
    const sinceSync = cycle ? war.warStartTime.getTime() - cycle.syncTime.getTime() : null;
    if (sinceSync === null) reasons.push("sync_cycle_missing");
    else if (sinceSync < 0 || sinceSync > MAX_SYNC_TO_WAR_START_MS) {
      reasons.push("war_start_outside_sync_cycle");
    }

    const otherInSync = await this.db.clanWarHistory.findFirst({
      where: { clanTag: war.clanTag, syncNumber: war.syncNumber, matchType: { not: "SKIP" } },
      select: { warId: true },
    });
    if (otherInSync) reasons.push("other_history_in_same_sync");

    if (reasons.length > 0) return blocked(...reasons);
    return {
      state: "ready",
      stagedEndTime: new Date(endMs as number),
      clanName: staged[0].clanName ?? war.clanTag,
      opponentName: staged[0].opponentClanName ?? war.opponentTag,
    };
  }
}
