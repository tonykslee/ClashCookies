import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { CoCService } from "./CoCService";
import { PointsSyncService } from "./PointsSyncService";
import type { SyncCycleService } from "./SyncCycleService";
import { WarComplianceService } from "./WarComplianceService";
import type { WarPlanViolationService } from "./WarPlanViolationService";
import { WarEventHistoryService } from "./war-events/history";
import { buildParticipationRows } from "./war-events/participationRowBuilder";

// One-time, operator-run recovery of ended wars that are still held in WarAttacks (#2279).
// It reuses the normal archive transaction in its insert-only recovery mode, writes neither
// CurrentWar nor points records, and must not post anything.

const END_TIME_TOLERANCE_MS = 120_000;
const MAX_SYNC_TO_WAR_START_MS = 48 * 3_600_000;
// Clan-goal reconciliation considers histories that ended within the last 24 hours.
const MIN_AGE_MS = 25 * 3_600_000;

type Outcome = "WIN" | "LOSE" | "TIE";

export type RecoveryWarLogEntry = {
  endTime: string;
  teamSize: number;
  result: "win" | "lose" | "tie";
  clan: { stars: number; destructionPercentage: number; attacks: number };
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
  /**
   * Owner-accepted: the war log counts one attack that the staged evidence does not have.
   * Only the observed attacks are archived, so one player may show one extra missed attack.
   */
  acceptedMissingAttacks: 0 | 1;
  /** Fingerprint of this war as reviewed in plan mode; apply requires it. */
  planFingerprint: string | null;
};

export type RecoveryInput = { guildId: string; wars: RecoveryWar[] };

export type RecoveryResult = {
  clanTag: string;
  warStartTime: string;
  syncNumber: number;
  status: "ready" | "recovered" | "already_recovered" | "blocked" | "failed" | "not_attempted";
  reasons: string[];
  planFingerprint?: string;
  /** What the fingerprint covers, for private operator review. */
  review?: Record<string, unknown>;
};

export type RecoveryHistory = Pick<
  WarEventHistoryService,
  "persistWarEndHistory" | "isWarEndArchiveComplete"
>;

export type RecoveryDb = Pick<
  PrismaClient,
  | "clanWarHistory"
  | "clanWarParticipation"
  | "warLookup"
  | "warAttacks"
  | "currentWar"
  | "syncCycle"
  | "clanPointsSync"
  | "warMailLifecycle"
  | "warPlanComplianceEvaluation"
>;

type StagedRow = Awaited<ReturnType<RecoveryDb["warAttacks"]["findMany"]>>[number];

type Preflight =
  | {
      state: "ready";
      stagedEndTime: Date;
      staged: StagedRow[];
      planFingerprint: string;
      clanName: string;
      opponentName: string;
    }
  | { state: "blocked" | "already_recovered"; reasons: string[] };

function normalizeTag(value: unknown): string {
  const bare = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
  return bare ? `#${bare}` : "";
}

/** Purpose: parse the official war log timestamp format, e.g. 20260101T120000.000Z. */
export function parseWarLogTime(value: unknown): Date | null {
  const match = String(value ?? "").match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function formatWarLogTime(value: Date): string {
  return value.toISOString().replace(/[-:]/g, "");
}

function isIntegerBetween(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isPercentage(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

/** Purpose: apply the game's rule: stars decide, then destruction. */
export function decideOutcome(log: RecoveryWarLogEntry): Outcome {
  const difference =
    log.clan.stars - log.opponent.stars ||
    log.clan.destructionPercentage - log.opponent.destructionPercentage;
  return difference > 0 ? "WIN" : difference < 0 ? "LOSE" : "TIE";
}

function observedAttacks(war: RecoveryWar): number {
  return war.warLog.clan.attacks - war.acceptedMissingAttacks;
}

/** Purpose: the game's destruction total: each base's best result, averaged over the team. */
function destructionFromAttacks(rows: StagedRow[], teamSize: number): number {
  const best = new Map<string | null, number>();
  for (const row of rows) {
    best.set(row.defenderTag, Math.max(best.get(row.defenderTag) ?? 0, row.destruction));
  }
  return [...best.values()].reduce((sum, value) => sum + value, 0) / teamSize;
}

/** Purpose: serialize with sorted keys so equal content always fingerprints equally. */
export function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Purpose: bind the guild, the supplied metadata and every staged column to one value.
 * Only row bookkeeping timestamps are left out; row order does not matter.
 */
export function fingerprintRecoveryPlan(
  guildId: string,
  war: RecoveryWar,
  rows: StagedRow[],
): string {
  const { planFingerprint: _ignored, ...metadata } = war;
  const staged = rows
    .map((row) => {
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...evidence } = row;
      return canonicalJson(evidence);
    })
    .sort();
  return createHash("sha256")
    .update(canonicalJson({ guildId, metadata, staged }))
    .digest("hex");
}

/** Purpose: reject incomplete, out-of-range or contradictory input before any database access. */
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
    if (!isIntegerBetween(log?.teamSize, 5, 50)) fail("warLog.teamSize must be 5 to 50");
    if (normalizeTag(log?.opponent?.tag) !== opponentTag) fail("warLog opponent does not match");
    for (const side of [log?.clan, log?.opponent]) {
      if (!isIntegerBetween(side?.stars, 0, 3 * log.teamSize)) fail("warLog stars are out of range");
      if (!isPercentage(side?.destructionPercentage)) {
        fail("warLog destructionPercentage must be 0 to 100");
      }
    }
    if (!isIntegerBetween(log.clan.attacks, 0, 2 * log.teamSize)) {
      fail("warLog.clan.attacks is required and must fit the team size");
    }
    if (String(log.result ?? "").toUpperCase() !== decideOutcome(log)) {
      fail("warLog.result contradicts its stars and destruction");
    }
    const acceptedMissingAttacks = value?.acceptedMissingAttacks ?? 0;
    if (acceptedMissingAttacks !== 0 && acceptedMissingAttacks !== 1) {
      fail("acceptedMissingAttacks can only be 0 or 1");
    }
    if (acceptedMissingAttacks > log.clan.attacks) fail("acceptedMissingAttacks exceeds the war log");
    const planFingerprint = value?.planFingerprint ?? null;
    if (planFingerprint !== null && !/^[0-9a-f]{64}$/.test(String(planFingerprint))) {
      fail("planFingerprint must be the value printed by plan mode");
    }
    const identity = `${clanTag}|${warStartTime.toISOString()}`;
    if (seen.has(identity)) fail("duplicate clan and war start");
    seen.add(identity);
    return {
      clanTag,
      opponentTag,
      warStartTime,
      syncNumber,
      matchType,
      expectedOutcome,
      warLog: log,
      acceptedMissingAttacks,
      planFingerprint,
    };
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
  const coc: Pick<CoCService, "getClanWarLogResult"> = {
    getClanWarLogResult: async () => ({
      status: "available",
      entries: [{ ...war.warLog, endTime: formatWarLogTime(stagedEndTime) }],
    }),
  };
  const violations = {
    syncArchivedEvaluationState: async (input: { tx: any; guildId: string; warId: number }) => {
      if (war.matchType !== "FWA") return null;
      await input.tx.warPlanComplianceEvaluation.create({
        data: {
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
   * A "failed" result says whether a history row exists, so it can be reconciled:
   * rerunning plan mode then reports already_recovered or the exact disagreement.
   */
  async run(input: RecoveryInput, options: { apply: boolean }): Promise<RecoveryResult[]> {
    const results: RecoveryResult[] = [];
    let stopped = false;
    for (const war of input.wars) {
      const result = (
        status: RecoveryResult["status"],
        reasons: string[] = [],
        plan?: Pick<RecoveryResult, "planFingerprint" | "review">,
      ) => {
        results.push({
          clanTag: war.clanTag,
          warStartTime: war.warStartTime.toISOString(),
          syncNumber: war.syncNumber,
          status,
          reasons,
          ...plan,
        });
      };
      if (stopped) {
        result("not_attempted", ["an_earlier_war_failed"]);
        continue;
      }
      const check = await this.preflight(this.db, input.guildId, war);
      if (check.state !== "ready") {
        result(check.state, check.reasons);
        continue;
      }
      const plan = {
        planFingerprint: check.planFingerprint,
        review: {
          guildId: input.guildId,
          opponentTag: war.opponentTag,
          matchType: war.matchType,
          expectedOutcome: war.expectedOutcome,
          actualOutcome: decideOutcome(war.warLog),
          warLog: war.warLog,
          acceptedMissingAttacks: war.acceptedMissingAttacks,
          stagedEndTime: check.stagedEndTime.toISOString(),
          stagedRows: check.staged.length,
        },
      };
      if (war.planFingerprint && war.planFingerprint !== check.planFingerprint) {
        result("blocked", ["plan_fingerprint_differs"], plan);
        continue;
      }
      if (!options.apply) {
        result("ready", [], plan);
        continue;
      }
      if (!war.planFingerprint) {
        result("blocked", ["approved_plan_fingerprint_required"], plan);
        continue;
      }
      try {
        await this.archive(input.guildId, war, check);
        // A row inserted while the archive ran is outside its snapshot: kept, not deleted.
        const remaining = await this.db.warAttacks.findMany({
          where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
          select: { playerTag: true },
        });
        result("recovered", remaining.length > 0 ? ["staged_rows_remain_inspect"] : []);
      } catch (error) {
        stopped = true;
        const written = await this.db.clanWarHistory.findMany({
          where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
          select: { warId: true },
        });
        result("failed", [
          error instanceof Error ? error.message : String(error),
          written.length > 0 ? "history_row_present_inspect" : "no_history_row_written",
        ]);
      }
    }
    return results;
  }

  private async archive(
    guildId: string,
    war: RecoveryWar,
    approved: Extract<Preflight, { state: "ready" }>,
  ): Promise<void> {
    const history = this.historyFor(war, approved.stagedEndTime);
    const warId = await history.persistWarEndHistory({
      eventType: "war_ended",
      guildId,
      clanTag: war.clanTag,
      clanName: approved.clanName,
      opponentTag: war.opponentTag,
      opponentName: approved.opponentName,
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
      recovery: {
        actualOutcome: decideOutcome(war.warLog),
        // Preflight again inside the transaction; anything that changed aborts the write.
        assertWriteBoundary: async (tx) => {
          const current = await this.preflight(tx as unknown as RecoveryDb, guildId, war);
          if (current.state !== "ready") {
            throw new Error(`write_boundary:${current.reasons.join(",") || current.state}`);
          }
          if (current.planFingerprint !== approved.planFingerprint) {
            throw new Error("write_boundary:staged_evidence_changed");
          }
        },
        // Everything stored is compared before commit, so a mismatch rolls the war back
        // and keeps its staged evidence.
        assertBeforeCommit: async (tx, writtenWarId) => {
          const differences = await this.findStoredDifferences(
            tx as unknown as RecoveryDb,
            guildId,
            war,
            { stagedEndTime: approved.stagedEndTime, approved, warId: writtenWarId },
          );
          if (differences.length > 0) {
            throw new Error(`precommit_differs:${differences.join(",")}`);
          }
        },
      },
    });
    if (warId === null) throw new Error("archive_returned_no_war");
    // Reconciliation after commit, on the pool.
    const differences = await this.findStoredDifferences(this.db, guildId, war, {
      stagedEndTime: approved.stagedEndTime,
      history,
    });
    if (differences.length > 0) {
      throw new Error(`committed_but_differs:${differences.join(",")}`);
    }
  }

  /** Purpose: compare every stored result of one archived war with the approved input. */
  private async findStoredDifferences(
    db: RecoveryDb,
    guildId: string,
    war: RecoveryWar,
    options: {
      stagedEndTime: Date | null;
      /** Pool-based completeness check; it cannot see an uncommitted transaction. */
      history?: RecoveryHistory;
      /** Staged rows, available only before they are deleted. */
      approved?: Extract<Preflight, { state: "ready" }>;
      warId?: number;
    },
  ): Promise<string[]> {
    const { stagedEndTime, history, approved } = options;
    const rows = await db.clanWarHistory.findMany({
      where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
    });
    const row = rows.find((candidate) => normalizeTag(candidate.opponentTag) === war.opponentTag);
    if (!row || rows.length !== 1 || (options.warId && row.warId !== options.warId)) {
      return ["history_row"];
    }

    const log = war.warLog;
    const outcome = decideOutcome(log);
    const differences: string[] = [];
    const expect = (name: string, matches: boolean) => {
      if (!matches) differences.push(name);
    };
    const near = (left: number | null | undefined, right: number) =>
      typeof left === "number" && Math.abs(left - right) < 0.01;
    const endMs = row.warEndTime?.getTime() ?? null;
    const logEndMs = (parseWarLogTime(log.endTime) as Date).getTime();

    expect("syncNumber", row.syncNumber === war.syncNumber);
    expect("matchType", row.matchType === war.matchType);
    expect("expectedOutcome", (row.expectedOutcome ?? null) === war.expectedOutcome);
    expect("actualOutcome", row.actualOutcome === outcome);
    expect("clanStars", row.clanStars === log.clan.stars);
    expect("opponentStars", row.opponentStars === log.opponent.stars);
    expect("clanDestruction", near(row.clanDestruction, log.clan.destructionPercentage));
    expect(
      "opponentDestruction",
      near(row.opponentDestruction, log.opponent.destructionPercentage),
    );
    expect(
      "warEndTime",
      endMs !== null &&
        (stagedEndTime
          ? endMs === stagedEndTime.getTime()
          : Math.abs(endMs - logEndMs) <= END_TIME_TOLERANCE_MS),
    );

    const lookup = await db.warLookup.findUnique({ where: { warId: String(row.warId) } });
    const score = (lookup?.payload as { score?: Record<string, number | null> } | null)?.score;
    expect("lookupResult", lookup?.result === outcome.toLowerCase());
    expect("lookupEndTime", (lookup?.endTime?.getTime() ?? null) === endMs);
    expect(
      "lookupScore",
      score?.clanStars === log.clan.stars &&
        score?.opponentStars === log.opponent.stars &&
        near(score?.clanDestruction, log.clan.destructionPercentage) &&
        near(score?.opponentDestruction, log.opponent.destructionPercentage),
    );

    const participation = await db.clanWarParticipation.findMany({
      where: { guildId, warId: String(row.warId), clanTag: war.clanTag },
    });
    const total = (pick: (item: (typeof participation)[number]) => number) =>
      participation.reduce((sum, item) => sum + pick(item), 0);
    expect("participantCount", participation.length === log.teamSize);
    expect("participantAttacks", total((item) => item.attacksUsed) === observedAttacks(war));
    expect("participantStars", total((item) => item.trueStars) === log.clan.stars);
    expect(
      "participantIdentity",
      participation.every(
        (item) =>
          item.matchType === war.matchType &&
          item.warStartTime.getTime() === war.warStartTime.getTime() &&
          (item.warEndTime?.getTime() ?? null) === endMs,
      ),
    );

    if (approved) {
      expect(
        "names",
        row.clanName === approved.clanName && row.opponentName === approved.opponentName,
      );
      expect("prepStartTime", row.prepStartTime === null);

      const attackRows = approved.staged.filter((item) => item.attackOrder > 0);
      const wanted = buildParticipationRows({
        guildId,
        warId: String(row.warId),
        clanTag: war.clanTag,
        opponentTag: war.opponentTag,
        warStartTime: war.warStartTime,
        warEndTime: row.warEndTime,
        matchType: war.matchType,
        participantRows: approved.staged.filter((item) => item.attackOrder === 0),
        attackRows,
      });
      const stored = new Map(participation.map((item) => [item.playerTag, item]));
      expect(
        "participantRows",
        wanted.every((want) => {
          const got = stored.get(want.playerTag) as Record<string, unknown> | undefined;
          return (
            got !== undefined &&
            Object.entries(want).every(
              ([key, value]) => canonicalJson(got[key]) === canonicalJson(value),
            )
          );
        }),
      );

      const payload = lookup?.payload as {
        clan?: { members?: Array<{ tag?: string }> };
        attacks?: Array<Record<string, unknown>>;
      } | null;
      const archivedAttacks = (payload?.attacks ?? [])
        .map((item) =>
          canonicalJson([
            item.attackerTag,
            item.attackerName,
            item.defenderTag,
            item.defenderName,
            item.defenderPosition,
            item.stars,
            item.trueStars,
            item.destruction,
            item.order,
          ]),
        )
        .sort();
      const stagedAttacks = attackRows
        .map((item) =>
          canonicalJson([
            item.playerTag,
            item.playerName,
            item.defenderTag,
            item.defenderName,
            item.defenderPosition,
            item.stars,
            item.trueStars,
            item.destruction,
            item.attackOrder,
          ]),
        )
        .sort();
      expect("lookupAttacks", canonicalJson(archivedAttacks) === canonicalJson(stagedAttacks));
      expect(
        "lookupRoster",
        canonicalJson((payload?.clan?.members ?? []).map((item) => item.tag).sort()) ===
          canonicalJson(wanted.map((item) => item.playerTag).sort()),
      );
      if (war.matchType === "FWA") {
        const evaluation = await db.warPlanComplianceEvaluation.findUnique({
          where: { guildId_warId: { guildId, warId: row.warId } },
        });
        expect(
          "skippedEvaluation",
          evaluation?.status === "SKIPPED" && evaluation.failureCode === "HISTORICAL_RECOVERY",
        );
      }
    }
    if (history) {
      expect(
        "archiveCompleteness",
        await history.isWarEndArchiveComplete({
          guildId,
          clanTag: war.clanTag,
          opponentTag: war.opponentTag,
          warStartTime: war.warStartTime,
          warId: row.warId,
          expectedTeamSize: log.teamSize,
        }),
      );
    }
    return differences;
  }

  /**
   * Purpose: fail closed unless guild ownership, staged evidence and supplied metadata agree.
   * Runs against the pool before apply, and again against the archive transaction.
   */
  private async preflight(db: RecoveryDb, guildId: string, war: RecoveryWar): Promise<Preflight> {
    const blocked = (...reasons: string[]): Preflight => ({ state: "blocked", reasons });
    const identity = { clanTag: war.clanTag, warStartTime: war.warStartTime };

    // Staged rows carry no guild, so ownership comes from guild-scoped records.
    const currentWars = await db.currentWar.findMany({
      where: { clanTag: war.clanTag },
      select: { guildId: true, startTime: true },
    });
    const pointsRows = await db.clanPointsSync.findMany({
      where: identity,
      select: {
        guildId: true,
        opponentTag: true,
        syncNum: true,
        confirmedByClanMail: true,
        lastKnownMatchType: true,
        lastKnownOutcome: true,
      },
    });
    const mailRows = await db.warMailLifecycle.findMany({
      where: identity,
      select: { guildId: true, opponentTag: true, warId: true },
    });
    const ownership: string[] = [];
    if (currentWars.length === 0 || currentWars.some((row) => row.guildId !== guildId)) {
      ownership.push("guild_does_not_solely_track_clan");
    }
    const records = [...pointsRows, ...mailRows];
    if (records.some((row) => row.guildId !== guildId)) {
      ownership.push("war_record_owned_by_another_guild");
    }
    if (!records.some((row) => row.guildId === guildId)) {
      ownership.push("no_guild_owned_war_record");
    }
    if (ownership.length > 0) return blocked(...ownership);

    // The database also has a unique index on (clanTag, warStartTime) that the Prisma
    // schema does not list, so any history row at this start time matters.
    const sameStart = await db.clanWarHistory.findMany({
      where: identity,
      select: { opponentTag: true },
    });
    if (sameStart.some((row) => normalizeTag(row.opponentTag) === war.opponentTag)) {
      const differences = await this.findStoredDifferences(db, guildId, war, {
        stagedEndTime: null,
        history: this.historyFor(war, war.warStartTime),
      });
      return differences.length === 0
        ? { state: "already_recovered", reasons: [] }
        : blocked("existing_history_differs", ...differences);
    }
    if (sameStart.length > 0) return blocked("another_history_row_has_this_start_time");

    const reasons: string[] = [];
    const orphanLookups = await db.warLookup.count({
      where: { clanTag: war.clanTag, startTime: war.warStartTime },
    });
    const orphanParticipation = await db.clanWarParticipation.count({ where: identity });
    if (orphanLookups > 0 || orphanParticipation > 0) reasons.push("archive_rows_without_history");

    const staged = await db.warAttacks.findMany({ where: identity });
    if (staged.length === 0) return blocked(...reasons, "no_staged_rows");

    const rosterRows = staged.filter((row) => row.attackOrder === 0);
    const roster = new Set(rosterRows.map((row) => row.playerTag));
    const attacks = staged.filter((row) => row.attackOrder > 0);
    if (rosterRows.length !== war.warLog.teamSize || roster.size !== war.warLog.teamSize) {
      reasons.push("roster_incomplete");
    }
    // A missing attack is stored as a missed attack for a real player, so any difference
    // other than the one explicitly accepted for this war blocks it.
    if (attacks.length !== observedAttacks(war)) {
      reasons.push("attack_history_differs_from_war_log");
    }
    // An accepted difference also requires the observed attacks to explain the destruction.
    if (
      war.acceptedMissingAttacks > 0 &&
      Math.abs(
        destructionFromAttacks(attacks, war.warLog.teamSize) -
          war.warLog.clan.destructionPercentage,
      ) >= 0.01
    ) {
      reasons.push("destruction_differs_from_war_log");
    }
    const attacksByPlayer = new Map<string, number>();
    for (const row of attacks) {
      attacksByPlayer.set(row.playerTag, (attacksByPlayer.get(row.playerTag) ?? 0) + 1);
    }
    if ([...attacksByPlayer].some(([tag, count]) => count > 2 || !roster.has(tag))) {
      reasons.push("attack_rows_inconsistent");
    }
    const stagedWarIds = new Set(staged.map((row) => row.warId));
    if (stagedWarIds.size !== 1) reasons.push("mixed_war_ids");
    if (staged.some((row) => normalizeTag(row.opponentClanTag) !== war.opponentTag)) {
      reasons.push("opponent_differs_from_input");
    }
    if (staged.some((row) => row.warState !== "warEnded")) reasons.push("war_not_ended");
    if (attacks.reduce((sum, row) => sum + row.trueStars, 0) !== war.warLog.clan.stars) {
      reasons.push("stars_differ_from_war_log");
    }

    const endTimes = new Set(staged.map((row) => row.warEndTime?.getTime() ?? null));
    const [endMs] = [...endTimes];
    const logEnd = parseWarLogTime(war.warLog.endTime) as Date;
    if (endTimes.size !== 1 || endMs === null || endMs === undefined) {
      reasons.push("staged_end_time_unclear");
    } else {
      // The archive parses war log times to whole seconds, so a fractional end never
      // matches and destruction would be lost.
      if (endMs % 1000 !== 0) reasons.push("staged_end_time_has_fraction");
      if (Math.abs(logEnd.getTime() - endMs) > END_TIME_TOLERANCE_MS) {
        reasons.push("end_time_differs_from_war_log");
      }
      if (this.now().getTime() - endMs < MIN_AGE_MS) reasons.push("ended_under_25h_ago");
    }

    if (currentWars.some((row) => row.startTime?.getTime() === war.warStartTime.getTime())) {
      reasons.push("current_war_still_on_this_war");
    }

    if (records.some((row) => row.opponentTag && normalizeTag(row.opponentTag) !== war.opponentTag)) {
      reasons.push("war_record_opponent_differs");
    }
    if (mailRows.some((row) => row.warId !== null && !stagedWarIds.has(row.warId))) {
      reasons.push("war_mail_war_id_differs");
    }
    if (pointsRows.some((row) => row.syncNum !== war.syncNumber)) {
      reasons.push("points_sync_number_differs");
    }
    const confirmed = pointsRows.filter((row) => row.confirmedByClanMail);
    if (confirmed.some((row) => row.lastKnownMatchType && row.lastKnownMatchType !== war.matchType)) {
      reasons.push("confirmed_match_type_differs");
    }
    if (
      war.matchType === "FWA" &&
      confirmed.some((row) => row.lastKnownOutcome && row.lastKnownOutcome !== war.expectedOutcome)
    ) {
      reasons.push("confirmed_expected_outcome_differs");
    }

    const cycle = await db.syncCycle.findUnique({
      where: { guildId_syncNumber: { guildId, syncNumber: war.syncNumber } },
      select: { syncTime: true },
    });
    const sinceSync = cycle ? war.warStartTime.getTime() - cycle.syncTime.getTime() : null;
    if (sinceSync === null) reasons.push("sync_cycle_missing");
    else if (sinceSync < 0 || sinceSync > MAX_SYNC_TO_WAR_START_MS) {
      reasons.push("war_start_outside_sync_cycle");
    }

    const otherInSync = await db.clanWarHistory.findFirst({
      where: { clanTag: war.clanTag, syncNumber: war.syncNumber, matchType: { not: "SKIP" } },
      select: { warId: true },
    });
    if (otherInSync) reasons.push("other_history_in_same_sync");

    if (reasons.length > 0) return blocked(...reasons);
    return {
      state: "ready",
      stagedEndTime: new Date(endMs as number),
      staged,
      planFingerprint: fingerprintRecoveryPlan(guildId, war, staged),
      clanName: staged[0].clanName ?? war.clanTag,
      opponentName: staged[0].opponentClanName ?? war.opponentTag,
    };
  }
}
