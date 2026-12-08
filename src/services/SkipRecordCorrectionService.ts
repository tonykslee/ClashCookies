import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";

// Operator-run correction of a SKIP history row recorded against the wrong sync (#2279).
// It moves that one row to the recorded time of the skipped sync, and drops the saved
// button reference to it so a later SKIP creates its own row instead of moving this one.

export type SkipCorrection = {
  clanTag: string;
  warId: number;
  fromSyncNumber: number;
  fromWarStartTime: Date;
  toSyncNumber: number;
  /** Fingerprint of this correction as reviewed in plan mode; apply requires it. */
  planFingerprint: string | null;
};

export type SkipCorrectionResult = {
  clanTag: string;
  warId: number;
  status: "ready" | "corrected" | "already_corrected" | "blocked" | "failed";
  reasons: string[];
  planFingerprint?: string;
  /** What the fingerprint covers, for private operator review. */
  review?: Record<string, unknown>;
};

export type SkipCorrectionDb = Pick<
  PrismaClient,
  "clanWarHistory" | "currentWar" | "syncCycle" | "trackedClan" | "$transaction"
>;

type Preflight =
  | {
      state: "ready";
      toWarStartTime: Date;
      planFingerprint: string;
      review: Record<string, unknown>;
      /** Replacement mail config, only when the saved reference points at this row. */
      mailConfig: Prisma.InputJsonValue | null;
    }
  | { state: "blocked" | "already_corrected"; reasons: string[] };

function normalizeTag(value: unknown): string {
  const bare = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
  return bare ? `#${bare}` : "";
}

/** Purpose: reject incomplete corrections before any database access. */
export function parseSkipCorrections(raw: unknown): SkipCorrection[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("skipCorrections must be an array.");
  const seen = new Set<number>();
  return raw.map((value: any, index: number): SkipCorrection => {
    const fail = (reason: string): never => {
      throw new Error(`Invalid SKIP correction at index ${index}: ${reason}`);
    };
    const clanTag = normalizeTag(value?.clanTag);
    if (!clanTag) fail("clanTag is required");
    for (const key of ["warId", "fromSyncNumber", "toSyncNumber"]) {
      if (!Number.isInteger(value?.[key]) || value[key] <= 0) fail(`${key} must be a positive integer`);
    }
    const from = String(value?.fromWarStartTime ?? "");
    const fromWarStartTime = new Date(from);
    if (!/Z$/.test(from) || !Number.isFinite(fromWarStartTime.getTime())) {
      fail("fromWarStartTime must be an ISO UTC timestamp");
    }
    const planFingerprint = value?.planFingerprint ?? null;
    if (planFingerprint !== null && !/^[0-9a-f]{64}$/.test(String(planFingerprint))) {
      fail("planFingerprint must be the value printed by plan mode");
    }
    if (seen.has(value.warId)) fail("duplicate warId");
    seen.add(value.warId);
    return {
      clanTag,
      warId: value.warId,
      fromSyncNumber: value.fromSyncNumber,
      fromWarStartTime,
      toSyncNumber: value.toSyncNumber,
      planFingerprint,
    };
  });
}

/**
 * Purpose: null the saved reference when it points at this row, leaving every other stored
 * mail setting exactly as it is.
 */
function withoutSkipReference(stored: unknown, warId: number): Prisma.InputJsonValue | null {
  const root = stored as { data?: { skipSyncHistory?: { warId?: unknown } | null } } | null;
  if (root?.data?.skipSyncHistory?.warId !== warId) return null;
  return { ...root, data: { ...root.data, skipSyncHistory: null } } as Prisma.InputJsonValue;
}

export class SkipRecordCorrectionService {
  constructor(private readonly db: SkipCorrectionDb) {}

  /** Purpose: report (or with apply, perform) each correction in its own transaction. */
  async run(
    guildId: string,
    corrections: SkipCorrection[],
    options: { apply: boolean },
  ): Promise<SkipCorrectionResult[]> {
    const results: SkipCorrectionResult[] = [];
    for (const correction of corrections) {
      const result = (
        status: SkipCorrectionResult["status"],
        reasons: string[] = [],
        plan?: Pick<SkipCorrectionResult, "planFingerprint" | "review">,
      ) => {
        results.push({
          clanTag: correction.clanTag,
          warId: correction.warId,
          status,
          reasons,
          ...plan,
        });
      };
      const check = await this.preflight(this.db, guildId, correction);
      if (check.state !== "ready") {
        result(check.state, check.reasons);
        continue;
      }
      const plan = { planFingerprint: check.planFingerprint, review: check.review };
      if (correction.planFingerprint && correction.planFingerprint !== check.planFingerprint) {
        result("blocked", ["plan_fingerprint_differs"], plan);
        continue;
      }
      if (!options.apply) {
        result("ready", [], plan);
        continue;
      }
      if (!correction.planFingerprint) {
        result("blocked", ["approved_plan_fingerprint_required"], plan);
        continue;
      }
      try {
        await this.correct(guildId, correction, check.planFingerprint);
        result("corrected");
      } catch (error) {
        result("failed", [error instanceof Error ? error.message : String(error)]);
        break;
      }
    }
    return results;
  }

  private async correct(
    guildId: string,
    correction: SkipCorrection,
    approvedFingerprint: string,
  ): Promise<void> {
    await this.db.$transaction(
      async (tx) => {
        const current = await this.preflight(tx as unknown as SkipCorrectionDb, guildId, correction);
        if (current.state !== "ready" || current.planFingerprint !== approvedFingerprint) {
          throw new Error("write_boundary:skip_record_changed");
        }
        const updated = await tx.clanWarHistory.updateMany({
          where: {
            warId: correction.warId,
            clanTag: correction.clanTag,
            matchType: "SKIP",
            syncNumber: correction.fromSyncNumber,
            warStartTime: correction.fromWarStartTime,
          },
          data: { syncNumber: correction.toSyncNumber, warStartTime: current.toWarStartTime },
        });
        if (updated.count !== 1) throw new Error("skip_record_not_updated");
        if (current.mailConfig !== null) {
          await tx.trackedClan.update({
            where: { tag: correction.clanTag },
            data: { mailConfig: current.mailConfig },
          });
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /** Purpose: fail closed unless the row and the destination sync are exactly as described. */
  private async preflight(
    db: SkipCorrectionDb,
    guildId: string,
    correction: SkipCorrection,
  ): Promise<Preflight> {
    const blocked = (reason: string): Preflight => ({ state: "blocked", reasons: [reason] });
    const { clanTag, warId, toSyncNumber } = correction;

    const currentWars = await db.currentWar.findMany({
      where: { clanTag },
      select: { guildId: true },
    });
    if (currentWars.length === 0 || currentWars.some((row) => row.guildId !== guildId)) {
      return blocked("guild_does_not_solely_track_clan");
    }
    const row = await db.clanWarHistory.findUnique({ where: { warId } });
    if (
      !row ||
      normalizeTag(row.clanTag) !== clanTag ||
      row.matchType !== "SKIP" ||
      normalizeTag(row.opponentTag) !== "#SKIP"
    ) {
      return blocked("skip_record_not_found");
    }
    const cycle = await db.syncCycle.findUnique({
      where: { guildId_syncNumber: { guildId, syncNumber: toSyncNumber } },
      select: { syncTime: true },
    });
    if (!cycle) return blocked("sync_cycle_missing");

    const isAt = (syncNumber: number, start: Date) =>
      row.syncNumber === syncNumber && row.warStartTime.getTime() === start.getTime();
    const tracked = await db.trackedClan.findUnique({
      where: { tag: clanTag },
      select: { mailConfig: true },
    });
    const mailConfig = withoutSkipReference(tracked?.mailConfig, warId);
    if (isAt(toSyncNumber, cycle.syncTime) && mailConfig === null) {
      return { state: "already_corrected", reasons: [] };
    }
    if (!isAt(correction.fromSyncNumber, correction.fromWarStartTime)) {
      return blocked("skip_record_differs_from_input");
    }
    const occupied = await db.clanWarHistory.findFirst({
      where: {
        clanTag,
        warId: { not: warId },
        OR: [{ warStartTime: cycle.syncTime }, { syncNumber: toSyncNumber }],
      },
      select: { warId: true },
    });
    if (occupied) return blocked("destination_sync_already_has_history");

    const review = {
      guildId,
      from: {
        syncNumber: correction.fromSyncNumber,
        warStartTime: correction.fromWarStartTime.toISOString(),
      },
      to: { syncNumber: toSyncNumber, warStartTime: cycle.syncTime.toISOString() },
      clearsSavedSkipReference: mailConfig !== null,
    };
    return {
      state: "ready",
      toWarStartTime: cycle.syncTime,
      review,
      mailConfig,
      planFingerprint: createHash("sha256")
        .update(JSON.stringify({ clanTag, warId, review }))
        .digest("hex"),
    };
  }
}
